import { spawn } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { browserSetupEnd, cancelBrowserSetup, loadBrowserSetupAttempt, setupBrowserWorker, setupInstanceUrl } from './browser-setup.js';
import { defaultWorkerProfilePath } from './worker-profile.js';
import { RUNTIME_ARGS } from './runtime-args.js';
import { setupWorkspaceDirectory } from './setup.js';
import { accessLevelOf } from './access.js';
import { chooseAccess, chooseWorkspace, describeChoices, finishSetup, requireTools } from './setup-steps.js';
import { NO_USAGE } from './usage.js';
import type { SetupUsage } from './usage.js';
import type { SetupOptions, SetupPrompts } from './setup-steps.js';

/** No shell, token, or inbound callback listener is involved. */
export async function openSetupBrowser(url: string): Promise<boolean> {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY ||
      (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)) return false;
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'linux' ? 'xdg-open' : undefined;
  if (!command) return false;
  return new Promise<boolean>(resolve => {
    const child = spawn(command, [url], { stdio: 'ignore', shell: false });
    const timer = setTimeout(() => { child.kill(); resolve(false); }, 5000);
    child.once('error', () => { clearTimeout(timer); resolve(false); });
    child.once('exit', code => { clearTimeout(timer); resolve(code === 0); });
  });
}

export async function runBrowserSetupCommand(
  options: SetupOptions,
  prompts: SetupPrompts,
  setupUsage: SetupUsage = NO_USAGE,
): Promise<void> {
  const profilePath = resolve(String(options.get('--profile') ?? defaultWorkerProfilePath()));
  const instance = setupInstanceUrl(String(options.get('--instance')));
  const found = await loadBrowserSetupAttempt(profilePath);
  // A setup that is over binds nobody to its choices.
  const saved = found && !browserSetupEnd(found) ? found : undefined;
  if (saved && saved.request.instance !== instance) throw new Error('This profile has a setup attempt for another LibreChat instance. Resume the original instance or choose another profile');
  // Running a finished setup again repairs its files; it was counted before.
  const usage = found?.completed ? NO_USAGE : setupUsage;
  if (options.has('--cancel')) {
    await cancelBrowserSetup(profilePath, prompts.signal);
    process.stdout.write('Setup cancellation recorded. The local machine key and attempt were preserved.\n');
    return;
  }
  let workspaceDirectory = options.get('--worker-dir') as string | undefined;
  if (saved) {
    if (workspaceDirectory && (saved.profile.workspace.type !== 'directory' || await setupWorkspaceDirectory(workspaceDirectory) !== saved.profile.workspace.path))
      throw new Error('The workspace differs from the saved setup attempt');
    if (options.has('--default-workspace') && saved.profile.workspace.type !== 'private') throw new Error('The workspace differs from the saved setup attempt');
    if ((options.has('--allow-workspace-writes') && !saved.profile.allowWorkspaceWrites) ||
        (options.has('--allow-workspace-commands') && !saved.profile.allowWorkspaceCommands) ||
        (options.has('--access') && options.get('--access') !== accessLevelOf(saved.profile))) throw new Error('Permissions differ from the saved setup attempt');
    workspaceDirectory = saved.profile.workspace.type === 'directory' ? saved.profile.workspace.path : undefined;
    process.stdout.write('Resuming the saved setup attempt with its original machine key and access choices.\n');
  } else workspaceDirectory = await chooseWorkspace(options, prompts);
  const machineName = String(options.get('--machine-name') ?? saved?.request.machineName ?? hostname().replace(/[^A-Za-z0-9 ._()-]/g, '-').slice(0, 80));
  const { allowWorkspaceWrites, allowWorkspaceCommands, commandPolicy } = saved?.profile ?? await chooseAccess(options, prompts);
  const grants = { allowWorkspaceWrites, allowWorkspaceCommands, ...(commandPolicy ? { commandPolicy } : {}) };
  await requireTools(grants);
  process.stdout.write(`\nServer:  ${instance}\nName:    ${machineName}\n${describeChoices(workspaceDirectory, grants)}`);
  usage.announce();
  await setupBrowserWorker({
    instance, machineName, profilePath,
    identityPath: options.get('--identity') as string | undefined ?? saved?.profile.identityPath,
    workspaceDirectory, ...grants,
    signal: prompts.signal,
  }, {
    onReplaced: end => {
      process.stdout.write(`The earlier setup ${end === 'expired' ? 'has expired' : `was ${end}`}. Starting a new one with a new key.\n`);
    },
    onVerification: async status => {
      const attempt = (await loadBrowserSetupAttempt(profilePath))!;
      const fingerprint = createHash('sha256').update(createPublicKey(attempt.request.publicKey).export({ type: 'spki', format: 'der' })).digest('hex');
      process.stdout.write(`Machine key: SHA256:${fingerprint}\n`);
      // Always show both, even when opening a browser succeeds.
      process.stdout.write(`\nApprove this computer in LibreChat:\n  ${status.verificationUrl}\nVerification code: ${status.verificationCode}\nExpires: ${status.expiresAt}\n\nApprove only if the page shows the same code and key. Waiting for you.\n`);
      if (!options.has('--no-browser') && prompts.interactive && !await openSetupBrowser(status.verificationUrl))
        process.stdout.write('Could not open a browser here. Open the URL on another device and compare the code.\n');
    },
  });
  prompts.signal.throwIfAborted();
  if (options.has('--start')) {
    prompts.signal.throwIfAborted();
    process.stdout.write('\nApproved. Running in this terminal; stop with Ctrl-C.\n');
    void usage.send();
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [...RUNTIME_ARGS, fileURLToPath(new URL('./cli.js', import.meta.url)), 'run', '--profile', profilePath], { stdio: 'inherit' });
      const abort = () => child.kill('SIGINT');
      prompts.signal.addEventListener('abort', abort, { once: true });
      child.once('error', reject);
      child.once('exit', code => {
        prompts.signal.removeEventListener('abort', abort);
        if (code === 0 || prompts.signal.aborted) resolve();
        else reject(new Error('Worker stopped before a successful foreground session; enrollment and profile remain saved'));
      });
    });
  } else {
    await finishSetup(profilePath, options, prompts);
    await usage.send();
  }
}
