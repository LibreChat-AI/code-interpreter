import assert from 'node:assert/strict';
import test from 'node:test';
import { BridgeWorker } from './worker.js';
import { WorkspaceToolError } from './workspace.js';
import type { BridgeSettlement, BridgeWorkspaceToolCapabilities, WorkspaceToolRequest } from './protocol.js';

const incarnationId = 'incarnation-0000000000000000';
const instance = 'a'.repeat(64);
const request: WorkspaceToolRequest = { protocolVersion: 1, operation: 'read_file', workspaceId: 'primary', path: 'a.txt' };
const answer = {
  protocolVersion: 1, operation: 'read_file', workspaceId: 'primary', path: 'a.txt',
  content: 'one', startLine: 1, endLine: 1, truncated: false,
} as const;
const capabilities: BridgeWorkspaceToolCapabilities = {
  protocolVersion: 1,
  operations: ['read_file'],
  workspaces: [{ id: 'primary', workspaceInstances: ['git_worktree'] }],
};

/** The last ordinary attempt may leave in the same moment as the deadline. Late ones are 100 ms apart. */
const BOUNDARY_MS = 50;

type Reply = (settlement: BridgeSettlement, signal: AbortSignal) => Response | Promise<Response>;

const accept = (): Response => Response.json({ protocolVersion: 1, accepted: true });
const never = (signal: AbortSignal): Promise<Response> =>
  new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

async function settle(reply: Reply, { sent = request, fails = false } = {}) {
  const settled: Array<{ status: string; errorCode?: string; late: boolean }> = [];
  let expiresAt = 0;
  const available = {
    async assertAvailable() {}, async arm() {}, async clear() {}, async quarantine() {},
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    rejectionAckGraceMs: 1_000,
    capabilities: { statefulWorkspace: false, sandboxProfile: 'nsjail', runtimes: ['bash'], workspaceTools: capabilities },
    workspaceQuarantineResolver: async () => available,
    workspaceTools: {
      capabilities,
      async execute() {
        if (fails) throw new WorkspaceToolError('No such file', 'NOT_FOUND');
        return answer;
      },
    },
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/settle')) {
        const settlement = JSON.parse(String(init?.body)) as BridgeSettlement;
        settled.push({
          status: settlement.status,
          ...('errorCode' in settlement ? { errorCode: settlement.errorCode } : {}),
          late: Date.now() >= expiresAt + BOUNDARY_MS,
        });
        return reply(settlement, init!.signal!);
      }
      return Response.json({
        protocolVersion: 1,
        workerId: 'vm-1',
        incarnationId,
        registeredAt: new Date().toISOString(),
        leaseTtlMs: 60_000,
        supportedWorkspaceToolOperations: ['read_file'],
        supportedWorkspaceInstanceTypes: ['git_worktree'],
        supportedWorkspaceToolErrorCodes: ['NOT_FOUND'],
      });
    },
  });
  await worker.register();
  expiresAt = Date.now() + 600;
  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-late',
    workerId: 'vm-1',
    incarnationId,
    generation: 1,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(expiresAt).toISOString(),
    executionKind: 'workspace_tool',
    request: sent,
  }).catch((error: unknown) => settled.push({ status: `failed: ${String(error)}`, late: Date.now() >= expiresAt }));
  return settled;
}

test('a read that Code API calls expired is refused instead of left open', async () => {
  const settled = await settle(({ status }) => status === 'fulfilled'
    ? Response.json({ error: 'Bridge assignment has expired', code: 'ASSIGNMENT_EXPIRED' }, { status: 409 })
    : accept());
  assert.deepEqual(settled.map(({ status, errorCode }) => [status, errorCode]), [
    ['fulfilled', undefined],
    ['rejected', 'EXECUTION_ABORTED'],
  ]);
});

test('an answer from a conversation worktree is refused in time, because the worktree is complete', async () => {
  const settled = await settle(({ status }, signal) => status === 'fulfilled' ? never(signal) : accept(), {
    sent: { ...request, workspaceInstanceId: instance },
  });
  assert.deepEqual(settled.map(({ status, late }) => [status, late]), [['fulfilled', false], ['rejected', false]]);
});

for (const [label, sent, late] of [
  ['is still reported after the deadline', request, true],
  ['in a conversation worktree is not, because the worktree may be unfinished', { ...request, workspaceInstanceId: instance }, false],
] as const) {
  test(`a failed read ${label}`, async () => {
    const end = Date.now() + 800;
    const settled = await settle(() => {
      if (Date.now() < end) throw new TypeError('connection lost');
      return accept();
    }, { sent, fails: true });
    const last = settled.at(-1)!;
    if (late) assert.deepEqual(last, { status: 'rejected', errorCode: 'NOT_FOUND', late: true });
    else {
      assert.match(last.status, /^failed: .*connection lost/);
      assert.equal(settled[0]!.errorCode, 'NOT_FOUND', 'the read itself was tried');
      assert.ok(settled.slice(0, -1).every((entry) => !entry.late), 'nothing is sent after the deadline');
    }
  });
}
