import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { identityIsMountPoint, readLinuxMountInfo } from './identity-mount.js';
import {
    LINKED_WORKTREE_DIRECTORY,
    verifyLinkedWorktree
} from './linked-worktrees.js';
import {
    BRIDGE_PROTOCOL_VERSION,
    isValidLinkedWorktreeName,
    workspaceIsolationKey
} from './protocol.js';
import {
    assertRestoreConfig,
    assertRestorePin,
    materializeRestore,
    planRestore,
    restoreData,
    restoreGit,
    sameRestoreData,
    verifyRestoreFiles,
    verifyRestoreIndex
} from './restore-overlay.js';
import { admitRestoreJournal } from './restore-journal.js';
import { settleRestore, verifySettledRestore } from './restore-settlement.js';
import {
    captureWorkspaceRootIdentity,
    matchesWorkspaceRoot
} from './root-identity.js';
import {
    defaultWorkspaceQuarantinePath,
    loadWorkspaceMutationQuarantines,
    loadWorkspaceMutationQuarantine,
    saveWorkspaceMutationQuarantine
} from './storage.js';
import { captureWorktreeCheckpoint } from './worktree-checkpoint.js';

import type { FileHandle } from 'node:fs/promises';
import type { LinkedWorktreeSource } from './linked-worktrees.js';
import type { RestoreSelector } from './restore-evidence.js';
import type { RestoreSettlement } from './restore-settlement.js';
import type { WorkspaceRootIdentity } from './root-identity.js';
import type {
    CheckpointOwner,
    WorktreeCheckpoint
} from './worktree-checkpoint.js';
import type { WorktreeLifecycle } from './worktree-lifecycle.js';

export type { RestoreSelector } from './restore-evidence.js';

/** Assembled by the worker from authorized operation, verified enrollment and durable guard records. */
export interface WorktreeRestoreIntent {
    operation: string;
    workspaceId: string;
    sourceName: string;
    /** Nonreusable enrollment identity, not the worktree name or a path. */
    sourceId: string;
    source: CheckpointOwner;
    selector: RestoreSelector;
    quarantine: Readonly<{ ownerId: string; quarantinedAt: string }>;
}

export interface RestoreDestination {
    name: string;
    key: string;
}

export interface WorktreeRestoreBackend {
    /**
     * Reserve the exact registration, source and deterministic destination against dispatch, mounts,
     * writers, lifecycle, retirement and alias access. Checkout-wide operations must be excluded.
     * Ordinary routes must honor the durable lane quarantine written by restore before
     * materialization. No administrative clear or other route may bypass it during admission.
     * Yield an exclusively leased, pinned, durable and isolated per-source directory for the journal
     * only, under the same contract as CheckpointCatalog. Never alias/reinitialize a retired journal.
     * Failure to obtain or prove any reservation must reject before invoking task. Status must
     * not create a journal directory, arm a new fence, or be treated as a grant to attach.
     * Both modes must permit durable reconciliation of an abandoned journal reservation.
     */
    withReservation<T>(
        intent: WorktreeRestoreIntent,
        destination: RestoreDestination,
        mode: 'start' | 'status',
        signal: AbortSignal,
        task: (lease: RestoreLease) => Promise<T>
    ): Promise<T>;
}

interface RestoreLease {
    journal: FileHandle;
    assertCurrent(): void;
    readExact(): Promise<
        | { selector: RestoreSelector; checkpoint: WorktreeCheckpoint }
        | undefined
    >;
}

export interface RestoreTarget {
    worktree: string;
    lane: WorkspaceRootIdentity;
    registration: WorkspaceRootIdentity;
}

interface RestoreSession {
    key: string;
    journal: FileHandle;
    signal: AbortSignal;
    assertAbsent: () => Promise<void>;
    prepare: () => Promise<() => Promise<string>>;
    verify: (fingerprint: string) => Promise<RestoreTarget>;
}

const hex = /^[a-f0-9]{64}$/;
const directoryFlags =
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

function unavailable(): never {
    throw new Error('Worktree restore unavailable or conflicting');
}

function hash(parts: unknown[]): string {
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function identity(id: WorkspaceRootIdentity): string[] {
    return [id.path, id.dev, id.ino];
}

function same(a: WorkspaceRootIdentity, b: WorkspaceRootIdentity): boolean {
    return a.path === b.path && a.dev === b.dev && a.ino === b.ino;
}

async function exists(path: string): Promise<boolean> {
    try {
        await lstat(path);
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
    }
}

async function sync(path: string, flags = directoryFlags): Promise<void> {
    const handle = await open(path, flags);
    try {
        await handle.sync();
    } finally {
        await handle.close();
    }
}

/** Worker-local only. No assignment, route, capability, binding change or quarantine reset. */
export class WorktreeRestore {
    constructor(
        private readonly options: {
            codeApiUrl: string;
            workerId: string;
            homeDirectory?: string;
            /** The same entries and resolved checkout quarantine paths used by the worker CLI. */
            projects: ReadonlyMap<string, LinkedWorktreeSource>;
            checkoutQuarantines: ReadonlyMap<string, string>;
            lifecycle: WorktreeLifecycle;
            backend: WorktreeRestoreBackend;
            /** Hash of the exact proof-bound publication envelope for managed admission. */
            publicationKey?: string;
        }
    ) {}

    /** A settled receipt reports durable completion, never permission to attach. */
    recover(
        input: WorktreeRestoreIntent,
        mode: 'start' | 'status',
        stop?: AbortSignal
    ): Promise<RestoreSettlement> {
        return this.withSession(input, mode, stop, session =>
            settleRestore(
                session.journal,
                session.key,
                session.assertAbsent,
                mode === 'start' ? session.prepare : undefined
            )
        );
    }

    /**
     * Independent, payload-backed verification under a status reservation.
     * The return value is diagnostic, not an attachment token: the lease ends
     * before it is returned. Live attachment must verify and bind atomically
     * under parent authority.
     */
    verifyTarget(
        input: WorktreeRestoreIntent,
        stop?: AbortSignal
    ): Promise<RestoreTarget> {
        return this.withSession(input, 'status', stop, session =>
            verifySettledRestore(session.journal, session.key, session.verify)
        );
    }

    /** Trusted worker continuation, not an attach grant. Await all work before leaving it. */
    withVerifiedTarget<T>(
        input: WorktreeRestoreIntent,
        task: (target: RestoreTarget, key: string, signal: AbortSignal) => Promise<T>,
        stop?: AbortSignal
    ): Promise<T> {
        return this.withSession(input, 'status', stop, async session => {
            const target = await verifySettledRestore(
                session.journal,
                session.key,
                session.verify
            );
            session.signal.throwIfAborted();
            const result = await task(target, session.key, session.signal);
            session.signal.throwIfAborted();
            return result;
        });
    }

    private async withSession<T>(
        input: WorktreeRestoreIntent,
        mode: 'start' | 'status',
        stop: AbortSignal | undefined,
        task: (session: RestoreSession) => Promise<T>
    ): Promise<T> {
        const intent = structuredClone(input);
        const {
            operation,
            workspaceId,
            sourceName,
            sourceId,
            source,
            selector,
            quarantine
        } = intent;
        if (
            process.platform !== 'linux' ||
            (mode !== 'start' && mode !== 'status') ||
            typeof operation !== 'string' ||
            !/^[A-Za-z0-9_-]{1,128}$/.test(operation) ||
            typeof sourceId !== 'string' ||
            !hex.test(sourceId) ||
            !isValidLinkedWorktreeName(sourceName) ||
            typeof source?.ownerScope !== 'string' ||
            !hex.test(source.ownerScope) ||
            !Number.isSafeInteger(selector?.sequence) ||
            selector.sequence < 1 ||
            typeof selector.digest !== 'string' ||
            !hex.test(selector.digest) ||
            typeof quarantine?.ownerId !== 'string' ||
            !quarantine.ownerId ||
            quarantine.ownerId.length > 512 ||
            typeof quarantine.quarantinedAt !== 'string' ||
            !Number.isFinite(Date.parse(quarantine.quarantinedAt))
        )
            unavailable();
        const project = this.options.projects.get(workspaceId);
        const checkoutGuard = this.options.checkoutQuarantines.get(workspaceId);
        if (
            !project?.writable ||
            !project.command ||
            project.lifecycleEligible !== true ||
            !project.identity ||
            !checkoutGuard ||
            project.root !== source.checkout.path ||
            !same(project.identity, source.checkout)
        )
            unavailable();
        const key = hash([
            'librechat/worker-restore/v1',
            this.options.workerId,
            workspaceId,
            operation,
            sourceId,
            sourceName,
            source.ownerScope,
            identity(source.checkout),
            identity(source.common),
            identity(source.lane),
            identity(source.registration),
            selector.sequence,
            selector.digest,
            quarantine.ownerId,
            quarantine.quarantinedAt,
            ...(this.options.publicationKey ? [this.options.publicationKey] : [])
        ]);
        const destination = `restore-${key}`;
        if (sourceName.toLowerCase() === destination) unavailable();
        const root = join(project.root, LINKED_WORKTREE_DIRECTORY, destination);
        const metadata = join(source.common.path, 'worktrees', destination);
        const guardOptions = {
            codeApiUrl: this.options.codeApiUrl,
            workerId: this.options.workerId,
            homeDirectory: this.options.homeDirectory
        };
        const sourceGuard = defaultWorkspaceQuarantinePath({
            ...guardOptions,
            workspaceRoot: source.lane.path
        });
        const targetGuard = defaultWorkspaceQuarantinePath({
            ...guardOptions,
            workspaceRoot: root
        });
        const targetOwner = `worker-restore:${key}`;
        const targetWorkspace = workspaceIsolationKey(
            workspaceId,
            undefined,
            destination
        );
        const assertTargetFence = async () => {
            const records = await loadWorkspaceMutationQuarantines(targetGuard);
            if (!records.length) return false;
            const own = await loadWorkspaceMutationQuarantine(targetGuard);
            if (
                records.length !== 1 ||
                own?.workerId !== this.options.workerId ||
                own.workspaceId !== targetWorkspace ||
                own.ownerId !== targetOwner
            )
                unavailable();
            return true;
        };
        const assertSource = async () => {
            const lane = await verifyLinkedWorktree(
                project.root,
                sourceName,
                source.checkout
            );
            if (
                !same(lane.identity, source.lane) ||
                lane.commonGitDir !== source.common.path ||
                source.registration.path !==
                    join(source.common.path, 'worktrees', sourceName) ||
                !(await matchesWorkspaceRoot(
                    source.common.path,
                    source.common
                )) ||
                !(await matchesWorkspaceRoot(
                    source.registration.path,
                    source.registration
                ))
            )
                unavailable();
            const [checkout, original] = await Promise.all(
                [checkoutGuard, sourceGuard].map(path =>
                    loadWorkspaceMutationQuarantines(path)
                )
            );
            // A single exact durable marker is the supported case. Multiple (including detached)
            // or mismatched markers are not evidence that this is the interrupted operation.
            if (
                checkout.length ||
                original.length !== 1 ||
                original[0].workerId !== this.options.workerId ||
                original[0].workspaceId !==
                    workspaceIsolationKey(workspaceId, undefined, sourceName) ||
                original[0].ownerId !== quarantine.ownerId ||
                original[0].quarantinedAt !== quarantine.quarantinedAt
            )
                unavailable();
        };
        const timeout = AbortSignal.timeout(30_000);
        const signal = stop ? AbortSignal.any([stop, timeout]) : timeout;
        return this.options.backend.withReservation(
            structuredClone(intent),
            { name: destination, key },
            mode,
            signal,
            async ({ journal, readExact, assertCurrent }) => {
                assertCurrent();
                signal.throwIfAborted();
                await assertSource();
                const assertAbsent = async () => {
                    if ((await exists(root)) || (await exists(metadata)))
                        unavailable();
                };
                const fenced = await assertTargetFence();
                const admission = await admitRestoreJournal(
                    journal,
                    key,
                    mode === 'start'
                        ? async () => {
                              if (fenced) unavailable();
                              await assertAbsent();
                              assertCurrent();
                              signal.throwIfAborted();
                          }
                        : undefined
                );
                if (!fenced && admission !== 'absent') {
                    if (admission !== 'admitted' || mode !== 'start')
                        unavailable();
                    await assertAbsent();
                    signal.throwIfAborted();
                    await saveWorkspaceMutationQuarantine(targetGuard, {
                        version: 1,
                        workerId: this.options.workerId,
                        workspaceId: targetWorkspace,
                        ownerId: targetOwner,
                        quarantinedAt: new Date().toISOString(),
                        reason: 'Provisional worktree restore'
                    });
                } else if (fenced && admission === 'absent') {
                    unavailable();
                }
                if (mode === 'start') {
                    // Reestablish durability even if a prior writer died before fsync.
                    await sync(
                        targetGuard,
                        constants.O_RDONLY |
                            constants.O_NOFOLLOW |
                            constants.O_NONBLOCK
                    );
                    await sync(dirname(targetGuard));
                }
                const requireFence = async () => {
                    if (!(await assertTargetFence())) unavailable();
                };
                const target = async (): Promise<RestoreTarget> => {
                    const lane = await verifyLinkedWorktree(
                        project.root,
                        destination,
                        source.checkout
                    );
                    const registration =
                        await captureWorkspaceRootIdentity(metadata);
                    if (
                        lane.root !== root ||
                        lane.commonGitDir !== source.common.path ||
                        registration.path !== metadata ||
                        (lane.identity.dev === source.lane.dev &&
                            lane.identity.ino === source.lane.ino) ||
                        (registration.dev === source.registration.dev &&
                            registration.ino === source.registration.ino)
                    )
                        unavailable();
                    return {
                        worktree: destination,
                        lane: lane.identity,
                        registration
                    };
                };
                const fingerprint = (value: RestoreTarget) =>
                    hash([identity(value.lane), identity(value.registration)]);
                const prepareVerification = async () => {
                    signal.throwIfAborted();
                    const git = restoreGit(root);
                    const checkoutGit = restoreGit(project.root);
                    const mounts = await readLinuxMountInfo();
                    if (
                        [root, metadata, source.common.path].some(path =>
                            identityIsMountPoint(mounts, path, true)
                        )
                    )
                        unavailable();
                    const config = join(source.common.path, 'config');
                    const configStat = await lstat(config);
                    if (
                        !configStat.isFile() ||
                        configStat.nlink !== 1 ||
                        configStat.size > 512 * 1024
                    )
                        unavailable();
                    const info = join(source.common.path, 'info');
                    if (await exists(info)) {
                        if (!(await lstat(info)).isDirectory()) unavailable();
                        const exclude = join(info, 'exclude');
                        if (await exists(exclude)) {
                            const stat = await lstat(exclude);
                            if (
                                !stat.isFile() ||
                                stat.nlink !== 1 ||
                                stat.size > 512 * 1024
                            )
                                unavailable();
                        }
                    }
                    const objectRoot = join(source.common.path, 'objects');
                    if (
                        (await exists(
                            join(objectRoot, 'info', 'alternates')
                        )) ||
                        (await exists(
                            join(objectRoot, 'info', 'http-alternates')
                        ))
                    )
                        unavailable();
                    await requireFence();
                    await assertRestoreConfig(checkoutGit, config, signal);
                    const payload = await readExact();
                    if (
                        !payload ||
                        payload.selector.sequence !== selector.sequence ||
                        payload.selector.digest !== selector.digest
                    )
                        unavailable();
                    const data = restoreData(payload.checkpoint);
                    const plan = await planRestore(checkoutGit, data, signal);
                    const verify = async (value: RestoreTarget) => {
                        const index = await lstat(join(metadata, 'index'));
                        if (
                            !index.isFile() ||
                            index.nlink !== 1 ||
                            index.size > 2 * 1024 * 1024 ||
                            (await exists(join(metadata, 'index.lock')))
                        )
                            unavailable();
                        await verifyRestoreFiles(
                            value.lane,
                            data.head,
                            plan.files,
                            signal
                        );
                        await verifyRestoreIndex(
                            git,
                            data.head,
                            plan.index,
                            signal
                        );
                        const owner = {
                            ...source,
                            lane: value.lane,
                            registration: value.registration
                        };
                        if (
                            !(await matchesWorkspaceRoot(
                                value.lane.path,
                                value.lane
                            )) ||
                            !(await matchesWorkspaceRoot(
                                value.registration.path,
                                value.registration
                            ))
                        )
                            unavailable();
                        const head = await open(
                            join(metadata, 'HEAD'),
                            constants.O_RDONLY |
                                constants.O_NOFOLLOW |
                                constants.O_NONBLOCK
                        );
                        try {
                            const expected = Buffer.from(`${data.head}\n`);
                            const info = await head.stat();
                            const bytes = Buffer.alloc(expected.length + 1);
                            if (
                                !info.isFile() ||
                                info.nlink !== 1 ||
                                info.size !== expected.length ||
                                (await head.read(bytes)).bytesRead !==
                                    expected.length ||
                                !bytes
                                    .subarray(0, expected.length)
                                    .equals(expected)
                            )
                                unavailable();
                        } finally {
                            await head.close();
                        }
                        const captured = await captureWorktreeCheckpoint(
                            owner,
                            owner,
                            git,
                            signal
                        );
                        if (!captured || !sameRestoreData(data, captured))
                            unavailable();
                        await assertSource();
                        await requireFence();
                        assertCurrent();
                        signal.throwIfAborted();
                    };
                    return { checkoutGit, data, git, objectRoot, plan, verify };
                };
                const prepare = async () => {
                    const { checkoutGit, data, git, objectRoot, plan, verify } =
                        await prepareVerification();
                    await assertSource();
                    signal.throwIfAborted();
                    return async () => {
                        await requireFence();
                        assertCurrent();
                        const created: { value?: RestoreTarget } = {};
                        await this.options.lifecycle.create(
                            {
                                protocolVersion: BRIDGE_PROTOCOL_VERSION,
                                operation: 'create_worktree',
                                workspaceId,
                                worktree: destination,
                                commit: data.head
                            },
                            source.checkout,
                            async () => {
                                created.value = await target();
                                const objects = await materializeRestore(
                                    git,
                                    created.value.lane,
                                    objectRoot,
                                    data,
                                    plan.files,
                                    signal
                                );
                                for (const prefix of objects) {
                                    const path = join(objectRoot, prefix);
                                    if (await exists(path)) await sync(path);
                                }
                                await sync(objectRoot);
                            },
                            signal
                        );
                        const current = await target();
                        if (
                            !created.value ||
                            fingerprint(current) !== fingerprint(created.value)
                        )
                            unavailable();
                        for (const [directory, files] of [
                            [root, ['.git']],
                            [metadata, ['HEAD', 'commondir', 'gitdir', 'index']]
                        ] as const) {
                            for (const file of files)
                                await sync(
                                    join(directory, file),
                                    constants.O_RDONLY |
                                        constants.O_NOFOLLOW |
                                        constants.O_NONBLOCK
                                );
                            await sync(directory);
                            await sync(dirname(directory));
                        }
                        await sync(source.common.path);
                        await sync(source.checkout.path);
                        await assertRestorePin(checkoutGit, data.head, signal);
                        await verify(current);
                        return fingerprint(current);
                    };
                };
                return task({
                    journal,
                    key,
                    signal,
                    assertAbsent,
                    prepare,
                    verify: async expected => {
                        const { verify } = await prepareVerification();
                        const current = await target();
                        if (fingerprint(current) !== expected) unavailable();
                        await verify(current);
                        return current;
                    }
                });
            }
        );
    }
}
