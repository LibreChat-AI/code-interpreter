import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

import { BRIDGE_WORKSPACE_COMMAND_DEFAULT_OUTPUT_BYTES } from './protocol.js';

import type { WorkspaceExecuteCommandRequest, WorkspaceExecuteCommandResult } from './protocol.js';

/** What this worker can do for the workspace a failed command ran in. */
export interface GitHintOptions {
  /** The workspace offers `create_worktree` and `remove_worktree`. */
  lifecycle: boolean;
  /** A standalone root `git worktree remove .worktrees/<name>` is finished by the worker. */
  standaloneRemoval: boolean;
}

/** A lane the command ran in: its host root and its `.worktrees/<name>` name. */
export interface HintLane {
  root: string;
  worktree: string;
}

/** Which read-only Git metadata a command failed to write. */
export type GitMetadataFailure = 'config' | 'registration';

const busy = /Device or resource busy|\bEBUSY\b/;
const configWrite = /could not (?:write|lock) config file/i;
/** A path segment `.git/...` at a word boundary, relative or absolute. */
const gitPath = /(?:^|[\s'"`(=/])\.git\/([^\s'"`)]*)/;
const configName = /(?:^|\/)config(?:\.worktree)?:?$/;

/**
 * Classify a failed write to Git metadata the sandbox mounts read-only: a Git
 * config file, or a worktree registration under `.git/worktrees`. Only a line
 * that names such a `.git/` path counts, so an unrelated busy device or a
 * config message about another file never produces a Git hint.
 */
export function gitMetadataFailures(output: string): Set<GitMetadataFailure> {
  const found = new Set<GitMetadataFailure>();
  if (!busy.test(output) && !configWrite.test(output)) return found;
  for (const line of output.split('\n')) {
    const path = gitPath.exec(line)?.[1];
    if (path == null) continue;
    if (configWrite.test(line)) {
      // A lock held by another Git process is contention, not the sandbox.
      if (!/File exists/.test(line)) found.add('config');
    } else if (busy.test(line)) {
      if (configName.test(path)) found.add('config');
      else if (/^worktrees(?:\/|$)/.test(path)) found.add('registration');
    }
  }
  return found;
}

function configHint({ lifecycle }: GitHintOptions): string {
  return 'Hint: .git/config is read-only inside this sandbox, so Git cannot save settings such as a ' +
    'branch upstream. Pass --no-track when you create a branch from a remote branch ' +
    '(git worktree add --no-track -b <branch> .worktrees/<name> origin/<base>, or ' +
    'git switch --no-track -c <branch> origin/<base>)' +
    (lifecycle ? ', or create the lane with create_worktree' : '') +
    '. git config and git branch --set-upstream-to cannot succeed here.';
}

function registrationHint({ lifecycle, standaloneRemoval }: GitHintOptions): string {
  const ways = [
    ...(lifecycle ? ['call remove_worktree'] : []),
    ...(standaloneRemoval
      ? ['run git worktree remove .worktrees/<name> as a command of its own (nothing chained with && or ;, ' +
        'not in the background) from the checkout root, so the worker can finish the cleanup']
      : []),
  ];
  return 'Hint: Git metadata under .git is read-only inside this sandbox, so a command cannot delete a ' +
    'worktree registration (.git/worktrees/<name>) and git worktree prune fails. ' +
    (ways.length > 0
      ? `To remove a lane, ${ways.join(', or ')}. `
      : 'Linked worktrees cannot be removed from this workspace. ') +
    'If the lane directory is already gone, its registration stays: leave it, skip git worktree prune, ' +
    'and use a new lane name.';
}

/** The hint for a failed write to read-only Git metadata, if the output shows one. */
export function gitMetadataHint(output: string, options: GitHintOptions): string | undefined {
  const failures = gitMetadataFailures(output);
  const hints = [
    ...(failures.has('registration') ? [registrationHint(options)] : []),
    ...(failures.has('config') ? [configHint(options)] : []),
  ];
  return hints.length > 0 ? hints.join('\n') : undefined;
}

const unresolved = [
  /Cannot find (?:module|package) ['"]/,
  /\bERR_MODULE_NOT_FOUND\b/,
  /\bMODULE_NOT_FOUND\b/,
  /Module not found: (?:Error: )?Can't resolve/,
  /Failed to resolve import/,
  /node_modules\/\S*:? (?:No such file or directory|not found)/,
  /\bENOENT\b.*node_modules\//,
];
const missingCommand = /(?:^|\s)(?:\/bin\/)?(?:sh|bash|zsh)(?::| -c:)? (?:line )?(?:\d+: )?[\w.@/-]+: (?:command )?not found/m;
const packageRunner = /(?:^|[\s;&|(])(?:npm|npx|pnpm|yarn|bun|bunx|node)(?=\s|$)/;

/**
 * Whether the output shows Node module resolution failing. A missing command
 * counts only when the command ran a JS package runner, where it usually names
 * a package binary that was never installed.
 */
export function showsMissingModule(output: string, command: string): boolean {
  return unresolved.some((pattern) => pattern.test(output)) ||
    (packageRunner.test(command) && missingCommand.test(output));
}

const installers: ReadonlyArray<readonly [lockfile: string, command: string]> = [
  ['package-lock.json', 'npm ci'],
  ['npm-shrinkwrap.json', 'npm ci'],
  ['pnpm-lock.yaml', 'pnpm install --frozen-lockfile'],
  ['yarn.lock', 'yarn install --frozen-lockfile'],
  ['bun.lock', 'bun install --frozen-lockfile'],
  ['bun.lockb', 'bun install --frozen-lockfile'],
];

/** `true` when an entry exists, `false` when absent; other errors propagate. */
async function present(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function dependencyHint(worktree: string, install: string | undefined): string {
  return `Hint: this lane (.worktrees/${worktree}) has no node_modules. Linked worktrees do not share the ` +
    'checkout\'s installed dependencies, so install them in the lane first ' +
    `(${install ?? 'the project\'s install command'} with cwd .worktrees/${worktree}), ` +
    'or run the command from the checkout root.';
}

/**
 * The hint for a lane command that failed to resolve modules because the lane
 * never installed its dependencies. Any `node_modules` entry, even a symlink,
 * counts as installed, and a lane without `package.json` is not a Node project.
 */
export async function laneDependencyHint(
  output: string,
  command: string,
  lane: HintLane,
): Promise<string | undefined> {
  if (!showsMissingModule(output, command)) return undefined;
  if (await present(join(lane.root, 'node_modules'))) return undefined;
  if (!(await present(join(lane.root, 'package.json')))) return undefined;
  let install: string | undefined;
  for (const [lockfile, candidate] of installers) {
    if (await present(join(lane.root, lockfile))) {
      install = candidate;
      break;
    }
  }
  return dependencyHint(lane.worktree, install);
}

const encoder = new TextEncoder();

function size(text: string): number {
  return encoder.encode(text).byteLength;
}

/** Drop at least `bytes` from the start of valid UTF-8 text, never splitting a character. */
function dropHead(text: string, bytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  let start = Math.min(bytes, buffer.length);
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
  return buffer.subarray(start).toString('utf8');
}

/**
 * Append a hint to stderr on a line of its own, within the request's output
 * budget. When the output already fills it, bytes go from the head of stdout,
 * then of stderr, and the result is marked truncated; a hint larger than the
 * whole budget is dropped.
 */
export function withHint(
  result: WorkspaceExecuteCommandResult,
  hint: string,
  limit: number,
): WorkspaceExecuteCommandResult {
  const text = `${result.stderr === '' || result.stderr.endsWith('\n') ? '' : '\n'}${hint}\n`;
  const needed = size(text);
  if (needed > limit) return result;
  let { stdout, stderr } = result;
  let excess = size(stdout) + size(stderr) + needed - limit;
  if (excess <= 0) return { ...result, stderr: stderr + text };
  const before = size(stdout);
  stdout = dropHead(stdout, excess);
  excess -= before - size(stdout);
  if (excess > 0) stderr = dropHead(stderr, excess);
  return { ...result, stdout, stderr: stderr + text, truncated: true };
}

/**
 * Explain a failed command that hit a known sandbox or lane constraint. Only a
 * non-zero exit is considered; a timeout, signal or success gets no hint, and a
 * hint that cannot be computed leaves the result unchanged.
 */
export async function hintCommandResult(
  request: Pick<WorkspaceExecuteCommandRequest, 'command' | 'maxOutputBytes'>,
  result: WorkspaceExecuteCommandResult,
  options: GitHintOptions,
  lane?: HintLane,
): Promise<WorkspaceExecuteCommandResult> {
  if (result.exitCode == null || result.exitCode === 0) return result;
  try {
    const output = `${result.stderr}\n${result.stdout}`;
    const hints = [
      gitMetadataHint(output, options),
      lane ? await laneDependencyHint(output, request.command, lane) : undefined,
    ].filter((hint): hint is string => hint != null);
    if (hints.length === 0) return result;
    return withHint(
      result,
      hints.join('\n'),
      request.maxOutputBytes ?? BRIDGE_WORKSPACE_COMMAND_DEFAULT_OUTPUT_BYTES,
    );
  } catch {
    // A hint is advisory; it must never replace the command's own result.
    return result;
  }
}
