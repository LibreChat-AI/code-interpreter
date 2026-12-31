import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  chmod,
  chown,
  mkdtemp,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import type { FileHandle } from 'node:fs/promises';

import {
  isWorkspaceToolResult,
  LocalWorkspaceTools,
  SandboxWorkspaceTools,
  WorkspaceToolError,
} from './workspace.js';
import { captureWorkspaceRootIdentity } from './root-identity.js';

import {
  BRIDGE_WORKSPACE_COMMAND_MAX_BYTES,
  BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS,
  BRIDGE_WORKSPACE_COMMAND_MAX_OUTPUT_BYTES,
} from './protocol.js';
import type { WorkspaceToolRequest } from './protocol.js';

const execFileAsync = promisify(execFile);

test('reads a bounded range from a registered local workspace', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  await writeFile(
    join(root, 'src', 'app.ts'),
    'first\nsecond\nthird\nfourth\n',
  );

  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  assert.deepEqual(
    await tools.execute({
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'src/app.ts',
      startLine: 2,
      maxLines: 2,
    }),
    {
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'src/app.ts',
      content: 'second\nthird',
      startLine: 2,
      endLine: 3,
      truncated: true,
      nextStartLine: 4,
    },
  );
});

test('awaits root admission on the verified canonical identity before exposing file tools', async (t) => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'workspace-admission-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'root');
  const alias = join(parent, 'alias');
  await mkdir(root);
  await symlink(root, alias);
  await writeFile(join(root, 'notes.txt'), 'allowed');
  const identity = await captureWorkspaceRootIdentity(root);
  const expected = { ...identity };
  let entered!: () => void;
  let approve!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const decision = new Promise<void>((resolve) => { approve = resolve; });
  let calls = 0;
  let settled = false;
  const registration = LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root: alias, identity }],
    async admitRoot(candidate) {
      calls++;
      entered();
      assert.deepEqual(candidate, expected);
      assert.ok(Object.isFrozen(candidate));
      await decision;
      return true;
    },
  }).finally(() => { settled = true; });

  await Promise.race([registration, started]);
  assert.equal(settled, false);
  identity.ino = '0';
  approve();
  const tools = await registration;
  assert.deepEqual(tools.capabilities.workspaces, [{ id: 'primary' }]);
  const result = await tools.execute({
    protocolVersion: 1, operation: 'read_file', workspaceId: 'primary', path: 'notes.txt',
  });
  assert.equal(result.operation === 'read_file' && result.content, 'allowed');
  assert.equal(calls, 1);
});

test('a root denial rejects the entire registration, including previously admitted roots', async (t) => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'workspace-admission-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const allowed = join(parent, 'allowed');
  const denied = join(parent, 'denied');
  await Promise.all([mkdir(allowed), mkdir(denied)]);
  const seen: string[] = [];
  await assert.rejects(LocalWorkspaceTools.create({
    workspaces: [
      { id: 'allowed', root: allowed, identity: await captureWorkspaceRootIdentity(allowed) },
      { id: 'denied', root: denied, identity: await captureWorkspaceRootIdentity(denied) },
    ],
    admitRoot(identity) {
      seen.push(identity.path);
      return identity.path === allowed;
    },
  }), { code: 'REGISTRATION_INVALID', message: 'Invalid workspace registration' });
  assert.deepEqual(seen, [allowed, denied]);
});

test('requires a matching supplied identity before running a root policy', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workspace-admission-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const identity = await captureWorkspaceRootIdentity(root);
  let calls = 0;
  for (const supplied of [undefined, { ...identity, ino: '0' }]) {
    await assert.rejects(LocalWorkspaceTools.create({
      workspaces: [{ id: 'primary', root, identity: supplied }],
      admitRoot() { calls++; return true; },
    }), { name: 'WorkspaceToolError', code: 'REGISTRATION_INVALID', message: 'Invalid workspace registration' });
  }
  assert.equal(calls, 0);
});

test('sanitizes policy denial, policy failure, and a root change during admission', async (t) => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'workspace-admission-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'root');
  await mkdir(root);
  const identity = await captureWorkspaceRootIdentity(root);
  const error = { name: 'WorkspaceToolError', code: 'REGISTRATION_INVALID', message: 'Invalid workspace registration' };
  const workspaces = [{ id: 'primary', root, identity, writable: true }];
  await assert.rejects(LocalWorkspaceTools.create({ workspaces, admitRoot: () => false }), error);
  await assert.rejects(LocalWorkspaceTools.create({
    workspaces,
    async admitRoot() { throw new WorkspaceToolError(root, 'INVALID_PATH'); },
  }), error);
  await assert.rejects(LocalWorkspaceTools.create({
    workspaces,
    async admitRoot() {
      await rename(root, join(parent, 'moved'));
      await mkdir(root);
      return true;
    },
  }), error);
});

test('rejects traversal outside a registered workspace without leaking its host path', async (t) => {
  const parent = await mkdtemp(
    join(tmpdir(), 'librechat-code-workspace-parent-'),
  );
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'repo');
  await mkdir(root);
  await writeFile(join(parent, 'secret.txt'), 'host secret');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: '../secret.txt',
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /invalid workspace/i);
      assert.equal(error.message.includes(parent), false);
      return true;
    },
  );
});

test('rejects non-scalar Unicode workspace paths', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, '\ufffd.txt'), 'needle');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: '\ud800.txt',
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError && error.code === 'INVALID_REQUEST',
  );
  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'search_text',
      workspaceId: 'primary',
      query: 'needle',
      path: '\ud800.txt',
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError && error.code === 'INVALID_REQUEST',
  );
});

test('rejects a symlink that escapes a registered workspace', async (t) => {
  const parent = await mkdtemp(
    join(tmpdir(), 'librechat-code-workspace-parent-'),
  );
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'repo');
  await mkdir(root);
  await writeFile(join(parent, 'secret.txt'), 'host secret');
  await symlink(join(parent, 'secret.txt'), join(root, 'linked-secret.txt'));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'linked-secret.txt',
    }),
    /invalid workspace path/i,
  );
});

test('searches workspace text with a hard global result bound', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'notes.txt'), 'needle one\nignore\nneedle two\n');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  assert.deepEqual(
    await tools.execute({
      protocolVersion: 1,
      operation: 'search_text',
      workspaceId: 'primary',
      query: 'needle',
      maxResults: 1,
    }),
    {
      protocolVersion: 1,
      operation: 'search_text',
      workspaceId: 'primary',
      matches: [{ path: 'notes.txt', line: 1, column: 1, text: 'needle one' }],
      truncated: true,
    },
  );
});

test('lists workspace files deterministically with a hard result bound', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'src', 'app.ts'), 'export {}');
  await writeFile(join(root, 'src', 'worker.ts'), 'export {}');
  await writeFile(join(root, 'docs', 'guide.md'), '# Guide');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  assert.deepEqual(
    await tools.execute({
      protocolVersion: 1,
      operation: 'list_files',
      workspaceId: 'primary',
      maxResults: 2,
    }),
    {
      protocolVersion: 1,
      operation: 'list_files',
      workspaceId: 'primary',
      paths: ['docs/guide.md', 'src/app.ts'],
      truncated: true,
      nextAfterPath: 'src/app.ts',
    },
  );
  assert.deepEqual(
    await tools.execute({
      protocolVersion: 1,
      operation: 'list_files',
      workspaceId: 'primary',
      maxResults: 2,
      afterPath: 'src/app.ts',
    }),
    {
      protocolVersion: 1,
      operation: 'list_files',
      workspaceId: 'primary',
      paths: ['src/worker.ts'],
      truncated: false,
    },
  );
  assert.deepEqual(
    await tools.execute({
      protocolVersion: 1,
      operation: 'list_files',
      workspaceId: 'primary',
      path: 'src',
      maxResults: 10,
    }),
    {
      protocolVersion: 1,
      operation: 'list_files',
      workspaceId: 'primary',
      paths: ['src/app.ts', 'src/worker.ts'],
      truncated: false,
    },
  );
});

test('continues a workspace listing beyond the protocol result ceiling', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(
    Array.from({ length: 501 }, (_, index) =>
      writeFile(join(root, `file-${String(index).padStart(3, '0')}.txt`), 'x'),
    ),
  );
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const firstPage = await tools.execute({
    protocolVersion: 1,
    operation: 'list_files',
    workspaceId: 'primary',
    maxResults: 500,
  });
  assert.equal(firstPage.operation, 'list_files');
  if (firstPage.operation !== 'list_files') assert.fail('expected list result');
  assert.equal(firstPage.paths.length, 500);
  assert.equal(firstPage.truncated, true);
  assert.equal(firstPage.nextAfterPath, 'file-499.txt');

  assert.deepEqual(
    await tools.execute({
      protocolVersion: 1,
      operation: 'list_files',
      workspaceId: 'primary',
      maxResults: 500,
      afterPath: firstPage.nextAfterPath,
    }),
    {
      protocolVersion: 1,
      operation: 'list_files',
      workspaceId: 'primary',
      paths: ['file-500.txt'],
      truncated: false,
    },
  );
});

test(
  'continues listings across directory and file prefix siblings',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src', 'app.ts'), 'nested');
    await writeFile(join(root, 'src.ts'), 'sibling');
    const tools = await LocalWorkspaceTools.create({
      workspaces: [{ id: 'primary', root }],
    });

    const firstPage = await tools.execute({
      protocolVersion: 1,
      operation: 'list_files',
      workspaceId: 'primary',
      maxResults: 1,
    });
    assert.deepEqual(firstPage, {
      protocolVersion: 1,
      operation: 'list_files',
      workspaceId: 'primary',
      paths: ['src/app.ts'],
      truncated: true,
      nextAfterPath: 'src/app.ts',
    });
    if (firstPage.operation !== 'list_files') {
      assert.fail('expected list result');
    }
    assert.deepEqual(
      await tools.execute({
        protocolVersion: 1,
        operation: 'list_files',
        workspaceId: 'primary',
        maxResults: 1,
        afterPath: firstPage.nextAfterPath,
      }),
      {
        protocolVersion: 1,
        operation: 'list_files',
        workspaceId: 'primary',
        paths: ['src.ts'],
        truncated: false,
      },
    );
  },
);

test('rejects listing through a directory symlink that leaves the workspace', async (t) => {
  const parent = await mkdtemp(
    join(tmpdir(), 'librechat-code-workspace-parent-'),
  );
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'workspace');
  const outside = join(parent, 'outside');
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(outside, 'secret.txt'), 'host secret');
  await symlink(outside, join(root, 'linked-outside'));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'list_files',
      workspaceId: 'primary',
      path: 'linked-outside',
    }),
    /invalid workspace path/i,
  );
});

test('listing preserves an in-workspace symlink namespace', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'app.ts'), 'export const app = true;');
  await symlink(join(root, 'src'), join(root, 'alias'));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'list_files',
    workspaceId: 'primary',
    path: 'alias',
  });

  if (result.operation !== 'list_files') assert.fail('expected list result');
  assert.deepEqual(result.paths, ['alias/app.ts']);
});

test('listing ignores ripgrep config that follows escaping symlinks', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'librechat-code-list-parent-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'workspace');
  const outside = join(parent, 'outside');
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(root, 'safe.txt'), 'safe');
  await writeFile(join(outside, 'secret.txt'), 'secret');
  await symlink(outside, join(root, 'linked-outside'));
  const config = join(parent, 'ripgrep.conf');
  await writeFile(config, '--follow\n');
  const previousConfig = process.env.RIPGREP_CONFIG_PATH;
  process.env.RIPGREP_CONFIG_PATH = config;
  t.after(() => {
    if (previousConfig === undefined) delete process.env.RIPGREP_CONFIG_PATH;
    else process.env.RIPGREP_CONFIG_PATH = previousConfig;
  });
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'list_files',
    workspaceId: 'primary',
  });

  if (result.operation !== 'list_files') assert.fail('expected list result');
  assert.deepEqual(result.paths, ['safe.txt']);
});

test('listing preserves ignore rules for an explicitly requested subtree', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'vendor'));
  await writeFile(join(root, 'vendor', 'dependency.js'), 'ignored');
  await writeFile(join(root, '.ignore'), 'vendor/\n');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'list_files',
    workspaceId: 'primary',
    path: 'vendor',
  });

  if (result.operation !== 'list_files') assert.fail('expected list result');
  assert.deepEqual(result.paths, []);
});

test('listing excludes an explicitly requested symlink file alias', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'target.txt'), 'target');
  await symlink(join(root, 'target.txt'), join(root, 'alias.txt'));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'list_files',
    workspaceId: 'primary',
    path: 'alias.txt',
  });

  if (result.operation !== 'list_files') assert.fail('expected list result');
  assert.deepEqual(result.paths, []);
});

test('listing skips filenames the portable protocol cannot represent', async (t) => {
  if (sep === '\\') return;
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'invalid\\name.txt'), 'invalid');
  await writeFile(join(root, 'safe.txt'), 'safe');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'list_files',
    workspaceId: 'primary',
  });

  if (result.operation !== 'list_files') assert.fail('expected list result');
  assert.deepEqual(result.paths, ['safe.txt']);
});

test('listing rejects invalid UTF-8 bytes instead of aliasing a valid filename', async (t) => {
  if (sep === '\\') return;
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const invalidPath = Buffer.concat([
    Buffer.from(`${root}${sep}`),
    Buffer.from([0xff]),
    Buffer.from('.txt'),
  ]);
  try {
    await writeFile(invalidPath, 'invalid');
  } catch {
    t.skip('filesystem does not support non-UTF-8 filenames');
    return;
  }
  await writeFile(join(root, '\ufffd.txt'), 'valid but ignored');
  await writeFile(join(root, '.ignore'), '\ufffd.txt\n');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'list_files',
    workspaceId: 'primary',
  });

  if (result.operation !== 'list_files') assert.fail('expected list result');
  assert.equal(result.paths.includes('\ufffd.txt'), false);
});

test('listing preserves a leading UTF-8 BOM in a filename', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, '\ufefffoo.txt'), 'bom filename');
  await writeFile(join(root, 'foo.txt'), 'ignored sibling');
  await writeFile(join(root, '.ignore'), 'foo.txt\n');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'list_files',
    workspaceId: 'primary',
  });

  if (result.operation !== 'list_files') assert.fail('expected list result');
  assert.equal(result.paths.includes('\ufefffoo.txt'), true);
  assert.equal(result.paths.includes('foo.txt'), false);
});

test('listing excludes a non-regular explicit target', async (t) => {
  if (sep === '\\') return;
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await execFileAsync('mkfifo', [join(root, 'events.pipe')]);
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'list_files',
    workspaceId: 'primary',
    path: 'events.pipe',
  });

  if (result.operation !== 'list_files') assert.fail('expected list result');
  assert.deepEqual(result.paths, []);
});

test('search ignores ripgrep config that follows escaping symlinks', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'librechat-code-search-parent-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'repo');
  const outside = join(parent, 'outside');
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(outside, 'secret.txt'), 'needle secret');
  await symlink(outside, join(root, 'linked-outside'));
  const config = join(parent, 'ripgrep.conf');
  await writeFile(config, '--follow\n');
  const previousConfig = process.env.RIPGREP_CONFIG_PATH;
  process.env.RIPGREP_CONFIG_PATH = config;
  t.after(() => {
    if (previousConfig === undefined) delete process.env.RIPGREP_CONFIG_PATH;
    else process.env.RIPGREP_CONFIG_PATH = previousConfig;
  });
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'search_text',
    workspaceId: 'primary',
    query: 'needle',
  });

  if (result.operation !== 'search_text') assert.fail('expected search result');
  assert.deepEqual(result.matches, []);
});

test('search does not read an explicitly targeted escaping symlink', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'librechat-code-search-parent-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'repo');
  await mkdir(root);
  await writeFile(join(parent, 'secret.txt'), 'needle secret');
  await symlink(join(parent, 'secret.txt'), join(root, 'linked-secret.txt'));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'search_text',
      workspaceId: 'primary',
      query: 'needle',
      path: 'linked-secret.txt',
    }),
    /invalid workspace path/i,
  );
});

test('search preserves an in-workspace symlink namespace in returned paths', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'app.ts'), 'const needle = true;');
  await symlink(join(root, 'src'), join(root, 'alias'));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'search_text',
    workspaceId: 'primary',
    query: 'needle',
    path: 'alias',
  });

  if (result.operation !== 'search_text') assert.fail('expected search result');
  assert.deepEqual(result.matches, [
    {
      path: 'alias/app.ts',
      line: 1,
      column: 7,
      text: 'const needle = true;',
    },
  ]);
});

test('search returns a bounded match for a very long line', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'long.txt'), `${'a'.repeat(512 * 1024)} needle`);
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'search_text',
    workspaceId: 'primary',
    query: 'needle',
  });

  if (result.operation !== 'search_text') assert.fail('expected search result');
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0]?.text.length, 2000);
  assert.match(result.matches[0]?.text ?? '', /needle/);
});

test('search rejects multiline literal queries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'search_text',
      workspaceId: 'primary',
      query: 'first\nsecond',
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError && error.code === 'INVALID_REQUEST',
  );
});

test('search rejects queries larger than its bounded preview', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'search_text',
      workspaceId: 'primary',
      query: 'a'.repeat(2001),
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError && error.code === 'INVALID_REQUEST',
  );
});

test('search rejects non-scalar Unicode queries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'notes.txt'), '\ufffd');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'search_text',
      workspaceId: 'primary',
      query: '\ud800',
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError && error.code === 'INVALID_REQUEST',
  );
});

test('search keeps valid UTF-8 intact in a centered preview', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'unicode.txt'),
    `${'é'.repeat(2500)} needle ${'é'.repeat(2500)}`,
  );
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'search_text',
    workspaceId: 'primary',
    query: 'needle',
  });

  if (result.operation !== 'search_text') assert.fail('expected search result');
  assert.equal(result.matches[0]?.text.includes('\ufffd'), false);
  assert.match(result.matches[0]?.text ?? '', /needle/);
});

test('search does not split surrogate pairs in a centered preview', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'emoji.txt'),
    `${'\ud83d\ude00'.repeat(1500)}needle${'\ud83d\ude00'.repeat(1500)}`,
  );
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'search_text',
    workspaceId: 'primary',
    query: 'needle',
  });

  if (result.operation !== 'search_text') assert.fail('expected search result');
  const preview = result.matches[0]?.text ?? '';
  assert.equal(Buffer.from(preview).toString('utf8'), preview);
  assert.match(preview, /needle/);
});

test('search strips a UTF-8 BOM before reporting columns', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'utf8-bom.txt'),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('needle')]),
  );
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'search_text',
    workspaceId: 'primary',
    query: 'needle',
  });

  if (result.operation !== 'search_text') assert.fail('expected search result');
  assert.deepEqual(result.matches, [
    { path: 'utf8-bom.txt', line: 1, column: 1, text: 'needle' },
  ]);
});

test('search handles invalid UTF-8 without silently dropping an ASCII match', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'legacy.txt'),
    Buffer.concat([Buffer.from([0xff]), Buffer.from(' needle\n')]),
  );
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'search_text',
    workspaceId: 'primary',
    query: 'needle',
  });

  if (result.operation !== 'search_text') assert.fail('expected search result');
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0]?.path, 'legacy.txt');
});

test('search decodes BOM-marked UTF-16 text', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const utf16le = Buffer.from('before needle after', 'utf16le');
  const utf16be = Buffer.from(utf16le);
  utf16be.swap16();
  await writeFile(
    join(root, 'little-endian.txt'),
    Buffer.concat([Buffer.from([0xff, 0xfe]), utf16le]),
  );
  await writeFile(
    join(root, 'big-endian.txt'),
    Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be]),
  );
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'search_text',
    workspaceId: 'primary',
    query: 'needle',
  });

  if (result.operation !== 'search_text') assert.fail('expected search result');
  assert.deepEqual(
    result.matches.map(({ path, column, text }) => ({ path, column, text })),
    [
      { path: 'big-endian.txt', column: 8, text: 'before needle after' },
      { path: 'little-endian.txt', column: 8, text: 'before needle after' },
    ],
  );

  for (const path of ['big-endian.txt', 'little-endian.txt']) {
    const read = await tools.execute({
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path,
    });
    if (read.operation !== 'read_file') assert.fail('expected read result');
    assert.equal(read.content, 'before needle after');
  }
});

test('read rejects a FIFO without waiting for a writer', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fifo = join(root, 'pipe');
  await execFileAsync('mkfifo', [fifo]);
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'pipe',
    }),
    /invalid workspace path/i,
  );
});

test('advertises workspace IDs and names without exposing host roots', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', name: 'LibreChat', root }],
  });

  assert.deepEqual(tools.capabilities, {
    protocolVersion: 1,
    operations: ['read_file', 'search_text', 'list_files'],
    workspaces: [{ id: 'primary', name: 'LibreChat' }],
    listFileFeatures: ['after_path'],
    readFileFeatures: ['image'],
  });
  assert.equal(JSON.stringify(tools.capabilities).includes(root), false);
});

test('workspace mutations are disabled by default', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path: 'notes.txt',
      content: 'blocked',
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError && error.code === 'WRITE_DISABLED',
  );
});

test('writable workspaces create, replace, and exactly edit files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', name: 'Writable', root, writable: true }],
  });

  assert.deepEqual(tools.capabilities, {
    protocolVersion: 1,
    operations: [
      'read_file',
      'search_text',
      'list_files',
      'write_file',
      'preview_edit',
      'edit_file',
    ],
    workspaces: [
      {
        id: 'primary',
        name: 'Writable',
        operations: [
          'read_file',
          'search_text',
          'list_files',
          'write_file',
          'preview_edit',
          'edit_file',
        ],
      },
    ],
    writeFileModes: ['replace', 'create'],
    editFileModes: ['single', 'batch'],
    editFileFeatures: ['expected_base_sha256', 'tolerant_match', 'replace_all'],
    listFileFeatures: ['after_path'],
    readFileFeatures: ['image'],
  });
  await tools.execute({
    protocolVersion: 1,
    operation: 'write_file',
    workspaceId: 'primary',
    path: 'notes.txt',
    content: 'hello world',
  });
  const edit = await tools.execute({
    protocolVersion: 1,
    operation: 'edit_file',
    workspaceId: 'primary',
    path: 'notes.txt',
    oldText: 'world',
    newText: 'BYOM',
  });
  assert.deepEqual(edit, {
    protocolVersion: 1,
    operation: 'edit_file',
    workspaceId: 'primary',
    path: 'notes.txt',
    replacements: 1,
    bytesWritten: 10,
  });
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), 'hello BYOM');
});

test('workspace writes can require an atomic create without replacement', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'existing.txt'), 'preserve me');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path: 'existing.txt',
      content: 'replace me',
      overwrite: false,
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError && error.code === 'EDIT_CONFLICT',
  );
  assert.equal(await readFile(join(root, 'existing.txt'), 'utf8'), 'preserve me');

  const created = await tools.execute({
    protocolVersion: 1,
    operation: 'write_file',
    workspaceId: 'primary',
    path: 'created.txt',
    content: 'new file',
    overwrite: false,
  });
  assert.deepEqual(created, {
    protocolVersion: 1,
    operation: 'write_file',
    workspaceId: 'primary',
    path: 'created.txt',
    created: true,
    bytesWritten: 8,
  });
  assert.equal(await readFile(join(root, 'created.txt'), 'utf8'), 'new file');

  const competingWrites = await Promise.allSettled([
    tools.execute({
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path: 'raced.txt',
      content: 'first',
      overwrite: false,
    }),
    tools.execute({
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path: 'raced.txt',
      content: 'second',
      overwrite: false,
    }),
  ]);
  assert.equal(
    competingWrites.filter((result) => result.status === 'fulfilled').length,
    1,
  );
  const rejected = competingWrites.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  assert.ok(rejected?.reason instanceof WorkspaceToolError);
  assert.equal(rejected.reason.code, 'EDIT_CONFLICT');
  assert.match(await readFile(join(root, 'raced.txt'), 'utf8'), /^(first|second)$/);
});

test('workspace batch edits commit all replacements atomically', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'batch.txt'), 'alpha beta gamma');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });

  const result = await tools.execute({
    protocolVersion: 1,
    operation: 'edit_file',
    workspaceId: 'primary',
    path: 'batch.txt',
    edits: [
      { oldText: 'alpha', newText: 'one' },
      { oldText: 'gamma', newText: 'three' },
    ],
  });
  assert.deepEqual(result, {
    protocolVersion: 1,
    operation: 'edit_file',
    workspaceId: 'primary',
    path: 'batch.txt',
    replacements: 2,
    bytesWritten: 14,
  });
  assert.equal(await readFile(join(root, 'batch.txt'), 'utf8'), 'one beta three');

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'edit_file',
      workspaceId: 'primary',
      path: 'batch.txt',
      edits: [
        { oldText: 'one', newText: 'partial' },
        { oldText: 'missing', newText: 'never' },
      ],
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError && error.code === 'EDIT_CONFLICT',
  );
  assert.equal(await readFile(join(root, 'batch.txt'), 'utf8'), 'one beta three');
});

test('workspace edit previews are non-mutating and fence the commit revision', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'preview.txt'), 'prefix SEC suffix');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });

  const preview = await tools.execute({
    protocolVersion: 1,
    operation: 'preview_edit',
    workspaceId: 'primary',
    path: 'preview.txt',
    oldText: ' suffix',
    newText: 'RET suffix',
  });
  assert.equal(preview.operation, 'preview_edit');
  assert.equal(preview.content, 'prefix SECRET suffix');
  assert.equal(preview.hasUtf8Bom, false);
  assert.match(preview.baseSha256, /^[a-f0-9]{64}$/);
  assert.equal(await readFile(join(root, 'preview.txt'), 'utf8'), 'prefix SEC suffix');

  await writeFile(join(root, 'preview.txt'), 'changed SEC suffix');
  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'edit_file',
      workspaceId: 'primary',
      path: 'preview.txt',
      oldText: ' suffix',
      newText: 'RET suffix',
      expectedBaseSha256: preview.baseSha256,
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError && error.code === 'EDIT_CONFLICT',
  );
  assert.equal(await readFile(join(root, 'preview.txt'), 'utf8'), 'changed SEC suffix');
});

test('workspace edit previews strip a UTF-8 BOM while retaining its byte count', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'bom.txt'), Buffer.from('\ufeffbefore', 'utf8'));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });

  const preview = await tools.execute({
    protocolVersion: 1,
    operation: 'preview_edit',
    workspaceId: 'primary',
    path: 'bom.txt',
    oldText: 'before',
    newText: 'after',
  });
  assert.equal(preview.operation, 'preview_edit');
  assert.equal(preview.content, 'after');
  assert.equal(preview.hasUtf8Bom, true);
  assert.equal(preview.bytesWritten, 8);
  assert.equal(await readFile(join(root, 'bom.txt'), 'utf8'), '\ufeffbefore');
});

test('workspace mutations sync the containing directory after replacement', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Directory fsync is unavailable on Windows');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  const probe = await open(root, 'r');
  const fileHandlePrototype = Object.getPrototypeOf(probe) as {
    sync(): Promise<void>;
  };
  await probe.close();
  const originalSync = fileHandlePrototype.sync;
  let syncCalls = 0;
  t.mock.method(fileHandlePrototype, 'sync', async function (this: FileHandle) {
    await originalSync.call(this);
    syncCalls += 1;
  });

  await tools.execute({
    protocolVersion: 1,
    operation: 'write_file',
    workspaceId: 'primary',
    path: 'notes.txt',
    content: 'before',
  });
  assert.equal(syncCalls, 2);

  await tools.execute({
    protocolVersion: 1,
    operation: 'edit_file',
    workspaceId: 'primary',
    path: 'notes.txt',
    oldText: 'before',
    newText: 'after',
  });
  assert.equal(syncCalls, 5);
});

test('atomic creates remove staging before syncing the directory', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Directory fsync is unavailable on Windows');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  const probe = await open(root, 'r');
  const fileHandlePrototype = Object.getPrototypeOf(probe) as {
    sync(): Promise<void>;
  };
  await probe.close();
  const originalSync = fileHandlePrototype.sync;
  let syncCalls = 0;
  t.mock.method(fileHandlePrototype, 'sync', async function (this: FileHandle) {
    syncCalls += 1;
    if (syncCalls === 2) {
      assert.deepEqual(await readdir(root), ['created.txt']);
    }
    await originalSync.call(this);
  });

  await tools.execute({
    protocolVersion: 1,
    operation: 'write_file',
    workspaceId: 'primary',
    path: 'created.txt',
    content: 'durable create',
    overwrite: false,
  });
  assert.equal(syncCalls, 2);
});

test('workspace mutations report uncertain commit when directory sync fails', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Directory fsync is unavailable on Windows');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  const probe = await open(root, 'r');
  const fileHandlePrototype = Object.getPrototypeOf(probe) as {
    sync(): Promise<void>;
  };
  await probe.close();
  const originalSync = fileHandlePrototype.sync;
  let syncCalls = 0;
  t.mock.method(fileHandlePrototype, 'sync', async function (this: FileHandle) {
    syncCalls += 1;
    if (syncCalls === 2) throw new Error('directory sync failed');
    await originalSync.call(this);
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path: 'notes.txt',
      content: 'possibly committed',
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.code === 'WRITE_UNAVAILABLE' &&
      error.mutationMayHaveCommitted,
  );
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), 'possibly committed');
});

test('workspace mutations reject a replaced staging inode after installation', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Open-file replacement semantics differ on Windows');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  const probe = await open(root, 'r');
  const fileHandlePrototype = Object.getPrototypeOf(probe) as {
    stat(...options: Parameters<FileHandle['stat']>): ReturnType<FileHandle['stat']>;
  };
  await probe.close();
  const originalStat = fileHandlePrototype.stat;
  let replaced = false;
  t.mock.method(fileHandlePrototype, 'stat', async function (
    this: FileHandle,
    ...options: Parameters<FileHandle['stat']>
  ) {
    const metadata = await originalStat.apply(this, options);
    if (!replaced && metadata.isFile()) {
      const [temporary] = (await readdir(root)).filter((entry) =>
        entry.startsWith('.librechat-code-'),
      );
      if (temporary != null) {
        replaced = true;
        await unlink(join(root, temporary));
        await writeFile(join(root, temporary), 'attacker-controlled');
      }
    }
    return metadata;
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path: 'notes.txt',
      content: 'requested',
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.code === 'WRITE_UNAVAILABLE' &&
      error.mutationMayHaveCommitted,
  );
  assert.equal(replaced, true);
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), 'attacker-controlled');
});

test('exact edits reject missing or repeated text without changing the file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'notes.txt'), 'same same');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });

  for (const oldText of ['missing', 'same']) {
    await assert.rejects(
      tools.execute({
        protocolVersion: 1,
        operation: 'edit_file',
        workspaceId: 'primary',
        path: 'notes.txt',
        oldText,
        newText: 'changed',
      }),
      (error: unknown) =>
        error instanceof WorkspaceToolError && error.code === 'EDIT_CONFLICT',
    );
  }
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), 'same same');

  await writeFile(join(root, 'notes.txt'), 'aaa');
  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'edit_file',
      workspaceId: 'primary',
      path: 'notes.txt',
      oldText: 'aa',
      newText: 'changed',
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError && error.code === 'EDIT_CONFLICT',
  );
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), 'aaa');
});

test('a failed edit batch reports every failing edit and writes nothing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = 'alpha\nbeta\nbeta\ngamma\n';
  await writeFile(join(root, 'notes.txt'), original);
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'edit_file',
      workspaceId: 'primary',
      path: 'notes.txt',
      edits: [
        { oldText: 'alpha', newText: 'ALPHA' },
        { oldText: 'beta', newText: 'BETA' },
        { oldText: 'delta', newText: 'DELTA' },
      ],
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.code === 'EDIT_CONFLICT' &&
      /^2 of 3 workspace edits did not apply/.test(error.message) &&
      /Edit 2: old_text matched 2 locations at lines 2, 3/.test(error.message) &&
      /Edit 3: old_text was not found/.test(error.message),
  );
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), original);
});

test('long preview and edit batch errors expose every failing edit position without writing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-batch-positions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = `KEEP\nconst shared = '${'x'.repeat(180)}';\n`;
  await writeFile(join(root, 'notes.txt'), original);
  const tools = await LocalWorkspaceTools.create({ workspaces: [{ id: 'primary', root, writable: true }] });
  const edits = Array.from({ length: 60 }, (_, index) => index % 2 === 0
    ? { oldText: `const shared missing_${index}`, newText: 'replacement' }
    : { oldText: 'KEEP', newText: 'KEEP' });
  for (const operation of ['preview_edit', 'edit_file'] as const) {
    await assert.rejects(tools.execute({
      protocolVersion: 1, operation, workspaceId: 'primary', path: 'notes.txt', edits,
    }), (error: unknown) => {
      assert.ok(error instanceof WorkspaceToolError);
      assert.equal(error.code, 'EDIT_CONFLICT');
      assert.equal(error.mutationMayHaveCommitted, false);
      assert.ok(error.message.length <= 3_000);
      assert.deepEqual(
        [...error.message.matchAll(/\nEdit (\d+):/g)].map((match) => Number(match[1])),
        Array.from({ length: 30 }, (_, index) => 2 * index + 1),
      );
      return true;
    });
    assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), original);
  }
});

test('tolerant edits and replaceAll report how each edit matched', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.ts'), 'if (ok) {  \r\n  run();\r\n}\r\nrun();\r\n');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });

  const preview = await tools.execute({
    protocolVersion: 1,
    operation: 'preview_edit',
    workspaceId: 'primary',
    path: 'app.ts',
    matching: 'tolerant',
    edits: [{ oldText: 'if (ok) {\n  run();\n}', newText: 'if (ok) {\n  go();\n}' }],
  });
  assert.equal(preview.operation, 'preview_edit');
  assert.deepEqual(preview.operation === 'preview_edit' && preview.matches, [
    { strategy: 'line-trimmed', occurrences: 1 },
  ]);

  const edit = await tools.execute({
    protocolVersion: 1,
    operation: 'edit_file',
    workspaceId: 'primary',
    path: 'app.ts',
    matching: 'tolerant',
    edits: [
      { oldText: 'if (ok) {\n  run();\n}', newText: 'if (ok) {\n  go();\n}' },
      { oldText: 'run();', newText: 'stop();', replaceAll: true },
    ],
  });
  assert.deepEqual(edit, {
    protocolVersion: 1,
    operation: 'edit_file',
    workspaceId: 'primary',
    path: 'app.ts',
    replacements: 2,
    bytesWritten: 32,
    matches: [
      { strategy: 'line-trimmed', occurrences: 1 },
      { strategy: 'exact', occurrences: 1 },
    ],
  });
  assert.equal(
    await readFile(join(root, 'app.ts'), 'utf8'),
    'if (ok) {\r\n  go();\r\n}\r\nstop();\r\n',
  );
});

test('preview and edit peel equivalent newline wrappers without doubling line breaks or losing BOM', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-edit-newlines-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = '\uFEFFheader\r\n \tfoo   bar\r\nnext\r\n';
  await writeFile(join(root, 'notes.txt'), original);
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  const request = {
    protocolVersion: 1 as const,
    operation: 'preview_edit' as const,
    workspaceId: 'primary',
    path: 'notes.txt',
    matching: 'tolerant' as const,
    edits: [
      { oldText: '\n  foo bar\r\n', newText: '\r\n  baz qux\n' },
      { oldText: 'next', newText: 'done' },
    ],
  };
  const preview = await tools.execute(request);
  assert.equal(preview.operation, 'preview_edit');
  if (preview.operation !== 'preview_edit') assert.fail('expected preview result');
  assert.equal(preview.content, 'header\r\n \tbaz qux\r\ndone\r\n');
  assert.equal(preview.hasUtf8Bom, true);
  assert.equal(preview.bytesWritten, Buffer.byteLength(`\uFEFF${preview.content}`));
  assert.equal(isWorkspaceToolResult(request, preview), true);
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), original);
  const editRequest = {
    ...request,
    operation: 'edit_file' as const,
    expectedBaseSha256: preview.baseSha256,
  };
  const edited = await tools.execute(editRequest);
  assert.equal(edited.operation, 'edit_file');
  if (edited.operation !== 'edit_file') assert.fail('expected edit result');
  assert.deepEqual(edited.matches, [
    { strategy: 'whitespace-normalized', occurrences: 1 },
    { strategy: 'exact', occurrences: 1 },
  ]);
  assert.equal(isWorkspaceToolResult(editRequest, edited), true);
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), `\uFEFF${preview.content}`);
});

test('tolerant previews and edits keep source indentation when newText uses a different indent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-edit-indent-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = 'header\n  foo   bar\n';
  await writeFile(join(root, 'notes.txt'), original);
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  const edit = {
    protocolVersion: 1 as const, workspaceId: 'primary', path: 'notes.txt',
    matching: 'tolerant' as const, oldText: '\n  foo bar', newText: '\n\tbaz qux',
  };
  const preview = await tools.execute({ ...edit, operation: 'preview_edit' });
  assert.equal(preview.operation === 'preview_edit' && preview.content, 'header\n  baz qux\n');
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), original);
  const result = await tools.execute({ ...edit, operation: 'edit_file' });
  assert.equal(result.operation === 'edit_file' && result.matches?.[0]?.strategy, 'whitespace-normalized');
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), 'header\n  baz qux\n');
});

test('tolerant previews and edits retain an extra leading blank line across a fenced batch', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-edit-extra-line-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = '\uFEFFheader\r\n  foo   bar\r\nend\r\n';
  await writeFile(join(root, 'notes.txt'), original);
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  const request = {
    protocolVersion: 1 as const, workspaceId: 'primary', path: 'notes.txt',
    matching: 'tolerant' as const,
    edits: [
      { oldText: '\n  foo bar', newText: '\r\n\t\r\n\tbaz qux' },
      { oldText: 'end', newText: 'done' },
    ],
  };
  const previewRequest = { ...request, operation: 'preview_edit' as const };
  const preview = await tools.execute(previewRequest);
  if (preview.operation !== 'preview_edit') assert.fail('expected preview result');
  assert.equal(preview.content, 'header\r\n  \r\n\tbaz qux\r\ndone\r\n');
  assert.equal(preview.hasUtf8Bom, true);
  assert.equal(isWorkspaceToolResult(previewRequest, preview), true);
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), original);
  const editRequest = { ...request, operation: 'edit_file' as const,
    expectedBaseSha256: preview.baseSha256 };
  const edited = await tools.execute(editRequest);
  if (edited.operation !== 'edit_file') assert.fail('expected edit result');
  assert.deepEqual(edited.matches, [
    { strategy: 'whitespace-normalized', occurrences: 1 },
    { strategy: 'exact', occurrences: 1 },
  ]);
  assert.equal(isWorkspaceToolResult(editRequest, edited), true);
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), `\uFEFF${preview.content}`);
});

test('exact preview and edit failures retain whitespace hints without writing the file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-edit-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = '\uFEFFfoo   bar\r\n';
  await writeFile(join(root, 'notes.txt'), original);
  const tools = await LocalWorkspaceTools.create({ workspaces: [{ id: 'primary', root, writable: true }] });
  for (const operation of ['preview_edit', 'edit_file'] as const) {
    await assert.rejects(tools.execute({
      protocolVersion: 1, operation, workspaceId: 'primary', path: 'notes.txt',
      oldText: 'foo bar\n', newText: '',
    }), (error: unknown) => error instanceof WorkspaceToolError && error.code === 'EDIT_CONFLICT' &&
      /different whitespace \(whitespace-normalized\)/.test(error.message) && !error.mutationMayHaveCommitted);
    assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), original);
  }
});

test('tolerant preview and edit peel newline-only wrappers and preserve source indentation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-edit-newline-only-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = '\uFEFFheader\r\n  foo   bar\r\nnext\r\n';
  await writeFile(join(root, 'notes.txt'), original);
  const tools = await LocalWorkspaceTools.create({ workspaces: [{ id: 'primary', root, writable: true }] });
  const request = { protocolVersion: 1 as const, workspaceId: 'primary', path: 'notes.txt',
    matching: 'tolerant' as const, oldText: '\nfoo bar\n', newText: '\n\tbaz qux\t\n' };
  const previewRequest = { ...request, operation: 'preview_edit' as const };
  const preview = await tools.execute(previewRequest);
  if (preview.operation !== 'preview_edit') assert.fail('expected preview result');
  assert.equal(preview.content, 'header\r\n  baz qux\r\nnext\r\n');
  assert.equal(preview.hasUtf8Bom, true);
  assert.equal(isWorkspaceToolResult(previewRequest, preview), true);
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), original);
  const editRequest = { ...request, operation: 'edit_file' as const, expectedBaseSha256: preview.baseSha256 };
  const edited = await tools.execute(editRequest);
  assert.equal(isWorkspaceToolResult(editRequest, edited), true);
  assert.deepEqual(edited.operation === 'edit_file' && edited.matches,
    [{ strategy: 'whitespace-normalized', occurrences: 1 }]);
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), `\uFEFF${preview.content}`);
});

test('preview and edit verify a uniquely anchored indentation block larger than the repeat budget', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-edit-large-indent-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const oldText = ['anchor', ...Array.from({ length: 99_999 }, () => 'x'), 'end'].join('\n');
  const original = `  ${oldText.replaceAll('\n', '\n  ')}\n`;
  await writeFile(join(root, 'notes.txt'), original);
  const tools = await LocalWorkspaceTools.create({ workspaces: [{ id: 'primary', root, writable: true }] });
  const request = { protocolVersion: 1 as const, workspaceId: 'primary', path: 'notes.txt',
    matching: 'tolerant' as const, oldText, newText: 'changed' };
  const previewRequest = { ...request, operation: 'preview_edit' as const };
  const preview = await tools.execute(previewRequest);
  if (preview.operation !== 'preview_edit') assert.fail('expected preview result');
  assert.equal(preview.content, '  changed\n');
  assert.equal(isWorkspaceToolResult(previewRequest, preview), true);
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), original);
  const editRequest = { ...request, operation: 'edit_file' as const, expectedBaseSha256: preview.baseSha256 };
  const edited = await tools.execute(editRequest);
  assert.equal(isWorkspaceToolResult(editRequest, edited), true);
  assert.deepEqual(edited.operation === 'edit_file' && edited.matches,
    [{ strategy: 'indentation-flexible', occurrences: 1 }]);
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), preview.content);
});

test('tolerant previews and edits reject missing source boundary newlines without changing the file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-edit-missing-newline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = 'foo   bar';
  await writeFile(join(root, 'notes.txt'), original);
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  for (const operation of ['preview_edit', 'edit_file'] as const) {
    await assert.rejects(tools.execute({
      protocolVersion: 1, operation, workspaceId: 'primary', path: 'notes.txt',
      matching: 'tolerant', oldText: 'foo bar\r\n', newText: 'baz qux\n',
    }), (error: unknown) => error instanceof WorkspaceToolError && error.code === 'EDIT_CONFLICT');
    assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), original);
  }
});

test('tolerant previews and edits reject boundary removal outside the token match', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-edit-remove-newline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = 'foo   bar\r\nnext';
  await writeFile(join(root, 'notes.txt'), original);
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  for (const operation of ['preview_edit', 'edit_file'] as const) {
    await assert.rejects(tools.execute({
      protocolVersion: 1, operation, workspaceId: 'primary', path: 'notes.txt',
      matching: 'tolerant', oldText: 'foo bar\r\n', newText: 'baz qux',
    }), (error: unknown) => error instanceof WorkspaceToolError && error.code === 'EDIT_CONFLICT');
    assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), original);
  }
});

test('tolerant previews and edits refuse partial tokens without changing the file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-edit-boundary-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = 'prereturn   value;\n';
  await writeFile(join(root, 'notes.txt'), original);
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  for (const operation of ['preview_edit', 'edit_file'] as const) {
    await assert.rejects(tools.execute({
      protocolVersion: 1, operation, workspaceId: 'primary', path: 'notes.txt',
      matching: 'tolerant', oldText: 'return value;', newText: 'return changed;',
    }), (error: unknown) => error instanceof WorkspaceToolError && error.code === 'EDIT_CONFLICT');
    assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), original);
  }
});

test('large whitespace-only differences work for preview and edit_file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-edit-large-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const oldText = `head ${'part '.repeat(16_000)}tail`;
  const original = `before ${oldText.replace(/ /g, '\t')} after`;
  await writeFile(join(root, 'notes.txt'), original);
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  const base = { protocolVersion: 1 as const, workspaceId: 'primary', path: 'notes.txt',
    matching: 'tolerant' as const, oldText, newText: 'result' };
  const preview = await tools.execute({ ...base, operation: 'preview_edit' });
  assert.equal(preview.operation === 'preview_edit' && preview.content, 'before result after');
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), original);
  const edited = await tools.execute({ ...base, operation: 'edit_file' });
  assert.equal(edited.operation === 'edit_file' && edited.matches?.[0]?.strategy, 'whitespace-normalized');
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), 'before result after');
});

test('large replaceAll previews and edits return bounded content and accurate match counts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-edit-stream-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = 'x'.repeat(256 * 1024);
  await writeFile(join(root, 'notes.txt'), original);
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  const request = { protocolVersion: 1 as const, workspaceId: 'primary', path: 'notes.txt',
    edits: [{ oldText: 'x', newText: 'y', replaceAll: true }] };
  const previewRequest = { ...request, operation: 'preview_edit' as const };
  const preview = await tools.execute(previewRequest);
  if (preview.operation !== 'preview_edit') assert.fail('expected preview result');
  assert.equal(preview.content, 'y'.repeat(original.length));
  assert.equal(preview.bytesWritten, original.length);
  assert.deepEqual(preview.matches, [{ strategy: 'exact', occurrences: original.length }]);
  assert.equal(isWorkspaceToolResult(previewRequest, preview), true);
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), original);
  const editRequest = { ...request, operation: 'edit_file' as const,
    expectedBaseSha256: preview.baseSha256 };
  const edited = await tools.execute(editRequest);
  assert.equal(edited.operation === 'edit_file' && edited.bytesWritten, original.length);
  assert.deepEqual(edited.operation === 'edit_file' && edited.matches, preview.matches);
  assert.equal(isWorkspaceToolResult(editRequest, edited), true);
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), preview.content);
});

test('oversized replaceAll previews and edits fail before writing the source file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-edit-limit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = 'x'.repeat(10_000);
  await writeFile(join(root, 'notes.txt'), original);
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  for (const operation of ['preview_edit', 'edit_file'] as const) {
    await assert.rejects(tools.execute({
      protocolVersion: 1,
      operation,
      workspaceId: 'primary',
      path: 'notes.txt',
      edits: [{ oldText: 'x', newText: 'y'.repeat(100_000), replaceAll: true }],
    }), (error: unknown) => error instanceof WorkspaceToolError &&
      error.code === 'WRITE_LIMIT_EXCEEDED' && !error.mutationMayHaveCommitted);
    assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), original);
  }
});

test('writes reject symlink targets and symlinked parent directories', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'root');
  await mkdir(root);
  await writeFile(join(parent, 'outside.txt'), 'outside');
  await symlink(join(parent, 'outside.txt'), join(root, 'link.txt'));
  await mkdir(join(root, 'real-directory'));
  await symlink(join(root, 'real-directory'), join(root, 'directory-link'));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });

  for (const path of [
    'link.txt',
    'directory-link/notes.txt',
    'directory-link/missing/notes.txt',
  ]) {
    await assert.rejects(
      tools.execute({
        protocolVersion: 1,
        operation: 'write_file',
        workspaceId: 'primary',
        path,
        content: 'blocked',
      }),
      (error: unknown) =>
        error instanceof WorkspaceToolError && error.code === 'INVALID_PATH',
    );
  }
  assert.equal(await readFile(join(parent, 'outside.txt'), 'utf8'), 'outside');
  assert.deepEqual(await readdir(join(root, 'real-directory')), []);
});

async function heldRootTools(root: string): Promise<LocalWorkspaceTools> {
  return LocalWorkspaceTools.create({
    workspaces: [
      { id: 'primary', root, identity: await captureWorkspaceRootIdentity(root), writable: true },
    ],
  });
}

test('writes create missing parent directories inside a held workspace root', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'librechat-code-workspace-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  const tools = await heldRootTools(root);

  for (const [path, overwrite] of [
    ['src/feature/deep/new.ts', undefined],
    ['fresh/created.ts', false],
  ] as const) {
    const result = await tools.execute({
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path,
      content: 'export {};\n',
      ...(overwrite === undefined ? {} : { overwrite }),
    });
    assert.deepEqual(result, {
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path,
      created: true,
      bytesWritten: 11,
    });
    assert.equal(await readFile(join(root, ...path.split('/')), 'utf8'), 'export {};\n');
  }
  assert.equal((await stat(join(root, 'src', 'feature', 'deep'))).isDirectory(), true);
});

/** A root registered by path alone, as `--worker-dir`, `--workspace` and `--environment` do. */
async function pathnameRootTools(root: string): Promise<LocalWorkspaceTools> {
  return LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
}

for (const [kind, createTools] of [
  ['held', heldRootTools],
  ['pathname-only', pathnameRootTools],
] as const) {
  test(`parent creation never follows symlinks, crosses files, or leaves a ${kind} workspace`, async (t) => {
    const parent = await realpath(
      await mkdtemp(join(tmpdir(), 'librechat-code-workspace-parent-')),
    );
    t.after(() => rm(parent, { recursive: true, force: true }));
    const root = join(parent, 'root');
    const outside = join(parent, 'outside');
    await mkdir(join(root, 'src'), { recursive: true });
    await mkdir(outside);
    await writeFile(join(root, 'file.txt'), 'file');
    await symlink(outside, join(root, 'linked-outside'));
    await symlink(join(root, 'src'), join(root, 'alias'));
    await symlink(join(parent, 'missing-target'), join(root, 'dangling'));
    const tools = await createTools(root);

    for (const [path, code] of [
      ['linked-outside/new/notes.txt', 'INVALID_PATH'],
      ['alias/new/notes.txt', 'INVALID_PATH'],
      ['dangling/new/notes.txt', 'INVALID_PATH'],
      ['file.txt/new/notes.txt', 'INVALID_PATH'],
      ['../outside/new/notes.txt', 'INVALID_REQUEST'],
      ['new/../../outside/notes.txt', 'INVALID_REQUEST'],
    ] as const) {
      await assert.rejects(
        tools.execute({
          protocolVersion: 1,
          operation: 'write_file',
          workspaceId: 'primary',
          path,
          content: 'blocked',
        }),
        (error: unknown) =>
          error instanceof WorkspaceToolError &&
          error.code === code &&
          !error.mutationMayHaveCommitted,
        path,
      );
    }
    assert.deepEqual(await readdir(outside), []);
    assert.deepEqual(await readdir(join(root, 'src')), []);
    assert.deepEqual((await readdir(root)).sort(), [
      'alias',
      'dangling',
      'file.txt',
      'linked-outside',
      'src',
    ]);
    await assert.rejects(stat(join(parent, 'missing-target')));
  });
}

test('a write finishes once it has created parents, even if cancelled', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'librechat-code-workspace-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = await heldRootTools(root);
  /** Reports cancellation as soon as the parents exist. */
  const signal = {
    get aborted() {
      return existsSync(join(root, 'fresh', 'nested'));
    },
  } as AbortSignal;

  const result = await tools.execute(
    {
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path: 'fresh/nested/file.txt',
      content: 'installed',
    },
    signal,
  );

  assert.equal(result.operation === 'write_file' && result.created, true);
  assert.equal(await readFile(join(root, 'fresh', 'nested', 'file.txt'), 'utf8'), 'installed');
});

test('a write cancelled before creating parents leaves the workspace unchanged', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'librechat-code-workspace-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = await heldRootTools(root);
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    tools.execute(
      {
        protocolVersion: 1,
        operation: 'write_file',
        workspaceId: 'primary',
        path: 'fresh/nested/file.txt',
        content: 'never installed',
      },
      controller.signal,
    ),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.code === 'EXECUTION_ABORTED' &&
      !error.mutationMayHaveCommitted,
  );
  assert.deepEqual(await readdir(root), []);
});

test('a pathname-only workspace root creates missing parents like a held root', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'librechat-code-workspace-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = await pathnameRootTools(root);

  for (const [path, overwrite] of [
    ['.librechat/attachments/.gitignore', false],
    ['missing/deep/notes.txt', undefined],
  ] as const) {
    const result = await tools.execute({
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path,
      content: '*\n',
      ...(overwrite === undefined ? {} : { overwrite }),
    });
    assert.deepEqual(result, {
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path,
      created: true,
      bytesWritten: 2,
    });
    assert.equal(await readFile(join(root, ...path.split('/')), 'utf8'), '*\n');
  }
  assert.equal((await stat(join(root, '.librechat', 'attachments'))).isDirectory(), true);

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path: '.librechat/attachments/.gitignore',
      content: '!keep\n',
      overwrite: false,
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.code === 'EDIT_CONFLICT' &&
      !error.mutationMayHaveCommitted,
    'a create never replaces a file in a folder it just created',
  );
  assert.equal(await readFile(join(root, '.librechat', 'attachments', '.gitignore'), 'utf8'), '*\n');
});

test('a pathname-only root that has been replaced by a symlink creates nothing', async (t) => {
  const parent = await realpath(
    await mkdtemp(join(tmpdir(), 'librechat-code-workspace-parent-')),
  );
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'root');
  const elsewhere = join(parent, 'elsewhere');
  await mkdir(root);
  await mkdir(elsewhere);
  const tools = await pathnameRootTools(root);
  await rm(root, { recursive: true });
  await symlink(elsewhere, root);

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path: 'missing/notes.txt',
      content: 'blocked',
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.code === 'INVALID_PATH' &&
      !error.mutationMayHaveCommitted,
  );
  assert.deepEqual(await readdir(elsewhere), []);
});

test('a missing workspace path is NOT_FOUND only when reached through the workspace', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-parent-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'root');
  const outside = join(parent, 'outside');
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(outside);
  await writeFile(join(root, 'file.txt'), 'file');
  await symlink(join(root, 'src'), join(root, 'alias'));
  await symlink(outside, join(root, 'linked-outside'));
  await symlink(join(parent, 'missing-target'), join(root, 'dangling'));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  const edits = [{ oldText: 'a', newText: 'b' }];
  const requests = (path: string): WorkspaceToolRequest[] => [
    { protocolVersion: 1, operation: 'read_file', workspaceId: 'primary', path },
    { protocolVersion: 1, operation: 'edit_file', workspaceId: 'primary', path, edits },
    { protocolVersion: 1, operation: 'preview_edit', workspaceId: 'primary', path, edits },
    { protocolVersion: 1, operation: 'search_text', workspaceId: 'primary', query: 'x', path },
    { protocolVersion: 1, operation: 'list_files', workspaceId: 'primary', path },
  ];

  for (const [path, code] of [
    ['missing.log', 'NOT_FOUND'],
    ['src/missing.ts', 'NOT_FOUND'],
    ['not-yet/created/output.log', 'NOT_FOUND'],
    ['alias/missing.ts', 'INVALID_PATH'],
    ['linked-outside/missing.txt', 'INVALID_PATH'],
    ['dangling', 'INVALID_PATH'],
    ['file.txt/missing.txt', 'INVALID_PATH'],
  ] as const) {
    for (const request of requests(path)) {
      await assert.rejects(
        tools.execute(request),
        (error: unknown) => {
          assert.ok(error instanceof WorkspaceToolError);
          assert.equal(error.code, code, `${request.operation} ${path}`);
          assert.equal(error.message.includes(parent), false);
          if (code === 'NOT_FOUND') {
            assert.equal(error.message, 'Workspace path does not exist');
          }
          return true;
        },
      );
    }
  }
  for (const path of ['../outside/missing.txt', 'src/../../outside/missing.txt']) {
    for (const request of requests(path)) {
      await assert.rejects(
        tools.execute(request),
        (error: unknown) =>
          error instanceof WorkspaceToolError &&
          (error.code === 'INVALID_REQUEST' || error.code === 'INVALID_PATH'),
        `${request.operation} ${path}`,
      );
    }
  }
});

test('workspace mutations preserve existing file permissions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'notes.txt');
  await writeFile(target, 'before');
  await chmod(target, 0o664);
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });

  await tools.execute({
    protocolVersion: 1,
    operation: 'write_file',
    workspaceId: 'primary',
    path: 'notes.txt',
    content: 'after',
  });

  assert.equal((await stat(target)).mode & 0o777, 0o664);
});

test('workspace mutations preserve existing file ownership', async (t) => {
  if (
    process.platform === 'win32' ||
    process.getuid == null ||
    process.getgid == null ||
    process.getgroups == null
  ) {
    t.skip('POSIX ownership is unavailable');
    return;
  }
  const alternateGroup = process
    .getgroups()
    .find((group) => group !== process.getgid?.());
  if (alternateGroup == null) {
    t.skip('No alternate group is available');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'notes.txt');
  await writeFile(target, 'before');
  try {
    await chown(target, process.getuid(), alternateGroup);
  } catch {
    t.skip('The current user cannot assign an alternate group');
    return;
  }
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });

  await tools.execute({
    protocolVersion: 1,
    operation: 'write_file',
    workspaceId: 'primary',
    path: 'notes.txt',
    content: 'after',
  });

  const metadata = await stat(target);
  assert.equal(metadata.uid, process.getuid());
  assert.equal(metadata.gid, alternateGroup);
});

test('workspace edits revalidate source after restoring temporary metadata', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX temporary-file mode observation is unavailable');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'notes.txt');
  const original = `before-${'x'.repeat(512 * 1024)}`;
  await writeFile(target, original);
  await chmod(target, 0o664);
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });

  const probe = await open(target, 'r');
  const fileHandlePrototype = Object.getPrototypeOf(probe) as {
    chmod(mode: number): Promise<void>;
  };
  await probe.close();
  const originalChmod = fileHandlePrototype.chmod;
  t.mock.method(fileHandlePrototype, 'chmod', async function (
    this: FileHandle,
    mode: number,
  ) {
    await originalChmod.call(this, mode);
    await writeFile(target, 'concurrent update');
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'edit_file',
      workspaceId: 'primary',
      path: 'notes.txt',
      oldText: 'before',
      newText: 'after',
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError && error.code === 'EDIT_CONFLICT',
  );
  assert.equal(await readFile(target, 'utf8'), 'concurrent update');
});

test('workspace edits honor cancellation immediately before atomic replacement', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'notes.txt');
  await writeFile(target, 'before');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  const controller = new AbortController();
  const probe = await open(target, 'r');
  const fileHandlePrototype = Object.getPrototypeOf(probe) as {
    sync(): Promise<void>;
  };
  await probe.close();
  const originalSync = fileHandlePrototype.sync;
  let syncCalls = 0;
  t.mock.method(fileHandlePrototype, 'sync', async function (this: FileHandle) {
    await originalSync.call(this);
    syncCalls += 1;
    if (syncCalls === 1) controller.abort();
  });

  await assert.rejects(
    tools.execute(
      {
        protocolVersion: 1,
        operation: 'edit_file',
        workspaceId: 'primary',
        path: 'notes.txt',
        oldText: 'before',
        newText: 'after',
      },
      controller.signal,
    ),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.code === 'EXECUTION_ABORTED',
  );
  assert.equal(await readFile(target, 'utf8'), 'before');
});

test('workspace mutations accept filesystem-equivalent directory casing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'MixedCase'));
  try {
    await realpath(join(root, 'mixedcase'));
  } catch {
    t.skip('The test filesystem is case-sensitive');
    return;
  }
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });

  await tools.execute({
    protocolVersion: 1,
    operation: 'write_file',
    workspaceId: 'primary',
    path: 'mixedcase/notes.txt',
    content: 'written',
  });

  assert.equal(
    await readFile(join(root, 'MixedCase', 'notes.txt'), 'utf8'),
    'written',
  );
});

test('workspace mutations classify operational write failures as unavailable', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX directory permissions are unavailable');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  const locked = join(root, 'locked');
  await mkdir(locked);
  await writeFile(join(locked, 'notes.txt'), 'before');
  await chmod(locked, 0o000);
  try {
    await assert.rejects(
      tools.execute({
        protocolVersion: 1,
        operation: 'write_file',
        workspaceId: 'primary',
        path: 'locked/notes.txt',
        content: 'blocked',
      }),
      (error: unknown) =>
        error instanceof WorkspaceToolError &&
        error.code === 'WRITE_UNAVAILABLE',
    );
    await assert.rejects(
      tools.execute({
        protocolVersion: 1,
        operation: 'edit_file',
        workspaceId: 'primary',
        path: 'locked/notes.txt',
        oldText: 'before',
        newText: 'after',
      }),
      (error: unknown) =>
        error instanceof WorkspaceToolError &&
        error.code === 'WRITE_UNAVAILABLE',
    );
  } finally {
    await chmod(locked, 0o700);
  }
});

test('workspace edits bound descriptor reads to the write limit', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'large.txt'), 'x'.repeat(1024 * 1024 + 1));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root, writable: true }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'edit_file',
      workspaceId: 'primary',
      path: 'large.txt',
      oldText: 'x',
      newText: 'y',
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.code === 'WRITE_LIMIT_EXCEEDED',
  );
});

test('rejects unbounded file read parameters before reading the file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'notes.txt'), 'safe');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'notes.txt',
      startLine: 0,
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError && error.code === 'INVALID_REQUEST',
  );
  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'notes.txt',
      maxLines: 501,
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError && error.code === 'INVALID_REQUEST',
  );
});

test('bounds bytes read from a workspace file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'large.txt'), Buffer.alloc(1024 * 1024 + 1, 'a'));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'large.txt',
    }),
    /workspace file exceeds read limit/i,
  );
});

test('bounds workspace reads after UTF-16 decoding', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const utf16 = Buffer.from('\u4e00'.repeat(400_000), 'utf16le');
  await writeFile(
    join(root, 'large-utf16.txt'),
    Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]),
  );
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'large-utf16.txt',
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.code === 'READ_LIMIT_EXCEEDED',
  );
});

test('rejects ambiguous workspace registrations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  await assert.rejects(
    LocalWorkspaceTools.create({
      workspaces: [
        { id: 'primary', root },
        { id: 'primary', root },
      ],
    }),
    /invalid workspace registration/i,
  );
  await assert.rejects(
    LocalWorkspaceTools.create({
      workspaces: [{ id: 'primary', name: '', root }],
    }),
    /invalid workspace registration/i,
  );
});

test('rejects unsupported workspace tool protocol versions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });

  await assert.rejects(
    tools.execute({
      protocolVersion: 2,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'notes.txt',
    } as never),
    /invalid workspace tool request/i,
  );
});

test('does not start workspace I/O after its execution is aborted', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'notes.txt'), 'needle');
  const tools = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    tools.execute(
      {
        protocolVersion: 1,
        operation: 'search_text',
        workspaceId: 'primary',
        query: 'needle',
      },
      controller.signal,
    ),
    /workspace tool execution aborted/i,
  );
});

test('validates workspace results against the originating request', () => {
  const request = {
    protocolVersion: 1 as const,
    operation: 'read_file' as const,
    workspaceId: 'primary',
    path: 'README.md',
  };
  const result = {
    protocolVersion: 1 as const,
    operation: 'read_file' as const,
    workspaceId: 'primary',
    path: 'README.md',
    content: '# LibreChat',
    startLine: 1,
    endLine: 1,
    truncated: false,
  };

  assert.equal(isWorkspaceToolResult(request, result), true);
  assert.equal(
    isWorkspaceToolResult(request, { ...result, path: '/Users/operator/key' }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      root: '/Users/operator/private',
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      truncated: true,
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      content: '',
      endLine: 0,
      truncated: true,
      nextStartLine: 1,
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      nextStartLine: 2,
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(
      { ...request, maxLines: 1 },
      { ...result, content: 'first\nsecond' },
    ),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      matches: [
        { path: 'src/index.ts', line: 1, column: 1, text: 'unrelated' },
      ],
    }),
    false,
  );
});

test('validates search result paths against the requested scope', () => {
  const request = {
    protocolVersion: 1 as const,
    operation: 'search_text' as const,
    workspaceId: 'primary',
    query: 'needle',
    path: './src',
  };
  const result = {
    protocolVersion: 1 as const,
    operation: 'search_text' as const,
    workspaceId: 'primary',
    matches: [
      { path: 'src/index.ts', line: 1, column: 1, text: 'needle' },
    ],
    truncated: false,
  };

  assert.equal(isWorkspaceToolResult(request, result), true);
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      matches: [
        { path: 'src-old/index.ts', line: 1, column: 1, text: 'needle' },
      ],
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      matches: [
        { path: 'secrets.env', line: 1, column: 1, text: 'needle' },
      ],
    }),
    false,
  );
});

test('composes sandboxed commands without exposing them on unconfigured workspaces', async (t) => {
  const first = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  const second = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => Promise.all([
    rm(first, { recursive: true, force: true }),
    rm(second, { recursive: true, force: true }),
  ]));
  await writeFile(join(first, 'README.md'), 'first');
  const local = await LocalWorkspaceTools.create({
    workspaces: [
      { id: 'sandboxed', root: first, writable: true },
      { id: 'read-only', root: second },
    ],
  });
  const requests: object[] = [];
  const tools = new SandboxWorkspaceTools({
    workspaceTools: local,
    commandWorkspaces: ['sandboxed'],
    commandSandbox: {
      mutationFailuresAreAtomic: true,
      async execute(request) {
        requests.push(request);
        return {
          protocolVersion: 1,
          operation: 'execute_command',
          workspaceId: request.workspaceId,
          exitCode: 0,
          stdout: 'ok\n',
          stderr: '',
          truncated: false,
          timedOut: false,
        };
      },
    },
  });

  assert.equal(tools.mutationFailuresAreAtomic, true);
  assert.deepEqual(tools.capabilities.operations, [
    'read_file',
    'search_text',
    'list_files',
    'write_file',
    'preview_edit',
    'edit_file',
    'execute_command',
  ]);
  assert.deepEqual(tools.capabilities.writeFileModes, ['replace', 'create']);
  assert.deepEqual(tools.capabilities.editFileModes, ['single', 'batch']);
  assert.deepEqual(tools.capabilities.editFileFeatures, [
    'expected_base_sha256',
    'tolerant_match',
    'replace_all',
  ]);
  assert.deepEqual(tools.capabilities.listFileFeatures, ['after_path']);
  assert.deepEqual(
    tools.capabilities.workspaces.find(({ id }) => id === 'sandboxed')?.operations,
    tools.capabilities.operations,
  );
  assert.deepEqual(
    tools.capabilities.workspaces.find(({ id }) => id === 'read-only')?.operations,
    ['read_file', 'search_text', 'list_files'],
  );
  const command = {
    protocolVersion: 1 as const,
    operation: 'execute_command' as const,
    workspaceId: 'sandboxed',
    command: 'pwd',
  };
  assert.deepEqual(await tools.execute(command), {
    protocolVersion: 1,
    operation: 'execute_command',
    workspaceId: 'sandboxed',
    exitCode: 0,
    stdout: 'ok\n',
    stderr: '',
    truncated: false,
    timedOut: false,
  });
  assert.deepEqual(requests, [command]);
  assert.equal(
    (await tools.execute({
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'sandboxed',
      path: 'README.md',
    })).operation,
    'read_file',
  );
  await assert.rejects(
    tools.execute({ ...command, workspaceId: 'read-only' }),
    (error: unknown) =>
      error instanceof WorkspaceToolError && error.code === 'COMMAND_DISABLED',
  );
});

test('fails closed on invalid or failed sandbox command results', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const local = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });
  const request = {
    protocolVersion: 1 as const,
    operation: 'execute_command' as const,
    workspaceId: 'primary',
    command: 'pwd',
  };
  for (const execute of [
    async () => ({ ...request, exitCode: 0, stdout: 'ok', stderr: '' }),
    async () => { throw new Error('container details'); },
    async () => { throw new WorkspaceToolError('untrusted clean claim', 'COMMAND_UNAVAILABLE', false, false,
      { stage: 'command_wrapping', reason: 'wrapping_failed' }); },
  ]) {
    const tools = new SandboxWorkspaceTools({
      workspaceTools: local,
      commandWorkspaces: ['primary'],
      commandSandbox: { execute },
    });
    await assert.rejects(
      tools.execute(request),
      (error: unknown) =>
        error instanceof WorkspaceToolError &&
        error.code === 'COMMAND_UNAVAILABLE' &&
        error.mutationMayHaveCommitted === true &&
        (error.message !== 'untrusted clean claim' || error.commandDiagnostic?.stage === 'command_wrapping') &&
        !error.message.includes('container details'),
    );
    assert.equal(tools.mutationFailuresAreAtomic, undefined);
  }
});

test('rejects empty, duplicate, and unknown sandbox workspace registration', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const local = await LocalWorkspaceTools.create({
    workspaces: [{ id: 'primary', root }],
  });
  for (const commandWorkspaces of [[], ['primary', 'primary'], ['unknown']]) {
    assert.throws(
      () => new SandboxWorkspaceTools({
        workspaceTools: local,
        commandWorkspaces,
        commandSandbox: { async execute() { return {}; } },
      }),
      (error: unknown) =>
        error instanceof WorkspaceToolError && error.code === 'REGISTRATION_INVALID',
    );
  }
});


test('validates sandbox workspace requests before either executor is invoked', async () => {
  const commands: WorkspaceToolRequest[] = [];
  const delegated: WorkspaceToolRequest[] = [];
  const tools = new SandboxWorkspaceTools({
    workspaceTools: {
      capabilities: {
        protocolVersion: 1,
        operations: ['read_file'],
        workspaces: [{ id: 'primary' }],
      },
      async execute(request) {
        delegated.push(request);
        throw new Error('Unexpected delegation');
      },
    },
    commandWorkspaces: ['primary'],
    commandSandbox: {
      async execute(request) {
        commands.push(request);
        return {
          protocolVersion: 1,
          operation: 'execute_command',
          workspaceId: request.workspaceId,
          exitCode: 0,
          stdout: '',
          stderr: '',
          truncated: false,
          timedOut: false,
        };
      },
    },
  });
  const command = {
    protocolVersion: 1 as const,
    operation: 'execute_command' as const,
    workspaceId: 'primary',
    command: 'pwd',
  };
  const malformed: unknown[] = [
    null, undefined, [], 'execute_command', {},
    { ...command, protocolVersion: 2 },
    { ...command, workspaceId: '' },
    { ...command, operation: 'unknown' },
    { ...command, command: undefined },
    { ...command, command: 123 },
    { ...command, command: '   ' },
    { ...command, command: 'echo\0secret' },
    { ...command, command: '\ud800' },
    { ...command, command: 'a'.repeat(BRIDGE_WORKSPACE_COMMAND_MAX_BYTES + 1) },
    { ...command, command: 'é'.repeat(BRIDGE_WORKSPACE_COMMAND_MAX_BYTES / 2 + 1) },
    { ...command, cwd: '../outside' },
    { ...command, cwd: '/tmp' },
    { ...command, env: { UNSAFE: 'value' } },
    { protocolVersion: 1, operation: 'read_file', workspaceId: 'primary', path: '../outside' },
  ];
  for (const [field, maximum] of [
    ['timeoutMs', BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS],
    ['maxOutputBytes', BRIDGE_WORKSPACE_COMMAND_MAX_OUTPUT_BYTES],
  ] as const) {
    for (const value of [0, -1, 1.5, NaN, Infinity, '1', null, maximum + 1]) {
      malformed.push({ ...command, [field]: value });
    }
  }
  for (const request of malformed) {
    await assert.rejects(
      tools.execute(request as WorkspaceToolRequest),
      (error: unknown) =>
        error instanceof WorkspaceToolError &&
        error.code === 'INVALID_REQUEST' &&
        error.mutationMayHaveCommitted === false,
    );
    assert.deepEqual(commands, []);
    assert.deepEqual(delegated, []);
  }
  for (const request of [
    command,
    { ...command, timeoutMs: 1, maxOutputBytes: 1 },
    {
      ...command,
      command: 'é'.repeat(BRIDGE_WORKSPACE_COMMAND_MAX_BYTES / 2),
      cwd: 'src',
      timeoutMs: BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS,
      maxOutputBytes: BRIDGE_WORKSPACE_COMMAND_MAX_OUTPUT_BYTES,
    },
  ]) {
    await tools.execute(request);
    assert.equal(commands.at(-1), request);
  }
  assert.equal(commands.length, 3);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    tools.execute(command, controller.signal),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.code === 'EXECUTION_ABORTED' &&
      error.mutationMayHaveCommitted === false,
  );
  assert.equal(commands.length, 3);
  assert.deepEqual(delegated, []);
});
