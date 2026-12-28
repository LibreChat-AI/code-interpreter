import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  dependencyHint,
  gitMetadataFailures,
  gitMetadataHint,
  hintCommandResult,
  laneDependencyHint,
  showsMissingModule,
  withHint,
} from './command-hints.js';
import { isWorkspaceToolResult } from './protocol.js';

import type { GitHintOptions } from './command-hints.js';
import type { WorkspaceExecuteCommandRequest, WorkspaceExecuteCommandResult } from './protocol.js';

const everything: GitHintOptions = { lifecycle: true, standaloneRemoval: true };
const nothing: GitHintOptions = { lifecycle: false, standaloneRemoval: false };

function failed(stderr: string, stdout = '', exitCode: number | null = 1): WorkspaceExecuteCommandResult {
  return {
    protocolVersion: 1,
    operation: 'execute_command',
    workspaceId: 'repo',
    exitCode,
    stdout,
    stderr,
    truncated: false,
    timedOut: exitCode == null,
  };
}

test('Git metadata failures are classified only on lines that name a .git path', () => {
  const cases: Array<[string, string[]]> = [
    ["error: failed to delete '.git/worktrees/task-a': Device or resource busy", ['registration']],
    ["error: failed to delete '/projects/LibreChat/.git/worktrees/task-a': Device or resource busy", ['registration']],
    ["warning: unable to unlink '/p/.git/worktrees/a/commondir': Device or resource busy", ['registration']],
    ['Error: EBUSY: resource busy or locked, unlink /p/.git/worktrees/a/commondir', ['registration']],
    // Other read-only metadata has no lane workflow to point at.
    ['Error: EBUSY: resource busy or locked, unlink /p/.git/hooks/pre-commit', []],
    ['error: could not write config file .git/config: Device or resource busy', ['config']],
    ['error: could not lock config file /p/.git/config: Read-only file system', ['config']],
    ["error: unable to unlink '/p/.git/config': Device or resource busy", ['config']],
    ["error: unable to unlink '/p/.git/worktrees/a/config.worktree': Device or resource busy", ['config']],
    // A concurrent Git process holds the lock: not a sandbox failure.
    ['error: could not lock config file .git/config: File exists', []],
    // Busy, but nothing under .git.
    ['umount: /mnt/data: target is busy (Device or resource busy)', []],
    ["rm: cannot remove '.github/workflows/ci.yml': Device or resource busy", []],
    ["rm: cannot remove '/srv/repo.git/objects': Device or resource busy", []],
    ['error: could not write config file /home/user/.gitconfig: Permission denied', []],
    // A .git path without a write failure.
    ['fatal: not a git repository: /p/.git/worktrees/task-a', []],
  ];
  for (const [line, expected] of cases) {
    assert.deepEqual([...gitMetadataFailures(`${line}\n`)], expected, line);
  }
  assert.deepEqual(
    [...gitMetadataFailures([
      "error: failed to delete '.git/worktrees/task-a': Device or resource busy",
      'error: could not write config file .git/config: Device or resource busy',
    ].join('\n'))].sort(),
    ['config', 'registration'],
  );
});

test('the registration hint names only the removal paths this workspace supports', () => {
  const output = "error: failed to delete '.git/worktrees/task-a': Device or resource busy";
  const all = gitMetadataHint(output, everything);
  assert.equal(
    all,
    'Hint: Git metadata under .git is read-only inside this sandbox, so a command cannot delete a worktree ' +
      'registration (.git/worktrees/<name>) and git worktree prune fails. To remove a lane, call ' +
      'remove_worktree, or run git worktree remove .worktrees/<name> as a command of its own (nothing chained ' +
      'with && or ;, not in the background) from the checkout root, so the worker can finish the cleanup. If ' +
      'the lane directory is already gone, its registration stays: leave it, skip git worktree prune, and use ' +
      'a new lane name.',
  );
  const lifecycleOnly = gitMetadataHint(output, { lifecycle: true, standaloneRemoval: false })!;
  assert.match(lifecycleOnly, /To remove a lane, call remove_worktree\. /);
  assert.doesNotMatch(lifecycleOnly, /git worktree remove \.worktrees/);
  const standaloneOnly = gitMetadataHint(output, { lifecycle: false, standaloneRemoval: true })!;
  assert.match(standaloneOnly, /To remove a lane, run git worktree remove \.worktrees\/<name> as a command/);
  assert.doesNotMatch(standaloneOnly, /remove_worktree/);
  const none = gitMetadataHint(output, nothing)!;
  assert.match(none, /Linked worktrees cannot be removed from this workspace\. If the lane directory/);
  assert.doesNotMatch(none, /remove_worktree|git worktree remove \.worktrees/);
});

test('the config hint recommends --no-track and create_worktree only where it is offered', () => {
  const output = 'error: could not write config file .git/config: Device or resource busy';
  assert.equal(
    gitMetadataHint(output, everything),
    'Hint: .git/config is read-only inside this sandbox, so Git cannot save settings such as a branch ' +
      'upstream. Pass --no-track when you create a branch from a remote branch (git worktree add --no-track ' +
      '-b <branch> .worktrees/<name> origin/<base>, or git switch --no-track -c <branch> origin/<base>), or ' +
      'create the lane with create_worktree. git config and git branch --set-upstream-to cannot succeed here.',
  );
  assert.doesNotMatch(gitMetadataHint(output, nothing)!, /create_worktree/);
  assert.equal(gitMetadataHint('fatal: something else', everything), undefined);
});

test('module resolution failures are recognised, and a missing command only under a package runner', () => {
  const unresolved = [
    "Error: Cannot find module 'jest'",
    "src/index.ts(1,20): error TS2307: Cannot find module 'zod' or its corresponding type declarations.",
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'yaml' imported from /lane/src/a.js",
    "  code: 'MODULE_NOT_FOUND',",
    "Module not found: Error: Can't resolve 'react' in '/lane/src'",
    'Failed to resolve import "react" from "src/main.tsx". Does the file exist?',
    'sh: 1: ./node_modules/.bin/jest: not found',
    "Error: ENOENT: no such file or directory, open '/lane/node_modules/typescript/package.json'",
  ];
  for (const output of unresolved) assert.equal(showsMissingModule(output, 'node build.js'), true, output);

  for (const output of ['sh: 1: jest: not found', 'bash: tsc: command not found', 'bash: line 1: vitest: command not found']) {
    assert.equal(showsMissingModule(output, 'npm test'), true, output);
    assert.equal(showsMissingModule(output, 'cd packages/api && npx tsc --noEmit'), true, output);
    assert.equal(showsMissingModule(output, 'make check'), false, output);
  }
  for (const output of ['FAIL src/a.test.ts', "ModuleNotFoundError: No module named 'requests'", 'error: pathspec not found']) {
    assert.equal(showsMissingModule(output, 'npm test'), false, output);
  }
});

test('the dependency hint requires a Node lane without node_modules and names its installer', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'command-hints-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lane = { root, worktree: 'fix-tests' };
  const output = "Error: Cannot find module 'jest'";

  assert.equal(await laneDependencyHint(output, 'npm test', lane), undefined, 'not a Node project');
  await writeFile(join(root, 'package.json'), '{}');
  assert.equal(
    await laneDependencyHint(output, 'npm test', lane),
    'Hint: this lane (.worktrees/fix-tests) has no node_modules. Linked worktrees do not share the checkout\'s ' +
      'installed dependencies, so install them in the lane first (the project\'s install command with cwd ' +
      '.worktrees/fix-tests), or run the command from the checkout root.',
  );
  await writeFile(join(root, 'pnpm-lock.yaml'), '');
  assert.equal(await laneDependencyHint(output, 'npm test', lane), dependencyHint('fix-tests', 'pnpm install --frozen-lockfile'));
  await writeFile(join(root, 'package-lock.json'), '{}');
  assert.equal(await laneDependencyHint(output, 'npm test', lane), dependencyHint('fix-tests', 'npm ci'));
  assert.match(dependencyHint('fix-tests', 'npm ci'), /\(npm ci with cwd \.worktrees\/fix-tests\)/);
  assert.equal(await laneDependencyHint('FAIL src/a.test.ts', 'npm test', lane), undefined, 'not a resolution error');

  // Any entry counts as installed, including a link to the checkout's dependencies.
  await symlink(join(root, 'elsewhere'), join(root, 'node_modules'));
  assert.equal(await laneDependencyHint(output, 'npm test', lane), undefined);
  await rm(join(root, 'node_modules'));
  await mkdir(join(root, 'node_modules'));
  assert.equal(await laneDependencyHint(output, 'npm test', lane), undefined);
});

test('a hint is appended to stderr on its own line within the output budget', () => {
  assert.equal(withHint(failed('boom\n'), 'Hint: x', 1024).stderr, 'boom\nHint: x\n');
  assert.equal(withHint(failed('boom'), 'Hint: x', 1024).stderr, 'boom\nHint: x\n');
  assert.equal(withHint(failed(''), 'Hint: x', 1024).stderr, 'Hint: x\n');
  assert.equal(withHint(failed('boom'), 'Hint: x', 1024).truncated, false);
});

test('a hint makes room by dropping whole UTF-8 characters from the head of stdout, then stderr', () => {
  const request: WorkspaceExecuteCommandRequest = {
    protocolVersion: 1,
    operation: 'execute_command',
    workspaceId: 'repo',
    command: 'npm test',
    maxOutputBytes: 64,
  };
  const hint = 'Hint: install';
  const full = failed('é'.repeat(10), 'ü'.repeat(22));
  assert.equal(Buffer.byteLength(full.stdout) + Buffer.byteLength(full.stderr), 64);
  const trimmed = withHint(full, hint, 64);
  assert.equal(trimmed.truncated, true);
  assert.equal(trimmed.stderr, `${'é'.repeat(10)}\n${hint}\n`);
  assert.equal(trimmed.stdout, 'ü'.repeat(14));
  assert.ok(isWorkspaceToolResult(request, trimmed));

  const quiet = withHint(failed(`${'é'.repeat(30)}x`, ''), hint, 64);
  assert.equal(quiet.stdout, '');
  assert.equal(quiet.stderr, `${'é'.repeat(24)}x\n${hint}\n`);
  assert.ok(isWorkspaceToolResult(request, quiet));

  const unchanged = failed('boom');
  assert.equal(withHint(unchanged, 'H'.repeat(64), 64), unchanged, 'a hint larger than the budget is dropped');
});

test('only a non-zero exit is hinted, and a hint failure keeps the original result', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'command-hints-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const request = { command: 'git worktree remove .worktrees/a && git worktree prune' };
  const busy = "error: failed to delete '.git/worktrees/a': Device or resource busy\n";

  for (const exitCode of [0, null]) {
    const result = failed(busy, '', exitCode);
    assert.equal(await hintCommandResult(request, result, everything), result);
  }
  const hinted = await hintCommandResult(request, failed(busy, '', 255), everything);
  assert.equal(hinted.stderr, `${busy}${gitMetadataHint(busy, everything)}\n`);
  assert.equal(hinted.exitCode, 255);

  // Both kinds of hint join on separate lines.
  await writeFile(join(root, 'package.json'), '{}');
  const both = `${busy}Error: Cannot find module 'jest'\n`;
  assert.equal(
    (await hintCommandResult({ command: 'npm test' }, failed(both), nothing, { root, worktree: 'a' })).stderr,
    `${both}${gitMetadataHint(busy, nothing)}\n${dependencyHint('a', undefined)}\n`,
  );

  // A lane root that cannot be inspected leaves the result exactly as it was.
  const file = join(root, 'package.json');
  const result = failed("Error: Cannot find module 'jest'\n");
  assert.equal(await hintCommandResult({ command: 'npm test' }, result, nothing, { root: file, worktree: 'a' }), result);
});
