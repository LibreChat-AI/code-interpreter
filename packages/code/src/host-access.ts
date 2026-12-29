import { lookup } from 'node:dns/promises';
import { readdir, stat } from 'node:fs/promises';
import { BlockList, isIP } from 'node:net';
import { join } from 'node:path';

/**
 * Where tools keep sign-ins, keys and private history, relative to the home directory.
 * The `full` policy lets commands read the rest of the disk and hides these. A location
 * that does not exist yet stays listed: it is hidden from the first command after it appears.
 * The list holds the locations known to it, so a key kept somewhere else is readable.
 */
const CREDENTIALS = [
  '.ssh', '.gnupg', '.pki', '.password-store', '.vault-token', '.1password', '.config/op',
  '.aws', '.azure', '.config/gcloud', '.oci', '.aliyun', '.config/doctl', '.config/hcloud', '.fly', '.databrickscfg',
  '.kube', '.docker', '.config/containers', '.config/helm', '.terraform.d', '.terraformrc', '.pulumi',
  '.config/gh', '.config/glab-cli', '.config/hub', '.git-credentials', '.config/git/credentials', '.netrc', '_netrc',
  '.npmrc', '.config/pnpm/rc', '.yarnrc', '.yarnrc.yml', '.bunfig.toml', '.config/.bunfig.toml',
  '.pypirc', '.config/pip', '.pip', '.config/pypoetry', '.cargo/credentials', '.cargo/credentials.toml',
  '.gem/credentials', '.bundle/config', '.composer/auth.json', '.config/composer/auth.json',
  '.m2/settings.xml', '.m2/settings-security.xml', '.gradle/gradle.properties', '.nuget/NuGet',
  '.pgpass', '.my.cnf', '.mylogin.cnf', '.s3cfg', '.boto', '.config/rclone', '.rclone.conf',
  '.cache/huggingface/token', '.huggingface', '.kaggle', '.config/wandb', '.config/configstore', '.vercel', '.config/netlify',
  '.config/.wrangler', '.wrangler', '.local/share/com.vercel.cli',
  '.claude', '.claude.json', '.codex', '.gemini', '.copilot', '.cursor', '.config/opencode', '.local/share/opencode',
  '.config/librechat', '.config/librechat-code', '.local/state/librechat',
  '.bash_history', '.zsh_history', '.zsh_sessions', '.local/share/fish/fish_history', '.python_history',
  '.node_repl_history', '.psql_history', '.mysql_history', '.rediscli_history', '.lesshst', '.viminfo',
  '.zhistory', '.histfile', '.sh_history', '.irb_history', '.sqlite_history', '.mongodb', '.config/pgcli', '.config/mycli',
  '.myclirc', '.local/share/atuin', '.config/atuin', '.mcfly', '.local/share/mcfly',
  '.config/sops', '.age', '.config/age', '.config/rbw', '.local/share/rbw', '.config/gopass', '.local/share/gopass',
  '.config/Bitwarden CLI', '.config/github-copilot', '.mc', '.minikube', '.talos',
  // Shell start files, where tokens are often exported.
  '.bashrc', '.bash_profile', '.bash_login', '.profile', '.zshrc', '.zshenv', '.zprofile', '.zlogin',
  '.config/fish/config.fish', '.config/fish/conf.d', '.config/fish/fish_variables', '.envrc', '.env',
];

const LINUX_CREDENTIALS = [
  '.local/share/keyrings', '.local/share/kwalletd', '.mozilla', '.thunderbird', '.var/app',
  'snap/firefox', 'snap/chromium', 'snap/thunderbird', '.config/google-chrome', '.config/google-chrome-beta',
  '.config/chromium', '.config/BraveSoftware', '.config/microsoft-edge', '.config/vivaldi', '.config/opera',
  '.config/1Password', '.config/Bitwarden', '.config/Slack', '.config/discord', '.config/Signal',
];

const DARWIN_CREDENTIALS = [
  'Library/Keychains', 'Library/Cookies', 'Library/HTTPStorages', 'Library/Safari', 'Library/Mail', 'Library/Messages',
  'Library/Containers', 'Library/Group Containers', 'Library/Accounts', 'Library/IdentityServices',
  ...['Google/Chrome', 'Google/Chrome Beta', 'Chromium', 'BraveSoftware', 'Microsoft Edge', 'Firefox', 'Arc', 'Vivaldi',
    'com.operasoftware.Opera', '1Password', 'Bitwarden', 'Slack', 'discord', 'Signal', 'Claude',
    'com.apple.TCC'].map(name => `Library/Application Support/${name}`),
];

export function hostCredentialPaths(home: string, platform: NodeJS.Platform): string[] {
  return [
    ...CREDENTIALS,
    ...(platform === 'darwin' ? DARWIN_CREDENTIALS : LINUX_CREDENTIALS),
  ].map(path => join(home, path));
}

/** Under WSL the person's Windows home directories are a second home, mounted outside the Linux one. */
export async function windowsUserDirectories(mounts = '/mnt'): Promise<string[]> {
  const drives = (await readdir(mounts).catch(() => [])).filter(name => /^[a-z]$/.test(name));
  const users = await Promise.all(drives.map(async drive => {
    const path = join(mounts, drive, 'Users');
    return (await stat(path).catch(() => undefined))?.isDirectory() ? path : undefined;
  }));
  return users.filter((path): path is string => path !== undefined);
}

/**
 * The person's own package caches stay read-only: whatever a command stored there would later
 * run outside the sandbox. Commands get private ones that go away with the worker.
 */
export function packageCacheVariables(directory: string): Record<string, string> {
  const cache = join(directory, 'cache');
  return {
    XDG_CACHE_HOME: cache,
    npm_config_cache: join(cache, 'npm'),
    YARN_CACHE_FOLDER: join(cache, 'yarn'),
    BUN_INSTALL_CACHE_DIR: join(cache, 'bun'),
    COREPACK_HOME: join(cache, 'corepack'),
    PIP_CACHE_DIR: join(cache, 'pip'),
    UV_CACHE_DIR: join(cache, 'uv'),
    CARGO_HOME: join(cache, 'cargo'),
    GOCACHE: join(cache, 'go-build'),
    GOMODCACHE: join(cache, 'go-mod'),
  };
}

const INTERNAL = new BlockList();
INTERNAL.addSubnet('0.0.0.0', 8, 'ipv4');
INTERNAL.addSubnet('127.0.0.0', 8, 'ipv4');
INTERNAL.addSubnet('169.254.0.0', 16, 'ipv4');
INTERNAL.addAddress('100.100.100.200', 'ipv4');
INTERNAL.addAddress('168.63.129.16', 'ipv4');
INTERNAL.addAddress('192.0.0.192', 'ipv4');
INTERNAL.addAddress('::', 'ipv6');
INTERNAL.addAddress('::1', 'ipv6');
INTERNAL.addSubnet('fe80::', 10, 'ipv6');
INTERNAL.addAddress('fd00:ec2::254', 'ipv6');

function isInternalAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  const value = mapped ?? address;
  return INTERNAL.check(value, isIP(value) === 6 ? 'ipv6' : 'ipv4');
}

/**
 * Open internet for `full`, without two things a proxy outside the sandbox could reach on a
 * command's behalf: cloud metadata services, which hand out the machine's credentials, and
 * services listening on the host's own loopback. The proxy resolves the name again, so this
 * stops names that point there, not a DNS server that changes its answer in between.
 */
export async function isAllowedOutboundHost(
  host: string,
  resolveHost: (host: string) => Promise<string[]> = async name =>
    (await lookup(name, { all: true })).map(entry => entry.address),
): Promise<boolean> {
  const name = host.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (isIP(name)) return !isInternalAddress(name);
  if (name === 'localhost' || name.endsWith('.localhost') || name === 'metadata.google.internal') return false;
  try {
    return !(await resolveHost(name)).some(isInternalAddress);
  } catch {
    // An unknown name fails in the proxy itself; a parent proxy may still know it.
    return true;
  }
}
