import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { RequestListener } from 'node:http';

import { browserSetupAttemptPath } from './browser-setup.js';
import { createBridgeIdentity } from './identity.js';
import { profileRunConfiguration } from './setup.js';
import { savePrivateJson } from './storage.js';
import { isUsageOff } from './usage.js';
import { saveWorkerProfile } from './worker-profile.js';

const OFF_SWITCHES = ['CI', 'DO_NOT_TRACK'];

async function listen(t: test.TestContext, listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

/** Real setup against local servers. Only the address of the count is replaced, never the real one used. */
async function fixture(t: test.TestContext, answer: RequestListener = (_request, response) => { response.end(); }) {
  const home = await mkdtemp(join(tmpdir(), 'usage-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const requests: { method?: string; url: string; headers: string[] }[] = [];
  const usageUrl = `${await listen(t, (request, response) => {
    requests.push({ method: request.method, url: request.url ?? '', headers: Object.keys(request.headers).sort() });
    answer(request, response);
  })}/data`;
  let refuse = false;
  const codeApi = await listen(t, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    if (refuse) { response.writeHead(410).end('{}'); return; }
    const { workerId } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { workerId: string };
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ protocolVersion: 1, workerId, credential: 'short-lived-worker-credential-value', expiresAt: '2099-01-01T00:00:00Z' }));
  });
  const profilePath = join(home, 'settings', 'profile.json');
  const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.startsWith('LIBRECHAT_CODE_') && !OFF_SWITCHES.includes(key))), HOME: home };
  const run = async (args: string[], extra: NodeJS.ProcessEnv, url: string) => {
    const script = `const { runSetupCommand } = await import(${JSON.stringify(new URL('./setup-cli.js', import.meta.url).href)});
      try { await runSetupCommand(${JSON.stringify(args)}, ${JSON.stringify(url)}); } catch (error) { console.error(error.message); process.exitCode = 1; }`;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], { env: { ...env, ...extra }, stdio: 'pipe' });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.stdin.end('secret-one-time-code-123456789');
    const [status] = await once(child, 'close');
    return { status, stdout, stderr };
  };
  const setup = (flags: string[] = [], extra: NodeJS.ProcessEnv = {}, url = usageUrl) => run(['--non-interactive', '--code-stdin', '--url', `${codeApi}/v1`,
    '--worker-id', 'private-worker', '--default-workspace', '--profile', profilePath, ...flags], extra, url);
  return { home, profilePath, requests, run, setup, usageUrl, refusePairing: () => { refuse = true; } };
}

test('a finished setup sends exactly the documented fields, once', async t => {
  const f = await fixture(t);
  const result = await f.setup();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage data: .*Reo\.dev.*--no-telemetry or DO_NOT_TRACK=1/);
  assert.ok(result.stdout.indexOf('Usage data') < result.stdout.indexOf('This computer is paired'), 'said before it is sent');
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].method, 'GET');
  const url = new URL(f.requests[0].url, f.usageUrl);
  assert.equal(url.pathname, '/data');
  assert.deepEqual([...url.searchParams], [['activity_type', 'lc_code_setup'], ['version', version], ['os', process.platform], ['arch', process.arch]]);
  for (const header of f.requests[0].headers) assert.ok(['connection', 'host', 'user-agent', 'accept', 'accept-encoding'].includes(header), header);
  // Paired already, so the second run fails and is not counted.
  assert.notEqual((await f.setup()).status, 0);
  assert.equal(f.requests.length, 1);
});

for (const [name, flags, extra] of [
  ['--no-telemetry', ['--no-telemetry'], {}],
  ['DO_NOT_TRACK', [], { DO_NOT_TRACK: '1' }],
  ['LIBRECHAT_CODE_TELEMETRY', [], { LIBRECHAT_CODE_TELEMETRY: 'false' }],
  ['CI', [], { CI: 'true' }],
] as const) test(`${name} turns the count off`, async t => {
  const f = await fixture(t);
  const result = await f.setup([...flags], extra);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /Usage data|Reo/);
  assert.equal(f.requests.length, 0);
});

test('the values that turn it off', () => {
  for (const value of ['1', 'true', 'yes', ' TRUE ']) assert.equal(isUsageOff({ DO_NOT_TRACK: value }), true, value);
  for (const value of ['', ' ', '0', 'false', 'FALSE']) assert.equal(isUsageOff({ DO_NOT_TRACK: value }), false, value);
  for (const value of ['false', 'False', '0']) assert.equal(isUsageOff({ LIBRECHAT_CODE_TELEMETRY: value }), true, value);
  for (const value of ['', 'true']) assert.equal(isUsageOff({ LIBRECHAT_CODE_TELEMETRY: value }), false, value);
  assert.equal(isUsageOff({}), false);
});

test('a failed setup is not counted', async t => {
  const f = await fixture(t);
  f.refusePairing();
  assert.notEqual((await f.setup()).status, 0);
  assert.equal(f.requests.length, 0);
});

test('a server that is down does not show or fail', async t => {
  const f = await fixture(t);
  // Nothing listens on port 1.
  const result = await f.setup([], {}, 'http://127.0.0.1:1/data');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
});

test('a server that never answers is dropped after two seconds', { timeout: 30_000 }, async t => {
  let asked = 0;
  let dropped = 0;
  const f = await fixture(t, request => { asked = Date.now(); request.socket.once('close', () => { dropped = Date.now(); }); });
  const result = await f.setup();
  const ended = Date.now();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(f.requests.length, 1, 'no retry');
  assert.ok(dropped > 0, 'the request is closed');
  assert.ok(ended - asked < 5_000, `setup ended ${ended - asked} ms after the request`);
});

test('a redirect is not followed', async t => {
  const f = await fixture(t, (_request, response) => { response.writeHead(302, { Location: '/elsewhere' }).end(); });
  assert.equal((await f.setup()).status, 0);
  assert.deepEqual(f.requests.map(request => request.url.split('?')[0]), ['/data']);
});

test('running a finished browser setup again is not counted again', async t => {
  const f = await fixture(t);
  const { publicKey } = createBridgeIdentity();
  const identityPath = join(f.home, 'settings', 'key.json');
  const profile = { version: 1 as const, identityPath, workspace: { type: 'private' as const }, allowWorkspaceWrites: false, allowWorkspaceCommands: false };
  await savePrivateJson(browserSetupAttemptPath(f.profilePath), {
    version: 1, completed: true, profile,
    request: { version: 1, instance: 'https://chat.example', attemptId: 'A'.repeat(43), createdAt: new Date().toISOString(), publicKey,
      machineName: 'machine', workspace: { type: 'private' }, allowWorkspaceWrites: false, allowWorkspaceCommands: false },
  });
  const result = await f.run(['https://chat.example', '--non-interactive', '--default-workspace', '--profile', f.profilePath], {}, f.usageUrl);
  assert.doesNotMatch(result.stdout, /Usage data/);
  assert.equal(f.requests.length, 0);
});

test('turning the count off does not make lc-code run ignore its saved profile', async t => {
  const f = await fixture(t);
  await saveWorkerProfile(f.profilePath, { version: 1, identityPath: join(f.home, 'key.json'), workspace: { type: 'private' }, allowWorkspaceWrites: false, allowWorkspaceCommands: false });
  const configuration = await profileRunConfiguration(['--profile', f.profilePath], { LIBRECHAT_CODE_TELEMETRY: 'false' });
  assert.equal(configuration.profilePath, f.profilePath);
});
