import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

import { LinkedWorktreeWorkspaceTools, verifyLinkedWorktree } from './linked-worktrees.js';
import { NativeWorkspaceCommandPool } from './native-pool.js';
import { WorktreeLifecycle } from './worktree-lifecycle.js';
import { NativeSrtWorkspaceCommandSandbox } from './native-sandbox.js';
import { resolveNativeSrtCommandPolicy } from './native-policy.js';
import { captureWorkspaceRootIdentity } from './root-identity.js';
import { LocalWorkspaceTools, SandboxWorkspaceTools } from './workspace.js';

const execFileAsync = promisify(execFile);
const IDENTITY = ['-c', 'user.name=lane', '-c', 'user.email=lane@example.com', '-c', 'commit.gpgsign=false'];

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', [...IDENTITY, ...args], { cwd })).stdout.trim();
}

async function snapshot(paths: string[]): Promise<Record<string, string | null>> {
  const entries = await Promise.all(
    paths.map(async (path) => [path, await readFile(path, 'utf8').catch(() => null)] as const),
  );
  return Object.fromEntries(entries);
}

/**
 * The worker's home is read-denied, so a checkout beneath it exercises the
 * sandbox's tmpfs re-binding; one beneath the system temporary directory does not.
 */
for (const [location, parent] of [
  ['beneath the worker home', homedir()],
  ['outside the worker home', tmpdir()],
] as const) {
  test(`real SRT lets a linked worktree lane commit while checkout and sibling Git metadata stay intact (${location})`, {
    skip: process.env.LIBRECHAT_CODE_LIVE_SRT_TESTS !== '1',
    timeout: 60_000,
  }, async (t) => {
    const base = await realpath(await mkdtemp(join(parent, 'lane-live-')));
    t.after(() => rm(base, { recursive: true, force: true }));
    const root = join(base, 'repo');
    await mkdir(root);
    await git(root, 'init', '-q', '-b', 'main');
    await writeFile(join(root, 'tracked.txt'), 'checkout\n');
    await git(root, 'add', 'tracked.txt');
    await git(root, 'commit', '-qm', 'init');
    await mkdir(join(root, '.worktrees'));
    await git(root, 'worktree', 'add', '-q', '-b', 'task-a', '.worktrees/task-a');
    await git(root, 'worktree', 'add', '-q', '-b', 'task-b', '.worktrees/task-b');

    const commonGitDir = join(root, '.git');
    const protectedFiles = [
      join(commonGitDir, 'HEAD'),
      join(commonGitDir, 'index'),
      join(commonGitDir, 'config'),
      join(commonGitDir, 'MERGE_HEAD'),
      join(commonGitDir, 'packed-refs'),
      join(commonGitDir, 'hooks', 'pre-commit'),
      join(commonGitDir, 'worktrees', 'task-b', 'HEAD'),
      join(root, 'tracked.txt'),
    ];
    const before = await snapshot(protectedFiles);
    const lane = await verifyLinkedWorktree(root, 'task-a');
    const sandbox = new NativeSrtWorkspaceCommandSandbox({
      workspaceRoot: lane.root,
      workspaceIdentity: lane.identity,
      linkedWorktree: {
        checkoutRoot: lane.checkoutRoot,
        commonGitDir: lane.commonGitDir,
        writableGitPaths: lane.writableGitPaths,
      },
      commandPolicy: resolveNativeSrtCommandPolicy('trusted-vm'),
      environment: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
    });
    t.after(() => sandbox.close());
    const run = (command: string) =>
      sandbox.execute({
        protocolVersion: 1,
        operation: 'execute_command',
        workspaceId: 'lane',
        command,
        timeoutMs: 30_000,
        maxOutputBytes: 16_384,
      });
    const gitInLane = `git ${IDENTITY.join(' ')}`;

    const committed = await run(
      `printf lane > lane.txt && ${gitInLane} add lane.txt && ${gitInLane} commit -qm lane && ${gitInLane} branch lane-extra`,
    );
    assert.equal(committed.exitCode, 0, committed.stderr);

    for (const path of protectedFiles) {
      await run(`printf tampered > '${path}'`);
    }
    // Packing must not move refs into storage that vanishes with the sandbox.
    await run(`${gitInLane} pack-refs --all`);
    await sandbox.close();

    for (const branch of ['main', 'task-a', 'task-b', 'lane-extra']) {
      assert.ok(await git(root, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`), branch);
    }

    assert.equal(await git(root, 'log', '-1', '--format=%s', 'task-a'), 'lane');
    assert.deepEqual(await snapshot(protectedFiles), before);
    assert.equal(await git(root, 'status', '--porcelain', '--untracked-files=no'), '');
    await assert.rejects(stat(join(commonGitDir, 'MERGE_HEAD')), { code: 'ENOENT' });
  });
}

test('Linux removal checks Git cleanliness and cleans only the selected worktree metadata', {
  skip: process.platform !== 'linux' || process.env.LIBRECHAT_CODE_LIVE_SRT_TESTS !== '1',
  timeout: 60_000,
}, async (t) => {
  const root = await realpath(await mkdtemp(join(homedir(), 'lane-remove-live-')));
  const identity = await captureWorkspaceRootIdentity(root);
  const command = {
    workspaceRoot: root,
    workspaceIdentity: identity,
    commandPolicy: resolveNativeSrtCommandPolicy('trusted-vm'),
  };
  const sandbox = new NativeSrtWorkspaceCommandSandbox(command);
  t.after(async () => {
    await sandbox.close();
    await rm(root, { recursive: true, force: true });
  });
  await git(root, 'init', '-q', '-b', 'main');
  await writeFile(join(root, 'test.txt'), 'original');
  await git(root, 'add', 'test.txt');
  await git(root, 'commit', '-qm', 'initial');
  await git(root, 'worktree', 'add', '-qb', 'disposable', '.worktrees/disposable');
  await git(root, 'worktree', 'add', '-qb', 'sibling', '.worktrees/sibling');
  const files = await LocalWorkspaceTools.create({
    repositoryInstructions: false,
    workspaces: [{ id: 'repo', root, writable: true }],
  });
  const tools = new LinkedWorktreeWorkspaceTools({
    delegate: new SandboxWorkspaceTools({ workspaceTools: files, commandWorkspaces: ['repo'], commandSandbox: sandbox }),
    sources: new Map([['repo', { root, identity, command, writable: true, repositoryInstructions: false }]]),
  });
  const remove = () => tools.execute({
    protocolVersion: 1,
    workspaceId: 'repo',
    operation: 'execute_command',
    command: `export GIT_AUTHOR_NAME='Lia O'"'"'Neil' GIT_AUTHOR_EMAIL='lia@example.com' GIT_COMMITTER_NAME='Lia O'"'"'Neil' GIT_COMMITTER_EMAIL='lia@example.com'; git worktree remove .worktrees/disposable`,
  });
  const dirty = join(root, '.worktrees', 'disposable', 'untracked');
  await writeFile(dirty, 'keep');
  const rejected = await remove();
  assert.equal(rejected.operation, 'execute_command');
  assert.notEqual(rejected.exitCode, 0);
  assert.equal(await readFile(dirty, 'utf8'), 'keep');

  await rm(dirty);
  const removed = await remove();
  assert.equal(removed.operation, 'execute_command');
  assert.equal(removed.exitCode, 0, removed.stderr);
  await assert.rejects(stat(join(root, '.worktrees', 'disposable')), { code: 'ENOENT' });
  await assert.rejects(stat(join(root, '.git', 'worktrees', 'disposable')), { code: 'ENOENT' });
  await verifyLinkedWorktree(root, 'sibling', identity);
  await git(root, 'rev-parse', '--verify', 'disposable');
});

test('lifecycle creates and removes a lane during a running sibling command', {
  skip: process.platform !== 'linux' || process.env.LIBRECHAT_CODE_LIVE_SRT_TESTS !== '1',
  timeout: 60_000,
}, async (t) => {
  const root = await realpath(await mkdtemp(join(homedir(), 'lane-lifecycle-live-')));
  const identity = await captureWorkspaceRootIdentity(root);
  const command = {
    workspaceRoot: root, workspaceIdentity: identity,
    commandPolicy: resolveNativeSrtCommandPolicy('trusted-vm'),
    environment: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
  };
  const pool = new NativeWorkspaceCommandPool(new Map([['repo', command]]), 3);
  t.after(async () => {
    await pool.close();
    await rm(root, { recursive: true, force: true });
  });
  await git(root, 'init', '-q', '-b', 'main');
  await writeFile(join(root, 'tracked.txt'), 'seed');
  await git(root, 'add', 'tracked.txt');
  await git(root, 'commit', '-qm', 'initial');
  const commit = await git(root, 'rev-parse', 'HEAD');
  await git(root, 'worktree', 'add', '-qb', 'sibling', '.worktrees/sibling');
  const delegate = await LocalWorkspaceTools.create({
    repositoryInstructions: false, workspaces: [{ id: 'repo', root, writable: true }],
  });
  const tools = new LinkedWorktreeWorkspaceTools({
    delegate, commandPool: pool, lifecycle: new WorktreeLifecycle(),
    sources: new Map([['repo', { root, identity, command, writable: true, repositoryInstructions: false }]]),
  });
  const sibling = join(root, '.worktrees', 'sibling');
  const running = tools.execute({
    protocolVersion: 1, workspaceId: 'repo', operation: 'execute_command', worktree: 'sibling',
    command: 'touch started; while [ ! -f release ]; do sleep 0.1; done',
  });
  void running.catch(() => undefined);
  try {
    const deadline = Date.now() + 15_000;
    while (!(await stat(join(sibling, 'started')).catch(() => undefined))) {
      if (Date.now() >= deadline) throw new Error('Sibling command never started');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const target = { protocolVersion: 1, workspaceId: 'repo', worktree: 'target' } as const;
    const create = { ...target, operation: 'create_worktree', commit } as const;
    const remove = { ...target, operation: 'remove_worktree' } as const;
    assert.deepEqual(await tools.execute(create), create);
    assert.equal(await readFile(join(root, '.worktrees', 'target', 'tracked.txt'), 'utf8'), 'seed');
    const untracked = join(root, '.worktrees', 'target', 'untracked');
    await writeFile(untracked, 'keep');
    await assert.rejects(tools.execute(remove), /changes or untracked files/);
    assert.equal(await readFile(untracked, 'utf8'), 'keep');
    await rm(untracked);
    const lane = join(root, '.worktrees', 'target');
    await git(lane, 'commit', '--allow-empty', '-qm', 'worktree-local commit');
    const detached = await git(lane, 'rev-parse', 'HEAD');
    await git(lane, 'update-ref', 'refs/worktree/keep', detached);
    await assert.rejects(tools.execute(remove), /not reachable from a shared branch or tag/);
    assert.equal(await git(lane, 'rev-parse', 'HEAD'), detached);
    await git(lane, 'branch', 'preserve-target', detached);
    assert.deepEqual(await tools.execute(remove), remove);
    assert.equal(await git(root, 'rev-parse', 'refs/heads/preserve-target'), detached);
    await assert.rejects(stat(join(root, '.worktrees', 'target')), { code: 'ENOENT' });
    await assert.rejects(stat(join(root, '.git', 'worktrees', 'target')), { code: 'ENOENT' });
    await assert.rejects(tools.execute({ ...remove, worktree: 'sibling' }), /busy/);
  } finally {
    await writeFile(join(sibling, 'release'), '');
    const finished = await running;
    assert.equal(finished.operation === 'execute_command' && finished.exitCode, 0);
  }
});
