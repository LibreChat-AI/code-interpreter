import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { identityIsMountPoint, readLinuxMountInfo } from './identity-mount.js';
import { systemGitExecutable } from './linked-worktree-git-guard.js';
import { verifyLinkedWorktree } from './linked-worktrees.js';
import { captureWorkspaceRootIdentity, matchesWorkspaceRoot } from './root-identity.js';
import { WorkspaceToolError } from './workspace.js';
import { bindCreatedWorktree, stageWorktreeBaseline, validManagedWorktreeCreationLease } from './worktree-baseline.js';

import type { VerifiedLinkedWorktree } from './linked-worktrees.js';
import type { WorkspaceCreateWorktreeRequest, WorkspaceRemoveWorktreeRequest } from './protocol.js';
import type { WorkspaceRootIdentity } from './root-identity.js';
import type { ManagedWorktreeBaseline, ManagedWorktreeCreationLease } from './worktree-baseline.js';

const execFileAsync = promisify(execFile);
const gitEnvironment = {
  PATH: '/usr/bin:/bin',
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_NO_LAZY_FETCH: '1',
};
const gitOptions = [
  '--no-optional-locks', '--no-replace-objects',
  '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.worktree=.', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
  '-c', 'credential.helper=',
];

async function absent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

function rejected(message: string): WorkspaceToolError {
  return new WorkspaceToolError(message, 'INVALID_REQUEST');
}

async function directory(path: string): Promise<WorkspaceRootIdentity> {
  const identity = await captureWorkspaceRootIdentity(path);
  if (identity.path !== path) throw rejected('Worktree registration path must be a real directory');
  return identity;
}

/** Host Git is only used for metadata operations. Checkout and status run in the lane sandbox. */
export class WorktreeLifecycle {
  private readonly pending = new Map<string, Promise<unknown>>();

  constructor(private readonly assertUnmounted = async (path: string): Promise<void> => {
    if (identityIsMountPoint(await readLinuxMountInfo(), path, true)) {
      throw rejected('Worktree lifecycle cannot modify a directory containing mounts');
    }
  }) {}

  private async metadata<T>(key: WorkspaceRootIdentity, action: () => Promise<T>): Promise<T> {
    const id = `${key.dev}:${key.ino}`;
    const pending = (this.pending.get(id) ?? Promise.resolve()).then(action);
    const settled = pending.catch(() => undefined);
    this.pending.set(id, settled);
    try {
      return await pending;
    } finally {
      if (this.pending.get(id) === settled) this.pending.delete(id);
    }
  }

  private async git(root: string, args: string[]): Promise<string> {
    const { stdout } = await execFileAsync(await systemGitExecutable(), [...gitOptions, ...args], {
      cwd: root, env: gitEnvironment, timeout: 15_000, maxBuffer: 64 * 1024,
    });
    return stdout.trim();
  }

  async create(
    request: WorkspaceCreateWorktreeRequest,
    source: WorkspaceRootIdentity,
    checkout: () => Promise<void>,
    signal?: AbortSignal,
    // No production caller supplies this until the bridge can prove durable publication.
    baselineLease?: ManagedWorktreeCreationLease,
  ): Promise<ManagedWorktreeBaseline | undefined> {
    const lease = baselineLease != null && validManagedWorktreeCreationLease(baselineLease)
      ? { ...baselineLease }
      : undefined;
    const common = await directory(join(source.path, '.git'));
    const base = join(source.path, '.worktrees');
    const root = join(base, request.worktree);
    const registrations = join(common.path, 'worktrees');
    const registration = join(registrations, request.worktree);
    let mutated = false;
    let creation: Awaited<ReturnType<typeof bindCreatedWorktree>> | undefined;
    try {
      await this.metadata(common, async () => {
        if (!(await matchesWorkspaceRoot(source.path, source)) ||
            !(await matchesWorkspaceRoot(common.path, common))) {
          throw rejected('Worktree checkout identity changed');
        }
        if (!(await absent(base))) await directory(base);
        if (!(await absent(registrations))) await directory(registrations);
        if (!(await absent(root)) || !(await absent(registration))) {
          throw rejected('Worktree name already exists or has a stale registration');
        }
        if (await this.git(source.path, ['rev-parse', '--verify', `${request.commit}^{commit}`]) !== request.commit) {
          throw rejected('Worktree creation requires a local commit object');
        }
        signal?.throwIfAborted();
        // The bridge has armed a durable target guard before this first write.
        mutated = true;
        if (await absent(base)) await mkdir(base);
        // --no-guess-remote and an exact commit prevent branch creation or fetching.
        await this.git(source.path, ['worktree', 'add', '--no-checkout', '--detach', '--no-guess-remote', '--', root, request.commit]);
        if (lease != null) {
          creation = await bindCreatedWorktree(source, common, root, registration).catch(() => undefined);
        }
      });
      await checkout();
      signal?.throwIfAborted();
    } catch (error) {
      if (mutated) throw new WorkspaceToolError('Worktree creation interrupted; inspect the target and its Git registration before reset', 'COMMAND_UNAVAILABLE', true);
      if (error instanceof WorkspaceToolError) throw error;
      throw rejected('Cannot validate worktree creation or resolve the local commit');
    }
    if (creation == null || lease == null || signal?.aborted) return;
    try {
      await verifyLinkedWorktree(source.path, request.worktree, source);
      const candidate = await stageWorktreeBaseline(creation, lease, request.commit);
      if (!signal?.aborted) return candidate;
    } catch {
      // Advisory capture must not change the outcome of a successful checkout.
    }
  }

  async remove(
    request: WorkspaceRemoveWorktreeRequest,
    lane: VerifiedLinkedWorktree,
    assertClean: () => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    const common = await directory(lane.commonGitDir);
    const registrationPath = join(common.path, 'worktrees', request.worktree);
    const registration = await directory(registrationPath);
    const tombstone = join(dirname(lane.root), `.retired-${request.worktree}-${randomUUID()}`);
    let mutated = false;
    try {
      await assertClean();
      await this.metadata(common, async () => {
        if (!(await matchesWorkspaceRoot(common.path, common)) ||
            !(await matchesWorkspaceRoot(lane.root, lane.identity)) ||
            !(await matchesWorkspaceRoot(registrationPath, registration))) {
          throw rejected('Worktree or registration changed before removal');
        }
        if (!(await absent(join(registrationPath, 'locked')))) {
          throw rejected('Worktree is locked');
        }
        await this.assertUnmounted(lane.root);
        await this.assertUnmounted(registrationPath);
        signal?.throwIfAborted();
        // Keep the original directory on ambiguous failure. Never replay a removal.
        mutated = true;
        await rename(lane.root, tombstone);
        await this.git(lane.checkoutRoot, ['worktree', 'remove', '--', lane.root]);
      });
      await this.assertUnmounted(tombstone);
      const tombstoneIdentity = await directory(tombstone);
      if (tombstoneIdentity.dev !== lane.identity.dev || tombstoneIdentity.ino !== lane.identity.ino) {
        throw new Error('Retired worktree identity changed');
      }
      await rm(tombstone, { recursive: true });
    } catch (error) {
      if (mutated) throw new WorkspaceToolError('Worktree removal interrupted; inspect its Git registration and retirement directory before reset', 'COMMAND_UNAVAILABLE', true);
      if (error instanceof WorkspaceToolError) throw error;
      throw rejected('Cannot verify that the worktree can be safely removed');
    }
  }
}
