import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ChildProcess } from 'node:child_process';
import type { TestContext } from 'node:test';
import { NativeExecutorStoppedError, NativeProcessWorkspaceCommandSandbox } from './native-process.js';
import { WorkspaceToolError } from './workspace.js';

const linux = { skip: process.platform !== 'linux', timeout: 30_000 };

/**
 * A native executor that runs each command the way the real one does (a detached process
 * group) and then never answers, as a wedged executor at its command deadline does.
 * `contained` makes it a child subreaper first, as the real executor does on Linux.
 */
const STUB = `
import { spawn } from 'node:child_process';
const [moduleUrl, mode] = process.argv.slice(2);
const ready = import(moduleUrl).then(async (tree) => ({
  tree,
  contained: mode === 'contained' && await tree.adoptOrphans(),
}));
const spawned = new Set();
const run = (command) => {
  const child = spawn('/bin/bash', ['-c', command], { detached: true, stdio: 'ignore' });
  spawned.add(child.pid);
  child.once('exit', () => spawned.delete(child.pid));
  return child.pid;
};
process.on('message', async (message) => {
  const { tree, contained } = await ready;
  if (message.type === 'prepare') {
    process.send({ id: message.id, ok: true, result: { commandTreeContained: contained } });
  } else if (message.type === 'execute') {
    run(message.request.command);
  } else if (message.type === 'run') {
    process.send({ type: 'ran', pid: run(message.command) });
  } else if (message.type === 'reap') {
    await tree.reapAdoptedOrphans(spawned);
    process.send({ type: 'reaped' });
  }
});
process.on('disconnect', () => process.exit(0));
`;

async function stubExecutor(t: TestContext): Promise<{ directory: string; stub: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'silent-executor-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stub = join(directory, 'executor.mjs');
  await writeFile(stub, STUB);
  return { directory, stub };
}

function forkStub(stub: string, mode: 'contained' | 'plain'): ChildProcess {
  return fork(stub, [new URL('./process-tree.js', import.meta.url).href, mode], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'json',
  });
}

/** Running, as opposed to exited (a zombie) or gone. */
async function alive(pid: number): Promise<boolean> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    return !/^[ZX]$/.test(stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3));
  } catch {
    return false;
  }
}

async function until<T>(read: () => Promise<T | undefined>, message: string): Promise<T> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

async function pidIn(directory: string, name: string): Promise<number> {
  return await until(async () => {
    const text = await readFile(join(directory, name), 'utf8').catch(() => '');
    return /^\d+\n$/.test(text) ? Number(text) : undefined;
  }, `${name} never started`);
}

/** The worker side, with its watchdog fired by the test instead of at deadline + 5 s. */
class SilentExecutorSandbox extends NativeProcessWorkspaceCommandSandbox {
  readonly watchdogs: Array<() => void> = [];
  executor?: ChildProcess;

  constructor(stub: string, mode: 'contained' | 'plain', directory: string) {
    super({ workspaceRoot: directory }, () => {
      this.executor = forkStub(stub, mode);
      return this.executor;
    });
  }

  protected override scheduleRpcTimeout(callback: () => void, timeoutMs: number): ReturnType<typeof setTimeout> {
    this.watchdogs.push(callback);
    return super.scheduleRpcTimeout(callback, timeoutMs);
  }
}

async function silentCommand(
  t: TestContext,
  mode: 'contained' | 'plain',
  command: (directory: string) => string,
  started: string[],
): Promise<{ error: unknown; pids: number[]; executor: ChildProcess }> {
  const { directory, stub } = await stubExecutor(t);
  const sandbox = new SilentExecutorSandbox(stub, mode, directory);
  t.after(() => sandbox.close());
  const execution = sandbox.execute({
    protocolVersion: 1,
    operation: 'execute_command',
    workspaceId: 'primary',
    command: command(directory),
    timeoutMs: 60_000,
  }).then(() => assert.fail('a silent executor returned a result'), (error: unknown) => error);
  const pids = await Promise.all(started.map((name) => pidIn(directory, name)));
  t.after(() => {
    for (const pid of pids.flatMap((pid) => [pid, -pid])) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already stopped */ }
    }
  });
  sandbox.watchdogs.at(-1)!();
  const error = await execution;
  return { error, pids, executor: sandbox.executor! };
}

function exitOf(executor: ChildProcess): Promise<unknown> {
  if (executor.exitCode !== null || executor.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => executor.once('exit', resolve));
}

function provenStop(error: unknown): boolean {
  return error instanceof NativeExecutorStoppedError &&
    error.code === 'COMMAND_UNAVAILABLE' &&
    error.mutationMayHaveCommitted &&
    !error.requiresQuarantine &&
    error.commandDiagnostic?.reason === 'rpc_timeout';
}

test('a silent executor whose command already exited settles as an ordinary failure', linux, async (t) => {
  const { error, pids, executor } = await silentCommand(t, 'contained', (directory) =>
    `echo $$ > ${directory}/leader`, ['leader']);
  assert.ok(provenStop(error), String(error));
  assert.equal(await alive(pids[0]!), false);
  await exitOf(executor);
});

test('a silent executor whose command still runs is stopped, proven empty, and settles as an ordinary failure', linux, async (t) => {
  const { error, pids, executor } = await silentCommand(t, 'contained', (directory) =>
    `echo $$ > ${directory}/leader; sleep 300 & echo $! > ${directory}/child; wait`, ['leader', 'child']);
  assert.ok(provenStop(error), String(error));
  for (const pid of pids) assert.equal(await alive(pid), false, `process ${pid} survived`);
  await exitOf(executor);
});

test('a detached grandchild that left the command\'s group and session is stopped too', linux, async (t) => {
  const { error, pids, executor } = await silentCommand(t, 'contained', (directory) =>
    `(setsid sleep 300 & echo $! > ${directory}/grandchild); echo $$ > ${directory}/leader; sleep 300`,
    ['leader', 'grandchild']);
  assert.ok(provenStop(error), String(error));
  for (const pid of pids) assert.equal(await alive(pid), false, `process ${pid} survived`);
  await exitOf(executor);
});

test('without a contained tree, a silent executor keeps the quarantine and an escaped grandchild shows why', linux, async (t) => {
  const { error, pids } = await silentCommand(t, 'plain', (directory) =>
    `(setsid sleep 300 & echo $! > ${directory}/grandchild); echo $$ > ${directory}/leader; sleep 300`,
    ['leader', 'grandchild']);
  assert.ok(error instanceof WorkspaceToolError && !(error instanceof NativeExecutorStoppedError));
  assert.equal(error.commandDiagnostic?.reason, 'rpc_timeout');
  assert.equal(error.requiresQuarantine, true);
  // Nothing beneath the executor would have shown this process: it was reparented outside.
  assert.equal(await alive(pids[1]!), true);
});

test('an executor reaps the orphans it adopted and leaves the children Node still owns', linux, async (t) => {
  const { stub } = await stubExecutor(t);
  const executor = forkStub(stub, 'contained');
  t.after(() => executor.kill('SIGKILL'));
  const ask = (message: object, reply: string): Promise<{ type?: string; pid?: number }> =>
    new Promise((resolve) => {
      const listener = (value: { type?: string; pid?: number }) => {
        if (value.type !== reply) return;
        executor.off('message', listener);
        resolve(value);
      };
      executor.on('message', listener);
      executor.send(message);
    });
  const owned = (await ask({ type: 'run', command: 'sleep 300' }, 'ran')).pid!;
  t.after(() => process.kill(owned, 'SIGKILL'));
  await ask({ type: 'run', command: '(setsid sleep 0.2 &)' }, 'ran');
  const children = async (): Promise<Map<number, string>> => {
    const tasks = await readdir(`/proc/${executor.pid}/task`);
    const pids = (await Promise.all(tasks.map((task) =>
      readFile(`/proc/${executor.pid}/task/${task}/children`, 'utf8')))).join(' ').split(' ').filter(Boolean);
    const states = await Promise.all(pids.map(async (pid) => {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
      return [Number(pid), stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3)] as const;
    }));
    return new Map(states.filter(([, state]) => state !== ''));
  };
  const orphan = await until(async () => {
    const zombie = [...(await children())].find(([pid, state]) => pid !== owned && state === 'Z');
    return zombie?.[0];
  }, 'the adopted orphan never exited');
  await ask({ type: 'reap' }, 'reaped');
  const after = await children();
  assert.equal(after.has(orphan), false, 'the adopted orphan was not reaped');
  assert.equal(after.get(owned), 'S', 'a child Node owns was disturbed');
});
