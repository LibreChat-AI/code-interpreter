import { lstat, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

import { accessGrants, askAccess, confirmFullAccess, describeAccess, isAccessLevel } from './access.js';
import { browserSetupAttemptPath, hasBrowserSetupAttempt, removeBrowserSetup } from './browser-setup.js';
import { requireTools } from './setup-steps.js';
import { installService, serviceHost, serviceLogCommand, serviceState, uninstallService } from './service.js';
import { loadBridgeIdentity } from './storage.js';
import { defaultWorkerProfilePath, loadWorkerProfile, profileFlag, saveWorkerProfile } from './worker-profile.js';
import { readWorkerStatus, removeWorkerStatus, whileWorkerStopped, workerLockPath } from './worker-status.js';
import type { AccessLevel, AccessPrompts } from './access.js';
import type { WorkerProfile } from './worker-profile.js';

export const MANAGE_COMMANDS = ['status', 'access', 'uninstall'] as const;
export type ManageCommand = typeof MANAGE_COMMANDS[number];

export function isManageCommand(value: string | undefined): value is ManageCommand {
  return MANAGE_COMMANDS.some(command => command === value);
}

const USAGE: Record<ManageCommand, string> = {
  status: 'Usage: lc-code status [--profile <file>]\n\nShows whether this computer is connected, and what LibreChat may do on it.\n',
  access: `Usage: lc-code access [read | edit | run | full] [--profile <file>] [--yes]

Changes what LibreChat may do on this computer, without pairing it again.
Without a level, shows the choices. --yes skips the question for full access.
`,
  uninstall: `Usage: lc-code uninstall [--profile <file>] [--yes]

Stops the worker once its work has finished, then removes its login service,
its key and its settings from this computer. Your files stay. A setup that never
finished is removed too.
`,
};

const write = (message: string): void => void process.stdout.write(message);

interface ManageArguments {
  profilePath: string;
  yes: boolean;
  level?: string;
}

function parse(command: ManageCommand, args: readonly string[]): ManageArguments {
  const parsed: ManageArguments = { profilePath: resolve(defaultWorkerProfilePath()), yes: false };
  let profile: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--yes' && command !== 'status' && !parsed.yes) parsed.yes = true;
    else if ((arg === '--profile' || arg.startsWith('--profile=')) && profile === undefined) {
      profile = arg === '--profile' ? args[++index] : arg.slice('--profile='.length);
      if (!profile?.trim() || profile.startsWith('--')) throw new Error('--profile requires a file');
      parsed.profilePath = resolve(profile);
    } else if (command === 'access' && !arg.startsWith('--') && parsed.level === undefined) parsed.level = arg;
    else throw new Error(`Unknown option; use lc-code ${command} --help`);
  }
  return parsed;
}

async function ask(message: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('This needs a terminal; see --help for the options that answer it');
  const terminal = createInterface({ input: process.stdin, output: process.stdout, historySize: 0 });
  const closed = new AbortController();
  terminal.once('SIGINT', () => closed.abort(new Error('Cancelled')));
  terminal.once('close', () => closed.abort(new Error('Cancelled')));
  try { return (await terminal.question(message, { signal: closed.signal })).trim(); }
  finally { terminal.removeAllListeners('close'); terminal.close(); }
}

const prompts: AccessPrompts = { ask, write };

/** A setup that is waiting, or was killed, leaves an empty file where its profile will be. */
async function savedProfile(profilePath: string): Promise<WorkerProfile | undefined> {
  const metadata = await lstat(profilePath).catch(() => undefined);
  return metadata?.isFile() && metadata.size === 0 ? undefined : loadWorkerProfile(profilePath);
}

async function requireProfile(profilePath: string): Promise<WorkerProfile> {
  const profile = await savedProfile(profilePath);
  if (!profile) throw new Error('This computer is not set up yet; run lc-code setup');
  return profile;
}

const workspaceOf = (profile: WorkerProfile): string | undefined =>
  profile.workspace.type === 'directory' ? profile.workspace.path : undefined;

async function status(profilePath: string): Promise<void> {
  const profile = await savedProfile(profilePath);
  if (!profile) {
    write(await hasBrowserSetupAttempt(profilePath)
      ? 'Setup has not finished. Approve it in LibreChat, or run lc-code setup again.\n'
      : 'Not set up. Connect this computer with: lc-code setup\n');
    process.exitCode = 1;
    return;
  }
  const [worker, service, identity] = await Promise.all([
    readWorkerStatus(profilePath),
    serviceState(profilePath),
    loadBridgeIdentity(profile.identityPath).catch(() => undefined),
  ]);
  const connected = worker?.connectedAt !== undefined && worker.problem === undefined;
  let state = 'Not running';
  if (connected) state = `Connected since ${worker.connectedAt}`;
  else if (worker) state = 'Running, not connected';
  else if (service?.running) state = 'Starting';
  const saved = describeAccess(profile);
  const active = worker?.access ?? saved;
  const lines = [
    `Status:   ${state}`,
    ...(worker?.problem ? [`Problem:  ${worker.problem.message} (${worker.problem.at})`] : []),
    `Server:   ${identity?.codeApiUrl ?? 'unknown: the key file cannot be read'}`,
    `Folder:   ${workspaceOf(profile) ?? 'its own, made at setup'}`,
    `Access:   ${active}`,
    ...(active === saved ? [] : [`Saved:    ${saved}`, '          The running worker uses this after you stop it and start it again']),
    `At login: ${service?.installed ? 'starts by itself' : `off; start it with lc-code run${profileFlag(profilePath)}`}`,
    ...(!connected && service?.installed ? [`Log:      ${serviceLogCommand(service.definition)}`] : []),
  ];
  // One write, so a reader that stops early, such as `head`, cannot break it halfway.
  write(`${lines.join('\n')}\n`);
  if (!connected) process.exitCode = 1;
}

async function access({ profilePath, yes, level }: ManageArguments): Promise<void> {
  const profile = await requireProfile(profilePath);
  write(`Now: ${describeAccess(profile)}\n\n`);
  let chosen: AccessLevel;
  if (level === undefined) chosen = await askAccess(prompts);
  else {
    if (!isAccessLevel(level)) throw new Error('Choose read, edit, run, or full');
    if (level === 'full' && !yes && !await confirmFullAccess(prompts)) return;
    chosen = level;
  }
  const grants = accessGrants(chosen);
  await requireTools(grants);
  const { version, identityPath, workspace } = profile;
  await saveWorkerProfile(profilePath, { version, identityPath, workspace, ...grants });
  const service = await serviceState(profilePath);
  if (service?.installed) {
    write('\nRestarting. Work that is running now finishes first, with the old access.\n');
    await installService(profilePath, workspaceOf(profile), serviceHost());
    write(`Access is now: ${describeAccess(grants)}\n`);
    return;
  }
  write(`\nSaved: ${describeAccess(grants)}\n`);
  if (await readWorkerStatus(profilePath)) write('The worker that is running keeps the old access until you stop it and start it again.\n');
}

async function uninstall({ profilePath, yes }: ManageArguments, { ask, write }: AccessPrompts): Promise<void> {
  const profile = await savedProfile(profilePath);
  const service = await serviceState(profilePath);
  const unfinished = !profile && await hasBrowserSetupAttempt(profilePath);
  if (!profile && !service?.installed && !unfinished) {
    write('Nothing to remove.\n');
    return;
  }
  if (!yes) {
    write(unfinished
      ? 'This removes the setup that has not finished, and its key. Your files stay.\n'
      : 'This disconnects this computer and deletes its key. Connecting again needs a new approval.\nYour files stay.\n');
    if (!['y', 'yes'].includes((await ask('Continue? [y/N]: ')).toLowerCase())) return;
  }
  if (unfinished) {
    // The setup may have been approved while the question was open.
    const removal = await removeBrowserSetup(profilePath);
    if (removal === 'running') throw new Error('A setup is still running in a terminal. Stop it with Ctrl-C, then run this again');
    if (removal === 'finished') throw new Error('The setup has just finished, so nothing was removed. To disconnect this computer, run this again');
  }
  if (service?.installed || service?.running) write('Stopping. Work that is running now finishes first.\n');
  await uninstallService(profilePath);
  if (profile) {
    // The lock file goes too: a worker that was waiting for it finds no key.
    const removed = await whileWorkerStopped(profilePath, async () => {
      await rm(profile.identityPath, { force: true });
      await rm(dirname(browserSetupAttemptPath(profilePath)), { recursive: true, force: true });
      await removeWorkerStatus(profilePath);
      await rm(profilePath, { force: true });
      await rm(workerLockPath(profilePath), { force: true });
    });
    if (!removed) throw new Error('A worker is still running in a terminal. Stop it with Ctrl-C, then run this again');
  }
  write(`Removed ${unfinished ? 'the unfinished setup and its key' : 'the login service, the key and the settings'}.
Still there:
  - this computer's entry in LibreChat${unfinished ? ', if you approved it' : ''}, under
    Settings > Data controls > Code execution > Code environments
  - files LibreChat made in its own folder, under ~/.local/share/librechat/code
  - the lc-code program: npm uninstall -g @librechat/code, or bun remove -g @librechat/code
`);
}

export async function runManageCommand(command: ManageCommand, args: string[], terminal: AccessPrompts = prompts): Promise<void> {
  if (args.length === 1 && args[0] === '--help') return write(USAGE[command]);
  const parsed = parse(command, args);
  if (command === 'status') return status(parsed.profilePath);
  if (command === 'access') return access(parsed);
  return uninstall(parsed, terminal);
}
