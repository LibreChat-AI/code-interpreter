import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BridgeWorker } from './worker.js';
import { NativeExecutorStoppedError } from './native-process.js';
import { WorkspaceToolError } from './workspace.js';
import { commandFailureDiagnostic } from './command-diagnostics.js';
import { loadWorkspaceMutationQuarantines } from './storage.js';
import { pendingMutationReason, workspaceMutationGuard } from './workspace-guards.js';
import type { TestContext } from 'node:test';
import type { WorkspaceMutationQuarantine } from './worker.js';
import type {
  BridgeAssignment,
  BridgeWorkspaceToolCapabilities,
  WorkspaceToolRequest,
  WorkspaceToolResult,
} from './protocol.js';

const incarnationId = 'incarnation-receipts';
const capabilities: BridgeWorkspaceToolCapabilities = {
  protocolVersion: 1,
  operations: ['read_file', 'execute_command'],
  workspaces: [{ id: 'a' }],
};

interface Exchange {
  action: string;
  body: Record<string, unknown>;
}

interface Fixture {
  operation: 'read_file' | 'execute_command';
  execute(signal: AbortSignal | undefined, controller: AbortController): Promise<WorkspaceToolResult>;
  guard?: Partial<WorkspaceMutationQuarantine>;
  /** A response that replaces a registration, by 1-based registration attempt. */
  registration?: (attempt: number) => Response | undefined;
  /** Throw to model a lost control receipt, by 1-based delivery attempt. Code API answers only once this has finished. */
  receipt?: (action: string, attempt: number) => void | Promise<void>;
  leaseTtlMs?: number;
  /** One aggregate slot instead of lane-scoped slots. */
  single?: boolean;
  /** Assignments handed out on slot 0, one after another. */
  leases?: number;
  /** Added settlement codes the fixture Code API advertises. */
  codes?: string[];
  /** Answer a control exchange with a definite refusal, by 1-based attempt. */
  refuse?: (action: string, attempt: number) => boolean;
}

function result(request: WorkspaceToolRequest): WorkspaceToolResult {
  return (request.operation === 'execute_command'
    ? { protocolVersion: 1, operation: 'execute_command', workspaceId: 'a', stdout: 'done', stderr: '', exitCode: 0, truncated: false, timedOut: false }
    : { protocolVersion: 1, operation: 'read_file', workspaceId: 'a', path: 'file.txt', content: 'done', startLine: 1, endLine: 1, truncated: false }) as WorkspaceToolResult;
}

/** A worker on one lane-scoped slot against a fixture bridge that records every control exchange. */
function laneWorker(fixture: Fixture): {
  worker: BridgeWorker;
  exchanges: Exchange[];
  errors: unknown[];
  resumed: unknown[];
  run(drain?: AbortSignal): { controller: AbortController; done: Promise<void> };
} {
  const exchanges: Exchange[] = [];
  const errors: unknown[] = [];
  const resumed: unknown[] = [];
  const attempts = new Map<string, number>();
  let registrations = 0;
  let leased = 0;
  let controller = new AbortController();
  const request = {
    protocolVersion: 1,
    operation: fixture.operation,
    workspaceId: 'a',
    ...(fixture.operation === 'execute_command' ? { command: 'true' } : { path: 'file.txt' }),
  } as WorkspaceToolRequest;
  const worker = new BridgeWorker({
    codeApiUrl: 'http://localhost:1',
    token: 'fixture',
    workerId: 'worker',
    incarnationId,
    sandboxEndpoint: 'http://localhost:2',
    leaseWaitMs: 10,
    reconnectDelayMs: 10,
    capabilities: {
      statefulWorkspace: false,
      sandboxProfile: 'native-srt',
      runtimes: [],
      workspaceLeaseSlots: fixture.single ? 1 : 2,
      requiresReadyConfirmation: true,
      workspaceTools: capabilities,
    },
    workspaceTools: {
      capabilities,
      mutationFailuresAreAtomic: true,
      execute: async (_request, signal) => await fixture.execute(signal, controller),
    },
    workspaceQuarantines: new Map([
      ['a', {
        async assertAvailable() {},
        async arm() {},
        async clear() {},
        async quarantine() {},
        ...fixture.guard,
      }],
    ]),
    onError: (error) => errors.push(error),
    onResume: (event) => resumed.push(event),
    fetchImpl: async (url, init) => {
      const path = new URL(String(url)).pathname;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const action = path.split('/').at(-1)!;
      if (action === 'register') {
        registrations += 1;
        return fixture.registration?.(registrations) ?? Response.json({
          protocolVersion: 1, workerId: 'worker', incarnationId,
          registrationGeneration: registrations, registeredAt: new Date().toISOString(),
          leaseTtlMs: fixture.leaseTtlMs ?? 60_000, workspaceLeaseSlots: fixture.single ? 1 : 2,
          supportedWorkspaceToolOperations: capabilities.operations,
          ...(fixture.codes ? { supportedWorkspaceToolErrorCodes: fixture.codes } : {}),
        });
      }
      if (action === 'ready') return Response.json({ protocolVersion: 1, ready: true });
      if (action === 'lease') {
        exchanges.push({ action, body });
        if (leased < (fixture.leases ?? 1) && body.workspaceLeaseSlot === (fixture.single ? undefined : 0)) {
          leased += 1;
          return Response.json({
            protocolVersion: 1, serverElapsedMs: 0,
            assignment: {
              protocolVersion: 1, assignmentId: leased === 1 ? 'assignment-a' : `assignment-a${leased}`, workerId: 'worker', incarnationId,
              generation: 1, leaseToken: 'l'.repeat(43), ...(fixture.single ? {} : { workspaceLeaseSlot: 0 }),
              expiresAt: new Date(Date.now() + 30_000).toISOString(), remainingMs: 30_000,
              executionKind: 'workspace_tool', request,
            } satisfies BridgeAssignment,
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        return Response.json({ protocolVersion: 1, serverElapsedMs: 0 });
      }
      if (action === 'ack') return Response.json({ protocolVersion: 1, accepted: true });
      if (action === 'cancellation') return Response.json({ protocolVersion: 1, cancelled: false });
      const attempt = (attempts.get(action) ?? 0) + 1;
      attempts.set(action, attempt);
      await fixture.receipt?.(action, attempt);
      exchanges.push({ action, body });
      if (fixture.refuse?.(action, attempt)) return Response.json({ error: 'Refused', code: 'ASSIGNMENT_FENCED' }, { status: 409 });
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });
  return {
    worker,
    exchanges,
    errors,
    resumed,
    run(drain) {
      controller = new AbortController();
      return { controller, done: worker.run(controller.signal, drain) };
    },
  };
}

function actions(exchanges: Exchange[]): string[] {
  return exchanges.map((exchange) => exchange.action).filter((action) => action !== 'lease');
}

function receipt(exchanges: Exchange[], action: string): Record<string, unknown> | undefined {
  return exchanges.find((exchange) => exchange.action === action)?.body;
}

async function until(condition: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 500 && !condition(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(condition(), message);
}

for (const operation of ['read_file', 'execute_command'] as const) {
  test(`a committed ${operation} result still releases its lane when the run stops before cleanup is acknowledged`, async () => {
    let stop!: () => void;
    const lane = laneWorker({
      operation,
      execute: async (_signal, controller) => {
        stop = () => controller.abort();
        return result({ operation } as WorkspaceToolRequest);
      },
      // The run stops in the gap between the committed settlement and the cleanup acknowledgement.
      receipt: (action) => {
        if (action === 'settle') stop();
      },
    });
    await lane.run().done;
    assert.deepEqual(actions(lane.exchanges), ['settle', 'workspace-cleanup']);
    assert.equal(receipt(lane.exchanges, 'settle')?.status, 'fulfilled');
  });
}

test('an interrupted command still quarantines its lane, and the receipt is delivered after the run stops', async () => {
  let quarantined = 0;
  const lane = laneWorker({
    operation: 'execute_command',
    guard: { async quarantine() { quarantined += 1; } },
    execute: async (signal, controller) => {
      controller.abort();
      assert.equal(signal?.aborted, true);
      throw new DOMException('aborted', 'AbortError');
    },
  });
  await lane.run().done;
  assert.equal(quarantined, 1);
  assert.deepEqual(actions(lane.exchanges), ['quarantine']);
});

test('a quarantine receipt that cannot be delivered while the run stops is delivered before the next run leases', async () => {
  let outage = true;
  const lane = laneWorker({
    operation: 'execute_command',
    execute: async (_signal, controller) => {
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    },
    receipt: () => {
      if (outage) throw new TypeError('fetch failed');
    },
  });
  await lane.run().done;
  assert.deepEqual(actions(lane.exchanges), []);

  outage = false;
  lane.exchanges.length = 0;
  const next = lane.run();
  try {
    await until(() => lane.exchanges.some((exchange) => exchange.action === 'lease'), 'the next run never leased');
  } finally {
    next.controller.abort();
    await next.done;
  }
  assert.equal(lane.exchanges[0].action, 'quarantine');
  assert.equal(receipt(lane.exchanges, 'quarantine')?.leaseToken, 'l'.repeat(43));

  lane.exchanges.length = 0;
  const later = lane.run();
  try {
    await until(() => lane.exchanges.some((exchange) => exchange.action === 'lease'), 'the later run never leased');
  } finally {
    later.controller.abort();
    await later.done;
  }
  assert.deepEqual(actions(lane.exchanges), []);
});

for (const failures of [1, 2]) {
  test(`${failures} consecutive failed heartbeat${failures === 1 ? ' is retried' : 's stop every slot'}`, async () => {
    let started = false;
    let failed = 0;
    let executionAborted: boolean | undefined;
    const lane = laneWorker({
      operation: 'read_file',
      leaseTtlMs: 100,
      registration: () => {
        if (!started || failed >= failures) return undefined;
        failed += 1;
        return Response.json({ error: 'Bad gateway' }, { status: 502 });
      },
      execute: async (signal) => {
        started = true;
        await until(() => failed === failures || signal?.aborted === true, 'the heartbeat never failed');
        await new Promise((resolve) => setTimeout(resolve, 150));
        executionAborted = signal?.aborted === true;
        return result({ operation: 'read_file' } as WorkspaceToolRequest);
      },
    });
    const { controller, done } = lane.run();
    try {
      await until(() => executionAborted !== undefined, 'the execution never finished');
      if (failures === 1) {
        await until(() => actions(lane.exchanges).includes('workspace-cleanup'), 'the lane was never released');
      }
    } finally {
      controller.abort();
      await done;
    }
    assert.equal(executionAborted, failures > 1);
    if (failures > 1) return;
    assert.deepEqual(actions(lane.exchanges), ['settle', 'workspace-cleanup']);
    assert.equal(receipt(lane.exchanges, 'settle')?.status, 'fulfilled');
    assert.deepEqual(lane.errors, []);
  });
}

for (const single of [true, false]) {
  test(`a drain lets a leased command finish and settle, then stops leasing (${single ? 'one slot' : 'lane slots'})`, async () => {
    const drain = new AbortController();
    let leasesAtDrain = 0;
    let quarantined = 0;
    let executionAborted: boolean | undefined;
    const lane: ReturnType<typeof laneWorker> = laneWorker({
      operation: 'execute_command',
      single,
      guard: { async quarantine() { quarantined += 1; } },
      execute: async (signal) => {
        leasesAtDrain = lane.exchanges.filter((exchange) => exchange.action === 'lease').length;
        drain.abort();
        await new Promise((resolve) => setTimeout(resolve, 50));
        executionAborted = signal?.aborted === true;
        return result({ operation: 'execute_command' } as WorkspaceToolRequest);
      },
    });
    await lane.run(drain.signal).done;
    assert.equal(executionAborted, false);
    assert.equal(quarantined, 0);
    assert.deepEqual(actions(lane.exchanges), single ? ['settle'] : ['settle', 'workspace-cleanup']);
    assert.equal(receipt(lane.exchanges, 'settle')?.status, 'fulfilled');
    assert.equal(lane.exchanges.filter((exchange) => exchange.action === 'lease').length, leasesAtDrain);
    assert.deepEqual(lane.errors, []);
  });
}

test('a drain waits for a leased assignment until its own deadline and settle window pass', async () => {
  const drain = new AbortController();
  let remaining = 0;
  const lane: ReturnType<typeof laneWorker> = laneWorker({
    operation: 'execute_command',
    execute: async () => {
      drain.abort();
      remaining = lane.worker.drainRemainingMs();
      return result({ operation: 'execute_command' } as WorkspaceToolRequest);
    },
  });
  await lane.run(drain.signal).done;
  assert.ok(remaining > 30_000, `drain remaining ${remaining} ms`);
  assert.equal(lane.worker.drainRemainingMs(), 0);
});

test('a command killed by a signal settles as an ordinary result and leaves its lane clean', async () => {
  const drain = new AbortController();
  let quarantined = 0;
  const lane = laneWorker({
    operation: 'execute_command',
    guard: { async quarantine() { quarantined += 1; } },
    execute: async () => ({
      ...result({ operation: 'execute_command' } as WorkspaceToolRequest),
      stdout: '',
      exitCode: null,
      signal: 'SIGKILL',
    }) as WorkspaceToolResult,
    receipt: (action) => {
      if (action === 'workspace-cleanup') drain.abort();
    },
  });
  await lane.run(drain.signal).done;
  assert.equal(quarantined, 0);
  assert.deepEqual(actions(lane.exchanges), ['settle', 'workspace-cleanup']);
  const settle = receipt(lane.exchanges, 'settle');
  assert.equal(settle?.status, 'fulfilled');
  assert.equal((settle?.result as { signal?: string } | undefined)?.signal, 'SIGKILL');
});

test('a stop during a drain still aborts and quarantines the interrupted command', async () => {
  const drain = new AbortController();
  let quarantined = 0;
  const lane = laneWorker({
    operation: 'execute_command',
    guard: { async quarantine() { quarantined += 1; } },
    execute: async (signal, controller) => {
      drain.abort();
      controller.abort();
      assert.equal(signal?.aborted, true);
      throw new DOMException('aborted', 'AbortError');
    },
  });
  await lane.run(drain.signal).done;
  assert.equal(quarantined, 1);
  assert.deepEqual(actions(lane.exchanges), ['quarantine']);
});

/** Root `a` as an earlier incarnation left it: one write still pending settlement on disk. */
async function interruptedRoot(t: TestContext): Promise<{ path: string; guard: WorkspaceMutationQuarantine }> {
  const directory = await mkdtemp(join(tmpdir(), 'librechat-code-resume-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'state', 'workspace.json');
  await workspaceMutationGuard(path, 'worker', 'a', 'earlier').arm(pendingMutationReason('write_file'), 'lost');
  return { path, guard: workspaceMutationGuard(path, 'worker', 'a', incarnationId) };
}

for (const codes of [['WORKSPACE_INTERRUPTED'], undefined]) {
  test(`a restart resets an interrupted root before leasing and answers its next call once (${codes ? 'current' : 'older'} Code API)`, async (t) => {
    const { path, guard } = await interruptedRoot(t);
    let executed = 0;
    let markersAtNotice = -1;
    let stop = (): void => undefined;
    const lane = laneWorker({
      operation: 'execute_command',
      leases: 2,
      codes,
      guard,
      execute: async () => {
        executed += 1;
        return result({ operation: 'execute_command' } as WorkspaceToolRequest);
      },
      receipt: async (action, attempt) => {
        if (action === 'settle' && attempt === 1) markersAtNotice = (await loadWorkspaceMutationQuarantines(path)).length;
        if (action === 'workspace-cleanup' && attempt === 2) stop();
      },
    });
    const run = lane.run();
    stop = () => run.controller.abort();
    await run.done;
    const order = lane.exchanges.map(({ action }) => action);
    assert.ok(order.indexOf('reset') < order.indexOf('lease'), 'the fence must be reset before any lease');
    assert.equal(receipt(lane.exchanges, 'reset')?.runtimeSessionId, 'native-workspace:a');
    assert.deepEqual(actions(lane.exchanges), ['reset', 'settle', 'workspace-cleanup', 'settle', 'workspace-cleanup']);
    const [notice, next] = lane.exchanges.filter(({ action }) => action === 'settle').map(({ body }) => body);
    assert.equal(notice.status, 'rejected');
    assert.equal(notice.errorCode, codes ? 'WORKSPACE_INTERRUPTED' : 'EXECUTION_ABORTED');
    assert.match(String(notice.error), /^write_file was interrupted at \S+ when the worker restarted\./);
    assert.equal(next.status, 'fulfilled');
    assert.equal(executed, 1);
    assert.deepEqual(lane.resumed.map((event) => (event as { reset: boolean }).reset), [true]);
    assert.equal(markersAtNotice, 1, 'the marker stays until Code API accepts the notice');
    assert.deepEqual(await loadWorkspaceMutationQuarantines(path), []);
    assert.deepEqual(lane.errors, []);
  });
}

test('an interruption notice Code API refuses is given to the next call instead', async (t) => {
  const { guard } = await interruptedRoot(t);
  let executed = 0;
  let stop = (): void => undefined;
  const lane = laneWorker({
    operation: 'execute_command',
    leases: 3,
    codes: ['WORKSPACE_INTERRUPTED'],
    guard,
    refuse: (action, attempt) => action === 'settle' && attempt === 1,
    execute: async () => {
      executed += 1;
      return result({ operation: 'execute_command' } as WorkspaceToolRequest);
    },
    receipt: (action, attempt) => {
      if (action === 'workspace-cleanup' && attempt === 2) stop();
    },
  });
  const run = lane.run();
  stop = () => run.controller.abort();
  await run.done;
  const settles = lane.exchanges.filter(({ action }) => action === 'settle').map(({ body }) => body);
  assert.deepEqual(settles.map(({ errorCode, status }) => errorCode ?? status), ['WORKSPACE_INTERRUPTED', 'WORKSPACE_INTERRUPTED', 'fulfilled']);
  assert.equal(executed, 1);
  assert.equal(lane.errors.length, 1);
});

test('a fence Code API will not reset keeps the lane quarantined with its marker untouched', async (t) => {
  const { path, guard } = await interruptedRoot(t);
  const [before] = await loadWorkspaceMutationQuarantines(path);
  let stop = (): void => undefined;
  const lane = laneWorker({
    operation: 'read_file',
    guard,
    refuse: (action) => action === 'reset',
    execute: async () => result({ operation: 'read_file' } as WorkspaceToolRequest),
    receipt: (action, attempt) => {
      if (action === 'reset' && attempt === 3) stop();
    },
  });
  const run = lane.run();
  stop = () => run.controller.abort();
  await run.done;
  assert.deepEqual(actions(lane.exchanges), ['reset', 'reset', 'reset']);
  assert.deepEqual(lane.resumed.map((event) => (event as { reset: boolean }).reset), [false]);
  assert.deepEqual(await loadWorkspaceMutationQuarantines(path), [before]);
});

test('a run that ends before the reset leaves the marker in place', async (t) => {
  const { path, guard } = await interruptedRoot(t);
  const [before] = await loadWorkspaceMutationQuarantines(path);
  const lane = laneWorker({
    operation: 'read_file',
    guard,
    registration: () => Response.json({ error: 'Worker request proof has already been used', code: 'PROOF_REPLAYED' }, { status: 401 }),
    execute: async () => result({ operation: 'read_file' } as WorkspaceToolRequest),
  });
  await assert.rejects(lane.run().done, { status: 401 });
  assert.deepEqual(actions(lane.exchanges), []);
  assert.deepEqual(await loadWorkspaceMutationQuarantines(path), [before]);
});

for (const proven of [true, false]) {
  test(`a command whose executor went silent ${proven ? 'and was proven stopped settles as an ordinary failure and releases its lane' : 'without proof still quarantines its lane'}`, async () => {
    const drain = new AbortController();
    let quarantined = 0;
    let cleared = 0;
    const lane = laneWorker({
      operation: 'execute_command',
      guard: {
        async quarantine() { quarantined += 1; },
        async clear() { cleared += 1; },
      },
      execute: async () => {
        throw proven
          ? new NativeExecutorStoppedError()
          : new WorkspaceToolError('Native executor is unavailable', 'COMMAND_UNAVAILABLE', true, true,
            commandFailureDiagnostic('executor_transport', 'rpc_timeout'));
      },
      receipt: (action) => {
        if (action === 'workspace-cleanup' || action === 'quarantine') drain.abort();
      },
    });
    await lane.run(drain.signal).done;
    assert.equal(quarantined, proven ? 0 : 1);
    assert.deepEqual(actions(lane.exchanges), proven ? ['settle', 'workspace-cleanup'] : ['quarantine']);
    if (!proven) return;
    const settle = receipt(lane.exchanges, 'settle');
    assert.equal(settle?.status, 'rejected');
    assert.match(String(settle?.error), /confirmed that every process it started has exited/);
    assert.equal(cleared, 1);
  });
}
