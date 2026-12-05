import { AsyncLocalStorage } from 'node:async_hooks';
import { join, relative, sep } from 'node:path';

import type { BridgeAssignment, WorkspaceReadFileResult, WorkspaceToolRequest } from './protocol.js';
import type { RestoreEvidence } from './restore-evidence.js';
import type { WorkspaceRootIdentity } from './root-identity.js';
import type {
    LocalWorkspaceConfig,
    WorkspaceToolExecutor,
} from './workspace.js';
import type { WorktreeRestoreIntent } from './worktree-restore.js';

import {
    identityHasRedirectedMount,
    readLinuxMountInfo,
    unredirectedMountId,
} from './identity-mount.js';
import {
    LINKED_WORKTREE_DIRECTORY,
    LinkedWorktreeWorkspaceTools,
} from './linked-worktrees.js';
import {
    BridgeProtocolError,
    isValidLinkedWorktreeName,
    isWorkspaceToolRequest,
} from './protocol.js';
import { matchesWorkspaceRoot } from './root-identity.js';
import { LocalWorkspaceTools, readPinnedWorkspaceFile } from './workspace.js';

type Root = LocalWorkspaceConfig & { identity: WorkspaceRootIdentity };
interface Options {
    workerId: string;
    workspaceId: string;
    roots: readonly Root[];
    common: WorkspaceRootIdentity;
    source: {
        name: string;
        lane: WorkspaceRootIdentity;
        registration: WorkspaceRootIdentity;
    };
    /** Trusted in-process port to the exact bridge dispatch CAS. No peer-supplied grant. */
    begin: (
        checkout: Readonly<WorkspaceRootIdentity>,
        assignment: BridgeAssignment,
        signal?: AbortSignal
    ) => Promise<boolean>;
}

/** Internal port only: an affirmative result must consume the store's exact
 * one-time ACK-to-start CAS for this evidence and lease. Never a status probe. */
export interface RestoredReadFence {
    readonly evidence: RestoreEvidence;
    readonly start: (
        checkout: Readonly<WorkspaceRootIdentity>,
        assignment: Readonly<BridgeAssignment>,
        evidence: RestoreEvidence,
        signal?: AbortSignal,
    ) => Promise<boolean>;
}

interface Grant {
    request?: WorkspaceToolRequest;
    read?: () => Promise<WorkspaceReadFileResult>;
}

function unavailable(): never {
    throw new BridgeProtocolError(
        'Managed checkout admission unavailable',
        undefined,
        'MANAGED_CHECKOUT_UNAVAILABLE'
    );
}

function same(a: WorkspaceRootIdentity, b: WorkspaceRootIdentity): boolean {
    return a.path === b.path && sameInode(a, b);
}

function sameInode(
    a: Pick<WorkspaceRootIdentity, 'dev' | 'ino'>,
    b: Pick<WorkspaceRootIdentity, 'dev' | 'ino'>
): boolean {
    return a.dev === b.dev && a.ino === b.ino;
}

function within(root: string, path: string): boolean {
    const suffix = relative(root, path);
    return (
        suffix === '' ||
        (suffix !== '..' &&
            !suffix.startsWith(`..${sep}`) &&
            !suffix.startsWith(sep))
    );
}

async function assertRoot(
    root: WorkspaceRootIdentity,
    mounts: string
): Promise<void> {
    if (
        !(await matchesWorkspaceRoot(root.path, root)) ||
        identityHasRedirectedMount(mounts, root.path)
    )
        unavailable();
}

/**
 * Internal disposable-worker composition. The operator must give this worker exclusive
 * host access to the checkout, state directories and mount namespace, with no legacy
 * worker, shell, mount/grant manager, setup, retirement or standalone reset sharing them.
 * Not a CLI setting, readiness signal, or general sandbox-isolation proof.
 */
export class ManagedCheckoutAdmission {
    private busy = false;

    private constructor(
        private readonly options: Options,
        private readonly checkout: WorkspaceRootIdentity,
        private readonly roots: ReadonlyMap<string, Root>,
        private readonly scope: AsyncLocalStorage<Grant>,
        readonly tools: WorkspaceToolExecutor
    ) {}

    static async create(input: Options): Promise<ManagedCheckoutAdmission> {
        if (process.platform !== 'linux') unavailable();
        const { begin, ...data } = input;
        const options = { ...structuredClone(data), begin };
        const { roots, source, common, workspaceId } = options;
        const byId = new Map(roots.map(root => [root.id, root]));
        const checkout = byId.get(workspaceId)?.identity;
        if (
            !checkout ||
            byId.size !== roots.length ||
            !byId.get(workspaceId)?.writable ||
            !isValidLinkedWorktreeName(source.name) ||
            /^restore-/i.test(source.name) ||
            common.path !== join(checkout.path, '.git') ||
            source.lane.path !==
                join(checkout.path, LINKED_WORKTREE_DIRECTORY, source.name) ||
            source.registration.path !==
                join(common.path, 'worktrees', source.name)
        )
            unavailable();
        const mounts = await readLinuxMountInfo();
        for (const root of roots) {
            if (
                root.root !== root.identity.path ||
                (root.id !== workspaceId &&
                    (sameInode(root.identity, checkout) ||
                        within(root.root, checkout.path) ||
                        within(checkout.path, root.root)))
            )
                unavailable();
            await assertRoot(root.identity, mounts);
        }
        const local = await LocalWorkspaceTools.create({
            workspaces: [...roots],
        });
        const linked = new LinkedWorktreeWorkspaceTools({
            delegate: local,
            sources: new Map([
                [
                    workspaceId,
                    {
                        root: checkout.path,
                        identity: checkout,
                        writable: true,
                        repositoryInstructions: false,
                        admitFileRoot: lane => same(lane, source.lane),
                    },
                ],
            ]),
        });
        const scope = new AsyncLocalStorage<Grant>();
        const capabilities = {
            ...linked.capabilities,
            workspaces: linked.capabilities.workspaces.map(root =>
                root.id !== workspaceId
                    ? root
                    : {
                          ...root,
                          operations: ['read_file' as const, 'write_file' as const],
                      }
            ),
        };
        return new ManagedCheckoutAdmission(options, checkout, byId, scope, {
            capabilities,
            mutationFailuresAreAtomic: true,
            async execute(request, signal, context) {
                const grant = scope.getStore();
                if (!grant || grant.request !== request) unavailable();
                grant.request = undefined;
                const read = grant.read;
                grant.read = undefined;
                if (read) return read();
                return linked.execute(request, signal, context);
            },
        });
    }

    get workerId(): string {
        return this.options.workerId;
    }

    protects(assignment: BridgeAssignment): boolean {
        const { request } = assignment;
        return (
            assignment.executionKind !== 'workspace_tool' ||
            !isWorkspaceToolRequest(request) ||
            request.workspaceId === this.options.workspaceId ||
            !this.roots.has(request.workspaceId)
        );
    }

    assertReset(workspaceId: string): void {
        if (
            workspaceId === this.options.workspaceId ||
            !this.roots.has(workspaceId)
        )
            unavailable();
    }

    async withAssignment<T>(
        assignment: BridgeAssignment,
        run: () => Promise<T>,
        signal?: AbortSignal
    ): Promise<T> {
        const { request } = assignment;
        if (
            assignment.workerId !== this.workerId ||
            assignment.executionKind !== 'workspace_tool' ||
            assignment.runtimeSessionId != null ||
            !isWorkspaceToolRequest(request) ||
            request.workspaceInstanceId != null ||
            request.operation === 'execute_command' ||
            request.operation === 'import_file' ||
            request.operation === 'create_worktree' ||
            request.operation === 'remove_worktree'
        )
            unavailable();
        const root = this.roots.get(request.workspaceId);
        if (!root) unavailable();
        if (root.id !== this.options.workspaceId) {
            if (request.worktree != null) unavailable();
            signal?.throwIfAborted();
            await assertRoot(root.identity, await readLinuxMountInfo());
            return this.execute(request, run);
        }
        const { source, common } = this.options;
        if (
            (request.operation !== 'write_file' &&
                request.operation !== 'read_file') ||
            (request.operation === 'read_file' &&
                request.instructionSha256 !== undefined) ||
            request.worktree !== source.name ||
            request.path
                .split(/[\\/]/)
                .some(part => /^\.(git|worktrees)$/i.test(part))
        )
            unavailable();
        return this.exclusive(async () => {
            signal?.throwIfAborted();
            const mounts = await readLinuxMountInfo();
            await assertRoot(this.checkout, mounts);
            if (
                !(await matchesWorkspaceRoot(common.path, common)) ||
                !(await matchesWorkspaceRoot(
                    source.registration.path,
                    source.registration
                )) ||
                !(await matchesWorkspaceRoot(source.lane.path, source.lane))
            )
                unavailable();
            // Redis may have committed before an error is observed. Do not expose raw
            // transport errors or turn the denial into an unstarted settlement.
            if (
                (await this.options
                    .begin({ ...this.checkout }, assignment, signal)
                    .catch(() => false)) !== true
            )
                unavailable();
            signal?.throwIfAborted();
            return this.execute(request, run);
        });
    }

    /** Disposable composition; `closed` observes local descriptor closure, not settlement or durable drain. */
    async readRestored(
        input: BridgeAssignment,
        fence: RestoredReadFence | undefined,
        signal?: AbortSignal,
        closed?: (assignment: Readonly<BridgeAssignment>, evidence: RestoreEvidence) => void,
    ): Promise<WorkspaceReadFileResult> {
        if (!fence) unavailable();
        const assignment = structuredClone(input);
        const evidence = structuredClone(fence.evidence);
        const { request } = assignment;
        const { common, workspaceId } = this.options;
        const { target, destination } = evidence;
        if (
            assignment.workerId !== this.workerId ||
            assignment.executionKind !== 'workspace_tool' ||
            assignment.runtimeSessionId != null ||
            assignment.worktreeOwnerScope !== evidence.ownerScope ||
            evidence.workerId !== this.workerId ||
            !sameInode(evidence.checkout, this.checkout) ||
            !isWorkspaceToolRequest(request) ||
            request.workspaceId !== workspaceId ||
            request.workspaceInstanceId != null ||
            request.operation !== 'read_file' ||
            request.instructionSha256 !== undefined ||
            request.worktree !== target.worktree ||
            !isValidLinkedWorktreeName(target.worktree) ||
            target.worktree !== `restore-${destination}` ||
            request.path.split(/[\\/]/).some(part => /^\.(git|worktrees)$/i.test(part))
        ) unavailable();
        const lane = { ...target.lane, path: join(this.checkout.path, LINKED_WORKTREE_DIRECTORY, target.worktree) };
        const registration = { ...target.registration, path: join(common.path, 'worktrees', target.worktree) };
        const start = fence.start;
        return this.exclusive(async () => {
            const verify = async (): Promise<string> => {
                signal?.throwIfAborted();
                const mount = unredirectedMountId(await readLinuxMountInfo(), this.checkout.path);
                if (
                    mount === undefined ||
                    !(await matchesWorkspaceRoot(this.checkout.path, this.checkout)) ||
                    !(await matchesWorkspaceRoot(common.path, common)) ||
                    !(await matchesWorkspaceRoot(registration.path, registration)) ||
                    !(await matchesWorkspaceRoot(lane.path, lane))
                ) unavailable();
                return mount;
            };
            const mount = await verify();
            const read = () => readPinnedWorkspaceFile(lane, mount, request, async () => {
                if (
                    (await start({ ...this.checkout }, assignment, evidence, signal).catch(() => false)) !== true ||
                    (await verify()) !== mount
                ) unavailable();
            }, signal, () => closed?.(assignment, evidence));
            return this.execute(request, async () => {
                const result = await this.tools.execute(request, signal);
                if (result.operation !== 'read_file') unavailable();
                return result;
            }, read);
        });
    }

    private async execute<T>(
        request: WorkspaceToolRequest,
        run: () => Promise<T>,
        read?: Grant['read'],
    ): Promise<T> {
        const grant: Grant = { request, read };
        try {
            return await this.scope.run(grant, run);
        } finally {
            grant.request = undefined;
            grant.read = undefined;
        }
    }

    /** The continuation must join the exact durable Redis restore before using the enrolled journal. */
    withRestore<T>(
        intent: WorktreeRestoreIntent,
        run: () => Promise<T>,
        signal?: AbortSignal
    ): Promise<T> {
        const { workspaceId, source, common } = this.options;
        if (
            intent.workspaceId !== workspaceId ||
            intent.sourceName !== source.name ||
            !same(intent.source.checkout, this.checkout) ||
            !same(intent.source.common, common) ||
            !same(intent.source.lane, source.lane) ||
            !same(intent.source.registration, source.registration)
        )
            unavailable();
        return this.exclusive(async () => {
            signal?.throwIfAborted();
            await assertRoot(this.checkout, await readLinuxMountInfo());
            signal?.throwIfAborted();
            return run();
        });
    }

    private async exclusive<T>(run: () => Promise<T>): Promise<T> {
        if (this.busy) unavailable();
        this.busy = true;
        try {
            return await run();
        } finally {
            this.busy = false;
        }
    }
}
