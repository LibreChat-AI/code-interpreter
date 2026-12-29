import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { pairBridgeWorker } from './pairing.js';

import type { TestContext } from 'node:test';

/** Runs `librechat-code pair` with a `fetch` that only reports what it was asked to send. */
async function pairCommand(t: TestContext, args: string[], input?: string): Promise<{ status: number | null; stderr: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'pair-command-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const preload = join(directory, 'preload.mjs');
  await writeFile(preload, `
globalThis.fetch = async (url, init) => {
  process.stderr.write('REQUEST ' + url + ' ' + JSON.parse(init.body).code + '\\n');
  throw new Error('no network in this test');
};
`);
  const result = spawnSync(process.execPath, [
    '--import', preload, fileURLToPath(new URL('./cli.js', import.meta.url)),
    'pair', ...args, '--worker-id', 'worker', '--identity', join(directory, 'identity.json'),
  ], { encoding: 'utf8', timeout: 10_000, input: input ?? '' });
  return { status: result.status, stderr: result.stderr };
}

test('pairing with another host over http needs --allow-http', { skip: process.platform === 'win32' }, async t => {
  const refused = await pairCommand(t, ['http://code.example/v1', 'one-time-code']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /would not be encrypted/);
  assert.match(refused.stderr, /--allow-http/);
  assert.doesNotMatch(refused.stderr, /REQUEST/);

  const allowed = await pairCommand(t, ['http://code.example/v1', 'one-time-code', '--allow-http']);
  assert.match(allowed.stderr, /REQUEST http:\/\/code\.example\/v1\/bridge\/pairings\/redeem one-time-code/);

  const local = await pairCommand(t, ['http://127.0.0.1:9/v1', 'one-time-code']);
  assert.match(local.stderr, /REQUEST http:\/\/127\.0\.0\.1:9\/v1\/bridge\/pairings\/redeem one-time-code/);

  const encrypted = await pairCommand(t, ['https://code.example/v1', 'one-time-code']);
  assert.match(encrypted.stderr, /REQUEST https:\/\/code\.example\/v1\/bridge\/pairings\/redeem one-time-code/);
});

test('pairing reads the one-time code from standard input when it is not an argument', { skip: process.platform === 'win32' }, async t => {
  const piped = await pairCommand(t, ['https://code.example/v1'], 'code-from-input\n');
  assert.match(piped.stderr, /REQUEST https:\/\/code\.example\/v1\/bridge\/pairings\/redeem code-from-input/);

  const missing = await pairCommand(t, ['https://code.example/v1'], '');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /one-time pairing code/);
  assert.doesNotMatch(missing.stderr, /REQUEST/);
});

test('pairing binds a generated worker key to a single-use code', async () => {
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as {
      workerId: string;
      code: string;
      publicKey: string;
    };
    assert.equal(body.workerId, 'vm-1');
    assert.equal(body.code, 'one-time-code');
    assert.match(body.publicKey, /BEGIN PUBLIC KEY/);
    return Response.json({
      protocolVersion: 1,
      workerId: body.workerId,
      credential: 'issued-short-lived-credential-value',
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
  };

  const paired = await pairBridgeWorker({
    codeApiUrl: 'https://code.example/v1/',
    workerId: 'vm-1',
    code: 'one-time-code',
    fetchImpl,
  });

  assert.equal(paired.workerId, 'vm-1');
  assert.equal(paired.codeApiUrl, 'https://code.example/v1');
  assert.equal(paired.credential, 'issued-short-lived-credential-value');
  assert.match(paired.publicKey, /BEGIN PUBLIC KEY/);
  assert.match(paired.privateKey, /BEGIN PRIVATE KEY/);
});

test('pairing propagates cancellation and never follows a code-bearing redirect', async () => {
  const controller = new AbortController();
  const paired = await pairBridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    workerId: 'vm-1',
    code: 'one-time-code',
    signal: controller.signal,
    fetchImpl: async (_input, init) => {
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.signal, controller.signal);
      return Response.json({
        protocolVersion: 1,
        workerId: 'vm-1',
        credential: 'issued-short-lived-credential-value',
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
    },
  });
  assert.equal(paired.workerId, 'vm-1');
});

for (const payload of [
  null,
  [],
  'not a response',
  { protocolVersion: 2 },
  { protocolVersion: 1, workerId: 'another-worker' },
]) {
  test(`pairing rejects malformed response ${JSON.stringify(payload)}`, async () => {
    await assert.rejects(
      pairBridgeWorker({
        codeApiUrl: 'https://code.example/v1',
        workerId: 'vm-1',
        code: 'one-time-code',
        fetchImpl: async () => Response.json(payload),
      }),
      /invalid/,
    );
  });
}

test('non-JSON pairing failures have a bounded diagnosis without echoing response contents', async () => {
  await assert.rejects(
    pairBridgeWorker({
      codeApiUrl: 'https://code.example/v1',
      workerId: 'vm-1',
      code: 'one-time-code',
      fetchImpl: async () =>
        new Response('private upstream response', { status: 502 }),
    }),
    error => {
      assert.match(String(error), /invalid pairing response/);
      assert.ok(!String(error).includes('private upstream response'));
      return true;
    },
  );
});
