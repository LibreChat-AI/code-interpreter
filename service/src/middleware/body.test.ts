import { createServer, type Server } from 'http';

import { afterEach, describe, expect, test } from 'bun:test';
import express from 'express';

import type { RequestHandler } from 'express';

import { signedInBody } from './body';

const servers: Server[] = [];

/** Signs in on a header, or on the user the body names when asked to. */
const auth: RequestHandler = (req, res, next) => {
  const named = (req.body as { user_id?: string } | undefined)?.user_id;
  if (req.header('X-Test-Key') !== 'valid' && named == null) {
    res.status(401).json({ error: 'sign-in required' });
    return;
  }
  res.locals.user = named ?? 'header-user';
  next();
};

async function start(userFromBody = false): Promise<string> {
  const app = express();
  app.use(signedInBody(auth, '1kb', userFromBody));
  app.post('/run', (req, res) => {
    res.json({ user: res.locals.user, body: req.body });
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address == null || typeof address === 'string') throw new Error('Expected a TCP listener');
  return `http://127.0.0.1:${address.port}/run`;
}

function post(url: string, body: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.close(() => resolve());
  })));
});

describe('a JSON body is read after sign-in', () => {
  test('a caller without a credential is refused before its body is read', async () => {
    const url = await start();
    // Read first, these would answer 400 (not JSON) and 413 (above the limit).
    expect((await post(url, '{not json')).status).toBe(401);
    expect((await post(url, JSON.stringify({ code: 'x'.repeat(4096) }))).status).toBe(401);
  });

  test('a signed-in caller has its body read, up to the limit', async () => {
    const url = await start();
    const answered = await post(url, JSON.stringify({ code: 'print(1)' }), { 'X-Test-Key': 'valid' });
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ user: 'header-user', body: { code: 'print(1)' } });
    expect((await post(url, '{not json', { 'X-Test-Key': 'valid' })).status).toBe(400);
    expect((await post(url, JSON.stringify({ code: 'x'.repeat(4096) }), { 'X-Test-Key': 'valid' })).status).toBe(413);
  });

  test('where the body names the user, it is read first', async () => {
    const url = await start(true);
    const answered = await post(url, JSON.stringify({ user_id: 'named' }));
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject({ user: 'named' });
  });
});
