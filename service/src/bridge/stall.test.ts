import { expect, spyOn, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import RedisMock from 'ioredis-mock';
import type Redis from 'ioredis';
import logger from '../logger';
import { RedisBridgeStore } from './store';
import type { CodeBridgeWorkspaceSettlement } from './store';
import { BridgeWorker } from '../../../packages/code/src/worker';
import { WorkspaceToolError } from '../../../packages/code/src/workspace';
import type { WorkspaceMutationQuarantine } from '../../../packages/code/src/worker';
import type {
  BridgeAssignment,
  BridgeWorkspaceToolCapabilities,
  WorkspaceExecuteCommandResult,
  WorkspaceToolRequest,
} from '../../../packages/code/src/protocol';

const workerId = 'worker-stall';
const incarnationId = 'incarnation-stall';
const lanes = ['one', 'two', 'three'];
const capabilities: BridgeWorkspaceToolCapabilities = {
  protocolVersion: 1,
  operations: ['execute_command'],
  workspaces: [{ id: 'repo', workspaceScopes: ['git_linked_worktree'] }],
  commandFeatures: ['detached'],
};
const PENDING = /^Workspace mutation (execute_command|write_file|edit_file|import_file) is pending settlement$/;

type Dispatched = CodeBridgeWorkspaceSettlement | { code?: string };

interface Harness {
  redis: Redis;
  store: RedisBridgeStore;
  dir: string;
  guards: Map<string, ReturnType<typeof memoryGuard>>;
  state: HarnessState;
  dispatch(worktree: string | undefined, command: string, waitMs?: number, detached?: boolean): Promise<Dispatched>;
  pid(file: string): Promise<number>;
  stop(): Promise<void>;
}

interface HarnessState {
  actions: string[];
  leased: Map<string, string>;
  started: string[];
  quarantined: string[];
  resumed: string[];
  lapses: number[];
  errors: unknown[];
  cancelled: number;
  ready: number;
  /** Answers a worker request before the store sees it. */
  respond?: (action: string, id: string) => Response | undefined;
  /** Delays a worker request before the store sees it. */
  hold?: (action: string, id: string) => Promise<void> | undefined;
  /** Assignment IDs in the order the worker leased them. */
  leasedIds: string[];
  /** Assignment IDs whose quarantine receipt the store accepted. */
  receipts: string[];
  /** Code API before this change: a registration that expired reads as a cancelled assignment. */
  legacyCancellation: boolean;
  /** Holds registrations after the stall, the worst order for a host that thaws. */
  held?: { promise: Promise<void>; resolve: () => void };
  onReady?: () => void;
}

/** Freezes the whole process as a host under memory pressure does: no timer, heartbeat or I/O runs. */
function stall(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // frozen
  }
}

async function until(condition: () => boolean | Promise<boolean>, ms = 8_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * The durable guard's rules over memory, for one incarnation: its file storage needs a
 * root-owned path, and workspace-guards.test.ts covers that storage and classification.
 */
interface MemoryGuard {
  guard: WorkspaceMutationQuarantine;
  markers: Map<string, string>;
  finds: { count: number };
  /** Runs after a scan has read the markers and before it answers, as file I/O can be overtaken. */
  pause: { scan?: () => Promise<void> };
}

function memoryGuard(): MemoryGuard {
  const markers = new Map<string, string>();
  const finds = { count: 0 };
  const pause: MemoryGuard['pause'] = {};
  const guard: WorkspaceMutationQuarantine = {
    async assertAvailable(isLive) {
      for (const id of markers.keys()) if (isLive?.(id) !== true) throw new Error('Workspace is quarantined');
    },
    async hasMarker(id) {
      return markers.has(id);
    },
    async arm(reason, id) {
      markers.set(id!, reason);
    },
    async clear(id) {
      markers.delete(id!);
    },
    async quarantine() {},
    async findInterrupted(released) {
      finds.count += 1;
      const found = [...markers];
      const releasable = found.length > 0 && found.every(([id, reason]) => PENDING.test(reason) && released?.(id) === true);
      await pause.scan?.();
      if (!releasable) return undefined;
      return {
        operation: PENDING.exec(found[0][1])![1],
        quarantinedAt: new Date().toISOString(),
        clear: async (): Promise<void> => {
          for (const [id] of found) markers.delete(id);
        },
      };
    },
  };
  guard.detached = { arm: guard.arm, clear: guard.clear, quarantine: guard.quarantine };
  return { guard, markers, finds, pause };
}

/** The native sandbox's outcome rules on a real process group: an abort rejects, a signal is a result. */
async function run(
  cwd: string,
  children: Set<number>,
  request: WorkspaceToolRequest,
  signal?: AbortSignal,
): Promise<WorkspaceExecuteCommandResult> {
  if (request.operation !== 'execute_command') throw new Error('Only commands run here');
  if (request.command === 'lose-executor')
    throw new WorkspaceToolError('Native executor is unavailable', 'COMMAND_UNAVAILABLE', true, true);
  const child = spawn('/bin/sh', ['-c', request.command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  children.add(child.pid!);
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk;
  });
  const kill = (): void => {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      // Already exited.
    }
  };
  signal?.addEventListener('abort', kill, { once: true });
  const [code, killed] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
    child.once('close', (exitCode, exitSignal) => resolve([exitCode, exitSignal])));
  signal?.removeEventListener('abort', kill);
  children.delete(child.pid!);
  if (signal?.aborted === true) throw new WorkspaceToolError('Workspace command execution aborted', 'EXECUTION_ABORTED', true, false);
  return {
    protocolVersion: 1, operation: 'execute_command', workspaceId: request.workspaceId,
    exitCode: killed ? null : code, ...(killed ? { signal: killed } : {}),
    stdout, stderr: '', truncated: false, timedOut: false,
  };
}

/**
 * A real store and worker over fetch, with three linked-worktree lanes of one checkout. `leaseTtlMs`
 * is the registration lifetime the worker is told; the store keeps its own TTL in seconds.
 */
async function harness(ttlSeconds: number, leaseTtlMs = ttlSeconds * 1000): Promise<Harness> {
  const redis = new RedisMock() as unknown as Redis;
  await redis.flushall();
  const store = new RedisBridgeStore(redis, ttlSeconds, 1000, 4);
  const dir = await mkdtemp(join(tmpdir(), 'bridge-stall-'));
  const guards = new Map(lanes.map((lane) => [lane, memoryGuard()]));
  const root = memoryGuard();
  const children = new Set<number>();
  const controller = new AbortController();
  const state: HarnessState = {
    actions: [], leased: new Map(), started: [], quarantined: [], resumed: [], lapses: [], errors: [],
    cancelled: 0, ready: 0, legacyCancellation: false, leasedIds: [], receipts: [],
  };
  /** The legacy order is fixed by a cancellation answered during the lapse; otherwise by the first refusal. */
  const refused = (action: string): void => {
    if (action === 'lease' || (state.legacyCancellation && action !== 'cancellation')) return;
    state.held?.resolve();
  };
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(String(init?.body));
    const signal = init?.signal ?? undefined;
    const [id, action] = path.split('/').slice(-2);
    if (action !== 'lease') state.actions.push(action);
    await state.hold?.(action, id);
    const injected = state.respond?.(action, id);
    if (injected != null) {
      refused(action);
      return injected;
    }
    try {
      switch (action) {
      case 'register': {
        await state.held?.promise;
        return Response.json({
          protocolVersion: 1, workerId, incarnationId,
          registrationGeneration: await store.register(body),
          registeredAt: new Date().toISOString(), leaseTtlMs,
          workspaceLeaseSlots: store.workspaceLeaseCapacity(4),
          supportedWorkspaceToolOperations: ['execute_command'],
          supportedWorkspaceScopes: ['git_linked_worktree'],
          supportedWorkspaceCommandFeatures: ['detached'],
          supportedWorkspaceToolErrorCodes: ['NOT_FOUND', 'WORKSPACE_INTERRUPTED'],
        });
      }
      case 'ready':
        await store.confirmReady(workerId, incarnationId, body.registrationGeneration);
        return Response.json({ protocolVersion: 1, ready: true });
      case 'lease': {
        const assignment = (await store.lease(
          workerId, incarnationId, body.waitMs, signal, undefined, body.workspaceLeaseSlot,
        )) as BridgeAssignment | null;
        const worktree = (assignment?.request as { worktree?: string } | undefined)?.worktree;
        if (assignment != null && worktree != null) state.leased.set(worktree, assignment.assignmentId);
        if (assignment != null) state.leasedIds.push(assignment.assignmentId);
        return Response.json({ protocolVersion: 1, serverElapsedMs: 0, assignment });
      }
      case 'ack':
        await store.acknowledgeLease(workerId, incarnationId, id, body.generation, body.leaseToken, signal);
        return Response.json({ protocolVersion: 1, accepted: true });
      case 'cancellation': {
        const lapsed = state.legacyCancellation && (await redis.get(`codeapi:bridge:v1:worker:${workerId}`)) == null;
        const cancelled = lapsed || (await store.cancelled(workerId, incarnationId, id, signal));
        if (cancelled) {
          state.cancelled += 1;
          refused(action);
        }
        return Response.json({ protocolVersion: 1, cancelled });
      }
      case 'workspace-cleanup':
        await store.confirmWorkspaceCleanup(workerId, id, body, signal);
        return Response.json({ protocolVersion: 1, accepted: true });
      case 'reset':
        await store.resetWorkspace(workerId, body.incarnationId, body.runtimeSessionId, signal);
        return Response.json({ protocolVersion: 1, reset: true });
      default:
        await store.settle(workerId, id, body, signal, undefined, action === 'quarantine');
        if (action === 'quarantine') state.receipts.push(id);
        return Response.json({ protocolVersion: 1, accepted: true });
      }
    } catch (error) {
      const code = (error as { code?: string }).code;
      refused(action);
      return Response.json({ error: (error as Error).message, code }, { status: code === 'WORKER_BUSY' ? 503 : 409 });
    }
  }) as typeof fetch;
  const worker = new BridgeWorker({
    codeApiUrl: 'http://fixture.invalid', token: 'fixture', workerId, incarnationId,
    sandboxEndpoint: 'http://sandbox.invalid', leaseWaitMs: 50, cancellationPollIntervalMs: 50,
    reconnectDelayMs: 20, reconnectMaxDelayMs: 100, workspaceCleanupTimeoutMs: 200, rejectionAckGraceMs: 1_000,
    capabilities: {
      statefulWorkspace: false, sandboxProfile: 'native-srt', runtimes: [],
      requiresReadyConfirmation: true, workspaceLeaseSlots: 4, workspaceTools: capabilities,
    },
    workspaceQuarantines: new Map([['repo', root.guard]]),
    linkedWorktreeQuarantineResolver: async (_workspaceId, worktree): Promise<WorkspaceMutationQuarantine> => guards.get(worktree)!.guard,
    linkedWorktreeNames: async (): Promise<string[]> => lanes,
    workspaceTools: {
      capabilities,
      mutationFailuresAreAtomic: true,
      execute: async (request, signal): Promise<WorkspaceExecuteCommandResult> => {
        const worktree = (request as { worktree?: string }).worktree;
        if (worktree != null) state.started.push(worktree);
        return await run(dir, children, request, signal);
      },
    },
    onError: (error): void => void state.errors.push(error),
    onLapse: ({ gapMs }): void => void state.lapses.push(gapMs),
    onQuarantine: ({ worktree }): void => void state.quarantined.push(worktree ?? 'repo'),
    onResume: ({ worktree, live }): void => {
      if (live === true) state.resumed.push(worktree ?? 'repo');
    },
    onReady: (): void => {
      state.ready += 1;
      state.onReady?.();
    },
    fetchImpl,
  });
  const running = worker.run(controller.signal).catch((error: unknown) => {
    state.errors.push(error);
  });
  await until(() => state.ready > 0);
  return {
    redis, store, dir, guards, state,
    dispatch: async (worktree: string | undefined, command: string, waitMs = 10_000, detached = false): Promise<Dispatched> =>
      store.dispatchWorkspaceTool({
        workerId, signal: controller.signal, deadlineAtMs: Date.now() + waitMs,
        request: {
          protocolVersion: 1, operation: 'execute_command', workspaceId: 'repo',
          ...(worktree == null ? {} : { worktree }), ...(detached ? { detached: true } : {}), command, timeoutMs: 20_000,
        },
      }).catch((error: { code?: string }) => ({ code: error.code })),
    pid: async (file: string): Promise<number> => Number((await readFile(join(dir, file), 'utf8').catch(() => '')).trim()),
    async stop(): Promise<void> {
      controller.abort();
      await Promise.race([running, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      for (const pid of children) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      }
      await rm(dir, { recursive: true, force: true });
      await redis.flushall();
      redis.disconnect();
    },
  };
}

for (const legacyCancellation of [false, true]) {
  test(`a host stall past the registration TTL and an OOM-killed command leave every lane usable${
    legacyCancellation ? ', against a Code API that reads the lapse as a cancellation' : ''
  }`, async () => {
    const warn = spyOn(logger, 'warn');
    const h = await harness(60, 1_000);
    h.state.legacyCancellation = legacyCancellation;
    try {
      const calls = [
        h.dispatch('one', 'echo $$ > one.pid; exec sleep 30'),
        h.dispatch('two', 'sleep 2.5; echo two'),
        h.dispatch('three', 'sleep 2.5; echo three'),
      ];
      await until(async () => h.state.started.length === 3 && (await h.pid('one.pid')) > 0);
      const pid = await h.pid('one.pid');
      // Right after a heartbeat the host freezes past the worker's 1 s registration, and the kernel kills lane
      // one's command. ioredis-mock expires keys with timers that a frozen loop defers until they delete keys set
      // again after it, so the keys a TTL expires are dropped here, as Redis would have expired them.
      await new Promise<void>((resolve) => {
        h.state.onReady = (): void => {
          h.state.onReady = undefined;
          resolve();
        };
      });
      const registration = `codeapi:bridge:v1:worker:${workerId}`;
      await h.redis.del(registration, `${registration}:incarnation`, `${registration}:workspace-slot-capacity`, `${registration}:ready`);
      let resolveHeld!: () => void;
      h.state.held = { promise: new Promise<void>((resolve) => { resolveHeld = resolve; }), resolve: (): void => resolveHeld() };
      setTimeout(() => h.state.held?.resolve(), 3_000);
      spawn('/bin/sh', ['-c', `sleep 0.3; kill -KILL ${pid}`], { stdio: 'ignore' });
      stall(1_600);
      const [one, two, three] = await Promise.all(calls);
      expect(one).toMatchObject({ status: 'fulfilled', result: { exitCode: null, signal: 'SIGKILL' } });
      expect(two).toMatchObject({ status: 'fulfilled', result: { exitCode: 0, stdout: 'two\n' } });
      expect(three).toMatchObject({ status: 'fulfilled', result: { exitCode: 0, stdout: 'three\n' } });
      await until(() => lanes.every((lane) => h.guards.get(lane)!.markers.size === 0));
      expect(h.state.quarantined).toEqual([]);
      expect(h.state.actions).not.toContain('quarantine');
      for (const lane of [...lanes, undefined]) {
        await until(async () => (await h.store.workerStatus(workerId)).ready);
        expect(await h.dispatch(lane, 'echo next')).toMatchObject({ status: 'fulfilled', result: { stdout: 'next\n' } });
      }
      expect(h.state.lapses.some((gapMs) => gapMs >= 1_000)).toBe(true);
      const warnings: unknown[][] = warn.mock.calls;
      const logged = warnings.map(([message, meta]) =>
        [message, (meta as Record<string, string> | undefined)?.['codeapi.bridge.fence_reason']]);
      expect(logged).toContainEqual(['Bridge worker re-registered after its registration expired', undefined]);
      if (legacyCancellation) expect(h.state.cancelled).toBeGreaterThan(0);
      else expect(logged).toContainEqual(['Bridge assignment fenced', 'registration_missing']);
    } catch (error) {
      throw new AggregateError([error, ...h.state.errors], `Worker actions: ${h.state.actions.join(',')}`);
    } finally {
      warn.mockRestore();
      await h.stop();
    }
  }, 30_000);
}

test('a killed command whose result Code API refused resumes its lane once the worker is idle', async () => {
  const h = await harness(60);
  try {
    let refused = false;
    h.state.respond = (action, id): Response | undefined => {
      if (action !== 'settle' || refused || id !== h.state.leased.get('one')) return undefined;
      refused = true;
      return Response.json({ error: 'Bridge assignment has expired', code: 'ASSIGNMENT_EXPIRED' }, { status: 409 });
    };
    const one = h.dispatch('one', 'echo $$ > one.pid; exec sleep 30');
    const others = [h.dispatch('two', 'sleep 1.5; echo two'), h.dispatch('three', 'sleep 1.5; echo three')];
    await until(async () => h.state.started.length === 3 && (await h.pid('one.pid')) > 0);
    // The kernel's OOM killer takes lane one's command; the worker stays up.
    process.kill(await h.pid('one.pid'), 'SIGKILL');
    expect(await one).toMatchObject({ status: 'rejected', error: 'Workspace requires inspection before reset.' });
    // Fenced at Code API while the other lanes still run: nothing is reset under them.
    expect(await h.dispatch('one', 'echo early', 1_000)).toMatchObject({ code: 'WORKSPACE_QUARANTINED' });
    expect(h.state.resumed).toEqual([]);
    const [two, three] = await Promise.all(others);
    expect(two).toMatchObject({ status: 'fulfilled', result: { stdout: 'two\n' } });
    expect(three).toMatchObject({ status: 'fulfilled', result: { stdout: 'three\n' } });
    await until(() => h.state.resumed.length > 0);
    expect(h.state.resumed).toEqual(['one']);
    expect(await h.dispatch('one', 'echo again')).toMatchObject({
      status: 'rejected', errorCode: 'WORKSPACE_INTERRUPTED', error: expect.stringContaining('before its result was confirmed'),
    });
    expect(h.guards.get('one')!.markers.size).toBe(0);
    expect(await h.dispatch('one', 'echo after')).toMatchObject({ status: 'fulfilled', result: { stdout: 'after\n' } });
    expect(await h.dispatch(undefined, 'echo checkout')).toMatchObject({ status: 'fulfilled', result: { stdout: 'checkout\n' } });
    expect(h.state.quarantined).toEqual(['one']);
  } catch (error) {
    throw new AggregateError([error, ...h.state.errors], `Worker actions: ${h.state.actions.join(',')}`);
  } finally {
    await h.stop();
  }
}, 30_000);

test('a cancelled command whose rejection was refused runs once, leaves the other lanes running, and resumes', async () => {
  const h = await harness(60);
  try {
    let refused = false;
    h.state.respond = (action, id): Response | undefined => {
      if (action !== 'settle' || refused || id !== h.state.leased.get('one')) return undefined;
      refused = true;
      return Response.json({ error: 'Bridge assignment lease is stale', code: 'ASSIGNMENT_FENCED' }, { status: 409 });
    };
    const one = h.dispatch('one', 'echo $$ >> one.runs; exec sleep 30');
    const two = h.dispatch('two', 'sleep 1; echo two');
    await until(async () => h.state.started.includes('two') && (await h.pid('one.runs')) > 0);
    await h.redis.set(`codeapi:bridge:v1:assignment:${h.state.leased.get('one')}:cancelled`, '1');
    expect(await one).toMatchObject({ status: 'rejected', error: 'Workspace requires inspection before reset.' });
    expect(await two).toMatchObject({ status: 'fulfilled', result: { stdout: 'two\n' } });
    await until(() => h.state.resumed.length > 0);
    expect(await h.dispatch('one', 'echo again')).toMatchObject({ status: 'rejected', errorCode: 'WORKSPACE_INTERRUPTED' });
    expect(await h.dispatch('one', 'echo after')).toMatchObject({ status: 'fulfilled', result: { stdout: 'after\n' } });
    expect((await readFile(join(h.dir, 'one.runs'), 'utf8')).trim().split('\n')).toHaveLength(1);
  } catch (error) {
    throw new AggregateError([error, ...h.state.errors], `Worker actions: ${h.state.actions.join(',')}`);
  } finally {
    await h.stop();
  }
}, 30_000);

test('two detached commands quarantined on one lane resume together when their receipts overlap', async () => {
  const h = await harness(60);
  try {
    const refused = new Set<string>();
    h.state.respond = (action, id): Response | undefined => {
      // Only the two detached commands: the notice and the calls after it settle normally.
      if (action !== 'settle' || refused.size >= 2 || refused.has(id)) return undefined;
      refused.add(id);
      return Response.json({ error: 'Bridge assignment has expired', code: 'ASSIGNMENT_EXPIRED' }, { status: 409 });
    };
    const lane = h.guards.get('one')!;
    const slow = h.dispatch('one', 'sleep 1; echo slow', 10_000, true);
    await until(() => h.state.started.length === 1);
    // The slow command's receipt is still pending when the idle check next looks at the lane. Startup's #459
    // scan already classified it once, so only a later check counts.
    const startupFinds = lane.finds.count;
    h.state.hold = async (action, id): Promise<void> => {
      if (action === 'quarantine' && id === h.state.leasedIds[0]) await until(() => lane.finds.count > startupFinds);
    };
    const fast = h.dispatch('one', 'echo fast', 10_000, true);
    const [first, second] = await Promise.all([slow, fast]);
    expect(first).toMatchObject({ status: 'rejected', error: 'Workspace requires inspection before reset.' });
    expect(second).toMatchObject({ status: 'rejected', error: 'Workspace requires inspection before reset.' });
    await until(() => h.state.resumed.length > 0);
    expect(h.state.resumed).toEqual(['one']);
    // One idle check declined the lane while the slow receipt was pending, and a later one resumed it.
    expect(lane.finds.count).toBeGreaterThanOrEqual(startupFinds + 2);
    expect(await h.dispatch('one', 'echo again')).toMatchObject({ status: 'rejected', errorCode: 'WORKSPACE_INTERRUPTED' });
    expect(lane.markers.size).toBe(0);
    expect(await h.dispatch('one', 'echo after')).toMatchObject({ status: 'fulfilled', result: { stdout: 'after\n' } });
    expect(h.state.quarantined).toEqual(['one', 'one']);
  } catch (error) {
    throw new AggregateError([error, ...h.state.errors], `Worker actions: ${h.state.actions.join(',')}`);
  } finally {
    await h.stop();
  }
}, 30_000);

test('a quarantine receipt accepted while the idle check scans its lane still queues that lane', async () => {
  const h = await harness(60);
  try {
    const refused = new Set<string>();
    h.state.respond = (action, id): Response | undefined => {
      // Only the two detached commands: the notice and the calls after it settle normally.
      if (action !== 'settle' || refused.size >= 2 || refused.has(id)) return undefined;
      refused.add(id);
      return Response.json({ error: 'Bridge assignment has expired', code: 'ASSIGNMENT_EXPIRED' }, { status: 409 });
    };
    const lane = h.guards.get('one')!;
    const startupFinds = lane.finds.count;
    let scanning!: () => void;
    const scanned = new Promise<void>((resolve) => {
      scanning = resolve;
    });
    let paused = false;
    // The first idle scan reads both markers, the slow one not yet released, then waits while that receipt is accepted.
    lane.pause.scan = async (): Promise<void> => {
      if (paused || lane.finds.count <= startupFinds) return;
      paused = true;
      scanning();
      const slow = h.state.leasedIds[0];
      await until(() => h.state.receipts.includes(slow));
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    h.state.hold = async (action, id): Promise<void> => {
      if (action === 'quarantine' && id === h.state.leasedIds[0]) await scanned;
    };
    const slow = h.dispatch('one', 'sleep 1; echo slow', 10_000, true);
    await until(() => h.state.started.length === 1);
    const fast = h.dispatch('one', 'echo fast', 10_000, true);
    expect(await Promise.all([slow, fast])).toMatchObject([
      { status: 'rejected', error: 'Workspace requires inspection before reset.' },
      { status: 'rejected', error: 'Workspace requires inspection before reset.' },
    ]);
    expect(paused).toBe(true);
    await until(() => h.state.resumed.length > 0);
    expect(h.state.resumed).toEqual(['one']);
    expect(await h.dispatch('one', 'echo again')).toMatchObject({ status: 'rejected', errorCode: 'WORKSPACE_INTERRUPTED' });
    expect(lane.markers.size).toBe(0);
    expect(await h.dispatch('one', 'echo after')).toMatchObject({ status: 'fulfilled', result: { stdout: 'after\n' } });
  } catch (error) {
    throw new AggregateError([error, ...h.state.errors], `Worker actions: ${h.state.actions.join(',')}`);
  } finally {
    await h.stop();
  }
}, 30_000);

test('a lane whose executor was lost stays quarantined: no proven exit, no live reset', async () => {
  const h = await harness(60);
  try {
    expect(await h.dispatch('one', 'lose-executor')).toMatchObject({
      status: 'rejected', error: 'Workspace requires inspection before reset.',
    });
    expect(await h.dispatch('two', 'echo two')).toMatchObject({ status: 'fulfilled', result: { stdout: 'two\n' } });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(h.state.resumed).toEqual([]);
    expect(await h.dispatch('one', 'echo again', 1_000)).toMatchObject({ code: 'WORKSPACE_QUARANTINED' });
    expect(h.guards.get('one')!.markers.size).toBe(1);
  } finally {
    await h.stop();
  }
}, 30_000);

test('a lapsed registration is not a cancellation; a fenced, quarantined or replaced incarnation still is', async () => {
  const redis = new RedisMock() as unknown as Redis;
  await redis.flushall();
  const store = new RedisBridgeStore(redis, 60, 1000, 4);
  const prefix = 'codeapi:bridge:v1';
  const registration = `${prefix}:worker:${workerId}`;
  await redis.set(`${prefix}:assignment:a1`, JSON.stringify({ workerId, incarnationId }));
  expect(await store.cancelled(workerId, incarnationId, 'a1')).toBe(false);
  for (const marker of [
    'assignment:a1:cancelled',
    `worker:${workerId}:incarnation:${incarnationId}:fenced`,
    `worker:${workerId}:incarnation:${incarnationId}:quarantined`,
  ]) {
    await redis.set(`${prefix}:${marker}`, '1');
    expect(await store.cancelled(workerId, incarnationId, 'a1')).toBe(true);
    await redis.del(`${prefix}:${marker}`);
  }
  await redis.set(registration, JSON.stringify({ incarnationId: 'successor' }));
  expect(await store.cancelled(workerId, incarnationId, 'a1')).toBe(true);
  await redis.set(registration, JSON.stringify({ incarnationId }));
  expect(await store.cancelled(workerId, incarnationId, 'a1')).toBe(false);
  await redis.flushall();
  redis.disconnect();
});
