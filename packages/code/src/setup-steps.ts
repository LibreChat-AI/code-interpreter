import { setTimeout as delay } from 'node:timers/promises';

import { accessGrants, askAccess, describeAccess, isAccessLevel, confirmFullAccess } from './access.js';
import { privateFolderFix } from './private-folders.js';
import { checkCommandTools, formatToolReport } from './prerequisites.js';
import { installService, serviceHost, serviceLogCommand, serviceUnavailable } from './service.js';
import { setupWorkspaceDirectory } from './setup.js';
import { loadWorkerProfile, profileFlag } from './worker-profile.js';
import { readWorkerStatus } from './worker-status.js';
import type { WorkerProfile } from './worker-profile.js';

export interface SetupPrompts {
  interactive: boolean;
  ask(message: string, secret?: boolean): Promise<string>;
  signal: AbortSignal;
}

export type SetupOptions = Map<string, string | true>;
export type AccessGrants = Pick<WorkerProfile, 'allowWorkspaceWrites' | 'allowWorkspaceCommands' | 'commandPolicy'>;

const write = (message: string): void => void process.stdout.write(message);

export async function chooseWorkspace(options: SetupOptions, prompts: SetupPrompts): Promise<string | undefined> {
  const given = options.get('--worker-dir');
  if (typeof given === 'string') return setupWorkspaceDirectory(given);
  if (!prompts.interactive || options.has('--default-workspace')) return undefined;
  for (;;) {
    const answer = await prompts.ask('Folder LibreChat may work in (Enter to create a new empty one): ');
    if (!answer) return undefined;
    try { return await setupWorkspaceDirectory(answer); }
    catch (error) {
      prompts.signal.throwIfAborted();
      write(`${error instanceof Error && !('code' in error) ? error.message : 'That folder does not exist'}.\n`);
    }
  }
}

export async function chooseAccess(options: SetupOptions, prompts: SetupPrompts): Promise<AccessGrants> {
  const level = options.get('--access');
  if (typeof level === 'string') {
    if (!isAccessLevel(level)) throw new Error('--access must be read, edit, run, or full');
    if (level === 'full' && prompts.interactive && !await confirmFullAccess({ ask: prompts.ask, write }))
      throw new Error('Setup cancelled');
    return accessGrants(level);
  }
  const switches = {
    allowWorkspaceWrites: options.has('--allow-workspace-writes'),
    allowWorkspaceCommands: options.has('--allow-workspace-commands'),
  };
  if (!prompts.interactive || switches.allowWorkspaceWrites || switches.allowWorkspaceCommands) return switches;
  write('\n');
  return accessGrants(await askAccess({ ask: prompts.ask, write }));
}

/** Runs before anything is paired, so a missing tool costs no approval or pairing code. */
export async function requireTools(grants: AccessGrants): Promise<void> {
  const folders = await privateFolderFix();
  if (folders) {
    throw new Error(`other accounts can write to folders LibreChat uses. Fix this first, then run setup again:\n\n  ${folders}\n`);
  }
  if (!grants.allowWorkspaceCommands) return;
  write('\nChecking the tools commands need:\n');
  const report = await checkCommandTools();
  write(formatToolReport(report));
  if (report.fix) throw new Error(`fix this first, then run setup again:\n\n  ${report.fix}\n`);
}

export function describeChoices(workspaceDirectory: string | undefined, grants: AccessGrants): string {
  return `Folder:  ${workspaceDirectory ?? 'a new empty one'}\nAccess:  ${describeAccess(grants)}\n`;
}

const nextCommands = (flag: string): string =>
  `\n  lc-code status${flag}      see whether it is connected\n` +
  `  lc-code access${flag}      change what LibreChat may do\n` +
  `  lc-code uninstall${flag}   disconnect and remove it\n`;

async function waitUntilConnected(profilePath: string, signal: AbortSignal): Promise<boolean> {
  for (let attempt = 0; attempt < 60; attempt++) {
    if ((await readWorkerStatus(profilePath))?.connectedAt) return true;
    await delay(500, undefined, { signal });
  }
  return false;
}

/** The computer is paired by now: a service that cannot run is a note, not a failed setup. */
export async function finishSetup(profilePath: string, options: SetupOptions, prompts: SetupPrompts): Promise<void> {
  const flag = profileFlag(profilePath);
  const host = serviceHost();
  const wanted = options.has('--service') || (prompts.interactive && !options.has('--no-service'));
  const manual = `Start it with:\n  lc-code run${flag}\n`;
  if (!wanted) {
    write(`\nThis computer is paired. ${manual}`);
    return;
  }
  const unavailable = await serviceUnavailable(host);
  if (unavailable) {
    write(`\nThis computer is paired, but it cannot start by itself: ${unavailable}.\n${manual}`);
    return;
  }
  const profile = await loadWorkerProfile(profilePath);
  try {
    const service = await installService(profilePath, profile?.workspace.type === 'directory' ? profile.workspace.path : undefined, host);
    write('\nStarting. It will also start by itself after a restart.\n');
    if (service.lingerCommand) write(`To keep it running while you are logged out, run:\n  ${service.lingerCommand}\n`);
    if (await waitUntilConnected(profilePath, prompts.signal)) write('\nConnected. LibreChat can now use this computer.\n');
    else write(`\nIt is started but not connected yet. See why with:\n  ${serviceLogCommand(service.definition)}\n`);
    write(nextCommands(flag));
  } catch (error) {
    prompts.signal.throwIfAborted();
    write(`\nThis computer is paired, but the login service could not be set up: ${error instanceof Error ? error.message : 'unknown error'}\n${manual}`);
  }
}
