import { createServer } from 'node:http';
import type { Server } from 'node:http';

import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import express, { json } from 'express';
import RedisMock from 'ioredis-mock';
import type Redis from 'ioredis';

import logger from '../logger';
import { applyPrincipal } from '../auth/principal';
import { RedisBridgeStore } from '../bridge/store';
import { WORKSPACE_RESULT_FEATURES_HEADER } from '../bridge/command-resources';
import { admissionTransitionAttributes } from './outcome';
import { RedisWorkspaceRequests } from './requests';
import { createWorkspaceToolsRouter } from './router';
import type { StoredWorkspaceRequest } from './requests';

const redis = new RedisMock() as unknown as Redis;
const workerId = 'measured-worker';
const incarnationId = 'incarnation-00000001';
const requestId = 'http-request-000001';
const activeKey = 'codeapi:workspace-requests:v1:active';
const resources = { durationMs: 2210, cpuMs: 1900, peakMemoryBytes: 3_328_599_654, oomKilled: true };
const command = { protocolVersion: 1, operation: 'execute_command', workspaceId: 'primary', command: 'make test' };
const commandResult = {
  protocolVersion: 1 as const,
  operation: 'execute_command' as const,
  workspaceId: 'primary',
  exitCode: 137,
  stdout: '',
  stderr: 'Killed\n',
  truncated: false,
  timedOut: false,
};

let server: Server | undefined;
let logged: ReturnType<typeof Promise.withResolvers<void>>;
let logSpy: ReturnType<typeof spyOn<typeof logger, 'log'>>;

beforeEach(() => {
  logged = Promise.withResolvers<void>();
  logSpy = spyOn(logger, 'log').mockImplementation(() => { logged.resolve(); return logger; });
});

afterEach(async () => {
  server?.close();
  server = undefined;
  logSpy.mockRestore();
  await redis.flushall();
});

async function listen(options: Parameters<typeof createWorkspaceToolsRouter>[0]): Promise<string> {
  const app = express();
  app.use(json());
  app.use((req, _res, next) => {
    applyPrincipal(req, { userId: 'user', tenantId: 'tenant', principalSource: 'local', codeWorkerId: workerId });
    next();
  });
  app.use(createWorkspaceToolsRouter(options));
  server = createServer(app);
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address == null || typeof address === 'string') throw new Error('Expected TCP listener');
  return `http://127.0.0.1:${address.port}`;
}

test.each([
  ['a caller that names resources', 'lane_git, resources', true],
  ['a caller that names something else', 'lane_git', false],
  ['an older caller', undefined, false],
] as const)('%s on the synchronous route: resources are logged and returned only when accepted', async (_case, header, returned) => {
  const url = await listen({
    backend: 'remote-bridge', configuredWorkerId: workerId, dynamicWorkers: false,
    store: {
      async dispatchWorkspaceTool() {
        return {
          protocolVersion: 1, generation: 1, leaseToken: 'lease-token', incarnationId,
          status: 'fulfilled', result: commandResult, resources,
        };
      },
    },
  });
  const response = await fetch(`${url}/workspace-tools/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(header ? { [WORKSPACE_RESULT_FEATURES_HEADER]: header } : {}) },
    body: JSON.stringify(command),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(returned ? { ...commandResult, resources } : commandResult);
  await logged.promise;
  expect(logSpy).toHaveBeenCalledWith('info', 'Workspace tool request completed', expect.objectContaining({
    operation: 'execute_command', status: 200, resources,
  }));
});

test('a command without resources is returned and logged as before', async () => {
  const url = await listen({
    backend: 'remote-bridge', configuredWorkerId: workerId, dynamicWorkers: false,
    store: {
      async dispatchWorkspaceTool() {
        return {
          protocolVersion: 1, generation: 1, leaseToken: 'lease-token', incarnationId,
          status: 'fulfilled', result: commandResult,
        };
      },
    },
  });
  const response = await fetch(`${url}/workspace-tools/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [WORKSPACE_RESULT_FEATURES_HEADER]: 'resources' },
    body: JSON.stringify(command),
  });
  expect(await response.json()).toEqual(commandResult);
  await logged.promise;
  const attributes = logSpy.mock.calls[0].at(-1) as Record<string, unknown>;
  expect(attributes.resources).toBeUndefined();
});

test('resources a replica stored without checking them are neither returned nor logged when malformed', async () => {
  const url = await listen({
    backend: 'remote-bridge', configuredWorkerId: workerId, dynamicWorkers: false,
    store: {
      async dispatchWorkspaceTool() {
        return {
          protocolVersion: 1, generation: 1, leaseToken: 'lease-token', incarnationId,
          status: 'fulfilled', result: commandResult, resources: { durationMs: 'long', note: 'private' } as never,
        };
      },
    },
  });
  const response = await fetch(`${url}/workspace-tools/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [WORKSPACE_RESULT_FEATURES_HEADER]: 'resources' },
    body: JSON.stringify(command),
  });
  expect(await response.json()).toEqual(commandResult);
  await logged.promise;
  const attributes = logSpy.mock.calls[0].at(-1) as Record<string, unknown>;
  expect(attributes.resources).toBeUndefined();
});

test('a durable command returns its resources only to a caller that names them, and records them on the transition', async () => {
  const bridge = new RedisBridgeStore(redis);
  await bridge.register({
    protocolVersion: 1, workerId, incarnationId,
    capabilities: {
      sandboxProfile: 'native-srt', statefulWorkspace: false, runtimes: ['bash'],
      workspaceTools: {
        protocolVersion: 1, operations: ['read_file', 'execute_command'], workspaces: [{ id: 'primary' }],
        commandResultFeatures: ['resources'],
      },
    },
  });
  const transitions: StoredWorkspaceRequest[] = [];
  const requests = new RedisWorkspaceRequests(redis, bridge, record => { transitions.push(record); });
  const tick = async (): Promise<void> => {
    for (const key of await redis.zrange(activeKey, 0, -1)) await redis.zadd(activeKey, 0, key);
    await requests.reconcile();
  };
  const url = await listen({ backend: 'remote-bridge', configuredWorkerId: workerId, dynamicWorkers: false, store: bridge, requests });
  const headers = { 'Content-Type': 'application/json', 'X-LibreChat-Workspace-Request-Id': requestId };
  const submitted = await fetch(`${url}/workspace-tools/requests`, { method: 'POST', headers, body: JSON.stringify(command) });
  expect(submitted.status).toBe(202);

  await tick();
  const assignment = (await bridge.lease(workerId, incarnationId, 0))!;
  await bridge.acknowledgeLease(workerId, incarnationId, assignment.assignmentId, assignment.generation, assignment.leaseToken);
  await bridge.settle(workerId, assignment.assignmentId, {
    protocolVersion: 1, incarnationId, generation: assignment.generation, leaseToken: assignment.leaseToken,
    status: 'fulfilled', result: commandResult, resources,
  });
  await tick();

  const status = (accepts?: string): Promise<{ state: string; result?: Record<string, unknown> }> =>
    fetch(`${url}/workspace-tools/requests/${requestId}`, {
      headers: accepts ? { [WORKSPACE_RESULT_FEATURES_HEADER]: accepts } : {},
    }).then(response => response.json() as Promise<{ state: string; result?: Record<string, unknown> }>);
  const older = await status();
  expect(older.state).toBe('completed');
  expect(older.result).toEqual(commandResult);
  expect('resources' in older).toBe(false);
  const newer = await status('resources');
  expect(newer.result).toEqual({ ...commandResult, resources });
  expect('resources' in newer).toBe(false);
  // The stored result is the one a replica that predates the field serves, so it never holds them.
  expect((await requests.get({ tenantId: 'tenant', userId: 'user' }, requestId))?.result).toEqual(commandResult);

  // Resubmitting the finished request answers with its status, under the same rule.
  const repeat = (accepts?: string): Promise<{ result?: Record<string, unknown> }> =>
    fetch(`${url}/workspace-tools/requests`, {
      method: 'POST',
      headers: { ...headers, ...(accepts ? { [WORKSPACE_RESULT_FEATURES_HEADER]: accepts } : {}) },
      body: JSON.stringify(command),
    }).then(response => response.json() as Promise<{ result?: Record<string, unknown> }>);
  expect((await repeat()).result).toEqual(commandResult);
  expect((await repeat('resources')).result).toEqual({ ...commandResult, resources });

  const completed = transitions.find(record => record.state === 'completed');
  expect(completed).toBeDefined();
  expect(admissionTransitionAttributes(completed!)).toMatchObject({
    'codeapi.admission.state': 'completed',
    'codeapi.command.duration_ms': 2210,
    'codeapi.command.cpu_ms': 1900,
    'codeapi.command.peak_memory_bytes': 3_328_599_654,
    'codeapi.command.oom_killed': true,
  });
});
