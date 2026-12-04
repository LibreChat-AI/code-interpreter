import { constants } from 'node:fs';
import { join } from 'node:path';

import { open, withWorkspaceRoot } from './root-access.js';
import { captureWorkspaceRootIdentity, matchesWorkspaceRoot } from './root-identity.js';

import type { WorkspaceRootIdentity } from './root-identity.js';

/** Internal input, constructed only from an acknowledged, owner-scoped durable creation lease.
 * The request, an advisory Git probe, and a scope supplied by a caller are not such a lease. */
export interface ManagedWorktreeCreationLease {
  readonly ownerScope: string;
  readonly assignmentId: string;
  readonly incarnationId: string;
  readonly generation: number;
  readonly slot: number;
}

interface WorktreeIncarnation {
  readonly checkout: Readonly<WorkspaceRootIdentity>;
  readonly common: Readonly<WorkspaceRootIdentity>;
  readonly lane: Readonly<WorkspaceRootIdentity>;
  readonly registration: Readonly<WorkspaceRootIdentity>;
}

/** A pinned creation commit, not a snapshot of the index or working directory.
 * This candidate is neither durable nor proof that the lifecycle result committed. */
export interface ManagedWorktreeBaseline extends WorktreeIncarnation {
  readonly lease: Readonly<ManagedWorktreeCreationLease>;
  readonly commit: string;
}

export function validManagedWorktreeCreationLease(lease: ManagedWorktreeCreationLease): boolean {
  return /^[a-f0-9]{64}$/.test(lease.ownerScope) &&
    /^durable-[A-Za-z0-9_-]{24}$/.test(lease.assignmentId) &&
    /^[A-Za-z0-9_-]{16,128}$/.test(lease.incarnationId) &&
    Number.isSafeInteger(lease.generation) && lease.generation > 0 &&
    Number.isInteger(lease.slot) && lease.slot >= 0 && lease.slot < 8;
}

async function identity(path: string): Promise<Readonly<WorkspaceRootIdentity>> {
  const current = await captureWorkspaceRootIdentity(path);
  if (current.path !== path) throw new Error('Noncanonical worktree path');
  return Object.freeze(current);
}

/** Called only immediately after the lifecycle creates a previously absent target. */
export async function bindCreatedWorktree(
  checkout: WorkspaceRootIdentity,
  common: WorkspaceRootIdentity,
  root: string,
  registration: string,
): Promise<WorktreeIncarnation> {
  const [lane, metadata] = await Promise.all([identity(root), identity(registration)]);
  return { checkout: Object.freeze({ ...checkout }), common: Object.freeze({ ...common }), lane, registration: metadata };
}

/** Revalidate the newly created incarnation and read only its bounded detached HEAD.
 * The caller holds the creation reservation through checkout and this check. */
export async function stageWorktreeBaseline(
  creation: WorktreeIncarnation,
  lease: ManagedWorktreeCreationLease,
  commit: string,
): Promise<ManagedWorktreeBaseline | undefined> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return;
  const { registration } = creation;
  const unchanged = async () => (await Promise.all(
    Object.values(creation).map((entry: WorkspaceRootIdentity) => matchesWorkspaceRoot(entry.path, entry)),
  )).every(Boolean);
  if (!(await unchanged())) return;
  const detached = await withWorkspaceRoot(registration.path, registration, async () => {
    const head = await open(join(registration.path, 'HEAD'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await head.stat();
      const expected = Buffer.from(`${commit}\n`);
      if (!info.isFile() || info.nlink !== 1 || info.size !== expected.length) return false;
      const buffer = Buffer.alloc(expected.length + 1);
      const { bytesRead } = await head.read(buffer, 0, buffer.length, 0);
      return bytesRead === expected.length && buffer.subarray(0, bytesRead).equals(expected);
    } finally {
      await head.close();
    }
  });
  if (!detached || !(await unchanged())) return;
  return Object.freeze({ ...creation, commit, lease: Object.freeze({
    ownerScope: lease.ownerScope, assignmentId: lease.assignmentId,
    incarnationId: lease.incarnationId, generation: lease.generation, slot: lease.slot,
  }) });
}
