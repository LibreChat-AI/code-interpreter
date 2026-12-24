import { spawn } from 'node:child_process';

type Run = (command: string, args: readonly string[]) => Promise<{ code: number | null; output: string }>;

export const runProbe: Run = (command, args) => new Promise(resolve => {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  let output = '';
  const collect = (chunk: Buffer) => { if (output.length < 4096) output += chunk.toString('utf8'); };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
  child.once('error', () => { clearTimeout(timer); resolve({ code: null, output }); });
  child.once('close', code => { clearTimeout(timer); resolve({ code, output }); });
});

interface Tool {
  name: string;
  purpose: string;
  probe: readonly [string, ...string[]];
}

const GIT: Tool = { name: 'git', purpose: 'to work with projects', probe: ['git', '--version'] };
const LINUX_TOOLS: readonly Tool[] = [
  { name: 'bubblewrap', purpose: 'the sandbox', probe: ['bwrap', '--version'] },
  { name: 'socat', purpose: 'network control', probe: ['socat', '-V'] },
  { name: 'ripgrep', purpose: 'file search', probe: ['rg', '--version'] },
  GIT,
  { name: 'bash', purpose: 'to run commands', probe: ['/bin/bash', '--version'] },
];

/** Package names match across these managers. */
const MANAGERS: readonly (readonly [string, string])[] = [
  ['apt-get', 'sudo apt-get update && sudo apt-get install -y'],
  ['dnf', 'sudo dnf install -y'],
  ['pacman', 'sudo pacman -S --needed'],
  ['zypper', 'sudo zypper install -y'],
];

/** Ubuntu 23.10 and later refuse unprivileged user namespaces to programs without a profile. */
const APPARMOR_FIX = `printf 'abi <abi/4.0>,\\ninclude <tunables/global>\\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\\n  userns,\\n}\\n' | sudo tee /etc/apparmor.d/bwrap && sudo apparmor_parser -r /etc/apparmor.d/bwrap`;

export interface ToolCheck {
  name: string;
  purpose: string;
  ok: boolean;
}

export interface ToolReport {
  tools: ToolCheck[];
  /** What to run, then rerun setup. Absent when everything works. */
  fix?: string;
}

async function installCommand(names: readonly string[], run: Run): Promise<string> {
  const found = await Promise.all(MANAGERS.map(async ([manager]) => (await run(manager, ['--version'])).code === 0));
  const manager = MANAGERS[found.indexOf(true)];
  return manager ? `${manager[1]} ${names.join(' ')}` : `Install these with your package manager: ${names.join(', ')}`;
}

/** Everything commands need, checked by starting it rather than by looking for a file. */
export async function checkCommandTools(
  platform: NodeJS.Platform = process.platform,
  run: Run = runProbe,
): Promise<ToolReport> {
  if (platform === 'darwin') {
    // /usr/bin/git exists without the developer tools, and starting it opens an install dialog.
    const developer = (await run('xcode-select', ['-p'])).code === 0;
    const ok = developer && (await run('git', ['--version'])).code === 0;
    return { tools: [{ name: GIT.name, purpose: GIT.purpose, ok }], ...(ok ? {} : { fix: 'xcode-select --install' }) };
  }
  if (platform !== 'linux') {
    return { tools: [], fix: 'Commands need macOS or Linux. On Windows, install WSL2 with "wsl --install" and run setup inside it' };
  }
  const tools = await Promise.all(LINUX_TOOLS.map(async tool => ({
    name: tool.name,
    purpose: tool.purpose,
    ok: (await run(tool.probe[0], tool.probe.slice(1))).code === 0,
  })));
  const missing = tools.filter(tool => !tool.ok).map(tool => tool.name);
  if (missing.length) return { tools, fix: await installCommand(missing, run) };
  const sandbox = await run('bwrap', ['--unshare-user', '--unshare-net', '--unshare-pid', '--ro-bind', '/', '/',
    '--dev', '/dev', '--proc', '/proc', '--', '/bin/bash', '-c', 'exit 0']);
  tools.push({ name: 'sandbox test', purpose: 'starts a contained command', ok: sandbox.code === 0 });
  if (sandbox.code === 0) return { tools };
  // Read directly: `sysctl` is in /usr/sbin, which is not on every account's PATH.
  const restricted = await run('cat', ['/proc/sys/kernel/apparmor_restrict_unprivileged_userns']);
  return {
    tools,
    fix: restricted.output.trim() === '1'
      ? APPARMOR_FIX
      : `This system does not let bubblewrap create a sandbox: ${sandbox.output.trim().split('\n')[0] || 'no reason given'}`,
  };
}

export function formatToolReport(report: ToolReport): string {
  return report.tools.map(tool => `  ${tool.ok ? 'ok     ' : 'missing'}  ${tool.name} (${tool.purpose})\n`).join('');
}
