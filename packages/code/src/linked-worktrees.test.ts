import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

import {
  LinkedWorktreeWorkspaceTools,
  linkedWorktreeWorkspaceId,
  verifyLinkedWorktree,
} from './linked-worktrees.js';
import { NativeWorkspaceCommandPool as CommandPool } from './native-pool.js';
import { LocalWorkspaceTools, WorkspaceToolError } from './workspace.js';

import type { WorkspaceRootAdmissionPolicy } from './workspace.js';
import type { NativeWorkspaceCommandPool } from './native-pool.js';
import type { NativeProcessSandboxOptions } from './native-process.js';
import type { WorkspaceExecuteCommandRequest, WorkspaceToolRequest } from './protocol.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd },
  );
}

async function checkout(): Promise<{ parent: string; root: string }> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'linked-worktree-')));
  const root = join(parent, 'repo');
  await mkdir(root);
  await git(root, 'init', '-q', '-b', 'main');
  await writeFile(join(root, 'README.md'), 'root\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-q', '-m', 'init');
  await mkdir(join(root, '.worktrees'));
  await git(root, 'worktree', 'add', '-q', '-b', 'task-a', '.worktrees/task-a');
  return { parent, root };
}

async function rejects(promise: Promise<unknown>, code = 'INVALID_REQUEST'): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof WorkspaceToolError && error.code === code);
}

test('verifies a linked worktree of the checkout and lists the only Git paths it may write', async (t) => {
  const { parent, root } = await checkout();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await git(root, 'worktree', 'add', '-q', '-b', 'task-b', '.worktrees/task-b');

  const lane = await verifyLinkedWorktree(root, 'task-a');

  assert.equal(lane.root, join(root, '.worktrees', 'task-a'));
  assert.equal(lane.checkoutRoot, root);
  assert.equal(lane.commonGitDir, join(root, '.git'));
  assert.deepEqual(lane.writableGitPaths, [
    join(root, '.git', 'objects'),
    join(root, '.git', 'refs'),
    join(root, '.git', 'logs', 'refs'),
    join(root, '.git', 'lfs'),
    join(root, '.git', 'worktrees', 'task-a'),
  ]);
});


test('rejects directories that are not linked worktrees of this checkout', async (t) => {
  const { parent, root } = await checkout();
  t.after(() => rm(parent, { recursive: true, force: true }));

  await mkdir(join(root, '.worktrees', 'plain'));
  await rejects(verifyLinkedWorktree(root, 'plain'));

  await mkdir(join(root, '.worktrees', 'borrowed'));
  await writeFile(
    join(root, '.worktrees', 'borrowed', '.git'),
    `gitdir: ${join(root, '.git', 'worktrees', 'task-a')}\n`,
  );
  await rejects(verifyLinkedWorktree(root, 'borrowed'));

  await symlink(join(root, '.worktrees', 'task-a'), join(root, '.worktrees', 'alias'));
  await rejects(verifyLinkedWorktree(root, 'alias'));

  const other = join(parent, 'other');
  await mkdir(other);
  await git(other, 'init', '-q', '-b', 'main');
  await writeFile(join(other, 'file'), 'x\n');
  await git(other, 'add', '.');
  await git(other, 'commit', '-q', '-m', 'other');
  await git(other, 'worktree', 'add', '-q', '-b', 'foreign', join(root, '.worktrees', 'foreign'));
  await rejects(verifyLinkedWorktree(root, 'foreign'));

  for (const name of ['..', '.git', 'a/b', 'task.lock']) {
    await rejects(verifyLinkedWorktree(root, name));
  }
  await rejects(verifyLinkedWorktree(root, 'missing'));
});

test('rejects a checkout whose .worktrees directory is a symlink', async (t) => {
  const { parent, root } = await checkout();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const elsewhere = join(parent, 'elsewhere');
  await git(root, 'worktree', 'move', '.worktrees/task-a', elsewhere);
  await rm(join(root, '.worktrees'), { recursive: true });
  await symlink(parent, join(root, '.worktrees'));
  await rejects(verifyLinkedWorktree(root, 'elsewhere'));
});

test('rejects shared Git storage symlinks into sibling worktree metadata', async (t) => {
  const { parent, root } = await checkout();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await git(root, 'worktree', 'add', '-q', '-b', 'task-b', '.worktrees/task-b');
  const commonGitDir = join(root, '.git');
  const siblingMetadata = join(commonGitDir, 'worktrees', 'task-b');
  await rm(join(commonGitDir, 'objects'), { recursive: true });
  await symlink(siblingMetadata, join(commonGitDir, 'objects'));

  await rejects(verifyLinkedWorktree(root, 'task-a'));
});

function recordingPool(): {
  pool: NativeWorkspaceCommandPool;
  calls: Array<{ action: string; id: string; options?: NativeProcessSandboxOptions }>;
} {
  const calls: Array<{ action: string; id: string; options?: NativeProcessSandboxOptions }> = [];
  const pool = {
    async registerRoot(id: string, options: NativeProcessSandboxOptions) {
      calls.push({ action: 'register', id, options });
    },
    async unregisterRoot(id: string) {
      calls.push({ action: 'unregister', id });
    },
    async execute(request: WorkspaceToolRequest) {
      calls.push({ action: 'execute', id: request.workspaceId });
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
    async executeProgrammatic(id: string) {
      calls.push({ action: 'programmatic', id });
      return {};
    },
  } as unknown as NativeWorkspaceCommandPool;
  return { pool, calls };
}

async function laneTools(
  root: string,
  pool?: NativeWorkspaceCommandPool,
  onRelease?: (root: string) => void,
  admitFileRoot?: WorkspaceRootAdmissionPolicy,
) {
  const delegate = await LocalWorkspaceTools.create({
    repositoryInstructions: false,
    workspaces: [{ id: 'repo', root, writable: true }],
  });
  return new LinkedWorktreeWorkspaceTools({
    commandPool: pool,
    delegate,
    onRelease,
    sources: new Map([
      [
        'repo',
        {
          root,
          command: { workspaceRoot: root } as NativeProcessSandboxOptions,
          repositoryInstructions: false,
          admitFileRoot,
          writable: true,
        },
      ],
    ]),
  });
}

test('lane file tools are confined to the worktree and report the public workspace', async (t) => {
  const { parent, root } = await checkout();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const tools = await laneTools(root);

  assert.deepEqual(tools.capabilities.workspaces[0]?.workspaceScopes, ['git_linked_worktree']);
  const written = await tools.execute({
    protocolVersion: 1,
    operation: 'write_file',
    workspaceId: 'repo',
    worktree: 'task-a',
    path: 'lane.txt',
    content: 'from the lane\n',
  });
  assert.equal(written.workspaceId, 'repo');
  assert.equal(await readFile(join(root, '.worktrees', 'task-a', 'lane.txt'), 'utf8'), 'from the lane\n');
  await assert.rejects(stat(join(root, 'lane.txt')));

  const read = await tools.execute({
    protocolVersion: 1,
    operation: 'read_file',
    workspaceId: 'repo',
    path: 'README.md',
  });
  assert.equal(read.operation === 'read_file' && read.content.trimEnd(), 'root');

  await rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'repo',
      worktree: 'task-a',
      workspaceInstanceId: 'a'.repeat(64),
      path: 'README.md',
    }),
  );
});

test('linked lane file registration enforces the source root policy', async (t) => {
  const { parent, root } = await checkout();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const lane = await verifyLinkedWorktree(root, 'task-a');
  const seen: string[] = [];
  const tools = await laneTools(root, undefined, undefined, (identity) => {
    seen.push(identity.path);
    return false;
  });
  const request = {
    protocolVersion: 1, operation: 'write_file', workspaceId: 'repo',
    path: 'denied.txt', content: 'denied',
  } as const;
  for (let i = 0; i < 2; i++) {
    await assert.rejects(tools.execute({ ...request, worktree: 'task-a' }), {
      code: 'REGISTRATION_INVALID', message: 'Invalid workspace registration',
    });
  }
  assert.deepEqual(seen, [lane.root]);
  await assert.rejects(stat(join(lane.root, request.path)), { code: 'ENOENT' });
  await tools.execute(request);
  assert.equal(await readFile(join(root, request.path), 'utf8'), 'denied');
});

test('lane writes create missing parents inside the worktree and report missing files', async (t) => {
  const { parent, root } = await checkout();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const tools = await laneTools(root);
  const lane = join(root, '.worktrees', 'task-a');

  await tools.execute({
    protocolVersion: 1,
    operation: 'write_file',
    workspaceId: 'repo',
    worktree: 'task-a',
    path: 'packages/new-package/package.json',
    content: '{}\n',
  });
  assert.equal(await readFile(join(lane, 'packages', 'new-package', 'package.json'), 'utf8'), '{}\n');
  await assert.rejects(stat(join(root, 'packages')));

  await rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'repo',
      worktree: 'task-a',
      path: '.checks/tests.log',
    }),
    'NOT_FOUND',
  );

  await symlink(root, join(lane, 'checkout-link'));
  await rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'repo',
      worktree: 'task-a',
      path: 'checkout-link/escaped/notes.txt',
      content: 'blocked',
    }),
    'INVALID_PATH',
  );
  await rejects(
    tools.execute({
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'repo',
      worktree: 'task-a',
      path: 'checkout-link/missing.txt',
    }),
    'INVALID_PATH',
  );
  await assert.rejects(stat(join(root, 'escaped')));
});

test('lane commands register a confined root once, whatever siblings come and go', async (t) => {
  const { parent, root } = await checkout();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { pool, calls } = recordingPool();
  const tools = await laneTools(root, pool);
  const command = {
    protocolVersion: 1 as const,
    operation: 'execute_command' as const,
    workspaceId: 'repo',
    worktree: 'task-a',
    command: 'git status',
  };
  const id = linkedWorktreeWorkspaceId('repo', 'task-a');

  const result = await tools.execute(command);
  await tools.execute(command);
  assert.equal(result.workspaceId, 'repo');
  assert.deepEqual(
    calls.map((call) => call.action),
    ['register', 'execute', 'execute'],
  );
  const registered = calls[0]!.options!;
  assert.equal(calls[0]!.id, id);
  assert.equal(registered.workspaceRoot, join(root, '.worktrees', 'task-a'));
  assert.equal(registered.linkedWorktree?.commonGitDir, join(root, '.git'));
  assert.equal(registered.linkedWorktree?.checkoutRoot, root);

  assert.ok(!registered.linkedWorktree?.writableGitPaths.includes(join(root, '.git')));

  await rejects(tools.execute({
    ...command,
    environmentAction: { name: 'unresolved', fingerprint: 'a'.repeat(64) },
  }));
  assert.equal(calls.length, 3, 'an unresolved action must never reach the command pool');

  await git(root, 'worktree', 'add', '-q', '-b', 'task-b', '.worktrees/task-b');
  await tools.execute(command);
  assert.deepEqual(
    calls.slice(3).map((call) => call.action),
    ['execute'],
  );
});

test('a removed lane releases its command root and credential route', async (t) => {
  const { parent, root } = await checkout();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { pool, calls } = recordingPool();
  const released: string[] = [];
  const tools = await laneTools(root, pool, (lane) => released.push(lane));
  const command = {
    protocolVersion: 1 as const,
    operation: 'execute_command' as const,
    workspaceId: 'repo',
    worktree: 'task-a',
    command: 'git status',
  };
  await tools.execute(command);

  await git(root, 'worktree', 'remove', '.worktrees/task-a');
  await rejects(tools.execute(command));

  assert.deepEqual(
    calls.map((call) => call.action),
    ['register', 'execute', 'unregister'],
  );
  assert.deepEqual(released, [join(root, '.worktrees', 'task-a')]);
});

test('a detached lane command runs in its own executor while the lane keeps working', async (t) => {
  const { parent, root } = await checkout();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const executors: Array<{ root: string; requests: WorkspaceExecuteCommandRequest[]; closed: boolean }> = [];
  let releaseBackground!: () => void;
  const backgroundFinished = new Promise<void>((resolve) => { releaseBackground = resolve; });
  let backgroundStarted!: () => void;
  const backgroundRunning = new Promise<void>((resolve) => { backgroundStarted = resolve; });
  const pool = new CommandPool(new Map([['repo', { workspaceRoot: root }]]), 2, (options) => {
    const executor = { root: options.workspaceRoot, requests: [] as WorkspaceExecuteCommandRequest[], closed: false };
    executors.push(executor);
    return {
      async prepare() {},
      async close() {
        executor.closed = true;
      },
      async execute(request) {
        executor.requests.push(request);
        if (request.command === 'npm test') {
          backgroundStarted();
          await backgroundFinished;
        }
        return { ...request, stdout: request.command, stderr: '', exitCode: 0, timedOut: false, truncated: false };
      },
    };
  });
  const tools = await laneTools(root, pool);
  const command = {
    protocolVersion: 1 as const,
    operation: 'execute_command' as const,
    workspaceId: 'repo',
    worktree: 'task-a',
  };
  const id = linkedWorktreeWorkspaceId('repo', 'task-a');
  const laneRoot = join(root, '.worktrees', 'task-a');

  const background = tools.execute({ ...command, command: 'npm test', detached: true });
  await backgroundRunning;
  const ordinary = await tools.execute({ ...command, command: 'git status' });
  assert.equal(ordinary.workspaceId, 'repo');
  assert.deepEqual(await tools.whileIdle('repo', 'task-a', async () => 'retired'), { ran: false });
  assert.deepEqual(executors, [
    {
      root: laneRoot,
      requests: [{ protocolVersion: 1, operation: 'execute_command', workspaceId: id, command: 'npm test' }],
      closed: false,
    },
    {
      root: laneRoot,
      requests: [{ protocolVersion: 1, operation: 'execute_command', workspaceId: id, command: 'git status' }],
      closed: false,
    },
  ]);

  releaseBackground();
  const result = await background;
  assert.equal(result.workspaceId, 'repo');
  assert.equal(result.operation === 'execute_command' && result.stdout, 'npm test');
  assert.deepEqual(await tools.whileIdle('repo', 'task-a', async () => 'retired'), { ran: true, value: 'retired' });
  assert.deepEqual(executors.map((executor) => executor.closed), [true, true]);
  await pool.close();
});

test('Linux removal recovers only the verified metadata of a removed worktree', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const cases = [
    { name: 'relative Git path', error: "error: failed to delete '.git/worktrees/task-a': Device or resource busy" },
    { name: 'absolute Git path', error: "error: failed to delete '$metadata': Device or resource busy" },
    { name: 'localized Git error', error: "error: no se pudo eliminar '$metadata': Dispositivo o recurso ocupado" },
    { name: 'checkout still exists', error: "error: failed to delete '.git/worktrees/task-a': Device or resource busy", keepCheckout: true },
    { name: 'metadata changed', error: "error: failed to delete '.git/worktrees/task-a': Device or resource busy", changeMetadata: true },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async (t) => {
      const { parent, root } = await checkout();
      t.after(() => rm(parent, { recursive: true, force: true }));
      const lane = await verifyLinkedWorktree(root, 'task-a');
      const metadata = join(lane.commonGitDir, 'worktrees', 'task-a');
      const stderr = `${scenario.error.replace('$metadata', () => metadata)}\n`;
      const local = await LocalWorkspaceTools.create({
        repositoryInstructions: false,
        workspaces: [{ id: 'repo', root, writable: true }],
      });

      const tools = new LinkedWorktreeWorkspaceTools({
        delegate: {
          capabilities: local.capabilities,
          async execute(request) {
            assert.equal(request.operation, 'execute_command');
            assert.equal(request.command, 'LC_ALL=C git worktree remove -- .worktrees/task-a');
            if (!scenario.keepCheckout) await rm(lane.root, { recursive: true });
            if (scenario.changeMetadata) await writeFile(join(metadata, 'unexpected'), 'new entry');
            return {
              operation: 'execute_command',
              protocolVersion: 1,
              workspaceId: 'repo',
              exitCode: 255,
              stdout: '',
              stderr,
              truncated: false,
              timedOut: false,
            };
          },
        },
        sources: new Map([['repo', {
          root,
          command: { workspaceRoot: root },
          repositoryInstructions: false,
          writable: true,
        }]]),
      });

      const result = await tools.execute({
        protocolVersion: 1,
        operation: 'execute_command',
        workspaceId: 'repo',
        command: 'git worktree remove .worktrees/task-a',
      });
      assert.equal(result.operation, 'execute_command');
      if (scenario.keepCheckout || scenario.changeMetadata) {
        assert.equal(result.exitCode, 255);
        assert.equal(result.stderr, stderr);
        await stat(join(metadata, 'gitdir'));
        if (scenario.keepCheckout) await stat(lane.root);
        if (scenario.changeMetadata) await stat(join(metadata, 'unexpected'));
      } else {
        assert.equal(result.exitCode, 0, result.stderr);
        await assert.rejects(stat(metadata), { code: 'ENOENT' });
      }
      await git(root, 'rev-parse', '--verify', 'task-a');
    });
  }
});

function failingPool(stderr: string) {
  return {
    async registerRoot() {},
    async unregisterRoot() {},
    async execute(request: WorkspaceToolRequest) {
      return {
        protocolVersion: 1,
        operation: 'execute_command',
        workspaceId: request.workspaceId,
        exitCode: 1,
        stdout: '',
        stderr,
        truncated: false,
        timedOut: false,
      };
    },
  } as unknown as NativeWorkspaceCommandPool;
}

test('a chained root worktree removal that hits read-only metadata is pointed at the supported form', async (t) => {
  const { parent, root } = await checkout();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const stderr = `error: failed to delete '${join(root, '.git', 'worktrees', 'task-a')}': Device or resource busy\n`;
  const local = await LocalWorkspaceTools.create({
    repositoryInstructions: false,
    workspaces: [{ id: 'repo', root, writable: true }],
  });
  const commands: string[] = [];
  const tools = new LinkedWorktreeWorkspaceTools({
    delegate: {
      capabilities: local.capabilities,
      async execute(request) {
        assert.equal(request.operation, 'execute_command');
        commands.push(request.command);
        return {
          operation: 'execute_command',
          protocolVersion: 1,
          workspaceId: 'repo',
          exitCode: request.command === 'git status' ? 0 : 255,
          stdout: '',
          stderr,
          truncated: false,
          timedOut: false,
        };
      },
    },
    sources: new Map([['repo', {
      root,
      command: { workspaceRoot: root },
      repositoryInstructions: false,
      writable: true,
    }]]),
  });
  const request = {
    protocolVersion: 1 as const,
    operation: 'execute_command' as const,
    workspaceId: 'repo',
  };

  const result = await tools.execute({
    ...request,
    command: 'git worktree remove .worktrees/task-a && git worktree prune',
  });
  assert.deepEqual(commands, ['git worktree remove .worktrees/task-a && git worktree prune']);
  assert.equal(result.operation, 'execute_command');
  assert.equal(result.exitCode, 255);
  assert.ok(result.stderr.startsWith(stderr));
  assert.match(result.stderr, /\nHint: Git metadata under \.git is read-only inside this sandbox/);
  assert.doesNotMatch(result.stderr, /remove_worktree/, 'this workspace offers no lifecycle operations');
  if (process.platform === 'linux') {
    assert.match(result.stderr, /run git worktree remove \.worktrees\/<name> as a command of its own/);
  } else {
    assert.match(result.stderr, /Linked worktrees cannot be removed from this workspace/);
  }

  // The same text from a command that succeeded is not a failure to explain.
  const passed = await tools.execute({ ...request, command: 'git status' });
  assert.equal(passed.operation === 'execute_command' && passed.stderr, stderr);

  // A conversation worktree has no lanes to point at.
  const instance = await tools.execute({
    ...request,
    workspaceInstanceId: 'conversation-1',
    command: 'git worktree prune',
  });
  assert.equal(instance.operation === 'execute_command' && instance.stderr, stderr);
});

test('a lane command that cannot resolve modules is told the lane has no dependencies', async (t) => {
  const { parent, root } = await checkout();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const laneRoot = join(root, '.worktrees', 'task-a');
  await writeFile(join(laneRoot, 'package.json'), '{}');
  await writeFile(join(laneRoot, 'package-lock.json'), '{}');
  const stderr = "Error: Cannot find module 'jest'\n";
  const tools = await laneTools(root, failingPool(stderr));
  const request = {
    protocolVersion: 1 as const,
    operation: 'execute_command' as const,
    workspaceId: 'repo',
    worktree: 'task-a',
    command: 'npm test',
  };

  const result = await tools.execute(request);
  assert.equal(result.operation, 'execute_command');
  assert.equal(result.workspaceId, 'repo');
  assert.equal(
    result.stderr,
    `${stderr}Hint: this lane (.worktrees/task-a) has no node_modules. Linked worktrees do not share the ` +
      'checkout\'s installed dependencies, so install them in the lane first (npm ci with cwd ' +
      '.worktrees/task-a), or run the command from the checkout root.\n',
  );

  await mkdir(join(laneRoot, 'node_modules'));
  const installed = await tools.execute(request);
  assert.equal(installed.operation === 'execute_command' && installed.stderr, stderr);
});
