import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { nativeExecutorEnvironment } from './native-process.js';

function executor() {
  const child = fork(
    new URL('./native-process-child.js', import.meta.url),
    [],
    {
      execArgv: [],
      env: nativeExecutorEnvironment(process.env),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    },
  );
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, exitSignal) => resolve({ code, signal: exitSignal }));
  });
  // An invalid-state reply proves module initialization and signal-handler
  // installation finished without requiring platform SRT dependencies.
  const probe = (id: string): Promise<unknown> =>
    new Promise((resolve) => {
      child.once('message', resolve);
      child.send({ id, type: 'probe' });
    });
  return { child, exited, probe };
}

test(
  'executor routes SIGHUP through shutdown rather than default signal exit',
  { skip: process.platform === 'win32', timeout: 10_000 },
  async (t) => {
    const { child, exited, probe } = executor();
    t.after(() => {
      child.kill('SIGKILL');
    });
    await probe('startup-probe');
    child.kill('SIGHUP');
    assert.deepEqual(await exited, { code: 0, signal: null });
  },
);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(
    `a connected executor leaves ${signal} to its draining parent and shuts down on disconnect`,
    { skip: process.platform === 'win32', timeout: 10_000 },
    async (t) => {
      const { child, exited, probe } = executor();
      t.after(() => {
        child.kill('SIGKILL');
      });
      await probe('startup-probe');
      child.kill(signal);
      assert.ok(await probe('after-signal'), 'the executor stopped serving after a group signal');
      child.disconnect();
      assert.deepEqual(await exited, { code: 0, signal: null });
    },
  );
}

test(
  'executor raises its OOM score so the commands it spawns are chosen before the worker',
  { skip: process.platform !== 'linux', timeout: 10_000 },
  async (t) => {
    const { child, probe } = executor();
    t.after(() => {
      child.kill('SIGKILL');
    });
    await probe('startup-probe');
    const own = Number(await readFile('/proc/self/oom_score_adj', 'utf8'));
    const adjusted = Number(await readFile(`/proc/${child.pid}/oom_score_adj`, 'utf8'));
    assert.equal(adjusted, Math.max(own, 500));
  },
);

test(
  'executor replies to a non-workspace failure with its sanitized cause and no message',
  { skip: process.platform === 'win32', timeout: 10_000 },
  async (t) => {
    const child = fork(
      new URL('./native-process-child.js', import.meta.url),
      [],
      {
        execArgv: [],
        env: nativeExecutorEnvironment(process.env),
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      },
    );
    t.after(() => {
      child.kill('SIGKILL');
    });
    const reply = new Promise<unknown>((resolve, reject) => {
      child.once('error', reject);
      child.once('message', resolve);
    });
    // An execute before prepare fails with a plain Error, not a WorkspaceToolError.
    child.send({ id: 'unprepared-execute', type: 'execute' });
    assert.deepEqual(await reply, {
      id: 'unprepared-execute',
      ok: false,
      diagnostic: {
        stage: 'dispatch',
        reason: 'executor_rejected',
        errorName: 'Error',
      },
      code: 'COMMAND_UNAVAILABLE',
      mutation: false,
      requiresQuarantine: false,
      fatal: false,
    });
  },
);
