import assert from 'node:assert/strict';
import childProcess, { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, renameSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import type { TestContext } from 'node:test';

import { WorkspaceRootAccess, WorkspaceRootAccessError } from './root-access.js';
import { LocalWorkspaceTools, SandboxWorkspaceTools, WorkspaceToolError } from './workspace.js';

import type { WorkspaceToolRequest } from './protocol.js';

const base = { protocolVersion: 1, workspaceId: 'primary' } as const;
const execFileAsync = promisify(execFile);

/** Runs in a process of its own, so a request that waits ends at the timeout. */
const namedPipe = `
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { LocalWorkspaceTools } from ${JSON.stringify(new URL('./workspace.js', import.meta.url).href)};
import { captureWorkspaceRootIdentity } from ${JSON.stringify(
  new URL('./root-identity.js', import.meta.url).href,
)};
const [root, selected] = process.argv.slice(1);
execFileSync('mkfifo', [join(root, 'pipe')]);
const tools = await LocalWorkspaceTools.create({ workspaces: [{
  id: 'primary', root,
  ...(selected === 'true' ? { identity: await captureWorkspaceRootIdentity(root) } : {}),
}] });
const base = { protocolVersion: 1, workspaceId: 'primary' };
const code = (request) => tools.execute({ ...base, ...request }).then(() => 'OK', (error) => error.code);
const list = await tools.execute({ ...base, operation: 'list_files', path: 'pipe' });
process.stdout.write(JSON.stringify({
  paths: list.paths,
  read: await code({ operation: 'read_file', path: 'pipe' }),
  below: await code({ operation: 'read_file', path: 'pipe/note.txt' }),
}));
`;

/** A root registered by path alone, as `--worker-dir` and `--workspace` register it. */
async function pathnameRoot(t: TestContext): Promise<{ parent: string; root: string }> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'librechat-code-roots-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'root');
  await mkdir(root);
  return { parent, root };
}

function pathnameTools(root: string): Promise<LocalWorkspaceTools> {
  return LocalWorkspaceTools.create({ workspaces: [{ id: 'primary', root, writable: true }] });
}

/** Counts the root descriptors that requests take. */
function countHolds(t: TestContext): { readonly count: number } {
  let count = 0;
  const open = WorkspaceRootAccess.open;
  t.mock.method(WorkspaceRootAccess, 'open', (...args: Parameters<typeof open>) => {
    count += 1;
    return open.apply(WorkspaceRootAccess, args);
  });
  return { get count() { return count; } };
}

const refused = (error: unknown): boolean =>
  error instanceof WorkspaceToolError &&
  error.code === 'INVALID_PATH' &&
  !error.mutationMayHaveCommitted;

test('every file operation on a pathname-only root runs under one held descriptor', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Roots are held by descriptor on POSIX hosts only');
    return;
  }
  const { root } = await pathnameRoot(t);
  await writeFile(join(root, 'notes.txt'), 'alpha\n');
  const bytes = Buffer.from('imported\n');
  const tools = await LocalWorkspaceTools.create({
    importer: {
      maxBytes: 1024,
      availableBytes: async () => Number.MAX_SAFE_INTEGER,
      open: async () => (async function* () { yield bytes; })(),
    },
    workspaces: [{ id: 'primary', root, writable: true }],
  });
  assert.deepEqual(tools.unheldWorkspaces, []);
  const holds = countHolds(t);
  const launched: string[][] = [];
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof spawn>) => {
    launched.push([args[0], ...args[1]]);
    return spawn(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const edits = [{ oldText: 'alpha', newText: 'gamma' }];
  const requests = [
    { ...base, operation: 'read_file', path: 'notes.txt' },
    { ...base, operation: 'write_file', path: 'written.txt', content: 'beta\n' },
    { ...base, operation: 'write_file', path: 'missing/parent/written.txt', content: 'beta\n' },
    { ...base, operation: 'preview_edit', path: 'notes.txt', edits },
    { ...base, operation: 'edit_file', path: 'notes.txt', edits },
    { ...base, operation: 'list_files', path: '.', maxResults: 10 },
    { ...base, operation: 'search_text', query: 'gamma', maxResults: 10 },
    {
      ...base,
      operation: 'import_file',
      path: 'uploads/upload.bin',
      source: { storage_session_id: 'session-handle', id: 'object-handle' },
      bytes: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      egressGrant: 'ceg1.grant-for-one-object',
    },
  ] as WorkspaceToolRequest[];
  for (const request of requests) {
    const before = holds.count;
    await tools.execute(request);
    assert.equal(holds.count - before, 1, request.operation);
  }
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), 'gamma\n');
  assert.equal(await readFile(join(root, 'uploads', 'upload.bin'), 'utf8'), 'imported\n');

  /** Listing and search start `rg` in the held directory through the worker's bootstrap. */
  assert.equal(launched.length, 2);
  for (const [command, ...args] of launched) {
    assert.equal(command, process.execPath);
    assert.ok(args.some((arg) => arg.endsWith('root-exec.js')));
    assert.ok(args.includes('rg'));
  }
});

test('commands on a pathname-only root reach the command sandbox unchanged', async (t) => {
  const { root } = await pathnameRoot(t);
  const local = await pathnameTools(root);
  const holds = countHolds(t);
  const received: object[] = [];
  const tools = new SandboxWorkspaceTools({
    workspaceTools: local,
    commandWorkspaces: ['primary'],
    commandSandbox: {
      async execute(request) {
        received.push(request);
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
  const request = { ...base, operation: 'execute_command', command: 'true' } as const;

  const result = await tools.execute(request);
  assert.equal('stdout' in result && result.stdout, 'ok\n');
  assert.deepEqual(received, [request]);
  assert.equal(holds.count, 0);
});

test('a pathname-only root that cannot be held refuses the request', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Roots are held by descriptor on POSIX hosts only');
    return;
  }
  const { parent, root } = await pathnameRoot(t);
  const elsewhere = join(parent, 'elsewhere');
  await mkdir(elsewhere);
  await writeFile(join(root, 'notes.txt'), 'inside\n');
  await writeFile(join(elsewhere, 'notes.txt'), 'elsewhere\n');
  const tools = await pathnameTools(root);
  const requests = [
    { ...base, operation: 'read_file', path: 'notes.txt' },
    { ...base, operation: 'write_file', path: 'written.txt', content: 'beta\n' },
    { ...base, operation: 'edit_file', path: 'notes.txt', edits: [{ oldText: 'inside', newText: 'edited' }] },
    { ...base, operation: 'list_files', path: '.', maxResults: 10 },
    { ...base, operation: 'search_text', query: 'inside', maxResults: 10 },
  ] as WorkspaceToolRequest[];

  /** The descriptor cannot be opened, as when the process has none left. */
  const unavailable = t.mock.method(WorkspaceRootAccess, 'open', async () => {
    throw new WorkspaceRootAccessError('Selected project root access is unavailable');
  });
  for (const request of requests) await assert.rejects(tools.execute(request), refused, request.operation);
  unavailable.mock.restore();
  assert.deepEqual(await readdir(root), ['notes.txt']);
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), 'inside\n');

  /** The path is a link to another folder. */
  await rm(root, { recursive: true });
  await symlink(elsewhere, root);
  for (const request of requests) await assert.rejects(tools.execute(request), refused, request.operation);
  assert.deepEqual(await readdir(elsewhere), ['notes.txt']);
  assert.equal(await readFile(join(elsewhere, 'notes.txt'), 'utf8'), 'elsewhere\n');

  /** Nothing is at the path. */
  await rm(root);
  for (const request of requests) await assert.rejects(tools.execute(request), refused, request.operation);

  /** A folder the operator puts back at the path is served again. */
  await mkdir(root);
  await writeFile(join(root, 'notes.txt'), 'inside again\n');
  const read = await tools.execute(requests[0]!);
  assert.equal('content' in read && read.content, 'inside again');
});

test('a root this host cannot hold is reported and served by path', async (t) => {
  const { root } = await pathnameRoot(t);
  await writeFile(join(root, 'notes.txt'), 'inside\n');
  const unavailable = t.mock.method(WorkspaceRootAccess, 'open', async () => {
    throw new WorkspaceRootAccessError('Selected project root access is unavailable');
  });
  const tools = await pathnameTools(root);
  unavailable.mock.restore();
  const holds = countHolds(t);

  assert.deepEqual(tools.unheldWorkspaces, ['primary']);
  const read = await tools.execute({ ...base, operation: 'read_file', path: 'notes.txt' });
  assert.equal('content' in read && read.content, 'inside');
  assert.equal(holds.count, 0);
});

for (const selected of [false, true]) {
  test(`a named pipe in a ${selected ? 'selected' : 'pathname-only'} root is answered without waiting for a writer`, async (t) => {
    if (process.platform === 'win32') {
      t.skip('Named pipes are files on POSIX hosts only');
      return;
    }
    const { root } = await pathnameRoot(t);
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', namedPipe, root, String(selected)],
      { timeout: 10_000 },
    );
    assert.deepEqual(JSON.parse(stdout), { paths: [], read: 'INVALID_PATH', below: 'INVALID_PATH' });
  });
}

test('a pathname-only root serves only its own files while its entries are renamed', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Roots are held by descriptor on POSIX hosts only');
    return;
  }
  const { parent, root } = await pathnameRoot(t);
  const outside = join(parent, 'outside');
  await mkdir(join(root, 'folder'));
  await mkdir(outside);
  await writeFile(join(root, 'folder', 'note.txt'), 'inside\n');
  await writeFile(join(outside, 'note.txt'), 'outside\n');
  const tools = await pathnameTools(root);
  /** Renames entries of the root between a directory and a link while requests run. */
  const renamer = childProcess.spawn(
    process.execPath,
    [
      '-e',
      `const { renameSync, symlinkSync } = require('node:fs');
       const { join } = require('node:path');
       const { RENAME_ROOT: root, RENAME_OUTSIDE: outside } = process.env;
       const [live, real, link] = ['folder', 'folder.real', 'folder.link'].map((name) => join(root, name));
       const move = (from, to) => { try { renameSync(from, to); } catch {} };
       symlinkSync(outside, link);
       for (;;) { move(live, real); move(link, live); move(live, link); move(real, live); }`,
    ],
    { env: { ...process.env, RENAME_ROOT: root, RENAME_OUTSIDE: outside }, stdio: 'ignore' },
  );
  const stopped = new Promise<void>((resolve) => renamer.once('close', () => resolve()));

  try {
    const until = Date.now() + 2_000;
    while (Date.now() < until) {
      const read = await tools
        .execute({ ...base, operation: 'read_file', path: 'folder/note.txt' })
        .catch(() => undefined);
      assert.doesNotMatch(JSON.stringify(read ?? null), /outside/);
      await tools
        .execute({ ...base, operation: 'write_file', path: 'folder/written.txt', content: 'written\n' })
        .catch(() => undefined);
    }
  } finally {
    /** Ended before the folder is removed, also when an assertion fails. */
    renamer.kill('SIGKILL');
    await stopped;
  }
  assert.deepEqual(await readdir(outside), ['note.txt']);
  assert.equal(await readFile(join(outside, 'note.txt'), 'utf8'), 'outside\n');
});

/**
 * The folder of a write is replaced after the path was checked: `write_file` and `edit_file`
 * meet the link as they put the staged file in place, `import_file` as it opens one.
 */
for (const operation of ['write_file', 'edit_file', 'import_file'] as const) {
  test(`${operation} reports a path outside the workspace as an invalid path`, async (t) => {
    if (process.platform === 'win32') {
      t.skip('Roots are held by descriptor on POSIX hosts only');
      return;
    }
    const { parent, root } = await pathnameRoot(t);
    const folder = join(root, 'folder');
    const kept = join(root, 'kept');
    const outside = join(parent, 'outside');
    await mkdir(folder);
    await mkdir(outside);
    await writeFile(join(folder, 'notes.txt'), 'alpha\n');
    const bytes = Buffer.from('imported\n');
    /** Once: a link to `outside` stands where the folder stood, and the folder keeps its files as `kept`. */
    let replaced = false;
    const replace = (): void => {
      if (replaced) return;
      replaced = true;
      renameSync(folder, kept);
      symlinkSync(outside, folder);
    };
    const tools = await LocalWorkspaceTools.create({
      importer: {
        maxBytes: 1024,
        availableBytes: async () => {
          replace();
          return Number.MAX_SAFE_INTEGER;
        },
        open: async () => (async function* () { yield bytes; })(),
      },
      workspaces: [{ id: 'primary', root, writable: true }],
    });
    /** A write reads the signal one last time between staging its content and putting it in place. */
    const { signal } = new AbortController();
    Object.defineProperty(signal, 'aborted', {
      get: () => {
        if (!replaced && readdirSync(folder).length > 1) replace();
        return false;
      },
    });
    const requests = {
      write_file: { ...base, operation: 'write_file', path: 'folder/written.txt', content: 'beta\n' },
      edit_file: { ...base, operation: 'edit_file', path: 'folder/notes.txt', edits: [{ oldText: 'alpha', newText: 'gamma' }] },
      import_file: {
        ...base,
        operation: 'import_file',
        path: 'folder/upload.bin',
        source: { storage_session_id: 'session-handle', id: 'object-handle' },
        bytes: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        egressGrant: 'ceg1.grant-for-one-object',
      },
    } as Record<typeof operation, WorkspaceToolRequest>;

    await assert.rejects(tools.execute(requests[operation], signal), refused);
    assert.equal(replaced, true);
    assert.deepEqual(await readdir(outside), []);
    // The staged file went with the folder to its new name and is removed there.
    assert.deepEqual(await readdir(kept), ['notes.txt']);
    assert.equal(await readFile(join(kept, 'notes.txt'), 'utf8'), 'alpha\n');
  });
}

test('import_file whose folder is replaced after its content was staged leaves nothing behind', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Roots are held by descriptor on POSIX hosts only');
    return;
  }
  const { parent, root } = await pathnameRoot(t);
  const folder = join(root, 'folder');
  const kept = join(root, 'kept');
  const outside = join(parent, 'outside');
  await mkdir(folder);
  await mkdir(outside);
  await writeFile(join(folder, 'notes.txt'), 'alpha\n');
  const bytes = Buffer.from('imported\n');
  let replaced = false;
  const tools = await LocalWorkspaceTools.create({
    importer: {
      maxBytes: 1024,
      availableBytes: async () => Number.MAX_SAFE_INTEGER,
      /** The folder is replaced once the bytes are in the staged file. */
      open: async () => (async function* () {
        yield bytes;
        replaced = true;
        renameSync(folder, kept);
        symlinkSync(outside, folder);
      })(),
    },
    workspaces: [{ id: 'primary', root, writable: true }],
  });

  await assert.rejects(tools.execute({
    ...base,
    operation: 'import_file',
    path: 'folder/upload.bin',
    source: { storage_session_id: 'session-handle', id: 'object-handle' },
    bytes: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    egressGrant: 'ceg1.grant-for-one-object',
  } as WorkspaceToolRequest), refused);
  assert.equal(replaced, true);
  assert.deepEqual(await readdir(outside), []);
  assert.deepEqual(await readdir(kept), ['notes.txt']);
});
