import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { readPrivateJson, savePrivateJson } from './storage.js';

/** With these the owner accepts, once, that a folder now belongs to another repository. */
export const ACCEPT_REPOSITORY_OPTION = '--github-accept-repository';
export const ACCEPT_REPOSITORY_ENV = 'LIBRECHAT_CODE_GITHUB_ACCEPT_REPOSITORY';

/** `owner/name`, with the host in front when it is not github.com. Nothing else is stored or printed. */
const LABEL = /^(?:[A-Za-z0-9.-]+(?::[1-9][0-9]*)?\/)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const STATE_BYTES = 1024 * 1024;

/** What the worker remembers for each folder: its repository, or `null` for none. */
export type RememberedRepositories = Record<string, string | null>;

export interface RepositoryBinding {
  /** The repository commands in each folder get a token for; none while a change waits for its owner. */
  repositories: Map<string, string | undefined>;
  /** What to remember from now on. */
  remembered: RememberedRepositories;
  /** Lines for the owner. */
  notices: string[];
}

/** How a repository is named to the owner and in the worker's state. */
export function repositoryLabel(host: string, repository: string): string {
  return host === 'github.com' ? repository : `${host}/${repository}`;
}

function same(left: string | null | undefined, right: string | null | undefined): boolean {
  return (left ?? null) === (right ?? null) || (left != null && right != null && left.toLowerCase() === right.toLowerCase());
}

/** For a line the owner copies into a shell. */
function quoted(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Every value given with the option, then the variable's. An empty variable is not set. */
export function acceptedRepositoryValues(args: readonly string[], environment: NodeJS.ProcessEnv): string[] {
  const variable = environment[ACCEPT_REPOSITORY_ENV]?.trim() ?? '';
  return [
    ...args.flatMap((arg, index) => {
      if (arg === ACCEPT_REPOSITORY_OPTION) return [args[index + 1] ?? ''];
      return arg.startsWith(`${ACCEPT_REPOSITORY_OPTION}=`) ? [arg.slice(ACCEPT_REPOSITORY_OPTION.length + 1)] : [];
    }),
    ...(variable === '' ? [] : [variable]),
  ];
}

/** `<folder>=<owner>/<name>`: the folder may hold `=`, a repository cannot. */
export function parseAcceptedRepository(value: string): { folder: string; repository: string } {
  const separator = value.lastIndexOf('=');
  const folder = separator > 0 ? value.slice(0, separator) : '';
  const repository = separator > 0 ? value.slice(separator + 1) : '';
  if (folder === '' || !LABEL.test(repository)) {
    throw new Error(`${ACCEPT_REPOSITORY_OPTION} takes "<folder>=<owner>/<name>"`);
  }
  return { folder, repository };
}

/**
 * Binds each folder to a repository. A folder keeps the repository this worker
 * first saw there, which includes having none. When its `origin` names another
 * one later, commands there get no token until the owner accepts that
 * repository by name; a name that is not what `origin` says accepts nothing.
 *
 * `remembered` is `undefined` when nothing could be read: every folder is then
 * bound to what its `origin` names now.
 */
export function bindRepositories(options: {
  host: string;
  /** The repository each folder's `origin` names now. */
  current: ReadonlyMap<string, string | undefined>;
  remembered: RememberedRepositories | undefined;
  /** Folder to the repository its owner accepts. */
  accepted: ReadonlyMap<string, string>;
}): RepositoryBinding {
  const { host, current, accepted } = options;
  const remembered: RememberedRepositories = { ...options.remembered };
  const repositories = new Map<string, string | undefined>();
  const notices: string[] = [];
  for (const [folder, given] of accepted) {
    if (!current.has(folder)) {
      notices.push(`GitHub: ${ACCEPT_REPOSITORY_OPTION} names ${folder}, which is not one of this worker's folders. Nothing was accepted.`);
    }
    const repository = current.get(folder);
    if (current.has(folder) && !same(given, repository && repositoryLabel(host, repository))) {
      notices.push(
        `GitHub: ${ACCEPT_REPOSITORY_OPTION} names ${given} for ${folder}, but its origin names ` +
          `${repository ? repositoryLabel(host, repository) : 'no repository on ' + host}. Nothing was accepted.`,
      );
    }
  }
  for (const [folder, repository] of current) {
    const now = repository ? repositoryLabel(host, repository) : null;
    const before = Object.hasOwn(remembered, folder) ? remembered[folder] : undefined;
    const given = accepted.get(folder);
    const unchanged = before === undefined || same(before, now);
    if (unchanged || (now !== null && given !== undefined && same(given, now))) {
      if (!unchanged) notices.push(`GitHub: ${folder} is now bound to ${now}.`);
      if (before === undefined || !unchanged) remembered[folder] = now;
      repositories.set(folder, repository);
      continue;
    }
    repositories.set(folder, undefined);
    // Without a repository there is no token to hold back, and nothing to accept.
    if (now === null) continue;
    const accept = quoted(`${folder}=${now}`);
    notices.push(
      `GitHub: ${folder} now has origin ${now}. This worker first saw ${before ?? 'no repository'} there. ` +
        'Commands in this folder get no GitHub token until you accept the change: ' +
        `start once with ${ACCEPT_REPOSITORY_OPTION} ${accept} (or ${ACCEPT_REPOSITORY_ENV}=${accept}).`,
    );
  }
  return { repositories, remembered, notices };
}

function isRemembered(value: unknown): value is { version: 1; folders: RememberedRepositories } {
  if (typeof value !== 'object' || value === null || !('version' in value) || !('folders' in value)) return false;
  const { version, folders } = value;
  return (
    version === 1 &&
    typeof folders === 'object' &&
    folders !== null &&
    !Array.isArray(folders) &&
    Object.values(folders).every(entry => entry === null || (typeof entry === 'string' && LABEL.test(entry)))
  );
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

/** The path with its links resolved, as far as it exists. */
async function canonical(path: string): Promise<string> {
  const missing: string[] = [];
  for (let cursor = resolve(path); ; cursor = dirname(cursor)) {
    try {
      return join(await realpath(cursor), ...missing);
    } catch {
      if (dirname(cursor) === cursor) return resolve(path);
      missing.unshift(basename(cursor));
    }
  }
}

function within(folder: string, path: string): boolean {
  const inside = relative(folder, path);
  return inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

/**
 * {@link bindRepositories} with the worker's own state file. A file that is
 * missing or cannot be read binds every folder anew, and a line says so. So
 * does a state file inside one of the folders, which commands could write.
 */
export async function bindRememberedRepositories(options: {
  /** The worker's state file. */
  path: string;
  host: string;
  current: ReadonlyMap<string, string | undefined>;
  /** Values of the option and the variable. */
  accepted: readonly string[];
}): Promise<{
  repositories: Map<string, string | undefined>;
  notices: string[];
  /** The folder of the state file, to keep from commands. Absent when nothing is remembered. */
  directory?: string;
}> {
  const { host, current } = options;
  const directory = await canonical(dirname(options.path));
  const path = join(directory, basename(options.path));
  if ([...current.keys()].some(folder => within(folder, directory))) {
    return {
      repositories: new Map(current),
      notices: [
        'GitHub: this worker keeps its own files inside one of its folders, so it cannot remember the repository ' +
          'of each folder. Each folder is bound to the repository its origin names now.',
      ],
    };
  }
  const notices: string[] = [];
  let remembered: RememberedRepositories | undefined;
  try {
    const stored = await readPrivateJson(path, STATE_BYTES);
    if (!isRemembered(stored)) throw new Error('Unknown content');
    remembered = stored.folders;
  } catch (error) {
    notices.push(
      (isMissing(error)
        ? 'GitHub: this worker has not remembered a repository for its folders yet.'
        : 'GitHub: what this worker remembered about the repositories of its folders could not be read.') +
        ' Each folder is bound anew to the repository its origin names now.',
    );
  }
  const accepted = new Map<string, string>();
  for (const value of options.accepted) {
    const { folder, repository } = parseAcceptedRepository(value);
    const given = resolve(folder);
    accepted.set(current.has(given) ? given : await realpath(given).catch(() => given), repository);
  }
  const binding = bindRepositories({ host, current, remembered, accepted });
  notices.push(...binding.notices);
  if (JSON.stringify(binding.remembered) !== JSON.stringify(remembered)) {
    try {
      await savePrivateJson(path, { version: 1, folders: binding.remembered });
    } catch {
      notices.push('GitHub: the repositories of this worker\'s folders could not be remembered, so the next start binds them anew.');
    }
  }
  return { repositories: binding.repositories, notices, directory };
}
