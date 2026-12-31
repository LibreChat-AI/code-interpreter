import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { FileHandle } from 'node:fs/promises';
import { LocalWorkspaceTools, WorkspaceToolError } from './workspace.js';
import { BridgeWorker } from './worker.js';
import {
  BRIDGE_PICTURE_HEADER,
  BRIDGE_WORKSPACE_READ_IMAGE_MAX_BYTES,
  isValidBridgeWorkspaceToolCapabilities,
  isWorkspaceToolRequest,
  isWorkspaceToolResult,
} from './protocol.js';
import type {
  WorkspaceImageMimeType,
  WorkspaceReadFileRequest,
  WorkspaceReadImageResult,
} from './protocol.js';

const PICTURES: Array<[WorkspaceImageMimeType, Buffer]> = [
  ['image/png', Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')],
  ['image/jpeg', Buffer.from('ffd8ffe000104a46494600010100', 'hex')],
  ['image/gif', Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1')],
  ['image/webp', Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1')],
];
const PNG = PICTURES[0]![1];

const request = (path: string, extra: Partial<WorkspaceReadFileRequest> = {}): WorkspaceReadFileRequest => ({
  protocolVersion: 1,
  operation: 'read_file',
  workspaceId: 'primary',
  path,
  encoding: 'base64',
  ...extra,
});

const hasCode = (code: string) => (error: unknown): boolean =>
  error instanceof WorkspaceToolError && error.code === code;

async function fixture(t: TestContext) {
  const parent = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'workspace-image-')));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'root');
  const other = join(parent, 'other');
  await Promise.all([fs.mkdir(root), fs.mkdir(other)]);
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }, { id: 'other', root: other }],
  });
  const read = async (sent: WorkspaceReadFileRequest, signal?: AbortSignal): Promise<WorkspaceReadImageResult> => {
    const result = await tools.execute(sent, signal);
    assert.ok(isWorkspaceToolResult(sent, result), 'the protocol accepts the answer');
    assert.ok(result.operation === 'read_file' && 'encoding' in result);
    return result;
  };
  return { parent, root, other, tools, read };
}

test('returns a picture byte for byte with the type its bytes have, whatever its name says', async t => {
  const { root, read } = await fixture(t);
  for (const [mimeType, bytes] of PICTURES) {
    await fs.writeFile(join(root, 'picture.txt'), bytes);
    assert.deepEqual(await read(request('picture.txt')), {
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'picture.txt',
      encoding: 'base64',
      mimeType,
      content: bytes.toString('base64'),
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }
});

test('reads from the workspace the request names', async t => {
  const { root, other, read } = await fixture(t);
  await Promise.all([
    fs.writeFile(join(root, 'shot.png'), PNG),
    fs.writeFile(join(other, 'shot.png'), PICTURES[2]![1]),
  ]);
  assert.equal((await read(request('shot.png'))).mimeType, 'image/png');
  assert.equal((await read(request('shot.png', { workspaceId: 'other' }))).mimeType, 'image/gif');
});

test('refuses a file that is no picture before it reads the rest of it', async t => {
  const { root, tools } = await fixture(t);
  await fs.writeFile(join(root, 'secret.png'), 'TOKEN=1\n'.repeat(500_000));
  await fs.writeFile(join(root, 'empty.png'), '');
  const probe = await fs.open(join(root, 'secret.png'));
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const original = prototype.read;
  let bytesRead = 0;
  t.mock.method(prototype, 'read', async function (this: FileHandle, ...args: Parameters<typeof original>) {
    const result = await original.apply(this, args);
    bytesRead += result.bytesRead;
    return result;
  });
  await assert.rejects(tools.execute(request('secret.png')), hasCode('NOT_AN_IMAGE'));
  assert.equal(bytesRead, 12);
  await assert.rejects(tools.execute(request('empty.png')), hasCode('NOT_AN_IMAGE'));
});

test('holds the default limit and a lower one from the request', async t => {
  const { root, tools, read } = await fixture(t);
  const file = join(root, 'large.png');
  await fs.writeFile(file, PNG);
  await fs.truncate(file, BRIDGE_WORKSPACE_READ_IMAGE_MAX_BYTES);
  assert.equal((await read(request('large.png'))).bytes, BRIDGE_WORKSPACE_READ_IMAGE_MAX_BYTES);
  await fs.truncate(file, BRIDGE_WORKSPACE_READ_IMAGE_MAX_BYTES + 1);
  await assert.rejects(tools.execute(request('large.png')), hasCode('READ_LIMIT_EXCEEDED'));
  await fs.writeFile(file, PNG);
  assert.equal((await read(request('large.png', { maxBytes: PNG.length }))).bytes, PNG.length);
  await assert.rejects(tools.execute(request('large.png', { maxBytes: PNG.length - 1 })), hasCode('READ_LIMIT_EXCEEDED'));
});

test('a picture that grows or shrinks during the read stays one consistent answer', async t => {
  const { root, read } = await fixture(t);
  const file = join(root, 'shot.png');
  const probe = await fs.open(file, 'w+');
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const original = prototype.read;
  for (const [change, expected] of [
    [() => fs.appendFile(file, 'more'), PNG.length],
    [() => fs.truncate(file, 14), 14],
  ] as const) {
    await fs.writeFile(file, PNG);
    let changed = false;
    const mock = t.mock.method(prototype, 'read', async function (this: FileHandle, ...args: Parameters<typeof original>) {
      const result = await original.apply(this, args);
      if (!changed) {
        changed = true;
        await change();
      }
      return result;
    });
    assert.equal((await read(request('shot.png'))).bytes, expected);
    mock.mock.restore();
  }
});

test('keeps the path rules of a text read', async t => {
  const { parent, root, tools } = await fixture(t);
  await fs.writeFile(join(parent, 'outside.png'), PNG);
  await fs.mkdir(join(root, 'folder.png'));
  await fs.symlink(join(parent, 'outside.png'), join(root, 'link.png'));
  for (const path of ['../outside.png', join(parent, 'outside.png')]) {
    await assert.rejects(tools.execute(request(path)), hasCode('INVALID_REQUEST'));
  }
  for (const path of ['link.png', 'folder.png']) {
    await assert.rejects(tools.execute(request(path)), hasCode('INVALID_PATH'));
  }
  await assert.rejects(tools.execute(request('absent.png')), hasCode('NOT_FOUND'));
});

test('stops when the caller does', async t => {
  const { root, tools } = await fixture(t);
  await fs.writeFile(join(root, 'shot.png'), PNG);
  await assert.rejects(tools.execute(request('shot.png'), AbortSignal.abort()), hasCode('EXECUTION_ABORTED'));
});

test('accepts only whole-picture requests', () => {
  assert.ok(isWorkspaceToolRequest(request('shot.png')));
  assert.ok(isWorkspaceToolRequest(request('shot.png', { maxBytes: 1 })));
  const refused: Array<Record<string, unknown>> = [
    { encoding: 'utf8' },
    { startLine: 1 },
    { maxLines: 1 },
    { maxBytes: 0 },
    { maxBytes: BRIDGE_WORKSPACE_READ_IMAGE_MAX_BYTES + 1 },
    { encoding: undefined, maxBytes: 1 },
    { path: 'AGENTS.md', instructionSha256: 'a'.repeat(64) },
  ];
  for (const extra of refused) {
    assert.equal(isWorkspaceToolRequest({ ...request('shot.png'), ...extra }), false, JSON.stringify(extra));
  }
});

test('refuses an answer that is not exactly the announced picture', async t => {
  const { root, read } = await fixture(t);
  await fs.writeFile(join(root, 'shot.png'), PNG);
  const sent = request('shot.png');
  const result = await read(sent);
  const text = Buffer.from('no picture');
  const refused: Array<Record<string, unknown>> = [
    { mimeType: 'image/jpeg' },
    { bytes: result.bytes - 1 },
    { sha256: '0'.repeat(64) },
    { content: `${result.content.slice(0, -4)}****` },
    { path: 'other.png' },
    { truncated: false },
    { encoding: undefined },
    {
      content: text.toString('base64'),
      bytes: text.length,
      sha256: createHash('sha256').update(text).digest('hex'),
    },
  ];
  for (const change of refused) {
    assert.equal(isWorkspaceToolResult(sent, { ...result, ...change }), false, JSON.stringify(change));
  }
  const { mimeType: _mimeType, ...untyped } = { ...result, ...refused.at(-1) };
  assert.equal(isWorkspaceToolResult(sent, untyped), false, 'bytes without a type need no name to be refused');
  assert.equal(isWorkspaceToolResult({ ...sent, maxBytes: result.bytes - 1 }, result), false);
  assert.equal(isWorkspaceToolResult({ ...sent, encoding: undefined }, result), false, 'a text read never takes a picture');
});

test('announces pictures only with read_file', () => {
  const capabilities = { protocolVersion: 1, operations: ['read_file'], workspaces: [{ id: 'primary' }] };
  assert.ok(isValidBridgeWorkspaceToolCapabilities({ ...capabilities, readFileFeatures: ['image'] }));
  for (const readFileFeatures of [[], ['other'], ['image', 'image'], 'image']) {
    assert.equal(isValidBridgeWorkspaceToolCapabilities({ ...capabilities, readFileFeatures }), false);
  }
  assert.equal(
    isValidBridgeWorkspaceToolCapabilities({ ...capabilities, operations: ['list_files'], readFileFeatures: ['image'] }),
    false,
  );
});

for (const offered of [undefined, ['image'], ['later']] as const) {
  test(`a worker announces pictures only to a Code API that offers them (${offered ?? 'older'})`, async t => {
    const { tools } = await fixture(t);
    const capabilities = {
      protocolVersion: 1 as const,
      operations: ['read_file' as const],
      workspaces: [{ id: 'primary' }],
      readFileFeatures: ['image' as const],
    };
    const announced: unknown[] = [];
    const incarnationId = 'incarnation-00000001';
    const worker = new BridgeWorker({
      codeApiUrl: 'https://code.example/v1',
      token: 'worker-secret',
      workerId: 'vm-1',
      incarnationId,
      sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
      capabilities: { statefulWorkspace: false, sandboxProfile: 'nsjail', runtimes: ['bash'], workspaceTools: capabilities },
      workspaceTools: { capabilities, execute: (sent, signal) => tools.execute(sent, signal) },
      fetchImpl: async (_input, init) => {
        announced.push(JSON.parse(String(init?.body)).capabilities.workspaceTools.readFileFeatures);
        return Response.json({
          protocolVersion: 1,
          workerId: 'vm-1',
          incarnationId,
          registeredAt: new Date().toISOString(),
          leaseTtlMs: 60_000,
          supportedWorkspaceToolOperations: ['read_file'],
          ...(offered ? { supportedWorkspaceReadFileFeatures: offered } : {}),
        });
      },
    });
    await worker.register();
    assert.equal(announced[0], undefined, 'nothing new before the Code API has answered');
    assert.deepEqual(announced.at(-1), offered?.[0] === 'image' ? ['image'] : undefined);
  });
}

test('a worker marks only the settlement that carries a picture', async t => {
  const { root, tools } = await fixture(t);
  await Promise.all([fs.writeFile(join(root, 'shot.png'), PNG), fs.writeFile(join(root, 'note.txt'), 'text')]);
  const capabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const],
    workspaces: [{ id: 'primary' }],
    readFileFeatures: ['image' as const],
  };
  const incarnationId = 'incarnation-00000001';
  const settled: Array<[string, string | undefined]> = [];
  const { encoding: _encoding, ...text } = request('note.txt');
  const requests = [request('shot.png'), request('note.txt'), text];
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: { statefulWorkspace: false, sandboxProfile: 'nsjail', runtimes: ['bash'], workspaceTools: capabilities },
    workspaceTools: { capabilities, execute: (sent, signal) => tools.execute(sent, signal) },
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/settle')) {
        const { [BRIDGE_PICTURE_HEADER]: mark } = init?.headers as Record<string, string>;
        settled.push([JSON.parse(String(init?.body)).status, mark]);
        return Response.json({ protocolVersion: 1, accepted: true });
      }
      return Response.json({
        protocolVersion: 1,
        workerId: 'vm-1',
        incarnationId,
        registeredAt: new Date().toISOString(),
        leaseTtlMs: 60_000,
        supportedWorkspaceToolOperations: ['read_file'],
        supportedWorkspaceReadFileFeatures: ['image'],
      });
    },
  });
  await worker.register();
  for (const sent of requests) {
    await worker.executeAndSettle({
      protocolVersion: 1,
      assignmentId: `assignment-${settled.length}`,
      workerId: 'vm-1',
      incarnationId,
      generation: 1,
      leaseToken: 'lease-token-that-is-long-enough-for-testing',
      expiresAt: new Date(Date.now() + 5_000).toISOString(),
      executionKind: 'workspace_tool',
      request: sent,
    });
  }
  assert.deepEqual(settled, [['fulfilled', '1'], ['rejected', undefined], ['fulfilled', undefined]]);
});

for (const [label, arrived] of [
  ['refuses a picture that it cannot send in time, so that the workspace stays free', false],
  ['is done when such a picture had arrived after all', true],
] as const) {
  test(`a worker ${label}`, async t => {
    const { root, tools } = await fixture(t);
    await fs.writeFile(join(root, 'shot.png'), PNG);
    const incarnationId = 'incarnation-0000000000000000';
    const capabilities = { ...tools.capabilities, workspaces: [{ id: 'primary' }] };
    const settled: Array<Record<string, unknown>> = [];
    const worker = new BridgeWorker({
      codeApiUrl: 'https://code.example/v1',
      token: 'worker-secret',
      workerId: 'vm-1',
      incarnationId,
      sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
      capabilities: { statefulWorkspace: false, sandboxProfile: 'nsjail', runtimes: ['bash'], workspaceTools: capabilities },
      workspaceTools: { capabilities, execute: (sent, signal) => tools.execute(sent, signal) },
      fetchImpl: async (input, init) => {
        if (String(input).endsWith('/settle')) {
          const settlement = JSON.parse(String(init?.body));
          settled.push(settlement);
          if (settlement.status === 'fulfilled') {
            return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
          }
          return arrived
            ? Response.json({ error: 'Already settled', code: 'ASSIGNMENT_FENCED' }, { status: 409 })
            : Response.json({ protocolVersion: 1, accepted: true });
        }
        return Response.json({
          protocolVersion: 1,
          workerId: 'vm-1',
          incarnationId,
          registeredAt: new Date().toISOString(),
          leaseTtlMs: 60_000,
          supportedWorkspaceToolOperations: ['read_file'],
          supportedWorkspaceReadFileFeatures: ['image'],
        });
      },
    });
    await worker.register();
    const expiresAt = Date.now() + 1_600;
    await worker.executeAndSettle({
      protocolVersion: 1,
      assignmentId: 'assignment-slow',
      workerId: 'vm-1',
      incarnationId,
      generation: 1,
      leaseToken: 'lease-token-that-is-long-enough-for-testing',
      expiresAt: new Date(expiresAt).toISOString(),
      executionKind: 'workspace_tool',
      request: request('shot.png'),
    });
    assert.ok(Date.now() < expiresAt, 'the refusal leaves before the deadline');
    assert.deepEqual(settled.map(({ status, errorCode }) => [status, errorCode]), [
      ['fulfilled', undefined],
      ['rejected', 'EXECUTION_ABORTED'],
    ]);
  });
}
