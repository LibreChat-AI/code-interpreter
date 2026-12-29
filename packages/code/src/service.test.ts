import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { installService, launchAgent, serviceDefinition, servicePath, serviceState, systemdUnit, uninstallService, workerPath } from './service.js';
import type { ServiceCommandResult, ServiceHost } from './service.js';

const program = {
  arguments: ['/opt/my tools/node', '/opt/$HOME/100%/cli "x".js', 'run', '--profile', "/home/p/it's.json"],
  environment: { PATH: '/a b:/usr/bin', LANG: 'C.UTF-8' },
};

async function host(t: test.TestContext, platform: NodeJS.Platform, answer: (line: string) => Partial<ServiceCommandResult> = () => ({})) {
  const home = await mkdtemp(join(tmpdir(), 'service-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const lines: string[] = [];
  const value: ServiceHost = {
    platform, home, uid: 501, user: 'person',
    run: async (command, args) => {
      const line = [command, ...args].join(' ');
      lines.push(line);
      return { code: 0, stdout: '', stderr: '', ...answer(line) };
    },
    wait: async () => undefined,
  };
  return { value, lines, profilePath: join(home, 'profile.json') };
}

test('a systemd unit quotes paths and drains before it stops', () => {
  const unit = systemdUnit(program);
  assert.ok(unit.includes(`ExecStart="/opt/my tools/node" "/opt/$$HOME/100%%/cli \\"x\\".js" "run" "--profile" "/home/p/it's.json"`), unit);
  assert.ok(unit.includes('Environment="PATH=/a b:/usr/bin"'));
  for (const line of ['Restart=always', 'KillMode=mixed', 'TimeoutStopSec=360s', 'OOMPolicy=continue', 'UMask=0077'])
    assert.ok(unit.includes(`\n${line}\n`), line);
  assert.throws(() => systemdUnit({ ...program, arguments: ['/bin/x\nExecStartPre=/bin/evil'] }), /control characters/);
});

test('a systemd unit is accepted by systemd itself', async t => {
  if (spawnSync('systemd-analyze', ['--version']).status !== 0) return t.skip('no systemd here');
  const { value } = await host(t, 'linux');
  const path = join(value.home, 'check.service');
  await writeFile(path, systemdUnit({ ...program, arguments: ['/bin/sh', '100% $HOME "x"'] }));
  const result = spawnSync('systemd-analyze', ['--user', 'verify', path], { encoding: 'utf8' });
  assert.doesNotMatch(result.stderr, /check\.service/);
});

test('a launch agent escapes its values and is valid', async t => {
  const plist = launchAgent('ai.librechat.code', '/Users/a&b/log', { ...program, arguments: ['/bin/<x>', 'a&b'] });
  assert.ok(plist.includes('<string>/bin/&lt;x&gt;</string>'));
  assert.ok(plist.includes('<string>/Users/a&amp;b/log</string>'));
  assert.match(plist, /<key>ExitTimeOut<\/key><integer>360<\/integer>/);
  if (process.platform !== 'darwin') return;
  const { value } = await host(t, 'darwin');
  const path = join(value.home, 'check.plist');
  await writeFile(path, plist);
  assert.equal(spawnSync('plutil', ['-lint', path]).status, 0);
});

test('the service keeps the person\'s PATH without entries that lead where a command could write', async t => {
  const { value } = await host(t, 'linux');
  const home = await realpath(value.home);
  const at = (...parts: string[]) => join(home, ...parts);
  await Promise.all(['tools', 'app/bin', 'app2/bin', 'links', 'dangling', 'chained'].map(path => mkdir(at(path), { recursive: true })));
  await Promise.all([
    symlink(at('app', 'bin'), at('linked')),
    symlink(at('tools'), at('app', 'back')),
    symlink(at('app', 'back'), at('through')),
    symlink(at('app', 'bin', 'rg'), at('links', 'rg')),
    writeFile(at('app', 'bin', 'rg'), ''),
    // Nothing there yet, but a command could put it there.
    symlink(at('app', 'later', 'git'), at('dangling', 'git')),
    symlink(join('..', 'app', 'shell'), at('chained', 'sh')),
    symlink('/bin/sh', at('app', 'shell')),
  ]);
  const entries = ['node_modules/.bin', at('app', 'bin'), at('app'), at('linked'), at('through'), at('links'), at('dangling'), at('chained'), at('absent'), at('app2', 'bin')];
  const saved = (await servicePath(entries.join(':'), at('app'))).split(':');
  assert.deepEqual(saved, [at('tools'), at('app2', 'bin'), '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']);
});

test('a running worker keeps no PATH entry that is relative or leads into one of its folders', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'worker-path-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const at = (...parts: string[]) => join(base, ...parts);
  await Promise.all(['one/bin', 'two/.venv/bin', 'tools'].map(path => mkdir(at(path), { recursive: true })));
  const entries = ['bin', at('one', 'bin'), at('tools'), at('two', '.venv', 'bin'), '.'];
  const programs = await workerPath(entries.join(':'), [at('one'), at('two')]);
  assert.deepEqual(programs.path.split(':'), [at('tools'), '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']);
  assert.deepEqual([...programs.omitted].sort(), ['.', 'bin', at('one', 'bin'), at('two', '.venv', 'bin')].sort());
  // Applying it again keeps every entry and reports nothing.
  const again = await workerPath(programs.path, [at('one'), at('two')]);
  assert.deepEqual(again.omitted, []);
  assert.equal(again.path.split(':')[0], at('tools'));
});

test('the service file is only written where other accounts cannot replace it', async t => {
  const { value, profilePath } = await host(t, 'linux', () => ({ stdout: 'Linger=yes' }));
  const umask = process.umask(0o002);
  try {
    await installService(profilePath, undefined, value);
  } finally {
    process.umask(umask);
  }
  const folder = join(value.home, '.config', 'systemd');
  assert.equal((await stat(folder)).mode & 0o777, 0o700);
  assert.equal((await stat(join(folder, 'user'))).mode & 0o777, 0o700);
  await chmod(folder, 0o775);
  await assert.rejects(installService(profilePath, undefined, value), /writable by other accounts/);
});

test('each profile has its own service', async t => {
  const { value } = await host(t, 'linux');
  const one = serviceDefinition('/x/one.json', value);
  assert.match(one?.name ?? '', /^librechat-code-[0-9a-f]{12}\.service$/);
  assert.notEqual(one?.name, serviceDefinition('/x/two.json', value)?.name);
  assert.equal(serviceDefinition('/x/one.json', { ...value, platform: 'win32' }), undefined);
});

test('installing on Linux enables and restarts, and says when logout would stop it', async t => {
  let lingering = false;
  const { value, lines, profilePath } = await host(t, 'linux', line => {
    if (line.startsWith('loginctl show-user')) return { stdout: `Linger=${lingering ? 'yes' : 'no'}\n` };
    if (line.startsWith('systemctl --user is-active')) return { stdout: 'active\n' };
    return {};
  });
  const service = await installService(profilePath, undefined, value);
  assert.equal(service.lingerCommand, 'sudo loginctl enable-linger person');
  const { name, path } = service.definition;
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.match(await readFile(path, 'utf8'), /"run" "--profile"/);
  const order = ['daemon-reload', `enable ${name}`, `restart ${name}`].map(step => lines.indexOf(`systemctl --user ${step}`));
  assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], lines.join('\n'));
  lingering = true;
  assert.equal((await installService(profilePath, undefined, value)).lingerCommand, undefined);
  assert.deepEqual(await serviceState(profilePath, value), { definition: service.definition, installed: true, running: true });
  assert.equal(await uninstallService(profilePath, value), true);
  assert.ok(lines.includes(`systemctl --user disable --now ${name}`));
  await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('without a user service manager nothing is written', async t => {
  const { value, profilePath } = await host(t, 'linux', () => ({ code: 1 }));
  await assert.rejects(installService(profilePath, undefined, value), /systemd/);
  await assert.rejects(stat(join(value.home, '.config')), { code: 'ENOENT' });
});

test('on macOS a running agent is waited for before it is loaded again', async t => {
  let loaded = true;
  let polls = 0;
  const { value, lines, profilePath } = await host(t, 'darwin', line => {
    if (/^launchctl print gui\/501\/ai/.test(line)) {
      if (lines.some(earlier => earlier.startsWith('launchctl bootout')) && ++polls > 3) loaded = false;
      return { code: loaded ? 0 : 113, stdout: loaded ? '\tstate = running\n' : '' };
    }
    if (line.startsWith('launchctl bootstrap')) {
      assert.equal(loaded, false, 'loaded again while the old one was stopping');
      loaded = true;
    }
    return {};
  });
  const { definition } = await installService(profilePath, undefined, value);
  assert.equal(lines.at(-1), `launchctl bootstrap gui/501 ${definition.path}`);
  assert.match(definition.path, /Library\/LaunchAgents\/ai\.librechat\.code-[0-9a-f]{12}\.plist$/);
});

test('uninstalling keeps the file when the service cannot be stopped', async t => {
  const { value, profilePath } = await host(t, 'linux', line => line.includes('disable') ? { code: 1, stderr: 'busy' } : { stdout: 'Linger=yes' });
  const { definition } = await installService(profilePath, undefined, value);
  await assert.rejects(uninstallService(profilePath, value), /busy/);
  await stat(definition.path);
});
