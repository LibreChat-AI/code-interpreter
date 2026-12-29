import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { constants as fsConstants, readFileSync, writeFileSync } from 'node:fs';
import type { Dirent, Stats } from 'node:fs';
import { access, lstat, mkdtemp, open, readdir, realpath, rm, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { matchesWorkspaceRoot } from './root-identity.js';
import { commandFailureDiagnostic, commandSetupFailureDiagnostic } from './command-diagnostics.js';
import type { CommandSetupStage } from './command-diagnostics.js';
import { assertEnvironmentResourcesStable, environmentResourceVariables } from './environment-resources.js';
import type { WorkspaceRootIdentity } from './root-identity.js';
import { withWorkspaceRoot, WorkspaceRootAccessError, spawnWithinWorkspace, realpath as rootedRealpath, stat as rootedStat } from './root-access.js';

import { SandboxManager } from '@anthropic-ai/sandbox-runtime';

import {
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_WORKSPACE_COMMAND_DEFAULT_OUTPUT_BYTES,
  BRIDGE_WORKSPACE_COMMAND_DEFAULT_TIMEOUT_MS,
  isWorkspaceToolRequest,
} from './protocol.js';
import {
  assertPrivateStorageAcl,
  assertPrivateStorageAncestors,
  removePrivateStorageAcl,
} from './private-storage.js';
import { WorkspaceToolError } from './workspace.js';
import { commandSecretsDigest, SecretRedactor } from './secrets.js';
import { areCommandSecrets } from './secrets-protocol.js';
import { OutputBuffer, renderCommandOutput } from './output.js';
import { meterCommand } from './command-resources.js';
import { restoreScratchTraversal } from './native-scratch.js';
import { writeLinkedWorktreeGitGuard } from './linked-worktree-git-guard.js';
import { sandboxHelperPath } from './sandbox-helper.js';

import type {
  ChildProcessWithoutNullStreams,
  SpawnOptionsWithoutStdio,
} from 'node:child_process';
import type {
  SandboxAskCallback,
  SandboxRuntimeConfig,
} from '@anthropic-ai/sandbox-runtime';
import {
  hostCredentialPaths,
  isAllowedOutboundHost,
  packageCacheVariables,
  windowsUserDirectories,
} from './host-access.js';
import { normalizeNativeSrtCommandPolicy } from './native-policy.js';
import type { NativeSrtCommandPolicy } from './native-policy.js';
import type {
  WorkspaceExecuteCommandRequest,
  WorkspaceExecuteCommandResult,
} from './protocol.js';
import type { CommandSecret } from './secrets-protocol.js';
import type { WorkspaceCommandContext, WorkspaceCommandSandbox } from './workspace.js';

const SAFE_CHILD_ENV_NAMES = new Set([
  'COLORTERM',
  'HOME',
  'LANG',
  'LC_ALL',
  'LOGNAME',
  'NO_COLOR',
  'PATH',
  'SHELL',
  'TERM',
  'TMPDIR',
  'USER',
]);

// Preserve the conventional proxy names, not arbitrary *_PROXY variables.
// SRT owns their final values and may replace them with its filtered proxy.
const PROXY_CHILD_ENV_NAMES = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
]);

// Windows resolves these names case-insensitively. Keep the exception
// platform-specific so similarly named POSIX variables remain denied.
const WINDOWS_CHILD_ENV_NAMES = new Set([
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
]);

let hostEnvironmentMutationQueue: Promise<void> = Promise.resolve();

const TRUSTED_GIT_ENVIRONMENT = {
  GIT_CONFIG_COUNT: '4',
  GIT_CONFIG_KEY_0: 'filter.lfs.clean',
  GIT_CONFIG_VALUE_0: 'git-lfs clean -- %f',
  GIT_CONFIG_KEY_1: 'filter.lfs.smudge',
  GIT_CONFIG_VALUE_1: 'git-lfs smudge -- %f',
  GIT_CONFIG_KEY_2: 'filter.lfs.process',
  GIT_CONFIG_VALUE_2: 'git-lfs filter-process',
  GIT_CONFIG_KEY_3: 'filter.lfs.required',
  GIT_CONFIG_VALUE_3: 'true',
} as const;
/** Sibling lanes share object storage, so a lane never starts automatic gc or maintenance. */
const LINKED_WORKTREE_GIT_ENVIRONMENT = {
  ...TRUSTED_GIT_ENVIRONMENT,
  GIT_CONFIG_COUNT: '6',
  GIT_CONFIG_KEY_4: 'gc.auto',
  GIT_CONFIG_VALUE_4: '0',
  GIT_CONFIG_KEY_5: 'maintenance.auto',
  GIT_CONFIG_VALUE_5: 'false',
} as const;

const NATIVE_SANDBOX_SCRATCH_PREFIX = 'librechat-code-srt-';
// SRT grants these shared compatibility paths by default. A worker-specific
// TMPDIR must also deny them or separate worker processes can exchange files.
const SRT_SHARED_SCRATCH_PATHS = ['/tmp/claude', '/private/tmp/claude'];
const SRT_SCRATCH_SELECTOR_NAMES = [
  'CLAUDE_CODE_TMPDIR',
  'CLAUDE_TMPDIR',
] as const;
// Capture this before any command wrapper can temporarily mutate process.env.
const HOST_TEMPORARY_ROOT = tmpdir();

interface NativeSandboxManager {
  isSupportedPlatform(): boolean;
  checkDependenciesAsync(): Promise<{ warnings: string[]; errors: string[] }>;
  initialize(
    config: SandboxRuntimeConfig,
    sandboxAskCallback?: SandboxAskCallback,
  ): Promise<void>;
  wrapWithSandboxArgv(
    command: string,
    binShell?: string,
    customConfig?: Partial<SandboxRuntimeConfig>,
    abortSignal?: AbortSignal,
    cwd?: string,
    options?: { commandId?: string; commandText?: string },
  ): Promise<{ argv: string[]; env: NodeJS.ProcessEnv }>;
    annotateStderrWithSandboxFailures(
        commandId: string,
        stderr: string,
    ): string;
  cleanupAfterCommand(): void;
  updateConfig?(config: SandboxRuntimeConfig): void;
  /** Sign-in values are sent in headers only. */
  getSentinelRegistry(): Pick<
    ReturnType<(typeof SandboxManager)['getSentinelRegistry']>,
    'sentinelsForHost'
  >;
  reset(): Promise<void>;
}

// SRT's default manager is process-global, including its policy and cleanup
// state. Distinct workspace objects must not reconfigure the same manager.
const managerOwners = new WeakMap<
  NativeSandboxManager,
  NativeSrtWorkspaceCommandSandbox
>();

type SpawnCommand = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio,
) => ChildProcessWithoutNullStreams;

const OOM_SCORE_ADJ = '/proc/self/oom_score_adj';

/** Raises this process's OOM score to at least `value` and returns the previous one. Best effort, Linux only. */
export function raiseOomScore(value: number): number | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const previous = Number(readFileSync(OOM_SCORE_ADJ, 'utf8'));
    if (previous < value) writeFileSync(OOM_SCORE_ADJ, String(value));
    return previous;
  } catch {
    return undefined;
  }
}

/**
 * Spawns at `score` or above: fork copies the score, and this process returns to its own at
 * once, so the kernel's OOM killer picks a runaway command before the executor that runs it.
 */
export function oomScoredSpawn(score: number, spawner: SpawnCommand = spawn): SpawnCommand {
  return (command, args, options) => {
    const previous = raiseOomScore(score);
    try {
      return spawner(command, args, options);
    } finally {
      if (previous != null && previous < score) {
        try {
          writeFileSync(OOM_SCORE_ADJ, String(previous));
        } catch {
          // A host that refuses the lower score keeps the executor at the command's, as before.
        }
      }
    }
  };
}

export interface NativeSrtWorkspaceCommandSandboxOptions {
  /** Explicit operator-approved stores, never inferred from process environment. */
  resources?: import('./environment-resources.js').LoadedEnvironmentResource[];
  workspaceIdentity?: WorkspaceRootIdentity;
  workspaceRoot: string;
  /** Present when `workspaceRoot` is a verified linked worktree lane of a checkout. */
  linkedWorktree?: {
    /** The checkout that owns the worktree; trusted as a Git safe directory. */
    checkoutRoot: string;
    /** `<checkout>/.git`: readable, but writable only at `writableGitPaths`. */
    commonGitDir: string;
    /** Shared objects and refs plus the lane's own metadata beneath `commonGitDir`. */
    writableGitPaths: string[];
  };
  commandPolicy?: NativeSrtCommandPolicy;
  /** Trusted worker files that must never become workspace-readable or writable. */
  protectedPaths?: string[];
  allowedDomains?: string[];
  environment?: NodeJS.ProcessEnv;
  manager?: NativeSandboxManager;
  spawnCommand?: SpawnCommand;
  /** Set to false to run commands unmeasured, with no `resources` on their results. */
  commandResources?: boolean;
  homeDirectory?: string;
  platform?: NodeJS.Platform;
  /** Trusted shell path used by SRT on POSIX hosts. */
  shellPath?: string;
  /** Trusted jq path used by generated programmatic scripts. */
  jqPath?: string;
  /** Host-owned credentials exposed only as SRT sentinels inside the sandbox. */
  maskedEnvironment?: {
    variables: Array<{
      name: string;
      injectHosts: string[];
      extract?: string;
    }>;
    resolve(
      signal?: AbortSignal,
      cwd?: string,
    ): Promise<Record<string, string>>;
    wrapCommand?(
      command: string,
      platform: NodeJS.Platform,
      environment: Readonly<Record<string, string>>,
    ): string;
  };
}

function linuxLaunchArgs(argv: string[]): string[] {
  const [shell, flag, script] = argv;
  if (argv.length !== 3 || basename(shell) !== 'bash' || flag !== '-c' ||
      Buffer.byteLength(script) <= 64 * 1024) {
    return argv;
  }
  // Linux also limits each exec argument (128 KiB on a 4 KiB page host).
  // SRT embeds every mount in one Bash program. Split on Unicode code points
  // so each piece stays under 64 KiB and reconstruct it without using stdin.
  const chunks = script.match(/[\s\S]{1,16384}/gu)!;
  return [
    shell,
    '-c',
    'printf -v __lc_launch "%s" "$@"; set --; eval "unset __lc_launch; $__lc_launch"',
    shell,
    ...chunks,
  ];
}

function isWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return (
    path === '' ||
    (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path))
  );
}

async function canonicalPath(path: string): Promise<string> {
  const absolute = resolve(path);
  let cursor = absolute;
  const missingSegments: string[] = [];
  for (;;) {
    try {
      return join(await realpath(cursor), ...missingSegments);
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor)
        throw new Error(`Cannot canonicalize protected path: ${path}`);
      missingSegments.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Paths inside a repository's own Git directory that Git treats as executable
 * configuration: hooks run on the next Git invocation, and `config` /
 * an existing `config.worktree` can define filter, diff, or fsmonitor commands
 * that later run unsandboxed. An existing `commondir` is denied too, since it
 * redirects the whole common Git directory to attacker-controlled config.
 *
 * A sandboxed command may write anywhere in the workspace root, so these are
 * denied explicitly for the registered root's `.git`. SRT's Linux mandatory
 * denies derive equivalents from the worker process's current directory, which
 * is not the registered root, so they never cover it; macOS instead applies
 * global `.git/hooks` and `.git/config` Seatbelt patterns. Denying the root's
 * own metadata directly keeps the guarantee identical on both platforms and
 * independent of the worker's cwd. Lane workspaces keep the whole common Git
 * directory read-only already, so this augments only the non-lane root.
 *
 * The set is recomputed before every ordinary root command, so a repository,
 * submodule, or linked worktree created after initialization is covered from
 * the next command on. The path-level denies hold only while `.git` itself
 * stays where it is. macOS refuses to move a denied path's parent directories;
 * on Linux a directory is refused only when it is a mount of its own, so the
 * `.git` directory found at initialization is a writable path of its own,
 * which SRT binds separately (see {@link rootGitDirectory}). A `.git` file,
 * which names the Git directory of a linked worktree or submodule, is denied
 * whole. Only submodule and linked-worktree Git directories
 * that exist at that moment are enumerated: masking a non-existent
 * `.git/modules` would block a later `git submodule add` from creating it
 * during the same command. `.git/info`
 * is intentionally omitted — its attributes reference filter/diff drivers by
 * name, but the commands those names resolve to live in the denied config, so
 * `info` alone cannot introduce a new executable.
 */
async function collectGitMetadataDenies(root: string): Promise<string[]> {
  const gitDir = join(root, '.git');
  const entry = await statIfPresent(gitDir);
  // A link to a file is left to SRT, which masks links inside writable paths.
  if (entry?.isFile()) return (await lstat(gitDir)).isFile() ? [gitDir] : [];
  if (!entry?.isDirectory()) return [];
  const denies = [join(gitDir, 'hooks'), join(gitDir, 'config')];
  await pushExistingDenies(denies, gitDir);
  for (const submoduleGitDir of await collectSubmoduleGitDirs(
    join(gitDir, 'modules'),
  )) {
    denies.push(join(submoduleGitDir, 'hooks'), join(submoduleGitDir, 'config'));
    await pushExistingDenies(denies, submoduleGitDir);
  }
  const worktreesDir = join(gitDir, 'worktrees');
  for (const entry of await readdirIfPresent(worktreesDir)) {
    if (entry.isDirectory()) {
      await pushExistingDenies(denies, join(worktreesDir, entry.name));
    }
  }
  return denies;
}

interface GitDirectory {
  path: string;
  dev: bigint;
  ino: bigint;
}

/**
 * The root's `.git` when it is a directory itself. A link is never one: bwrap
 * binds what a link points to, which would make a place outside the root
 * writable.
 *
 * Only the directory found at initialization becomes a mount. Every command
 * since then has had it as one and so could not replace it. A directory that
 * appears later could be swapped for a link by a command that started before
 * it, between this look and the next command's bind.
 */
async function rootGitDirectory(root: string): Promise<GitDirectory | undefined> {
  const path = join(root, '.git');
  try {
    const entry = await lstat(path, { bigint: true });
    return entry.isDirectory() ? { path, dev: entry.dev, ino: entry.ino } : undefined;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/**
 * `commondir` and `config.worktree` are read strictly by Git when present —
 * `commondir` at every startup, `config.worktree` whenever `worktreeConfig`
 * is enabled — and SRT masks a non-existent deny target with an empty
 * `/dev/null` bind that Git cannot open, failing every Git command. Denying
 * them only where they already exist keeps the mask a read-only bind of the
 * real file. `config` and `hooks` stay unconditional: they always exist in a
 * real repository. In a repository that already enables `worktreeConfig`, a
 * missing `config.worktree` therefore stays creatable, like a new
 * `commondir`; the package README lists both with the other residuals of a
 * writable workspace.
 */
async function pushExistingDenies(paths: string[], gitDir: string): Promise<void> {
  for (const name of ['config.worktree', 'commondir']) {
    const candidate = join(gitDir, name);
    if (await statIfPresent(candidate)) paths.push(candidate);
  }
}

/**
 * Enumerate every submodule Git directory beneath `.git/modules`, following the
 * `<gitdir>/modules/<name>` nesting Git uses for recursive submodules. A
 * directory holding a `HEAD` file is a Git directory; any other directory is an
 * intermediate segment of a submodule path that itself contains slashes.
 */
async function collectSubmoduleGitDirs(modulesDir: string): Promise<string[]> {
  const found: string[] = [];
  const stack = [modulesDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const entries = await readdirIfPresent(dir);
    if (entries.some(entry => entry.isFile() && entry.name === 'HEAD')) {
      found.push(dir);
      if (
        entries.some(entry => entry.isDirectory() && entry.name === 'modules')
      ) {
        stack.push(join(dir, 'modules'));
      }
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) stack.push(join(dir, entry.name));
    }
  }
  return found;
}

/**
 * Absence is an expected answer while inspecting Git metadata. Any other
 * failure (for example `EACCES`) propagates, so metadata that cannot be
 * inspected fails the command closed instead of silently dropping a deny.
 */
function isMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

async function statIfPresent(path: string): Promise<Stats | undefined> {
  try {
    return await stat(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function readdirIfPresent(path: string): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

function boundedUtf8(buffer: Buffer, budget: number): string {
  let end = Math.min(buffer.byteLength, budget);
  while (end > 0) {
    const value = buffer.subarray(0, end).toString('utf8');
    if (Buffer.byteLength(value) <= budget) return value;
    end -= 1;
  }
  return '';
}

function deniedEnvironmentNames(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  return Object.keys(environment)
        .filter(name => {
      const normalized = platform === 'win32' ? name.toUpperCase() : name;
      return (
        normalized.startsWith('LIBRECHAT_CODE_') ||
        (!SAFE_CHILD_ENV_NAMES.has(normalized) &&
          !PROXY_CHILD_ENV_NAMES.has(normalized) &&
                    !(
                        platform === 'win32' &&
                        WINDOWS_CHILD_ENV_NAMES.has(normalized)
                    ) &&
          !normalized.startsWith('LC_'))
      );
    })
    .sort();
}

function normalizedEnvironmentName(
  name: string,
  platform: NodeJS.Platform,
): string {
  return platform === 'win32' ? name.toUpperCase() : name;
}

/** Distinguishes an unsupported host filesystem from an implementation fault. */
export class CopyOnWriteCloneUnavailableError extends WorkspaceToolError {
  constructor() {
    super(
      'Selected-workspace PTC requires copy-on-write filesystem cloning',
      'COMMAND_UNAVAILABLE',
    );
    this.name = 'CopyOnWriteCloneUnavailableError';
  }
}

function isCopyOnWriteUnsupported(
  error: unknown,
  platform: NodeJS.Platform,
): boolean {
  if (platform === 'win32') return true;
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOTSUP' || error.code === 'EOPNOTSUPP')
  ) {
    return true;
  }
  return (
    error instanceof Error &&
    error.message.toLowerCase().includes('operation not supported')
  );
}

export class NativeSrtWorkspaceCommandSandbox implements WorkspaceCommandSandbox {
  readonly mutationFailuresAreAtomic = true as const;
  private readonly manager: NativeSandboxManager;
  private readonly spawnCommand: SpawnCommand;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private initialized?: Promise<void>;
  private canonicalRoot?: string;
  /** A lane's shared Git directory; replay probes of the lane must read it too. */
  private canonicalCommonGitDir?: string;
  private runtimeConfig?: SandboxRuntimeConfig;
  /** The set of secrets the manager was started with; empty for none. */
  private secretsDigest = '';
    private denyReadPaths: string[] = [];
    /** Decides hosts outside the allowlist. Every start of the manager must pass this same one. */
    private allowHost?: SandboxAskCallback;
    /** Set when commands can read the host, so its credential locations must stay hidden. */
    private credentialHome?: string;
  private privatePackageCaches = false;
    private denyWritePaths: string[] = [];
    /** Worker-owned write denies that precede each command's live Git metadata denies. */
    private baseDenyWritePaths: string[] = [];
  /** The root's `.git` directory at initialization, a writable path of its own while it stays that directory. */
  private rootGit?: GitDirectory;
  private rootGitHeld = false;
    private get gitEnvironment():
        | typeof TRUSTED_GIT_ENVIRONMENT
        | typeof LINKED_WORKTREE_GIT_ENVIRONMENT {
        return this.options.linkedWorktree
            ? LINKED_WORKTREE_GIT_ENVIRONMENT
            : TRUSTED_GIT_ENVIRONMENT;
    }
  private scratchDirectory?: string;
  private scratchHandle?: FileHandle;
  /** A private sibling of scratch, readable but never writable by lane commands. */
  private gitGuardDirectory?: string;
  /** Revealed read-only when the hidden home directory contains it. */
  private sandboxHelper?: string;
  private execution?: Promise<WorkspaceExecuteCommandResult>;
  private closing?: Promise<void>;
  private resetFailed = false;

  constructor(
    private readonly options: NativeSrtWorkspaceCommandSandboxOptions,
  ) {
    this.manager = options.manager ?? SandboxManager;
    this.spawnCommand = options.spawnCommand ?? spawn;
    this.environment = { ...(options.environment ?? process.env) };
    this.platform = options.platform ?? process.platform;
  }

  /** Fail closed before the worker advertises command execution. */
  async prepare(): Promise<void> {
    await this.initialize();
  }

  private async initialize(): Promise<void> {
    if (this.closing || this.resetFailed) {
      throw new WorkspaceToolError(
        'Native sandbox is closing or requires cleanup',
        'COMMAND_UNAVAILABLE',
      );
    }
    if (this.initialized) return this.initialized;
    const owner = managerOwners.get(this.manager);
    if (owner && owner !== this) {
      throw new WorkspaceToolError(
        'Native sandbox manager already belongs to another workspace; use a separate worker process',
        'COMMAND_UNAVAILABLE',
      );
    }
    managerOwners.set(this.manager, this);
        this.initialized = this.initializeOnce().catch(async error => {
      await this.manager.reset().catch(() => {
        this.resetFailed = true;
      });
      await this.removeLinkedWorktreeGitGuard().catch(() => undefined);
      await this.removeScratchDirectory().catch(() => undefined);
      if (!this.resetFailed) managerOwners.delete(this.manager);
      this.initialized = undefined;
      throw error;
    });
    return this.initialized;
  }

  private async initializeOnce(): Promise<void> {
    if (!this.manager.isSupportedPlatform()) {
      throw new WorkspaceToolError(
        'Native sandbox is unsupported on this platform',
        'COMMAND_UNAVAILABLE',
      );
    }
    const root = await realpath(this.options.workspaceRoot);
    if (this.options.workspaceIdentity && !await matchesWorkspaceRoot(root, this.options.workspaceIdentity)) {
      throw new WorkspaceToolError('Selected project changed before sandbox admission', 'REGISTRATION_INVALID');
    }
    if (!(await stat(root)).isDirectory()) {
      throw new WorkspaceToolError(
        'Native sandbox workspace is unavailable',
        'COMMAND_UNAVAILABLE',
      );
    }
        const home = await canonicalPath(
            this.options.homeDirectory ?? homedir(),
        );
    if (isWithin(root, home)) {
      throw new WorkspaceToolError(
        'Native sandbox workspace cannot contain the worker home directory',
        'REGISTRATION_INVALID',
      );
    }
    const protectedPaths = await Promise.all(
      (this.options.protectedPaths ?? []).map(canonicalPath),
    );
    const resources = this.options.resources ?? [];
    await assertEnvironmentResourcesStable(resources);
    for (const resource of resources) {
      if (isWithin(root, resource.path) || isWithin(resource.path, root) ||
          protectedPaths.some(path => isWithin(resource.path, path) || isWithin(path, resource.path))) {
        throw new WorkspaceToolError('Environment resource overlaps a workspace or worker control path', 'REGISTRATION_INVALID');
      }
    }
        if (protectedPaths.some(path => isWithin(root, path))) {
      throw new WorkspaceToolError(
        'Native sandbox workspace cannot contain worker control files',
        'REGISTRATION_INVALID',
      );
    }
    const sharedScratchPaths = await Promise.all(
      (this.platform === 'win32' ? [] : SRT_SHARED_SCRATCH_PATHS).map(
        canonicalPath,
      ),
    );
    const inheritedWritablePaths = [
      ...sharedScratchPaths,
      ...(await Promise.all(
                [
                    join(home, '.npm', '_logs'),
                    join(home, '.claude', 'debug'),
                ].map(canonicalPath),
      )),
    ];
        const deniedInheritedWritablePaths = [
            ...new Set(inheritedWritablePaths),
        ];
        if (deniedInheritedWritablePaths.some(path => isWithin(path, root))) {
      throw new WorkspaceToolError(
        'Native sandbox workspace cannot be inside an inherited writable path',
        'REGISTRATION_INVALID',
      );
    }
    const commandPolicy = normalizeNativeSrtCommandPolicy(
      this.options.commandPolicy,
    );
    const hostReadable = commandPolicy.filesystem?.read === 'host';
    // A linked location is hidden where it really is: bubblewrap cannot mount over a link.
    // People link their shell history to /dev/null, which commands still need.
    const hiddenPaths = hostReadable ? await this.credentialTargets(home, root) : [home];
    if (this.platform === 'linux' && commandPolicy.preset !== 'trusted-vm') {
      hiddenPaths.push(...await windowsUserDirectories());
    }
    const dependencies = await this.manager.checkDependenciesAsync();
    if (dependencies.errors.length > 0) {
      throw new WorkspaceToolError(
        `Native sandbox dependencies are unavailable: ${dependencies.errors.join('; ')}`,
        'COMMAND_UNAVAILABLE',
      );
    }
    // Without seccomp, SRT on Linux only warns and leaves every Unix socket open.
    if (
      !commandPolicy.network.allowAllUnixSockets &&
      this.platform === 'linux' &&
      dependencies.warnings.some(warning => warning.includes('seccomp'))
    ) {
      throw new WorkspaceToolError(
        `The ${commandPolicy.preset} command policy requires seccomp to block Unix sockets`,
        'COMMAND_UNAVAILABLE',
      );
    }
    if (this.platform !== 'win32') {
      try {
                await access(
                    this.options.shellPath ?? '/bin/bash',
                    fsConstants.X_OK,
                );
      } catch {
        throw new WorkspaceToolError(
          `Native sandbox shell is unavailable: ${this.options.shellPath ?? '/bin/bash'}`,
          'COMMAND_UNAVAILABLE',
        );
      }
    }
    const lane = this.options.linkedWorktree;
    if (lane && this.platform === 'win32') {
      throw new WorkspaceToolError('Linked worktree Git guard requires a POSIX host', 'COMMAND_UNAVAILABLE');
    }
    const commonGitDir = lane ? await canonicalPath(lane.commonGitDir) : undefined;
    const checkoutRoot = lane ? await canonicalPath(lane.checkoutRoot) : undefined;
    const writableGitPaths = lane
      ? await Promise.all(lane.writableGitPaths.map(canonicalPath))
      : [];
    if (
      lane &&
      (commonGitDir == null ||
        checkoutRoot == null ||
        !isWithin(checkoutRoot, commonGitDir) ||
        !isWithin(checkoutRoot, root) ||
        isWithin(commonGitDir, home) ||
        protectedPaths.some(path => isWithin(commonGitDir, path)) ||
        writableGitPaths.some(
          (path, index) =>
            path !== resolve(lane.writableGitPaths[index]!) ||
            path === commonGitDir ||
            !isWithin(commonGitDir, path),
        ))
    ) {
      throw new WorkspaceToolError(
        'Linked worktree Git storage is outside its checkout',
        'REGISTRATION_INVALID',
      );
    }
    const laneGitPaths = commonGitDir ? [commonGitDir] : [];
    /**
     * On Linux, SRT hides a read-denied directory (such as the worker home) under a
     * tmpfs and then re-binds writes before reads, so the read-only bind of the whole
     * common Git directory would mask its writable descendants. SRT processes read
     * denies shallow-first, re-binding each one's writes on top, so listing every
     * existing writable Git directory as a deeper deny restores its write bind after
     * the ancestor read bind. The common directory stays a live, read-only host
     * directory: nothing can be created at its top level.
     */
    const laneWriteRebinds =
      this.platform === 'linux'
        ? (
            await Promise.all(
              writableGitPaths.map(async path =>
                (await stat(path).catch(() => undefined))?.isDirectory() ? path : undefined,
              ),
            )
          ).filter((path): path is string => path != null)
        : [];
    const canonicalScratchDirectory =
      await this.createScratchDirectory(sharedScratchPaths);
    if (
      canonicalScratchDirectory &&
      isWithin(root, canonicalScratchDirectory)
    ) {
      throw new WorkspaceToolError(
        'Native sandbox workspace cannot contain worker scratch storage',
        'REGISTRATION_INVALID',
      );
    }
    if (lane && !canonicalScratchDirectory) {
      throw new WorkspaceToolError('Linked worktree Git guard requires private scratch storage', 'COMMAND_UNAVAILABLE');
    }
    const gitGuardDirectory = lane
      ? await this.createLinkedWorktreeGitGuard(canonicalScratchDirectory!)
      : undefined;
    // A lane already keeps the shared common Git directory read-only; only
    // the non-lane root exposes a writable `.git` whose executable metadata
    // SRT's cwd-derived mandatory denies do not reach.
    const rootGitMetadataDenies = lane
      ? []
      : await collectGitMetadataDenies(root);
    this.rootGit = lane ? undefined : await rootGitDirectory(root);
    this.rootGitHeld = this.rootGit !== undefined;
    const unrestrictedNetwork =
      commandPolicy.network.outbound === 'unrestricted';
    const network: SandboxRuntimeConfig['network'] = {
        allowedDomains: [...(this.options.allowedDomains ?? [])],
        deniedDomains: [],
        strictAllowlist: !unrestrictedNetwork,
        allowAllUnixSockets: commandPolicy.network.allowAllUnixSockets,
        allowLocalBinding: commandPolicy.network.allowLocalBinding,
        ...(commandPolicy.network.allowOwnedUnixSockets
            ? {
                  allowUnixSockets: [
                      root,
                      ...(canonicalScratchDirectory
                          ? [canonicalScratchDirectory]
                          : []),
                  ],
              }
            : {}),
        ...(this.options.maskedEnvironment ? { tlsTerminate: {} } : {}),
    };
    if (this.platform === 'linux' && !commandPolicy.network.allowAllUnixSockets) {
      const helper = await sandboxHelperPath();
      this.sandboxHelper = helper && isWithin(home, helper) ? helper : undefined;
    }
    const helperPaths = this.sandboxHelper ? [this.sandboxHelper] : [];
    const config: SandboxRuntimeConfig = {
      network,
      // Start exactly the file that is revealed.
      ...(this.sandboxHelper ? { seccomp: { applyPath: this.sandboxHelper } } : {}),
      filesystem: {
        denyRead: [
          ...hiddenPaths,
                    ...sharedScratchPaths.filter(path =>
            deniedInheritedWritablePaths.includes(path),
          ),
          ...laneWriteRebinds,
        ],
        allowRead: [
          root,
          ...helperPaths,
          ...resources.map(resource => resource.path),
          ...laneGitPaths,
          ...(gitGuardDirectory ? [gitGuardDirectory] : []),
                    ...(canonicalScratchDirectory
                        ? [canonicalScratchDirectory]
                        : []),
        ],
        allowWrite: [
          root,
          ...(this.rootGit ? [this.rootGit.path] : []),
          ...resources.filter(resource => resource.access === 'read-write').map(resource => resource.path),
          ...writableGitPaths,
                    ...(canonicalScratchDirectory
                        ? [canonicalScratchDirectory]
                        : []),
        ],
        denyWrite: [
          ...protectedPaths,
          ...helperPaths,
          ...resources.filter(resource => resource.access === 'read-only').map(resource => resource.path),
          ...deniedInheritedWritablePaths,
          ...rootGitMetadataDenies,
          ...(gitGuardDirectory ? [gitGuardDirectory] : []),
        ],
        allowGitConfig: false,
      },
      credentials: {
                files: protectedPaths.map(path => ({
          path,
          mode: 'deny' as const,
        })),
        envVars: [
          ...deniedEnvironmentNames(
            {
              ...this.environment,
              CLAUDE_CODE_TMPDIR: '',
              CLAUDE_TMPDIR: '',
            },
            this.platform,
          )
                        .filter(name => {
              const normalized = normalizedEnvironmentName(
                name,
                this.platform,
              );
              return (
                                !Object.hasOwn(
                                    TRUSTED_GIT_ENVIRONMENT,
                                    normalized,
                                ) &&
                !this.options.maskedEnvironment?.variables.some(
                                    variable =>
                    normalizedEnvironmentName(
                      variable.name,
                      this.platform,
                    ) === normalized,
                )
              );
            })
                        .map(name => ({ name, mode: 'deny' as const })),
                    ...(this.options.maskedEnvironment?.variables.map(
                        variable => ({
            ...variable,
            mode: 'mask' as const,
                            ...(variable.extract
                                ? { onExtractNoMatch: 'error' as const }
                                : {}),
                        }),
                    ) ?? []),
        ],
      },
      allowAppleEvents: false,
      enableWeakerNestedSandbox: false,
      enableWeakerNetworkIsolation: false,
      git: { safeDirectories: checkoutRoot ? [root, checkoutRoot] : [root] },
    };
    this.allowHost = unrestrictedNetwork
      ? async ({ host }) => !hostReadable || await isAllowedOutboundHost(host)
      : undefined;
    await this.startManager(config);
    this.canonicalRoot = root;
    this.canonicalCommonGitDir = commonGitDir;
    this.runtimeConfig = config;
    this.privatePackageCaches = hostReadable;
    this.credentialHome = hostReadable ? home : undefined;
        this.denyReadPaths = [
            ...hiddenPaths,
            ...sharedScratchPaths.filter(path =>
                deniedInheritedWritablePaths.includes(path),
            ),
        ];
        this.baseDenyWritePaths = [
            ...protectedPaths,
            ...helperPaths,
            ...resources.filter(resource => resource.access === 'read-only').map(resource => resource.path),
            ...deniedInheritedWritablePaths,
        ];
        this.denyWritePaths = [
            ...protectedPaths,
            ...helperPaths,
            ...resources.filter(resource => resource.access === 'read-only').map(resource => resource.path),
            ...deniedInheritedWritablePaths,
            ...rootGitMetadataDenies,
            ...(gitGuardDirectory ? [gitGuardDirectory] : []),
        ];
  }

  async execute(
    request: WorkspaceExecuteCommandRequest,
    signal?: AbortSignal,
    context?: WorkspaceCommandContext,
  ): Promise<WorkspaceExecuteCommandResult> {
    if (this.execution || this.closing) {
      throw new WorkspaceToolError(
        'Native sandbox already has an active command or is closing',
        'COMMAND_UNAVAILABLE',
      );
    }
    const secrets = context?.secrets ?? [];
    const execution = this.withSecrets(secrets, () => this.executeExclusive(request, signal, undefined, undefined, undefined,
      undefined, context?.commandDeadlineAtMs, this.options.commandResources !== false, secrets));
    this.execution = execution;
    try {
      return await execution;
    } finally {
      this.execution = undefined;
    }
  }

  /**
   * Allocate an owner-only execution directory that is already inside this
   * sandbox's allowlist. The caller must remove the returned directory after
   * the execution settles. It is intentionally unavailable on native Windows
   * until the restricted-account TEMP directory can be opened and verified by
   * the trusted parent process.
   */
  async createExecutionDirectory(): Promise<string> {
    await this.initialize();
    if (!this.scratchDirectory || this.platform === 'win32') {
      throw new WorkspaceToolError(
        'Native programmatic execution storage is unavailable',
        'COMMAND_UNAVAILABLE',
      );
    }
    return await mkdtemp(join(this.scratchDirectory, 'execution-'));
  }

  /**
   * Clone the current workspace into private scratch for a side-effect-
   * equivalent replay probe. Platform clone flags are intentionally strict:
   * silently falling back to a byte copy would make every tool-bearing run
   * consume time and disk proportional to the repository size.
   */
  async createProgrammaticProbeWorkspace(
    executionDirectory: string,
    signal?: AbortSignal,
  ): Promise<string> {
    try {
      return await withWorkspaceRoot(this.options.workspaceRoot, this.options.workspaceIdentity,
        () => this.createBoundProgrammaticProbeWorkspace(executionDirectory, signal));
    } catch (error) {
      if (error instanceof WorkspaceRootAccessError) throw new WorkspaceToolError('Selected project changed before probe staging', 'REGISTRATION_INVALID');
      throw error;
    }
  }

  private async createBoundProgrammaticProbeWorkspace(executionDirectory: string, signal?: AbortSignal): Promise<string> {
    await this.initialize();
    if (this.options.workspaceIdentity && !await matchesWorkspaceRoot(this.options.workspaceRoot, this.options.workspaceIdentity)) {
      throw new WorkspaceToolError('Selected project changed before probe staging', 'REGISTRATION_INVALID');
    }
    const scratchDirectory = this.scratchDirectory;
    const root = this.canonicalRoot;
    let parent: string;
    try {
      parent = await realpath(executionDirectory);
      if (
        !scratchDirectory ||
        !root ||
        !isWithin(scratchDirectory, parent) ||
        !(await stat(parent)).isDirectory()
      ) {
        throw new Error('invalid execution directory');
      }
    } catch {
      throw new WorkspaceToolError(
        'Programmatic execution directory is unavailable',
        'INVALID_PATH',
      );
    }
    if (signal?.aborted) {
      throw new WorkspaceToolError(
        'Programmatic execution aborted',
        'EXECUTION_ABORTED',
      );
    }
    const destination = join(parent, 'workspace');
    try {
      if (this.platform === 'win32') {
        throw new Error('copy-on-write cloning is unavailable on Windows');
      }
      const args =
        this.platform === 'darwin'
          ? ['-cR', root, destination]
          : ['--archive', '--reflink=always', root, destination];
      const identity = this.options.workspaceIdentity;
      const copyArgs = identity ? [...args.slice(0, -2), '.', destination] : args;
      await new Promise<void>((resolveCopy, rejectCopy) => {
        const child = spawnWithinWorkspace(this.spawnCommand, '/bin/cp', copyArgs, {
          ...(identity ? { cwd: root } : {}),
          env: {
            PATH: this.environment.PATH,
            LANG: this.environment.LANG,
            LC_ALL: this.environment.LC_ALL,
          },
          signal,
        });
        let stderr = Buffer.alloc(0);
        child.stderr.on('data', (chunk: Buffer) => {
          if (stderr.byteLength < 4_096) {
            stderr = Buffer.concat([stderr, chunk]).subarray(0, 4_096);
          }
        });
        child.once('error', rejectCopy);
        child.once('close', code => {
          if (code === 0) resolveCopy();
          else {
            rejectCopy(
              new Error(
                `copy-on-write clone failed (${code ?? 'signal'}): ${boundedUtf8(stderr, 4_096)}`,
              ),
            );
          }
        });
      });
      return await realpath(destination);
    } catch (error) {
      await rm(destination, { recursive: true, force: true }).catch(
        () => undefined,
      );
      if (signal?.aborted) {
        throw new WorkspaceToolError(
          'Programmatic execution aborted',
          'EXECUTION_ABORTED',
        );
      }
      if (isCopyOnWriteUnsupported(error, this.platform)) {
        throw new CopyOnWriteCloneUnavailableError();
      }
      throw new WorkspaceToolError(
        'Copy-on-write workspace clone failed unexpectedly',
        'COMMAND_UNAVAILABLE',
      );
    }
  }

  /** Run a generated program from a verified private execution directory. */
  async executeProgrammatic(
    request: WorkspaceExecuteCommandRequest,
    dataDirectory: string,
    signal?: AbortSignal,
        options?: {
          probe?: boolean;
          workspaceRoot?: string;
          shellPath?: string;
          jqPath?: string;
        },
  ): Promise<WorkspaceExecuteCommandResult> {
    if (this.execution || this.closing) {
      throw new WorkspaceToolError(
        'Native sandbox already has an active command or is closing',
        'COMMAND_UNAVAILABLE',
      );
    }
    await this.initialize();
    const scratchDirectory = this.scratchDirectory;
    let canonicalDataDirectory: string;
    let canonicalWorkspaceRoot: string | undefined;
    try {
      canonicalDataDirectory = await realpath(dataDirectory);
      canonicalWorkspaceRoot = options?.workspaceRoot
        ? await realpath(options.workspaceRoot)
        : undefined;
      if (
        !scratchDirectory ||
        !isWithin(scratchDirectory, canonicalDataDirectory) ||
        !(await stat(canonicalDataDirectory)).isDirectory() ||
        (canonicalWorkspaceRoot != null &&
          (!isWithin(scratchDirectory, canonicalWorkspaceRoot) ||
            !(await stat(canonicalWorkspaceRoot)).isDirectory()))
      ) {
        throw new Error('invalid execution directory');
      }
    } catch {
      throw new WorkspaceToolError(
        'Programmatic execution directory is unavailable',
        'INVALID_PATH',
      );
    }
        await this.refreshHiddenCredentials();
        const execute = () => this.executeExclusive(
            request,
            signal,
            {
      LIBRECHAT_CODE_DATA_DIR: canonicalDataDirectory,
                LIBRECHAT_CODE_CONTROL_PATH: join(
                    canonicalDataDirectory,
                    '_ptc_pending_result.json',
                ),
                LIBRECHAT_CODE_BASH_PATH:
                  options?.shellPath ?? this.options.shellPath ?? '/bin/bash',
                ...((options?.jqPath ?? this.options.jqPath)
                    ? {
                          LIBRECHAT_CODE_JQ_PATH:
                              options?.jqPath ?? this.options.jqPath,
                      }
                    : {}),
                PTC_HISTORY_PATH: join(
                    canonicalDataDirectory,
                    '_ptc_history.json',
                ),
      TMPDIR: canonicalDataDirectory,
            },
            options?.probe
                ? {
                      filesystem: {
                          allowRead: [
                              ...(this.sandboxHelper ? [this.sandboxHelper] : []),
                              ...(this.options.resources ?? []).map(resource => resource.path),
                              canonicalWorkspaceRoot ?? this.canonicalRoot!,
                              canonicalDataDirectory,
                              ...(this.canonicalCommonGitDir
                                  ? [this.canonicalCommonGitDir]
                                  : []),
                              ...(this.gitGuardDirectory
                                  ? [this.gitGuardDirectory]
                                  : []),
                          ],
                          allowWrite: [
                              ...(canonicalWorkspaceRoot != null
                                  ? [canonicalWorkspaceRoot]
                                  : []),
                              canonicalDataDirectory,
                          ],
                          denyRead: this.denyReadPaths,
                          denyWrite: [
                              ...(this.options.resources ?? []).map(resource => resource.path),
                              this.canonicalRoot!,
                              ...this.denyWritePaths,
                          ],
                      },
                      network: {
                          // A probe is speculative, even on a trusted VM.
                          // Copy-on-write protects files, not remote mutations.
                          allowedDomains: [],
                          deniedDomains: [],
                          strictAllowlist: true,
                          allowUnixSockets: [],
                          allowAllUnixSockets: false,
                          allowLocalBinding: false,
                      },
                  }
                : undefined,
            canonicalDataDirectory,
            canonicalWorkspaceRoot,
        );
    const execution = this.withSecrets([], () => options?.probe ? this.withProbeNetwork(execute) : execute());
    this.execution = execution;
    try {
      return await execution;
    } finally {
      this.execution = undefined;
    }
  }

  /**
   * Commands with the same set of secrets share one start of the manager. Any other set, also none,
   * begins with a new one: placeholders and proxy endpoints of earlier commands end with the old start.
   */
  private async withSecrets<T>(secrets: readonly CommandSecret[], execute: () => Promise<T>): Promise<T> {
    const digest = commandSecretsDigest(secrets);
    if (digest === this.secretsDigest) return execute();
    if (secrets.length > 0) this.assertSecrets(secrets);
    await this.initialize();
    const config = this.runtimeConfig!;
    try {
      await this.manager.reset();
      await this.startManager(secrets.length > 0 ? this.secretsConfig(config, secrets) : config);
      this.secretsDigest = digest;
    } catch (error) {
      this.resetFailed = true;
      throw new WorkspaceToolError('Native sandbox could not change command secrets', 'COMMAND_UNAVAILABLE', false, false,
        commandFailureDiagnostic('sandbox_startup', 'startup_failed', error));
    }
    return execute();
  }

  private assertSecrets(secrets: readonly CommandSecret[]): void {
    const taken = new Set([
      ...(this.options.maskedEnvironment?.variables.map(({ name }) => name) ?? []),
      ...Object.keys(environmentResourceVariables(this.options.resources ?? [])),
    ]);
    if (this.platform === 'win32' || !areCommandSecrets(secrets) || secrets.some(({ name }) => taken.has(name))) {
      throw new WorkspaceToolError('Command secrets are unavailable in this command sandbox', 'SECRETS_UNAVAILABLE');
    }
  }

  private secretsConfig(config: SandboxRuntimeConfig, secrets: readonly CommandSecret[]): SandboxRuntimeConfig {
    const names = new Set(secrets.map(({ name }) => name));
    return {
      ...config,
      network: { ...config.network, tlsTerminate: config.network.tlsTerminate ?? {} },
      credentials: {
        ...config.credentials,
        envVars: [
          ...(config.credentials?.envVars?.filter(({ name }) => !names.has(name)) ?? []),
          ...secrets.map(({ name, hosts }) => ({ name, mode: 'mask' as const, injectHosts: [...hosts] })),
        ],
      },
    };
  }

  private async startManager(config: SandboxRuntimeConfig): Promise<void> {
    // Sign-in values are sent in headers only.
    this.manager.getSentinelRegistry().sentinelsForHost = () => [];
    await this.manager.initialize(config, this.allowHost);
  }

  private async withProbeNetwork<T>(execute: () => Promise<T>): Promise<T> {
    const config = this.runtimeConfig;
    if (!config || !this.manager.updateConfig) {
      throw new WorkspaceToolError('Native probe network isolation is unavailable', 'COMMAND_UNAVAILABLE');
    }
    // SRT's proxies and Unix/local socket rules read session configuration,
    // not wrapWithSandboxArgv's per-command override.
    this.manager.updateConfig({ ...config, network: {
      allowedDomains: [], deniedDomains: [], strictAllowlist: true,
      allowUnixSockets: [], allowAllUnixSockets: false, allowLocalBinding: false,
    } });
    try {
      return await execute();
    } finally {
      try {
        // Revoke the probe's proxy endpoints and credentials before restoring
        // network access. A lingering probe must never inherit the commit's
        // permissive proxy session through a live updateConfig.
        await this.manager.reset();
        await this.startManager(config);
      } catch (error) {
        this.resetFailed = true;
        throw new WorkspaceToolError('Native probe network cleanup failed', 'COMMAND_UNAVAILABLE', false, false,
          commandFailureDiagnostic('cleanup', 'cleanup_failed', error));
      }
    }
  }

  private async executeExclusive(
    request: WorkspaceExecuteCommandRequest,
    signal?: AbortSignal,
    trustedEnvironment?: NodeJS.ProcessEnv,
        customConfig?: Partial<SandboxRuntimeConfig>,
        sandboxScratchDirectory?: string,
        workspaceRoot?: string,
        commandDeadlineAtMs?: number,
        measured = false,
        secrets: readonly CommandSecret[] = [],
  ): Promise<WorkspaceExecuteCommandResult> {
    try {
      return await withWorkspaceRoot(this.options.workspaceRoot, workspaceRoot ? undefined : this.options.workspaceIdentity,
        () => this.executeBound(request, signal, trustedEnvironment, customConfig, sandboxScratchDirectory, workspaceRoot, commandDeadlineAtMs, measured, secrets));
    } catch (error) {
      if (error instanceof WorkspaceRootAccessError) throw new WorkspaceToolError(error.message, 'REGISTRATION_INVALID');
      throw error;
    }
  }

  /** Whether the root's `.git` is still the directory found at initialization. Once it is not, it stays so. */
  private async holdsRootGit(root: string): Promise<boolean> {
    if (!this.rootGit || !this.rootGitHeld) return false;
    const now = await rootGitDirectory(root);
    this.rootGitHeld = now?.dev === this.rootGit.dev && now.ino === this.rootGit.ino;
    return this.rootGitHeld;
  }

  /**
   * The session policy snapshots the root's Git metadata at initialization, but
   * the worker outlives that snapshot: a repository, submodule, or linked
   * worktree created on the host afterwards must be protected without a
   * restart, the way SRT recomputes its own mandatory denies on every wrap.
   * `denyWrite` differs from the session filesystem policy, and `allowWrite`
   * loses the root's `.git` once it is no longer the directory found at
   * initialization (see {@link rootGitDirectory}). Lanes keep
   * the whole common Git directory read-only already. Native Windows keeps the
   * initialization snapshot, because `srt-win` rejects the per-command
   * `allowRead`/`allowWrite` a full filesystem override carries.
   */
  /** Where the credential locations really are now. */
  private async credentialTargets(home: string, root: string): Promise<string[]> {
    const targets = [...new Set(await Promise.all(hostCredentialPaths(home, this.platform).map(canonicalPath)))]
      .filter(path => !isWithin('/dev', path));
    if (targets.some(path => isWithin(path, root) || isWithin(root, path))) {
      throw new WorkspaceToolError(
        'Native sandbox workspace overlaps a location that keeps saved credentials',
        'REGISTRATION_INVALID',
      );
    }
    return targets;
  }

  /**
   * A linked credential location can be pointed elsewhere while the worker runs. New targets
   * are hidden too, and earlier ones stay hidden.
   */
  private async refreshHiddenCredentials(): Promise<void> {
    const config = this.runtimeConfig;
    if (!this.credentialHome || !this.canonicalRoot || !config) return;
    const hidden = new Set(this.denyReadPaths);
    const added = (await this.credentialTargets(this.credentialHome, this.canonicalRoot)).filter(path => !hidden.has(path));
    if (added.length === 0) return;
    this.denyReadPaths = [...this.denyReadPaths, ...added];
    this.runtimeConfig = {
      ...config,
      filesystem: { ...config.filesystem, denyRead: [...config.filesystem.denyRead, ...added] },
    };
  }

  private async rootCommandConfig(): Promise<
    Partial<SandboxRuntimeConfig> | undefined
  > {
    const config = this.runtimeConfig;
    const root = this.canonicalRoot;
    if (
      !config ||
      !root ||
      this.platform === 'win32'
    ) {
      return undefined;
    }
    // A lane keeps the write rules it started with.
    if (this.options.linkedWorktree) return this.credentialHome ? { filesystem: config.filesystem } : undefined;
    const held = await this.holdsRootGit(root);
    return {
      filesystem: {
        ...config.filesystem,
        ...(held ? {} : { allowWrite: config.filesystem.allowWrite.filter(path => path !== this.rootGit?.path) }),
        denyWrite: [
          ...this.baseDenyWritePaths,
          ...(await collectGitMetadataDenies(root)),
        ],
      },
    };
  }

  private async executeBound(
    request: WorkspaceExecuteCommandRequest,
    signal?: AbortSignal,
    trustedEnvironment?: NodeJS.ProcessEnv,
    customConfig?: Partial<SandboxRuntimeConfig>,
    sandboxScratchDirectory?: string,
    workspaceRoot?: string,
    commandDeadlineAtMs?: number,
    measured = false,
    secrets: readonly CommandSecret[] = [],
  ): Promise<WorkspaceExecuteCommandResult> {
    if (this.options.workspaceIdentity && !await matchesWorkspaceRoot(this.options.workspaceRoot, this.options.workspaceIdentity)) {
      throw new WorkspaceToolError('Selected project changed after sandbox admission', 'REGISTRATION_INVALID');
    }
    if (
      !isWorkspaceToolRequest(request) ||
      request.operation !== 'execute_command'
    ) {
      throw new WorkspaceToolError(
        'Invalid native sandbox command',
        'INVALID_REQUEST',
      );
    }
    if (signal?.aborted) {
      throw new WorkspaceToolError(
        'Workspace command execution aborted',
        'EXECUTION_ABORTED',
      );
    }
    await this.initialize();
    await assertEnvironmentResourcesStable(this.options.resources ?? []).catch(() => {
      throw new WorkspaceToolError('Environment resource changed before command dispatch', 'REGISTRATION_INVALID');
    });
    await this.refreshHiddenCredentials();
    const root = workspaceRoot ?? this.canonicalRoot!;
    let cwd: string;
    try {
      cwd = await rootedRealpath(resolve(root, request.cwd ?? '.'));
      if (!isWithin(root, cwd) || !(await rootedStat(cwd)).isDirectory())
        throw new Error('invalid cwd');
    } catch {
      throw new WorkspaceToolError(
        'Command working directory is unavailable',
        'INVALID_PATH',
      );
    }
    const commandId = `librechat-code-${randomUUID()}`;
    let wrapped: Awaited<
      ReturnType<NativeSandboxManager['wrapWithSandboxArgv']>
    >;
    let setupStage: CommandSetupStage = 'command_wrapping';
    try {
      const commandConfig = customConfig ?? (await this.rootCommandConfig());
      setupStage = 'credential_resolution';
      const credentialEnvironment =
        await this.options.maskedEnvironment?.resolve(signal, cwd);
      setupStage = 'command_wrapping';
      const sandboxedCommand = this.options.maskedEnvironment?.wrapCommand
        ? this.options.maskedEnvironment.wrapCommand(
            request.command,
            this.platform,
            credentialEnvironment ?? {},
          )
        : request.command;
      wrapped = await this.withTemporaryHostEnvironment(
        {
          ...Object.fromEntries(secrets.map(({ name, value }) => [name, value])),
          ...this.packageCacheEnvironment(),
          ...environmentResourceVariables(this.options.resources ?? []),
          ...this.gitEnvironment,
          ...(credentialEnvironment ?? {}),
          ...this.scratchSelectorEnvironment(sandboxScratchDirectory),
        },
        () =>
          this.manager.wrapWithSandboxArgv(
            sandboxedCommand,
            this.platform === 'win32'
              ? undefined
              : (this.options.shellPath ?? '/bin/bash'),
            commandConfig,
            signal,
            cwd,
            { commandId, commandText: request.command },
          ),
      );
    } catch (error) {
      if (signal?.aborted) {
        throw new WorkspaceToolError(
          'Workspace command execution aborted',
          'EXECUTION_ABORTED',
        );
      }
      throw new WorkspaceToolError(
        'Native sandbox command could not start',
        'COMMAND_UNAVAILABLE',
        false, false,
        error instanceof WorkspaceToolError && error.commandDiagnostic
          ? error.commandDiagnostic
          : commandSetupFailureDiagnostic(setupStage, error),
      );
    }
    try {
      if (signal?.aborted) {
        throw new WorkspaceToolError(
          'Workspace command execution aborted',
          'EXECUTION_ABORTED',
        );
      }
      return await this.runWrapped(
        request,
        wrapped,
        cwd,
        commandId,
        signal,
        trustedEnvironment,
        commandDeadlineAtMs,
        measured,
        secrets,
      );
    } finally {
      // A successful wrap owns command state even when no child is spawned.
      try {
        this.manager.cleanupAfterCommand();
      } catch {
        // Cleanup is retried by close(); command settlement must still finish.
      }
    }
  }

  private async withTemporaryHostEnvironment<T>(
    values: Record<string, string>,
    action: () => Promise<T>,
  ): Promise<T> {
    const previousMutation = hostEnvironmentMutationQueue;
    let releaseMutation!: () => void;
        hostEnvironmentMutationQueue = new Promise<void>(resolve => {
      releaseMutation = resolve;
    });
    await previousMutation;
    const previous = new Map<string, string | undefined>();
    try {
      for (const [name, value] of Object.entries(values)) {
        previous.set(name, process.env[name]);
        process.env[name] = value;
      }
      return await action();
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      releaseMutation();
    }
  }

  private async runWrapped(
    request: WorkspaceExecuteCommandRequest,
    wrapped: { argv: string[]; env: NodeJS.ProcessEnv },
    cwd: string,
    commandId: string,
    signal?: AbortSignal,
    trustedEnvironment?: NodeJS.ProcessEnv,
    commandDeadlineAtMs?: number,
    measured = false,
    secrets: readonly CommandSecret[] = [],
  ): Promise<WorkspaceExecuteCommandResult> {
    const outputLimit =
            request.maxOutputBytes ??
            BRIDGE_WORKSPACE_COMMAND_DEFAULT_OUTPUT_BYTES;
    const timeoutMs = Math.min(request.timeoutMs ?? BRIDGE_WORKSPACE_COMMAND_DEFAULT_TIMEOUT_MS,
      commandDeadlineAtMs == null ? Infinity : commandDeadlineAtMs - Date.now());
    if (timeoutMs < 1) throw new WorkspaceToolError('Command deadline elapsed before spawn', 'COMMAND_TIMEOUT');
    return await new Promise<WorkspaceExecuteCommandResult>(
      (resolvePromise, reject) => {
        let child: ChildProcessWithoutNullStreams;
        try {
                    const argv = this.platform === 'linux' ? linuxLaunchArgs(wrapped.argv) : wrapped.argv;
                    child = spawnWithinWorkspace(this.spawnCommand,
                        argv[0],
                        argv.slice(1),
                        {
            cwd,
            env: {
              ...wrapped.env,
              ...this.packageCacheEnvironment(),
              ...environmentResourceVariables(this.options.resources ?? []),
              ...this.scratchEnvironment(),
              ...trustedEnvironment,
              ...this.gitEnvironment,
              GIT_CONFIG_COUNT:
                                    wrapped.env.GIT_CONFIG_COUNT ??
                                    this.gitEnvironment.GIT_CONFIG_COUNT,
              GIT_CONFIG_GLOBAL:
                                    this.platform === 'win32'
                                        ? 'NUL'
                                        : '/dev/null',
              GIT_CONFIG_NOSYSTEM: '1',
              ...(this.gitGuardDirectory ? {
                PATH: `${this.gitGuardDirectory}:${wrapped.env.PATH || this.environment.PATH || '/usr/bin:/bin'}`,
              } : {}),
            },
            detached: this.platform !== 'win32',
            shell: false,
            windowsHide: true,
                        },
                    );
          child.stdin.end();
        } catch (error) {
          reject(
            new WorkspaceToolError(
              'Native sandbox command could not start',
              'COMMAND_UNAVAILABLE',
              false, false,
              commandFailureDiagnostic('dispatch', 'executor_rejected', error),
            ),
          );
          return;
        }
        let settled = false;
        let timedOut = false;
        const meter = measured ? meterCommand(child.pid, { platform: this.platform }) : undefined;
        const stdout = new OutputBuffer(outputLimit);
        const stderr = new OutputBuffer(outputLimit);
        // Values are replaced before the output is cut to its budget, so no cut can leave a part of one.
        const redactors = secrets.length > 0
          ? { stdout: new SecretRedactor(secrets, chunk => stdout.append(chunk)),
              stderr: new SecretRedactor(secrets, chunk => stderr.append(chunk)) }
          : undefined;
        child.stdout.on('data', (chunk: Buffer) => (redactors?.stdout ?? stdout).append(chunk));
        child.stderr.on('data', (chunk: Buffer) => (redactors?.stderr ?? stderr).append(chunk));
        const abort = (): void => {
          if (settled) return;
          this.killCommandTree(child);
        };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        const timer = setTimeout(() => {
          if (settled) return;
          timedOut = true;
          this.killCommandTree(child);
        }, timeoutMs);
        const cleanup = (): void => {
          clearTimeout(timer);
          meter?.stop();
          signal?.removeEventListener('abort', abort);
        };
        child.once('error', error => {
          if (settled) return;
          settled = true;
          const mayHaveStarted = child.pid != null;
          this.killCommandTree(child);
          cleanup();
          reject(
            new WorkspaceToolError(
              'Native sandbox command could not start',
              'COMMAND_UNAVAILABLE',
              mayHaveStarted,
              mayHaveStarted,
              commandFailureDiagnostic('dispatch', 'executor_rejected', error),
            ),
          );
        });
        child.once('close', (code, childSignal) => {
          if (settled) return;
          settled = true;
          const resources = meter?.finish({ exitCode: code, signal: childSignal, timedOut });
          this.killCommandTree(child);
          cleanup();
          if (signal?.aborted) {
            reject(
              new WorkspaceToolError(
                'Workspace command execution aborted',
                'EXECUTION_ABORTED',
                true,
                // POSIX commands run in a detached process group, so its
                // observed close follows a group-wide SIGKILL. The Windows
                // fallback cannot yet prove descendant termination.
                this.platform === 'win32',
              ),
            );
            return;
          }
          redactors?.stdout.end();
          redactors?.stderr.end();
          try {
            // SRT appends violations to its input. Capture them in the same bounded stderr window.
            stderr.append(
              Buffer.from(
                this.manager.annotateStderrWithSandboxFailures(commandId, ''),
              ),
            );
          } catch {
            // Preserve the bounded child error if optional violation annotation fails.
          }
          const output = renderCommandOutput(stdout, stderr, outputLimit);
          resolvePromise({
            protocolVersion: BRIDGE_PROTOCOL_VERSION,
            operation: 'execute_command',
            workspaceId: request.workspaceId,
            exitCode:
                            timedOut || childSignal
                                ? null
                                : this.protocolExitCode(code),
            ...(childSignal ? { signal: childSignal } : {}),
            ...output,
            timedOut,
            ...(resources ? { resources } : {}),
          });
        });
      },
    );
  }

  private killCommandTree(child: ChildProcessWithoutNullStreams): void {
    try {
      if (this.platform !== 'win32' && child.pid != null) {
        process.kill(-child.pid, 'SIGKILL');
      } else {
        child.kill('SIGKILL');
      }
    } catch {
      // The command group has already exited.
    }
  }

  private protocolExitCode(code: number | null): number {
    return Number.isSafeInteger(code) &&
      code != null &&
      code >= 0 &&
      code <= 255
      ? code
      : 1;
  }

  private async createScratchDirectory(
    sharedScratchPaths: string[],
  ): Promise<string | undefined> {
    // Windows SRT supplies the restricted account's private TEMP directory.
    if (this.platform === 'win32') return undefined;
    if (this.scratchDirectory || this.scratchHandle) {
      throw new Error(
        'Native sandbox scratch cleanup is still pending; close the sandbox before reinitializing',
      );
    }
    const canonicalTemporaryRoot = await canonicalPath(HOST_TEMPORARY_ROOT);
        const sharedScratchRoot = sharedScratchPaths.find(path =>
      isWithin(path, canonicalTemporaryRoot),
    );
    const scratchDirectory = await mkdtemp(
      join(
        sharedScratchRoot
          ? dirname(sharedScratchRoot)
          : canonicalTemporaryRoot,
        NATIVE_SANDBOX_SCRATCH_PREFIX,
      ),
    );
    try {
      await assertPrivateStorageAncestors(scratchDirectory);
      const scratchHandle = await open(scratchDirectory, 'r');
      try {
        await removePrivateStorageAcl(scratchHandle, scratchDirectory);
        await scratchHandle.chmod(0o700);
        await assertPrivateStorageAcl(
          scratchHandle,
          scratchDirectory,
          true,
        );
        if (((await scratchHandle.stat()).mode & 0o777) !== 0o700) {
                    throw new Error(
                        'Native sandbox scratch directory is not private',
                    );
        }
        this.scratchHandle = scratchHandle;
      } catch (error) {
        await scratchHandle.close();
        throw error;
      }
      this.scratchDirectory = await realpath(scratchDirectory);
      return this.scratchDirectory;
    } catch (error) {
      await this.scratchHandle?.close().catch(() => undefined);
      this.scratchHandle = undefined;
      await rm(scratchDirectory, { recursive: true, force: true }).catch(
        () => undefined,
      );
      throw error;
    }
  }

  private scratchEnvironment(): NodeJS.ProcessEnv {
    const scratchDirectory = this.scratchDirectory;
    if (!scratchDirectory) return {};
    return this.platform === 'win32'
      ? {
          TMPDIR: scratchDirectory,
          TEMP: scratchDirectory,
          TMP: scratchDirectory,
        }
      : { TMPDIR: scratchDirectory };
  }

  private packageCacheEnvironment(): NodeJS.ProcessEnv {
    return this.privatePackageCaches && this.scratchDirectory
      ? packageCacheVariables(this.scratchDirectory)
      : {};
  }

  private scratchSelectorEnvironment(
        selectedDirectory = this.scratchDirectory,
  ): NodeJS.ProcessEnv {
    const scratchDirectory = selectedDirectory;
    if (!scratchDirectory) return {};
    return Object.fromEntries(
            SRT_SCRATCH_SELECTOR_NAMES.map(name => [name, scratchDirectory]),
    );
  }

  private async createLinkedWorktreeGitGuard(scratchDirectory: string): Promise<string> {
    if (this.gitGuardDirectory) {
      throw new Error('Linked worktree Git guard cleanup is still pending');
    }
    // Unlike scratch, this sibling directory is not in filesystem.allowWrite.
    const directory = await mkdtemp(join(dirname(scratchDirectory), 'librechat-code-git-'));
    this.gitGuardDirectory = directory;
    await assertPrivateStorageAncestors(directory);
    await writeLinkedWorktreeGitGuard(directory);
    return directory;
  }

  private async removeLinkedWorktreeGitGuard(): Promise<void> {
    if (!this.gitGuardDirectory) return;
    await rm(this.gitGuardDirectory, { recursive: true, force: true });
    this.gitGuardDirectory = undefined;
  }

  private async removeScratchDirectory(): Promise<void> {
    const scratchDirectory = this.scratchDirectory;
    if (!scratchDirectory) return;
    const scratchHandle = this.scratchHandle;
    if (!scratchHandle) {
      throw new Error('Native sandbox scratch descriptor is unavailable');
    }
    try {
      await rm(scratchDirectory, { recursive: true, force: true });
    } catch {
      await restoreScratchTraversal(scratchHandle);
      await rm(scratchDirectory, { recursive: true, force: true });
    }
    // Retain both the descriptor and path when cleanup fails so close() can
    // retry without falling back to an attacker-replaceable ambient path.
    await scratchHandle.close();
    this.scratchHandle = undefined;
    this.scratchDirectory = undefined;
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    const closing = this.closeExclusive();
    this.closing = closing;
    try {
      await closing;
    } finally {
      this.closing = undefined;
    }
  }

  private async closeExclusive(): Promise<void> {
    // Never reset proxy/credential state or remove scratch beneath a live child.
    await this.execution?.catch(() => undefined);
    await this.initialized?.catch(() => undefined);
    if (managerOwners.get(this.manager) === this) {
      this.resetFailed = true;
      await this.manager.reset();
      this.resetFailed = false;
      managerOwners.delete(this.manager);
    }
    this.initialized = undefined;
    this.canonicalRoot = undefined;
    try {
      await this.removeLinkedWorktreeGitGuard();
    } finally {
      await this.removeScratchDirectory();
    }
  }
}
