import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { commandSecretsDigest, commandSecretsEnabled, CommandSecretsKey, SecretRedactor } from './secrets.js';
import {
  areCommandSecrets, exportCommandSecretsKey, isCommandSecretHost, isCommandSecretName, isCommandSecretValue,
  sealCommandSecrets,
} from './secrets-protocol.js';
import { SandboxWorkspaceTools } from './workspace.js';
import { isValidBridgeWorkerCapabilities, isWorkspaceToolRequest } from './protocol.js';
import { BridgeWorker } from './worker.js';
import { workspaceMutationGuard } from './workspace-guards.js';
import type { CommandSecret } from './secrets-protocol.js';
import type { BridgeAssignment, WorkspaceExecuteCommandRequest } from './protocol.js';
import type { WorkspaceToolExecutor } from './workspace.js';

const workerId = 'worker';
const now = 1_800_000_000_000;
const secret: CommandSecret = { name: 'SHOP_KEY', value: 'made-up-value-0123456789', hosts: ['api.example.test'] };
const command: WorkspaceExecuteCommandRequest = {
  protocolVersion: 1, operation: 'execute_command', workspaceId: 'repo', worktree: 'task-a', cwd: 'src', command: 'npm test',
};
const seal = (
  key: CommandSecretsKey,
  request = command,
  options: { requestId?: string; expiresAt?: number; secrets?: CommandSecret[]; workerId?: string } = {},
): WorkspaceExecuteCommandRequest => ({
  ...request,
  secrets: sealCommandSecrets(request, {
    publicKey: key.publicKey, workerId, requestId: 'request-0000000001', expiresAt: now + 60_000, secrets: [secret], ...options,
  }),
});
const open = (key: CommandSecretsKey, request: WorkspaceExecuteCommandRequest, assignmentId = 'assignment-1', at = now) =>
  key.open(request, { workerId, assignmentId, now: at });
const refused = { code: 'SECRETS_UNAVAILABLE', mutationMayHaveCommitted: false, requiresQuarantine: false };

test('a sealed form opens for its command and shows neither name, value nor host', () => {
  const key = new CommandSecretsKey();
  const request = seal(key);
  assert.equal(isWorkspaceToolRequest(request), true);
  assert.deepEqual(open(key, request), [secret]);
  const wire = JSON.stringify(request) + Buffer.from(request.secrets!.data, 'base64url').toString('latin1');
  for (const part of [secret.name, secret.value, secret.hosts[0]!]) assert.equal(wire.includes(part), false);
  assert.notEqual(seal(key).secrets!.data, request.secrets!.data);
});

/**
 * LibreChat compares its own sealing with this same text. Workers that are in use depend on it:
 * where it no longer fits, the form needs a new version, not a new text.
 */
test('opens the form that LibreChat seals', () => {
  const sealed = {
    version: 1 as const,
    senderKey: 'zo060cy2M-x7cMF4FKXHbs0CloUFDTRHRboFhw5YfVk',
    nonce: 'AwMDAwMDAwMDAwMD',
    data:
      'XaZHj_D0KyVcSuFymrJNA-Ky73FaeLEF7erSgCNokeDwECbSFJ4kMHlY_J130DpX7brMvqQ_zYLYiY7h4fG6SpNevyxu' +
      'wo2nVMQVWxmm52KZv3d_RUCo0-oU9TEw8BeCZhOaoZZPrVSAgZnVNyLR59APd6FnddlcFJrVwgIatwsUbtYJRK9JyKHn' +
      'uQOtTgO-84QsN0jpvZzZh3-RblgHS3XBtTzHzoCAmKbhi41dJFSJtxW2jXlHNNa_B12DeDw7k_SOb31t--TbTP8qc6x0' +
      'mtSEHzFR4nXW2SQKsOCKJl99H6sa9AoTNcZMVg0bR98Mtwf5J-PcmyNg19wu',
  };
  const request: WorkspaceExecuteCommandRequest = {
    protocolVersion: 1, operation: 'execute_command', workspaceId: 'shop', worktree: 'lane-1', cwd: 'packages/app',
    detached: true, command: 'curl https://api.example.com', environmentAction: { name: 'Test', fingerprint: 'f1' },
    secrets: sealed,
  };
  // A made-up key, the same in every run and in LibreChat's test.
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), Buffer.alloc(32, 1)]);
  const privateKey = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
  const publicKey = exportCommandSecretsKey(createPublicKey(privateKey)).toString('base64url');
  assert.equal(publicKey, 'pOCSkrZRwni5dyxWn1-puxPZBrRqtoyd-dwrRAn4ogk');
  const key = new CommandSecretsKey();
  Object.assign(key, { publicKey, privateKey });
  assert.deepEqual(key.open(request, { workerId: 'worker-1', assignmentId: 'assignment-1', now: now - 1 }), [
    { name: 'SHOP_TOKEN', value: 'made-up-value-1', hosts: ['api.example.com', 'eu.example.com'] },
    { name: 'OTHER', value: 'made-up "2"', hosts: ['other.example.com'] },
  ]);
});

test('a sealed form opens for one worker start, worker and command only', () => {
  const key = new CommandSecretsKey();
  const request = seal(key);
  assert.throws(() => open(new CommandSecretsKey(), request), refused);
  assert.throws(() => key.open(request, { workerId: 'other', assignmentId: 'assignment-1', now }), refused);
  const changes: Partial<WorkspaceExecuteCommandRequest>[] = [
    { command: 'npm run other' }, { workspaceId: 'other' }, { worktree: 'task-b' }, { worktree: undefined }, { cwd: undefined },
    { detached: true }, { environmentAction: { name: 'test', fingerprint: 'a'.repeat(64) } },
  ];
  for (const change of changes) assert.throws(() => open(key, { ...request, ...change }), refused, JSON.stringify(change));
  const { data, nonce } = request.secrets!;
  const flipped = `${data[0] === 'A' ? 'B' : 'A'}${data.slice(1)}`;
  assert.throws(() => open(key, { ...request, secrets: { ...request.secrets!, data: flipped } }), refused);
  assert.throws(() => open(key, { ...request, secrets: { ...request.secrets!, nonce: nonce.split('').reverse().join('') } }), refused);
  // Code API may change these two on the way.
  assert.deepEqual(open(key, { ...request, timeoutMs: 1_000, workspaceInstanceId: 'b'.repeat(64) }), [secret]);
});

test('a sealed form serves one assignment, until it expires', () => {
  const key = new CommandSecretsKey();
  const request = seal(key);
  open(key, request);
  assert.deepEqual(open(key, request), [secret], 'the same assignment may be delivered again');
  assert.throws(() => open(key, request, 'assignment-2'), refused);
  assert.throws(() => open(key, seal(key), 'assignment-2'), refused, 'the request ID counts, not the form');
  assert.throws(() => open(key, request, 'assignment-1', now + 60_000), refused);
  assert.throws(() => open(key, seal(key, command, { requestId: 'request-0000000002', expiresAt: now + 25 * 3_600_000 })), refused);
  assert.deepEqual(open(key, seal(key, command, { requestId: 'request-0000000003' }), 'assignment-3'), [secret]);
});

test('names, hosts and values outside the rules are refused', () => {
  for (const name of ['SHOP_KEY', '_X', 'GITHUB_TOKEN', 'A1']) assert.equal(isCommandSecretName(name), true, name);
  for (const name of [
    'PATH', 'HOME', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'HTTPS_PROXY', 'NO_PROXY', 'GIT_CONFIG_COUNT', 'GH_TOKEN', 'NODE_OPTIONS',
    'BASH_ENV', 'LIBRECHAT_CODE_TOKEN', 'SSL_CERT_FILE', 'shop_key', '1KEY', 'A-B', 'A=B', '', 'A'.repeat(65), undefined,
  ]) assert.equal(isCommandSecretName(name), false, String(name));
  for (const host of ['api.example.test', 'a-b.example.co', 'xn--bcher-kva.example']) assert.equal(isCommandSecretHost(host), true, host);
  for (const host of [
    '*.example.test', 'localhost', 'app.localhost', '127.0.0.1', '[::1]', '0x7f.1', 'example', 'API.example.test', 'api.example.test:443',
    'https://api.example.test', 'api.example.test.', '.example.test', '-a.example.test', '', null,
  ]) assert.equal(isCommandSecretHost(host), false, String(host));
  assert.equal(isCommandSecretValue('p@ss word"\\%'), true);
  for (const value of ['short', 'two\nlines-0123', ' leading-space', 'trailing-space ', 'ünicode-value', 'x'.repeat(8_193), 12345678])
    assert.equal(isCommandSecretValue(value), false, String(value).slice(0, 20));

  assert.equal(areCommandSecrets([secret]), true);
  for (const secrets of [
    [], [secret, secret], [{ ...secret, hosts: [] }], [{ ...secret, extra: 1 }], [{ ...secret, name: 'PATH' }],
    Array.from({ length: 21 }, (_, index) => ({ ...secret, name: `KEY_${index}` })),
  ]) {
    assert.equal(areCommandSecrets(secrets), false);
    assert.throws(() => seal(new CommandSecretsKey(), command, { secrets }), TypeError);
  }
});

test('the wire form and the announced key are checked exactly', () => {
  const key = new CommandSecretsKey();
  const request = seal(key);
  for (const secrets of [
    null, {}, { ...request.secrets, extra: 1 }, { ...request.secrets, version: 2 }, { ...request.secrets, nonce: 'short' },
    { ...request.secrets, data: 'a'.repeat(87_401) }, { ...request.secrets, data: 'not base64url!'.repeat(5) },
  ]) assert.equal(isWorkspaceToolRequest({ ...request, secrets }), false, JSON.stringify(secrets)?.slice(0, 80));
  assert.equal(isWorkspaceToolRequest({ protocolVersion: 1, operation: 'read_file', workspaceId: 'repo', path: 'a', secrets: request.secrets }), false);

  const capabilities = (operations: string[], commandSecrets: unknown) => ({
    statefulWorkspace: false, sandboxProfile: 'native-srt', runtimes: [],
    workspaceTools: { protocolVersion: 1, operations, workspaces: [{ id: 'repo' }], commandSecrets },
  });
  const announced = { version: 1, publicKey: key.publicKey };
  assert.equal(isValidBridgeWorkerCapabilities(capabilities(['execute_command'], announced)), true);
  assert.equal(isValidBridgeWorkerCapabilities(capabilities(['read_file'], announced)), false);
  for (const value of [null, true, {}, { ...announced, version: 2 }, { ...announced, publicKey: 'x' }])
    assert.equal(isValidBridgeWorkerCapabilities(capabilities(['execute_command'], value)), false, JSON.stringify(value));
});

test('secrets are on for native commands on Linux and macOS unless opted out', () => {
  const base = { optOut: false, native: true, platform: 'linux' as const };
  assert.equal(commandSecretsEnabled(base), true);
  assert.equal(commandSecretsEnabled({ ...base, platform: 'darwin' }), true);
  assert.equal(commandSecretsEnabled({ ...base, platform: 'win32' }), false);
  assert.equal(commandSecretsEnabled({ ...base, native: false }), false);
  assert.equal(commandSecretsEnabled({ ...base, optOut: true, enabled: 'true' }), false);
  assert.equal(commandSecretsEnabled({ ...base, enabled: 'false' }), false);
  assert.throws(() => commandSecretsEnabled({ ...base, enabled: 'no' }), /must be true or false/);
});

test('the digest of a set follows names, values and hosts, not their order', () => {
  const other = { ...secret, name: 'OTHER_KEY', hosts: ['a.example.test', 'b.example.test'] };
  assert.equal(commandSecretsDigest([]), '');
  assert.equal(commandSecretsDigest([secret, other]), commandSecretsDigest([{ ...other, hosts: [...other.hosts].reverse() }, secret]));
  const digests = [[secret], [other], [secret, other], [{ ...secret, value: 'made-up-value-9' }], [{ ...secret, hosts: other.hosts }]]
    .map(commandSecretsDigest);
  assert.equal(new Set(digests).size, digests.length);
});

test('output redaction finds a value however the stream is cut', () => {
  const secrets = [
    { ...secret, value: 'abcabcabd-1' }, { ...secret, name: 'LONGER', value: 'abcabcabd-1-more' }, { ...secret, name: 'QUOTED', value: 'a"b\\c d+/=e' },
  ];
  const text = `start abcabcabcabd-1 abcabcabd-1-more abcabcabd ${JSON.stringify({ echo: 'a"b\\c d+/=e' })} ` +
    `?q=${encodeURIComponent('a"b\\c d+/=e')} a"b\\c d+/=eabcabcabd-1`;
  const expected = 'start abc[secret] [secret] abcabcabd {"echo":"[secret]"} ?q=[secret] [secret][secret]';
  for (let size = 1; size <= text.length; size += 1) {
    let output = '';
    const redactor = new SecretRedactor(secrets, chunk => { output += chunk.toString(); });
    for (let at = 0; at < text.length; at += size) redactor.append(Buffer.from(text.slice(at, at + size)));
    redactor.end();
    assert.equal(output, expected, `chunks of ${size}`);
  }
});

test('ordinary output passes redaction at once', () => {
  const written: string[] = [];
  const redactor = new SecretRedactor([secret], chunk => { written.push(chunk.toString()); });
  redactor.append(Buffer.from('line one\n'));
  assert.deepEqual(written, ['line one\n']);
});

function fixture(directory: string, { offered = true, announced = true }: { offered?: boolean; announced?: boolean } = {}) {
  const key = new CommandSecretsKey();
  const seen: Array<{ request: unknown; secrets?: readonly CommandSecret[] }> = [];
  const settled: Record<string, unknown>[] = [];
  const base = { protocolVersion: 1 as const, operations: ['read_file' as const], workspaces: [{ id: 'repo' }] };
  const files: WorkspaceToolExecutor = {
    capabilities: base, mutationFailuresAreAtomic: true,
    async execute() { throw new Error('unexpected'); },
  };
  const tools = new SandboxWorkspaceTools({
    workspaceTools: files,
    commandWorkspaces: ['repo'],
    ...(announced ? { commandSecrets: { version: 1, publicKey: key.publicKey } } : {}),
    commandSandbox: {
      mutationFailuresAreAtomic: true,
      async execute(request, _signal, context) {
        seen.push({ request, secrets: context?.secrets });
        return {
          protocolVersion: 1, operation: 'execute_command', workspaceId: 'repo', exitCode: 0, stdout: 'ran', stderr: '',
          truncated: false, timedOut: false,
        };
      },
    },
  });
  const marker = join(directory, 'repo.json');
  const worker = new BridgeWorker({
    codeApiUrl: 'http://localhost:1', token: 'fixture', workerId, incarnationId: 'incarnation-secrets', sandboxEndpoint: 'http://localhost:2',
    capabilities: { statefulWorkspace: false, sandboxProfile: 'native-srt', runtimes: [], workspaceTools: tools.capabilities },
    workspaceTools: tools,
    ...(announced ? { commandSecrets: key } : {}),
    workspaceMutationQuarantine: workspaceMutationGuard(marker, workerId, 'repo', 'incarnation-secrets'),
    fetchImpl: async (url, init) => {
      const path = new URL(String(url)).pathname;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (path.endsWith('/register')) return Response.json({
        protocolVersion: 1, workerId, incarnationId: 'incarnation-secrets', registeredAt: new Date().toISOString(), leaseTtlMs: 60_000,
        supportedWorkspaceToolOperations: ['read_file', 'execute_command'],
        supportedWorkspaceToolErrorCodes: ['SECRETS_UNAVAILABLE'],
        ...(offered ? { supportedWorkspaceCommandSecrets: true } : {}),
      });
      if (path.endsWith('/settle')) settled.push(body);
      return Response.json({ protocolVersion: 1, accepted: true, cancelled: false });
    },
  });
  const run = (id: string, request: WorkspaceExecuteCommandRequest) => {
    const assignment: BridgeAssignment = {
      protocolVersion: 1, assignmentId: id, workerId, incarnationId: 'incarnation-secrets', generation: 1,
      leaseToken: 'lease-token-that-is-long-enough-for-testing', expiresAt: new Date(Date.now() + 10_000).toISOString(), remainingMs: 10_000,
      executionKind: 'workspace_tool', request,
    };
    return worker.executeAndSettle(assignment);
  };
  return { key, seen, settled, worker, tools, marker, run };
}

test('the worker hands opened values beside the request, and a refusal starts nothing', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'librechat-code-secrets-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { key, seen, settled, worker, run, marker } = fixture(directory);
  await worker.register();
  const plain: WorkspaceExecuteCommandRequest = { protocolVersion: 1, operation: 'execute_command', workspaceId: 'repo', command: 'npm test' };
  const expiresAt = Date.now() + 60_000;
  const sealed = seal(key, plain, { expiresAt });

  await run('first', sealed);
  assert.deepEqual(seen, [{ request: plain, secrets: [secret] }]);
  assert.equal(JSON.stringify(settled).includes(secret.value), false);

  await run('second', sealed);
  await run('third', seal(new CommandSecretsKey(), plain, { expiresAt, requestId: 'request-0000000009' }));
  assert.equal(seen.length, 1);
  assert.deepEqual(settled.map(({ status, errorCode }) => [status, errorCode]), [
    ['fulfilled', undefined], ['rejected', 'SECRETS_UNAVAILABLE'], ['rejected', 'SECRETS_UNAVAILABLE'],
  ]);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });

  await run('fourth', plain);
  assert.deepEqual(seen[1], { request: plain, secrets: undefined });
});

test('the key is announced only when Code API offers to forward sealed secrets', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'librechat-code-secrets-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const offered of [true, false]) {
    const { key, worker, run, settled, seen } = fixture(directory, { offered });
    await worker.register();
    const active = (worker as unknown as { activeCapabilities: { workspaceTools?: { commandSecrets?: unknown } } }).activeCapabilities;
    assert.deepEqual(active.workspaceTools?.commandSecrets, offered ? { version: 1, publicKey: key.publicKey } : undefined);
    if (offered) continue;
    await run('unannounced', seal(key, { ...command, worktree: undefined }, { expiresAt: Date.now() + 60_000 }));
    assert.equal(settled[0]?.errorCode, 'SECRETS_UNAVAILABLE');
    assert.equal(seen.length, 0);
  }
});

test('command tools without the feature refuse values', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'librechat-code-secrets-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { tools, key, seen } = fixture(directory, { announced: false });
  assert.equal('commandSecrets' in tools.capabilities, false);
  const plain = { ...command, worktree: undefined };
  await assert.rejects(tools.execute(plain, undefined, { secrets: [secret] }), refused);
  await assert.rejects(tools.execute(seal(key, plain)), refused);
  assert.equal(seen.length, 0);
});
