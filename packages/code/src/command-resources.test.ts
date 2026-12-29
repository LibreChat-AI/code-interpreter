import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { commandResourcesEnabled, meterCommand, readOomKills } from './command-resources.js';
import { LaneGitWorkspaceTools } from './lane-git.js';
import { NativeSrtWorkspaceCommandSandbox } from './native-sandbox.js';
import {
  isMeasuredWorkspaceToolResult,
  isValidBridgeWorkspaceToolCapabilities,
  isWorkspaceCommandResources,
  isWorkspaceToolResult,
} from './protocol.js';
import { BridgeWorker } from './worker.js';

import type { TestContext } from 'node:test';
import type {
  WorkspaceCommandResultFeature,
  WorkspaceExecuteCommandRequest,
  WorkspaceExecuteCommandResult,
} from './protocol.js';
import type { WorkspaceToolExecutor } from './workspace.js';

const linux = process.platform === 'linux';
const incarnationId = 'incarnation-00000001';
const commandRequest: WorkspaceExecuteCommandRequest = {
  protocolVersion: 1,
  operation: 'execute_command',
  workspaceId: 'primary',
  command: 'printf ok',
  timeoutMs: 20_000,
  maxOutputBytes: 4096,
};

async function scratch(t: TestContext, prefix: string): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** `/proc/<pid>/stat` with the fields the meter reads; the rest are zero. */
function statLine(pid: number, name: string, cpu: [number, number, number, number], threads: number): string {
  const fields = Array<number | string>(50).fill(0);
  fields[0] = 'S';
  [fields[11], fields[12], fields[13], fields[14]] = cpu;
  fields[17] = threads;
  return `${pid} (${name}) ${fields.join(' ')}\n`;
}

async function procEntry(
  procRoot: string,
  pid: number,
  entry: { name: string; cpu: [number, number, number, number]; residentKb?: number; children: Record<number, string> },
): Promise<void> {
  const threads = Object.keys(entry.children);
  await mkdir(join(procRoot, String(pid)), { recursive: true });
  await writeFile(join(procRoot, String(pid), 'stat'), statLine(pid, entry.name, entry.cpu, threads.length));
  await writeFile(
    join(procRoot, String(pid), 'status'),
    `Name:\t${entry.name}\n${entry.residentKb == null ? '' : `VmRSS:\t${String(entry.residentKb).padStart(8)} kB\n`}Threads:\t${threads.length}\n`,
  );
  for (const tid of threads) {
    await mkdir(join(procRoot, String(pid), 'task', tid), { recursive: true });
    await writeFile(join(procRoot, String(pid), 'task', tid, 'children'), entry.children[Number(tid)]);
  }
}

/** A procfs holding a three-process command (pid 100) and the host OOM counter. */
async function fixtureProc(t: TestContext, oomKills: number | null = 3): Promise<string> {
  const procRoot = await scratch(t, 'command-resources-proc-');
  await writeFile(join(procRoot, 'vmstat'), `nr_free_pages 1\n${oomKills == null ? '' : `oom_kill ${oomKills}\n`}pgfault 9\n`);
  await procEntry(procRoot, process.pid, { name: 'node', cpu: [0, 0, 0, 0], children: { [process.pid]: '' } });
  await procEntry(procRoot, 100, { name: 'bash', cpu: [5, 3, 20, 10], residentKb: 2048, children: { 100: '101 ' } });
  // Spawned its child from a second thread, and has a name that looks like more fields.
  await procEntry(procRoot, 101, { name: 'my (odd) name', cpu: [7, 1, 0, 0], residentKb: 10_240, children: { 101: '', 102: '103 ' } });
  await procEntry(procRoot, 103, { name: 'zombie', cpu: [1, 0, 0, 0], children: { 103: '' } });
  return procRoot;
}

test('the opt-out is a flag or an explicit false, and any other value fails startup', () => {
  assert.equal(commandResourcesEnabled({ optOut: false }), true);
  assert.equal(commandResourcesEnabled({ optOut: false, enabled: ' TRUE ' }), true);
  assert.equal(commandResourcesEnabled({ optOut: false, enabled: '' }), true);
  assert.equal(commandResourcesEnabled({ optOut: true }), false);
  assert.equal(commandResourcesEnabled({ optOut: false, enabled: 'false' }), false);
  assert.throws(() => commandResourcesEnabled({ optOut: false, enabled: '0' }), /must be true or false/);
});

test('a host that is not Linux reports the duration and nothing it cannot measure', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 1_000;
  for (const platform of ['darwin', 'win32'] as const) {
    const meter = meterCommand(100, { platform, now: () => clock });
    clock += 2_345;
    t.mock.timers.tick(10_000);
    assert.deepEqual(meter.finish({ exitCode: null, signal: 'SIGKILL', timedOut: false }), { durationMs: 2_345 });
  }
});

test('memory and CPU are summed over the whole process tree, and sampling stops with the command', async (t) => {
  const procRoot = await fixtureProc(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0;
  const meter = meterCommand(100, { platform: 'linux', procRoot, now: () => clock });

  t.mock.timers.tick(99);
  await procEntry(procRoot, 101, { name: 'my (odd) name', cpu: [7, 1, 0, 0], residentKb: 20_480, children: { 101: '', 102: '103 ' } });
  t.mock.timers.tick(1);
  await procEntry(procRoot, 101, { name: 'my (odd) name', cpu: [9, 1, 0, 0], residentKb: 4096, children: { 101: '', 102: '103 ' } });
  t.mock.timers.tick(200);

  meter.stop();
  await procEntry(procRoot, 101, { name: 'my (odd) name', cpu: [900, 1, 0, 0], residentKb: 999_999, children: { 101: '', 102: '103 ' } });
  t.mock.timers.tick(60_000);
  clock = 301;
  assert.deepEqual(meter.finish({ exitCode: 0, timedOut: false }), {
    durationMs: 301,
    cpuMs: (5 + 3 + 20 + 10 + 9 + 1 + 1) * 10,
    peakMemoryBytes: (2048 + 20_480) * 1024,
    oomKilled: false,
  });
});

test('a sample is never followed by another sooner than fifty times its own cost', async (t) => {
  const procRoot = await fixtureProc(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0;
  // Every reading of the clock moves it 40 ms, so each sample appears to cost 40 ms.
  const meter = meterCommand(100, { platform: 'linux', procRoot, now: () => (clock += 40) });
  t.mock.timers.tick(100);
  await procEntry(procRoot, 100, { name: 'bash', cpu: [5, 3, 20, 10], residentKb: 50_000, children: { 100: '101 ' } });
  t.mock.timers.tick(1_999);
  assert.equal(meter.finish({ exitCode: 0, timedOut: false }).peakMemoryBytes, (2048 + 10_240) * 1024);
});

test('no sample means no memory or CPU figure, on a short command or without child lists', async (t) => {
  const procRoot = await fixtureProc(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const short = meterCommand(100, { platform: 'linux', procRoot, now: () => 0 });
  t.mock.timers.tick(99);
  assert.deepEqual(short.finish({ exitCode: 0, timedOut: false }), { durationMs: 0, oomKilled: false });

  const gone = meterCommand(4242, { platform: 'linux', procRoot, now: () => 0 });
  t.mock.timers.tick(10_000);
  assert.deepEqual(gone.finish({ exitCode: 0, timedOut: false }), { durationMs: 0, oomKilled: false });

  await rm(join(procRoot, String(process.pid)), { recursive: true });
  const blind = meterCommand(100, { platform: 'linux', procRoot, now: () => 0 });
  t.mock.timers.tick(10_000);
  assert.deepEqual(blind.finish({ exitCode: 0, timedOut: false }), { durationMs: 0, oomKilled: false });
});

test('an out-of-memory kill needs the kernel counter to move and the command to end by a kill it was not sent', async (t) => {
  const outcomes = [
    { outcome: { exitCode: 137, timedOut: false }, expected: true },
    { outcome: { exitCode: null, signal: 'SIGKILL', timedOut: false }, expected: true },
    // The worker's own timeout kill, and ends that are not a kill at all, are left unattributed.
    { outcome: { exitCode: null, signal: 'SIGKILL', timedOut: true }, expected: undefined },
    { outcome: { exitCode: null, signal: 'SIGTERM', timedOut: false }, expected: undefined },
    { outcome: { exitCode: 2, timedOut: false }, expected: undefined },
    { outcome: { exitCode: 0, timedOut: false }, expected: undefined },
  ];
  for (const { outcome, expected } of outcomes) {
    const procRoot = await fixtureProc(t, 3);
    const meter = meterCommand(100, { platform: 'linux', procRoot });
    await writeFile(join(procRoot, 'vmstat'), 'oom_kill 4\n');
    const resources = meter.finish(outcome);
    assert.equal(resources.oomKilled, expected, JSON.stringify(outcome));
    assert.equal('oomKilled' in resources, expected !== undefined, JSON.stringify(outcome));
  }

  const quiet = await fixtureProc(t, 3);
  assert.equal(meterCommand(100, { platform: 'linux', procRoot: quiet }).finish({ exitCode: 137, timedOut: false }).oomKilled, false);

  const uncounted = await fixtureProc(t, null);
  assert.equal(readOomKills(uncounted), undefined);
  assert.equal('oomKilled' in meterCommand(100, { platform: 'linux', procRoot: uncounted }).finish({ exitCode: 137, timedOut: false }), false);

  const vanished = await fixtureProc(t, 3);
  const meter = meterCommand(100, { platform: 'linux', procRoot: vanished });
  await rm(join(vanished, 'vmstat'));
  assert.equal('oomKilled' in meter.finish({ exitCode: 137, timedOut: false }), false);
});

test('only whole non-negative figures and a boolean are valid resources', () => {
  for (const valid of [{}, { durationMs: 0 }, { durationMs: 12, cpuMs: 30, peakMemoryBytes: 2 ** 40, oomKilled: true }, { oomKilled: false }]) {
    assert.equal(isWorkspaceCommandResources(valid), true, JSON.stringify(valid));
  }
  for (const invalid of [
    null, [], 'x', { durationMs: -1 }, { durationMs: 1.5 }, { cpuMs: '3' }, { peakMemoryBytes: Number.MAX_SAFE_INTEGER + 1 },
    { oomKilled: 'true' }, { oomKilled: null }, { durationMs: undefined }, { durationMs: 1, host: 'name' },
  ]) {
    assert.equal(isWorkspaceCommandResources(invalid), false, JSON.stringify(invalid));
  }
});

test('resources are valid on what a sandbox hands the worker, never inside a result on the wire', () => {
  const result = { protocolVersion: 1, operation: 'execute_command', workspaceId: 'primary', exitCode: 0, stdout: '', stderr: '', truncated: false, timedOut: false };
  assert.equal(isMeasuredWorkspaceToolResult(commandRequest, result), true);
  assert.equal(isMeasuredWorkspaceToolResult(commandRequest, { ...result, resources: { durationMs: 4 } }), true);
  assert.equal(isMeasuredWorkspaceToolResult(commandRequest, { ...result, resources: { durationMs: 4, note: 'x' } }), false);
  assert.equal(isMeasuredWorkspaceToolResult(commandRequest, { ...result, resources: { durationMs: 4 }, other: 1 }), false);
  assert.equal(isWorkspaceToolResult(commandRequest, result), true);
  assert.equal(isWorkspaceToolResult(commandRequest, { ...result, resources: { durationMs: 4 } }), false);
  const read = { protocolVersion: 1, operation: 'read_file', workspaceId: 'primary', path: 'a.txt' } as const;
  const content = { ...read, content: '', startLine: 1, endLine: 1, truncated: false };
  assert.equal(isMeasuredWorkspaceToolResult(read, content), true);
  assert.equal(isMeasuredWorkspaceToolResult(read, { ...content, resources: { durationMs: 4 } }), false);
});

test('command result features are a non-empty set of known names on a worker that runs commands', () => {
  const capabilities = (operations: string[], commandResultFeatures: unknown) => ({
    protocolVersion: 1, operations, workspaces: [{ id: 'primary' }], commandResultFeatures,
  });
  for (const features of [['lane_git'], ['resources'], ['lane_git', 'resources'], ['resources', 'lane_git']]) {
    assert.equal(isValidBridgeWorkspaceToolCapabilities(capabilities(['read_file', 'execute_command'], features)), true, JSON.stringify(features));
  }
  for (const features of [[], ['resources', 'resources'], ['other'], ['resources', 'other'], 'resources', null, [true]]) {
    assert.equal(isValidBridgeWorkspaceToolCapabilities(capabilities(['read_file', 'execute_command'], features)), false, JSON.stringify(features));
  }
  assert.equal(isValidBridgeWorkspaceToolCapabilities(capabilities(['read_file'], ['resources'])), false);
});

test('a real process tree is measured from outside it', { skip: !linux }, async () => {
  const child = spawn('/bin/bash', ['-c', `bash -c 'x=$(head -c 60000000 /dev/zero | tr "\\0" a); sleep 1.5; true' & wait`], {
    detached: true,
    stdio: 'ignore',
  });
  const meter = meterCommand(child.pid);
  const [exitCode, signal] = (await once(child, 'close')) as [number | null, string | null];
  const resources = meter.finish({ exitCode, signal, timedOut: false });
  assert.equal(exitCode, 0);
  assert.equal(isWorkspaceCommandResources(resources), true);
  assert.ok(resources.durationMs != null && resources.durationMs >= 1_400, JSON.stringify(resources));
  // The 60 MB string lives in a grandchild, which stays a shell because `sleep` is not its last
  // command; `head` and `tr` were reaped by it before the first second.
  assert.ok(resources.peakMemoryBytes != null && resources.peakMemoryBytes >= 50_000_000 && resources.peakMemoryBytes < 2_000_000_000, JSON.stringify(resources));
  assert.ok(resources.cpuMs != null && resources.cpuMs >= 10 && resources.cpuMs < 30_000, JSON.stringify(resources));
  assert.notEqual(resources.oomKilled, true);
});

/**
 * The argv prefix that runs a command in a new cgroup capped at `megabytes` with no swap, so
 * the kernel kills what outgrows it without the host running short. Undefined where this host
 * cannot make one.
 */
function memoryCap(megabytes: number): string[] | undefined {
  if (!linux) return undefined;
  const scope = ['--scope', '--quiet', '--collect', '-p', `MemoryMax=${megabytes}M`, '-p', 'MemorySwapMax=0'];
  // Where a scope has an OOM policy it must not be to stop the scope, or the command would end by SIGTERM.
  const surviving = [...scope, '-p', 'OOMPolicy=continue'];
  const asRoot = [`--uid=${process.getuid?.()}`, `--gid=${process.getgid?.()}`, '--'];
  return [
    ['systemd-run', '--user', ...surviving, '--'],
    ['systemd-run', '--user', ...scope, '--'],
    ['sudo', '-n', 'systemd-run', ...surviving, ...asRoot],
    ['sudo', '-n', 'systemd-run', ...scope, ...asRoot],
  ].find((prefix) => spawnSync(prefix[0], [...prefix.slice(1), 'true'], { stdio: 'ignore', timeout: 15_000 }).status === 0);
}

/** What `systemd-run --user` needs to reach the user manager from the sandbox's reduced environment. */
const sessionBus = Object.fromEntries(
  ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'].flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])),
);

/**
 * Grows by about 80 MB a second: `tail` must keep input that has no line end. It stops by itself at
 * 256 MB, four times the cap, so it also ends where nothing kills it or the test that started it is gone.
 */
const GROW_UNTIL_KILLED =
  'i=0; while [ "$i" -lt 64 ] && head -c 4194304 /dev/zero 2>/dev/null; do i=$((i + 1)); sleep 0.05; done | tail > /dev/null';

function sandboxManager() {
  return {
    isSupportedPlatform: () => true,
    async checkDependenciesAsync() {
      return { warnings: [], errors: [] };
    },
    async initialize() {},
    getSentinelRegistry: () => ({ sentinelsForHost: () => [] }),
    async wrapWithSandboxArgv(command: string) {
      return { argv: ['/bin/bash', '-c', command], env: { PATH: process.env.PATH } };
    },
    annotateStderrWithSandboxFailures(_commandId: string, stderr: string) {
      return stderr;
    },
    cleanupAfterCommand() {},
    async reset() {},
  };
}

async function sandbox(t: TestContext, options: { commandResources?: boolean; cap?: string[] } = {}) {
  const root = await scratch(t, 'command-resources-root-');
  const identity = await stat(root, { bigint: true });
  const { cap } = options;
  const instance = new NativeSrtWorkspaceCommandSandbox({
    workspaceRoot: root,
    workspaceIdentity: { path: root, dev: String(identity.dev), ino: String(identity.ino) },
    manager: sandboxManager(),
    ...(options.commandResources === undefined ? {} : { commandResources: options.commandResources }),
    ...(cap
      ? {
          spawnCommand: (command, args, spawnOptions) =>
            spawn(cap[0], [...cap.slice(1), command, ...args], { ...spawnOptions, env: { ...spawnOptions.env, ...sessionBus } }),
        }
      : {}),
  });
  t.after(() => instance.close());
  return instance;
}

test('a sandboxed command reports its resources unless the worker opted out', { skip: process.platform === 'win32' }, async (t) => {
  const measured = await (await sandbox(t)).execute(commandRequest);
  assert.equal(measured.stdout, 'ok');
  assert.equal(isMeasuredWorkspaceToolResult(commandRequest, measured), true);
  assert.ok(measured.resources?.durationMs != null && measured.resources.durationMs < 20_000);
  assert.equal('oomKilled' in (measured.resources ?? {}), linux && readOomKills() !== undefined);
  assert.notEqual(measured.resources?.oomKilled, true);

  const unmeasured = await (await sandbox(t, { commandResources: false })).execute(commandRequest);
  assert.equal(unmeasured.stdout, 'ok');
  assert.equal('resources' in unmeasured, false);
});

test('a timed out command reports how long it ran and is not called an out-of-memory kill', { skip: process.platform === 'win32' }, async (t) => {
  const result = await (await sandbox(t)).execute({ ...commandRequest, command: 'sleep 30', timeoutMs: 600 });
  assert.equal(result.timedOut, true);
  assert.ok(result.resources?.durationMs != null && result.resources.durationMs >= 550 && result.resources.durationMs < 20_000);
  assert.notEqual(result.resources?.oomKilled, true);
});

test('a command the kernel kills for memory is reported as an out-of-memory kill', async (t) => {
  const cap = memoryCap(64);
  if (!cap) {
    t.skip('this host cannot run a command in a memory-capped cgroup');
    return;
  }
  const result = await (await sandbox(t, { cap })).execute({ ...commandRequest, command: GROW_UNTIL_KILLED });
  // The kernel may kill `tail` alone, and the shell reports 128 + SIGKILL, or the shell as well, and the command ends by that signal.
  assert.ok(result.exitCode === 137 || result.signal === 'SIGKILL', JSON.stringify(result));
  assert.equal(result.timedOut, false);
  assert.equal(result.resources?.oomKilled, true);
  assert.ok(result.resources.peakMemoryBytes != null && result.resources.peakMemoryBytes > 4 * 1024 * 1024, JSON.stringify(result.resources));
  assert.ok(result.resources.peakMemoryBytes < 512 * 1024 * 1024, JSON.stringify(result.resources));
  assert.equal(isMeasuredWorkspaceToolResult(commandRequest, result), true);

  // The same cap leaves a command that stays within it alone.
  const within = await (await sandbox(t, { cap })).execute(commandRequest);
  assert.equal(within.exitCode, 0, within.stderr);
  assert.notEqual(within.resources?.oomKilled, true);
});

function quarantine() {
  return { async assertAvailable() {}, async arm() {}, async clear() {}, async quarantine() {} };
}

const plainResult = {
  protocolVersion: 1, operation: 'execute_command', workspaceId: 'primary',
  exitCode: 0, stdout: 'ok', stderr: '', truncated: false, timedOut: false,
};

/** Runs one command through a worker whose executor always measures, against a Code API offering `offered`. */
async function settle(
  advertised: WorkspaceCommandResultFeature[] | undefined,
  offered: string[] | undefined,
): Promise<{
  registrations: Array<{ commandResultFeatures?: string[] }>;
  settlement: { status?: string; result?: Record<string, unknown>; resources?: unknown };
}> {
  const executor: WorkspaceToolExecutor = {
    capabilities: {
      protocolVersion: 1,
      operations: ['read_file', 'execute_command'],
      workspaces: [{ id: 'primary' }],
      ...(advertised ? { commandResultFeatures: advertised } : {}),
    },
    async execute(request): Promise<WorkspaceExecuteCommandResult> {
      const child = spawn(process.execPath, ['-e', 'process.stdout.write("ok")'], { stdio: ['ignore', 'pipe', 'ignore'] });
      const meter = meterCommand(child.pid);
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk; });
      const [exitCode, signal] = (await once(child, 'close')) as [number | null, string | null];
      return {
        protocolVersion: 1, operation: 'execute_command', workspaceId: request.workspaceId,
        exitCode, stdout, stderr: '', truncated: false, timedOut: false,
        resources: meter.finish({ exitCode, signal, timedOut: false }),
      };
    },
  };
  const registrations: Array<{ commandResultFeatures?: string[] }> = [];
  const settlements: Array<{ status?: string; result?: Record<string, unknown>; resources?: unknown }> = [];
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: { statefulWorkspace: false, sandboxProfile: 'anthropic-srt', runtimes: [], workspaceTools: executor.capabilities },
    workspaceTools: executor,
    workspaceMutationQuarantine: quarantine(),
    fetchImpl: async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith('/bridge/workers/register')) {
        registrations.push(body.capabilities.workspaceTools ?? {});
        return Response.json({
          protocolVersion: 1,
          workerId: 'vm-1',
          incarnationId,
          registeredAt: new Date().toISOString(),
          leaseTtlMs: 60_000,
          supportedWorkspaceToolOperations: ['read_file', 'execute_command'],
          ...(offered ? { supportedWorkspaceCommandResultFeatures: offered } : {}),
        });
      }
      if (url.endsWith('/settle')) settlements.push(body);
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });
  await worker.register();
  assert.equal(worker.commandResultFeatureActive('resources'), advertised?.includes('resources') === true && offered?.includes('resources') === true);
  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-1',
    workerId: 'vm-1',
    incarnationId,
    generation: 1,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 20_000).toISOString(),
    executionKind: 'workspace_tool',
    workspaceId: 'primary',
    request: commandRequest,
  });
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0].status, 'fulfilled');
  return { registrations, settlement: settlements[0] };
}

test('a new worker against a Code API that predates resources registers and settles without them', async () => {
  for (const offered of [undefined, ['lane_git']]) {
    const { registrations, settlement } = await settle(['resources'], offered);
    assert.ok(registrations.length > 0);
    for (const registration of registrations) assert.equal('commandResultFeatures' in registration, false, JSON.stringify(offered));
    assert.deepEqual(settlement.result, plainResult);
    assert.equal('resources' in settlement, false);
  }
});

test('a worker that does not offer resources against a Code API that does settles without them', async () => {
  for (const advertised of [undefined, ['lane_git'] as WorkspaceCommandResultFeature[]]) {
    const { registrations, settlement } = await settle(advertised, ['lane_git', 'resources']);
    assert.deepEqual(registrations.at(-1)?.commandResultFeatures, advertised);
    assert.deepEqual(settlement.result, plainResult);
    assert.equal('resources' in settlement, false);
  }
});

test('a worker and a Code API that both know resources negotiate them, and they travel beside a result any replica accepts', async () => {
  const { registrations, settlement } = await settle(['resources'], ['lane_git', 'resources']);
  assert.deepEqual(registrations.at(-1)?.commandResultFeatures, ['resources']);
  assert.equal(isWorkspaceCommandResources(settlement.resources), true);
  assert.equal(typeof (settlement.resources as { durationMs?: number }).durationMs, 'number');
  // A replica that predates the field validates the result against its closed key set and ignores
  // what is beside it, so the result itself must be exactly what it always was.
  assert.deepEqual(settlement.result, plainResult);
  assert.equal(isWorkspaceToolResult(commandRequest, settlement.result), true);
});

test('lane Git keeps the features of the tools it wraps and puts its own first', () => {
  const base: WorkspaceToolExecutor = {
    capabilities: {
      protocolVersion: 1, operations: ['read_file', 'execute_command'], workspaces: [{ id: 'primary' }],
      commandResultFeatures: ['resources'],
    },
    async execute(): Promise<never> {
      throw new Error('not executed');
    },
  };
  const wrapped = new LaneGitWorkspaceTools({ delegate: base, resolveRoot: async () => undefined });
  assert.deepEqual(wrapped.capabilities.commandResultFeatures, ['lane_git', 'resources']);
  assert.equal(isValidBridgeWorkspaceToolCapabilities(wrapped.capabilities), true);
});
