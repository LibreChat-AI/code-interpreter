import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ChildProcess, ForkOptions } from 'node:child_process';
import {
  NativeExecutorStoppedError,
  NativeProcessWorkspaceCommandSandbox,
  nativeExecutorEnvironment,
  trustedProgrammaticExecutable,
} from './native-process.js';
import { RUNTIME_ARGS } from './runtime-args.js';
import { WorkspaceToolError } from './workspace.js';
import { BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS } from './protocol.js';

test('preflight rejects relative and workspace-controlled executables including symlinks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'native-ptc-path-'));
  const outside = await mkdtemp(join(tmpdir(), 'native-ptc-link-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); });
  const executable = join(root, 'bash');
  await writeFile(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await symlink(executable, join(outside, 'bash'));
  await assert.rejects(trustedProgrammaticExecutable('./bash', root), /absolute/);
  await assert.rejects(trustedProgrammaticExecutable(executable, root), /outside the workspace/);
  await assert.rejects(trustedProgrammaticExecutable(join(outside, 'bash'), root), /outside the workspace/);
});

const request = {
  protocolVersion: 1 as const,
  operation: 'execute_command' as const,
  workspaceId: 'primary',
  command: 'printf ok',
  timeoutMs: 1000,
  maxOutputBytes: 64,
};
const result = {
  protocolVersion: 1,
  operation: 'execute_command',
  workspaceId: 'primary',
  stdout: 'ok',
  stderr: '',
  exitCode: 0,
  truncated: false,
  timedOut: false,
};

function fixture(
  execute?: (child: EventEmitter, message: Record<string, any>) => void,
  prepare?: (child: EventEmitter, message: Record<string, any>) => void,
) {
  const child = new EventEmitter() as ChildProcess;
  let options: ForkOptions | undefined;
  let killCalls = 0;
  const messages: Record<string, any>[] = [];
  Object.assign(child, {
    connected: true,
    send(message: Record<string, any>, callback: (error: null) => void) {
      messages.push(message);
      callback(null);
      queueMicrotask(() => {
        if (message.type === 'prepare' && prepare)
          return prepare(child, message);
        if (
          (message.type === 'execute' || message.type === 'programmatic') &&
          execute
        )
          return execute(child, message);
        if (message.type === 'cancel') return;
        child.emit('message', {
          id: message.id,
          ok: true,
                    ...(message.type === 'execute' ||
                    message.type === 'programmatic'
            ? { result }
            : {}),
        });
      });
      return true;
    },
    disconnect() {
      Object.assign(child, { connected: false });
      process.nextTick(() => child.emit('disconnect'));
    },
    kill() {
      killCalls += 1;
      child.emit('exit', 1);
      return true;
    },
  });
  return {
    get killCalls() {
      return killCalls;
    },
    child,
    messages,
    get options() {
      return options;
    },
    fork(_path: URL, args: string[], value: ForkOptions) {
      assert.deepEqual(args, []);
      options = value;
      return child;
    },
  };
}

class ObservedWatchdogSandbox extends NativeProcessWorkspaceCommandSandbox {
  readonly watchdogTimeouts: number[] = [];
  readonly watchdogCallbacks: Array<() => void> = [];

  protected override scheduleRpcTimeout(
    callback: () => void,
    timeoutMs: number,
  ): ReturnType<typeof setTimeout> {
    this.watchdogTimeouts.push(timeoutMs);
    this.watchdogCallbacks.push(callback);
    return super.scheduleRpcTimeout(callback, timeoutMs);
  }

  fireLatestWatchdog(): void {
    this.watchdogCallbacks.at(-1)?.();
  }
}

test('executor bootstrap excludes bridge credentials and Node injection variables', async () => {
  assert.deepEqual(
    nativeExecutorEnvironment({
      PATH: '/bin',
      HOME: '/home/user',
      NODE_OPTIONS: '--require bad.js',
      LIBRECHAT_CODE_WORKER_TOKEN: 'secret',
      GITHUB_TOKEN: 'secret',
      AWS_SECRET_ACCESS_KEY: 'secret',
    }),
    { PATH: '/bin', HOME: '/home/user' },
  );
  const fake = fixture();
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    {
      workspaceRoot: '/workspace',
      environment: {
        PATH: '/bin',
        NODE_OPTIONS: 'secret',
        LIBRECHAT_CODE_WORKER_TOKEN: 'secret',
      },
    },
    fake.fork,
  );
  await sandbox.prepare();
  assert.deepEqual(fake.options?.execArgv, RUNTIME_ARGS);
  assert.deepEqual(fake.options?.env, { PATH: '/bin' });
  assert.equal(JSON.stringify(fake.messages).includes('secret'), false);
  assert.equal('gitSharedObjectDirectory' in fake.messages[0].options, false);
  await sandbox.close();
});

test('executor forwards the linked worktree policy to the sandbox process', async () => {
  const fake = fixture();
  const linkedWorktree = {
    checkoutRoot: '/checkout',
    commonGitDir: '/checkout/.git',
    writableGitPaths: ['/checkout/.git/objects', '/checkout/.git/refs'],
  };
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    { workspaceRoot: '/checkout/.worktrees/task-a', linkedWorktree },
    fake.fork,
  );
  await sandbox.prepare();
  assert.deepEqual(fake.messages[0].options.linkedWorktree, linkedWorktree);
  await sandbox.close();
});

test('executor forwards the resolved command policy without worker credentials', async () => {
  const fake = fixture();
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    {
      workspaceRoot: '/workspace',
      commandPolicy: {
        version: 1,
        preset: 'trusted-vm',
        network: {
          outbound: 'unrestricted',
          allowLocalBinding: true,
          allowAllUnixSockets: true,
        },
      },
    },
    fake.fork,
  );
  await sandbox.prepare();
  assert.deepEqual(fake.messages[0].options.commandPolicy, {
    version: 1,
    preset: 'trusted-vm',
    network: {
      outbound: 'unrestricted',
      allowLocalBinding: true,
      allowAllUnixSockets: true,
    },
  });
  await sandbox.close();
});

test('executor hands credentials over IPC only for the current command', async () => {
  const fake = fixture();
  let credentialCwd: string | undefined;
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    {
      workspaceRoot: '/workspace',
      maskedEnvironment: {
        variables: [{ name: 'TOKEN', injectHosts: ['github.com'] }],
        async resolve(_signal, cwd) {
          credentialCwd = cwd;
          return { TOKEN: 'per-command-secret' };
        },
        wrapCommand(command) {
          return `wrapped ${command}`;
        },
      },
    },
    fake.fork,
  );
  assert.deepEqual(await sandbox.execute(request), result);
  assert.equal(
    JSON.stringify(fake.options).includes('per-command-secret'),
    false,
  );
  assert.equal(
    JSON.stringify(fake.messages[0]).includes('per-command-secret'),
    false,
  );
  assert.deepEqual(fake.messages[1].credentials, {
    TOKEN: 'per-command-secret',
  });
  assert.equal(credentialCwd, '/workspace');
  assert.equal(fake.messages[1].wrappedCommand, 'wrapped printf ok');
  await sandbox.close();
});

test('programmatic executor resolves and scopes credentials to its command', async () => {
  const fake = fixture();
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    {
      workspaceRoot: tmpdir(),
      programmaticFileUpstream: 'http://127.0.0.1:3190',
      environment: { PATH: '/sandbox-only' },
      maskedEnvironment: {
        variables: [{ name: 'TOKEN', injectHosts: ['github.com'] }],
        async resolve() {
          return { TOKEN: 'per-programmatic-secret' };
        },
        wrapCommand(command) {
          return `wrapped ${command}`;
        },
      },
    },
    fake.fork,
  );
  const programmaticRequest = {
    headers: {},
    body: {
      language: 'bash' as const,
      version: '5.2.0',
      session_id: 'session',
      files: [{ name: 'main.sh', content: 'git status' }],
    },
  };
  await sandbox.executeProgrammatic('primary', programmaticRequest);
  assert.equal(
    JSON.stringify(fake.options).includes('per-programmatic-secret'),
    false,
  );
  const message = fake.messages.find(
        candidate => candidate.type === 'programmatic',
    )!;
  assert.equal(typeof message.programmaticShellPath, 'string');
  assert.equal(message.programmaticShellPath.startsWith('/'), true);
  assert.equal(typeof message.programmaticJqPath, 'string');
  assert.equal(message.programmaticJqPath.startsWith('/'), true);
  assert.equal(
    '/sandbox-only'.split(':').includes(dirname(message.programmaticJqPath)),
    false,
  );
  assert.deepEqual(message.credentials, { TOKEN: 'per-programmatic-secret' });
  assert.equal(
    message.wrappedCommand,
        'wrapped exec "$LIBRECHAT_CODE_BASH_PATH" "$LIBRECHAT_CODE_DATA_DIR/main.sh"',
  );
  await sandbox.close();
});

test('omitted PTC timeout gives the commit watchdog the protocol execution default', async () => {
  const fake = fixture((child, message) => {
    if (message.type !== 'programmatic') return;
    child.emit('message', { id: message.id, phase: 'commit' });
    child.emit('message', { id: message.id, ok: true, result: {} });
  });
  const sandbox = new ObservedWatchdogSandbox(
    {
      workspaceRoot: tmpdir(),
      programmaticFileUpstream: 'http://127.0.0.1:3190',
    },
    fake.fork,
  );

  await sandbox.executeProgrammatic('primary', {
    headers: {},
    body: {
      language: 'bash',
      version: '5.2.0',
      session_id: 'session',
      replay_tool_count: 0,
      max_output_files: 0,
      files: [{ name: 'main.sh', content: 'sleep 45' }],
    },
  });
  assert.ok(
    sandbox.watchdogTimeouts.at(-1)! >
      BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS,
  );
  await sandbox.close();
});

test('PTC watchdog budgets staging separately and resets when commit begins', async () => {
  const fake = fixture((child, message) => {
    if (message.type !== 'programmatic') return;
    child.emit('message', { id: message.id, phase: 'commit' });
    child.emit('message', { id: message.id, ok: true, result: {} });
  });
  const sandbox = new ObservedWatchdogSandbox(
    {
      workspaceRoot: tmpdir(),
      programmaticFileUpstream: 'http://127.0.0.1:3190',
    },
    fake.fork,
  );

  await sandbox.executeProgrammatic('primary', {
    headers: {},
    body: {
      language: 'bash',
      version: '5.2.0',
      session_id: 'session',
      run_timeout: 1_000,
      replay_tool_count: 0,
      max_output_files: 0,
      files: [{ name: 'main.sh', content: 'echo ready' }],
    },
  });
  assert.deepEqual(sandbox.watchdogTimeouts.slice(-2), [65_000, 6_000]);
  assert.ok(
    fake.messages.some(message => message.type === 'commit-ack'),
    'the child must not enter the mutating phase before the parent arms it',
  );
  await sandbox.close();
});

test('PTC-only preflight failures do not disable ordinary native commands', async () => {
  const fake = fixture();
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    {
      workspaceRoot: '/workspace',
      shellPath: '/definitely/missing/bash',
      programmaticFileUpstream: 'http://127.0.0.1:3190',
    },
    fake.fork,
  );

  assert.deepEqual(await sandbox.execute(request), result);
  await assert.rejects(
    sandbox.executeProgrammatic('primary', {
      headers: {},
      body: {
        language: 'bash',
        version: '5.2.0',
        session_id: 'session',
        files: [{ name: 'main.sh', content: 'echo ready' }],
      },
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.code === 'COMMAND_UNAVAILABLE' &&
      !error.mutationMayHaveCommitted,
  );
  assert.deepEqual(await sandbox.execute(request), result);
  await sandbox.close();
});

test('programmatic executor preserves a child-reported pre-dispatch failure', async () => {
  const fake = fixture((child, message) => {
    if (message.type !== 'programmatic') {
      child.emit('message', { id: message.id, ok: true, result });
      return;
    }
    child.emit('message', {
      id: message.id,
      ok: false,
      code: 'COMMAND_UNAVAILABLE',
      errorMessage: 'Programmatic input download failed',
      mutation: false,
      requiresQuarantine: false,
    });
  });
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    {
      workspaceRoot: tmpdir(),
      programmaticFileUpstream: 'http://127.0.0.1:3190',
    },
    fake.fork,
  );

  await assert.rejects(
    sandbox.executeProgrammatic('primary', {
      headers: {},
      body: {
        language: 'bash',
        version: '5.2.0',
        session_id: 'session',
        files: [{ name: 'main.sh', content: 'echo ready' }],
      },
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      !error.mutationMayHaveCommitted &&
      !error.requiresQuarantine,
  );
  assert.deepEqual(await sandbox.execute(request), result);
  await sandbox.close();
});

test('executor loss during programmatic staging is not an uncertain workspace mutation', async () => {
  const fake = fixture((child, message) => {
    if (message.type === 'programmatic') child.emit('exit', 1);
  });
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    {
      workspaceRoot: tmpdir(),
      programmaticFileUpstream: 'http://127.0.0.1:3190',
    },
    fake.fork,
  );

  await assert.rejects(
    sandbox.executeProgrammatic('primary', {
      headers: {},
      body: {
        language: 'bash',
        version: '5.2.0',
        session_id: 'session',
        files: [{ name: 'main.sh', content: 'echo ready' }],
      },
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      !error.mutationMayHaveCommitted &&
      !error.requiresQuarantine,
  );
  await sandbox.close();
});

test('programmatic staging watchdog expires without claiming a workspace mutation', async () => {
  let staged!: () => void;
  const staging = new Promise<void>(resolve => {
    staged = resolve;
  });
  const fake = fixture((_child, message) => {
    if (message.type === 'programmatic') staged();
  });
  const sandbox = new ObservedWatchdogSandbox(
    {
      workspaceRoot: tmpdir(),
      programmaticFileUpstream: 'http://127.0.0.1:3190',
    },
    fake.fork,
  );
  const execution = sandbox.executeProgrammatic('primary', {
    headers: {},
    body: {
      language: 'bash',
      version: '5.2.0',
      session_id: 'session',
      files: [{ name: 'main.sh', content: 'echo ready' }],
    },
  });
  await staging;
  sandbox.fireLatestWatchdog();

  await assert.rejects(
    execution,
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.commandDiagnostic?.reason === 'rpc_timeout' &&
      !error.mutationMayHaveCommitted &&
      !error.requiresQuarantine,
  );
  assert.equal(fake.killCalls, 1);
  await sandbox.close();
});

test('executor loss after programmatic commit starts remains an uncertain mutation', async () => {
  const fake = fixture((child, message) => {
    if (message.type !== 'programmatic') return;
    child.emit('message', { id: message.id, phase: 'commit' });
    child.emit('exit', 1);
  });
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    {
      workspaceRoot: tmpdir(),
      programmaticFileUpstream: 'http://127.0.0.1:3190',
    },
    fake.fork,
  );

  await assert.rejects(
    sandbox.executeProgrammatic('primary', {
      headers: {},
      body: {
        language: 'bash',
        version: '5.2.0',
        session_id: 'session',
        files: [{ name: 'main.sh', content: 'echo ready' }],
      },
    }),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.mutationMayHaveCommitted &&
      error.requiresQuarantine,
  );
  await sandbox.close();
});

test('executor loss after dispatch is an uncertain mutation and is never replayed', async () => {
    const fake = fixture(child => child.emit('exit', 1));
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    { workspaceRoot: '/workspace' },
    fake.fork,
  );
  await assert.rejects(
    sandbox.execute(request),
    (error: unknown) =>
            error instanceof WorkspaceToolError &&
            error.mutationMayHaveCommitted,
  );
  await assert.rejects(sandbox.execute(request), /unavailable/);
    assert.equal(fake.messages.filter(m => m.type === 'execute').length, 1);
  await sandbox.close();
});

test('executor cancellation targets the active request and preserves mutation certainty', async () => {
  let dispatched!: () => void;
    const dispatch = new Promise<void>(resolve => {
    dispatched = resolve;
  });
  const fake = fixture(() => dispatched());
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    { workspaceRoot: '/workspace' },
    fake.fork,
  );
  const controller = new AbortController();
  const execution = sandbox.execute(request, controller.signal);
  await dispatch;
  await assert.rejects(sandbox.execute(request), /unavailable/);
  controller.abort();
    const command = fake.messages.find(m => m.type === 'execute')!;
  assert.deepEqual(fake.messages.at(-1), { type: 'cancel', id: command.id });
  fake.child.emit('message', {
    id: command.id,
    ok: false,
    code: 'EXECUTION_ABORTED',
    mutation: true,
    requiresQuarantine: false,
  });
  await assert.rejects(
    execution,
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.code === 'EXECUTION_ABORTED' &&
      error.mutationMayHaveCommitted &&
      !error.requiresQuarantine,
  );
  await sandbox.close();
});

test('executor ignores a cleanup exemption on non-cancellation failures', async () => {
  let dispatched!: () => void;
    const dispatch = new Promise<void>(resolve => {
    dispatched = resolve;
  });
  const fake = fixture(() => dispatched());
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    { workspaceRoot: '/workspace' },
    fake.fork,
  );
  const execution = sandbox.execute(request);
  await dispatch;
    const command = fake.messages.find(message => message.type === 'execute')!;
  fake.child.emit('message', {
    id: command.id,
    ok: false,
    code: 'COMMAND_UNAVAILABLE',
    mutation: true,
    requiresQuarantine: false,
  });

  await assert.rejects(
    execution,
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.code === 'COMMAND_UNAVAILABLE' &&
      error.mutationMayHaveCommitted &&
      error.requiresQuarantine,
  );
  await sandbox.close();
});

test('executor rejects mismatched results as uncertain and fences subsequent commands', async () => {
  const fake = fixture((child, message) =>
    child.emit('message', {
      id: message.id,
      ok: true,
      result: { ...result, workspaceId: 'another-workspace' },
    }),
  );
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    { workspaceRoot: '/workspace' },
    fake.fork,
  );
  await assert.rejects(
    sandbox.execute(request),
    (error: unknown) =>
            error instanceof WorkspaceToolError &&
            error.mutationMayHaveCommitted,
  );
  await assert.rejects(sandbox.execute(request), /unavailable/);
  await sandbox.close();
});

test('executor close drains an active command before closing IPC', async () => {
  let dispatched!: () => void;
    const dispatch = new Promise<void>(resolve => {
    dispatched = resolve;
  });
  const fake = fixture(() => dispatched());
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    { workspaceRoot: '/workspace' },
    fake.fork,
  );
  const execution = sandbox.execute(request);
  await dispatch;
  const closing = sandbox.close();
    await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(
        fake.messages.some(m => m.type === 'close'),
    false,
  );
    const command = fake.messages.find(m => m.type === 'execute')!;
  fake.child.emit('message', { id: command.id, ok: true, result });
  assert.deepEqual(await execution, result);
  await closing;
    assert.equal(fake.messages.filter(m => m.type === 'close').length, 1);
  await assert.rejects(sandbox.execute(request), /unavailable/);
});

test('executor close resolves when the child exits during the close handshake', async () => {
  const fake = fixture();
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    { workspaceRoot: '/workspace' },
    fake.fork,
  );
  await sandbox.prepare();
  Object.assign(fake.child, {
    send(message: Record<string, any>, callback: (error: null) => void) {
      fake.messages.push(message);
      callback(null);
      queueMicrotask(() => {
        Object.assign(fake.child, { connected: false });
        fake.child.emit('exit', 1, null);
        fake.child.emit('disconnect');
      });
      return true;
    },
  });
  await sandbox.close();
    assert.equal(fake.messages.filter(m => m.type === 'close').length, 1);
  await assert.rejects(sandbox.execute(request), /unavailable/);
});

test('executor close still reports a cleanup failure the child replies with', async () => {
  const fake = fixture();
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    { workspaceRoot: '/workspace' },
    fake.fork,
  );
  await sandbox.prepare();
  Object.assign(fake.child, {
    send(message: Record<string, any>, callback: (error: null) => void) {
      fake.messages.push(message);
      callback(null);
      queueMicrotask(() =>
        fake.child.emit('message', {
          id: message.id,
          ok: false,
          code: 'COMMAND_UNAVAILABLE',
          errorMessage: 'scratch cleanup failed',
          mutation: false,
          requiresQuarantine: false,
        }),
      );
      return true;
    },
  });
  await assert.rejects(sandbox.close(), /scratch cleanup failed/);
  assert.equal(fake.killCalls, 1);
  await assert.rejects(sandbox.execute(request), /unavailable/);
});

test('executor close skips the handshake once the child is already lost', async () => {
  const fake = fixture();
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    { workspaceRoot: '/workspace' },
    fake.fork,
  );
  await sandbox.prepare();
  Object.assign(fake.child, { connected: false });
  fake.child.emit('exit', 1, null);
  await sandbox.close();
  assert.equal(
        fake.messages.some(m => m.type === 'close'),
    false,
  );
  await assert.rejects(sandbox.execute(request), /unavailable/);
});

test('executor startup loss is not reported as an applied mutation', async () => {
  const fake = fixture();
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    { workspaceRoot: '/workspace' },
    (path, args, options) => {
      const child = fake.fork(path, args, options);
            queueMicrotask(() =>
                child.emit('error', new Error('startup failed')),
            );
      return child;
    },
  );
  await assert.rejects(
    sandbox.execute(request),
    (error: unknown) =>
            error instanceof WorkspaceToolError &&
            !error.mutationMayHaveCommitted,
  );
  assert.equal(
        fake.messages.some(m => m.type === 'execute'),
    false,
  );
  await sandbox.close();
});

test('executor shutdown receipt fences reuse before the OS exit event', async () => {
  const fake = fixture((child, message) =>
    child.emit('message', {
      id: message.id,
      ok: false,
      fatal: true,
      mutation: true,
      code: 'EXECUTION_ABORTED',
    }),
  );
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    { workspaceRoot: '/workspace' },
    fake.fork,
  );
  await assert.rejects(sandbox.execute(request));
  await assert.rejects(sandbox.execute(request), /unavailable/);
    assert.equal(fake.messages.filter(m => m.type === 'execute').length, 1);
  await sandbox.close();
});

test('executor preserves bounded startup diagnostics and conventional host settings', async () => {
  assert.deepEqual(
    nativeExecutorEnvironment(
      {
        HTTPS_PROXY: 'http://proxy:8080',
        PATHEXT: '.EXE',
        NODE_OPTIONS: 'unsafe',
      },
      'win32',
    ),
    { HTTPS_PROXY: 'http://proxy:8080', PATHEXT: '.EXE' },
  );
  const fake = fixture(undefined, (child, message) =>
    child.emit('message', {
      id: message.id,
      ok: false,
      mutation: false,
      code: 'COMMAND_UNAVAILABLE',
            errorMessage:
                'Native sandbox dependencies are unavailable: bubblewrap',
    }),
  );
  const sandbox = new NativeProcessWorkspaceCommandSandbox(
    { workspaceRoot: '/workspace' },
    fake.fork,
  );
  await assert.rejects(
    sandbox.prepare(),
    /dependencies are unavailable: bubblewrap/,
  );
  assert.equal(
    fake.killCalls,
    1,
    'failed prepare must terminate without caller cleanup',
  );
  await sandbox.close();
});

test('executor matches POSIX names exactly and folds names only on Windows', () => {
  const env = {
    PATH: '/bin',
    Path: 'private',
    home: 'private',
    Temp: 'private',
    PATHEXT: 'private',
    https_proxy: 'http://proxy:8080',
    custom_PROXY: 'private',
  };
  assert.deepEqual(nativeExecutorEnvironment(env, 'linux'), {
    PATH: '/bin',
    https_proxy: 'http://proxy:8080',
  });
  assert.deepEqual(
        nativeExecutorEnvironment(
            { Path: 'C:\\bin', Temp: 'C:\\temp' },
            'win32',
        ),
    { Path: 'C:\\bin', Temp: 'C:\\temp' },
  );
});

test('executor classifies every pre-dispatch setup failure as mutation-atomic', async () => {
  for (const failure of ['fork', 'credential', 'wrapper', 'abort'] as const) {
    const fake = fixture();
    const controller = new AbortController();
    const sandbox = new NativeProcessWorkspaceCommandSandbox(
      {
        workspaceRoot: '/workspace',
        maskedEnvironment: {
          variables: [],
          async resolve() {
            if (failure === 'abort') controller.abort();
            if (failure === 'credential' || failure === 'abort')
              throw new Error('private provider error');
            return {};
          },
          wrapCommand(command) {
                        if (failure === 'wrapper')
                            throw new Error('wrapper failed');
            return command;
          },
        },
      },
      failure === 'fork'
        ? () => {
            throw new Error('fork failed');
          }
        : fake.fork,
    );
    await assert.rejects(
      sandbox.execute(request, controller.signal),
      (error: unknown) =>
        error instanceof WorkspaceToolError &&
        !error.mutationMayHaveCommitted &&
        error.code ===
                    (failure === 'abort'
                        ? 'EXECUTION_ABORTED'
                        : 'COMMAND_UNAVAILABLE'),
    );
    assert.equal(
            fake.messages.some(m => m.type === 'execute'),
      false,
    );
    await sandbox.close();
  }
});

test('executor diagnoses setup stages without dispatching or retaining private exception values', async () => {
  for (const failure of ['fork', 'credential', 'wrapper'] as const) {
    const fake = fixture();
    const privateError = Object.assign(new Error('secret /private/path command'), { code: 'ENOSPC' });
    const sandbox = new NativeProcessWorkspaceCommandSandbox({
      workspaceRoot: '/workspace',
      maskedEnvironment: {
        variables: [],
        async resolve() {
          if (failure === 'credential') throw privateError;
          return {};
        },
        wrapCommand(command) {
          if (failure === 'wrapper') throw privateError;
          return command;
        },
      },
    }, failure === 'fork' ? () => { throw privateError; } : fake.fork);
    await assert.rejects(sandbox.execute(request), error => {
      assert.ok(error instanceof WorkspaceToolError);
      assert.equal(error.code, 'COMMAND_UNAVAILABLE');
      assert.equal(error.mutationMayHaveCommitted, false);
      assert.equal(error.requiresQuarantine, false);
      assert.deepEqual(error.commandDiagnostic, {
        stage: failure === 'fork' ? 'sandbox_startup' : failure === 'credential' ? 'credential_resolution' : 'command_wrapping',
        reason: failure === 'fork' ? 'startup_failed' : failure === 'credential' ? 'credential_failed' : 'wrapping_failed',
        osCode: 'ENOSPC',
        errorName: 'Error',
      });
      assert.equal(JSON.stringify(error.commandDiagnostic).includes('secret'), false);
      return true;
    });
    assert.equal(fake.messages.some(m => m.type === 'execute'), false);
    await sandbox.close();
  }
});

test('executor preserves sanitized child diagnostics and mutation uncertainty', async () => {
  const fake = fixture((child, message) => child.emit('message', {
    id: message.id, ok: false, mutation: true,
    diagnostic: {
      stage: 'dispatch', reason: 'executor_rejected', osCode: 'EIO', nodeCode: 'ERR_IPC_CHANNEL_CLOSED',
      errorName: 'TypeError', secret: 'token', message: '/private/path',
    },
  }));
  const sandbox = new NativeProcessWorkspaceCommandSandbox({ workspaceRoot: '/workspace' }, fake.fork);
  await assert.rejects(sandbox.execute(request), error => {
    assert.ok(error instanceof WorkspaceToolError);
    assert.equal(error.message, 'Native executor request failed');
    assert.deepEqual(error.commandDiagnostic, {
      stage: 'dispatch', reason: 'executor_rejected', osCode: 'EIO', nodeCode: 'ERR_IPC_CHANNEL_CLOSED', errorName: 'TypeError',
    });
    assert.equal(error.mutationMayHaveCommitted, true);
    assert.equal(error.requiresQuarantine, true);
    return true;
  });
  await sandbox.close();
});

test('programmatic startup diagnoses child preparation failures before mutation', async () => {
  const fake = fixture(undefined, (child, message) => child.emit('message', {
    id: message.id, ok: false,
    diagnostic: { stage: 'sandbox_startup', reason: 'startup_failed', osCode: 'ENOSPC' },
  }));
  const sandbox = new NativeProcessWorkspaceCommandSandbox({
    workspaceRoot: '/workspace', programmaticFileUpstream: 'http://127.0.0.1:3190',
  }, fake.fork);
  await assert.rejects(sandbox.executeProgrammatic('primary', {
    body: { language: 'bash', version: '5.2', session_id: 'session-1', files: [{ name: 'main.sh', content: 'echo ok' }] }, headers: {},
  }), error => {
    assert.ok(error instanceof WorkspaceToolError);
    assert.deepEqual(error.commandDiagnostic, { stage: 'sandbox_startup', reason: 'startup_failed', osCode: 'ENOSPC' });
    assert.equal(error.mutationMayHaveCommitted, false);
    return true;
  });
  assert.equal(fake.messages.some(m => m.type === 'programmatic'), false);
  await sandbox.close();
});

test('real executor IPC carries a startup errno without including the workspace path in diagnostics', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'command-diagnostic-'));
  const sandbox = new NativeProcessWorkspaceCommandSandbox({ workspaceRoot: join(directory, 'missing-private-root') });
  t.after(async () => {
    await sandbox.close();
    await rm(directory, { recursive: true, force: true });
  });
  await assert.rejects(sandbox.execute(request), error => {
    assert.ok(error instanceof WorkspaceToolError);
    assert.equal(error.code, 'COMMAND_UNAVAILABLE');
    assert.equal(error.mutationMayHaveCommitted, false);
    assert.deepEqual(error.commandDiagnostic, {
      stage: 'sandbox_startup', reason: 'startup_failed', osCode: 'ENOENT', errorName: 'Error',
    });
    assert.equal(JSON.stringify(error.commandDiagnostic).includes(directory), false);
    return true;
  });
});

/** A silent executor whose tree proof the test decides; real processes are in process-tree.test.ts. */
class SilentProofSandbox extends ObservedWatchdogSandbox {
  proofs = 0;
  constructor(
    fork: ConstructorParameters<typeof NativeProcessWorkspaceCommandSandbox>[1],
    private readonly proof: () => Promise<boolean>,
  ) {
    super({ workspaceRoot: '/workspace' }, fork);
  }

  protected override async stopCommandTree(): Promise<boolean> {
    this.proofs += 1;
    return await this.proof();
  }
}

for (const contained of [true, false]) {
  for (const proven of contained ? [true, false] : [false]) {
    test(`a silent executor ${!contained ? 'without a contained command tree' : proven ? 'whose tree is proven stopped' : 'whose tree cannot be proven stopped'} ${proven ? 'settles as an ordinary failure' : 'keeps the quarantine'}`, async () => {
      let dispatched!: () => void;
      const dispatch = new Promise<void>(resolve => {
        dispatched = resolve;
      });
      const fake = fixture(
        () => dispatched(),
        (child, message) => child.emit('message', { id: message.id, ok: true, ...(contained ? { result: { commandTreeContained: true } } : {}) }),
      );
      const sandbox = new SilentProofSandbox(fake.fork, async () => {
        // A reply that arrives while the tree is being stopped no longer decides the outcome.
        const command = fake.messages.find(message => message.type === 'execute')!;
        fake.child.emit('message', { id: command.id, ok: true, result });
        return proven;
      });
      const execution = sandbox.execute(request);
      await dispatch;
      sandbox.fireLatestWatchdog();
      await assert.rejects(execution, (error: unknown) =>
        error instanceof WorkspaceToolError &&
        error.code === 'COMMAND_UNAVAILABLE' &&
        error.commandDiagnostic?.reason === 'rpc_timeout' &&
        error.mutationMayHaveCommitted &&
        error.requiresQuarantine === !proven &&
        (error instanceof NativeExecutorStoppedError) === proven);
      assert.equal(sandbox.proofs, contained ? 1 : 0);
      assert.equal(fake.killCalls, 1);
      await assert.rejects(sandbox.execute(request), /unavailable/);
      await sandbox.close();
    });
  }
}
