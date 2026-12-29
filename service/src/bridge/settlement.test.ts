import { createServer, type Server } from 'http';

import { afterEach, describe, expect, test } from 'bun:test';
import express from 'express';
import RedisMock from 'ioredis-mock';

import type Redis from 'ioredis';

import { BRIDGE_PROTOCOL_VERSION } from '../../../packages/code/src/protocol';
import { knownFields, RESULT_TOO_LARGE } from './settlement';
import { RedisBridgePairingStore } from './pairing';
import { createBridgeRouter } from './router';
import { RedisBridgeStore } from './store';
import { env } from '../config';

import type { BridgeAssignment, BridgeRejectedSettlement } from '../../../packages/code/src/protocol';
import type { CodeBridgeSettlement } from './store';

const redis = new RedisMock() as unknown as Redis;
const workerId = 'answer-worker';
const incarnationId = 'incarnation-00000001';
const token = 'operator-only';
const servers: Server[] = [];
const callers: Array<{ controller: AbortController; completion: Promise<unknown> }> = [];
const result = { language: 'bash', version: '5.2.0', session_id: 'run-1', files: [] };

interface Running {
  url: string;
  assignment: BridgeAssignment;
  completion: Promise<CodeBridgeSettlement>;
  stored: () => Promise<string | null>;
}

/** A registered worker holding one leased run, behind the router alone. */
async function leased(resultMaxBytes?: number): Promise<Running> {
  const store = new RedisBridgeStore(redis);
  const app = express();
  app.use('/bridge', createBridgeRouter({
    store,
    pairings: new RedisBridgePairingStore(redis),
    authMode: 'static',
    adminToken: token,
    configuredWorkerId: workerId,
    bodyLimit: '8mb',
    ...(resultMaxBytes === undefined ? {} : { resultMaxBytes }),
  }));
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address == null || typeof address === 'string') throw new Error('Expected a TCP listener');
  await store.register({
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    workerId,
    incarnationId,
    capabilities: { statefulWorkspace: false, sandboxProfile: 'nsjail', runtimes: ['bash'] },
  });
  const controller = new AbortController();
  const completion = store.dispatch({
    workerId,
    body: { language: 'bash', version: '5.2.0', files: [] },
    headers: {},
    deadlineAtMs: Date.now() + 5_000,
    signal: controller.signal,
  });
  callers.push({ controller, completion });
  const assignment = await store.lease(workerId, incarnationId, 1_000);
  if (assignment == null) throw new Error('Expected a leased assignment');
  return {
    url: `http://127.0.0.1:${address.port}/bridge/workers/${workerId}`,
    assignment,
    completion,
    stored: () => redis.get(`codeapi:bridge:v1:assignment:${assignment.assignmentId}:settlement`),
  };
}

function post(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

/** The answer a worker sends for a finished run, in the order it sends the fields. */
function fulfilled(assignment: BridgeAssignment, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    generation: assignment.generation,
    leaseToken: assignment.leaseToken,
    incarnationId,
    status: 'fulfilled',
    result,
    ...extra,
  };
}

afterEach(async () => {
  // A caller whose run got no answer in its test stops waiting here.
  const waiting = callers.splice(0);
  for (const caller of waiting) caller.controller.abort();
  await Promise.allSettled(waiting.map(caller => caller.completion));
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.close(() => resolve());
  })));
  await redis.flushall();
});

describe('what the bridge keeps of a worker\'s answer', () => {
  test('the limit is above the largest answer a worker may give by default', () => {
    // 1 MiB of file content or command output, every byte written as a six-byte JSON escape.
    expect(env.BRIDGE_RESULT_MAX_BYTES).toBeGreaterThan(2 * 6 * 1024 * 1024);
  });

  test('a report with the fields of its status only is passed on as the same object', () => {
    // A worker's ownership report orders its fields differently from its answers.
    const report: BridgeRejectedSettlement = {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      incarnationId,
      generation: 1,
      leaseToken: 'l'.repeat(43),
      status: 'rejected',
      error: 'Local workspace cleanup confirmed.',
    };
    expect(knownFields(report)).toBe(report);
  });

  test('an answer is stored exactly as a worker sends it', async () => {
    const run = await leased();
    const body = fulfilled(run.assignment);
    const response = await post(`${run.url}/assignments/${run.assignment.assignmentId}/settle`, body);
    expect(response.status).toBe(200);
    expect(await run.stored()).toBe(JSON.stringify(body));
    expect(await run.completion).toEqual(JSON.parse(JSON.stringify(body)));
  });

  test('a rejection is stored exactly as a worker sends it', async () => {
    const run = await leased();
    const body = {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      generation: run.assignment.generation,
      leaseToken: run.assignment.leaseToken,
      incarnationId,
      status: 'rejected',
      errorCode: 'COMMAND_UNAVAILABLE',
      error: 'no sandbox',
      commandFailure: { stage: 'sandbox_startup', reason: 'startup_failed' },
    };
    const response = await post(`${run.url}/assignments/${run.assignment.assignmentId}/settle`, body);
    expect(response.status).toBe(200);
    expect(await run.stored()).toBe(JSON.stringify(body));
  });

  test('a rejection keeps the fields of a rejection only', async () => {
    const run = await leased();
    const body = {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      generation: run.assignment.generation,
      leaseToken: run.assignment.leaseToken,
      incarnationId,
      status: 'rejected',
      error: 'no sandbox',
    };
    const response = await post(
      `${run.url}/assignments/${run.assignment.assignmentId}/settle`,
      { ...body, result: { padding: 'x'.repeat(100_000) }, padding: 'x'.repeat(100_000) },
    );
    expect(response.status).toBe(200);
    expect(await run.stored()).toBe(JSON.stringify(body));
  });

  test('fields that an answer of its kind does not have are left out', async () => {
    const run = await leased();
    const response = await post(
      `${run.url}/assignments/${run.assignment.assignmentId}/settle`,
      fulfilled(run.assignment, { padding: 'x'.repeat(100_000), error: 'not part of a finished run', note: { nested: true } }),
    );
    expect(response.status).toBe(200);
    expect(await run.stored()).toBe(JSON.stringify(fulfilled(run.assignment)));
    expect(Object.keys(await run.completion)).toEqual(Object.keys(fulfilled(run.assignment)));
  });

  test('an answer above the limit fails the run and is not kept', async () => {
    const run = await leased(64 * 1024);
    const response = await post(
      `${run.url}/assignments/${run.assignment.assignmentId}/settle`,
      fulfilled(run.assignment, { result: { ...result, run: { stdout: 'x'.repeat(100_000) } } }),
    );
    // The worker is answered as for any outcome this API holds, so a released
    // worker goes on to its next run instead of treating its workspace as unconfirmed.
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ protocolVersion: BRIDGE_PROTOCOL_VERSION, accepted: true });
    expect(await run.completion).toMatchObject({ status: 'rejected', error: RESULT_TOO_LARGE });
    expect((await run.stored())?.length).toBeLessThan(1024);
  });

  test('the same answer sent again gets the same reply', async () => {
    const run = await leased(64 * 1024);
    const body = fulfilled(run.assignment, { result: { ...result, run: { stdout: 'x'.repeat(100_000) } } });
    const path = `${run.url}/assignments/${run.assignment.assignmentId}/settle`;
    expect((await post(path, body)).status).toBe(200);
    const again = await post(path, body);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ protocolVersion: BRIDGE_PROTOCOL_VERSION, accepted: true });
    expect((await run.stored())?.length).toBeLessThan(1024);
  });

  test('the limit counts what would be kept', async () => {
    const run = await leased(64 * 1024);
    const response = await post(
      `${run.url}/assignments/${run.assignment.assignmentId}/settle`,
      fulfilled(run.assignment, { padding: 'x'.repeat(100_000) }),
    );
    expect(response.status).toBe(200);
    expect(await run.completion).toMatchObject({ status: 'fulfilled' });
  });

  test('a limit of 0 keeps an answer of any size', async () => {
    const run = await leased(0);
    const response = await post(
      `${run.url}/assignments/${run.assignment.assignmentId}/settle`,
      fulfilled(run.assignment, { result: { ...result, run: { stdout: 'x'.repeat(100_000) } } }),
    );
    expect(response.status).toBe(200);
    expect((await run.stored())?.length).toBeGreaterThan(100_000);
  });

  for (const operation of ['quarantine', 'workspace-cleanup']) {
    test(`an answer above the limit is not kept when it comes with a ${operation} report`, async () => {
      const run = await leased(64 * 1024);
      const report = (answer: Record<string, unknown>) =>
        post(`${run.url}/assignments/${run.assignment.assignmentId}/${operation}`, answer);
      const large = await report(fulfilled(run.assignment, { result: { ...result, run: { stdout: 'x'.repeat(100_000) } } }));
      expect((await run.stored())?.length ?? 0).toBeLessThan(1024);
      // The report itself is handled as with an answer of ordinary size.
      expect(large.status).not.toBe(413);
    });
  }

  test('a registration is read up to its own size', async () => {
    const run = await leased();
    const registration = {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      workerId,
      incarnationId,
      capabilities: { statefulWorkspace: false, sandboxProfile: 'nsjail', runtimes: ['bash'] },
    };
    const url = run.url.replace(`/workers/${workerId}`, '/workers/register');
    expect((await post(url, registration)).status).toBe(200);
    const padded = { ...registration, capabilities: { ...registration.capabilities, padding: 'x'.repeat(2 * 1024 * 1024) } };
    expect((await post(url, padded)).status).toBe(413);
  });
});
