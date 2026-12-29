import { randomUUID } from 'crypto';
import { createServer, type Server } from 'http';

import { afterEach, describe, expect, test } from 'bun:test';
import express from 'express';
import RedisMock from 'ioredis-mock';

import type Redis from 'ioredis';

import { createBridgeIdentity, signBridgeRequest } from '../../../packages/code/src/identity';
import { RedisBridgePairingStore } from './pairing';
import { createBridgeRouter } from './router';
import { RedisBridgeStore } from './store';

const redis = new RedisMock() as unknown as Redis;
const workerId = 'body-worker';
const servers: Server[] = [];
/** Above the 64 KiB a control request may carry, far below what a worker may send. */
const LARGE = 'x'.repeat(80 * 1024);

/** The router alone: no parser in front of it, as in the API server. */
async function start(authMode: 'paired' | 'static'): Promise<{ url: string; pairings: RedisBridgePairingStore }> {
  const pairings = new RedisBridgePairingStore(redis);
  const app = express();
  app.use('/bridge', createBridgeRouter({
    store: new RedisBridgeStore(redis),
    pairings,
    authMode,
    adminToken: 'operator-only',
    configuredWorkerId: workerId,
    bodyLimit: '1mb',
  }));
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address == null || typeof address === 'string') throw new Error('Expected a TCP listener');
  return { url: `http://127.0.0.1:${address.port}`, pairings };
}

function post(url: string, body: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.close(() => resolve());
  })));
  await redis.flushall();
});

describe('what the bridge reads from a caller', () => {
  test('requests that carry no credential are read up to the control size', async () => {
    const { url } = await start('paired');
    for (const path of ['/bridge/pairings/redeem', `/bridge/workers/${workerId}/credentials/challenge`, `/bridge/workers/${workerId}/credentials/recover`]) {
      expect((await post(url + path, JSON.stringify({ padding: LARGE }))).status).toBe(413);
      // A small body is read and judged by the route itself.
      expect([400, 404]).toContain((await post(url + path, JSON.stringify({ protocolVersion: 1 }))).status);
    }
  });

  test('an operator request is refused on its token before its body is read', async () => {
    const { url } = await start('paired');
    expect((await post(`${url}/bridge/pairings`, '{not json')).status).toBe(401);
    expect((await post(`${url}/bridge/pairings`, '{not json', { Authorization: 'Bearer operator-only' })).status).toBe(400);
    expect((await post(`${url}/bridge/pairings`, JSON.stringify({ padding: LARGE }), { Authorization: 'Bearer operator-only' })).status).toBe(413);
  });

  test('a static worker token is checked before the body is read', async () => {
    const { url } = await start('static');
    const lease = `${url}/bridge/workers/${workerId}/lease`;
    expect((await post(lease, '{not json', { Authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await post(lease, '{not json', { Authorization: 'Bearer operator-only' })).status).toBe(400);
  });

  test('a paired worker body above the control size is read only for a credential the server holds', async () => {
    const { url, pairings } = await start('paired');
    const identity = createBridgeIdentity();
    const { credential } = await pairings.redeem({
      workerId,
      code: (await pairings.issue(workerId)).code,
      publicKey: identity.publicKey,
    });
    const path = `/bridge/workers/${workerId}/assignments/assignment-1/settle`;
    const signed = (body: string, key: string): Record<string, string> => {
      const proof = { credential: key, path, method: 'POST', timestamp: new Date().toISOString(), nonce: randomUUID(), body };
      return {
        Authorization: `Bridge ${key}`,
        'X-LibreChat-Code-Timestamp': proof.timestamp,
        'X-LibreChat-Code-Nonce': proof.nonce,
        'X-LibreChat-Code-Signature': signBridgeRequest(identity.privateKey, proof),
      };
    };
    const large = `{"padding":"${LARGE}"`; // not JSON: reading it answers 400

    const none = await post(url + path, large);
    expect([none.status, await none.json()]).toEqual([401, { error: 'Invalid paired worker authorization' }]);
    const unknown = await post(url + path, large, signed(large, 'not-a-credential'));
    expect([unknown.status, await unknown.json()]).toEqual([401, {
      error: 'Worker credential is invalid or expired',
      code: 'CREDENTIAL_INVALID',
    }]);
    // The same body without a stated length is treated as large.
    const chunked = await fetch(url + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signed(large, 'not-a-credential') },
      body: new ReadableStream({ start(controller): void { controller.enqueue(new TextEncoder().encode(large)); controller.close(); } }),
      duplex: 'half',
    } as RequestInit);
    expect(chunked.status).toBe(401);

    expect((await post(url + path, large, signed(large, credential))).status).toBe(400);
    // A held credential's large body is read and its proof checked as before.
    const body = JSON.stringify({ protocolVersion: 1, padding: LARGE });
    const settled = await post(url + path, body, signed(body, credential));
    expect(settled.status).toBe(400);
    expect(await settled.json()).toEqual({ error: 'Invalid bridge settlement' });
    const forged = await post(url + path, body, { ...signed(body, credential), 'X-LibreChat-Code-Signature': 'A'.repeat(86) });
    expect([forged.status, (await forged.json() as { code: string }).code]).toEqual([401, 'PROOF_INVALID']);
  });

  test('a small paired request costs no extra lookup', async () => {
    const { url, pairings } = await start('paired');
    let lookups = 0;
    const holds = pairings.holds.bind(pairings);
    pairings.holds = (credential): Promise<boolean> => { lookups += 1; return holds(credential); };
    const refused = await post(`${url}/bridge/workers/${workerId}/lease`, JSON.stringify({ protocolVersion: 1 }), {
      Authorization: 'Bridge not-a-credential',
      'X-LibreChat-Code-Timestamp': new Date().toISOString(),
      'X-LibreChat-Code-Nonce': randomUUID(),
      'X-LibreChat-Code-Signature': 'A'.repeat(86),
    });
    expect([refused.status, (await refused.json() as { code: string }).code]).toEqual([401, 'CREDENTIAL_INVALID']);
    expect(lookups).toBe(0);
  });
});
