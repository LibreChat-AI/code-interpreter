import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { systemGitExecutable } from './linked-worktree-git-guard.js';
import { captureWorkspaceRootIdentity } from './root-identity.js';
import { WorktreeLifecycle } from './worktree-lifecycle.js';
import { WorkspaceToolError } from './workspace.js';

import type { TestContext } from 'node:test';
import type { ManagedWorktreeCreationLease } from './worktree-baseline.js';

const exec = promisify(execFile);
const owner = 'a'.repeat(64);
const lease = Object.freeze({
  ownerScope: owner,
  assignmentId: `durable-${'b'.repeat(24)}`,
  incarnationId: 'test-incarnation',
  generation: 42,
  slot: 1,
});
const options = { skip: process.platform !== 'linux' && process.platform !== 'darwin' };

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'worktree-baseline-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = await systemGitExecutable();
  const git = async (cwd: string, ...args: string[]) => (await exec(executable, [
    '-c', 'user.name=test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd })).stdout.trim();
  await git(root, 'init', '-q', '-b', 'main');
  await writeFile(join(root, 'tracked'), 'committed');
  await writeFile(join(root, '.gitignore'), '.env\n');
  await git(root, 'add', '--', 'tracked', '.gitignore');
  await git(root, 'commit', '-qm', 'initial');
  const source = await captureWorkspaceRootIdentity(root);
  const common = join(root, '.git');
  const commit = await git(root, 'rev-parse', 'HEAD');
  const worktree = 'target';
  const lane = join(root, '.worktrees', worktree);
  const metadata = join(common, 'worktrees', worktree);
  const request = { protocolVersion: 1, operation: 'create_worktree', workspaceId: 'repo', worktree, commit } as const;
  const lifecycle = new WorktreeLifecycle();
  const checkout = async () => { await git(lane, 'read-tree', '--reset', '-u', commit); };
  return { root, common, source, lane, metadata, commit, lifecycle, request, checkout, git };
}

test('scoped explicit creation stages only the pinned commit and the verified incarnation', options, async (t) => {
  const f = await fixture(t);
  const index = await readFile(join(f.common, 'index'));
  const sibling = join(f.root, '.worktrees', 'sibling');
  await f.git(f.root, 'worktree', 'add', '-q', '-b', 'sibling', sibling);
  await writeFile(join(sibling, 'tracked'), 'sibling stays dirty');
  let laneIndex: Buffer | undefined;
  let files: string[] | undefined;
  const candidate = await f.lifecycle.create(f.request, f.source, async () => {
    await f.checkout();
    await writeFile(join(f.lane, '.env'), 'ignored test credential');
    await writeFile(join(f.lane, 'untracked'), 'untracked contents');
    await writeFile(join(f.lane, 'tracked'), 'staged contents');
    await f.git(f.lane, 'add', '--', 'tracked');
    await writeFile(join(f.lane, 'tracked'), 'unstaged contents');
    await symlink(join(f.lane, '.env'), join(f.lane, 'link'));
    laneIndex = await readFile(join(f.metadata, 'index'));
    files = await readdir(f.lane);
  }, undefined, lease);
  assert.deepEqual(candidate, {
    commit: f.commit,
    checkout: f.source,
    common: await captureWorkspaceRootIdentity(f.common),
    lane: await captureWorkspaceRootIdentity(f.lane),
    registration: await captureWorkspaceRootIdentity(f.metadata),
    lease,
  });
  assert.deepEqual(await readFile(join(f.metadata, 'index')), laneIndex);
  assert.deepEqual(await readdir(f.lane), files);
  assert.deepEqual(await readFile(join(f.common, 'index')), index);
  assert.equal(await f.git(f.root, 'symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(await readFile(join(sibling, 'tracked'), 'utf8'), 'sibling stays dirty');
});

test('existing manual lanes and arbitrary directories cannot be enrolled', options, async (t) => {
  const f = await fixture(t);
  const manual = join(f.root, '.worktrees', 'manual');
  await f.git(f.root, 'worktree', 'add', '-q', '--detach', manual);
  await mkdir(f.lane);
  for (const [worktree, path] of [['manual', manual], ['target', f.lane]]) {
    const files = await readdir(path);
    await assert.rejects(f.lifecycle.create({ ...f.request, worktree }, f.source, async () => {
      assert.fail('existing target was passed to checkout');
    }, undefined, lease), /already exists/);
    assert.deepEqual(await readdir(path), files);
  }
});

const unscoped: [string, ManagedWorktreeCreationLease | undefined][] = [
  ['missing scope', undefined],
  ['invalid scope', { ...lease, ownerScope: '' }],
  ['non-durable assignment', { ...lease, assignmentId: 'a-123' }],
  ['invalid incarnation', { ...lease, incarnationId: '' }],
  ['invalid generation', { ...lease, generation: 0 }],
  ['invalid slot', { ...lease, slot: 8 }],
];
for (const [name, input] of unscoped) {
  test(`creation without a candidate: ${name}`, options, async (t) => {
    const f = await fixture(t);
    assert.equal(await f.lifecycle.create(f.request, f.source, f.checkout, undefined, input), undefined);
    assert.equal(await readFile(join(f.lane, 'tracked'), 'utf8'), 'committed');
  });
}

const invalid: [string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>][] = [
  ['lane replacement', async ({ lane }) => { await rename(lane, `${lane}-old`); await cp(`${lane}-old`, lane, { recursive: true }); }],
  ['registration replacement', async ({ metadata }) => { await rename(metadata, `${metadata}-old`); await cp(`${metadata}-old`, metadata, { recursive: true }); }],
  ['common Git directory replacement', async ({ common }) => {
    await rename(common, `${common}-old`);
    await cp(`${common}-old`, common, { recursive: true });
  }],
  ['broken backlink', async ({ metadata }) => { await writeFile(join(metadata, 'gitdir'), '/not-the-lane/.git\n'); }],
  ['symbolic HEAD', async ({ metadata, git }) => { await git(metadata, 'symbolic-ref', 'HEAD', 'refs/heads/main'); }],
  ['oversize HEAD', async ({ metadata }) => { await writeFile(join(metadata, 'HEAD'), 'x'.repeat(8192)); }],
  ['symlink HEAD', async ({ metadata, common }) => {
    await rm(join(metadata, 'HEAD'));
    await symlink(join(common, 'HEAD'), join(metadata, 'HEAD'));
  }],
  ['unexpected commit', async ({ metadata }) => { await writeFile(join(metadata, 'HEAD'), `${'d'.repeat(40)}\n`); }],
];
for (const [name, change] of invalid) {
  test(`candidate is withheld after ${name}`, options, async (t) => {
    const f = await fixture(t);
    const result = await f.lifecycle.create(f.request, f.source, async () => {
      await f.checkout();
      await change(f);
    }, undefined, lease);
    assert.equal(result, undefined);
  });
}

test('interrupted checkout retains existing quarantine semantics', options, async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  await assert.rejects(f.lifecycle.create(f.request, f.source, async () => {
    await f.checkout();
    controller.abort();
  }, controller.signal, lease), (error) => error instanceof WorkspaceToolError && error.requiresQuarantine);
  assert.equal(await readFile(join(f.lane, 'tracked'), 'utf8'), 'committed');
});
