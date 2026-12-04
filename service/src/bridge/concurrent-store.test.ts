import { afterEach, expect, test } from 'bun:test';
import RedisMock from 'ioredis-mock';
import type Redis from 'ioredis';
import { RedisBridgeStore } from './store';
import {
  BRIDGE_PROTOCOL_VERSION,
  workspaceIsolationKey,
} from '../../../packages/code/src/protocol';
import type { CodeBridgeAssignment } from './store';

const redis = new RedisMock() as unknown as Redis;
const store = new RedisBridgeStore(redis, 60, 1000, 2);
const workerId = 'concurrent-worker';
const incarnationId = 'concurrent-incarnation';
afterEach(async () => {
  await redis.flushall();
});
async function register(workspaceLeaseSlots = 2) {
  const generation = await store.register({
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    workerId,
    incarnationId,
    capabilities: {
      statefulWorkspace: false,
      runtimes: [],
      sandboxProfile: 'native-srt',
      requiresReadyConfirmation: true,
      workspaceLeaseSlots,
      workspaceTools: {
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        operations: ['read_file'],
        workspaces: [
          { id: 'a', workspaceInstances: ['git_worktree'] },
          { id: 'b' },
        ],
      },
    },
  });
  await store.confirmReady(workerId, incarnationId, generation);
}
function dispatch(
  workspaceId: string,
  signal = new AbortController().signal,
  workspaceInstanceId?: string,
) {
  const promise = store.dispatchWorkspaceTool({
    workerId,
    signal,
    deadlineAtMs: Date.now() + 3000,
    request: {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      operation: 'read_file',
      workspaceId,
      ...(workspaceInstanceId == null ? {} : { workspaceInstanceId }),
      path: 'file.txt',
    },
  });
  void promise.catch(() => undefined);
  return promise;
}
async function settle(assignment: CodeBridgeAssignment, cleanup = true) {
  await store.acknowledgeLease(
    workerId,
    incarnationId,
    assignment.assignmentId,
    assignment.generation,
    assignment.leaseToken,
  );
  await store.settle(workerId, assignment.assignmentId, {
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    incarnationId,
    generation: assignment.generation,
    leaseToken: assignment.leaseToken,
    status: 'rejected',
    error: 'fixture clean rejection',
  });
  if (cleanup)
    await store.confirmWorkspaceCleanup(workerId, assignment.assignmentId, {
      protocolVersion: 1,
      incarnationId,
      generation: assignment.generation,
      leaseToken: assignment.leaseToken,
      status: 'rejected',
      error: 'local cleanup confirmed',
    });
}
test('committed results retain the root fence until cleanup, including receipt expiry', async () => {
  await register();
  const pending = dispatch('a');
  const assignment = (await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    0,
  ))!;
  await store.acknowledgeLease(
    workerId,
    incarnationId,
    assignment.assignmentId,
    assignment.generation,
    assignment.leaseToken,
  );
  const intent = {
    protocolVersion: 1 as const,
    incarnationId,
    generation: assignment.generation,
    leaseToken: assignment.leaseToken,
    status: 'rejected' as const,
    error: 'fixture',
  };
  await store.settle(workerId, assignment.assignmentId, {
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    incarnationId,
    generation: assignment.generation,
    leaseToken: assignment.leaseToken,
    status: 'fulfilled',
    result: {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      operation: 'read_file',
      workspaceId: 'a',
      path: 'file.txt',
      content: 'fixture',
      startLine: 1,
      endLine: 1,
      truncated: false,
    },
  });
  await expect(pending).resolves.toMatchObject({ status: 'fulfilled' });
  const fenceKey = (
    await redis.keys(
      `codeapi:bridge:v1:worker:${workerId}:workspace:*:quarantined`,
    )
  )[0];
  expect(await redis.get(fenceKey)).toBe(assignment.assignmentId);
  await redis.del(
    `codeapi:bridge:v1:assignment:${assignment.assignmentId}:workspace-fence-owner`,
  );
  await expect(
    store.confirmWorkspaceCleanup(workerId, assignment.assignmentId, intent),
  ).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
  expect(await redis.get(fenceKey)).toBe(assignment.assignmentId);
  expect(await redis.ttl(fenceKey)).toBe(-1);
  const healthy = dispatch('b');
  const next = (await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    1,
  ))!;
  await settle(next);
  await healthy;
});
test('late quarantine after confirmed cleanup cannot fence a newer assignment', async () => {
  await register();
  const first = dispatch('a');
  const assignment = (await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    0,
  ))!;
  await settle(assignment);
  await first;
  const second = dispatch('a');
  const next = (await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    0,
  ))!;
  await expect(store.settle(
    workerId,
    assignment.assignmentId,
    {
      protocolVersion: 1,
      incarnationId,
      generation: assignment.generation,
      leaseToken: assignment.leaseToken,
      status: 'rejected',
      error: 'lost cleanup response',
    },
    undefined,
    undefined,
    true,
  )).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
  await settle(next);
  await expect(second).resolves.toMatchObject({ status: 'rejected' });
});
test('duplicate rejected settlement retries finalization after the dispatcher leaves', async () => {
  await register();
  const controller = new AbortController();
  const pending = dispatch('a', controller.signal);
  const assignment = (await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    0,
  ))!;
  await store.acknowledgeLease(
    workerId,
    incarnationId,
    assignment.assignmentId,
    assignment.generation,
    assignment.leaseToken,
  );
  controller.abort();
  await pending.catch(() => undefined);
  const intent = {
    protocolVersion: 1 as const,
    incarnationId,
    generation: assignment.generation,
    leaseToken: assignment.leaseToken,
    status: 'rejected' as const,
    error: 'clean rejection',
  };
  const originalEval = redis.eval.bind(redis);
  let failed = false;
  redis.eval = ((script: string, ...args: unknown[]) => {
    if (!failed && script.includes("'resultCommitted', '1'")) {
      failed = true;
      return Promise.reject(new Error('injected finalization outage'));
    }
    return (originalEval as (...args: unknown[]) => unknown)(script, ...args);
  }) as typeof redis.eval;
  try {
    await expect(
      store.settle(workerId, assignment.assignmentId, intent),
    ).rejects.toThrow('injected finalization outage');
  } finally {
    redis.eval = originalEval;
  }
  expect(failed).toBe(true);
  await store.settle(workerId, assignment.assignmentId, intent);
  await store.confirmWorkspaceCleanup(
    workerId,
    assignment.assignmentId,
    intent,
  );
  const next = dispatch('a');
  await settle(
    (await store.lease(
      workerId,
      incarnationId,
      1000,
      undefined,
      undefined,
      0,
    ))!,
  );
  await expect(next).resolves.toMatchObject({ status: 'rejected' });
});
test('store routes simultaneous roots through separate acknowledged slots', async () => {
  await register();
  const a = dispatch('a');
  const b = dispatch('b');
  const first = await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    0,
  );
  const second = await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    1,
  );
  expect(first?.workspaceLeaseSlot).toBe(0);
  expect(second?.workspaceLeaseSlot).toBe(1);
  expect(first?.assignmentId).not.toBe(second?.assignmentId);
  await settle(first!);
  await settle(second!);
  await expect(a).resolves.toMatchObject({ status: 'rejected' });
  await expect(b).resolves.toMatchObject({ status: 'rejected' });
  expect(
    await redis.get(`codeapi:bridge:v1:worker:${workerId}:lock`),
  ).toBeNull();
});

test('a replica never dispatches above its own configured ceiling', async () => {
  await register();
  const serialReplica = new RedisBridgeStore(redis, 60, 1000, 1);
  await expect(
    serialReplica.dispatchWorkspaceTool({
      workerId,
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 1000,
      request: {
        protocolVersion: 1,
        operation: 'read_file',
        workspaceId: 'a',
        path: 'file.txt',
      },
    }),
  ).rejects.toMatchObject({ code: 'WORKER_MISMATCH' });
  await expect(
    serialReplica.lease(workerId, incarnationId, 0, undefined, undefined, 1),
  ).rejects.toMatchObject({ code: 'WORKER_MISMATCH' });
  expect(
    await redis.get(`codeapi:bridge:v1:worker:${workerId}:lock`),
  ).toBeNull();
});

test('capacity changes require the active slots to drain', async () => {
  await register();
  const pending = dispatch('a');
  const assignment = (await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    0,
  ))!;
  await expect(register(1)).rejects.toMatchObject({ code: 'WORKER_BUSY' });
  await settle(assignment);
  await pending;
  await register(1);
  expect(
    (await store.workerStatus(workerId)).capabilities?.workspaceLeaseSlots,
  ).toBe(1);
});

test('same-root work waits while another root progresses', async () => {
  await register();
  const a = dispatch('a');
  const first = await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    0,
  );
  const nextA = dispatch('a');
  const b = dispatch('b');
  const second = await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    1,
  );
  expect(second?.request).toMatchObject({ workspaceId: 'b' });
  await settle(first!);
  await a;
  const third = await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    0,
  );
  expect(third?.request).toMatchObject({ workspaceId: 'a' });
  await settle(second!);
  await settle(third!);
  await Promise.all([nextA, b]);
});

test('a long same-root queue allowance does not extend slot or assignment TTLs', async () => {
  await register();
  const active = dispatch('a');
  const activeAssignment = await store.lease(
    workerId, incarnationId, 1000, undefined, undefined, 0,
  );
  const controller = new AbortController();
  const queued = store.dispatchWorkspaceTool({
    workerId,
    signal: controller.signal,
    deadlineAtMs: Date.now() + 300_000,
    executionTimeoutMs: 305_000,
    request: { protocolVersion: 1, operation: 'read_file', workspaceId: 'a', path: 'second.txt' },
  });
  void queued.catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 150));
  await settle(activeAssignment!);
  await active;

  const assignment = await store.lease(
    workerId, incarnationId, 1000, undefined, undefined, 0,
  );
  if (assignment == null) {
    controller.abort();
    await queued.catch(() => undefined);
    throw new Error('Queued request was not leased');
  }
  expect(assignment.request).toMatchObject({ path: 'second.txt' });
  try {
    const expiresAtMs = Date.parse(assignment.expiresAt);
    const slotExpiresAtMs = Number(await redis.hget(
      `codeapi:bridge:v1:worker:${workerId}:workspace-slots`, 'e:0',
    ));
    expect(slotExpiresAtMs).toBeGreaterThan(expiresAtMs + 28_000);
    expect(slotExpiresAtMs).toBeLessThan(expiresAtMs + 32_000);
    const assignmentTtlMs = await redis.pttl(`codeapi:bridge:v1:assignment:${assignment.assignmentId}`);
    const remainingMs = expiresAtMs - Date.now();
    expect(assignmentTtlMs).toBeGreaterThan(remainingMs + 28_000);
    expect(assignmentTtlMs).toBeLessThan(remainingMs + 32_000);
  } finally {
    await settle(assignment);
    await queued;
  }
});

test('conversation worktrees on one source use independent capacity lanes', async () => {
  await register();
  const firstId = 'a'.repeat(64);
  const secondId = 'b'.repeat(64);
  const firstPending = dispatch('a', undefined, firstId);
  const first = (await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    0,
  ))!;
  const samePending = dispatch('a', undefined, firstId);
  const secondPending = dispatch('a', undefined, secondId);
  const second = (await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    1,
  ))!;
  expect(second.request).toMatchObject({
    workspaceId: 'a',
    workspaceInstanceId: secondId,
  });
  await settle(first);
  await firstPending;
  const same = (await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    0,
  ))!;
  expect(same.request).toMatchObject({
    workspaceId: 'a',
    workspaceInstanceId: firstId,
  });
  await settle(second);
  await settle(same);
  await Promise.all([samePending, secondPending]);
});

test('queued cancellation never leases and does not block another root', async () => {
  await register();
  const a = dispatch('a');
  const first = (await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    0,
  ))!;
  const controller = new AbortController();
  const cancelled = dispatch('a', controller.signal);
  const queue = `codeapi:bridge:v1:worker:${workerId}:admission`;
  for (let i = 0; i < 100 && (await redis.zcard(queue)) < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(await redis.zcard(queue)).toBe(2);
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ code: 'ASSIGNMENT_EXPIRED' });
  const b = dispatch('b');
  const second = (await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    1,
  ))!;
  expect(second.request).toMatchObject({ workspaceId: 'b' });
  await settle(first);
  await settle(second);
  await Promise.all([a, b]);
  expect(
    await store.lease(workerId, incarnationId, 0, undefined, undefined, 0),
  ).toBeUndefined();
});

test('unassigned slot releases even when dispatch cleanup fails', async () => {
  await register();
  const originalIncr = redis.incr.bind(redis);
  const originalSet = redis.set.bind(redis);
  const set = originalSet as (...args: unknown[]) => unknown;
  redis.incr = ((key: string) =>
    key.endsWith(':generation')
      ? Promise.reject(new Error('injected generation outage'))
      : originalIncr(key)) as typeof redis.incr;
  redis.set = ((key: string, ...args: unknown[]) =>
    key.endsWith(':cancelled')
      ? Promise.reject(new Error('injected cancellation outage'))
      : set(key, ...args)) as typeof redis.set;
  try {
    // The reservation succeeds, then dispatch fails before storing an assignment.
    await expect(dispatch('a')).rejects.toThrow('injected cancellation outage');
  } finally {
    redis.incr = originalIncr;
    redis.set = originalSet;
  }
  expect(
    await redis.hlen(`codeapi:bridge:v1:worker:${workerId}:workspace-slots`),
  ).toBe(0);
  expect(
    await redis.get(`codeapi:bridge:v1:worker:${workerId}:lock`),
  ).toBeNull();
  const next = dispatch('a');
  const assignment = (await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    0,
  ))!;
  expect(assignment.request).toMatchObject({ workspaceId: 'a' });
  await settle(assignment);
  await expect(next).resolves.toMatchObject({ status: 'rejected' });
});

test('late quarantine releases its slot after caller cancellation and retains only its root fence', async () => {
  await register();
  const controller = new AbortController();
  const a = dispatch('a', controller.signal);
  const first = (await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    0,
  ))!;
  await store.acknowledgeLease(
    workerId,
    incarnationId,
    first.assignmentId,
    first.generation,
    first.leaseToken,
  );
  controller.abort();
  await expect(a).rejects.toMatchObject({ code: 'ASSIGNMENT_EXPIRED' });
  await store.settle(
    workerId,
    first.assignmentId,
    {
      protocolVersion: 1,
      incarnationId,
      generation: first.generation,
      leaseToken: first.leaseToken,
      status: 'rejected',
      error: 'uncertain mutation',
    },
    undefined,
    undefined,
    true,
  );
  expect(
    await redis.get(`codeapi:bridge:v1:worker:${workerId}:lock`),
  ).toBeNull();
  const b = dispatch('b');
  const next = (await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    0,
  ))!;
  expect(next.request).toMatchObject({ workspaceId: 'b' });
  await settle(next);
  await b;
  await expect(dispatch('a')).rejects.toMatchObject({
    code: 'WORKSPACE_QUARANTINED',
  });
});

test('post-settlement fences are authenticated, idempotent, and invalidated by reset', async () => {
  await register();
  const pending = dispatch('a');
  const assignment = (await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    0,
  ))!;
  await settle(assignment, false);
  await pending; // Result is committed, but local cleanup remains outstanding.
  const receiptKey = `codeapi:bridge:v1:assignment:${assignment.assignmentId}:workspace-fence-owner`;
  expect(await redis.ttl(receiptKey)).toBeGreaterThan(0);
  expect(
    JSON.parse((await redis.hget(receiptKey, 'metadata'))!),
  ).not.toHaveProperty('request');
  const resultKey = `codeapi:bridge:v1:assignment:${assignment.assignmentId}:settlement`;
  const originalResult = await redis.get(resultKey);
  const intent = {
    protocolVersion: 1 as const,
    incarnationId,
    generation: assignment.generation,
    leaseToken: assignment.leaseToken,
    status: 'rejected' as const,
    error: 'local cleanup failed after commit',
  };
  await expect(
    store.settle(
      workerId,
      assignment.assignmentId,
      { ...intent, leaseToken: 'forged' },
      undefined,
      undefined,
      true,
    ),
  ).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
  await expect(
    store.settle(
      workerId,
      assignment.assignmentId,
      intent,
      undefined,
      'different-principal',
      true,
    ),
  ).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
  await store.settle(
    workerId,
    assignment.assignmentId,
    intent,
    undefined,
    undefined,
    true,
  );
  await store.settle(
    workerId,
    assignment.assignmentId,
    intent,
    undefined,
    undefined,
    true,
  );
  expect(await redis.get(resultKey)).toBe(originalResult);
  await expect(dispatch('a')).rejects.toMatchObject({
    code: 'WORKSPACE_QUARANTINED',
  });
  await store.resetWorkspace(
    workerId,
    incarnationId,
    `native-workspace:${workspaceIsolationKey('a')}`,
  );
  await expect(
    store.settle(
      workerId,
      assignment.assignmentId,
      intent,
      undefined,
      undefined,
      true,
    ),
  ).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
  const next = dispatch('a');
  const nextAssignment = (await store.lease(
    workerId,
    incarnationId,
    1000,
    undefined,
    undefined,
    0,
  ))!;
  await settle(nextAssignment);
  await next;
});

for (const mode of ['validated', 'invalid', 'external finalizer'] as const) {
  test(`cleanup without the original dispatch waiter: ${mode}`, async () => {
    await register();
    // Pause only the API caller, not the replica handling worker settlements.
    const caller = store as unknown as { waitForSettlement: (...args: unknown[]) => Promise<unknown> };
    const wait = caller.waitForSettlement;
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    caller.waitForSettlement = async (...args) => {
      await paused;
      return wait.apply(store, args);
    };
    const pending = mode === 'external finalizer'
      ? store.dispatch({
          workerId,
          signal: new AbortController().signal,
          deadlineAtMs: Date.now() + 3000,
          body: {} as never,
          headers: {},
          workspaceRequest: {
            protocolVersion: BRIDGE_PROTOCOL_VERSION,
            operation: 'read_file', workspaceId: 'a', path: 'file.txt',
          },
          finalize: async () => { throw new Error('external finalization failed'); },
        })
      : dispatch('a');
    void pending.catch(() => undefined);
    try {
      const replica = new RedisBridgeStore(redis, 60, 1000, 2);
      const assignment = (await replica.lease(workerId, incarnationId, 1000, undefined, undefined, 0))!;
      const { assignmentId, leaseToken, generation } = assignment;
      await replica.acknowledgeLease(workerId, incarnationId, assignmentId, generation, leaseToken);
      const owner = { protocolVersion: BRIDGE_PROTOCOL_VERSION, incarnationId, generation, leaseToken };
      await replica.settle(workerId, assignmentId, {
        ...owner,
        status: 'fulfilled',
        result: {
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          operation: 'read_file',
          workspaceId: 'a', path: mode === 'invalid' ? 'wrong.txt' : 'file.txt', content: 'fixture',
          startLine: 1, endLine: 1, truncated: false,
        },
      });
      const pattern = `codeapi:bridge:v1:worker:${workerId}:workspace:*:quarantined`;
      expect(await redis.keys(pattern)).toHaveLength(1);
      await replica.confirmWorkspaceCleanup(workerId, assignmentId, {
        ...owner, status: 'rejected', error: 'local cleanup confirmed',
      });
      expect(await redis.keys(pattern)).toHaveLength(mode === 'validated' ? 0 : 1);
    } finally {
      caller.waitForSettlement = wait;
      resume();
      if (mode === 'validated') await expect(pending).resolves.toMatchObject({ status: 'fulfilled' });
      else await expect(pending).rejects.toThrow();
    }
  });
}

test('confirmed-stop recovery releases slot capacity but keeps the uncertain root fenced', async () => {
  await register();
  const pending = dispatch('a');
  const running = (await store.lease(workerId, incarnationId, 1000, undefined, undefined, 0))!;
  await store.acknowledgeLease(workerId, incarnationId, running.assignmentId, running.generation, running.leaseToken);
  await store.recoverStoppedWorker(workerId, incarnationId);
  await expect(pending).resolves.toMatchObject({ status: 'rejected' });
  expect(await redis.exists(`codeapi:bridge:v1:worker:${workerId}:workspace-slots`)).toBe(0);
  const fences = await redis.keys(`codeapi:bridge:v1:worker:${workerId}:workspace:*:quarantined`);
  expect(fences).toHaveLength(1);
  expect(await redis.get(fences[0])).toBe(`quarantined:${running.assignmentId}`);
});
