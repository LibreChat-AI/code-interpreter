import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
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
