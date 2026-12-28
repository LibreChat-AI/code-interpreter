import { afterEach, expect, spyOn, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import RedisMock from 'ioredis-mock';
import Redis from 'ioredis';
import { BRIDGE_DRAIN_KEY, RedisBridgeStore } from '../bridge/store';
import { BridgeAdmissionQueue } from '../bridge/admission';
import { credentialDigestKey, RedisBridgePairingStore, workerIdentityKey } from '../bridge/pairing';
import { createBridgeIdentity, signBridgeRequest } from '../../../packages/code/src/identity';
import type { CodeBridgeAssignment } from '../bridge/store';
import { workspaceDetachedCommandKey } from '../../../packages/code/src/protocol';
import type { BridgeRejectedSettlement, BridgeWorkspaceToolOperation, WorkspaceToolRequest } from '../../../packages/code/src/protocol';
import { RedisWorkspaceRequests } from './requests';
import type { StoredWorkspaceRequest } from './requests';
import { admissionTransitionAttributes } from './outcome';
import { workspaceRequestCoordinationScope } from './coordination';
import type { WorkspaceRequestCoordinationPolicy } from './coordination';

const testRedisUrl = process.env.BRIDGE_TEST_REDIS_URL;
const redis = testRedisUrl !== undefined && testRedisUrl.length > 0
  ? new Redis(testRedisUrl)
  : new RedisMock() as unknown as Redis;
const bridge = new RedisBridgeStore(redis, 600, 1000, 3);
const owner = { tenantId: 'tenant', userId: 'user' };
const workerId = 'durable-worker';
const incarnationId = 'incarnation-00000001';
const requestId = 'request-00000000001';
const activeKey = 'codeapi:workspace-requests:v1:active';
const queueKey = `codeapi:bridge:v1:worker:${workerId}:admission`;

// Only a disposable test Redis may be supplied.
afterEach(async () => { await redis.flushall(); });

async function setup(
  slots = 1,
  lanes = false,
  detached = false,
  lifecycle?: 'explicit' | 'worker-only',
  worktreeOwnerScope?: true,
): Promise<RedisWorkspaceRequests> {
  const operations: BridgeWorkspaceToolOperation[] = ['read_file', 'execute_command', 'list_files', 'search_text', 'preview_edit'];
  if (lifecycle) operations.push('create_worktree', 'remove_worktree');
  const generation = await bridge.register({ protocolVersion: 1, workerId, incarnationId,
    capabilities: {
      sandboxProfile: 'native-srt', statefulWorkspace: false, runtimes: ['bash'],
      ...(slots > 1 ? { workspaceLeaseSlots: slots, requiresReadyConfirmation: true } : {}),
      workspaceTools: { protocolVersion: 1, operations, worktreeOwnerScope,
        workspaces: [
          {
            id: 'primary',
            ...(lanes ? { workspaceScopes: ['git_linked_worktree' as const] } : {}),
            ...(lifecycle === 'explicit' ? { operations } : {}),
          },
          { id: 'independent' },
        ],
        ...(detached ? { commandFeatures: ['detached' as const] } : {}) },
    },
  });
  if (slots > 1) await bridge.confirmReady(workerId, incarnationId, generation);
  return new RedisWorkspaceRequests(redis, bridge);
}

function submit(requests: RedisWorkspaceRequests, id = requestId, workspaceId = 'primary'): ReturnType<RedisWorkspaceRequests['submit']> {
  return requests.submit({ owner, requestId: id, workerId, requireTenantBinding: false,
    request: { protocolVersion: 1, operation: 'read_file', workspaceId, path: 'README.md' },
    queueWaitMs: 300_000, executionTimeoutMs: 30_000,
  });
}

async function tick(requests: RedisWorkspaceRequests): Promise<void> {
  const keys = await redis.zrange(activeKey, 0, -1);
  for (const key of keys) await redis.zadd(activeKey, 0, key);
  await requests.reconcile();
}

async function settle(assignment: CodeBridgeAssignment, fulfilled = true): Promise<void> {
  await bridge.acknowledgeLease(workerId, incarnationId, assignment.assignmentId,
    assignment.generation, assignment.leaseToken);
  await bridge.settle(workerId, assignment.assignmentId, {
    protocolVersion: 1, incarnationId, generation: assignment.generation,
    leaseToken: assignment.leaseToken,
    ...(fulfilled ? { status: 'fulfilled' as const, result: { protocolVersion: 1, operation: 'read_file', workspaceId: (assignment.request as { workspaceId: string }).workspaceId, path: 'README.md', content: 'hello', startLine: 1, endLine: 1, truncated: false } }
      : { status: 'rejected' as const, error: 'stopped' }),
  });
}

async function mutateRecord(update: (record: Record<string, unknown>) => void): Promise<void> {
  const key = (await redis.zrange(activeKey, 0, -1))[0];
  const record = JSON.parse((await redis.hget(key, 'record'))!);
  update(record);
  await redis.hset(key, 'record', JSON.stringify(record));
}

const commandFailure = { stage: 'dispatch', reason: 'executor_rejected', osCode: 'EAGAIN', errorName: 'Error' } as const;

async function rejectCommand(
  extra: Record<string, unknown>,
  transitions: StoredWorkspaceRequest[] = [],
  settle = true,
): Promise<{ requests: RedisWorkspaceRequests; assignment: CodeBridgeAssignment; rejection: BridgeRejectedSettlement }> {
  await setup();
  const requests = new RedisWorkspaceRequests(redis, bridge, record => { transitions.push(record); });
  await requests.submit({ owner, requestId, workerId, requireTenantBinding: false,
    request: { protocolVersion: 1, operation: 'execute_command', workspaceId: 'primary', command: 'echo token=secret' },
    queueWaitMs: 300_000, executionTimeoutMs: 35_000,
  });
  await tick(requests);
  const assignment = (await bridge.lease(workerId, incarnationId, 0))!;
  await bridge.acknowledgeLease(workerId, incarnationId, assignment.assignmentId, assignment.generation, assignment.leaseToken);
  const rejection = {
    protocolVersion: 1 as const, incarnationId, generation: assignment.generation, leaseToken: assignment.leaseToken,
    status: 'rejected' as const, errorCode: 'COMMAND_UNAVAILABLE' as const, error: 'Native executor request failed', ...extra,
  };
  if (settle) await bridge.settle(workerId, assignment.assignmentId, rejection);
  return { requests, assignment, rejection };
}

async function storedSettlement(assignment: CodeBridgeAssignment): Promise<Record<string, unknown>> {
  return JSON.parse((await redis.get(`codeapi:bridge:v1:assignment:${assignment.assignmentId}:settlement`))!);
}

test('a rejected command stores, logs and returns the cause its worker reported', async () => {
  const transitions: StoredWorkspaceRequest[] = [];
  const { requests, assignment } = await rejectCommand({ commandFailure }, transitions);
  expect((await storedSettlement(assignment)).commandFailure).toEqual(commandFailure);
  await tick(requests);
  expect(await requests.get(owner, requestId)).toMatchObject({
    state: 'failed',
    error: { code: 'COMMAND_UNAVAILABLE', message: 'Native executor request failed', commandFailure },
  });
  const failed = transitions.find(record => record.state === 'failed');
  expect(failed).toBeDefined();
  const attributes = admissionTransitionAttributes(failed!);
  expect(attributes).toMatchObject({
    'codeapi.admission.state': 'failed',
    'codeapi.admission.error_code': 'COMMAND_UNAVAILABLE',
    'codeapi.command_failure.stage': 'dispatch',
    'codeapi.command_failure.reason': 'executor_rejected',
    'codeapi.command_failure.os_code': 'EAGAIN',
    'codeapi.command_failure.error_name': 'Error',
  });
  expect(attributes).not.toHaveProperty(['codeapi.command_failure.node_code']);
});

test.each([
  ['an older worker', {}],
  ['an unknown stage', { commandFailure: { ...commandFailure, stage: 'future_stage' } }],
  ['a non-object', { commandFailure: '/private/path: spawn EAGAIN' }],
])('a rejected command from %s settles without a cause', async (_case, extra) => {
  const transitions: StoredWorkspaceRequest[] = [];
  const { requests, assignment } = await rejectCommand(extra, transitions);
  expect(await storedSettlement(assignment)).not.toHaveProperty('commandFailure');
  await tick(requests);
  const status = await requests.get(owner, requestId);
  expect(status).toMatchObject({ state: 'failed', error: { code: 'COMMAND_UNAVAILABLE', message: 'Native executor request failed' } });
  expect(status?.error).not.toHaveProperty('commandFailure');
  const failed = transitions.find(record => record.state === 'failed');
  expect(failed).toBeDefined();
  expect(Object.keys(admissionTransitionAttributes(failed!)).some(key => key.startsWith('codeapi.command_failure.'))).toBe(false);
});

test('a rejected command keeps the valid fields of its cause and drops the rest', async () => {
  const { requests, assignment } = await rejectCommand({
    commandFailure: { ...commandFailure, osCode: 'EPRIVATE', nodeCode: 'ERR_PRIVATE_VALUE', message: 'token=secret' },
  });
  const kept = { stage: 'dispatch', reason: 'executor_rejected', errorName: 'Error' } as const;
  expect((await storedSettlement(assignment)).commandFailure).toEqual(kept);
  await tick(requests);
  expect((await requests.get(owner, requestId))?.error)
    .toEqual({ code: 'COMMAND_UNAVAILABLE', message: 'Native executor request failed', commandFailure: kept });
});

test('a retried rejection is accepted whichever way each replica handled its cause', async () => {
  const { assignment, rejection } = await rejectCommand({ commandFailure });
  await bridge.settle(workerId, assignment.assignmentId, rejection);
  // A replica that predates the field stores the worker's cause as sent, valid or not.
  const futureCause: Record<string, unknown> = { commandFailure: { ...commandFailure, stage: 'future_stage' } };
  const unvalidated = { ...rejection, ...futureCause };
  const key = `codeapi:bridge:v1:assignment:${assignment.assignmentId}:settlement`;
  await redis.set(key, JSON.stringify(unvalidated), 'KEEPTTL');
  await bridge.settle(workerId, assignment.assignmentId, unvalidated);
  const { commandFailure: _commandFailure, ...withoutCause } = rejection;
  await bridge.settle(workerId, assignment.assignmentId, withoutCause);
  await expect(bridge.settle(workerId, assignment.assignmentId, { ...rejection, error: 'different failure' }))
    .rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
  expect(await redis.get(key)).toBe(JSON.stringify(unvalidated));
});

test('a rejection racing a replica that retains the original cause still settles', async () => {
  const { requests, assignment, rejection } = await rejectCommand({
    commandFailure: { ...commandFailure, nodeCode: 'ERR_PRIVATE_VALUE' },
  }, [], false);
  const key = `codeapi:bridge:v1:assignment:${assignment.assignmentId}:settlement`;
  const original = redis.eval.bind(redis);
  const evaluation = spyOn(redis, 'eval').mockImplementation((async (...args: Parameters<Redis['eval']>) => {
    if (args[3] === key && String(args[0]).includes("local existing = redis.call('GET', KEYS[2])")) {
      await redis.set(key, JSON.stringify(rejection), 'EX', 60, 'NX');
    }
    return original(...args);
  }) as Redis['eval']);
  try {
    await bridge.settle(workerId, assignment.assignmentId, rejection);
  } finally {
    evaluation.mockRestore();
  }
  await tick(requests);
  expect((await requests.get(owner, requestId))?.error?.commandFailure).toEqual(commandFailure);
});

test('submission is idempotent across replicas, scoped by principal, and conflicts do not move FIFO position', async () => {
  const requests = await setup();
  await submit(requests);
  await submit(requests, 'request-00000000002');
  const replica = new RedisWorkspaceRequests(redis, bridge);
  expect((await submit(replica)).queuePosition).toBe(1);
  expect(await redis.zcard(queueKey)).toBe(2);
  await expect(submit(replica, requestId, 'independent')).rejects.toThrow('different work');
  expect(await replica.get({ ...owner, userId: 'someone-else' }, requestId)).toBeUndefined();
  expect(await replica.cancel({ ...owner, tenantId: 'someone-else' }, requestId)).toBeUndefined();
});

test('restart before dispatch preserves the queue and starts a full execution budget after sixty seconds waiting', async () => {
  const requests = await setup();
  await submit(requests);
  const key = (await redis.zrange(activeKey, 0, -1))[0];
  await mutateRecord(record => {
    record.createdAtMs = Number(record.createdAtMs) - 60_000;
    record.queueDeadlineAtMs = Number(record.queueDeadlineAtMs) - 60_000;
  });
  const record = JSON.parse((await redis.hget(key, 'record'))!);
  await redis.hset(key, 'queueDeadlineAtMs', record.queueDeadlineAtMs);
  const restarted = new RedisWorkspaceRequests(redis, new RedisBridgeStore(redis));
  await tick(restarted);
  const assignment = await bridge.lease(workerId, incarnationId, 0);
  expect(assignment).toBeDefined();
  expect(assignment!.remainingMs).toBeGreaterThan(29_000);
  // Mock Redis TIME has subsecond clock skew. Execution still receives its full budget.
  expect((await restarted.get(owner, requestId))?.queueWaitMs).toBeGreaterThan(59_000);
  await settle(assignment!);
  await tick(restarted);
  expect(await restarted.get(owner, requestId)).toMatchObject({ state: 'completed', result: { content: 'hello' } });
});

test.each([false, true])('restart around admission acknowledgement never enqueues another assignment (ack=%s)', async acknowledged => {
  const requests = await setup();
  await submit(requests);
  await tick(requests);
  const assignment = await bridge.lease(workerId, incarnationId, 0);
  if (acknowledged) await bridge.acknowledgeLease(workerId, incarnationId, assignment!.assignmentId,
    assignment!.generation, assignment!.leaseToken);
  const restarted = new RedisWorkspaceRequests(redis, new RedisBridgeStore(redis));
  await tick(restarted);
  await submit(restarted);
  expect((await bridge.lease(workerId, incarnationId, 0))?.assignmentId).toBe(assignment!.assignmentId);
  expect(await redis.llen(`codeapi:bridge:v1:worker:${workerId}:incarnation:${incarnationId}:assignments`)).toBe(0);
  await settle(assignment!);
  await tick(restarted);
  expect((await restarted.get(owner, requestId))?.state).toBe('completed');
});

test('a lost enqueue acknowledgement is reconciled rather than replayed', async () => {
  const requests = await setup();
  await submit(requests);
  const original = redis.eval.bind(redis);
  const failure = spyOn(redis, 'eval').mockImplementation((async (...args: Parameters<Redis['eval']>) => {
    const result = await original(...args);
    if (String(args[0]).includes('\'state\', \'admitted\', \'assignment\'')) throw new Error('lost acknowledgement');
    return result;
  }) as Redis['eval']);
  try { await expect(tick(requests)).rejects.toThrow('lost acknowledgement'); } finally { failure.mockRestore(); }
  const assignment = await bridge.lease(workerId, incarnationId, 0);
  expect(assignment).toBeDefined();
  await tick(new RedisWorkspaceRequests(redis, bridge));
  expect((await requests.get(owner, requestId))?.state).toBe('admitted');
  await settle(assignment!);
  await tick(requests);
  expect((await requests.get(owner, requestId))?.state).toBe('completed');
});

test('cancel before admission is durable and does not dispatch', async () => {
  const requests = await setup();
  await submit(requests);
  await requests.cancel(owner, requestId);
  await tick(new RedisWorkspaceRequests(redis, bridge));
  expect((await requests.get(owner, requestId))?.state).toBe('cancelled');
  expect(await bridge.lease(workerId, incarnationId, 0)).toBeUndefined();
  expect(await redis.zcard(queueKey)).toBe(0);
});

test('cancel racing a persisted fulfillment returns the winning result without consuming it', async () => {
  const requests = await setup();
  await submit(requests); await tick(requests);
  const assignment = (await bridge.lease(workerId, incarnationId, 0))!;
  await settle(assignment);
  await requests.cancel(owner, requestId);
  await tick(new RedisWorkspaceRequests(redis, bridge));
  const statuses = await Promise.all([requests.get(owner, requestId), requests.get(owner, requestId), requests.cancel(owner, requestId)]);
  for (const status of statuses) expect(status).toMatchObject({ state: 'completed', result: { content: 'hello' } });
  expect(await bridge.lease(workerId, incarnationId, 0)).toBeUndefined();
});

test('restart after result persistence repeats only idempotent cleanup', async () => {
  const requests = await setup();
  await submit(requests); await tick(requests);
  const assignment = (await bridge.lease(workerId, incarnationId, 0))!;
  await settle(assignment);
  const cleanup = spyOn(bridge, 'finishDurableWorkspaceTool').mockRejectedValue(new Error('process stopped'));
  try { await expect(tick(requests)).rejects.toThrow('process stopped'); } finally { cleanup.mockRestore(); }
  expect((await requests.get(owner, requestId))?.state).toBe('completed');
  await tick(new RedisWorkspaceRequests(redis, bridge));
  expect(await redis.zcard(activeKey)).toBe(0);
  await submit(requests);
  expect(await bridge.lease(workerId, incarnationId, 0)).toBeUndefined();
});

test('pending work rejects a replacement worker incarnation and never transfers to it', async () => {
  const requests = await setup();
  await submit(requests);
  await bridge.register({ protocolVersion: 1, workerId, incarnationId: 'replacement-00001',
    capabilities: { sandboxProfile: 'native-srt', statefulWorkspace: false, runtimes: [],
      workspaceTools: { protocolVersion: 1, operations: ['read_file'], workspaces: [{ id: 'primary' }] } },
  });
  await tick(requests);
  expect(await requests.get(owner, requestId)).toMatchObject({ state: 'failed', error: { code: 'WORKER_FENCED' } });
});

test('durable requests preserve negotiated independent-root concurrency', async () => {
  const requests = await setup(2);
  await submit(requests); await submit(requests, 'request-00000000002', 'independent');
  await tick(requests); await tick(requests);
  const first = await bridge.lease(workerId, incarnationId, 0, undefined, undefined, 0);
  const second = await bridge.lease(workerId, incarnationId, 0, undefined, undefined, 1);
  expect(first).toBeDefined(); expect(second).toBeDefined();
  await settle(first!); await settle(second!); await tick(requests);
  expect((await requests.get(owner, requestId))?.state).toBe('completed');
  expect((await requests.get(owner, 'request-00000000002'))?.state).toBe('completed');
});

test.each([1, 2])('restart after capacity reservation refreshes its own reservation without duplicating work (slots=%s)', async slots => {
  const requests = await setup(slots);
  await submit(requests);
  const generation = spyOn(redis, 'incr').mockRejectedValue(new Error('process stopped before enqueue'));
  try { await expect(tick(requests)).rejects.toThrow('process stopped before enqueue'); } finally { generation.mockRestore(); }
  expect((await requests.get(owner, requestId))?.state).toBe('queued');
  await redis.pexpire(`codeapi:bridge:v1:worker:${workerId}:lock`, 5000);
  await tick(new RedisWorkspaceRequests(redis, bridge));
  const assignment = await bridge.lease(workerId, incarnationId, 0, undefined, undefined, slots === 1 ? undefined : 0);
  expect(assignment).toBeDefined();
  expect(await redis.pttl(`codeapi:bridge:v1:worker:${workerId}:lock`)).toBeGreaterThan(30_000);
});

test.each([1, 2])('a stale coordinator cannot acquire capacity or dispatch (slots=%s)', async slots => {
  const requests = await setup(slots); await submit(requests);
  const key = (await redis.zrange(activeKey, 0, -1))[0];
  const record = JSON.parse((await redis.hget(key, 'record'))!);
  await redis.set(`${key}:claim`, 'new-owner', 'PX', 10000);
  await bridge.advanceDurableWorkspaceTool(record, { key, claimKey: `${key}:claim`, token: 'old-owner' });
  expect(await bridge.lease(workerId, incarnationId, 0)).toBeUndefined();
  expect((await requests.get(owner, requestId))?.state).toBe('queued');
  expect(await redis.get(`codeapi:bridge:v1:worker:${workerId}:lock`)).toBeNull();
  expect(await redis.hlen(`codeapi:bridge:v1:worker:${workerId}:workspace-slots`)).toBe(0);
});

test('a queued deadline expires as definitely unstarted work', async () => {
  const requests = await setup(); await submit(requests);
  const key = (await redis.zrange(activeKey, 0, -1))[0];
  await mutateRecord(record => { record.queueDeadlineAtMs = Date.now() - 1; });
  await redis.hset(key, 'queueDeadlineAtMs', Date.now() - 1);
  await tick(requests);
  expect(await requests.get(owner, requestId)).toMatchObject({ state: 'failed', error: { code: 'WORKSPACE_QUEUE_TIMEOUT' } });
  expect(await bridge.lease(workerId, incarnationId, 0)).toBeUndefined();
});

test('an expired acknowledged command is unknown, remains fenced, and is not re-enqueued on restart', async () => {
  const requests = await setup(); await submit(requests); await tick(requests);
  const assignment = (await bridge.lease(workerId, incarnationId, 0))!;
  await bridge.acknowledgeLease(workerId, incarnationId, assignment.assignmentId, assignment.generation, assignment.leaseToken);
  const key = (await redis.zrange(activeKey, 0, -1))[0];
  const stored = JSON.parse((await redis.hget(key, 'assignment'))!);
  stored.expiresAt = new Date(Date.now() - 1).toISOString();
  await redis.hset(key, 'assignment', JSON.stringify(stored));
  await tick(new RedisWorkspaceRequests(redis, bridge));
  expect(await requests.get(owner, requestId)).toMatchObject({ state: 'failed', error: { code: 'ASSIGNMENT_EXPIRED' } });
  await submit(requests);
  expect(await redis.llen(`codeapi:bridge:v1:worker:${workerId}:incarnation:${incarnationId}:assignments`)).toBe(0);
  expect(await redis.get(`codeapi:bridge:v1:worker:${workerId}:workspace:${createHash('sha256').update('native-workspace:primary').digest('hex')}:quarantined`)).toBe(assignment.assignmentId);
});

test('cancel during command execution waits for clean rejection and does not replay', async () => {
  const requests = await setup();
  await requests.submit({ owner, requestId, workerId, requireTenantBinding: false,
    request: { protocolVersion: 1, operation: 'execute_command', workspaceId: 'primary', command: 'sleep 30' },
    queueWaitMs: 300_000, executionTimeoutMs: 35_000,
  });
  await tick(requests);
  const assignment = (await bridge.lease(workerId, incarnationId, 0))!;
  await bridge.acknowledgeLease(workerId, incarnationId, assignment.assignmentId, assignment.generation, assignment.leaseToken);
  await requests.cancel(owner, requestId);
  const cancelling = tick(requests);
  const deadline = Date.now() + 1000;
  while (!await bridge.cancelled(workerId, incarnationId, assignment.assignmentId)) {
    if (Date.now() >= deadline) throw new Error('Worker never received cancellation');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  await settle(assignment, false);
  await cancelling;
  expect((await requests.get(owner, requestId))?.state).toBe('cancelled');
});

test('restart between workspace commit and cleanup preserves the result and releases the same assignment', async () => {
  const requests = await setup(); await submit(requests); await tick(requests);
  const assignment = (await bridge.lease(workerId, incarnationId, 0))!; await settle(assignment);
  const original = redis.eval.bind(redis);
  let failed = false;
  const failure = spyOn(redis, 'eval').mockImplementation((async (...args: Parameters<Redis['eval']>) => {
    if (!failed && String(args[0]).includes('local queued = redis.call(\'LREM\'')) {
      failed = true; throw new Error('process stopped after commit');
    }
    return original(...args);
  }) as Redis['eval']);
  try { await expect(tick(requests)).rejects.toThrow('process stopped after commit'); } finally { failure.mockRestore(); }
  await tick(new RedisWorkspaceRequests(redis, bridge));
  expect((await requests.get(owner, requestId))?.state).toBe('completed');
  expect(await redis.zcard(activeKey)).toBe(0);
});

test('simultaneous submissions from replicas keep one request identity and one FIFO entry', async () => {
  const requests = await setup();
  const replica = new RedisWorkspaceRequests(redis, bridge);
  const statuses = await Promise.all([submit(requests), submit(replica)]);
  for (const status of statuses) expect(status).toMatchObject({ requestId, state: 'queued', queuePosition: 1 });
  expect(await redis.zcard(queueKey)).toBe(1);
  expect(await redis.zcard(activeKey)).toBe(1);
  await tick(requests);
  expect(await bridge.lease(workerId, incarnationId, 0)).toBeDefined();
});

test.each([false, true])('temporary registration loss preserves FIFO until the original worker reconnects (replacement=%s)', async replacement => {
  const requests = await setup();
  await submit(requests); await submit(requests, 'request-00000000002');
  // Registration/readiness TTL expiry, without losing accepted work.
  const worker = `codeapi:bridge:v1:worker:${workerId}`;
  await redis.del(worker, `${worker}:incarnation`, `${worker}:ready`);
  const restarted = new RedisWorkspaceRequests(redis, bridge);
  await tick(restarted);
  expect(await restarted.get(owner, requestId)).toMatchObject({ state: 'queued', queuePosition: 1 });
  expect(await redis.zcard(activeKey)).toBe(2);
  if (replacement) {
    await bridge.register({ protocolVersion: 1, workerId, incarnationId: 'replacement-00001',
      capabilities: { sandboxProfile: 'native-srt', statefulWorkspace: false, runtimes: [],
        workspaceTools: { protocolVersion: 1, operations: ['read_file'], workspaces: [{ id: 'primary' }] } },
    });
    await tick(restarted);
    expect(await restarted.get(owner, requestId)).toMatchObject({ state: 'failed', error: { code: 'WORKER_FENCED' } });
    expect(await bridge.lease(workerId, 'replacement-00001', 0)).toBeUndefined();
  } else {
    await setup(); await tick(restarted);
    const assignment = (await bridge.lease(workerId, incarnationId, 0))!;
    expect(assignment).toBeDefined();
    await settle(assignment); await tick(restarted);
    expect((await restarted.get(owner, requestId))?.state).toBe('completed');
  }
});

test('an offline worker cannot extend the queue deadline', async () => {
  const requests = await setup(); await submit(requests);
  const worker = `codeapi:bridge:v1:worker:${workerId}`;
  await redis.del(worker, `${worker}:incarnation`, `${worker}:ready`);
  await tick(requests);
  expect((await requests.get(owner, requestId))?.state).toBe('queued');
  await mutateRecord(record => { record.queueDeadlineAtMs = Date.now() - 1; });
  await tick(requests);
  expect(await requests.get(owner, requestId)).toMatchObject({ state: 'failed', error: { code: 'WORKSPACE_QUEUE_TIMEOUT' } });
  expect(await redis.zcard(activeKey)).toBe(0);
});

test('durable reset epochs outlive their receipts and reject late quarantine after reset', async () => {
  const requests = await setup(2); await submit(requests); await tick(requests);
  const assignment = (await bridge.lease(workerId, incarnationId, 0, undefined, undefined, 0))!;
  await settle(assignment); await tick(requests);
  const receipt = `codeapi:bridge:v1:assignment:${assignment.assignmentId}:workspace-fence-owner`;
  const fence = `codeapi:bridge:v1:worker:${workerId}:workspace:${createHash('sha256').update('native-workspace:primary').digest('hex')}:quarantined`;
  expect(await redis.pttl(`${fence}:epoch`)).toBeGreaterThanOrEqual(await redis.pttl(receipt) - 50);
  expect(await redis.pttl(`${fence}:epoch`)).toBeGreaterThan(86_000_000);
  // Simulate execution-ownership TTL expiry. The durable receipt and epoch survive.
  await redis.del(`codeapi:bridge:v1:worker:${workerId}:workspace-slots`,
    `codeapi:bridge:v1:worker:${workerId}:lock`, `codeapi:bridge:v1:worker:${workerId}:lock:incarnation`);
  await bridge.resetWorkspace(workerId, incarnationId, 'native-workspace:primary');
  await submit(requests, 'request-00000000002'); await tick(requests);
  const next = (await bridge.lease(workerId, incarnationId, 0, undefined, undefined, 0))!;
  await expect(bridge.settle(workerId, assignment.assignmentId, {
    protocolVersion: 1, incarnationId, generation: assignment.generation, leaseToken: assignment.leaseToken,
    status: 'rejected', error: 'delayed local cleanup failure',
  }, undefined, undefined, true)).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
  expect(await redis.get(fence)).toBe(next.assignmentId);
  await settle(next); await tick(requests);
  expect((await requests.get(owner, 'request-00000000002'))?.state).toBe('completed');
});

const coordinationPolicy: WorkspaceRequestCoordinationPolicy = {
  bridgeEnabled: true, backend: 'remote-bridge', executionProfile: 'default', authMode: 'paired',
  configuredWorkerId: '', dynamicWorkers: true, maxWorkspaceLeaseSlots: 2, maxCommandTimeoutMs: 30_000,
};

test('disabled bridges do not participate and each scheduling policy has an isolated scope', () => {
  expect(workspaceRequestCoordinationScope({ ...coordinationPolicy, bridgeEnabled: false })).toBeUndefined();
  const scope = workspaceRequestCoordinationScope(coordinationPolicy);
  expect(workspaceRequestCoordinationScope({ ...coordinationPolicy })).toBe(scope);
  const variants: Partial<WorkspaceRequestCoordinationPolicy>[] = [
    { maxWorkspaceLeaseSlots: 1 }, { backend: 'http' }, { executionProfile: 'stateful' },
    { authMode: 'static' }, { configuredWorkerId: 'another' }, { dynamicWorkers: false },
    { maxCommandTimeoutMs: 60_000 },
  ];
  for (const variant of variants) expect(workspaceRequestCoordinationScope({ ...coordinationPolicy, ...variant })).not.toBe(scope);
});

test('a different policy cannot claim or fail work accepted by a two-slot bridge API', async () => {
  await setup(2);
  const scope = workspaceRequestCoordinationScope(coordinationPolicy)!;
  const requests = new RedisWorkspaceRequests(redis, bridge, undefined, scope);
  await submit(requests);
  const foreignScope = workspaceRequestCoordinationScope({ ...coordinationPolicy, maxWorkspaceLeaseSlots: 1 })!;
  const foreign = new RedisWorkspaceRequests(redis, new RedisBridgeStore(redis), undefined, foreignScope);
  await foreign.reconcile();
  expect((await requests.get(owner, requestId))?.state).toBe('queued');
  expect(await foreign.get(owner, requestId)).toBeUndefined();
  const restarted = new RedisWorkspaceRequests(redis, new RedisBridgeStore(redis, 600, 1000, 2), undefined, scope);
  await restarted.reconcile();
  const assignment = await bridge.lease(workerId, incarnationId, 0, undefined, undefined, 0);
  expect(assignment).toBeDefined();
});

test('a late FIFO response cannot relock a cancelled request after the coordinator timed out', async () => {
  const requests = await setup(); await submit(requests);
  let release!: () => void;
  let entered!: () => void;
  let finished!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const drained = new Promise<void>(resolve => { finished = resolve; });
  const originalHead = BridgeAdmissionQueue.prototype.isHead;
  const originalAdvance = bridge.advanceDurableWorkspaceTool.bind(bridge);
  const head = spyOn(BridgeAdmissionQueue.prototype, 'isHead').mockImplementation(async (worker, id) => {
    const result = await originalHead.call(new BridgeAdmissionQueue(redis), worker, id);
    entered(); await gate; return result;
  });
  const advance = spyOn(bridge, 'advanceDurableWorkspaceTool').mockImplementation(async (...args) => {
    try { return await originalAdvance(...args); } finally { finished(); }
  });
  const pending = tick(requests);
  void pending.catch(() => undefined);
  try {
    await started;
    await expect(pending).rejects.toThrow('Durable workspace transition timed out');
    head.mockRestore(); advance.mockRestore();
    const key = (await redis.zrange(activeKey, 0, -1))[0];
    const claimDeadline = Date.now() + 1000;
    while (await redis.get(`${key}:claim`) != null) {
      if (Date.now() >= claimDeadline) throw new Error('Timed-out coordinator did not release its claim');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await requests.cancel(owner, requestId);
    await tick(new RedisWorkspaceRequests(redis, bridge));
    expect((await requests.get(owner, requestId))?.state).toBe('cancelled');
    expect(await redis.zcard(activeKey)).toBe(0);
    release(); await drained;
    expect(await redis.get(`codeapi:bridge:v1:worker:${workerId}:lock`)).toBeNull();
    await submit(requests, 'request-00000000002'); await tick(requests);
    expect(await bridge.lease(workerId, incarnationId, 0)).toBeDefined();
  } finally { release(); head.mockRestore(); advance.mockRestore(); await drained; }
}, 15_000);

test.each([1, 2])('Redis capacity writes delayed past cancellation cannot strand a reservation (slots=%s)', async slots => {
  const requests = await setup(slots); await submit(requests);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const original = redis.eval.bind(redis);
  let held = false;
  const delay = spyOn(redis, 'eval').mockImplementation((async (...args: Parameters<Redis['eval']>) => {
    const script = String(args[0]);
    if (!held && script.includes('local admissionTime') && !script.includes('local keyCount')) {
      held = true; entered(); await gate;
    }
    return original(...args);
  }) as Redis['eval']);
  const pending = tick(requests);
  void pending.catch(() => undefined);
  try {
    await started;
    const key = (await redis.zrange(activeKey, 0, -1))[0];
    // Expire this claim while its Redis command is still undelivered.
    await redis.del(`${key}:claim`);
    await requests.cancel(owner, requestId);
    await tick(new RedisWorkspaceRequests(redis, bridge));
    expect((await requests.get(owner, requestId))?.state).toBe('cancelled');
    release(); await pending;
    expect(await redis.get(`codeapi:bridge:v1:worker:${workerId}:lock`)).toBeNull();
    expect(await redis.hlen(`codeapi:bridge:v1:worker:${workerId}:workspace-slots`)).toBe(0);
    expect(await redis.zcard(activeKey)).toBe(0);
  } finally { release(); delay.mockRestore(); await pending.catch(() => undefined); }
});

test.each([1, 2])('a durable enqueue refuses lost capacity ownership (slots=%s)', async slots => {
  const requests = await setup(slots); await submit(requests);
  const original = redis.eval.bind(redis);
  const loss = spyOn(redis, 'eval').mockImplementation((async (...args: Parameters<Redis['eval']>) => {
    if (String(args[0]).includes('local keyCount')) {
      await redis.del(`codeapi:bridge:v1:worker:${workerId}:lock`,
        `codeapi:bridge:v1:worker:${workerId}:workspace-slots`);
    }
    return original(...args);
  }) as Redis['eval']);
  try { await tick(requests); } finally { loss.mockRestore(); }
  expect((await requests.get(owner, requestId))?.state).toBe('queued');
  expect(await bridge.lease(workerId, incarnationId, 0, undefined, undefined, slots === 1 ? undefined : 0)).toBeUndefined();
  await tick(requests);
  expect(await bridge.lease(workerId, incarnationId, 0, undefined, undefined, slots === 1 ? undefined : 0)).toBeDefined();
});

test.each([1, 2])('capacity acquisition rejects terminal, cancelled, expired, and unclaimed requests (slots=%s)', async slots => {
  for (const denial of ['terminal', 'cancelled', 'expired', 'unclaimed']) {
    await redis.flushall();
    const requests = await setup(slots); await submit(requests);
    const key = (await redis.zrange(activeKey, 0, -1))[0];
    const record = JSON.parse((await redis.hget(key, 'record'))!);
    const token = 'current-coordinator';
    await redis.set(`${key}:claim`, token, 'PX', 10000);
    if (denial === 'terminal') await redis.hset(key, 'state', 'cancelled');
    if (denial === 'cancelled') await redis.hset(key, 'cancelRequested', '1');
    if (denial === 'expired') await redis.hset(key, 'queueDeadlineAtMs', Date.now() - 2000);
    if (denial === 'unclaimed') await redis.del(`${key}:claim`);
    await bridge.advanceDurableWorkspaceTool(record, { key, claimKey: `${key}:claim`, token });
    expect(await redis.get(`codeapi:bridge:v1:worker:${workerId}:lock`)).toBeNull();
    expect(await redis.hlen(`codeapi:bridge:v1:worker:${workerId}:workspace-slots`)).toBe(0);
    expect(await bridge.lease(workerId, incarnationId, 0, undefined, undefined, slots === 1 ? undefined : 0)).toBeUndefined();
  }
});

test.each([false, true])('quarantine retains the winning durable outcome across two-minute recovery (settled=%s)', async settled => {
  const requests = await setup(2);
  await requests.submit({ owner, requestId, workerId, requireTenantBinding: false,
    request: { protocolVersion: 1, operation: 'execute_command', workspaceId: 'primary', command: 'echo ready' },
    queueWaitMs: 300_000, executionTimeoutMs: 30_000,
  });
  await tick(requests);
  const assignment = (await bridge.lease(workerId, incarnationId, 0, undefined, undefined, 0))!;
  await bridge.acknowledgeLease(workerId, incarnationId, assignment.assignmentId, assignment.generation, assignment.leaseToken);
  const firstError = 'Command stopped before local cleanup';
  const quarantineError = 'Workspace cleanup failed before settlement';
  const envelope = { protocolVersion: 1 as const, incarnationId,
    generation: assignment.generation, leaseToken: assignment.leaseToken,
    status: 'rejected' as const,
  };
  if (settled) await bridge.settle(workerId, assignment.assignmentId, { ...envelope, error: firstError });
  await bridge.settle(workerId, assignment.assignmentId, { ...envelope, error: quarantineError }, undefined, undefined, true);
  const resultKey = `codeapi:bridge:v1:assignment:${assignment.assignmentId}:settlement`;
  const receiptKey = `codeapi:bridge:v1:assignment:${assignment.assignmentId}:workspace-fence-owner`;
  const receipt = JSON.parse((await redis.hget(receiptKey, 'metadata'))!);
  expect(receipt.durableRequestKey).toBe((await redis.zrange(activeKey, 0, -1))[0]);
  const remaining = await redis.pttl(resultKey);
  expect(remaining).toBeGreaterThan(86_000_000);
  expect(await redis.get(`codeapi:bridge:v1:assignment:${assignment.assignmentId}`)).toBeNull();
  // Advance retained storage and the coordinator clock without a two-minute sleep.
  await redis.pexpire(resultKey, Math.max(0, remaining - 120_000));
  const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
  const restarted = new RedisWorkspaceRequests(redis, new RedisBridgeStore(redis, 600, 1000, 2));
  try {
    await tick(restarted);
    expect(await restarted.get(owner, requestId)).toMatchObject({
      state: 'failed', error: { code: 'WORKSPACE_TOOL_REJECTED', message: settled ? firstError : quarantineError },
    });
    expect(await redis.pttl(resultKey)).toBeGreaterThan(85_000_000);
    expect(await redis.zcard(activeKey)).toBe(0);
    await submit(restarted, 'request-00000000002'); await tick(restarted);
    expect(await bridge.lease(workerId, incarnationId, 0, undefined, undefined, 0)).toBeUndefined();
    expect(await restarted.get(owner, 'request-00000000002')).toMatchObject({
      state: 'failed', error: { code: 'WORKSPACE_QUARANTINED' },
    });
  } finally { clock.mockRestore(); }
});

test('queued durable requests retain FIFO workspace metadata across same-incarnation slot changes', async () => {
  const requests = await setup();
  await submit(requests);
  await submit(requests, 'request-00000000002');
  await submit(requests, 'request-00000000003', 'independent');
  await submit(requests);
  await setup(2);
  await tick(requests); await tick(requests);
  const first = (await bridge.lease(workerId, incarnationId, 0, undefined, undefined, 0))!;
  const independent = (await bridge.lease(workerId, incarnationId, 0, undefined, undefined, 1))!;
  expect(first).toBeDefined(); expect(independent).toBeDefined();
  expect(first.request).toMatchObject({ workspaceId: 'primary' });
  expect(independent.request).toMatchObject({ workspaceId: 'independent' });
  expect(await requests.get(owner, 'request-00000000002')).toMatchObject({ state: 'queued', queuePosition: 2 });
  await settle(first); await settle(independent); await tick(requests);
  await bridge.confirmWorkspaceCleanup(workerId, first.assignmentId, {
    protocolVersion: 1, incarnationId, generation: first.generation, leaseToken: first.leaseToken,
    status: 'rejected', error: 'local cleanup confirmed',
  });
  await tick(requests);
  const next = (await bridge.lease(workerId, incarnationId, 0, undefined, undefined, 0))!;
  expect(next).toBeDefined();
  await settle(next); await tick(requests);
  expect((await requests.get(owner, 'request-00000000002'))?.state).toBe('completed');
});

const readOnlyRequests: WorkspaceToolRequest[] = [
  { protocolVersion: 1, operation: 'read_file', workspaceId: 'primary', path: 'README.md' },
  { protocolVersion: 1, operation: 'list_files', workspaceId: 'primary' },
  { protocolVersion: 1, operation: 'search_text', workspaceId: 'primary', query: 'needle' },
  { protocolVersion: 1, operation: 'preview_edit', workspaceId: 'primary', path: 'README.md', oldText: 'old', newText: 'new' },
];
const readCancellationCases = readOnlyRequests.flatMap(request => [1, 2].flatMap(slots =>
  ['unleased', 'claimed', 'acknowledged'].map(phase => ({ request, slots, phase })),
));

test.each(readCancellationCases)('durable read cancellation notifies the worker before closing (%j)', async ({ request, slots, phase }) => {
  const requests = await setup(slots);
  await requests.submit({ owner, requestId, workerId, requireTenantBinding: false,
    request, queueWaitMs: 300_000, executionTimeoutMs: 30_000,
  });
  await tick(requests);
  const slot = slots === 1 ? undefined : 0;
  let assignment = phase === 'unleased' ? undefined : await bridge.lease(workerId, incarnationId, 0, undefined, undefined, slot);
  if (phase === 'acknowledged') await bridge.acknowledgeLease(workerId, incarnationId, assignment!.assignmentId,
    assignment!.generation, assignment!.leaseToken);
  const key = (await redis.zrange(activeKey, 0, -1))[0];
  const stored = JSON.parse((await redis.hget(key, 'assignment'))!);
  await requests.cancel(owner, requestId);
  const cancelling = tick(new RedisWorkspaceRequests(redis, bridge));
  const marker = `codeapi:bridge:v1:assignment:${stored.assignmentId}:cancelled`;
  const limit = Date.now() + 1000;
  try {
    while (await redis.get(marker) !== '1') {
      if (Date.now() >= limit) throw new Error('Read-only worker was never notified');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect((await requests.get(owner, requestId))?.state).toBe('admitted');
    assignment ??= await bridge.lease(workerId, incarnationId, 0, undefined, undefined, slot);
    expect(assignment).toBeDefined();
    expect(await bridge.cancelled(workerId, incarnationId, assignment!.assignmentId)).toBe(true);
    await settle(assignment!, false);
    await cancelling;
    expect(await requests.get(owner, requestId)).toMatchObject({ state: 'cancelled', cancelRequested: true });
    expect(await redis.zcard(activeKey)).toBe(0);
  } finally { await cancelling; }
});

test.each([1, 2])('a durable read cancellation remains cancelled without worker settlement (slots=%s)', async slots => {
  const requests = await setup(slots); await submit(requests); await tick(requests);
  const key = (await redis.zrange(activeKey, 0, -1))[0];
  const stored = JSON.parse((await redis.hget(key, 'assignment'))!);
  await requests.cancel(owner, requestId);
  await tick(new RedisWorkspaceRequests(redis, bridge));
  expect(await redis.get(`codeapi:bridge:v1:assignment:${stored.assignmentId}:cancelled`)).toBe('1');
  expect(await requests.get(owner, requestId)).toMatchObject({ state: 'cancelled', cancelRequested: true });
  expect((await requests.get(owner, requestId))?.error).toBeUndefined();
  expect(await bridge.lease(workerId, incarnationId, 0, undefined, undefined, slots === 1 ? undefined : 0)).toBeUndefined();
  expect(await redis.zcard(activeKey)).toBe(0);
  await submit(requests, 'request-00000000002'); await tick(requests);
  expect(await bridge.lease(workerId, incarnationId, 0, undefined, undefined, slots === 1 ? undefined : 0)).toBeDefined();
}, 10_000);

test('fulfillment racing durable read cancellation keeps the winning result', async () => {
  const requests = await setup(); await submit(requests); await tick(requests);
  const assignment = (await bridge.lease(workerId, incarnationId, 0))!;
  await requests.cancel(owner, requestId);
  const cancelling = tick(requests);
  const marker = `codeapi:bridge:v1:assignment:${assignment.assignmentId}:cancelled`;
  const limit = Date.now() + 1000;
  try {
    while (await redis.get(marker) !== '1') {
      if (Date.now() >= limit) throw new Error('Read-only worker was never notified');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await settle(assignment);
    await cancelling;
    expect(await requests.get(owner, requestId)).toMatchObject({ state: 'completed', result: { content: 'hello' } });
  } finally { await cancelling; }
});

test('queued workspace metadata also permits a same-incarnation return to serial admission', async () => {
  const requests = await setup(2); await submit(requests); await setup(); await tick(requests);
  const assignment = (await bridge.lease(workerId, incarnationId, 0))!;
  expect(assignment).toBeDefined();
  expect(assignment.workspaceLeaseSlot).toBeUndefined();
  await settle(assignment); await tick(requests);
  expect((await requests.get(owner, requestId))?.state).toBe('completed');
});

test('unconfirmed durable mutation cancellation still reports an unknown outcome and retains its fence', async () => {
  const requests = await setup();
  await requests.submit({ owner, requestId, workerId, requireTenantBinding: false,
    request: { protocolVersion: 1, operation: 'execute_command', workspaceId: 'primary', command: 'sleep 30' },
    queueWaitMs: 300_000, executionTimeoutMs: 35_000,
  });
  await tick(requests);
  const assignment = (await bridge.lease(workerId, incarnationId, 0))!;
  await bridge.acknowledgeLease(workerId, incarnationId, assignment.assignmentId, assignment.generation, assignment.leaseToken);
  await requests.cancel(owner, requestId); await tick(requests);
  expect(await requests.get(owner, requestId)).toMatchObject({
    state: 'failed', cancelRequested: true, error: { code: 'ASSIGNMENT_EXPIRED' },
  });
  const fence = `codeapi:bridge:v1:worker:${workerId}:workspace:${createHash('sha256').update('native-workspace:primary').digest('hex')}:quarantined`;
  expect(await redis.get(fence)).toBe(assignment.assignmentId);
}, 10_000);

const lane = { workspaceId: 'primary', worktree: 'review' };

function fenceKey(fence: string): string {
  return `codeapi:bridge:v1:worker:${workerId}:workspace:${createHash('sha256').update(fence).digest('hex')}:quarantined`;
}

const laneFence = fenceKey('native-workspace:\0linked-worktree\0primary\0review');

function submitLane(requests: RedisWorkspaceRequests, id: string, request: Partial<WorkspaceToolRequest>): ReturnType<RedisWorkspaceRequests['submit']> {
  return requests.submit({ owner, requestId: id, workerId, requireTenantBinding: false,
    request: { protocolVersion: 1, ...lane, ...request } as WorkspaceToolRequest,
    queueWaitMs: 300_000, executionTimeoutMs: 30_000,
  });
}

async function leaseAnySlot(): Promise<CodeBridgeAssignment | undefined> {
  for (const slot of [0, 1]) {
    const assignment = await bridge.lease(workerId, incarnationId, 0, undefined, undefined, slot);
    if (assignment != null) return assignment;
  }
  return undefined;
}

function rejection(assignment: CodeBridgeAssignment, error: string): BridgeRejectedSettlement {
  return { protocolVersion: 1 as const, incarnationId, generation: assignment.generation,
    leaseToken: assignment.leaseToken, status: 'rejected' as const, error };
}

test('a rejected lane releases its fence even when its cleanup acknowledgement is lost', async () => {
  const requests = await setup(2, true);
  await submitLane(requests, requestId, { operation: 'execute_command', command: 'git status' });
  await submitLane(requests, 'request-00000000002', { operation: 'list_files' });
  await tick(requests);
  const refused = (await bridge.lease(workerId, incarnationId, 0, undefined, undefined, 0))!;
  expect(await bridge.lease(workerId, incarnationId, 0, undefined, undefined, 1)).toBeUndefined();
  await bridge.acknowledgeLease(workerId, incarnationId, refused.assignmentId, refused.generation, refused.leaseToken);
  // The worker refuses a lane that does not exist, then stops before acknowledging local cleanup.
  await bridge.settle(workerId, refused.assignmentId, {
    ...rejection(refused, 'No linked worktree named review in .worktrees'), errorCode: 'INVALID_REQUEST',
  });
  expect(await redis.get(laneFence)).toBeNull();
  await tick(requests);
  expect(await requests.get(owner, requestId)).toMatchObject({ state: 'failed', error: { code: 'INVALID_REQUEST' } });

  await tick(requests);
  const queued = (await leaseAnySlot())!;
  expect(queued.request).toMatchObject({ operation: 'list_files', worktree: 'review' });
  // A late acknowledgement for the refused assignment never releases the lane's next owner.
  await expect(bridge.confirmWorkspaceCleanup(workerId, refused.assignmentId,
    rejection(refused, 'local cleanup confirmed'))).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
  expect(await redis.get(laneFence)).toBe(queued.assignmentId);
  await settle(queued, false); await tick(requests);
  expect((await requests.get(owner, 'request-00000000002'))?.state).toBe('failed');

  await submit(requests, 'request-00000000003'); await tick(requests);
  const checkout = (await leaseAnySlot())!;
  expect(checkout.request).toMatchObject({ operation: 'read_file', workspaceId: 'primary' });
  expect((checkout.request as WorkspaceToolRequest).worktree).toBeUndefined();
});

test.each(['quarantined after rejection', 'interrupted'])('an uncertain lane outcome still fences the lane and its checkout (%s)', async outcome => {
  const requests = await setup(2, true);
  await submitLane(requests, requestId, { operation: 'execute_command', command: 'git status' });
  await tick(requests);
  const assignment = (await leaseAnySlot())!;
  await bridge.acknowledgeLease(workerId, incarnationId, assignment.assignmentId, assignment.generation, assignment.leaseToken);
  if (outcome === 'interrupted') {
    const key = (await redis.zrange(activeKey, 0, -1))[0];
    const stored = JSON.parse((await redis.hget(key, 'assignment'))!);
    stored.expiresAt = new Date(Date.now() - 1).toISOString();
    await redis.hset(key, 'assignment', JSON.stringify(stored));
  } else {
    // The settlement commits, but the worker cannot clear its local guard and reports the lane instead.
    await bridge.settle(workerId, assignment.assignmentId, rejection(assignment, 'Command failed atomically'));
    await bridge.settle(workerId, assignment.assignmentId, rejection(assignment, 'Workspace requires inspection before reset.'),
      undefined, undefined, true);
  }
  await tick(new RedisWorkspaceRequests(redis, bridge));
  expect((await requests.get(owner, requestId))?.state).toBe('failed');
  expect(await redis.get(laneFence)).toBe(
    outcome === 'interrupted' ? assignment.assignmentId : `quarantined:${assignment.assignmentId}`,
  );

  // Simulate execution-ownership TTL expiry. The lane fence outlives the reservation.
  await redis.del(`codeapi:bridge:v1:worker:${workerId}:workspace-slots`,
    `codeapi:bridge:v1:worker:${workerId}:lock`, `codeapi:bridge:v1:worker:${workerId}:lock:incarnation`);
  await submit(requests, 'request-00000000002'); await tick(requests);
  expect(await requests.get(owner, 'request-00000000002')).toMatchObject({
    state: 'failed', error: { code: 'WORKSPACE_QUARANTINED' },
  });
});

async function completeCommand(assignment: CodeBridgeAssignment): Promise<void> {
  await bridge.acknowledgeLease(workerId, incarnationId, assignment.assignmentId,
    assignment.generation, assignment.leaseToken);
  await bridge.settle(workerId, assignment.assignmentId, {
    protocolVersion: 1, incarnationId, generation: assignment.generation, leaseToken: assignment.leaseToken,
    status: 'fulfilled', result: { protocolVersion: 1, operation: 'execute_command', workspaceId: 'primary',
      exitCode: 0, stdout: assignment.assignmentId, stderr: '', truncated: false, timedOut: false },
  });
  await bridge.confirmWorkspaceCleanup(workerId, assignment.assignmentId, rejection(assignment, 'local cleanup confirmed'));
}

test('a durable detached command runs beside its lane and settles independently', async () => {
  const requests = await setup(2, true, true);
  await submitLane(requests, requestId, { operation: 'execute_command', command: 'git status' });
  await submitLane(requests, 'request-00000000002', { operation: 'execute_command', command: 'npm test', detached: true });
  await submitLane(requests, 'request-00000000003', { operation: 'list_files' });
  await tick(requests); await tick(requests);
  const ordinary = (await bridge.lease(workerId, incarnationId, 0, undefined, undefined, 0))!;
  const background = (await bridge.lease(workerId, incarnationId, 0, undefined, undefined, 1))!;
  expect(ordinary.request).toMatchObject({ command: 'git status', worktree: 'review' });
  expect(background.request).toMatchObject({ command: 'npm test', worktree: 'review', detached: true });
  expect(background.assignmentId.startsWith('durable-')).toBe(true);
  expect((await requests.get(owner, 'request-00000000003'))?.state).toBe('queued');

  const detachedFence = fenceKey(`native-workspace:${workspaceDetachedCommandKey(background.assignmentId)}`);
  expect(await redis.get(laneFence)).toBe(ordinary.assignmentId);
  expect(await redis.get(detachedFence)).toBe(background.assignmentId);
  expect(await redis.ttl(laneFence)).toBe(-1);
  const fenceTtl = await redis.ttl(detachedFence);
  expect(fenceTtl).toBeGreaterThan(23 * 60 * 60);
  expect(fenceTtl).toBeLessThanOrEqual(24 * 60 * 60);

  await completeCommand(ordinary); await tick(requests);
  expect(await requests.get(owner, requestId)).toMatchObject({ state: 'completed', result: { stdout: ordinary.assignmentId } });
  expect((await requests.get(owner, 'request-00000000002'))?.state).toBe('admitted');
  await tick(requests);
  const queued = (await bridge.lease(workerId, incarnationId, 0, undefined, undefined, 0))!;
  expect(queued.request).toMatchObject({ operation: 'list_files', worktree: 'review' });
  expect(await redis.get(laneFence)).toBe(queued.assignmentId);
  expect(await redis.get(detachedFence)).toBe(background.assignmentId);

  await completeCommand(background); await tick(requests);
  expect(await requests.get(owner, 'request-00000000002')).toMatchObject({ state: 'completed', result: { stdout: background.assignmentId } });
  expect(await redis.exists(detachedFence)).toBe(0);
  expect(await redis.get(laneFence)).toBe(queued.assignmentId);
});

test('a durable detached command is refused for a worker that does not advertise the feature', async () => {
  const requests = await setup(2, true);
  await expect(submitLane(requests, requestId, { operation: 'execute_command', command: 'npm test', detached: true }))
    .rejects.toMatchObject({ code: 'WORKER_MISMATCH' });
  expect(await redis.zcard(queueKey)).toBe(0);
});

test.each(['active', 'completed', 'quarantined'].flatMap(state =>
  [false, true].map(legacyReceipt => [state, legacyReceipt] as const),
))(
  'late quarantine from a rejected lane cannot replace its %s successor (legacy receipt=%s)', async (state, legacyReceipt) => {
    const requests = await setup(2, true);
    await submitLane(requests, requestId, { operation: 'execute_command', command: 'git status' });
    await submitLane(requests, 'request-00000000002', { operation: 'list_files' });
    await tick(requests);
    const refused = (await leaseAnySlot())!;
    await bridge.acknowledgeLease(workerId, incarnationId, refused.assignmentId, refused.generation, refused.leaseToken);
    await bridge.settle(workerId, refused.assignmentId, rejection(refused, 'No linked worktree'));
    if (legacyReceipt) {
      // Receipts from before per-assignment epochs must also lose authority.
      await redis.hset(`codeapi:bridge:v1:assignment:${refused.assignmentId}:workspace-fence-owner`, 'epoch', '0');
      await redis.set(`${laneFence}:epoch`, '0', 'PX', await redis.pttl(`${laneFence}:epoch`));
    }
    await tick(requests); await tick(requests);
    const successor = (await leaseAnySlot())!;
    expect(await redis.get(laneFence)).toBe(successor.assignmentId);
    if (state === 'completed') {
      await settle(successor, false); await tick(requests);
    } else if (state === 'quarantined') {
      await bridge.settle(workerId, successor.assignmentId, rejection(successor, 'Workspace requires inspection'),
        undefined, undefined, true);
    }
    const fence = await redis.get(laneFence);
    expect(fence).toBe(state === 'completed' ? null : state === 'quarantined'
      ? `quarantined:${successor.assignmentId}` : successor.assignmentId);
    await expect(bridge.settle(workerId, refused.assignmentId, rejection(refused, 'Late quarantine'),
      undefined, undefined, true)).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
    expect(await redis.get(laneFence)).toBe(fence);
    await expect(bridge.confirmWorkspaceCleanup(workerId, refused.assignmentId,
      rejection(refused, 'Late cleanup'))).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
    expect(await redis.get(laneFence)).toBe(fence);
    if (state === 'active') {
      await settle(successor, false); await tick(requests);
      expect((await requests.get(owner, 'request-00000000002'))?.state).toBe('failed');
    }
  },
);

test('only explicit creation leases carry the authenticated tenant and caller scope', async () => {
  const create = { protocolVersion: 1, ...lane, operation: 'create_worktree', commit: 'a'.repeat(40) } as const;
  const scopes: Array<string | undefined> = [];
  for (const [tenantId, userId, source, request, expected] of [
    ['tenant', 'first', 'librechat_jwt', create, true],
    ['tenant', 'first', 'openid_reuse', { ...create, worktree: 'other-name' }, true],
    ['tenant', 'second', 'librechat_jwt', create, true],
    ['other', 'first', 'librechat_jwt', create, true],
    ['local', 'first', 'none', create, false],
    ['legacy', 'first', undefined, create, false],
    ['tenant', 'shell', 'librechat_jwt', { ...lane, protocolVersion: 1, operation: 'execute_command', command: 'git worktree add example' }, false],
    ['tenant', 'remove', 'librechat_jwt', { ...lane, protocolVersion: 1, operation: 'remove_worktree' }, false],
  ] as const) {
    // Reset disposable Redis so the same lane can be leased without fake cleanup.
    await redis.flushall();
    const requests = await setup(2, true, false, 'explicit', true);
    const status = await requests.submit({ owner: { tenantId, userId, principalSource: source }, requestId, workerId,
      requireTenantBinding: false, request, queueWaitMs: 300_000, executionTimeoutMs: 30_000 });
    expect(status).not.toHaveProperty('worktreeOwnerScope');
    await tick(requests);
    const assignment = (await leaseAnySlot())!;
    expect(assignment.request).toEqual(request);
    if (expected) expect(assignment.worktreeOwnerScope).toMatch(/^[a-f0-9]{64}$/);
    else expect(assignment).not.toHaveProperty('worktreeOwnerScope');
    scopes.push(assignment.worktreeOwnerScope);
  }
  expect(scopes[0]).toBe(scopes[1]);
  expect(new Set(scopes.slice(0, 4)).size).toBe(3);
});

test.each(['old worker', 'old queued record'] as const)(
  'explicit creation still leases without scope for %s', async legacy => {
    const requests = await setup(2, true, false, 'explicit', legacy === 'old worker' ? undefined : true);
    const request = { protocolVersion: 1, ...lane, operation: 'create_worktree', commit: 'a'.repeat(40) } as const;
    await requests.submit({ owner: { ...owner, principalSource: 'librechat_jwt' }, requestId, workerId,
      requireTenantBinding: false, request, queueWaitMs: 300_000, executionTimeoutMs: 30_000 });
    if (legacy === 'old queued record') await mutateRecord(record => { delete record.worktreeOwnerScope; });
    await tick(requests);
    const assignment = (await leaseAnySlot())!;
    expect(assignment.request).toEqual(request);
    expect(assignment).not.toHaveProperty('worktreeOwnerScope');
  },
);

test.each(['create_worktree', 'remove_worktree'] as const)(
  'durable %s shares the target fence and can run beside a busy sibling', async operation => {
    const requests = await setup(3, true, false, 'explicit');
    const target = operation === 'create_worktree'
      ? { operation, commit: 'a'.repeat(40) } as const
      : { operation } as const;
    const lease = (slot: number) => bridge.lease(workerId, incarnationId, 0, undefined, undefined, slot);
    const operationId = 'request-00000000002';
    const rootId = 'request-00000000003';
    const sameLaneId = 'request-00000000004';
    const newerSiblingId = 'request-00000000005';

    await submitLane(requests, requestId, { operation: 'list_files', worktree: 'sibling' });
    await tick(requests);
    const sibling = (await lease(0))!;
    expect(sibling.request).toMatchObject({ operation: 'list_files', worktree: 'sibling' });
    await bridge.acknowledgeLease(workerId, incarnationId, sibling.assignmentId, sibling.generation, sibling.leaseToken);

    await submitLane(requests, operationId, target);
    await tick(requests);
    const lifecycle = (await lease(1))!;
    expect(lifecycle.request).toMatchObject({ ...target, ...lane });
    expect(await redis.get(laneFence)).toBe(lifecycle.assignmentId);
    expect((await requests.get(owner, requestId))?.state).toBe('admitted');

    await submitLane(requests, sameLaneId, { operation: 'list_files' });
    await tick(requests);
    expect(await lease(2)).toBeUndefined();
    expect((await requests.get(owner, sameLaneId))?.state).toBe('queued');
    await requests.cancel(owner, sameLaneId);
    await tick(requests);

    await submit(requests, rootId);
    await submitLane(requests, newerSiblingId, { operation: 'list_files', worktree: 'newer-sibling' });
    await bridge.acknowledgeLease(workerId, incarnationId, lifecycle.assignmentId,
      lifecycle.generation, lifecycle.leaseToken);
    await bridge.settle(workerId, lifecycle.assignmentId, {
      protocolVersion: 1, incarnationId, generation: lifecycle.generation, leaseToken: lifecycle.leaseToken,
      status: 'fulfilled', result: { protocolVersion: 1, ...target, ...lane },
    });
    await bridge.confirmWorkspaceCleanup(workerId, lifecycle.assignmentId, rejection(lifecycle, 'local cleanup confirmed'));
    await tick(requests); await tick(requests);

    expect(await requests.get(owner, operationId)).toMatchObject({ state: 'completed', result: { ...target, ...lane } });
    expect(await redis.get(laneFence)).toBeNull();
    expect(await lease(1)).toBeUndefined();
    expect((await requests.get(owner, rootId))?.state).toBe('queued');
    expect(await lease(2)).toBeUndefined();
    expect((await requests.get(owner, newerSiblingId))?.state).toBe('queued');

    await settle(sibling, false);
    await tick(requests); await tick(requests);
    const checkout = (await lease(0))!;
    expect(checkout.request).toMatchObject({ operation: 'read_file', workspaceId: 'primary' });
    await bridge.acknowledgeLease(workerId, incarnationId, checkout.assignmentId, checkout.generation, checkout.leaseToken);
    expect(await lease(1)).toBeUndefined();
    expect((await requests.get(owner, newerSiblingId))?.state).toBe('queued');
  },
);

test.each([undefined, 'worker-only'] as const)(
  'a lifecycle request needs explicit support from the selected workspace (%s)', async lifecycle => {
    const requests = await setup(2, true, false, lifecycle);
    await expect(submitLane(requests, requestId, { operation: 'remove_worktree' }))
      .rejects.toMatchObject({ code: 'WORKER_MISMATCH' });
    expect(await redis.zcard(queueKey)).toBe(0);
  },
);


test('maintenance drains admitted work and resumes queued work without changing request identity', async () => {
  const requests = await setup();
  await submit(requests);
  await tick(requests);
  const running = (await bridge.lease(workerId, incarnationId, 0))!;
  const queuedId = 'request-00000000002';
  await redis.set(BRIDGE_DRAIN_KEY, 'maintenance-owner', 'EX', 900);
  await submit(requests, queuedId);
  await expect(bridge.dispatchWorkspaceTool({
    workerId, request: { protocolVersion: 1, operation: 'read_file', workspaceId: 'primary', path: 'README.md' },
    deadlineAtMs: Date.now() + 3000, signal: new AbortController().signal,
  })).rejects.toMatchObject({ code: 'WORKSPACE_QUEUE_TIMEOUT' });
  await settle(running);
  await tick(requests);
  await tick(requests);
  expect((await requests.get(owner, requestId))?.state).toBe('completed');
  expect((await requests.get(owner, queuedId))?.state).toBe('queued');
  expect(await bridge.lease(workerId, incarnationId, 0)).toBeUndefined();
  await redis.del(BRIDGE_DRAIN_KEY);
  await tick(requests);
  const resumed = (await bridge.lease(workerId, incarnationId, 0))!;
  expect(resumed.assignmentId).not.toBe(running.assignmentId);
  await settle(resumed);
  await tick(requests);
  expect((await requests.get(owner, queuedId))?.state).toBe('completed');
});

for (const slots of [1, 2]) {
  test(`drain fence rejects an enqueue racing maintenance and releases its reservation (slots=${slots})`, async () => {
    const requests = await setup(slots);
    await submit(requests);
    const evalOriginal = redis.eval.bind(redis);
    const lua = spyOn(redis, 'eval').mockImplementation(async (...args: Parameters<typeof redis.eval>) => {
      if (typeof args[0] === 'string' && args[0].includes('local keyCount = tonumber(ARGV[10])')) {
        await redis.set(BRIDGE_DRAIN_KEY, 'maintenance-owner', 'EX', 900);
      }
      return evalOriginal(...args);
    });
    try { await tick(requests); } finally { lua.mockRestore(); }
    expect((await requests.get(owner, requestId))?.state).toBe('queued');
    expect(await redis.exists(`codeapi:bridge:v1:worker:${workerId}:lock`)).toBe(0);
    expect(await redis.exists(`codeapi:bridge:v1:worker:${workerId}:workspace-slots`)).toBe(0);
    expect(await bridge.lease(workerId, incarnationId, 0, undefined, undefined, slots > 1 ? 0 : undefined)).toBeUndefined();
  });
}

for (const slots of [1, 2]) {
  test(`a stale drain rejection cannot release a replacement coordinator's admitted reservation (slots=${slots})`, async () => {
    const requests = await setup(slots);
    const replica = new RedisWorkspaceRequests(redis, new RedisBridgeStore(redis, 600, 1000, 3));
    await submit(requests);
    const [key] = await redis.zrange(activeKey, 0, -1);
    const evalOriginal = redis.eval.bind(redis);
    let intercepted = false;
    const lua = spyOn(redis, 'eval').mockImplementation(async (...args: Parameters<typeof redis.eval>) => {
      if (!intercepted && typeof args[0] === 'string' && args[0].includes('local keyCount = tonumber(ARGV[10])')) {
        intercepted = true;
        await redis.set(BRIDGE_DRAIN_KEY, 'maintenance-owner', 'EX', 900);
        const rejected = await evalOriginal(...args);
        await redis.del(BRIDGE_DRAIN_KEY, `${key}:claim`);
        await tick(replica);
        expect((await replica.get(owner, requestId))?.state).toBe('admitted');
        return rejected;
      }
      return evalOriginal(...args);
    });
    try { await tick(requests); } finally { lua.mockRestore(); }
    expect(intercepted).toBe(true);
    const running = (await bridge.lease(workerId, incarnationId, 0, undefined, undefined, slots > 1 ? 0 : undefined))!;
    const workerKey = `codeapi:bridge:v1:worker:${workerId}`;
    if (slots === 1) expect(await redis.get(`${workerKey}:lock`)).toBe(running.assignmentId);
    else expect(await redis.hget(`${workerKey}:workspace-slots`, 'a:0')).toBe(running.assignmentId);
    await settle(running);
    await tick(replica);
    expect((await replica.get(owner, requestId))?.state).toBe('completed');
  });
}

// Admission and wire negotiation are intentionally absent in this slice. Only
// these real-Redis tests seed a receipt extension or pass candidate metadata.
const checkpointTest = testRedisUrl ? test : test.skip;
const pairingKey = `codeapi:bridge:v1:pairing-generation:${workerId}`;
const slotsKey = `codeapi:bridge:v1:worker:${workerId}:workspace-slots`;
const principal = { ...owner, principalSource: 'librechat_jwt' };
const creation = { protocolVersion: 1, operation: 'create_worktree', ...lane, commit: 'a'.repeat(40) } as const;

async function checkpointFixture(admit = true, acknowledge = true) {
  const proof = new RedisBridgeStore(redis, 600, 1000, 3, false, true, true);
  await redis.set(pairingKey, '4');
  const binding = { tenantId: owner.tenantId, principal: { type: 'tenant', id: owner.tenantId } } as const;
  const pairings = new RedisBridgePairingStore(redis);
  const identity = createBridgeIdentity();
  const code = (await pairings.issue(workerId, binding)).code;
  const { credential } = await pairings.redeem({ workerId, code, publicKey: identity.publicKey });
  const authorize = (token = credential) => {
    const request = { credential: token, method: 'POST', path: '/test-checkpoint', body: '{}',
      nonce: randomUUID(), timestamp: new Date().toISOString() };
    return pairings.authorize({ workerId, ...request, signature: signBridgeRequest(identity.privateKey, request) });
  };
  const auth = await authorize();
  const identityId = auth.identityId!;
  const generation = await proof.register({ protocolVersion: 1, workerId, incarnationId, identityId,
    binding,
    capabilities: {
      sandboxProfile: 'native-srt', statefulWorkspace: false, runtimes: ['bash'],
      workspaceLeaseSlots: 2, requiresReadyConfirmation: true,
      workspaceTools: { protocolVersion: 1, worktreeOwnerScope: true, operations: ['create_worktree'],
        workspaces: [{ id: lane.workspaceId, workspaceScopes: ['git_linked_worktree'], operations: ['create_worktree'] }] },
    },
  }, auth);
  await proof.confirmReady(workerId, incarnationId, generation);
  const requests = new RedisWorkspaceRequests(redis, proof);
  await requests.submit({ owner: principal, requestId, workerId, requireTenantBinding: true,
    request: creation, queueWaitMs: 300_000, executionTimeoutMs: 30_000 });
  await tick(requests);
  const [key] = await redis.zrange(activeKey, 0, -1);
  const assignment = (await proof.lease(workerId, incarnationId, 0, undefined, identityId, 0))!;
  if (acknowledge) {
    await proof.acknowledgeLease(workerId, incarnationId, assignment.assignmentId, assignment.generation,
      assignment.leaseToken);
  }
  const id = assignment.assignmentId;
  const receipt = `codeapi:bridge:v1:assignment:${id}:workspace-fence-owner`;
  const settlementKey = `codeapi:bridge:v1:assignment:${id}:settlement`;
  const epoch = (await redis.hget(receipt, 'epoch'))!;
  const candidate = { epoch, commitment: 'b'.repeat(64) };
  if (admit) await redis.hset(receipt, 'checkpointAdmissionV1', JSON.stringify({
    version: 1, epoch, ownerScope: assignment.worktreeOwnerScope, tenantId: owner.tenantId, pairingGeneration: '4',
  }));
  const result = { protocolVersion: 1 as const, generation: assignment.generation, incarnationId,
    leaseToken: assignment.leaseToken, status: 'fulfilled' as const, result: creation };
  const cleanup = (store = proof, ticket = candidate, authorization: typeof auth | null = auth) =>
    store.confirmWorkspaceCleanup(workerId, id, rejection(assignment, 'local cleanup confirmed'),
      undefined, identityId, ticket, authorization ?? undefined);
  const settle = (store = proof, ticket = candidate, body = result, authorization: typeof auth | null = auth) =>
    store.settle(workerId, id, body, undefined, identityId, false, ticket, authorization ?? undefined);
  return { proof, requests, key, id, receipt, settlementKey, candidate, cleanup, settle, result,
    auth, authorize, pairings, identityId };
}

for (const order of ['cleanup-first', 'finalization-first'] as const) {
  checkpointTest(`checkpoint joins ${order} before native fence release, including lost replies`, async () => {
    const f = await checkpointFixture();
    const certificate = () => redis.hget(f.receipt, 'checkpointCertificateV1');
    const evalOriginal = redis.eval.bind(redis);
    let phase = 'settlement';
    let observed = 0;
    const lost = spyOn(redis, 'eval').mockImplementation((async (...args: Parameters<Redis['eval']>) => {
      const reply = await evalOriginal(...args);
      const script = String(args[0]);
      if (phase === 'settlement' && script.includes('checkpointCommitment')) throw new Error('lost settle reply');
      if (phase === 'seal' && script.includes('committedAtMs')) {
        phase = 'retry';
        ++observed;
        expect(await certificate()).not.toBeNull();
        expect(await redis.get(laneFence)).toBeNull();
        expect(await redis.hget(slotsKey, 'a:0')).toBe(f.id);
        throw new Error('lost seal reply');
      }
      return reply;
    }) as Redis['eval']);
    try {
      await expect(f.settle()).rejects.toThrow('lost settle reply');
      phase = 'first vote';
      // Same result, different commitment: retry must not create a new winner.
      await f.settle(f.proof, { ...f.candidate, commitment: 'c'.repeat(64) });
      const raw = (await redis.get(f.settlementKey))!;
      const digest = createHash('sha256').update(raw).digest('hex');
      expect(JSON.parse(raw)).toEqual(f.result);
      expect(await redis.hget(f.receipt, 'checkpointCommitment')).toBe(f.candidate.commitment);
      expect(await redis.hget(f.receipt, 'checkpointSettlementDigest')).toBe(digest);
      if (order === 'cleanup-first') await f.cleanup();
      else await tick(f.requests);
      expect(await certificate()).toBeNull();
      expect(await redis.get(laneFence)).toBe(f.id);
      expect(await redis.hget(slotsKey, 'a:0')).toBe(f.id);
      phase = 'seal';
      if (order === 'cleanup-first') await expect(tick(f.requests)).rejects.toThrow('lost seal reply');
      else await expect(f.cleanup()).rejects.toThrow('lost seal reply');
      expect(observed).toBe(1);
      const sealed = (await certificate())!;
      expect(JSON.parse(sealed)).toEqual({ version: 1, ...f.candidate, settlementDigest: digest,
        committedAtMs: expect.any(Number) });
      // Replacement API retries finalization/cleanup without running another lease.
      await f.cleanup();
      await tick(new RedisWorkspaceRequests(redis, f.proof));
      expect(await certificate()).toBe(sealed);
      expect(await redis.hlen(slotsKey)).toBe(0);
      expect(await redis.zcard(activeKey)).toBe(0);
      expect(await redis.pttl(f.receipt)).toBeGreaterThan(0);
      expect(await f.requests.get(principal, requestId)).toMatchObject({ state: 'completed', result: creation });
      expect(await f.requests.get(principal, requestId)).not.toHaveProperty('checkpointSettlementDigest');
      expect(await f.proof.lease(workerId, incarnationId, 0, undefined, f.identityId, 0)).toBeUndefined();
    } finally { lost.mockRestore(); }
  });
}

for (const legacy of ['admission', 'settlement', 'terminal outcome', 'finalizer', 'cleanup'] as const) {
  checkpointTest(`older ${legacy} cannot be upgraded into a checkpoint by retries`, async () => {
    const f = await checkpointFixture(legacy !== 'admission');
    const older = new RedisWorkspaceRequests(redis, bridge);
    await f.settle(legacy === 'settlement' ? bridge : f.proof);
    if (legacy === 'terminal outcome') {
      const pause = spyOn(bridge, 'finishDurableWorkspaceTool').mockRejectedValue(new Error('stopped before commit'));
      try { await expect(tick(older)).rejects.toThrow('stopped before commit'); } finally { pause.mockRestore(); }
    }
    if (legacy === 'finalizer') {
      const pause = spyOn(f.proof, 'finishDurableWorkspaceTool').mockRejectedValue(new Error('stopped before commit'));
      try { await expect(tick(f.requests)).rejects.toThrow('stopped before commit'); } finally { pause.mockRestore(); }
      await tick(older);
    }
    await f.cleanup(legacy === 'cleanup' ? bridge : f.proof);
    await f.settle();
    await f.cleanup();
    await tick(f.requests);
    expect(await redis.hget(f.receipt, 'checkpointCertificateV1')).toBeNull();
    expect(await redis.get(laneFence)).toBeNull();
    expect(await redis.hlen(slotsKey)).toBe(0);
    expect(await f.requests.get(principal, requestId)).toMatchObject({ state: 'completed', result: creation });
  });
}

for (const failure of ['digest', 'epoch', 'reset', 'pairing', 'parent fence', 'wrong type', 'unacknowledged', 'invalid result'] as const) {
  checkpointTest(`checkpoint fails closed on ${failure} without changing ordinary reconciliation`, async () => {
    const f = await checkpointFixture(true, failure !== 'unacknowledged');
    const stale = { ...f.candidate, epoch: '9007199254740993' };
    await f.settle(f.proof, failure === 'epoch' ? stale : f.candidate, failure === 'invalid result'
      ? { ...f.result, result: { ...creation, commit: 'c'.repeat(40) } } : f.result);
    if (failure === 'digest') {
      // Equivalent parsed JSON is not equivalent accepted bytes.
      const raw = (await redis.get(f.settlementKey))!;
      await redis.set(f.settlementKey, ` ${raw}`, 'KEEPTTL');
    }
    if (failure === 'pairing') await redis.incr(pairingKey);
    if (failure === 'parent fence') await redis.set(fenceKey('native-workspace:primary'), 'held');
    if (failure === 'wrong type') {
      await redis.del(pairingKey);
      await redis.hset(pairingKey, 'wrong', 'type');
    }
    if (failure === 'reset') {
      // Simulate the epoch increment at the reset/successor boundary without
      // touching the base control path's reservation or current fence.
      await redis.incr(`${laneFence}:epoch`);
      await expect(f.cleanup()).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
    } else await f.cleanup();
    await tick(f.requests);
    expect(await redis.hget(f.receipt, 'checkpointCertificateV1')).toBeNull();
    const state = failure === 'invalid result' ? 'failed' : 'completed';
    expect(await f.requests.get(principal, requestId)).toMatchObject({ state });
    const kept = failure === 'reset' || failure === 'invalid result';
    expect(await redis.get(laneFence)).toBe(kept ? f.id : null);
    expect(await redis.hget(slotsKey, 'a:0')).toBe(kept ? f.id : null);
  });
}

checkpointTest('a checkpoint replacement claimant seals a completed outcome and late cleanup cannot touch a successor', async () => {
  const f = await checkpointFixture();
  await f.settle();
  let resume!: () => void;
  let entered!: () => void;
  const paused = new Promise<void>(resolve => { resume = resolve; });
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const finish = f.proof.finishDurableWorkspaceTool.bind(f.proof);
  const stopped = spyOn(f.proof, 'finishDurableWorkspaceTool').mockImplementation(async record => {
    entered();
    await paused;
    await finish(record);
  });
  const first = tick(f.requests);
  try {
    await Promise.race([reached, first.then(() => { throw new Error('finalizer did not pause'); })]);
    expect(await f.requests.get(principal, requestId)).toMatchObject({ state: 'completed' });
    await f.cleanup();
    expect(await redis.hget(f.receipt, 'checkpointCertificateV1')).toBeNull();
    expect(await redis.hget(slotsKey, 'a:0')).toBe(f.id);
    await redis.pexpire(`${f.key}:claim`, 0);
    const replacement = new RedisBridgeStore(redis, 600, 1000, 3, false, true, true);
    const requests = new RedisWorkspaceRequests(redis, replacement);
    await tick(requests);
    const certificate = await redis.hget(f.receipt, 'checkpointCertificateV1');
    expect(certificate).not.toBeNull();
    expect(await redis.hlen(slotsKey)).toBe(0);
    await requests.submit({ owner: principal, requestId: 'request-00000000002', workerId, requireTenantBinding: true,
      request: creation, queueWaitMs: 300_000, executionTimeoutMs: 30_000 });
    await tick(requests);
    const successor = (await replacement.lease(workerId, incarnationId, 0, undefined, f.identityId, 0))!;
    await expect(f.cleanup()).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
    resume();
    await first;
    expect(await redis.get(laneFence)).toBe(successor.assignmentId);
    expect(await redis.hget(slotsKey, 'a:0')).toBe(successor.assignmentId);
    expect(await redis.hget(f.receipt, 'checkpointCertificateV1')).toBe(certificate);
  } finally {
    resume();
    await first.catch(() => undefined);
    stopped.mockRestore();
  }
});

checkpointTest('the checkpoint cancellation wait path hashes the actual settlement winner', async () => {
  const f = await checkpointFixture();
  await f.requests.cancel(principal, requestId);
  const get = redis.get.bind(redis);
  let intercepted = false;
  const race = spyOn(redis, 'get').mockImplementation((async (...args: Parameters<Redis['get']>) => {
    if (args[0] === f.settlementKey && !intercepted) {
      intercepted = true;
      await f.settle();
      return null;
    }
    return get(...args);
  }) as Redis['get']);
  try { await tick(f.requests); } finally { race.mockRestore(); }
  expect(intercepted).toBe(true);
  await f.cleanup();
  expect(await redis.hget(f.receipt, 'checkpointCertificateV1')).not.toBeNull();
  expect(await f.requests.get(principal, requestId)).toMatchObject({ state: 'completed', cancelRequested: true });
});

checkpointTest('confirmed stop cannot turn a checkpoint settlement into a cleanup vote', async () => {
  const f = await checkpointFixture();
  await f.settle();
  await f.proof.recoverStoppedWorker(workerId, incarnationId);
  await expect(f.cleanup()).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
  await tick(f.requests);
  expect(await redis.hget(f.receipt, 'checkpointCertificateV1')).toBeNull();
  expect(await redis.get(laneFence)).toBe(`quarantined:${f.id}`);
  expect(await redis.hlen(slotsKey)).toBe(0);
  expect(await f.requests.get(principal, requestId)).toMatchObject({ state: 'completed', result: creation });
});

async function beforeCheckpointCas(phase: 'settlement' | 'cleanup' | 'finalization', action: () => Promise<unknown>, run: () => Promise<unknown>) {
  const marker = { settlement: "'checkpointCommitment',", cleanup: "'checkpointCleanupVote', digest",
    finalization: "'checkpointFinalizationVote', digest" }[phase];
  const original = redis.eval.bind(redis);
  let hit = 0;
  const race = spyOn(redis, 'eval').mockImplementation((async (...args: Parameters<Redis['eval']>) => {
    if (String(args[0]).includes(marker)) {
      ++hit;
      await action();
    }
    return original(...args);
  }) as Redis['eval']);
  try { await run(); } finally { race.mockRestore(); }
  expect(hit).toBe(1);
}

async function expectOrdinaryCheckpointCompletion(f: Awaited<ReturnType<typeof checkpointFixture>>) {
  expect(await redis.hget(f.receipt, 'checkpointCertificateV1')).toBeNull();
  expect(await redis.hmget(f.receipt, 'localCleanup', 'resultCommitted')).toEqual(['1', '1']);
  expect(await redis.get(laneFence)).toBeNull();
  expect(await redis.hlen(slotsKey)).toBe(0);
  const status = await f.requests.get(principal, requestId);
  expect(status).toMatchObject({ state: 'completed', result: creation });
  expect(status).not.toHaveProperty('checkpointSettlementDigest');
}

for (const phase of ['settlement', 'cleanup'] as const) {
  for (const mismatch of ['missing', 'worker', 'tenant', 'identity', 'generation'] as const) {
    checkpointTest(`checkpoint ${phase} ignores ${mismatch} paired authorization`, async () => {
      const f = await checkpointFixture();
      const auth = { ...f.auth };
      if (mismatch === 'worker') auth.workerId = 'other-worker';
      if (mismatch === 'tenant') auth.binding = { ...auth.binding!, tenantId: 'other-tenant' };
      if (mismatch === 'identity') auth.identityId = 'other-identity';
      if (mismatch === 'generation') auth.pairingGeneration++;
      const authorization = mismatch === 'missing' ? null : auth;
      await f.settle(f.proof, f.candidate, f.result, phase === 'settlement' ? authorization : f.auth);
      expect(await redis.get(f.settlementKey)).toBe(JSON.stringify(f.result));
      await f.cleanup(f.proof, f.candidate, phase === 'cleanup' ? authorization : f.auth);
      expect(await redis.hget(f.receipt, phase === 'settlement' ? 'checkpointCommitment' : 'checkpointCleanupVote')).toBeNull();
      await tick(f.requests);
      await expectOrdinaryCheckpointCompletion(f);
    });
  }

  for (const change of ['rotation', 'signer removed', 'generation', 'credential tenant', 'admission bytes'] as const) {
    checkpointTest(`checkpoint ${phase} rechecks ${change} at Redis CAS`, async () => {
      const f = await checkpointFixture();
      // Obtain a valid signed authorization during rotation grace, when signing and active digests differ.
      await f.pairings.rotate(workerId);
      const auth = await f.authorize();
      expect(auth.activeCredentialId).not.toBe(auth.credentialId);
      if (phase === 'cleanup') await f.settle(f.proof, f.candidate, f.result, auth);
      await beforeCheckpointCas(phase, async () => {
        if (change === 'rotation') return f.pairings.rotate(workerId);
        if (change === 'signer removed') return redis.del(credentialDigestKey(auth.credentialId));
        if (change === 'generation') return redis.incr(pairingKey);
        if (change === 'admission bytes') {
          const raw = await redis.hget(f.receipt, 'checkpointAdmissionV1');
          return redis.hset(f.receipt, 'checkpointAdmissionV1', ` ${raw}`);
        }
        const key = credentialDigestKey(auth.activeCredentialId);
        const credential = JSON.parse((await redis.get(key))!);
        credential.binding.tenantId = 'other-tenant';
        return redis.set(key, JSON.stringify(credential), 'KEEPTTL');
      }, () => phase === 'settlement' ? f.settle(f.proof, f.candidate, f.result, auth) : f.cleanup(f.proof, f.candidate, auth));
      expect(await redis.get(f.settlementKey)).toBe(JSON.stringify(f.result));
      expect(await redis.hget(f.receipt, phase === 'settlement' ? 'checkpointCommitment' : 'checkpointCleanupVote')).toBeNull();
      if (phase === 'settlement') await f.cleanup(f.proof, f.candidate, auth);
      await tick(f.requests);
      await expectOrdinaryCheckpointCompletion(f);
    });
  }
}

for (const change of ['rotation', 'revocation', 'active credential removed', 'metadata bytes'] as const) {
  checkpointTest(`checkpoint finalization cannot seal if ${change} wins after cleanup`, async () => {
    const f = await checkpointFixture();
    await f.settle();
    await f.cleanup();
    expect(await redis.hget(f.receipt, 'checkpointCleanupVote')).not.toBeNull();
    await beforeCheckpointCas('finalization', async () => {
      if (change === 'rotation') return f.pairings.rotate(workerId);
      if (change === 'revocation') return f.pairings.revoke(workerId);
      if (change === 'active credential removed') {
        const key = workerIdentityKey(workerId);
        expect(await redis.get(key)).toBe(f.auth.activeCredentialId);
        return redis.del(credentialDigestKey(f.auth.activeCredentialId));
      }
      const raw = await redis.hget(f.receipt, 'metadata');
      return redis.hset(f.receipt, 'metadata', ` ${raw}`);
    }, () => tick(f.requests));
    expect(await redis.hget(f.receipt, 'checkpointFinalizationVote')).toBeNull();
    await expectOrdinaryCheckpointCompletion(f);
  });
}

checkpointTest('fresh authorization after rotation cannot join earlier checkpoint votes', async () => {
  const f = await checkpointFixture();
  await f.settle();
  await tick(f.requests);
  expect(await redis.hget(f.receipt, 'checkpointFinalizationVote')).not.toBeNull();
  const { credential } = await f.pairings.rotate(workerId);
  const auth = await f.authorize(credential);
  expect(auth.identityId).toBe(f.auth.identityId);
  expect(auth.pairingGeneration).toBe(f.auth.pairingGeneration);
  await f.cleanup(f.proof, f.candidate, auth);
  expect(await redis.hget(f.receipt, 'checkpointCleanupVote')).toBeNull();
  await expectOrdinaryCheckpointCompletion(f);
});

checkpointTest('a live grace signer can vote without changing the active checkpoint authority', async () => {
  const f = await checkpointFixture();
  const { credential } = await f.pairings.rotate(workerId);
  const grace = await f.authorize();
  const active = await f.authorize(credential);
  expect(grace.credentialId).not.toBe(active.credentialId);
  expect(grace.activeCredentialId).toBe(active.activeCredentialId);
  await f.settle(f.proof, f.candidate, f.result, grace);
  await f.cleanup(f.proof, f.candidate, active);
  // Expiry of a grace signer after its vote does not change the active pairing.
  await redis.del(credentialDigestKey(grace.credentialId));
  await tick(f.requests);
  expect(await redis.hget(f.receipt, 'checkpointCertificateV1')).not.toBeNull();
  expect(await redis.get(laneFence)).toBeNull();
});

for (const phase of ['settlement', 'cleanup'] as const) {
  checkpointTest(`real pairing revocation preserves the ordinary ${phase} fence`, async () => {
    const f = await checkpointFixture();
    if (phase === 'cleanup') await f.settle();
    await beforeCheckpointCas(phase, () => f.pairings.revoke(workerId), async () => {
      await expect(phase === 'settlement' ? f.settle() : f.cleanup()).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
    });
    expect(await redis.hget(f.receipt, phase === 'settlement' ? 'checkpointCommitment' : 'checkpointCleanupVote')).toBeNull();
    expect(await redis.hget(f.receipt, 'checkpointCertificateV1')).toBeNull();
  });
}
