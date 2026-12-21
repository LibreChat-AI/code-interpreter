import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { lstat as rootedLstat, readdir, rmdir, unlink, withWorkspaceRoot } from './root-access.js';
import { isValidLinkedWorktreeName, isWorkspaceToolRequest } from './protocol.js';
import { hintCommandResult } from './command-hints.js';
import {
  captureWorkspaceRootIdentity,
  matchesWorkspaceRoot,
} from './root-identity.js';
import type { WorktreeLifecycle } from './worktree-lifecycle.js';
import { LocalWorkspaceTools, WorkspaceToolError } from './workspace.js';

import type { GitHintOptions, HintLane } from './command-hints.js';
import type { NativeWorkspaceCommandPool } from './native-pool.js';
import type { NativeProcessSandboxOptions } from './native-process.js';
import type { WorkspaceRootIdentity } from './root-identity.js';
import type {
  BridgeWorkspaceProgrammaticRequest,
  WorkspaceExecuteCommandRequest,
  WorkspaceToolRequest,
  WorkspaceToolResult,
} from './protocol.js';
import type {
  WorkspaceFileImporter,
  WorkspaceRootAdmissionPolicy,
  WorkspaceToolExecutor,
} from './workspace.js';

/** Linked worktrees are only admitted from this directory beneath a checkout. */
export const LINKED_WORKTREE_DIRECTORY = '.worktrees';
/**
 * Shared Git storage a lane may write beneath the common Git directory. Every
 * other path there (config, hooks, the checkout's own HEAD, index and
 * operation state, sibling metadata) stays read-only.
 */
const LINKED_WORKTREE_SHARED_GIT_PATHS = ['objects', 'refs', join('logs', 'refs'), 'lfs'];
/** Lane registrations kept per worker; the least recently used idle lanes are released first. */
const LINKED_WORKTREE_LANE_LIMIT = 32;
/** Git pointer files are a single line; anything larger is not one. */
const GIT_POINTER_MAX_BYTES = 4096;
/** Last-use timestamps kept per worker; the oldest are forgotten first. */
const LINKED_WORKTREE_ACTIVITY_LIMIT = 4096;

/** What this worker knows about lane use, for deciding when a worktree may be retired. */
export interface LinkedWorktreeActivity {
  /** When a request for the lane last started or finished in this process. */
  lastUsed(workspaceId: string, worktree: string): number | undefined;
  /** Changes whenever a checkout request (outside any lane) starts or finishes. */
  checkoutActivity(workspaceId: string): number;
  /**
   * Run `task` only while neither the lane nor its checkout has a request in
   * flight. Requests for the lane or its checkout that arrive meanwhile wait
   * for it to finish (or for their own cancellation); a lane request then
   * verifies the lane again.
   */
  whileIdle<T>(
    workspaceId: string,
    worktree: string,
    task: () => Promise<T>,
  ): Promise<{ ran: true; value: T } | { ran: false }>;
}

export interface LinkedWorktreeSource {
  root: string;
  identity?: WorkspaceRootIdentity;
  command?: NativeProcessSandboxOptions;
  repositoryInstructions: boolean;
  lifecycleEligible?: boolean;
  writable: boolean;
  importer?: WorkspaceFileImporter;
  /** Applied when constructing this source's dynamic host file executor. */
  admitFileRoot?: WorkspaceRootAdmissionPolicy;
}

export interface VerifiedLinkedWorktree {
  root: string;
  identity: WorkspaceRootIdentity;
  checkoutRoot: string;
  commonGitDir: string;
  /** Shared object and ref storage plus the lane's own metadata; nothing else in the common Git directory. */
  writableGitPaths: string[];
}

export interface LinkedWorktreeWorkspaceToolsOptions {
  commandPool?: NativeWorkspaceCommandPool;
  lifecycle?: WorktreeLifecycle;
  delegate: WorkspaceToolExecutor;
  /** Called with each verified lane root, e.g. to route credentials for its repository. */
  onResolve?: (workspaceId: string, root: string) => void;
  /** Called when a lane root is released, e.g. to drop its credential route. */
  onRelease?: (root: string) => void;
  programmaticDelegate?: {
    executeProgrammatic(
      workspaceId: string,
      request: BridgeWorkspaceProgrammaticRequest,
      signal?: AbortSignal,
    ): Promise<object>;
  };
  sources: ReadonlyMap<string, LinkedWorktreeSource>;
}

export function linkedWorktreeWorkspaceId(workspaceId: string, worktree: string): string {
  return `lane-${createHash('sha256').update(`${workspaceId}\0${worktree}`).digest('hex')}`;
}

function rejected(message: string): WorkspaceToolError {
  return new WorkspaceToolError(message, 'INVALID_REQUEST');
}

async function realDirectory(path: string): Promise<boolean> {
  try {
    const status = await lstat(path);
    return status.isDirectory() && !status.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Optional Git paths may be absent, but cannot redirect a write grant into sibling metadata. */
async function safeSharedGitStorage(commonGitDir: string): Promise<boolean> {
  for (const path of ['objects', 'refs', 'logs', join('logs', 'refs'), 'lfs']) {
    try {
      const status = await lstat(join(commonGitDir, path));
      if (!status.isDirectory() || status.isSymbolicLink()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' ||
          path === 'objects' || path === 'refs') return false;
    }
  }
  return true;
}

async function readPointer(path: string): Promise<string | undefined> {
  let handle;
  try {
    const status = await lstat(path);
    if (!status.isFile() || status.isSymbolicLink() || status.size > GIT_POINTER_MAX_BYTES) {
      return undefined;
    }
    handle = await open(path, 'r');
    const buffer = Buffer.alloc(GIT_POINTER_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > GIT_POINTER_MAX_BYTES) return undefined;
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function canonicalOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

function singleLine(value: string | undefined): string | undefined {
  const line = value?.replace(/\r?\n$/, '');
  return line == null || line.length === 0 || /[\r\n\0]/.test(line) ? undefined : line;
}

/**
 * Verify, without running Git, that `<checkout>/.worktrees/<name>` is a linked
 * worktree of that checkout: a real directory whose `.git` file points at
 * `<checkout>/.git/worktrees/<name>`, whose metadata points back at it, and
 * whose common directory is the checkout's own `.git`. Neither the lane path
 * nor a writable shared Git storage directory may be a symlink, so a forged
 * worktree cannot borrow a lane or redirect its Git write grants.
 */
export async function verifyLinkedWorktree(
  checkoutRoot: string,
  name: string,
  checkoutIdentity?: WorkspaceRootIdentity,
): Promise<VerifiedLinkedWorktree> {
  if (!isValidLinkedWorktreeName(name)) {
    throw rejected('Invalid linked worktree name');
  }
  const checkout = await canonicalOrUndefined(checkoutRoot);
  if (checkout == null || !(await realDirectory(checkout))) {
    throw new WorkspaceToolError('Selected project is unavailable', 'REGISTRATION_INVALID');
  }
  if (checkoutIdentity != null && !(await matchesWorkspaceRoot(checkout, checkoutIdentity))) {
    throw new WorkspaceToolError('Selected project changed before lane admission', 'REGISTRATION_INVALID');
  }
  const commonGitDir = join(checkout, '.git');
  const worktreesDirectory = join(checkout, LINKED_WORKTREE_DIRECTORY);
  const root = join(worktreesDirectory, name);
  const metadata = join(commonGitDir, 'worktrees', name);
  if (
    !(await realDirectory(commonGitDir)) ||
    !(await realDirectory(worktreesDirectory)) ||
    !(await realDirectory(root)) ||
    (await canonicalOrUndefined(root)) !== root ||
    !(await realDirectory(metadata)) ||
    (await canonicalOrUndefined(metadata)) !== metadata ||
    !(await safeSharedGitStorage(commonGitDir))
  ) {
    throw rejected(`No linked worktree named ${name} in ${LINKED_WORKTREE_DIRECTORY}`);
  }
  const dotGit = join(root, '.git');
  const pointer = singleLine(await readPointer(dotGit))?.match(/^gitdir: (.+)$/)?.[1];
  const gitDir = pointer == null ? undefined : isAbsolute(pointer) ? pointer : resolve(root, pointer);
  const commonPointer = singleLine(await readPointer(join(metadata, 'commondir')));
  const backPointer = singleLine(await readPointer(join(metadata, 'gitdir')));
  if (
    gitDir == null ||
    (await canonicalOrUndefined(gitDir)) !== metadata ||
    commonPointer == null ||
    (await canonicalOrUndefined(resolve(metadata, commonPointer))) !== commonGitDir ||
    backPointer == null ||
    (await canonicalOrUndefined(resolve(metadata, backPointer))) !== dotGit
  ) {
    throw rejected(`${LINKED_WORKTREE_DIRECTORY}/${name} is not a linked worktree of this project`);
  }
  let identity: WorkspaceRootIdentity;
  try {
    identity = await captureWorkspaceRootIdentity(root);
  } catch {
    throw rejected(`${LINKED_WORKTREE_DIRECTORY}/${name} is unavailable`);
  }
  const writableGitPaths = [
    ...LINKED_WORKTREE_SHARED_GIT_PATHS.map((path) => join(commonGitDir, path)),
    metadata,
  ];
  return { root, identity, checkoutRoot: checkout, commonGitDir, writableGitPaths };
}

const removalEntriesLimit = 256;
const quote = String.raw`'(?:[^'\r\n]|'"'"')*'`;
const identityPrefix = new RegExp(
  `^export GIT_AUTHOR_NAME=${quote} GIT_AUTHOR_EMAIL=${quote} GIT_COMMITTER_NAME=${quote} GIT_COMMITTER_EMAIL=${quote}; `,
);

async function entryIdentity(path: string): Promise<string> {
  const stat = await rootedLstat(path);
  return `${stat.dev}:${stat.ino}:${stat.mode}`;
}

/** The selected metadata handle confines this traversal; symlinks are unlinked as entries. */
async function removeMetadata(path: string, budget: { remaining: number }): Promise<void> {
  if (--budget.remaining < 0) throw new Error('Worktree metadata exceeds the cleanup limit');
  if (!(await rootedLstat(path)).isDirectory()) {
    await unlink(path);
    return;
  }
  for (const entry of await readdir(path, budget.remaining)) {
    await removeMetadata(join(path, entry), budget);
  }
  await rmdir(path);
}

async function missing(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return true;
  }
}

function removalName(request: WorkspaceToolRequest): string | undefined {
  // Keep command admission, approvals, and Git's dirty/locked checks on the
  // normal path. Only this standalone, root-scoped form can finish on the host.
  if (
    request.operation !== 'execute_command' ||
    request.environmentAction ||
    request.detached ||
    request.workspaceInstanceId != null ||
    (request.cwd != null && request.cwd !== '.')
  ) return;
  const command = request.command.trim().replace(identityPrefix, '');
  const name = /^git worktree remove (?:-- )?\.worktrees\/([^\s]+)$/.exec(command)?.[1];
  return isValidLinkedWorktreeName(name) ? name : undefined;
}

function publicResult(result: WorkspaceToolResult, workspaceId: string): WorkspaceToolResult {
  return { ...result, workspaceId };
}

/**
 * Route requests that name a linked worktree into their own isolated executor.
 * Code API schedules each `.worktrees/<name>` as its own lane beneath the
 * checkout, so file tools and commands here run confined to that worktree while
 * sibling lanes run concurrently. Requests without a worktree pass through.
 */
export class LinkedWorktreeWorkspaceTools implements WorkspaceToolExecutor, LinkedWorktreeActivity {
  readonly mutationFailuresAreAtomic?: true;
  readonly capabilities: WorkspaceToolExecutor['capabilities'];
  private readonly executors = new Map<
    string,
    { fingerprint: string; value: Promise<LocalWorkspaceTools> }
  >();
  private readonly commandRoots = new Map<string, string>();
  /** Verified lane roots by internal ID, least recently used first. */
  private readonly lanes = new Map<string, string>();
  /** Requests in flight by lane internal ID. */
  private readonly laneRequests = new Map<string, number>();
  /** Requests in flight by checkout workspace ID, outside any lane. */
  private readonly checkoutRequests = new Map<string, number>();
  /** Last request start or finish by lane internal ID, oldest first. */
  private readonly used = new Map<string, number>();
  /** Checkout request starts and finishes by workspace ID. */
  private readonly checkoutEvents = new Map<string, number>();
  /** Lanes being retired by internal ID; requests for the lane or its checkout wait for them to settle. */
  private readonly retiring = new Map<string, { workspaceId: string; done: Promise<void> }>();

  constructor(private readonly options: LinkedWorktreeWorkspaceToolsOptions) {
    this.mutationFailuresAreAtomic = options.delegate.mutationFailuresAreAtomic;
    const base = options.delegate.capabilities;
    const lifecycle = ['create_worktree', 'remove_worktree'] as const;
    const eligible = (id: string): boolean => this.lifecycleEligible(id);
    const enabled = base.workspaces.some(({ id }) => eligible(id));
    this.capabilities = {
      ...base,
      operations: enabled ? [...base.operations, ...lifecycle] : base.operations,
      workspaces: base.workspaces.map((workspace) => ({
        ...workspace,
        ...(options.sources.has(workspace.id)
          ? { workspaceScopes: ['git_linked_worktree' as const] }
          : {}),
        ...(enabled
          ? { operations: [
            ...(workspace.operations ?? base.operations),
            ...(eligible(workspace.id) ? lifecycle : []),
          ] }
          : {}),
      })),
    };
  }

  /** Whether this workspace offers `create_worktree` and `remove_worktree`. */
  private lifecycleEligible(id: string): boolean {
    const source = this.options.sources.get(id);
    return this.options.lifecycle != null && this.options.commandPool != null &&
      source?.writable === true && source.identity != null && source.command != null &&
      source.lifecycleEligible !== false;
  }

  /** Point a failed command at the supported lane workflow, matched to what this workspace offers. */
  private async hinted(
    request: WorkspaceExecuteCommandRequest,
    result: WorkspaceToolResult,
    lane?: HintLane,
  ): Promise<WorkspaceToolResult> {
    if (result.operation !== 'execute_command') return result;
    const source = this.options.sources.get(request.workspaceId);
    const options: GitHintOptions = {
      lifecycle: this.lifecycleEligible(request.workspaceId),
      standaloneRemoval: process.platform === 'linux' && source?.writable === true && source.command != null,
    };
    return await hintCommandResult(request, result, options, lane);
  }

  private async resolveLane(
    workspaceId: string,
    worktree: string,
    workspaceInstanceId: string | undefined,
  ): Promise<{ lane: VerifiedLinkedWorktree; source: LinkedWorktreeSource; internalId: string }> {
    if (workspaceInstanceId != null) {
      throw rejected('Linked worktree lanes are not available inside conversation worktrees');
    }
    const source = this.options.sources.get(workspaceId);
    if (!source) {
      throw rejected('Workspace does not allow linked worktree lanes');
    }
    const internalId = linkedWorktreeWorkspaceId(workspaceId, worktree);
    let lane: VerifiedLinkedWorktree;
    try {
      lane = await verifyLinkedWorktree(source.root, worktree, source.identity);
    } catch (error) {
      await this.release(internalId);
      throw error;
    }
    this.lanes.delete(internalId);
    this.lanes.set(internalId, lane.root);
    this.options.onResolve?.(workspaceId, lane.root);
    await this.releaseIdleLanes(internalId);
    return { lane, source, internalId };
  }

  /** Forget a lane's executors and routes; a lane still running a command is kept. */
  private async release(internalId: string): Promise<void> {
    const root = this.lanes.get(internalId);
    if (root == null) return;
    if (this.commandRoots.has(internalId)) {
      try {
        await this.options.commandPool?.unregisterRoot(internalId);
      } catch {
        return;
      }
      this.commandRoots.delete(internalId);
    }
    this.executors.delete(internalId);
    this.lanes.delete(internalId);
    this.options.onRelease?.(root);
  }

  private async releaseIdleLanes(current: string): Promise<void> {
    for (const internalId of [...this.lanes.keys()]) {
      if (this.lanes.size <= LINKED_WORKTREE_LANE_LIMIT) return;
      if (internalId !== current) await this.release(internalId);
    }
  }

  private async fileExecutor(
    internalId: string,
    lane: VerifiedLinkedWorktree,
    source: LinkedWorktreeSource,
  ): Promise<LocalWorkspaceTools> {
    const fingerprint = `${lane.identity.path}\0${lane.identity.dev}\0${lane.identity.ino}`;
    let cached = this.executors.get(internalId);
    if (cached == null || cached.fingerprint !== fingerprint) {
      cached = {
        fingerprint,
        value: LocalWorkspaceTools.create({
          repositoryInstructions: source.repositoryInstructions,
          importer: source.importer,
          admitRoot: source.admitFileRoot,
          workspaces: [
            { id: internalId, identity: lane.identity, root: lane.root, writable: source.writable },
          ],
        }),
      };
      this.executors.set(internalId, cached);
    }
    return await cached.value;
  }

  /** Register the lane's command root, replacing it when its identity or writable Git paths changed. */
  private async registerCommandRoot(
    internalId: string,
    lane: VerifiedLinkedWorktree,
    source: LinkedWorktreeSource,
  ): Promise<NativeWorkspaceCommandPool> {
    const pool = this.options.commandPool;
    if (!source.command || !pool) {
      throw new WorkspaceToolError('Linked worktree commands are unavailable', 'COMMAND_DISABLED');
    }
    const fingerprint = JSON.stringify([
      lane.identity.path,
      lane.identity.dev,
      lane.identity.ino,
      lane.writableGitPaths,
    ]);
    const registered = this.commandRoots.get(internalId);
    if (registered !== fingerprint) {
      if (registered != null) await pool.unregisterRoot(internalId);
      await pool.registerRoot(internalId, {
        ...source.command,
        workspaceIdentity: lane.identity,
        workspaceRoot: lane.root,
        linkedWorktree: {
          checkoutRoot: lane.checkoutRoot,
          commonGitDir: lane.commonGitDir,
          writableGitPaths: lane.writableGitPaths,
        },
      });
      this.commandRoots.set(internalId, fingerprint);
    }
    return pool;
  }

  lastUsed(workspaceId: string, worktree: string): number | undefined {
    return this.used.get(linkedWorktreeWorkspaceId(workspaceId, worktree));
  }

  checkoutActivity(workspaceId: string): number {
    return this.checkoutEvents.get(workspaceId) ?? 0;
  }

  async whileIdle<T>(
    workspaceId: string,
    worktree: string,
    task: () => Promise<T>,
  ): Promise<{ ran: true; value: T } | { ran: false }> {
    const internalId = linkedWorktreeWorkspaceId(workspaceId, worktree);
    if (
      this.laneRequests.has(internalId) ||
      this.checkoutRequests.has(workspaceId) ||
      this.retiring.has(internalId)
    ) {
      return { ran: false };
    }
    let settle!: () => void;
    const done = new Promise<void>((resolve) => { settle = resolve; });
    this.retiring.set(internalId, { workspaceId, done });
    try {
      return { ran: true, value: await task() };
    } finally {
      await this.release(internalId);
      this.retiring.delete(internalId);
      settle();
    }
  }

  private touch(internalId: string): void {
    this.used.delete(internalId);
    this.used.set(internalId, Date.now());
    if (this.used.size <= LINKED_WORKTREE_ACTIVITY_LIMIT) return;
    const oldest = this.used.keys().next().value;
    if (oldest != null) this.used.delete(oldest);
  }

  /** Count a request from its first synchronous step, so `whileIdle` never races its admission. */
  private async tracked<T>(
    requests: Map<string, number>,
    key: string,
    task: () => Promise<T>,
    lane: boolean,
  ): Promise<T> {
    const record = (): void => {
      if (lane) this.touch(key);
      else this.checkoutEvents.set(key, (this.checkoutEvents.get(key) ?? 0) + 1);
    };
    requests.set(key, (requests.get(key) ?? 0) + 1);
    record();
    try {
      return await task();
    } finally {
      const remaining = (requests.get(key) ?? 1) - 1;
      if (remaining > 0) requests.set(key, remaining);
      else requests.delete(key);
      record();
    }
  }

  /** Wait out retirements a request could collide with, unless the request is cancelled first. */
  private async afterRetirement(
    collides: (internalId: string, workspaceId: string) => boolean,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const pending = [...this.retiring]
      .filter(([internalId, entry]) => collides(internalId, entry.workspaceId))
      .map(([, entry]) => entry.done);
    if (pending.length === 0) return;
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => reject(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      void Promise.all(pending).then(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      });
    });
  }

  private async inCheckout<T>(workspaceId: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return await this.tracked(this.checkoutRequests, workspaceId, async () => {
      await this.afterRetirement((_internalId, laneWorkspaceId) => laneWorkspaceId === workspaceId, signal);
      return await task();
    }, false);
  }

  private async inLane<T>(
    workspaceId: string,
    worktree: string,
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const internalId = linkedWorktreeWorkspaceId(workspaceId, worktree);
    return await this.tracked(this.laneRequests, internalId, async () => {
      await this.afterRetirement((retiringId) => retiringId === internalId, signal);
      return await task();
    }, true);
  }

  private async remove(
    request: WorkspaceToolRequest,
    source: LinkedWorktreeSource,
    name: string,
    signal?: AbortSignal,
    context?: Parameters<WorkspaceToolExecutor['execute']>[2],
  ): Promise<WorkspaceToolResult> {
    const reservation = await this.whileIdle(request.workspaceId, name, async () => {
      const lane = await verifyLinkedWorktree(source.root, name, source.identity);
      const metadata = join(lane.commonGitDir, 'worktrees', name);
      const git = await captureWorkspaceRootIdentity(lane.commonGitDir);
      const original = await captureWorkspaceRootIdentity(metadata);
      const files = await withWorkspaceRoot(metadata, original, async () => {
        const entries = await readdir(metadata, removalEntriesLimit);
        return new Map(await Promise.all(entries.map(async (name) =>
          [name, await entryIdentity(join(metadata, name))] as const,
        )));
      });
      signal?.throwIfAborted();
      const result = await this.options.delegate.execute({
        ...request,
        operation: 'execute_command',
        command: `LC_ALL=C git worktree remove -- .worktrees/${name}`,
      }, signal, context);
      if (
        result.operation !== 'execute_command' ||
        result.exitCode == null ||
        result.exitCode === 0 ||
        result.timedOut ||
        result.signal ||
        signal?.aborted
      ) return result;

      try {
        // Git's error text varies; only a missing checkout permits host cleanup.
        if (!(await missing(lane.root))) return result;
        const finished = await withWorkspaceRoot(lane.commonGitDir, git, async () => {
          // Git versions differ in whether they continue deleting entries after
          // a busy mount. Finish only the verified lane's original metadata.
          if (!(await matchesWorkspaceRoot(metadata, original))) return false;
          const clean = await withWorkspaceRoot(metadata, original, async () => {
            const entries = await readdir(metadata, removalEntriesLimit);
            if (!entries.includes('commondir')) return false;
            const paths = entries.map((entry) => join(metadata, entry));
            for (const [index, entry] of entries.entries()) {
              if (await entryIdentity(paths[index]) !== files.get(entry)) return false;
            }
            if (signal?.aborted) return false;
            const budget = { remaining: removalEntriesLimit };
            for (const path of paths) await removeMetadata(path, budget);
            return true;
          });
          if (!clean) return false;
          await rmdir(metadata);
          return true;
        });
        if (finished) {
          return { ...result, exitCode: 0 };
        }
      } catch {
        // A failed cleanup must never turn a partially removed lane into success.
      }
      return result;
    });
    if (!reservation.ran) throw rejected('Worktree or checkout is busy; retry removal when it is idle');
    return reservation.value;
  }

  private async runLifecycle(
    request: Extract<WorkspaceToolRequest, { operation: 'create_worktree' | 'remove_worktree' }>,
    signal?: AbortSignal,
  ): Promise<WorkspaceToolResult> {
    const { workspaceId, worktree } = request;
    const source = this.options.sources.get(workspaceId);
    const lifecycle = this.options.lifecycle;
    if (!lifecycle || !source?.writable || !source.command || !source.identity || source.lifecycleEligible === false) {
      throw rejected('Worktree lifecycle is unavailable for this workspace');
    }
    const identity = source.identity;
    const pool = this.options.commandPool;
    if (!pool) throw rejected('Worktree lifecycle requires a native command pool');
    const internalId = linkedWorktreeWorkspaceId(workspaceId, worktree);
    const reservation = await this.whileIdle(workspaceId, worktree, async () => {
      const execute = async (command: string): Promise<string> => {
        signal?.throwIfAborted();
        const { lane, internalId } = await this.resolveLane(workspaceId, worktree, undefined);
        await this.registerCommandRoot(internalId, lane, source);
        const result = await pool.execute({
          protocolVersion: 1, operation: 'execute_command', workspaceId: internalId, command,
        }, signal);
        if (result.exitCode !== 0 || result.truncated || result.timedOut) {
          throw rejected('The sandbox could not verify or populate the worktree');
        }
        return result.stdout;
      };
      if (request.operation === 'create_worktree') {
        await lifecycle.create(request, identity, async () => {
          // This input has already passed the wire validator: a full hex object ID.
          if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(request.commit)) {
            throw rejected('Invalid worktree commit');
          }
          const result = await execute(
            `export GIT_NO_LAZY_FETCH=1; git --no-replace-objects -c core.hooksPath=/dev/null -c core.fsmonitor=false read-tree --reset -u ${request.commit} && git rev-parse --verify HEAD`,
          );
          if (result.trim() !== request.commit) throw rejected('Created worktree has an unexpected HEAD');
          await verifyLinkedWorktree(source.root, worktree, identity);
        }, signal);
      } else {
        const lane = await verifyLinkedWorktree(source.root, worktree, identity);
        await lifecycle.remove(request, lane, async () => {
          const status = await execute([
            'export GIT_NO_LAZY_FETCH=1',
            'set -o pipefail',
            // Ignore flags and submodule contents can hide local changes from status.
            "git ls-files -v --stage | awk '/^[a-zS] |^. 160000 / { found = 1 } END { if (found) print \"hidden-index-state\" }'",
            'git --no-optional-locks -c core.fsmonitor=false -c core.untrackedCache=false status --porcelain=v1 --untracked-files=all --ignored --ignore-submodules=none',
          ].join(' && '));
          if (status !== '') throw rejected('Worktree has changes or untracked files, including ignored files');
          const survivingRef = await execute(
            'GIT_NO_LAZY_FETCH=1 git --no-replace-objects for-each-ref --count=1 --contains=HEAD --format="%(refname)" refs/heads/ refs/remotes/ refs/tags/',
          );
          if (!survivingRef.trim()) throw rejected('Worktree HEAD is not reachable from a shared branch or tag');
          for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START', 'index.lock']) {
            if (!(await missing(join(lane.commonGitDir, 'worktrees', worktree, name)))) {
              throw rejected('Worktree has an in-progress Git operation');
            }
          }
          // Release the target's sandbox mounts. A failed close must stop removal.
          await pool.unregisterRoot(internalId);
          this.commandRoots.delete(internalId);
        }, signal);
      }
      this.touch(linkedWorktreeWorkspaceId(workspaceId, worktree));
      return request;
    });
    if (!reservation.ran) throw rejected('Worktree or checkout is busy; retry the lifecycle operation after it settles');
    return reservation.value;
  }

  async execute(
    request: WorkspaceToolRequest,
    signal?: AbortSignal,
    context?: Parameters<WorkspaceToolExecutor['execute']>[2],
  ): Promise<WorkspaceToolResult> {
    if (request.operation === 'create_worktree' || request.operation === 'remove_worktree') {
      if (!isWorkspaceToolRequest(request)) throw rejected('Invalid worktree lifecycle request');
      return await this.runLifecycle(request, signal);
    }
    if (request.worktree == null) {
      const source = this.options.sources.get(request.workspaceId);
      const name = process.platform === 'linux' ? removalName(request) : undefined;
      if (source?.writable && source.command && name) {
        return await this.remove(request, source, name, signal, context);
      }
      const result = await this.inCheckout(
        request.workspaceId,
        () => this.options.delegate.execute(request, signal, context),
        signal,
      );
      // Conversation worktrees have no lanes, so lane advice does not apply there.
      return source && request.operation === 'execute_command' && request.workspaceInstanceId == null
        ? await this.hinted(request, result)
        : result;
    }
    if (request.operation === 'execute_command' && request.environmentAction) {
      throw rejected('Environment action was not resolved by this worker');
    }
    const { worktree, ...baseRequest } = request;
    return await this.inLane(request.workspaceId, worktree, async () => {
      const { lane, source, internalId } = await this.resolveLane(
        request.workspaceId,
        worktree,
        request.workspaceInstanceId,
      );
      const laneRequest = { ...baseRequest, workspaceId: internalId } as WorkspaceToolRequest;
      if (request.operation === 'execute_command') {
        const pool = await this.registerCommandRoot(internalId, lane, source);
        return await this.hinted(request, publicResult(
          await pool.execute(laneRequest as WorkspaceExecuteCommandRequest, signal, context),
          request.workspaceId,
        ), { root: lane.root, worktree });
      }
      const executor = await this.fileExecutor(internalId, lane, source);
      return publicResult(await executor.execute(laneRequest, signal), request.workspaceId);
    }, signal);
  }

  async executeProgrammatic(
    workspaceId: string,
    request: BridgeWorkspaceProgrammaticRequest,
    signal?: AbortSignal,
  ): Promise<object> {
    const worktree = request.body.workspace_worktree;
    if (worktree == null) {
      const delegate = this.options.programmaticDelegate;
      if (!delegate) {
        throw new WorkspaceToolError('Workspace programmatic execution is unavailable', 'COMMAND_DISABLED');
      }
      return await this.inCheckout(
        workspaceId,
        () => delegate.executeProgrammatic(workspaceId, request, signal),
        signal,
      );
    }
    return await this.inLane(workspaceId, worktree, async () => {
      const { lane, source, internalId } = await this.resolveLane(
        workspaceId,
        worktree,
        request.body.workspace_instance_id,
      );
      const pool = await this.registerCommandRoot(internalId, lane, source);
      const { workspace_worktree: _worktree, ...body } = request.body;
      return await pool.executeProgrammatic(internalId, { ...request, body }, signal);
    }, signal);
  }
}
