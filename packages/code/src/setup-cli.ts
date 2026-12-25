import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { resolve } from 'node:path';

import { describeAccess } from './access.js';
import { setupCodeApiUrl, setupWorker } from './setup.js';
import { chooseAccess, chooseWorkspace, describeChoices, finishSetup, requireTools } from './setup-steps.js';
import { defaultWorkerProfilePath, loadWorkerProfile } from './worker-profile.js';
import { isValidBridgeWorkerId } from './protocol.js';
import { runBrowserSetupCommand } from './browser-setup-cli.js';
import { setupUsage } from './usage.js';
import type { SetupPrompts } from './setup-steps.js';

export const SETUP_HELP = `Usage: lc-code setup [<LibreChat address>] [options]

Connect this computer to LibreChat:
  lc-code setup https://chat.example.com

Asks which folder LibreChat may work in and what it may do there, checks the
tools it needs, and opens LibreChat for your approval. Then it starts by itself
whenever you log in. On a machine without a browser, open the address it shows
on another device and compare the code. If it is interrupted, run it again:
it continues with the same key, or starts over once the approval has expired.

  --access <level>          read, edit, run, or full; asked when left out
  --worker-dir <directory>  The folder LibreChat may work in
  --default-workspace       Use a new empty folder
  --machine-name <name>     Name shown in LibreChat (default: host name)
  --no-service              Do not start by itself; use lc-code run
  --no-browser              Show the address without opening a browser
  --start                   Run here in the terminal instead of as a service
  --cancel                  Cancel a setup that is waiting for approval
  --no-telemetry            Do not count this setup; see Usage data in the README

With a pairing code instead of browser approval:
Add the machine in LibreChat first, under
Settings > Data controls > Code execution > Code environments.
It gives you the address, worker ID, and code. This command does not
sign in to LibreChat or bypass its enrollment policy.

  --url <url>               Code API URL, including its /v1 prefix
  --worker-id <id>          Worker ID

For scripts:

  --non-interactive         Ask nothing; without --access, read-only
  --service                 Start by itself (on by default when asking questions)
  --code-stdin              Read the pairing code from stdin, never an argument
  --instance <url>          The LibreChat address, as an option
  --allow-workspace-writes  Allow file changes; prefer --access
  --allow-workspace-commands Allow sandboxed commands; prefer --access
  --profile <file>          Settings file, for a second connection
  --identity <file>         Key file, for a second connection
  --help                    Show this help

librechat-code remains available as a compatibility alias.
Afterwards: lc-code status, lc-code access, lc-code uninstall.
`;

const VALUE_FLAGS = new Set([
  '--instance',
  '--machine-name',
  '--url',
  '--worker-id',
  '--worker-dir',
  '--profile',
  '--identity',
  '--access',
]);
const BOOLEAN_FLAGS = new Set([
  '--no-browser',
  '--start',
  '--cancel',
  '--default-workspace',
  '--allow-workspace-writes',
  '--allow-workspace-commands',
  '--non-interactive',
  '--code-stdin',
  '--service',
  '--no-service',
  '--no-telemetry',
]);

export function parseSetupArguments(
  args: string[],
): Map<string, string | true> {
  const options = new Map<string, string | true>();
  if (args[0] && !args[0].startsWith('-')) args = ['--instance', ...args];
  for (let i = 0; i < args.length; i++) {
    const [flag, ...inline] = args[i].split('=');
    if (
      (!VALUE_FLAGS.has(flag) && !BOOLEAN_FLAGS.has(flag)) ||
      options.has(flag)
    ) {
      throw new Error(
        'Unknown or repeated setup option; use lc-code setup --help',
      );
    }
    if (BOOLEAN_FLAGS.has(flag)) {
      if (inline.length)
        throw new Error(
          'Setup switches do not accept a value; use setup --help',
        );
      options.set(flag, true);
    } else {
      const value = inline.length ? inline.join('=') : args[++i];
      if (
        !value?.trim() ||
        value.startsWith('--') ||
        /[\x00-\x1f\x7f]/.test(value)
      ) {
        throw new Error(
          'A setup option is missing its value; use setup --help',
        );
      }
      options.set(flag, value);
    }
  }
  if (options.has('--worker-dir') && options.has('--default-workspace')) {
    throw new Error('Choose --worker-dir or --default-workspace, not both');
  }
  if (options.has('--access') && ['--allow-workspace-writes', '--allow-workspace-commands'].some(flag => options.has(flag)))
    throw new Error('Choose --access or the separate --allow switches, not both');
  if (options.has('--service') && ['--no-service', '--start'].some(flag => options.has(flag)))
    throw new Error('Choose one of --service, --no-service, and --start');
  if (options.has('--instance') && ['--url', '--worker-id', '--code-stdin'].some(flag => options.has(flag)))
    throw new Error('Browser approval cannot be combined with manual pairing options');
  if (!options.has('--instance') && ['--machine-name', '--no-browser', '--start', '--cancel'].some(flag => options.has(flag)))
    throw new Error('Browser setup options require --instance');
  if (options.has('--non-interactive') && options.has('--instance') && !options.has('--cancel') &&
      !options.has('--worker-dir') && !options.has('--default-workspace'))
    throw new Error('Non-interactive browser setup requires --worker-dir or --default-workspace');
  if (
    options.has('--non-interactive') && !options.has('--instance') &&
    (!options.has('--url') ||
      !options.has('--worker-id') ||
      !options.has('--code-stdin') ||
      (!options.has('--worker-dir') && !options.has('--default-workspace')))
  ) {
    throw new Error(
      'Non-interactive setup requires --url, --worker-id, --code-stdin, and --worker-dir or --default-workspace',
    );
  }
  if (options.has('--code-stdin') && !options.has('--non-interactive')) {
    throw new Error('--code-stdin requires --non-interactive');
  }
  return options;
}

async function pairingCodeFromStdin(signal: AbortSignal): Promise<string> {
  let code = '';
  const abort = () => process.stdin.destroy(new Error('Setup cancelled'));
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    for await (const chunk of process.stdin) {
      code += String(chunk);
      if (Buffer.byteLength(code) > 1024)
        throw new Error('Pairing code input is too large');
      signal.throwIfAborted();
    }
    return code.trim();
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export async function runSetupCommand(args: string[], usageUrl?: string): Promise<void> {
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(SETUP_HELP);
    return;
  }
  const options = parseSetupArguments(args);
  const interactive = !options.has('--non-interactive');
  const usage = setupUsage(options.has('--no-telemetry'), usageUrl);
  if (interactive && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error(
      'Guided setup requires a terminal. For automation use --non-interactive and --code-stdin; see setup --help',
    );
  }
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('Setup cancelled'));
  process.once('SIGINT', abort);
  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, callback) {
      if (!muted) process.stdout.write(chunk);
      callback();
    },
  });
  const ask = async (message: string, secret = false): Promise<string> => {
    controller.signal.throwIfAborted();
    muted = secret;
    // Readline retains more than history (including a kill ring). Never reuse prompt state.
    const terminal = createInterface({
      input: process.stdin,
      output,
      terminal: true,
      historySize: 0,
    });
    terminal.on('SIGINT', abort);
    terminal.once('close', abort);
    process.stdout.write(message);
    try {
      return (
        await terminal.question('', { signal: controller.signal })
      ).trim();
    } finally {
      terminal.off('close', abort);
      terminal.off('SIGINT', abort);
      terminal.close();
      muted = false;
      if (secret) process.stdout.write('\n');
    }
  };
  const prompts: SetupPrompts = { interactive, ask, signal: controller.signal };
  try {
    const profilePath = resolve(
      String(options.get('--profile') ?? defaultWorkerProfilePath()),
    );
    if (interactive && !options.has('--cancel') && !options.has('--start')) {
      const existing = await loadWorkerProfile(profilePath);
      if (existing) {
        process.stdout.write(`This computer is already paired. Access: ${describeAccess(existing)}\n`);
        await finishSetup(profilePath, options, prompts);
        return;
      }
    }
    if (interactive && !['--instance', '--url', '--worker-id'].some(flag => options.has(flag))) {
      const address = await ask('LibreChat address (Enter to use a pairing code instead): ');
      if (address) options.set('--instance', address);
    }
    if (options.has('--instance')) {
      await runBrowserSetupCommand(options, prompts, usage);
      return;
    }
    const codeApiUrl = setupCodeApiUrl(
      String(
        options.get('--url') ?? (await ask('Code API URL (including /v1): ')),
      ),
    );
    const workerId = String(
      options.get('--worker-id') ?? (await ask('Worker ID from LibreChat: ')),
    );
    if (!isValidBridgeWorkerId(workerId))
      throw new Error('Enter the worker ID supplied by LibreChat');
    const workspaceDirectory = await chooseWorkspace(options, prompts);
    const grants = await chooseAccess(options, prompts);
    await requireTools(grants);
    process.stdout.write(
      `\nServer:  ${codeApiUrl}\nWorker:  ${workerId}\n${describeChoices(workspaceDirectory, grants)}\n`,
    );
    usage.announce();
    const code = interactive
      ? await ask('One-time pairing code (hidden, Ctrl-C to stop): ', true)
      : await pairingCodeFromStdin(controller.signal);
    await setupWorker({
      codeApiUrl,
      workerId,
      code,
      profilePath,
      identityPath: options.get('--identity') as string | undefined,
      workspaceDirectory,
      ...grants,
      signal: controller.signal,
    });
    await finishSetup(profilePath, options, prompts);
    await usage.send();
  } finally {
    process.off('SIGINT', abort);
    output.destroy();
  }
}
