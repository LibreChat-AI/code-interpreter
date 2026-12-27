import { afterEach, expect, test } from 'bun:test';
import RedisMock from 'ioredis-mock';
import type Redis from 'ioredis';
import { RedisBridgeStore } from './store';
import { CommandSecretsKey } from '../../../packages/code/src/secrets';
import { sealCommandSecrets } from '../../../packages/code/src/secrets-protocol';
import { BRIDGE_PROTOCOL_VERSION, isWorkspaceToolRequest } from '../../../packages/code/src/protocol';
import type { WorkspaceExecuteCommandRequest } from '../../../packages/code/src/protocol';

const redis = new RedisMock() as unknown as Redis;
const workerId = 'secrets-worker';
const incarnationId = 'secrets-incarnation';
const secret = { name: 'SHOP_KEY', value: 'made-up-value-0123456789', hosts: ['api.example.test'] };
const command: WorkspaceExecuteCommandRequest = {
  protocolVersion: BRIDGE_PROTOCOL_VERSION,
  operation: 'execute_command',
  workspaceId: 'repo',
  command: 'npm test',
};
const controllers: AbortController[] = [];
const pending: Promise<unknown>[] = [];

afterEach(async () => {
  for (const controller of controllers.splice(0)) controller.abort();
  await Promise.allSettled(pending.splice(0));
  await redis.flushall();
});

async function register(store: RedisBridgeStore, publicKey?: string): Promise<void> {
  await store.register({
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    workerId,
    incarnationId,
    capabilities: {
      statefulWorkspace: false,
      runtimes: [],
      sandboxProfile: 'native-srt',
      workspaceTools: {
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        operations: ['read_file', 'execute_command'],
        workspaces: [{ id: 'repo' }],
        ...(publicKey === undefined ? {} : { commandSecrets: { version: 1, publicKey } }),
      },
    },
  });
}

function dispatch(store: RedisBridgeStore, request: WorkspaceExecuteCommandRequest): Promise<unknown> {
  const controller = new AbortController();
  controllers.push(controller);
  const result = store.dispatchWorkspaceTool({
    workerId,
    signal: controller.signal,
    deadlineAtMs: Date.now() + 3000,
    executionTimeoutMs: 5000,
    request,
  });
  void result.catch(() => undefined);
  pending.push(result);
  return result;
}

const seal = (key: CommandSecretsKey): WorkspaceExecuteCommandRequest => ({
  ...command,
  secrets: sealCommandSecrets(command, {
    publicKey: key.publicKey,
    workerId,
    requestId: 'request-0000000001',
    expiresAt: Date.now() + 60_000,
    secrets: [secret],
  }),
});

async function stored(): Promise<string> {
  const keys = await redis.keys('*');
  const values = await Promise.all(keys.map(async (key) => {
    const type = await redis.type(key);
    if (type === 'string') return redis.get(key);
    if (type === 'list') return redis.lrange(key, 0, -1);
    if (type === 'hash') return redis.hgetall(key);
    if (type === 'set') return redis.smembers(key);
    if (type === 'zset') return redis.zrange(key, 0, -1);
    throw new Error(`Unread Redis type ${type}`);
  }));
  return JSON.stringify([keys, values]);
}

test('sealed secrets reach the worker as they are, and only the worker can read them', async () => {
  const store = new RedisBridgeStore(redis, 60, 1000);
  const key = new CommandSecretsKey();
  await register(store, key.publicKey);
  const status = await store.workerStatus(workerId);
  expect(status.capabilities?.workspaceTools?.commandSecrets).toEqual({ version: 1, publicKey: key.publicKey });

  const request = seal(key);
  const response = dispatch(store, request);
  const assignment = await store.lease(workerId, incarnationId, 2000);
  if (assignment == null) throw new Error('no assignment');
  expect(assignment.request).toMatchObject({ secrets: request.secrets });
  const state = await stored();
  expect(state).toContain(request.secrets!.data);
  for (const part of [secret.name, secret.value, secret.hosts[0]!]) expect(state).not.toContain(part);

  const { assignmentId, generation, leaseToken, request: leased } = assignment;
  if (!isWorkspaceToolRequest(leased) || leased.operation !== 'execute_command') throw new Error('unexpected assignment');
  expect(key.open(leased, { workerId, assignmentId, now: Date.now() })).toEqual([secret]);

  // A cancelled command would wait for the worker, so finish this one as a worker does.
  await store.acknowledgeLease(workerId, incarnationId, assignmentId, generation, leaseToken);
  await store.settle(workerId, assignmentId, {
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    incarnationId,
    generation,
    leaseToken,
    status: 'fulfilled',
    result: {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      operation: 'execute_command',
      workspaceId: 'repo',
      exitCode: 0,
      stdout: 'ran',
      stderr: '',
      truncated: false,
      timedOut: false,
    },
  });
  await expect(response).resolves.toMatchObject({ status: 'fulfilled', result: { stdout: 'ran' } });
});

test('sealed secrets are refused for a worker that does not announce a key', async () => {
  const store = new RedisBridgeStore(redis, 60, 1000);
  await register(store);
  await expect(dispatch(store, seal(new CommandSecretsKey()))).rejects.toMatchObject({ code: 'WORKER_MISMATCH' });
});

test('sealed secrets are refused while the operator opted out', async () => {
  const store = new RedisBridgeStore(
    redis, 60, 1000, 1, false, true, false, undefined, false, undefined, true, false,
  );
  const key = new CommandSecretsKey();
  await register(store, key.publicKey);
  await expect(dispatch(store, seal(key))).rejects.toMatchObject({ code: 'WORKER_MISMATCH' });
});
