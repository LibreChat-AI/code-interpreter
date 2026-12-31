import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import RedisMock from 'ioredis-mock';
import type Redis from 'ioredis';
import { createHash } from 'node:crypto';
import { RedisBridgeStore } from './store';
import { BridgeWorker } from '../../../packages/code/src/worker';
import { WorkspaceToolError } from '../../../packages/code/src/workspace';
import type { CodeBridgeWorkspaceSettlement } from './store';
import type { WorkspaceMutationQuarantine } from '../../../packages/code/src/worker';
import type {
  BridgeWorkspaceToolCapabilities,
  WorkspaceToolRequest,
  WorkspaceToolResult,
} from '../../../packages/code/src/protocol';

const workerId = 'worker-late';
const incarnationId = 'incarnation-late';
const base = { protocolVersion: 1, workspaceId: 'repo' } as const;
const capabilities: BridgeWorkspaceToolCapabilities = {
  protocolVersion: 1,
  operations: ['read_file', 'search_text', 'list_files', 'preview_edit', 'write_file'],
  workspaces: [{ id: 'repo' }],
};
const read: WorkspaceToolRequest = { ...base, operation: 'read_file', path: 'a.txt' };
const reads: Array<[WorkspaceToolRequest, WorkspaceToolResult]> = [
  [read, { ...base, operation: 'read_file', path: 'a.txt', content: 'one', startLine: 1, endLine: 1, truncated: false }],
  [{ ...base, operation: 'search_text', query: 'one' }, { ...base, operation: 'search_text', matches: [], truncated: false }],
  [{ ...base, operation: 'list_files' }, { ...base, operation: 'list_files', paths: ['a.txt'], truncated: false }],
  [
    { ...base, operation: 'preview_edit', path: 'a.txt', oldText: 'one', newText: 'two' },
    {
      ...base, operation: 'preview_edit', path: 'a.txt', content: 'two', hasUtf8Bom: false,
      baseSha256: createHash('sha256').update('one').digest('hex'), replacements: 1, bytesWritten: 3,
    },
  ],
];
const write: WorkspaceToolRequest = { ...base, operation: 'write_file', path: 'a.txt', content: 'two' };
const written: WorkspaceToolResult = { ...base, operation: 'write_file', path: 'a.txt', bytesWritten: 3, created: false };

type Outcome = CodeBridgeWorkspaceSettlement | { code?: string };

/** The real worker against the real store, on a connection that can lose what the worker sends. */
describe('an answer that does not arrive in time', () => {
  let redis: Redis;
  let store: RedisBridgeStore;
  let controller: AbortController;
  let running: Promise<void>;
  /** Whether the connection loses this settlement. */
  let loses: (status: string) => boolean;
  /** A stalled connection neither answers nor fails; a broken one fails at once. */
  let stalls: boolean;
  let execute: (request: WorkspaceToolRequest) => WorkspaceToolResult;
  let settled: string[];

  beforeEach(async () => {
    redis = new RedisMock() as unknown as Redis;
    store = new RedisBridgeStore(redis, 60, 1000, 2);
    controller = new AbortController();
    settled = [];
    loses = () => false;
    stalls = true;
    const pending = new Set<string>();
    const guard: WorkspaceMutationQuarantine = {
      async assertAvailable() {
        if (pending.size) throw new Error('quarantined');
      },
      async arm(_reason, id) {
        pending.add(id!);
      },
      async clear(id) {
        pending.delete(id!);
      },
      async quarantine() {},
    };
    let ready!: () => void;
    const registered = new Promise<void>((resolve) => (ready = resolve));
    const worker = new BridgeWorker({
      codeApiUrl: 'http://fixture.invalid',
      token: 'fixture',
      workerId,
      incarnationId,
      sandboxEndpoint: 'http://sandbox.invalid',
      leaseWaitMs: 50,
      rejectionAckGraceMs: 3_000,
      capabilities: {
        statefulWorkspace: false,
        sandboxProfile: 'native-srt',
        runtimes: [],
        requiresReadyConfirmation: true,
        workspaceLeaseSlots: 2,
        workspaceTools: capabilities,
      },
      workspaceQuarantines: new Map([['repo', guard]]),
      onError: () => undefined,
      workspaceTools: {
        capabilities,
        mutationFailuresAreAtomic: true,
        execute: async (request) => execute(request),
      },
      fetchImpl: (async (url, init) => {
        const path = new URL(String(url)).pathname;
        const body = JSON.parse(String(init?.body));
        const signal = init?.signal ?? undefined;
        const id = path.split('/').at(-2)!;
        const accepted = { protocolVersion: 1, accepted: true };
        if (path.endsWith('/register')) {
          return Response.json({
            protocolVersion: 1,
            workerId,
            incarnationId,
            registrationGeneration: await store.register(body),
            registeredAt: new Date().toISOString(),
            leaseTtlMs: 60_000,
            workspaceLeaseSlots: 2,
            supportedWorkspaceToolOperations: capabilities.operations,
          });
        }
        if (path.endsWith('/ready')) {
          await store.confirmReady(workerId, incarnationId, body.registrationGeneration);
          ready();
          return Response.json({ protocolVersion: 1, ready: true });
        }
        if (path.endsWith('/lease')) {
          const assignment = await store.lease(
            workerId, incarnationId, body.waitMs, signal, undefined, body.workspaceLeaseSlot,
          );
          return Response.json({ protocolVersion: 1, serverElapsedMs: 0, assignment });
        }
        if (path.endsWith('/ack')) {
          await store.acknowledgeLease(workerId, incarnationId, id, body.generation, body.leaseToken, signal);
          return Response.json(accepted);
        }
        if (path.endsWith('/cancellation')) {
          const cancelled = await store.cancelled(workerId, incarnationId, id, signal);
          return Response.json({ protocolVersion: 1, cancelled });
        }
        if (path.endsWith('/workspace-cleanup')) {
          await store.confirmWorkspaceCleanup(workerId, id, body, signal);
          return Response.json(accepted);
        }
        if (path.endsWith('/settle')) {
          if (loses(body.status)) {
            if (!stalls) throw new TypeError('connection lost');
            return new Promise((_resolve, reject) =>
              signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
          }
          settled.push(body.status);
        }
        await store.settle(workerId, id, body, signal, undefined, path.endsWith('/quarantine'));
        return Response.json(accepted);
      }) as typeof fetch,
    });
    running = worker.run(controller.signal);
    void running.catch(() => undefined);
    await registered;
  });

  afterEach(async () => {
    controller.abort();
    await running.catch(() => undefined);
    await redis.flushall();
    redis.disconnect();
  });

  const send = (request: WorkspaceToolRequest, waitMs: number): Promise<Outcome> =>
    store
      .dispatchWorkspaceTool({ workerId, request, signal: controller.signal, deadlineAtMs: Date.now() + waitMs })
      .catch((error: { code?: string }) => error);

  const answers = (request: WorkspaceToolRequest): WorkspaceToolResult =>
    request.operation === 'write_file' ? written : reads.find(([{ operation }]) => operation === request.operation)![1];

  test.each(reads.map(([request]) => [request.operation, request] as const))(
    '%s is refused before its deadline, and the workspace stays free',
    async (_operation, request) => {
      execute = answers;
      loses = (status) => status === 'fulfilled';
      expect(await send(request, 1_200)).toMatchObject({ status: 'rejected', errorCode: 'EXECUTION_ABORTED' });
      loses = () => false;
      expect(await send(read, 2_000)).toMatchObject({ status: 'fulfilled' });
    },
  );

  test.each([true, false])("a read's own error still frees the workspace after the deadline (stalled: %p)", async (stalled) => {
    stalls = stalled;
    execute = () => {
      throw new WorkspaceToolError('No such file', 'NOT_FOUND');
    };
    // A stalled request ends with the deadline; the next one gets a connection of its own.
    const end = Date.now() + (stalled ? 500 : 1_000);
    loses = () => Date.now() < end;
    await send(read, 800);
    execute = answers;
    expect(await send(read, 3_000)).toMatchObject({ status: 'fulfilled' });
  });

  test('a write keeps its workspace blocked, as nobody knows whether it was seen', async () => {
    execute = answers;
    loses = (status) => status === 'fulfilled';
    expect(await send(write, 1_000)).toMatchObject({
      status: 'rejected',
      error: 'Workspace requires inspection before reset.',
    });
    loses = () => false;
    expect(await send(read, 1_000)).toMatchObject({ code: expect.stringMatching(/^WORKSPACE_QU/) });
    expect(settled.filter((status) => status === 'fulfilled')).toEqual([]);
  });
});
