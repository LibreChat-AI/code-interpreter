import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { NativeProcessWorkspaceCommandSandbox } from './native-process.js';
import { resolveNativeSrtCommandPolicy } from './native-policy.js';
import type { NativeSrtCommandPolicyPreset } from './native-policy.js';
import type { WorkspaceExecuteCommandResult } from './protocol.js';

const LIVE = process.env.LIBRECHAT_CODE_LIVE_SRT_TESTS === '1';
const MACOS = process.platform === 'darwin';
const skip = !LIVE || (!MACOS && process.platform !== 'linux');
const skipUnlessMacos = skip || (!MACOS && 'Seatbelt only: Linux commands have a private loopback');

/** Connects to `host:port` or a socket path, sends a line, prints the reply or the error code. */
const CLIENT = `
import { connect } from 'node:net';
const [target, port] = process.argv.slice(2);
const socket = port ? connect(Number(port), target) : connect(target);
socket.setTimeout(5000, () => { console.log('ETIMEDOUT'); process.exit(1); });
socket.on('error', error => { console.log(error.code); process.exit(1); });
socket.on('connect', () => socket.write('ping\\n'));
socket.on('data', data => { console.log(String(data).trim()); process.exit(0); });
`;

/** Listens on `host` (any port) or a socket path, writes `ready`, answers one client, exits. */
const SERVER = `
import { createServer } from 'node:net';
import { writeFileSync } from 'node:fs';
const [target, kind] = process.argv.slice(2);
const server = createServer(socket => socket.once('data', () => socket.end('pong\\n', () => server.close())));
server.on('error', error => { console.log(error.code); process.exit(1); });
server.listen(kind === 'tcp' ? { host: target, port: 0 } : { path: target }, () => {
  writeFileSync('ready', String(kind === 'tcp' ? server.address().port : target));
  if (process.argv[4] === 'bind-only') server.close();
});
setTimeout(() => { console.log('ETIMEDOUT'); process.exit(1); }, 15000).unref();
`;

interface Fixture {
  base: string;
  root: string;
  run(command: string): Promise<WorkspaceExecuteCommandResult>;
  node(script: 'client' | 'server', ...args: string[]): string;
}

const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

async function fixture(t: TestContext, preset: NativeSrtCommandPolicyPreset): Promise<Fixture> {
  // Short names: a Unix socket path is limited to 104 bytes on macOS.
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rl-')));
  const root = join(base, 'w');
  const home = join(base, 'h');
  await mkdir(root);
  await mkdir(home);
  await writeFile(join(root, 'client.mjs'), CLIENT);
  await writeFile(join(root, 'server.mjs'), SERVER);
  const sandbox = new NativeProcessWorkspaceCommandSandbox({
    workspaceRoot: root,
    // The default denies the real home, which may hold this Node binary.
    homeDirectory: home,
    commandPolicy: resolveNativeSrtCommandPolicy(preset),
  });
  t.after(async () => {
    await sandbox.close();
    await rm(base, { recursive: true, force: true });
  });
  await sandbox.prepare();
  return {
    base,
    root,
    run: command =>
      sandbox.execute({
        protocolVersion: 1,
        operation: 'execute_command',
        workspaceId: 'primary',
        command,
        timeoutMs: 20_000,
        maxOutputBytes: 16_384,
      }),
    node: (script, ...args) =>
      [process.execPath, `${script}.mjs`, ...args].map(quote).join(' '),
  };
}

async function ready(root: string): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = await readFile(join(root, 'ready'), 'utf8').catch(() => '');
    if (value) return value;
    await delay(100);
  }
  throw new Error('The sandboxed server never became ready');
}

/** An unsandboxed service that counts the connections it accepts. */
async function hostService(
  t: TestContext,
  listen: (server: Server) => void,
): Promise<{ server: Server; connections(): number }> {
  let connections = 0;
  const server = createServer(socket => {
    connections += 1;
    socket.on('error', () => undefined);
    socket.once('data', () => socket.end('pong\n'));
  });
  listen(server);
  await once(server, 'listening');
  t.after(() => new Promise<void>(done => server.close(() => done())));
  return { server, connections: () => connections };
}

function assertRefused(result: WorkspaceExecuteCommandResult, codes: RegExp, label: string): void {
  assert.notEqual(result.exitCode, 0, `${label}: expected a refusal, got ${result.stdout}`);
  assert.match(result.stdout, codes, `${label}: ${result.stdout}${result.stderr}`);
}

test('restricted-local lets a second sandboxed command reach a loopback server', {
  skip: skipUnlessMacos, timeout: 60_000,
}, async t => {
  const server = await fixture(t, 'restricted-local');
  const client = await fixture(t, 'restricted-local');
  const serving = server.run(server.node('server', '127.0.0.1', 'tcp'));
  const port = await ready(server.root);
  const reply = await client.run(client.node('client', '127.0.0.1', port));
  assert.equal(reply.stdout.trim(), 'pong', reply.stderr);
  assert.equal((await serving).exitCode, 0);
});

test('restricted refuses the same loopback listener', {
  skip: skipUnlessMacos, timeout: 60_000,
}, async t => {
  const { run, node } = await fixture(t, 'restricted');
  assertRefused(await run(node('server', '127.0.0.1', 'tcp')), /EPERM|EACCES/, 'loopback bind');
});

test('a Linux command serves its own loopback and no other command can reach it', {
  skip: skip || (MACOS && 'bubblewrap network namespaces only'), timeout: 60_000,
}, async t => {
  for (const preset of ['restricted', 'restricted-local'] as const) {
    const own = await fixture(t, preset);
    const result = await own.run(
      `${own.node('server', '127.0.0.1', 'tcp')} & until [ -s ready ]; do sleep 0.1; done; ` +
        `${quote(process.execPath)} client.mjs 127.0.0.1 "$(cat ready)"`,
    );
    assert.equal(result.stdout.trim(), 'pong', `${preset}: ${result.stderr}`);
  }
  const server = await fixture(t, 'restricted-local');
  const client = await fixture(t, 'restricted-local');
  const serving = server.run(`${server.node('server', '127.0.0.1', 'tcp')} & sleep 3`);
  const port = await ready(server.root);
  assertRefused(
    await client.run(client.node('client', '127.0.0.1', port)), /ECONNREFUSED/, 'other command',
  );
  await serving;
});

test('restricted-local scopes Unix sockets to scratch and the workspace', {
  skip, timeout: 60_000,
}, async t => {
  const { root, run } = await fixture(t, 'restricted-local');
  for (const path of ['"$TMPDIR/s"', quote(join(root, 's'))]) {
    const result = await run(
      `rm -f ready; ${quote(process.execPath)} server.mjs ${path} unix & ` +
        'for i in $(seq 50); do [ -s ready ] && break; sleep 0.1; done; ' +
        `${quote(process.execPath)} client.mjs ${path}`,
    );
    if (MACOS) assert.equal(result.stdout.trim(), 'pong', `${path}: ${result.stderr}`);
    // seccomp cannot see a path, so Linux keeps the stricter rule: no Unix sockets.
    else assertRefused(result, /EPERM/, path);
  }
  const restricted = await fixture(t, 'restricted');
  assertRefused(
    await restricted.run(`${quote(process.execPath)} server.mjs "$TMPDIR/s" unix`),
    /EPERM|EACCES/, 'restricted scratch socket',
  );
});

test('restricted-local cannot reach or create a Unix socket outside its own paths', {
  skip, timeout: 60_000,
}, async t => {
  const { base, root, run, node } = await fixture(t, 'restricted-local');
  const outside = join(base, 'host.sock');
  const host = await hostService(t, server => server.listen(outside));

  assertRefused(await run(node('client', outside)), /EPERM|EACCES/, 'direct path');
  assertRefused(await run(node('client', join(root, '..', 'host.sock'))), /EPERM|EACCES/, 'traversal');
  assertRefused(
    await run(`ln -s ${quote(outside)} link && ${node('client', join(root, 'link'))}`),
    /EPERM|EACCES/, 'symlink from the workspace',
  );
  // A hard link would give the host socket a permitted name; creating one must fail.
  const hardLink = await run(`ln ${quote(outside)} hard && ${node('client', join(root, 'hard'))}`);
  assert.notEqual(hardLink.exitCode, 0, hardLink.stdout);
  assertRefused(await run(node('server', join(base, 'new.sock'), 'unix')), /EPERM|EACCES|EROFS/, 'bind outside');
  assert.equal(host.connections(), 0);

  const control = connect(outside);
  await once(control, 'connect');
  control.destroy();
});

test('restricted-local still refuses destinations outside the allowlist', {
  skip, timeout: 60_000,
}, async t => {
  const { run, node } = await fixture(t, 'restricted-local');
  assertRefused(await run(node('client', '1.1.1.1', '443')), /EPERM|EACCES|ENETUNREACH/, 'direct egress');
  const proxied = await run(
    "curl -sS --max-time 10 -o /dev/null -w '%{http_connect} %{http_code}' https://example.com/",
  );
  assert.notEqual(proxied.exitCode, 0, proxied.stdout);
  assert.match(proxied.stdout, /^403 /, proxied.stderr);
});

/** Pins the exposure the docs describe, so a runtime change that alters it is noticed. */
test('restricted-local reaches other host loopback services on macOS only', {
  skip, timeout: 60_000,
}, async t => {
  const host = await hostService(t, server => server.listen(0, '127.0.0.1'));
  const port = String((host.server.address() as AddressInfo).port);
  const restricted = await fixture(t, 'restricted');
  assertRefused(
    await restricted.run(restricted.node('client', '127.0.0.1', port)),
    /EPERM|EACCES|ECONNREFUSED/, 'restricted',
  );
  assert.equal(host.connections(), 0);

  const local = await fixture(t, 'restricted-local');
  const reply = await local.run(local.node('client', '127.0.0.1', port));
  if (!MACOS) {
    assertRefused(reply, /ECONNREFUSED/, 'private Linux loopback');
    assert.equal(host.connections(), 0);
    return;
  }
  assert.equal(reply.stdout.trim(), 'pong', reply.stderr);
  // Seatbelt's bind filter cannot name an address, so this is not limited to loopback.
  const wildcard = await local.run(local.node('server', '0.0.0.0', 'tcp', 'bind-only'));
  assert.equal(wildcard.exitCode, 0, wildcard.stdout);
});
