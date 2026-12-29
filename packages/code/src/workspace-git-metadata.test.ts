import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { captureWorkspaceRootIdentity } from './root-identity.js';
import { LocalWorkspaceTools, WorkspaceToolError } from './workspace.js';

import type { WorkspaceToolRequest } from './protocol.js';

const base = { protocolVersion: 1, workspaceId: 'primary' } as const;
const edits = [{ oldText: 'bare = false', newText: 'bare = true' }];
const CONFIG = '[core]\n\tbare = false\n';

for (const held of [true, false]) {
  test(`file tools leave Git metadata to git commands (${held ? 'held' : 'pathname-only'} root)`, async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'librechat-code-git-metadata-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, '.git'));
    await mkdir(join(root, 'src'));
    await writeFile(join(root, '.git', 'config'), CONFIG);
    await writeFile(join(root, 'src', 'app.ts'), 'bare = false\n');
    const links = process.platform !== 'win32';
    if (links) {
      await symlink('.git', join(root, 'metadata'));
      await symlink(join('.git', 'config'), join(root, 'settings'));
    }
    const tools = await LocalWorkspaceTools.create({
      workspaces: [{
        id: 'primary',
        root,
        writable: true,
        ...(held ? { identity: await captureWorkspaceRootIdentity(root) } : {}),
      }],
    });

    const requests = [
      { ...base, operation: 'write_file', path: '.git', content: 'gitdir: elsewhere\n' },
      { ...base, operation: 'write_file', path: '.git/config', content: 'replaced\n' },
      { ...base, operation: 'write_file', path: '.git/config', content: 'replaced\n', overwrite: false },
      { ...base, operation: 'write_file', path: '.git/hooks/pre-commit', content: '#!/bin/sh\n' },
      { ...base, operation: 'write_file', path: '.GIT/config', content: 'replaced\n' },
      { ...base, operation: 'write_file', path: 'src/.git/config', content: 'replaced\n' },
      { ...base, operation: 'preview_edit', path: '.git/config', edits },
      { ...base, operation: 'edit_file', path: '.git/config', edits },
      { ...base, operation: 'edit_file', path: '.git/config', edits: [...edits, { oldText: '[core]', newText: '[user]' }] },
      ...(links
        ? [
            { ...base, operation: 'write_file', path: 'metadata/config', content: 'replaced\n' },
            { ...base, operation: 'write_file', path: 'metadata/hooks/pre-commit', content: '#!/bin/sh\n' },
            { ...base, operation: 'edit_file', path: 'metadata/config', edits },
            { ...base, operation: 'preview_edit', path: 'settings', edits },
            { ...base, operation: 'edit_file', path: 'settings', edits },
            { ...base, operation: 'write_file', path: 'settings', content: 'replaced\n' },
          ]
        : []),
    ] as WorkspaceToolRequest[];
    for (const request of requests) {
      await assert.rejects(
        tools.execute(request),
        (error: unknown) => {
          assert.ok(error instanceof WorkspaceToolError);
          assert.equal(error.code, 'INVALID_PATH', `${request.operation} ${'path' in request ? request.path : ''}`);
          assert.match(error.message, /use git commands instead/);
          assert.equal(error.mutationMayHaveCommitted, false);
          return true;
        },
      );
    }
    assert.equal(await readFile(join(root, '.git', 'config'), 'utf8'), CONFIG);
    assert.deepEqual(await readdir(join(root, '.git')), ['config']);
    assert.deepEqual(await readdir(join(root, 'src')), ['app.ts']);

    /** Reading Git metadata, and changing every other file, works as before. */
    const read = await tools.execute({ ...base, operation: 'read_file', path: '.git/config' });
    assert.equal('content' in read && read.content, CONFIG.trimEnd());
    for (const path of ['.gitignore', '.github/workflows/ci.yml', 'src/git/notes.txt', 'src/app.git']) {
      await tools.execute({ ...base, operation: 'write_file', path, content: 'kept\n' });
      assert.equal(await readFile(join(root, ...path.split('/')), 'utf8'), 'kept\n');
    }
    await tools.execute({ ...base, operation: 'edit_file', path: 'src/app.ts', edits });
    assert.equal(await readFile(join(root, 'src', 'app.ts'), 'utf8'), 'bare = true\n');
  });
}

/** Every entry under `directory` with its content, to compare before and after. */
async function contents(directory: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    found[path.slice(directory.length)] = entry.isFile() ? await readFile(path, 'utf8') : '';
  }
  return found;
}

for (const held of [true, false]) {
  test(`nothing under .git changes while a directory is swapped with a link to it (${held ? 'held' : 'pathname-only'} root)`, async (t) => {
    if (process.platform === 'win32') {
      t.skip('Roots are held by descriptor on POSIX hosts only');
      return;
    }
    const root = await realpath(await mkdtemp(join(tmpdir(), 'librechat-code-git-metadata-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, '.git', 'hooks'), { recursive: true });
    await mkdir(join(root, 'folder'));
    await writeFile(join(root, '.git', 'config'), CONFIG);
    await writeFile(join(root, '.git', 'hooks', 'pre-commit'), 'kept\n');
    await writeFile(join(root, 'folder', 'pre-commit'), 'kept\n');
    await chmod(join(root, 'folder', 'pre-commit'), 0o755);
    const before = await contents(join(root, '.git'));
    const tools = await LocalWorkspaceTools.create({
      workspaces: [{
        id: 'primary',
        root,
        writable: true,
        ...(held ? { identity: await captureWorkspaceRootIdentity(root) } : {}),
      }],
    });
    /** Swaps `folder` between a directory and a link to `.git/hooks` while requests run. */
    const renamer = spawn(
      process.execPath,
      [
        '-e',
        `const { renameSync, symlinkSync } = require('node:fs');
         const { join } = require('node:path');
         const root = process.env.RENAME_ROOT;
         const [live, real, link] = ['folder', 'folder.real', 'folder.link'].map((name) => join(root, name));
         const move = (from, to) => { try { renameSync(from, to); } catch {} };
         symlinkSync(join('.git', 'hooks'), link);
         for (;;) { move(live, real); move(link, live); move(live, link); move(real, live); }`,
      ],
      { env: { ...process.env, RENAME_ROOT: root }, stdio: 'ignore' },
    );
    const stopped = new Promise<void>((resolve) => renamer.once('close', () => resolve()));
    const attempt = (request: Record<string, unknown>): Promise<unknown> =>
      tools.execute({ ...base, ...request } as WorkspaceToolRequest).catch(() => undefined);

    try {
      const until = Date.now() + 2_000;
      while (Date.now() < until) {
        await attempt({ operation: 'write_file', path: 'folder/pre-commit', content: 'kept\n' });
        await attempt({ operation: 'edit_file', path: 'folder/pre-commit', edits: [{ oldText: 'kept', newText: 'changed' }] });
        await attempt({ operation: 'write_file', path: 'folder/added/deep.txt', content: 'added\n' });
        await attempt({ operation: 'write_file', path: 'folder/created', content: 'added\n', overwrite: false });
      }
    } finally {
      /** Ended before the folder is removed, also when an assertion fails. */
      renamer.kill('SIGKILL');
      await stopped;
    }
    assert.deepEqual(await contents(join(root, '.git')), before);
  });
}
