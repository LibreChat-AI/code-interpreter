import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ChildProcess } from 'node:child_process';
import { NativeExecutorStoppedError, NativeProcessWorkspaceCommandSandbox } from './native-process.js';
import { resolveNativeSrtCommandPolicy } from './native-policy.js';
import { captureWorkspaceRootIdentity } from './root-identity.js';

/** The real executor and SRT, with the watchdog fired by the test instead of at deadline + 5 s. */
class LiveSandbox extends NativeProcessWorkspaceCommandSandbox {
  readonly watchdogs: Array<() => void> = [];
  executor?: ChildProcess;

  constructor(options: ConstructorParameters<typeof NativeProcessWorkspaceCommandSandbox>[0]) {
    super(options, (path, args, forkOptions) => {
      this.executor = fork(path, args, forkOptions);
      return this.executor;
    });
  }

  protected override scheduleRpcTimeout(callback: () => void, timeoutMs: number): ReturnType<typeof setTimeout> {
    this.watchdogs.push(callback);
    return super.scheduleRpcTimeout(callback, timeoutMs);
  }
}

/** Running processes whose command line is `marker`, or with `anywhere`, contains it. */
async function running(marker: string, anywhere = false): Promise<number[]> {
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
  const matches = await Promise.all(pids.map(async (pid) => {
    try {
      const [cmdline, stat] = await Promise.all([
        readFile(`/proc/${pid}/cmdline`, 'utf8'),
        readFile(`/proc/${pid}/stat`, 'utf8'),
      ]);
      const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
      const command = cmdline.split('\0').filter(Boolean).join(' ');
      const matched = anywhere ? command.includes(marker) : command === marker;
      return matched && !/^[ZX]$/.test(state) ? Number(pid) : undefined;
    } catch {
      return undefined;
    }
  }));
  return matches.filter((pid) => pid !== undefined);
}

async function until(condition: () => Promise<boolean>, message: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(message);
}

const cases = [
  { name: 'had already exited', command: 'sleep 0.41; exit 3', started: 'sleep 0.41', finishes: true, markers: ['sleep 0.41'] },
  { name: 'still runs', command: 'sleep 3617.25', started: 'sleep 3617.25', finishes: false, markers: ['sleep 3617.25'] },
  {
    name: 'left a detached grandchild',
    command: 'setsid sleep 3619.75 </dev/null >/dev/null 2>&1 & sleep 3617.25',
    started: 'sleep 3619.75',
    finishes: false,
    markers: ['sleep 3617.25', 'sleep 3619.75'],
  },
] as const;

for (const scenario of cases) {
  test(`real SRT: an executor that goes silent while its command ${scenario.name} settles as an ordinary failure with nothing left running`, {
    skip: process.platform !== 'linux' || process.env.LIBRECHAT_CODE_LIVE_SRT_TESTS !== '1',
    timeout: 60_000,
  }, async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'silent-executor-live-')));
    const sandbox = new LiveSandbox({
      workspaceRoot: root,
      workspaceIdentity: await captureWorkspaceRootIdentity(root),
      commandPolicy: resolveNativeSrtCommandPolicy('trusted-vm'),
      environment: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
    });
    t.after(async () => {
      sandbox.executor?.kill('SIGKILL');
      await sandbox.close().catch(() => undefined);
      for (const marker of scenario.markers) {
        for (const pid of await running(marker, true)) process.kill(pid, 'SIGKILL');
      }
      await rm(root, { recursive: true, force: true });
    });
    await sandbox.prepare();
    const execution = sandbox.execute({
      protocolVersion: 1,
      operation: 'execute_command',
      workspaceId: 'primary',
      command: scenario.command,
      timeoutMs: 60_000,
    }).then(() => assert.fail('a silent executor returned a result'), (error: unknown) => error);
    await until(async () => (await running(scenario.started)).length > 0, 'the command never started');
    // The executor wedges: it neither enforces the deadline nor answers.
    process.kill(sandbox.executor!.pid!, 'SIGSTOP');
    if (scenario.finishes) {
      await until(async () => (await running(scenario.started)).length === 0, 'the command never finished');
    }
    sandbox.watchdogs.at(-1)!();
    const error = await execution;
    assert.ok(error instanceof NativeExecutorStoppedError, String(error));
    assert.equal(error.requiresQuarantine, false);
    for (const marker of scenario.markers) {
      assert.deepEqual(await running(marker, true), [], `processes for ${marker} survived`);
    }
  });
}
