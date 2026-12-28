import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { accessGrants, describeAccess } from './access.js';
import { browserSetupAttemptPath } from './browser-setup.js';
import { createBridgeIdentity } from './identity.js';
import { saveBridgeIdentity, savePrivateJson } from './storage.js';
import { loadWorkerProfile, saveWorkerProfile } from './worker-profile.js';
import { asOnlyWorker, readWorkerStatus, WorkerStatusFile, workerStatusPath } from './worker-status.js';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

/** Stands in for the process of a running worker. */
async function holdWorker(profilePath: string): Promise<() => Promise<void>> {
  let release = (): void => undefined;
  const released = new Promise<void>(resolve => { release = resolve; });
  let worker = Promise.resolve();
  await new Promise<void>((resolve, reject) => {
    worker = asOnlyWorker(profilePath, () => { resolve(); return released; });
    worker.catch(reject);
  });
  return () => { release(); return worker; };
}

async function fixture(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'manage-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  // No service manager is reachable, so these tests cannot touch the machine's own services.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('LIBRECHAT_CODE_'))), HOME: home, PATH: '/nonexistent' };
  const directory = join(home, 'settings');
  await mkdir(directory, { mode: 0o700 });
  const profilePath = join(directory, 'default.json');
  const identityPath = join(directory, 'machine.json');
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args, '--profile', profilePath], { env, encoding: 'utf8' });
  const pair = async () => {
    await saveBridgeIdentity(identityPath, { ...createBridgeIdentity(), protocolVersion: 1, workerId: 'machine',
      credential: 'credential-that-is-long-enough-to-load', expiresAt: '2099-01-01T00:00:00.000Z', codeApiUrl: 'https://code.example/v1' });
    await saveWorkerProfile(profilePath, { version: 1, identityPath, workspace: { type: 'private' }, allowWorkspaceWrites: false, allowWorkspaceCommands: false });
  };
  return { home, directory, profilePath, identityPath, run, pair };
}

test('status explains each state without showing the key', async t => {
  const f = await fixture(t);
  const absent = f.run('status');
  assert.equal(absent.status, 1);
  assert.match(absent.stdout, /Not set up/);
  await f.pair();
  const stopped = f.run('status');
  assert.equal(stopped.status, 1);
  assert.match(stopped.stdout, /Not running/);
  assert.match(stopped.stdout, /https:\/\/code\.example\/v1/);
  assert.doesNotMatch(stopped.stdout, /credential-that|PRIVATE KEY/);
  const stop = await holdWorker(f.profilePath);
  assert.match(f.run('status').stdout, /Running, not connected/);
  const file = new WorkerStatusFile(f.profilePath, describeAccess(accessGrants('read')));
  file.connected();
  file.problem('network\nis unreachable');
  while (!(await readWorkerStatus(f.profilePath))?.problem) await new Promise(resolve => setTimeout(resolve, 5));
  assert.match(f.run('status').stdout, /Running, not connected\nProblem: {2}network is unreachable/);
  file.connected();
  while ((await readWorkerStatus(f.profilePath))?.problem) await new Promise(resolve => setTimeout(resolve, 5));
  const connected = f.run('status');
  assert.equal(connected.status, 0, connected.stderr);
  assert.match(connected.stdout, /Connected since/);
  await stop();
  assert.match(f.run('status').stdout, /Not running/, 'the status file alone does not count');
  await file.close();
});

test('a new worker does not show the status a killed one left', async t => {
  const f = await fixture(t);
  await savePrivateJson(workerStatusPath(f.profilePath), { version: 1, connectedAt: new Date().toISOString() });
  assert.equal(await readWorkerStatus(f.profilePath), undefined);
  const stop = await holdWorker(f.profilePath);
  assert.deepEqual(await readWorkerStatus(f.profilePath), { version: 1 });
  await stop();
});

test('a second worker is refused for the same profile', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.pair();
  const stop = await holdWorker(f.profilePath);
  assert.match(f.run('run').stderr, /already uses this profile/);
  await stop();
});

test('status shows what the running worker may do, not a change it has not taken up', async t => {
  const f = await fixture(t);
  await f.pair();
  const stop = await holdWorker(f.profilePath);
  const file = new WorkerStatusFile(f.profilePath, describeAccess(accessGrants('full')));
  file.connected();
  while (!(await readWorkerStatus(f.profilePath))?.connectedAt) await new Promise(resolve => setTimeout(resolve, 5));
  assert.match(f.run('status').stdout, /Access: {3}Full access.*\nSaved: {4}Look/);
  await file.close();
  await stop();
  assert.match(f.run('status').stdout, /Access: {3}Look/);
});

test('access changes the saved level and never raises it to full by accident', async t => {
  const f = await fixture(t);
  assert.match(f.run('access', 'edit').stderr, /not set up/);
  await f.pair();
  const before = await loadWorkerProfile(f.profilePath);
  assert.equal(f.run('access', 'edit').status, 0);
  assert.deepEqual(await loadWorkerProfile(f.profilePath), { ...before, allowWorkspaceWrites: true });
  assert.match(f.run('access', 'full').stderr, /needs a terminal/);
  assert.notEqual(f.run('access', 'everything').status, 0);
  assert.notEqual(f.run('access', 'edit', 'run').status, 0);
  // Tools are missing on this PATH, so a level with commands is refused and nothing is saved.
  assert.match(f.run('access', 'run').stderr, /fix this first/);
  assert.deepEqual(await loadWorkerProfile(f.profilePath), { ...before, allowWorkspaceWrites: true });
  assert.equal(f.run('access', 'read').status, 0);
  assert.deepEqual(await loadWorkerProfile(f.profilePath), before);
});

test('uninstall asks first, then leaves no key, journal, status, or settings', async t => {
  const f = await fixture(t);
  assert.match(f.run('uninstall').stdout, /Nothing to remove/);
  await f.pair();
  await savePrivateJson(browserSetupAttemptPath(f.profilePath), { version: 1 });
  await writeFile(join(f.directory, 'unrelated.json'), '{}');
  assert.match(f.run('uninstall').stderr, /needs a terminal/);
  assert.ok(await loadWorkerProfile(f.profilePath));
  const removed = f.run('uninstall', '--yes');
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(await readdir(f.directory), ['unrelated.json']);
});

test('status and uninstall know a setup that never finished', async t => {
  const f = await fixture(t);
  const key = createBridgeIdentity();
  await savePrivateJson(browserSetupAttemptPath(f.profilePath), {
    version: 1, privateKey: key.privateKey,
    request: { version: 1, instance: 'https://chat.example', attemptId: 'A'.repeat(43), createdAt: new Date(0).toISOString(), publicKey: key.publicKey,
      machineName: 'machine', workspace: { type: 'private' }, allowWorkspaceWrites: false, allowWorkspaceCommands: false },
    profile: { version: 1, identityPath: f.identityPath, workspace: { type: 'private' }, allowWorkspaceWrites: false, allowWorkspaceCommands: false },
  });
  // What a killed setup leaves.
  for (const path of [f.profilePath, f.identityPath]) await writeFile(path, '', { mode: 0o600 });
  assert.match(f.run('status').stdout, /Setup has not finished/);
  assert.match(f.run('uninstall').stderr, /needs a terminal/);
  const removed = f.run('uninstall', '--yes');
  assert.equal(removed.status, 0, removed.stderr);
  assert.match(removed.stdout, /Removed the unfinished setup and its key/);
  assert.doesNotMatch(removed.stdout, /PRIVATE KEY/);
  assert.deepEqual(await readdir(f.directory), []);
  assert.match(f.run('uninstall').stdout, /Nothing to remove/);
});

test('uninstall keeps the key while a worker still runs in a terminal', async t => {
  const f = await fixture(t);
  await f.pair();
  // Not registered yet, so it has saved no status.
  const stop = await holdWorker(f.profilePath);
  assert.match(f.run('uninstall', '--yes').stderr, /still running in a terminal/);
  assert.ok(await loadWorkerProfile(f.profilePath));
  await stop();
  assert.equal(f.run('uninstall', '--yes').status, 0);
  assert.deepEqual(await readdir(f.directory), []);
});
