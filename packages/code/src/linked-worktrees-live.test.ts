import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

import { LinkedWorktreeWorkspaceTools, verifyLinkedWorktree } from './linked-worktrees.js';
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
