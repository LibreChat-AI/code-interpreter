import { request } from 'node:http';
import { createServer } from 'node:http';
import type { ClientRequest, Server } from 'node:http';

import { afterEach, beforeEach, expect, test } from 'bun:test';
import express, { json } from 'express';

import { BRIDGE_PICTURE_HEADER } from '../../../packages/code/src/protocol';
import { pictureIntake } from './picture-intake';

const LIMIT = 1000;
const ARRIVAL_MS = 1000;
const CHECK_MS = 100;
let server: Server;
let port: number;
let entered: string[];
let checks: number;

beforeEach(async () => {
  entered = [];
  checks = 0;
  const app = express();
  app.post('/:name', async (req, _res, next) => {
    if (req.params.name === 'checked') { checks += 1; await Bun.sleep(CHECK_MS); }
    next();
  }, pictureIntake(LIMIT, ARRIVAL_MS), (req, _res, next) => { entered.push(String(req.params.name)); next(); }, json(), async (req, res) => {
    if (req.params.name === 'slow') await Bun.sleep(ARRIVAL_MS * 1.5);
    res.json({ ok: true });
  });
  server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address == null || typeof address === 'string') throw new Error('Missing listener');
  port = address.port;
});
afterEach(() => { server.closeAllConnections(); server.close(); });

/** A body of `bytes` that stays one byte short until `finish`. */
function send(name: string, bytes: number, picture = true): { finish: () => Promise<number>; status: Promise<number>; sent: ClientRequest } {
  const body = JSON.stringify({ a: 'x'.repeat(bytes - 8) });
  const sent = request({ host: '127.0.0.1', port, path: `/${name}`, method: 'POST', headers: {
    'Content-Type': 'application/json', 'Content-Length': body.length, ...(picture ? { [BRIDGE_PICTURE_HEADER]: '1' } : {}),
  } });
  const status = new Promise<number>((resolve, reject) => {
    sent.on('response', response => { response.resume(); resolve(response.statusCode ?? 0); });
    sent.on('error', reject);
  });
  void status.catch(() => undefined);
  sent.write(body.slice(0, -1));
  return { sent, status, finish: () => { sent.end(body.slice(-1)); return status; } };
}
async function reaches(expected: string[]): Promise<void> {
  for (let i = 0; i < 100 && entered.length < expected.length; i += 1) await Bun.sleep(5);
  await Bun.sleep(30);
  expect(entered).toEqual(expected);
}

test('pictures wait in order once their bodies fill the limit, and nothing else waits', async () => {
  const first = send('first', 600);
  await reaches(['first']);
  const second = send('second', 600);
  await Bun.sleep(30);
  const third = send('third', 100);
  await reaches(['first']);
  expect(await send('command', 900, false).finish()).toBe(200);
  expect(entered).toEqual(['first', 'command']);
  expect(await first.finish()).toBe(200);
  await reaches(['first', 'command', 'second', 'third']);
  expect(await Promise.all([second.finish(), third.finish()])).toEqual([200, 200]);
});

test('a worker that goes away gives back its place', async () => {
  const first = send('first', 900);
  await reaches(['first']);
  const second = send('second', 900);
  await Bun.sleep(30);
  first.sent.destroy();
  await reaches(['first', 'second']);
  expect(await second.finish()).toBe(200);
  expect(await send('third', 1000).finish()).toBe(200);
});

test('a worker that goes away before its turn is asked for takes no place, neither held nor waiting', async () => {
  const leave = async (): Promise<void> => {
    const seen = checks;
    const gone = send('checked', LIMIT);
    for (let i = 0; i < 100 && checks === seen; i += 1) await Bun.sleep(2);
    gone.sent.destroy();
    await Bun.sleep(CHECK_MS * 2);
  };
  await leave();
  expect(await send('first', LIMIT).finish()).toBe(200);
  const second = send('second', LIMIT);
  await reaches(['first', 'second']);
  await leave();
  expect(await second.finish()).toBe(200);
  expect(await send('third', LIMIT).finish()).toBe(200);
  expect(entered).toEqual(['first', 'second', 'third']);
});

test('a body above the limit still gets its turn, alone', async () => {
  expect(await send('large', 5000).finish()).toBe(200);
  expect(await send('next', 1000).finish()).toBe(200);
});

test('a body that stops halfway gives its place to the next, which has its full time', async () => {
  const stalled = send('stalled', 900);
  await reaches(['stalled']);
  const second = send('second', 900);
  await Bun.sleep(ARRIVAL_MS / 2);
  expect(entered).toEqual(['stalled']);
  expect(await stalled.status).toBe(408);
  await reaches(['stalled', 'second']);
  await Bun.sleep(ARRIVAL_MS / 2);
  expect(await second.finish()).toBe(200);
});

test('a body that arrived is not cut off while its answer takes longer', async () => {
  expect(await send('slow', 900).finish()).toBe(200);
  expect(await send('next', 900).finish()).toBe(200);
});
