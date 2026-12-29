import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import {
  access,
  chmod,
  mkdtemp,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { afterEach } from 'node:test';

import type {
  SandboxAskCallback,
  SandboxRuntimeConfig,
} from '@anthropic-ai/sandbox-runtime';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

import {
  CopyOnWriteCloneUnavailableError,
  NativeSrtWorkspaceCommandSandbox as WorkspaceCommandSandbox,
  oomScoredSpawn,
} from './native-sandbox.js';
import {
  NATIVE_SRT_COMMAND_POLICY_PRESETS,
  resolveNativeSrtCommandPolicy,
} from './native-policy.js';
import { restoreScratchTraversal } from './native-scratch.js';
import { browserSetupAttemptPath, browserSetupProtectedPaths } from './browser-setup.js';
import { WorkspaceToolError } from './workspace.js';
import { isMeasuredWorkspaceToolResult, isWorkspaceCommandResources } from './protocol.js';
import {
  GITHUB_ALLOWED_DOMAINS,
  gitHubCommandCredentialEnvironment,
  gitHubMaskedCredentialVariables,
} from './github.js';

const opened: WorkspaceCommandSandbox[] = [];
class NativeSrtWorkspaceCommandSandbox extends WorkspaceCommandSandbox {
  constructor(...args: ConstructorParameters<typeof WorkspaceCommandSandbox>) {
    super(...args);
    opened.push(this);
  }
}
// A sandbox holds a scratch descriptor until it closes. Runtimes treat one left to garbage collection as an error.
afterEach(async () => {
  await Promise.all(opened.splice(0).map(sandbox => sandbox.close()));
});

const request = {
  protocolVersion: 1 as const,
  operation: 'execute_command' as const,
  workspaceId: 'primary',
  command: 'printf hello',
  timeoutMs: 1_000,
  maxOutputBytes: 64,
};

test('Linux dispatch runs an oversized SRT launcher with its working directory and Unicode intact', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'byom-launch-args-')));
  const identity = await stat(root, { bigint: true });
  const { manager } = fakeManager();
  const script = '#'.padEnd(16_383, 'x') + '🚀'.repeat(34_000) +
    '\nset -eu\ntest "$#" -eq 0\ntest "$0" = /bin/bash\nprintf "%s\\n" "🚀"\npwd';
  assert.ok(Buffer.byteLength(script) > 128 * 1024);
  manager.wrapWithSandboxArgv = async () => ({
    argv: ['/bin/bash', '-c', script],
    env: { PATH: process.env.PATH },
  });
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    workspaceIdentity: { path: root, dev: String(identity.dev), ino: String(identity.ino) },
    manager,
  });
  t.after(async () => {
    await sandbox.close();
    await rm(root, { recursive: true });
  });
  const result = await sandbox.execute({ ...request, maxOutputBytes: 1024 });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, `🚀\n${root}\n`);
});

test('a command spawns above its executor on the OOM score, and the executor keeps its own', {
  skip: process.platform !== 'linux',
}, async () => {
  const own = Number(await readFile('/proc/self/oom_score_adj', 'utf8'));
  const score = Math.min(1000, own + 100);
  const child = oomScoredSpawn(score)('/bin/cat', ['/proc/self/oom_score_adj'], {});
  child.stdin.end();
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk; });
  const closed = new Promise((resolve) => child.once('close', resolve));
  assert.equal(Number(await readFile('/proc/self/oom_score_adj', 'utf8')), own);
  await closed;
  assert.equal(Number(output), score);
});

test('a command the kernel kills returns an ordinary signalled result, not an aborted execution', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'byom-killed-command-')));
  const identity = await stat(root, { bigint: true });
  const { manager } = fakeManager();
  // The OOM killer delivers SIGKILL to the command, never to the sandbox's own controller.
  manager.wrapWithSandboxArgv = async () => ({
    argv: ['/bin/bash', '-c', 'printf partial; kill -KILL $$'],
    env: { PATH: process.env.PATH },
  });
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    workspaceIdentity: { path: root, dev: String(identity.dev), ino: String(identity.ino) },
    manager,
  });
  t.after(async () => {
    await sandbox.close();
    await rm(root, { recursive: true });
  });
  const result = await sandbox.execute({ ...request, maxOutputBytes: 1024 });
  assert.equal(result.exitCode, null);
  assert.equal(result.signal, 'SIGKILL');
  assert.equal(result.timedOut, false);
  assert.equal(result.stdout, 'partial');
});

function fakeManager(
  options: {
    dependencyErrors?: string[];
    beforeWrap?: () => Promise<void>;
    appendGitSafeDirectory?: boolean;
    inheritedGitEnvironment?: Record<string, string>;
    initializeError?: Error;
    wrappedEnvironment?: NodeJS.ProcessEnv;
  } = {},
) {
  let config: SandboxRuntimeConfig | undefined;
  let askCallback: SandboxAskCallback | undefined;
  let reset = false;
  let credentialSeenDuringWrap: string | undefined;
  let gitLfsRequiredSeenDuringWrap: string | undefined;
  let scratchSelectorSeenDuringWrap: string | undefined;
  let networkSeenDuringWrap: SandboxRuntimeConfig['network'] | undefined;
    let customConfigSeenDuringWrap: Partial<SandboxRuntimeConfig> | undefined;
  const manager = {
    isSupportedPlatform: () => true,
    async checkDependenciesAsync(): Promise<{ warnings: string[]; errors: string[] }> {
      return { warnings: [], errors: options.dependencyErrors ?? [] };
    },
    async initialize(
      value: SandboxRuntimeConfig,
      callback?: SandboxAskCallback,
    ) {
      config = value;
      askCallback = callback;
      if (options.initializeError) throw options.initializeError;
    },
    updateConfig(value: SandboxRuntimeConfig) { config = value; },
    getSentinelRegistry: () => ({ sentinelsForHost: () => [] }),
        async wrapWithSandboxArgv(
            command: string,
            _binShell?: string,
            customConfig?: Partial<SandboxRuntimeConfig>,
        ) {
      await options.beforeWrap?.();
      networkSeenDuringWrap = config?.network;
            customConfigSeenDuringWrap = customConfig;
            credentialSeenDuringWrap =
                process.env.LIBRECHAT_CODE_TEST_CREDENTIAL;
      gitLfsRequiredSeenDuringWrap = process.env.GIT_CONFIG_VALUE_3;
      scratchSelectorSeenDuringWrap = process.env.CLAUDE_CODE_TMPDIR;
      const ambientGitEnvironment = Object.fromEntries(
        Object.entries(process.env).filter(
                    ([name, value]) =>
                        name.startsWith('GIT_CONFIG_') && value != null,
        ),
      );
      let gitEnvironment = ambientGitEnvironment;
      if (options.appendGitSafeDirectory) {
                const index = Number(
                    ambientGitEnvironment.GIT_CONFIG_COUNT ?? '0',
                );
        gitEnvironment = {
          ...(options.inheritedGitEnvironment ?? {}),
          GIT_CONFIG_COUNT: String(index + 1),
          [`GIT_CONFIG_KEY_${index}`]: 'safe.directory',
          [`GIT_CONFIG_VALUE_${index}`]: '/workspace',
        };
      }
      return {
        argv: ['/bin/bash', '-c', command],
        env: {
          PATH: process.env.PATH,
          ...gitEnvironment,
          ...options.wrappedEnvironment,
          ...(credentialSeenDuringWrap
            ? {
                LIBRECHAT_CODE_TEST_CREDENTIAL:
                  'Authorization: Bearer srt-sentinel',
              }
            : {}),
        },
      };
    },
    annotateStderrWithSandboxFailures(_commandId: string, stderr: string) {
      return stderr;
    },
    cleanupAfterCommand() {},
    async reset() {
      reset = true;
    },
  };
  return {
    manager,
    get config() {
      return config;
    },
    get askCallback() {
      return askCallback;
    },
    get reset() {
      return reset;
    },
    get credentialSeenDuringWrap() {
      return credentialSeenDuringWrap;
    },
    get gitLfsRequiredSeenDuringWrap() {
      return gitLfsRequiredSeenDuringWrap;
    },
    get scratchSelectorSeenDuringWrap() {
      return scratchSelectorSeenDuringWrap;
    },
    get networkSeenDuringWrap() { return networkSeenDuringWrap; },
        get customConfigSeenDuringWrap() {
            return customConfigSeenDuringWrap;
        },
  };
}

for (const preset of NATIVE_SRT_COMMAND_POLICY_PRESETS) test(`programmatic probe denies real-workspace writes and external effects (${preset})`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fake = fakeManager();
    const sandbox = new NativeSrtWorkspaceCommandSandbox({
        workspaceRoot: root,
        manager: fake.manager,
        allowedDomains: ['api.example.com'],
        commandPolicy: resolveNativeSrtCommandPolicy(preset),
    });
    const dataDirectory = await sandbox.createExecutionDirectory();
    await sandbox.executeProgrammatic(request, dataDirectory, undefined, {
        probe: true,
    });
    assert.deepEqual(fake.customConfigSeenDuringWrap?.network, {
        allowedDomains: [],
        deniedDomains: [],
        strictAllowlist: true,
        allowUnixSockets: [],
        allowAllUnixSockets: false,
        allowLocalBinding: false,
    });
    assert.deepEqual(fake.networkSeenDuringWrap, fake.customConfigSeenDuringWrap?.network);
    assert.equal(fake.config?.network.strictAllowlist, resolveNativeSrtCommandPolicy(preset).network.outbound === 'allowlist');
    assert.equal(fake.reset, true, 'probe proxy session must be revoked before restoring policy');
    const metadata = await fake.askCallback?.({ host: '169.254.169.254', port: 80 });
    assert.equal(metadata, { 'trusted-vm': true, full: false }[preset as string], 'the host filter must survive a probe');
    assert.deepEqual(fake.customConfigSeenDuringWrap?.filesystem?.allowWrite, [
        await realpath(dataDirectory),
    ]);
    assert.equal(
        fake.scratchSelectorSeenDuringWrap,
        await realpath(dataDirectory),
    );
    assert.ok(
        fake.customConfigSeenDuringWrap?.filesystem?.denyWrite?.includes(
            await realpath(root),
        ),
    );
    await sandbox.close();
});

test('probe network cleanup failure fences executor reuse', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-probe-cleanup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakeManager();
  const sandbox = new NativeSrtWorkspaceCommandSandbox({ workspaceRoot: root, manager: fake.manager });
  const directory = await sandbox.createExecutionDirectory();
  const reset = fake.manager.reset;
  fake.manager.reset = async () => { throw new Error('proxy shutdown failed'); };
  await assert.rejects(sandbox.executeProgrammatic(request, directory, undefined, { probe: true }), /probe network cleanup failed/);
  await assert.rejects(sandbox.execute(request));
  fake.manager.reset = reset;
  await sandbox.close();
});

test('programmatic probes use a copy-on-write workspace without mutating the project', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'state.txt'), 'original');
  const fake = fakeManager();
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fake.manager,
  });
  t.after(() => sandbox.close());
  const executionDirectory = await sandbox.createExecutionDirectory();
  let snapshot: string;
  try {
    snapshot = await sandbox.createProgrammaticProbeWorkspace(executionDirectory);
  } catch (error) {
    if (error instanceof CopyOnWriteCloneUnavailableError) {
      t.skip('host filesystem does not support copy-on-write cloning');
      return;
    }
    throw error;
  }
  await writeFile(join(snapshot, 'state.txt'), 'probe-only');
  assert.equal(await readFile(join(root, 'state.txt'), 'utf8'), 'original');
  assert.equal(await readFile(join(snapshot, 'state.txt'), 'utf8'), 'probe-only');
});

test('selected command cwd stays bound when replacement happens while wrapping', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'librechat-project-command-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(await realpath(parent), 'project');
  await mkdir(root);
  await writeFile(join(root, 'identity.txt'), 'original');
  const identity = await stat(root, { bigint: true });
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    workspaceIdentity: { path: root, dev: String(identity.dev), ino: String(identity.ino) },
    manager: fakeManager({ beforeWrap: async () => {
      await rename(root, `${root}.old`);
      await mkdir(root);
      await writeFile(join(root, 'identity.txt'), 'replacement');
    } }).manager,
  });
  t.after(() => sandbox.close());
  const result = await sandbox.execute({ ...request, command: 'cat identity.txt; printf written > result.txt' });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, 'original');
  assert.equal(await readFile(join(`${root}.old`, 'result.txt'), 'utf8'), 'written');
  await assert.rejects(access(join(root, 'result.txt')));
});

test('selected command cancellation kills the exec trampoline process group', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'librechat-project-cancel-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await realpath(parent);
  const identity = await stat(root, { bigint: true });
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    workspaceIdentity: { path: root, dev: String(identity.dev), ino: String(identity.ino) },
    manager: fakeManager().manager,
  });
  t.after(() => sandbox.close());
  const controller = new AbortController();
  const running = sandbox.execute({ ...request, timeoutMs: 5000,
    command: 'printf started > started; sleep 3; printf late > late' }, controller.signal);
  const rejected = assert.rejects(running, error => error instanceof WorkspaceToolError && error.code === 'EXECUTION_ABORTED');
  const deadline = Date.now() + 3000;
  while (true) {
    try { await access(join(root, 'started')); break; } catch { /* Wait for the actual child. */ }
    if (Date.now() > deadline) throw new Error('Selected command did not start');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  controller.abort();
  await rejected;
  await new Promise(resolve => setTimeout(resolve, 3100));
  await assert.rejects(access(join(root, 'late')));
});

test('selected replay copy stays on the verified directory after pathname replacement', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'librechat-project-copy-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(await realpath(parent), 'project');
  await mkdir(root);
  await writeFile(join(root, 'identity.txt'), 'original');
  const identity = await stat(root, { bigint: true });
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    workspaceIdentity: { path: root, dev: identity.dev.toString(), ino: identity.ino.toString() },
    manager: fakeManager().manager,
    spawnCommand(command, args, options) {
      assert.equal(command, process.execPath);
      renameSync(root, `${root}.old`);
      mkdirSync(root);
      writeFileSync(join(root, 'identity.txt'), 'replacement');
      return spawn(command, args, options);
    },
  });
  t.after(() => sandbox.close());
  const directory = await sandbox.createExecutionDirectory();
  let snapshot: string;
  try {
    snapshot = await sandbox.createProgrammaticProbeWorkspace(directory);
  } catch (error) {
    if (error instanceof CopyOnWriteCloneUnavailableError) {
      t.skip('host filesystem does not support copy-on-write cloning');
      return;
    }
    throw error;
  }
  assert.equal(await readFile(join(root, 'identity.txt'), 'utf8'), 'replacement');
  assert.equal(await readFile(join(snapshot, 'identity.txt'), 'utf8'), 'original');
});

test('programmatic probes reject a replaced selected project before copying', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'librechat-project-probe-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(await realpath(parent), 'project');
  await mkdir(root);
  const identity = await stat(root, { bigint: true });
  let copies = 0;
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    workspaceIdentity: { path: root, dev: identity.dev.toString(), ino: identity.ino.toString() },
    manager: fakeManager().manager,
    spawnCommand() {
      copies++;
      throw new Error('must not copy a replaced project');
    },
  });
  t.after(() => sandbox.close());
  const executionDirectory = await sandbox.createExecutionDirectory();
  await rename(root, join(parent, 'original'));
  await mkdir(root);
  await assert.rejects(
    sandbox.createProgrammaticProbeWorkspace(executionDirectory),
    /Selected project changed before probe staging/,
  );
  assert.equal(copies, 0);
});

test('programmatic probes do not hide clone implementation failures as unsupported filesystems', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fakeManager().manager,
    spawnCommand() {
      throw Object.assign(new Error('spawn /bin/cp ENOENT'), { code: 'ENOENT' });
    },
  });
  t.after(() => sandbox.close());
  const executionDirectory = await sandbox.createExecutionDirectory();

  await assert.rejects(
    sandbox.createProgrammaticProbeWorkspace(executionDirectory),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      !(error instanceof CopyOnWriteCloneUnavailableError) &&
      error.message === 'Copy-on-write workspace clone failed unexpectedly',
  );
});

test('exclusive lifecycle rejects a second workspace sharing an SRT manager', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakeManager();
  const first = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fake.manager,
  });
  const second = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fake.manager,
  });
  t.after(() => first.close());
  t.after(() => second.close());
  await first.prepare();
  await assert.rejects(
    second.prepare(),
    /already belongs to another workspace/,
  );
  await second.close();
  assert.equal(
    fake.reset,
    false,
    'a rejected owner must not reset the live manager',
  );
  assert.equal((await first.execute(request)).stdout, 'hello');
  await first.close();
  await second.prepare();
  assert.equal((await second.execute(request)).stdout, 'hello');
});

test('exclusive lifecycle rejects overlapping commands and waits before resetting', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let entered!: () => void;
    const wrapping = new Promise<void>(resolve => {
    entered = resolve;
  });
  let release!: () => void;
    const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const fake = fakeManager({
    beforeWrap: async () => {
      entered();
      await gate;
    },
  });
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fake.manager,
  });
  t.after(() => sandbox.close());
  const execution = sandbox.execute(request);
  await wrapping;
  await assert.rejects(sandbox.execute(request), /active command/);
  const closing = sandbox.close();
  const secondClose = sandbox.close();
    await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(fake.reset, false);
  await assert.rejects(sandbox.prepare(), /closing/);
  release();
  assert.equal((await execution).stdout, 'hello');
  await Promise.all([closing, secondClose]);
  assert.equal(fake.reset, true);
});

test('exclusive lifecycle retains ownership after a failed reset until cleanup succeeds', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakeManager();
  let failReset = true;
  fake.manager.reset = async () => {
    if (failReset) throw new Error('reset failed');
  };
  const first = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fake.manager,
  });
  const second = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fake.manager,
  });
  await first.prepare();
  await assert.rejects(first.close(), /reset failed/);
  await assert.rejects(first.execute(request), /requires cleanup/);
  await assert.rejects(second.prepare(), /already belongs/);
  failReset = false;
  await first.close();
  await second.prepare();
  await second.close();
});

test('exclusive lifecycle waits for initialization before resetting the manager', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakeManager();
  let entered!: () => void;
    const initializing = new Promise<void>(resolve => {
    entered = resolve;
  });
  let release!: () => void;
    const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  fake.manager.initialize = async () => {
    entered();
    await gate;
  };
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fake.manager,
  });
  const preparing = sandbox.prepare();
  await initializing;
  const closing = sandbox.close();
    await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(fake.reset, false);
  release();
  await preparing;
  await closing;
  assert.equal(fake.reset, true);
});

test('initializes SRT with a default-deny network and scrubbed worker credentials', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  const identity = join(tmpdir(), 'librechat-code-identity.json');
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakeManager();
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    protectedPaths: [identity],
    environment: {
      PATH: '/usr/bin',
      Path: '/windows/system32',
      LANG: 'en_US.UTF-8',
      lc_api_token: 'lowercase-secret',
      LIBRECHAT_CODE_WORKER_TOKEN: 'secret',
      AWS_SECRET_ACCESS_KEY: 'secret',
    },
    manager: fake.manager,
  });

  await sandbox.prepare();
  const canonicalRoot = await realpath(root);
  const canonicalIdentity = await realpath(identity).catch(async () =>
    join(await realpath(tmpdir()), 'librechat-code-identity.json'),
  );
  const canonicalHome = await realpath(homedir());
  const scratchDirectory = fake.config?.filesystem.allowWrite[1];
  assert.equal(typeof scratchDirectory, 'string');
  assert.deepEqual(fake.config?.network.allowedDomains, []);
  assert.equal(fake.config?.network.strictAllowlist, true);
  assert.equal(fake.config?.network.allowAllUnixSockets, false);
  assert.equal(fake.config?.network.allowLocalBinding, false);
  assert.equal(fake.config?.network.allowUnixSockets, undefined);
  assert.equal(fake.askCallback, undefined);
  assert.deepEqual(fake.config?.filesystem.allowRead, [
    canonicalRoot,
    // Only where this checkout itself lies in the home directory.
    ...(fake.config?.seccomp?.applyPath ? [fake.config.seccomp.applyPath] : []),
    scratchDirectory,
  ]);
  assert.deepEqual(fake.config?.filesystem.allowWrite, [
    canonicalRoot,
    scratchDirectory,
  ]);
  assert.equal((await stat(scratchDirectory!)).mode & 0o777, 0o700);
  assert.ok(fake.config?.filesystem.denyRead.includes(canonicalHome));
  assert.ok(fake.config?.filesystem.denyWrite.includes(canonicalIdentity));
  assert.ok(
        fake.config?.filesystem.denyWrite.some(path =>
      path.endsWith('/tmp/claude'),
    ),
  );
  const denied = fake.config?.credentials?.envVars?.map(({ name }) => name);
  assert.ok(denied?.includes('LIBRECHAT_CODE_WORKER_TOKEN'));
  assert.ok(denied?.includes('AWS_SECRET_ACCESS_KEY'));
  assert.ok(!denied?.includes('PATH'));
  assert.ok(denied?.includes('Path'));
  assert.ok(denied?.includes('lc_api_token'));
  assert.ok(denied?.includes('CLAUDE_CODE_TMPDIR'));
  assert.ok(denied?.includes('CLAUDE_TMPDIR'));
  await sandbox.close();
  assert.equal(fake.reset, true);
  await assert.rejects(access(scratchDirectory!));
});

test('trusted-vm permits unmatched egress and local development sockets', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakeManager();
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    commandPolicy: {
      version: 1,
      preset: 'trusted-vm',
      network: {
        outbound: 'unrestricted',
        allowLocalBinding: true,
        allowAllUnixSockets: true,
      },
    },
    manager: fake.manager,
  });
  t.after(() => sandbox.close());

  await sandbox.prepare();

  assert.equal(fake.config?.network.strictAllowlist, false);
  assert.equal(fake.config?.network.allowLocalBinding, true);
  assert.equal(fake.config?.network.allowAllUnixSockets, true);
  assert.equal(
    await fake.askCallback?.({ host: 'packages.example', port: 443 }),
    true,
  );
  assert.equal(fake.config?.network.allowUnixSockets, undefined);
  assert.deepEqual(fake.config?.filesystem.allowWrite.slice(0, 1), [
    await realpath(root),
  ]);
});

test('full hides credential locations instead of the home directory, and refuses a workspace that overlaps one', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'librechat-code-native-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const open = async (path: string) => {
    const workspaceRoot = join(home, path);
    await mkdir(workspaceRoot, { recursive: true });
    const fake = fakeManager();
    const sandbox = new NativeSrtWorkspaceCommandSandbox({
      workspaceRoot, homeDirectory: home, commandPolicy: resolveNativeSrtCommandPolicy('full'), manager: fake.manager,
    });
    t.after(() => sandbox.close());
    return { fake, sandbox };
  };
  const { fake, sandbox } = await open('project');
  await sandbox.prepare();
  const { denyRead = [], allowWrite = [] } = fake.config?.filesystem ?? {};
  assert.ok(!denyRead.includes(home));
  assert.ok(denyRead.includes(join(home, '.ssh')));
  assert.equal(allowWrite[0], join(home, 'project'));
  assert.ok(!allowWrite.slice(1).some(path => path.startsWith(home)));
  assert.equal(fake.config?.network.allowAllUnixSockets, false);
  assert.equal(await fake.askCallback?.({ host: '169.254.169.254', port: 80 }), false);
  for (const path of ['.aws/project', '.config'])
    await assert.rejects((await open(path)).sandbox.prepare(), /overlaps a location that keeps saved credentials/);
});

test('restricted-local scopes sockets to owned paths and keeps the outbound allowlist', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakeManager();
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    allowedDomains: ['registry.example.com'],
    commandPolicy: resolveNativeSrtCommandPolicy('restricted-local'),
    manager: fake.manager,
  });
  t.after(() => sandbox.close());

  await sandbox.prepare();

  const scratch = fake.config?.filesystem.allowWrite[1];
  assert.match(scratch ?? '', /librechat-code-srt-/);
  assert.deepEqual(fake.config?.network, {
    allowedDomains: ['registry.example.com'],
    deniedDomains: [],
    strictAllowlist: true,
    allowAllUnixSockets: false,
    allowLocalBinding: true,
    allowUnixSockets: [await realpath(root), scratch],
  });
  assert.equal(fake.askCallback, undefined);
});

for (const preset of ['restricted', 'restricted-local', 'full'] as const) {
  test(`${preset} refuses a Linux host where SRT cannot block Unix sockets`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fake = fakeManager();
    fake.manager.checkDependenciesAsync = async () => ({
      warnings: ['seccomp not available - unix socket access not restricted'],
      errors: [],
    });
    const sandbox = new NativeSrtWorkspaceCommandSandbox({
      workspaceRoot: root,
      platform: 'linux',
      commandPolicy: resolveNativeSrtCommandPolicy(preset),
      manager: fake.manager,
    });
    t.after(() => sandbox.close());

    await assert.rejects(sandbox.prepare(), new RegExp(`${preset} command policy requires seccomp`));
    assert.equal(fake.config, undefined);
  });
}

test('trusted-vm, which allows every Unix socket, starts on a Linux host without seccomp', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakeManager();
  fake.manager.checkDependenciesAsync = async () => ({
    warnings: ['seccomp not available - unix socket access not restricted'],
    errors: [],
  });
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    platform: 'linux',
    commandPolicy: resolveNativeSrtCommandPolicy('trusted-vm'),
    manager: fake.manager,
  });
  t.after(() => sandbox.close());

  await sandbox.prepare();
  assert.equal(fake.config?.network.allowAllUnixSockets, true);
});

test('recreated executors never grant reads through a replaced Git object directory', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'librechat-code-worktree-'));
  const root = join(parent, 'worktree');
  const gitSharedObjectDirectory = join(parent, 'source.git', 'objects');
  await mkdir(join(root, '.git'), { recursive: true });
  await mkdir(gitSharedObjectDirectory, { recursive: true });
  await symlink(gitSharedObjectDirectory, join(root, '.git', 'objects'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const fake = fakeManager();
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fake.manager,
  });
  t.after(() => sandbox.close());

  await sandbox.prepare();

  assert.equal(
    fake.config?.filesystem.allowRead?.includes(
      await realpath(gitSharedObjectDirectory),
    ),
    false,
  );
  assert.equal(
    fake.config?.filesystem.allowWrite?.includes(
      await realpath(gitSharedObjectDirectory),
    ),
    false,
  );
});

test('provides an isolated scratch directory to commands and restores the host environment', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const originalTmpdir = process.env.TMPDIR;
  const originalSrtTmpdir = process.env.CLAUDE_CODE_TMPDIR;
  const originalLegacySrtTmpdir = process.env.CLAUDE_TMPDIR;
  const fake = fakeManager();
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fake.manager,
  });

  const result = await sandbox.execute({
    ...request,
    maxOutputBytes: 1_024,
    command: 'touch "$TMPDIR/probe" && printf %s "$TMPDIR"',
  });

  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /librechat-code-srt-/);
  await access(join(result.stdout, 'probe'));
  assert.equal(fake.scratchSelectorSeenDuringWrap, result.stdout);
  assert.equal(process.env.TMPDIR, originalTmpdir);
  assert.equal(process.env.CLAUDE_CODE_TMPDIR, originalSrtTmpdir);
  assert.equal(process.env.CLAUDE_TMPDIR, originalLegacySrtTmpdir);
  await sandbox.close();
  await assert.rejects(access(result.stdout));
});

test('removes scratch storage when SRT initialization fails', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakeManager({ initializeError: new Error('init failed') });
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fake.manager,
  });

  await assert.rejects(sandbox.prepare(), /init failed/);
  const scratchDirectory = fake.config?.filesystem.allowWrite[1];
  assert.equal(typeof scratchDirectory, 'string');
  await assert.rejects(access(scratchDirectory!));
  assert.equal(fake.reset, true);
});

test('rejects workspaces nested inside SRT shared scratch storage', async t => {
  if (process.platform === 'win32') return;
  const sharedRoot = '/tmp/claude';
  await mkdir(sharedRoot, { recursive: true });
  const root = await mkdtemp(join(sharedRoot, 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fakeManager().manager,
  });

  await assert.rejects(
    sandbox.prepare(),
    (error: WorkspaceToolError) =>
      error.code === 'REGISTRATION_INVALID' &&
      /inherited writable path/.test(error.message),
  );
});

test('rejects a workspace that contains worker scratch storage', async () => {
  if (process.platform === 'win32') return;
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: tmpdir(),
    manager: fakeManager().manager,
  });

  await assert.rejects(
    sandbox.prepare(),
    (error: WorkspaceToolError) =>
      error.code === 'REGISTRATION_INVALID' &&
      /contain worker scratch storage/.test(error.message),
  );
  await sandbox.close();
});

test('keeps concurrent sandbox scratch directories independent', async t => {
  const firstRoot = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  const secondRoot = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(firstRoot, { recursive: true, force: true }));
  t.after(() => rm(secondRoot, { recursive: true, force: true }));
  let releaseWrap!: () => void;
  let wrapStarted!: () => void;
    const wrapStartedPromise = new Promise<void>(resolve => {
    wrapStarted = resolve;
  });
    const holdWrap = new Promise<void>(resolve => {
    releaseWrap = resolve;
  });
  const firstFake = fakeManager({
    async beforeWrap() {
      wrapStarted();
      await holdWrap;
    },
  });
  const secondFake = fakeManager();
  const firstSandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: firstRoot,
    manager: firstFake.manager,
  });
  const secondSandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: secondRoot,
    manager: secondFake.manager,
  });
  const firstExecution = firstSandbox.execute({
    ...request,
    command: 'printf first',
  });
  await wrapStartedPromise;
  await secondSandbox.prepare();
  const firstScratch = firstFake.config?.filesystem.allowWrite[1];
  const secondScratch = secondFake.config?.filesystem.allowWrite[1];
  assert.equal(typeof firstScratch, 'string');
  assert.equal(typeof secondScratch, 'string');
  assert.notEqual(firstScratch, secondScratch);
  assert.ok(!secondScratch!.startsWith(`${firstScratch}/`));
  releaseWrap();
  await firstExecution;
  await firstSandbox.close();
  await access(secondScratch!);
  await secondSandbox.close();
});

test('removes scratch storage after a command revokes traversal permissions', async t => {
  if (process.platform === 'win32') return;
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fakeManager().manager,
  });

  const result = await sandbox.execute({
    ...request,
    command:
      'printf %s "$TMPDIR"; mkdir -p "$TMPDIR/locked/deeper"; touch "$TMPDIR/locked/deeper/file"; chmod 000 "$TMPDIR/locked/deeper" "$TMPDIR/locked" "$TMPDIR"',
  });

  assert.equal(result.exitCode, 0);
  await sandbox.close();
  await assert.rejects(access(result.stdout));
});

test('scratch traversal never follows a descendant replaced after inspection', async t => {
  if (process.platform === 'win32') return;
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-scratch-race-'));
  const outside = await mkdtemp(join(tmpdir(), 'librechat-code-outside-'));
  const descendant = join(root, 'locked');
  const retired = join(root, 'retired');
  const outsideChild = join(outside, 'child');
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(descendant);
  await mkdir(outsideChild);
  await chmod(outside, 0o711);
  await chmod(outsideChild, 0o711);
  const rootHandle = await open(root, 'r');
  t.after(() => rootHandle.close());
  let swapped = false;

  await restoreScratchTraversal(rootHandle, {
    async afterEntryInspected(_directoryFd, name) {
      if (name !== 'locked' || swapped) return;
      swapped = true;
      await rename(descendant, retired);
      await symlink(outside, descendant, 'dir');
    },
  });

  assert.equal(swapped, true);
  assert.equal((await stat(outside)).mode & 0o777, 0o711);
  assert.equal((await stat(outsideChild)).mode & 0o777, 0o711);
});

test('scratch traversal removes command-created Darwin ACLs', async t => {
  if (process.platform !== 'darwin') return;
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fakeManager().manager,
  });
  const result = await sandbox.execute({
    ...request,
    command:
      'printf %s "$TMPDIR"; mkdir -p "$TMPDIR/locked/deeper"; touch "$TMPDIR/locked/deeper/file"; chmod +a "$USER deny list,search,delete_child" "$TMPDIR/locked" "$TMPDIR"; chmod 000 "$TMPDIR/locked" "$TMPDIR"',
  });

  assert.equal(result.exitCode, 0);
  await sandbox.close();
  await assert.rejects(access(result.stdout));
});

test('scratch traversal bounds descriptors and work across a deep tree', async t => {
  if (process.platform === 'win32') return;
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-scratch-depth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directories = [root];
  for (let depth = 0; depth < 100; depth += 1) {
    directories.push(join(directories[directories.length - 1], 'd'));
    await mkdir(directories[directories.length - 1]);
  }
  for (const directory of directories.slice(1).reverse()) {
    await chmod(directory, 0o000);
  }
  const rootHandle = await open(root, 'r');
  t.after(() => rootHandle.close());

  await restoreScratchTraversal(rootHandle);

    assert.equal(
        (await stat(directories[directories.length - 1])).mode & 0o777,
        0o700,
    );
});

test('scratch traversal rejects trees beyond its recovery depth limit', async t => {
  if (process.platform === 'win32') return;
    const root = await mkdtemp(
        join(tmpdir(), 'librechat-code-scratch-depth-limit-'),
    );
  t.after(() => rm(root, { recursive: true, force: true }));
  let directory = root;
  for (let depth = 0; depth < 129; depth += 1) {
    directory = join(directory, 'd');
    await mkdir(directory);
  }
  const rootHandle = await open(root, 'r');
  t.after(() => rootHandle.close());

  await assert.rejects(
    restoreScratchTraversal(rootHandle),
    /scratch cleanup exceeded its depth limit/,
  );
});

test('does not replace scratch state while cleanup remains pending', async t => {
  if (process.platform === 'win32') return;
  const workspace = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  const retained = await mkdtemp(join(tmpdir(), 'librechat-code-retained-'));
  const retainedHandle = await open(retained, 'r');
  t.after(() => retainedHandle.close());
  t.after(() => rm(retained, { recursive: true, force: true }));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: workspace,
    manager: fakeManager().manager,
  });
  const mutable = sandbox as unknown as {
    scratchDirectory?: string;
    scratchHandle?: typeof retainedHandle;
    createScratchDirectory(paths: string[]): Promise<string | undefined>;
  };
  mutable.scratchDirectory = retained;
  mutable.scratchHandle = retainedHandle;

  await assert.rejects(
    mutable.createScratchDirectory([]),
    /scratch cleanup is still pending/,
  );
  assert.equal(mutable.scratchDirectory, retained);
  assert.equal(mutable.scratchHandle, retainedHandle);
});

const proxyEnvironment = {
  HTTP_PROXY: 'http://upstream.invalid:8080',
  HTTPS_PROXY: 'http://upstream.invalid:8080',
  ALL_PROXY: 'socks5://upstream.invalid:1080',
  NO_PROXY: 'upstream.internal',
  http_proxy: 'http://upstream.invalid:8080',
  https_proxy: 'http://upstream.invalid:8080',
  all_proxy: 'socks5://upstream.invalid:1080',
  no_proxy: 'upstream.internal',
};
const windowsEnvironment = {
  SYSTEMROOT: 'C:\\Windows',
  SystemRoot: 'C:\\Windows',
  SYSTEMDRIVE: 'C:',
  windir: 'C:\\Windows',
  ComSpec: 'C:\\Windows\\System32\\cmd.exe',
  PATHEXT: '.COM;.EXE;.BAT;.CMD',
  TEMP: 'C:\\Temp',
  Temp: 'C:\\Temp',
  TMP: 'C:\\Temp',
  USERPROFILE: 'C:\\Users\\sandbox',
  HOMEDRIVE: 'C:',
  HOMEPATH: '\\Users\\sandbox',
  APPDATA: 'C:\\Users\\sandbox\\AppData\\Roaming',
  LOCALAPPDATA: 'C:\\Users\\sandbox\\AppData\\Local',
};

for (const platform of ['darwin', 'linux', 'win32'] as const) {
    test(`preserves required ${platform} environment names without allowing credentials`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fake = fakeManager();
    const credentials = {
      LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
      LIBRECHAT_CODE_HTTP_PROXY: 'worker-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      GITHUB_TOKEN: 'github-secret',
      HTTP_PROXY_TOKEN: 'proxy-secret',
      CUSTOM_PROXY: 'proxy-secret',
      SYSTEMROOT_TOKEN: 'runtime-secret',
      NODE_OPTIONS: '--require /host/private.js',
      LD_PRELOAD: '/host/private.so',
    };
    const sandbox = new NativeSrtWorkspaceCommandSandbox({
            workspaceRoot: root,
            platform,
            allowedDomains: ['github.com'],
      environment: {
                ...proxyEnvironment,
                ...windowsEnvironment,
                ...credentials,
        HtTp_PrOxY: 'http://mixed-case.invalid:8080',
                PATH: '/usr/bin',
                LC_ALL: 'C.UTF-8',
      },
      manager: fake.manager,
    });
    t.after(() => sandbox.close());
    await sandbox.prepare();
        const denied = new Set(
            fake.config?.credentials?.envVars
                ?.filter(({ mode }) => mode === 'deny')
                .map(({ name }) => name),
        );
        for (const name of [
            ...Object.keys(proxyEnvironment),
            'PATH',
            'LC_ALL',
        ]) {
            assert.equal(
                denied.has(name),
                false,
                `${name} must remain available`,
            );
    }
    for (const name of Object.keys(windowsEnvironment)) {
            assert.equal(
                denied.has(name),
                platform !== 'win32',
                `${name} must be platform-specific`,
            );
    }
    assert.equal(denied.has('HtTp_PrOxY'), platform !== 'win32');
    for (const name of Object.keys(credentials)) {
      assert.equal(denied.has(name), true, `${name} must remain denied`);
    }
    assert.deepEqual(fake.config?.network.allowedDomains, ['github.com']);
    assert.equal(fake.config?.network.strictAllowlist, true);
  });
}

test('uses SRT proxy values without restoring inherited proxies or credentials', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const wrappedEnvironment = {
        HTTP_PROXY: 'http://localhost:3128',
        HTTPS_PROXY: 'http://localhost:3128',
        ALL_PROXY: 'http://localhost:3128',
        NO_PROXY: 'localhost',
  };
  const fake = fakeManager({ wrappedEnvironment });
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    environment: { ...proxyEnvironment, GITHUB_TOKEN: 'host-secret' },
    manager: fake.manager,
  });
  t.after(() => sandbox.close());
  const result = await sandbox.execute({
        ...request,
        maxOutputBytes: 256,
        command:
            'printf "%s|%s|%s|%s|%s" "$HTTP_PROXY" "$HTTPS_PROXY" "$ALL_PROXY" "$NO_PROXY" "${GITHUB_TOKEN-unset}"',
  });
  assert.equal(result.exitCode, 0);
    assert.equal(
        result.stdout,
        `${Object.values(wrappedEnvironment).join('|')}|unset`,
    );
});

test('masks a host credential for only its injection host and restores the parent environment', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakeManager();
  const original = process.env.LIBRECHAT_CODE_TEST_CREDENTIAL;
  delete process.env.LIBRECHAT_CODE_TEST_CREDENTIAL;
  t.after(() => {
    if (original === undefined)
      delete process.env.LIBRECHAT_CODE_TEST_CREDENTIAL;
    else process.env.LIBRECHAT_CODE_TEST_CREDENTIAL = original;
  });
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    allowedDomains: ['github.com'],
    maskedEnvironment: {
      variables: [
        {
          name: 'LIBRECHAT_CODE_TEST_CREDENTIAL',
          extract: '^Authorization: Bearer (.+)$',
          injectHosts: ['github.com'],
        },
      ],
      async resolve() {
        return {
                    LIBRECHAT_CODE_TEST_CREDENTIAL:
                        'Authorization: Bearer real-secret',
        };
      },
    },
    manager: fake.manager,
  });

  const result = await sandbox.execute({
    ...request,
    command: 'printf %s "$LIBRECHAT_CODE_TEST_CREDENTIAL"',
  });

  assert.equal(
    fake.credentialSeenDuringWrap,
    'Authorization: Bearer real-secret',
  );
  assert.equal(result.stdout, 'Authorization: Bearer srt-sentinel');
  assert.equal(process.env.LIBRECHAT_CODE_TEST_CREDENTIAL, undefined);
  assert.deepEqual(fake.config?.network.tlsTerminate, {});
  assert.deepEqual(fake.config?.credentials?.envVars?.at(-1), {
    name: 'LIBRECHAT_CODE_TEST_CREDENTIAL',
    extract: '^Authorization: Bearer (.+)$',
    injectHosts: ['github.com'],
    mode: 'mask',
    onExtractNoMatch: 'error',
  });
});

test('passes upload credential routing to SRT while keeping the GitHub token masked', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = process.env.GH_TOKEN;
  const token = 'ghs_test_only_not_a_real_credential';
  const fake = fakeManager({
    wrappedEnvironment: { GH_TOKEN: 'fake_value_upload_sentinel' },
    beforeWrap: async () => {
      assert.equal(process.env.GH_TOKEN, token);
    },
  });
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    allowedDomains: [...GITHUB_ALLOWED_DOMAINS],
    maskedEnvironment: {
      variables: gitHubMaskedCredentialVariables('github.com'),
      async resolve() {
        return gitHubCommandCredentialEnvironment({ value: token });
      },
    },
    manager: fake.manager,
  });
  t.after(() => sandbox.close());

  const result = await sandbox.execute({
    ...request,
    command: 'printf %s "$GH_TOKEN"',
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'fake_value_upload_sentinel');
  assert.equal(process.env.GH_TOKEN, original);
  assert.deepEqual(
    fake.config?.credentials?.envVars?.find(variable => variable.name === 'GH_TOKEN'),
    {
      name: 'GH_TOKEN',
      extract: '^(.+)$',
      injectHosts: ['api.github.com', 'uploads.github.com'],
      mode: 'mask',
      onExtractNoMatch: 'error',
    },
  );
  assert.deepEqual(fake.config?.network.tlsTerminate, {});
});

test('keeps trusted public command context out of credential masking', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakeManager();
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    allowedDomains: ['github.com'],
    maskedEnvironment: {
      variables: [
        {
          name: 'LIBRECHAT_CODE_TEST_CREDENTIAL',
          injectHosts: ['github.com'],
        },
      ],
      async resolve() {
        return {
          LIBRECHAT_CODE_TEST_CREDENTIAL: 'real-secret',
          LIBRECHAT_CODE_TEST_PUBLIC_IDENTITY: 'lia[bot]',
        };
      },
      wrapCommand(command, _platform, environment) {
        assert.equal(
          environment.LIBRECHAT_CODE_TEST_PUBLIC_IDENTITY,
          'lia[bot]',
        );
        return `export LIBRECHAT_CODE_TEST_PUBLIC_IDENTITY="${environment.LIBRECHAT_CODE_TEST_PUBLIC_IDENTITY}"; ${command}`;
      },
    },
    manager: fake.manager,
  });

  const result = await sandbox.execute({
    ...request,
    command:
      'printf "%s|%s" "$LIBRECHAT_CODE_TEST_CREDENTIAL" "$LIBRECHAT_CODE_TEST_PUBLIC_IDENTITY"',
  });

  assert.equal(result.stdout, 'Authorization: Bearer srt-sentinel|lia[bot]');
  assert.ok(
    !fake.config?.credentials?.envVars?.some(
      variable => variable.name === 'LIBRECHAT_CODE_TEST_PUBLIC_IDENTITY',
    ),
  );
});

test('serializes credential handoff across concurrent sandbox instances', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = process.env.LIBRECHAT_CODE_TEST_CREDENTIAL;
  delete process.env.LIBRECHAT_CODE_TEST_CREDENTIAL;
  t.after(() => {
    if (original === undefined)
      delete process.env.LIBRECHAT_CODE_TEST_CREDENTIAL;
    else process.env.LIBRECHAT_CODE_TEST_CREDENTIAL = original;
  });
  let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>(resolve => {
    firstEntered = resolve;
  });
  let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => {
    releaseFirst = resolve;
  });
  let secondEntered = false;
  const first = fakeManager({
    async beforeWrap() {
      firstEntered();
      await firstGate;
    },
  });
  const second = fakeManager({
    async beforeWrap() {
      secondEntered = true;
    },
  });
  const sandbox = (
    manager: ReturnType<typeof fakeManager>['manager'],
    value: string,
  ) =>
    new NativeSrtWorkspaceCommandSandbox({
      workspaceRoot: root,
      allowedDomains: ['github.com'],
      maskedEnvironment: {
        variables: [
          {
            name: 'LIBRECHAT_CODE_TEST_CREDENTIAL',
            injectHosts: ['github.com'],
          },
        ],
        async resolve() {
          return { LIBRECHAT_CODE_TEST_CREDENTIAL: value };
        },
      },
      manager,
    });

  const firstExecution = sandbox(first.manager, 'first-secret').execute(
    request,
  );
  await firstEnteredPromise;
  const secondExecution = sandbox(second.manager, 'second-secret').execute(
    request,
  );
    await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(secondEntered, false);
  releaseFirst();
  await firstExecution;
  await secondExecution;

  assert.equal(first.credentialSeenDuringWrap, 'first-secret');
  assert.equal(second.credentialSeenDuringWrap, 'second-secret');
  assert.equal(process.env.LIBRECHAT_CODE_TEST_CREDENTIAL, undefined);
});

test('isolates Git from host-level global and system configuration', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fakeManager().manager,
  });

  const result = await sandbox.execute({
    ...request,
    command: 'printf "%s|%s" "$GIT_CONFIG_GLOBAL" "$GIT_CONFIG_NOSYSTEM"',
  });

  assert.equal(result.stdout, '/dev/null|1');
});

test('restores trusted Git LFS filters without reading host Git configuration', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakeManager({
    appendGitSafeDirectory: true,
    inheritedGitEnvironment: {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'include.path',
      GIT_CONFIG_VALUE_0: '/untrusted/host-config',
    },
  });
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    environment: {
      ...process.env,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'include.path',
      GIT_CONFIG_VALUE_0: '/untrusted/host-config',
    },
    manager: fake.manager,
  });

  const result = await sandbox.execute({
    ...request,
    maxOutputBytes: 256,
    command:
      'printf "%s|%s|%s|%s|%s|%s" "$(git config --get filter.lfs.clean)" "$(git config --get filter.lfs.smudge)" "$(git config --get filter.lfs.process)" "$(git config --get filter.lfs.required)" "$(git config --get safe.directory)" "$(git config --get include.path)"',
  });

  assert.equal(
    result.stdout,
    'git-lfs clean -- %f|git-lfs smudge -- %f|git-lfs filter-process|true|/workspace|',
  );
  assert.equal(fake.gitLfsRequiredSeenDuringWrap, 'true');
  const denied = fake.config?.credentials?.envVars?.map(({ name }) => name);
  assert.ok(!denied?.includes('GIT_CONFIG_COUNT'));
  assert.ok(!denied?.includes('GIT_CONFIG_KEY_0'));
  assert.ok(!denied?.includes('GIT_CONFIG_VALUE_0'));
});

test('filters environment names case-insensitively only on Windows', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakeManager();
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    platform: 'win32',
    environment: {
      PATH: '/usr/bin',
      Path: 'C:\\Windows\\System32',
      LC_API_TOKEN: 'secret',
      librechat_code_worker_token: 'secret',
      librechat_code_github_authorization: 'secret',
      git_config_count: '1',
    },
    maskedEnvironment: {
      variables: [
        {
          name: 'LIBRECHAT_CODE_GITHUB_AUTHORIZATION',
          injectHosts: ['github.com'],
        },
      ],
      async resolve() {
        return {};
      },
    },
    manager: fake.manager,
  });

  await sandbox.prepare();
  const denied = fake.config?.credentials?.envVars?.map(({ name }) => name);
  assert.ok(!denied?.includes('PATH'));
  assert.ok(!denied?.includes('Path'));
  assert.ok(!denied?.includes('LC_API_TOKEN'));
  assert.ok(denied?.includes('librechat_code_worker_token'));
  assert.ok(!denied?.includes('librechat_code_github_authorization'));
  assert.ok(!denied?.includes('git_config_count'));
});

test('fails closed when the configured POSIX shell is unavailable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    platform: 'linux',
    shellPath: join(root, 'missing-bash'),
    manager: fakeManager().manager,
  });

  await assert.rejects(
    sandbox.prepare(),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.code === 'COMMAND_UNAVAILABLE' &&
      /shell is unavailable/i.test(error.message),
  );
});

test('fails closed when SRT dependencies are unavailable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakeManager({ dependencyErrors: ['bubblewrap missing'] });
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fake.manager,
  });

  await assert.rejects(
    sandbox.prepare(),
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.code === 'COMMAND_UNAVAILABLE' &&
      /bubblewrap missing/.test(error.message),
  );
});

test('protects retained browser setup keys outside home from command reads and writes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-enrollment-protection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const state = join(root, 'state');
  await mkdir(workspace);
  await mkdir(state);
  const attempt = browserSetupAttemptPath(join(state, 'profile.json'));
  const paths = browserSetupProtectedPaths(attempt);
  await mkdir(paths[0], { mode: 0o700 });
  for (const path of [attempt, `${attempt}.lock`, `${attempt}.0123456789abcdef.tmp`])
    await writeFile(path, 'private setup state', { mode: 0o600 });
  const fake = fakeManager();
  const sandbox = new NativeSrtWorkspaceCommandSandbox({ workspaceRoot: workspace, protectedPaths: paths, manager: fake.manager });
  t.after(() => sandbox.close());
  await sandbox.prepare();
  for (const path of paths) {
    const canonical = await realpath(path);
    assert.ok(fake.config?.credentials?.files?.some(file => file.path === canonical && file.mode === 'deny'),
      'setup keys must be denied through the sandbox credential-file policy');
    assert.ok(fake.config?.filesystem.denyWrite.includes(canonical), 'commands must not replace setup state');
  }
});

test('refuses workspace roots that expose worker home or control files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  const controlDirectory = join(root, '.control');
  await mkdir(controlDirectory);
  const controlFile = join(controlDirectory, 'identity.json');
  await writeFile(controlFile, '{}');
  t.after(() => rm(root, { recursive: true, force: true }));

  await assert.rejects(
    new NativeSrtWorkspaceCommandSandbox({
      workspaceRoot: homedir(),
      manager: fakeManager().manager,
    }).prepare(),
    /cannot contain the worker home directory/i,
  );
  await assert.rejects(
    new NativeSrtWorkspaceCommandSandbox({
      workspaceRoot: root,
      protectedPaths: [controlFile],
      manager: fakeManager().manager,
    }).prepare(),
    /cannot contain worker control files/i,
  );
});

test('executes in the canonical workspace and bounds aggregate output', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  await mkdir(join(root, 'src'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fakeManager().manager,
  });

  assert.equal(sandbox.mutationFailuresAreAtomic, true);
  const { resources, ...result } = await sandbox.execute({
    ...request,
    command: "printf '1234567890'; printf 'abcdefghij' >&2",
    cwd: 'src',
    maxOutputBytes: 12,
  });
  assert.deepEqual(result, {
    protocolVersion: 1,
    operation: 'execute_command',
    workspaceId: 'primary',
    exitCode: 0,
    stdout: '123890',
    stderr: 'abchij',
    truncated: true,
    timedOut: false,
  });
  assert.equal(isWorkspaceCommandResources(resources), true);
});

test('retains real command summaries on both streams under the legacy combined budget', async t => {
    const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const sandbox = new NativeSrtWorkspaceCommandSandbox({
        workspaceRoot: root,
        manager: fakeManager().manager,
    });
    t.after(() => sandbox.close());
    const commandRequest = {
        ...request,
        maxOutputBytes: 256,
        command:
            "printf 'OUT\\n'; printf '%20000d' 0; printf '\\n42 tests passed\\n'; printf 'ERR\\n' >&2; printf '%20000d' 0 >&2; printf '\\nlate stderr summary\\n' >&2",
    };
    const result = await sandbox.execute(commandRequest);
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.equal(result.truncated, true);
    assert.ok(result.stdout.startsWith('OUT\n'));
    assert.ok(result.stderr.startsWith('ERR\n'));
    assert.ok(result.stdout.endsWith('\n42 tests passed\n'));
    assert.ok(result.stderr.endsWith('\nlate stderr summary\n'));
    assert.ok(result.stdout.includes('bytes omitted'));
    assert.ok(result.stderr.includes('bytes omitted'));
    assert.equal(isMeasuredWorkspaceToolResult(commandRequest, result), true);
});

test('partly filled command buffers retain final summaries regardless of stream order', async t => {
    const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const sandbox = new NativeSrtWorkspaceCommandSandbox({
        workspaceRoot: root,
        manager: fakeManager().manager,
    });
    t.after(() => sandbox.close());
    const summary = 'late stderr summary\n';
    const quiet = `printf '%109d' 0; printf 'late stderr summary\\n'`;
    const noisy = `printf '%20000d' 0`;
    for (const [command, stream] of [
        [`{ ${quiet}; } >&2; ${noisy}`, 'stderr'],
        [`${noisy}; { ${quiet}; } >&2`, 'stderr'],
        [`{ ${quiet}; }; ${noisy} >&2`, 'stdout'],
        [`${noisy} >&2; { ${quiet}; }`, 'stdout'],
    ] as const) {
        const commandRequest = { ...request, command, maxOutputBytes: 256 };
        const result = await sandbox.execute(commandRequest);
        assert.ok(result[stream].endsWith(summary));
        assert.equal(result.truncated, true);
        assert.equal(result.exitCode, 0);
        assert.equal(isMeasuredWorkspaceToolResult(commandRequest, result), true);
    }
});

test('quiet malformed command output is retained beside a noisy stream', async t => {
    const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const sandbox = new NativeSrtWorkspaceCommandSandbox({
        workspaceRoot: root,
        manager: fakeManager().manager,
    });
    t.after(() => sandbox.close());
    for (const [command, stream] of [
        ["printf '%20000d' 0; printf '\\377\\377' >&2", 'stderr'],
        ["printf '\\377\\377'; printf '%20000d' 0 >&2", 'stdout'],
    ] as const) {
        const commandRequest = { ...request, command, maxOutputBytes: 32 };
        const result = await sandbox.execute(commandRequest);
        assert.equal(result[stream], '\ufffd\ufffd');
        assert.equal(result.truncated, true);
        assert.equal(result.exitCode, 0);
        assert.equal(isMeasuredWorkspaceToolResult(commandRequest, result), true);
    }
});

test('sandbox annotations survive full stdout and remain bounded when stderr is noisy', async t => {
    const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fake = fakeManager();
    fake.manager.annotateStderrWithSandboxFailures = (_commandId, stderr) =>
        stderr + '\n<sandbox_violations>\ndenied write\n</sandbox_violations>';
    const sandbox = new NativeSrtWorkspaceCommandSandbox({
        workspaceRoot: root,
        manager: fake.manager,
    });
    t.after(() => sandbox.close());
    for (const stderrCommand of ['', "printf '%20000d' 0 >&2;"]) {
        const commandRequest = {
            ...request,
            maxOutputBytes: 512,
            command: `printf '%20000d' 0; ${stderrCommand} true`,
        };
        const result = await sandbox.execute(commandRequest);
        assert.ok(
            result.stderr.endsWith(
                '<sandbox_violations>\ndenied write\n</sandbox_violations>'
            )
        );
        assert.equal(isMeasuredWorkspaceToolResult(commandRequest, result), true);
        assert.equal(result.truncated, true);
    }
    fake.manager.annotateStderrWithSandboxFailures = () => {
        throw new Error('annotation unavailable');
    };
    const result = await sandbox.execute({
        ...request,
        maxOutputBytes: 128,
        command: "printf '%20000d' 0; printf 'child failure' >&2",
    });
    assert.equal(result.stderr, 'child failure');
});

test('timeout settlement keeps late diagnostics, signal, and truncation without widening the result', async t => {
    const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const sandbox = new NativeSrtWorkspaceCommandSandbox({
        workspaceRoot: root,
        manager: fakeManager().manager,
    });
    t.after(() => sandbox.close());
    const commandRequest = {
        ...request,
        maxOutputBytes: 128,
        timeoutMs: 100,
        command:
            "printf 'START\\n'; printf '%20000d' 0; printf '\\nlast progress\\n'; printf 'last failure' >&2; sleep 30",
    };
    const result = await sandbox.execute(commandRequest);
    assert.ok(result.stdout.startsWith('START\n'));
    assert.ok(result.stdout.endsWith('\nlast progress\n'));
    assert.equal(result.stderr, 'last failure');
    assert.equal(result.timedOut, true);
    assert.equal(result.truncated, true);
    assert.equal(result.exitCode, null);
    assert.equal(result.signal, 'SIGKILL');
    assert.equal(isMeasuredWorkspaceToolResult(commandRequest, result), true);
});

test('rejects an escaping or unavailable command working directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fakeManager().manager,
  });

  await assert.rejects(
    sandbox.execute({ ...request, cwd: '..' }),
    (error: unknown) =>
            error instanceof WorkspaceToolError &&
            error.code === 'INVALID_REQUEST',
  );
});

test('terminates detached command descendants before returning', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fakeManager().manager,
  });

  const result = await sandbox.execute({
    ...request,
    command: '(sleep 0.2; printf late > late.txt) >/dev/null 2>&1 &',
  });
  assert.equal(result.exitCode, 0);
    await new Promise(resolve => setTimeout(resolve, 350));
  await assert.rejects(access(join(root, 'late.txt')));
});

test('reports cancellation after command start as a potentially committed mutation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let commandStarted!: () => void;
    const commandStartedPromise = new Promise<void>(resolve => {
    commandStarted = resolve;
  });
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fakeManager().manager,
    spawnCommand(command, args, options) {
      const child = spawn(command, [...args], options);
      commandStarted();
      return child;
    },
  });
  const controller = new AbortController();
  const execution = sandbox.execute(
    { ...request, command: 'sleep 30' },
    controller.signal,
  );
  await commandStartedPromise;
  controller.abort();

  await assert.rejects(
    execution,
    (error: unknown) =>
      error instanceof WorkspaceToolError &&
      error.code === 'EXECUTION_ABORTED' &&
      error.mutationMayHaveCommitted === true &&
      error.requiresQuarantine === false,
  );
});

test('closes stdin immediately when the command protocol provides no input', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fakeManager().manager,
  });

  const result = await sandbox.execute({
    ...request,
    command: 'cat',
    timeoutMs: 10_000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
});

test('maps platform-native exit statuses into the bridge protocol range', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const spawnCommand = () => {
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    Object.assign(child, {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: undefined,
      kill: () => true,
    });
    queueMicrotask(() => child.emit('close', 300, null));
    return child;
  };
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    manager: fakeManager().manager,
    spawnCommand,
  });

  const result = await sandbox.execute(request);
  assert.equal(result.exitCode, 1);
});

test('cleans allocated command state exactly once on every execution exit', async t => {
  for (const outcome of [
    'abort-before-spawn',
    'spawn-throw',
    'close',
    'error',
    'abort-after-spawn',
    'timeout',
    'wrap-throw',
  ] as const) {
    for (const cleanupThrows of [false, true]) {
            await t.test(
                `${outcome}, cleanup throws: ${cleanupThrows}`,
                async t => {
                    const root = await mkdtemp(
                        join(tmpdir(), 'librechat-code-native-'),
                    );
        t.after(() => rm(root, { recursive: true, force: true }));
        const controller = new AbortController();
        let cleanupCalls = 0;
        let spawnCalls = 0;
        let allocated = false;
        const fake = fakeManager({
          async beforeWrap() {
                            if (outcome === 'wrap-throw')
                                throw new Error('wrap failed');
            allocated = true;
                            if (outcome === 'abort-before-spawn')
                                controller.abort();
          },
        });
        fake.manager.cleanupAfterCommand = () => {
          cleanupCalls += 1;
          assert.equal(allocated, true);
          allocated = false;
          if (cleanupThrows) throw new Error('cleanup failed');
        };
        const sandbox = new NativeSrtWorkspaceCommandSandbox({
          workspaceRoot: root,
          manager: fake.manager,
          spawnCommand() {
            spawnCalls += 1;
            assert.equal(allocated, true);
                            if (outcome === 'spawn-throw')
                                throw new Error('spawn failed');
                            const child =
                                new EventEmitter() as ChildProcessWithoutNullStreams;
            let closeQueued = false;
            const close = () => {
              if (!closeQueued) {
                closeQueued = true;
                                    queueMicrotask(() =>
                                        child.emit('close', null, 'SIGKILL'),
                                    );
              }
              return true;
            };
            Object.assign(child, {
              stdin: new PassThrough(),
              stdout: new PassThrough(),
              stderr: new PassThrough(),
              pid: undefined,
              kill: close,
            });
            queueMicrotask(() => {
              assert.equal(cleanupCalls, 0);
              if (outcome === 'error') {
                                    child.emit(
                                        'error',
                                        new Error('spawn failed'),
                                    );
              } else if (outcome === 'abort-after-spawn') {
                controller.abort();
              } else if (outcome === 'close') {
                child.emit('close', 0, null);
              }
            });
            return child;
          },
        });
        const execution = sandbox.execute(
          { ...request, timeoutMs: 10 },
          controller.signal,
        );
        if (outcome === 'close' || outcome === 'timeout') {
          const result = await execution;
                        assert.equal(
                            result.exitCode,
                            outcome === 'close' ? 0 : null,
                        );
          assert.equal(result.timedOut, outcome === 'timeout');
        } else {
                        await assert.rejects(
                            execution,
                            (error: unknown) =>
            error instanceof WorkspaceToolError &&
                                error.code ===
                                    (outcome.startsWith('abort')
              ? 'EXECUTION_ABORTED'
              : 'COMMAND_UNAVAILABLE') &&
                                error.mutationMayHaveCommitted ===
                                    (outcome === 'abort-after-spawn') &&
            error.requiresQuarantine ===
                                    (outcome === 'abort-after-spawn' &&
                                        process.platform === 'win32') &&
            (outcome.startsWith('abort') || (error.commandDiagnostic?.stage ===
              (outcome === 'wrap-throw' ? 'command_wrapping' : 'dispatch'))),
          );
        }
        assert.equal(
          spawnCalls,
                        outcome === 'abort-before-spawn' ||
                            outcome === 'wrap-throw'
                            ? 0
                            : 1,
                    );
                    assert.equal(
                        cleanupCalls,
                        outcome === 'wrap-throw' ? 0 : 1,
        );
        assert.equal(allocated, false);
        await sandbox.close();
        assert.equal(fake.reset, true);
                },
            );
    }
  }
});

test('a linked worktree lane may write only shared Git storage and its own metadata', async t => {
  const checkoutRoot = await realpath(await mkdtemp(join(tmpdir(), 'librechat-code-lane-')));
  t.after(() => rm(checkoutRoot, { recursive: true, force: true }));
  const commonGitDir = join(checkoutRoot, '.git');
  const lane = join(checkoutRoot, '.worktrees', 'task-a');
  const writableGitPaths = [
    join(commonGitDir, 'objects'),
    join(commonGitDir, 'refs'),
    join(commonGitDir, 'worktrees', 'task-a'),
  ];
  await Promise.all(
    [lane, ...writableGitPaths].map(path => mkdir(path, { recursive: true })),
  );
  const prepare = async (paths: string[], platform: NodeJS.Platform = 'linux') => {
    const fake = fakeManager();
    const sandbox = new NativeSrtWorkspaceCommandSandbox({
      workspaceRoot: lane,
      linkedWorktree: { checkoutRoot, commonGitDir, writableGitPaths: paths },
      environment: { PATH: '/usr/bin' },
      manager: fake.manager,
      platform,
    });
    t.after(() => sandbox.close());
    await sandbox.prepare();
    return fake.config!;
  };

  const config = await prepare(writableGitPaths);
  assert.deepEqual(config.filesystem.allowWrite.slice(0, 4), [lane, ...writableGitPaths]);
  assert.ok(!config.filesystem.allowWrite.includes(commonGitDir));
  assert.ok(config.filesystem.allowRead?.includes(commonGitDir));
  // Deeper read denies make SRT re-bind each writable Git directory after the
  // read-only bind of the common directory (Linux tmpfs re-binding order).
  for (const path of writableGitPaths) {
    assert.ok(config.filesystem.denyRead.includes(path), path);
  }
  assert.ok(!config.filesystem.denyRead.includes(join(commonGitDir, 'lfs')));
  const darwin = await prepare(writableGitPaths, 'darwin');
  for (const path of writableGitPaths) {
    assert.ok(!darwin.filesystem.denyRead.includes(path), path);
  }
  const gitGuard = config.filesystem.allowRead?.find(path => path.includes('librechat-code-git-'));
  assert.ok(gitGuard, 'lane Git guard must be readable');
  assert.ok(!config.filesystem.allowWrite.includes(gitGuard));
  assert.ok(config.filesystem.denyWrite.includes(gitGuard));
  assert.equal((await stat(join(gitGuard, 'git'))).mode & 0o222, 0);

  const probed = fakeManager();
  const prober = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: lane,
    linkedWorktree: { checkoutRoot, commonGitDir, writableGitPaths },
    environment: { PATH: '/usr/bin' },
    manager: probed.manager,
  });
  t.after(() => prober.close());
  const dataDirectory = await prober.createExecutionDirectory();
  await prober.executeProgrammatic(request, dataDirectory, undefined, { probe: true });
  assert.ok(probed.customConfigSeenDuringWrap?.filesystem?.allowRead?.includes(commonGitDir));
  assert.ok(!probed.customConfigSeenDuringWrap?.filesystem?.allowWrite?.includes(commonGitDir));
  const probeGuard = probed.config?.filesystem.allowRead?.find(path => path.includes('librechat-code-git-'));
  assert.ok(probeGuard);
  assert.ok(probed.customConfigSeenDuringWrap?.filesystem?.allowRead?.includes(probeGuard));
  assert.ok(probed.customConfigSeenDuringWrap?.filesystem?.denyWrite?.includes(probeGuard));

  await assert.rejects(
    prepare([commonGitDir]),
    (error: unknown) =>
      error instanceof WorkspaceToolError && error.code === 'REGISTRATION_INVALID',
  );

  const siblingMetadata = join(commonGitDir, 'worktrees', 'task-b');
  await mkdir(siblingMetadata, { recursive: true });
  await rm(join(commonGitDir, 'objects'), { recursive: true });
  await symlink(siblingMetadata, join(commonGitDir, 'objects'));
  await assert.rejects(
    prepare(writableGitPaths),
    (error: unknown) =>
      error instanceof WorkspaceToolError && error.code === 'REGISTRATION_INVALID',
  );
});

test('lane commands put the read-only Git guard ahead of the ordinary PATH', async t => {
  if (process.platform === 'win32') return t.skip('lane Git guard requires POSIX');
  const checkoutRoot = await realpath(await mkdtemp(join(tmpdir(), 'librechat-code-guard-')));
  t.after(() => rm(checkoutRoot, { recursive: true, force: true }));
  const commonGitDir = join(checkoutRoot, '.git');
  const lane = join(checkoutRoot, '.worktrees', 'task-a');
  const writableGitPaths = [join(commonGitDir, 'objects'), join(commonGitDir, 'worktrees', 'task-a')];
  await Promise.all([lane, ...writableGitPaths].map(path => mkdir(path, { recursive: true })));
  const fake = fakeManager();
  let commandPath: string | undefined;
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: lane,
    linkedWorktree: { checkoutRoot, commonGitDir, writableGitPaths },
    environment: { PATH: '/usr/bin:/bin' },
    manager: fake.manager,
    spawnCommand(command, args, options) {
      commandPath = options.env?.PATH;
      return spawn(command, args, options);
    },
  });
  t.after(() => sandbox.close());
  const result = await sandbox.execute({ ...request, command: 'git --version' });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /git version/);
  const guard = fake.config?.filesystem.allowRead?.find(path => path.includes('librechat-code-git-'));
  assert.ok(guard);
  assert.ok(commandPath?.startsWith(`${guard}:`));
  await sandbox.close();
  await assert.rejects(stat(guard), { code: 'ENOENT' });
});

test('linked worktree Git guard is removed when sandbox initialization fails', async t => {
  if (process.platform === 'win32') return t.skip('lane Git guard requires POSIX');
  const checkoutRoot = await realpath(await mkdtemp(join(tmpdir(), 'librechat-code-failed-guard-')));
  t.after(() => rm(checkoutRoot, { recursive: true, force: true }));
  const commonGitDir = join(checkoutRoot, '.git');
  const lane = join(checkoutRoot, '.worktrees', 'task-a');
  const objects = join(commonGitDir, 'objects');
  await Promise.all([lane, objects].map(path => mkdir(path, { recursive: true })));
  const fake = fakeManager({ initializeError: new Error('init failed') });
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: lane,
    linkedWorktree: { checkoutRoot, commonGitDir, writableGitPaths: [objects] },
    manager: fake.manager,
  });
  await assert.rejects(sandbox.prepare(), /init failed/);
  const guard = fake.config?.filesystem.allowRead?.find(path => path.includes('librechat-code-git-'));
  assert.ok(guard);
  await assert.rejects(stat(guard), { code: 'ENOENT' });
  await sandbox.close();
});

test('linked worktree Git guard refuses Windows rather than admitting an unguarded lane', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-win-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    linkedWorktree: {
      checkoutRoot: root,
      commonGitDir: join(root, '.git'),
      writableGitPaths: [join(root, '.git', 'objects')],
    },
    platform: 'win32',
    manager: fakeManager().manager,
  });
  await assert.rejects(sandbox.prepare(), (error: unknown) =>
    error instanceof WorkspaceToolError && error.code === 'COMMAND_UNAVAILABLE' &&
    /POSIX host/.test(error.message),
  );
  await sandbox.close();
});

test('non-lane roots deny their own executable Git metadata at initialization', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'librechat-code-gitmeta-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const gitDir = join(root, '.git');
  await mkdir(join(gitDir, 'hooks'), { recursive: true });
  await writeFile(join(gitDir, 'config'), '[core]\n');
  await writeFile(join(gitDir, 'config.worktree'), '[core]\n');
  // A submodule Git directory (identified by its HEAD file) and a nested one.
  // This submodule has no config.worktree, so it is not denied one.
  await mkdir(join(gitDir, 'modules', 'sub', 'modules', 'inner'), { recursive: true });
  await writeFile(join(gitDir, 'modules', 'sub', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(join(gitDir, 'modules', 'sub', 'config'), '[core]\n');
  await writeFile(
    join(gitDir, 'modules', 'sub', 'modules', 'inner', 'HEAD'),
    'ref: refs/heads/main\n',
  );
  // A linked worktree's per-worktree metadata: an existing commondir and
  // config.worktree are both denied.
  await mkdir(join(gitDir, 'worktrees', 'wt'), { recursive: true });
  await writeFile(join(gitDir, 'worktrees', 'wt', 'commondir'), '../..\n');
  await writeFile(join(gitDir, 'worktrees', 'wt', 'config.worktree'), '[core]\n');

  const fake = fakeManager();
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    environment: { PATH: '/usr/bin', LANG: 'C.UTF-8' },
    manager: fake.manager,
  });
  t.after(() => sandbox.close());
  await sandbox.prepare();

  const denyWrite = fake.config?.filesystem.denyWrite ?? [];
  for (const relativePath of [
    '.git/hooks',
    '.git/config',
    '.git/config.worktree',
    '.git/modules/sub/hooks',
    '.git/modules/sub/config',
    '.git/modules/sub/modules/inner/hooks',
    '.git/modules/sub/modules/inner/config',
    '.git/worktrees/wt/config.worktree',
    '.git/worktrees/wt/commondir',
  ]) {
    assert.ok(denyWrite.includes(join(root, relativePath)), relativePath);
  }
  // Deny-if-exists paths are skipped when absent: masking them with an empty
  // bind would make Git read a broken redirect or config from every command.
  assert.ok(!denyWrite.includes(join(gitDir, 'commondir')));
  assert.ok(!denyWrite.includes(join(gitDir, 'modules', 'sub', 'config.worktree')));
});

test('ordinary root commands deny Git metadata created after initialization', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'librechat-code-gitmeta-late-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakeManager();
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    environment: { PATH: '/usr/bin', LANG: 'C.UTF-8' },
    manager: fake.manager,
  });
  t.after(() => sandbox.close());
  await sandbox.prepare();
  const session = fake.config!.filesystem;
  const gitDir = join(root, '.git');
  assert.ok(!session.denyWrite.some(path => path.startsWith(gitDir)));

  // The host initializes the repository and adds a submodule and a linked
  // worktree while the worker keeps running.
  await mkdir(join(gitDir, 'hooks'), { recursive: true });
  await writeFile(join(gitDir, 'config'), '[core]\n');
  await mkdir(join(gitDir, 'modules', 'late'), { recursive: true });
  await writeFile(join(gitDir, 'modules', 'late', 'HEAD'), 'ref: refs/heads/main\n');
  await mkdir(join(gitDir, 'worktrees', 'late'), { recursive: true });
  await writeFile(join(gitDir, 'worktrees', 'late', 'commondir'), '../..\n');

  const result = await sandbox.execute(request);
  assert.equal(result.exitCode, 0);
  const filesystem = fake.customConfigSeenDuringWrap?.filesystem;
  for (const relativePath of [
    '.git/hooks',
    '.git/config',
    '.git/modules/late/hooks',
    '.git/modules/late/config',
    '.git/worktrees/late/commondir',
  ]) {
    assert.ok(filesystem?.denyWrite.includes(join(root, relativePath)), relativePath);
  }
  // Only denyWrite differs from the session policy: a repository that appears
  // while the worker runs is not made a writable path of its own.
  assert.deepEqual({ ...filesystem, denyWrite: session.denyWrite }, session);
});

test('only the .git directory found at initialization is a writable path of its own', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'librechat-code-gitdir-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const filesystemFor = async (root: string, change?: () => Promise<void>) => {
    const fake = fakeManager();
    const sandbox = new NativeSrtWorkspaceCommandSandbox({
      workspaceRoot: root,
      environment: { PATH: '/usr/bin', LANG: 'C.UTF-8' },
      manager: fake.manager,
    });
    t.after(() => sandbox.close());
    await sandbox.prepare();
    const session = fake.config!.filesystem.allowWrite;
    await change?.();
    assert.equal((await sandbox.execute(request)).exitCode, 0);
    const first = fake.customConfigSeenDuringWrap?.filesystem?.allowWrite ?? session;
    assert.equal((await sandbox.execute(request)).exitCode, 0);
    return { session, first, second: fake.customConfigSeenDuringWrap?.filesystem?.allowWrite ?? session };
  };
  const outside = join(base, 'outside');
  await mkdir(outside);

  const kept = join(base, 'kept');
  await mkdir(join(kept, '.git'), { recursive: true });
  const stays = await filesystemFor(kept);
  assert.ok(stays.session.includes(join(kept, '.git')));
  assert.deepEqual(stays.first, stays.session);

  // Another directory under the same name is not the one that was mounted.
  const replaced = join(base, 'replaced');
  await mkdir(join(replaced, '.git'), { recursive: true });
  const swapped = await filesystemFor(replaced, async () => {
    await rename(join(replaced, '.git'), join(replaced, '.git-aside'));
    await mkdir(join(replaced, '.git'));
  });
  assert.ok(swapped.session.includes(join(replaced, '.git')));
  assert.ok(!swapped.first.includes(join(replaced, '.git')));
  assert.ok(!swapped.second.includes(join(replaced, '.git')));

  // A link is never bound, at initialization or later: it would make its target writable.
  const linked = join(base, 'linked');
  await mkdir(linked);
  await symlink(outside, join(linked, '.git'));
  const link = await filesystemFor(linked);
  assert.ok(!link.session.includes(join(linked, '.git')));
  assert.ok(!link.first.includes(join(linked, '.git')));

  const later = join(base, 'later');
  await mkdir(join(later, '.git'), { recursive: true });
  const relinked = await filesystemFor(later, async () => {
    await rename(join(later, '.git'), join(later, '.git-aside'));
    await symlink(outside, join(later, '.git'));
  });
  assert.ok(!relinked.first.includes(join(later, '.git')));
});

test('a root command fails closed when its Git metadata cannot be inspected', async t => {
  if (process.getuid?.() === 0) {
    t.skip('directory permissions do not restrict root');
    return;
  }
  const root = await realpath(await mkdtemp(join(tmpdir(), 'librechat-code-gitmeta-denied-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modules = join(root, '.git', 'modules');
  await mkdir(modules, { recursive: true });
  await writeFile(join(root, '.git', 'config'), '[core]\n');
  const fake = fakeManager();
  const sandbox = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    environment: { PATH: '/usr/bin', LANG: 'C.UTF-8' },
    manager: fake.manager,
  });
  t.after(() => sandbox.close());
  await sandbox.prepare();

  await chmod(modules, 0o000);
  try {
    await assert.rejects(
      sandbox.execute(request),
      (error: unknown) =>
        error instanceof WorkspaceToolError && error.code === 'COMMAND_UNAVAILABLE',
    );
  } finally {
    await chmod(modules, 0o700);
  }
});

test('a new set of secrets begins with a clean start, and the same set reuses it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-secrets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { manager } = fakeManager();
  const starts: SandboxRuntimeConfig[] = [];
  const events: string[] = [];
  const seen: Array<string | undefined> = [];
  const initialize = manager.initialize.bind(manager);
  manager.initialize = async (config, callback) => { starts.push(config); events.push('start'); await initialize(config, callback); };
  const reset = manager.reset.bind(manager);
  manager.reset = async () => { events.push('reset'); await reset(); };
  const wrap = manager.wrapWithSandboxArgv.bind(manager);
  manager.wrapWithSandboxArgv = async (...args) => { seen.push(process.env.SHOP_KEY); events.push('run'); return wrap(...args); };
  const sandbox = new NativeSrtWorkspaceCommandSandbox({ workspaceRoot: root, manager, environment: { SHOP_KEY: 'from-the-host' } });
  const secret = { name: 'SHOP_KEY', value: 'made-up-value-0123456789', hosts: ['api.example.test'] };
  const run = async (secrets?: Array<typeof secret>, command = 'true') => {
    events.length = 0;
    const result = await sandbox.execute({ ...request, command, maxOutputBytes: 1024 }, undefined, { secrets });
    return { result, events: [...events] };
  };

  assert.deepEqual((await run()).events, ['start', 'run']);
  const { result, events: first } = await run([secret], `printf 'out ${secret.value}'; printf 'err ${secret.value}' >&2`);
  assert.deepEqual(first, ['reset', 'start', 'run']);
  assert.equal(result.stdout, 'out [secret]');
  assert.equal(result.stderr, 'err [secret]');
  assert.deepEqual((await run([secret])).events, ['run']);
  assert.deepEqual((await run([{ ...secret, value: 'made-up-value-of-another-agent' }])).events, ['reset', 'start', 'run']);
  assert.deepEqual((await run()).events, ['reset', 'start', 'run']);
  assert.deepEqual((await run([])).events, ['run']);
  assert.deepEqual(seen, [undefined, secret.value, secret.value, 'made-up-value-of-another-agent', undefined, undefined]);
  assert.equal(process.env.SHOP_KEY, undefined);

  const [plain, withSecret, , again] = starts;
  assert.equal(plain!.network.tlsTerminate, undefined);
  assert.deepEqual(again, plain);
  assert.deepEqual(withSecret!.network, { ...plain!.network, tlsTerminate: {} });
  assert.deepEqual(withSecret!.credentials?.envVars?.filter(({ name }) => name === 'SHOP_KEY'), [
    { name: 'SHOP_KEY', mode: 'mask', injectHosts: ['api.example.test'] },
  ]);
  assert.equal(JSON.stringify(starts).includes(secret.value), false);
});

test('a clean start that fails fences the executor before the command runs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-secrets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { manager } = fakeManager();
  const sandbox = new NativeSrtWorkspaceCommandSandbox({ workspaceRoot: root, manager });
  await sandbox.prepare();
  const initialize = manager.initialize;
  manager.initialize = async () => { throw new Error('no start'); };
  const secrets = [{ name: 'SHOP_KEY', value: 'made-up-value-0123456789', hosts: ['api.example.test'] }];
  const command = { ...request, command: `touch ${join(root, 'ran')}` };
  await assert.rejects(sandbox.execute(command, undefined, { secrets }), { code: 'COMMAND_UNAVAILABLE', mutationMayHaveCommitted: false });
  await assert.rejects(access(join(root, 'ran')), { code: 'ENOENT' });
  manager.initialize = initialize;
  await assert.rejects(sandbox.execute(command), { code: 'COMMAND_UNAVAILABLE' });
});
