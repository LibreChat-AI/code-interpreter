import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { assertPrivateStorageAncestors } from './private-storage.js';
import { RUNTIME_ARGS } from './runtime-args.js';
import { defaultWorkerProfilePath } from './worker-profile.js';

/** Longer than the worker's drain, so a stop lets running work finish. See the worker runbook. */
const STOP_SECONDS = 360;

export interface ServiceCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface ServiceHost {
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  user: string;
  run(command: string, args: readonly string[]): Promise<ServiceCommandResult>;
  wait(milliseconds: number): Promise<unknown>;
}

function runService(command: string, args: readonly string[]): Promise<ServiceCommandResult> {
  return new Promise(resolvePromise => {
    const env = { ...process.env };
    // `su` and some SSH setups leave out what `systemctl --user` needs to find its manager.
    const runtime = `/run/user/${process.getuid?.() ?? 0}`;
    if (process.platform === 'linux' && !env.XDG_RUNTIME_DIR && existsSync(runtime)) env.XDG_RUNTIME_DIR = runtime;
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { if (stdout.length < 65_536) stdout += String(chunk); });
    child.stderr.on('data', chunk => { if (stderr.length < 65_536) stderr += String(chunk); });
    child.once('error', error => resolvePromise({ code: null, stdout, stderr: error.message }));
    child.once('close', code => resolvePromise({ code, stdout, stderr }));
  });
}

export function serviceHost(): ServiceHost {
  const user = userInfo();
  return { platform: process.platform, home: homedir(), uid: user.uid, user: user.username, run: runService, wait: delay };
}

export interface ServiceDefinition {
  name: string;
  path: string;
  logPath?: string;
}

/** One service per profile; the default profile gets the plain name. */
export function serviceDefinition(profilePath: string, host: ServiceHost): ServiceDefinition | undefined {
  const suffix = resolve(profilePath) === resolve(defaultWorkerProfilePath())
    ? ''
    : `-${createHash('sha256').update(resolve(profilePath)).digest('hex').slice(0, 12)}`;
  if (host.platform === 'linux') {
    const name = `librechat-code${suffix}.service`;
    return { name, path: join(host.home, '.config', 'systemd', 'user', name) };
  }
  if (host.platform === 'darwin') {
    const name = `ai.librechat.code${suffix}`;
    return {
      name,
      path: join(host.home, 'Library', 'LaunchAgents', `${name}.plist`),
      logPath: join(host.home, 'Library', 'Logs', `librechat-code${suffix}.log`),
    };
  }
  return undefined;
}

/** Programs started by name outside the sandbox: by the worker, its sandbox library, and Git or npm for them. */
const HOST_PROGRAMS = ['rg', 'git', 'git-lfs', 'ssh', 'bwrap', 'socat', 'which', 'log', 'npm', 'node', 'bun', 'env', 'bash', 'sh', 'jq'];

function isInside(root: string, path: string): boolean {
  const inside = relative(root, path);
  return inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

/** Whether a path goes through `root` at any step, also by a link whose target does not exist yet. */
async function passesThrough(root: string, path: string): Promise<boolean> {
  const pending = path.split(sep);
  let current: string = sep;
  let links = 0;
  while (pending.length > 0) {
    const part = pending.shift();
    if (!part || part === '.') continue;
    const next = part === '..' ? dirname(current) : join(current, part);
    if (isInside(root, next)) return true;
    const target = await readlink(next).catch(() => undefined);
    if (target === undefined) {
      current = next;
      continue;
    }
    if (++links > 40) return true;
    if (isAbsolute(target)) current = sep;
    pending.unshift(...target.split(sep));
  }
  return false;
}

/**
 * A login service starts with a bare PATH, so commands would not find the person's tools.
 * Entries that lead into the workspace are left out: commands can write there, and the worker
 * itself starts programs by name. Entries are saved where they really are, so a link that a
 * command could change is never followed later.
 */
export async function servicePath(value: string, workspace?: string): Promise<string> {
  return (await workerPath(value, workspace === undefined ? [] : [workspace])).path;
}

/**
 * {@link servicePath} for every folder commands can write to, as a running worker keeps it for
 * itself and its commands. `omitted` names the entries that are relative or lead into a folder.
 */
export async function workerPath(value: string, folders: readonly string[]): Promise<{ path: string; omitted: string[] }> {
  const roots = await Promise.all(folders.map(folder => realpath(folder).catch(() => resolve(folder))));
  const omitted: string[] = [];
  const entries = await Promise.all(value.split(delimiter).map(async entry => {
    if (!isAbsolute(entry)) {
      if (entry !== '') omitted.push(entry);
      return undefined;
    }
    // An entry that does not exist would need its links checked again whenever it appears.
    const path = await realpath(entry).catch(() => undefined);
    if (path === undefined || /[\x00-\x1f\x7f]/.test(path)) return undefined;
    const unsafe = await Promise.all(roots.flatMap(root => HOST_PROGRAMS.map(name => passesThrough(root, join(path, name)))));
    if (!unsafe.includes(true)) return path;
    omitted.push(entry);
    return undefined;
  }));
  return {
    path: [...new Set([
      ...entries.filter(entry => entry !== undefined),
      '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin',
    ])].join(delimiter),
    omitted,
  };
}

export interface ServiceProgram {
  arguments: readonly string[];
  environment: Readonly<Record<string, string>>;
}

export async function serviceProgram(profilePath: string, workspace?: string): Promise<ServiceProgram> {
  // Absolute paths: `~/.bun/bin` and version managers are not on a service's PATH.
  const cli = await realpath(fileURLToPath(new URL('./cli.js', import.meta.url)));
  return {
    arguments: [process.execPath, ...RUNTIME_ARGS, cli, 'run', '--profile', resolve(profilePath)],
    environment: {
      PATH: await servicePath(process.env.PATH ?? '', workspace),
      LANG: process.env.LANG?.trim() || 'C.UTF-8',
      NODE_ENV: 'production',
    },
  };
}

function assertPrintable(values: readonly string[]): void {
  if (values.some(value => /[\x00-\x1f\x7f]/.test(value))) throw new Error('The service cannot use a path with control characters');
}

/** Quotes one word for systemd, which expands `%` everywhere and `$` in commands. */
function unitWord(value: string, command: boolean): string {
  const escaped = value.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%');
  return `"${command ? escaped.replace(/\$/g, '$$$$') : escaped}"`;
}

export function systemdUnit(program: ServiceProgram): string {
  assertPrintable([...program.arguments, ...Object.values(program.environment)]);
  return `# Written by lc-code setup. Remove it with: lc-code uninstall
[Unit]
Description=LibreChat code worker
StartLimitIntervalSec=0

[Service]
Type=simple
${Object.entries(program.environment).map(([name, value]) => `Environment=${unitWord(`${name}=${value}`, false)}`).join('\n')}
ExecStart=${program.arguments.map(value => unitWord(value, true)).join(' ')}
Restart=always
RestartSec=15s
KillMode=mixed
TimeoutStopSec=${STOP_SECONDS}s
OOMPolicy=continue
UMask=0077
LimitNOFILE=65536

[Install]
WantedBy=default.target
`;
}

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function launchAgent(name: string, logPath: string, program: ServiceProgram): string {
  assertPrintable([logPath, ...program.arguments, ...Object.values(program.environment)]);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by lc-code setup. Remove it with: lc-code uninstall -->
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(name)}</string>
  <key>ProgramArguments</key>
  <array>
${program.arguments.map(value => `    <string>${xml(value)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(program.environment).map(([key, value]) => `    <key>${xml(key)}</key><string>${xml(value)}</string>`).join('\n')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>ExitTimeOut</key><integer>${STOP_SECONDS}</integer>
  <key>Umask</key><integer>63</integer>
  <key>SoftResourceLimits</key>
  <dict><key>NumberOfFiles</key><integer>65536</integer></dict>
  <key>StandardOutPath</key><string>${xml(logPath)}</string>
  <key>StandardErrorPath</key><string>${xml(logPath)}</string>
</dict>
</plist>
`;
}

async function checked(host: ServiceHost, command: string, args: readonly string[]): Promise<void> {
  const result = await host.run(command, args);
  if (result.code !== 0) {
    const reason = result.stderr.trim().split('\n')[0];
    throw new Error(`${command} ${args[0] === '--user' ? args[1] : args[0]} failed${reason ? `: ${reason}` : ''}`);
  }
}

/** Why no login service can run here, or undefined when one can. */
export async function serviceUnavailable(host: ServiceHost): Promise<string | undefined> {
  if (host.platform === 'linux') {
    if ((await host.run('systemctl', ['--user', 'show-environment'])).code === 0) return undefined;
    return 'this session has no systemd user manager (in WSL, set systemd=true under [boot] in /etc/wsl.conf and restart WSL)';
  }
  if (host.platform === 'darwin') {
    if ((await host.run('launchctl', ['print', `gui/${host.uid}`])).code === 0) return undefined;
    return 'nobody is logged in to the desktop of this Mac';
  }
  return 'this system has no supported login service';
}

async function launchdLoaded(host: ServiceHost, name: string): Promise<boolean> {
  return (await host.run('launchctl', ['print', `gui/${host.uid}/${name}`])).code === 0;
}

/** `bootout` returns while the worker is still finishing its work, and loading again fails until it is gone. */
async function unloadLaunchAgent(host: ServiceHost, name: string): Promise<void> {
  if (!await launchdLoaded(host, name)) return;
  await host.run('launchctl', ['bootout', `gui/${host.uid}/${name}`]);
  for (let second = 0; second < STOP_SECONDS + 15; second++) {
    if (!await launchdLoaded(host, name)) return;
    await host.wait(1000);
  }
  throw new Error('The running service did not stop');
}

export interface InstalledService {
  definition: ServiceDefinition;
  /** Linux stops a person's services at logout unless lingering is on; this command turns it on. */
  lingerCommand?: string;
}

/** Writes the service, or rewrites it, and starts it. A running one finishes its work first. */
export async function installService(
  profilePath: string,
  workspace: string | undefined,
  host: ServiceHost = serviceHost(),
): Promise<InstalledService> {
  const definition = serviceDefinition(profilePath, host);
  const unavailable = await serviceUnavailable(host);
  if (!definition || unavailable) throw new Error(`No login service: ${unavailable ?? 'unsupported system'}`);
  const program = await serviceProgram(profilePath, workspace);
  const content = definition.logPath === undefined
    ? systemdUnit(program)
    : launchAgent(definition.name, definition.logPath, program);
  if (definition.logPath !== undefined) await mkdir(dirname(definition.logPath), { recursive: true, mode: 0o700 });
  // Whoever can replace this file runs code as this person at the next login.
  await assertPrivateStorageAncestors(dirname(definition.path), true);
  await mkdir(dirname(definition.path), { recursive: true, mode: 0o700 });
  const temporary = `${definition.path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
    await rename(temporary, definition.path);
  } finally {
    await rm(temporary, { force: true });
  }
  if (host.platform === 'darwin') {
    await unloadLaunchAgent(host, definition.name);
    await checked(host, 'launchctl', ['bootstrap', `gui/${host.uid}`, definition.path]);
    return { definition };
  }
  await checked(host, 'systemctl', ['--user', 'daemon-reload']);
  await checked(host, 'systemctl', ['--user', 'enable', definition.name]);
  await checked(host, 'systemctl', ['--user', 'restart', definition.name]);
  const linger = async () => (await host.run('loginctl', ['show-user', host.user, '--property=Linger'])).stdout.trim() === 'Linger=yes';
  if (!await linger()) {
    await host.run('loginctl', ['--no-ask-password', 'enable-linger', host.user]);
    if (!await linger()) return { definition, lingerCommand: `sudo loginctl enable-linger ${host.user}` };
  }
  return { definition };
}

export interface ServiceState {
  definition: ServiceDefinition;
  installed: boolean;
  running: boolean;
}

export async function serviceState(profilePath: string, host: ServiceHost = serviceHost()): Promise<ServiceState | undefined> {
  const definition = serviceDefinition(profilePath, host);
  if (!definition) return undefined;
  const installed = await readFile(definition.path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (host.platform === 'darwin') {
    const result = await host.run('launchctl', ['print', `gui/${host.uid}/${definition.name}`]);
    return { definition, installed, running: result.code === 0 && /^\s*state = running$/m.test(result.stdout) };
  }
  const active = await host.run('systemctl', ['--user', 'is-active', definition.name]);
  return { definition, installed, running: active.stdout.trim() === 'active' };
}

/** Stops the service after its work has finished and removes its file. */
export async function uninstallService(profilePath: string, host: ServiceHost = serviceHost()): Promise<boolean> {
  const state = await serviceState(profilePath, host);
  if (!state || (!state.installed && !state.running)) return false;
  const { definition } = state;
  if (host.platform === 'darwin') {
    await unloadLaunchAgent(host, definition.name);
    await rm(definition.path, { force: true });
    if (definition.logPath !== undefined) await rm(definition.logPath, { force: true });
    return true;
  }
  await checked(host, 'systemctl', ['--user', 'disable', '--now', definition.name]);
  await rm(definition.path, { force: true });
  await host.run('systemctl', ['--user', 'daemon-reload']);
  return true;
}

export function serviceLogCommand(definition: ServiceDefinition): string {
  return definition.logPath === undefined
    ? `journalctl --user -u ${definition.name} -n 50`
    : `tail -n 50 '${definition.logPath.replace(/'/g, "'\\''")}'`;
}
