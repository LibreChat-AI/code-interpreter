import type { FileHandle } from 'node:fs/promises';
import type {
    PublicationAttempt,
    PublicationAuthority,
} from './checkpoint-publication.js';
import type { Ref, RestoreHold, State } from './checkpoint-retention.js';
import type {
    RestoreAuthority,
    RestoreReleaseAuthority,
    RestoreRequest,
} from './checkpoint-restore.js';

import { reconcileRestoreJournal } from './restore-journal.js';
import { assertRestorePin } from './restore-overlay.js';
import {
    decodeRestoreCheckpoint,
    restoreBinding,
} from './checkpoint-restore.js';

import {
    decodeRetention,
    encodeRetention,
} from './checkpoint-retention-codec.js';
import {
    emptyRetention,
    isCheckpointHead,
    isLane,
    transitionRetention,
} from './checkpoint-retention.js';
import { CheckpointCatalog } from './checkpoint-catalog.js';
import {
    CheckpointStage,
    maxStagePayloadBytes,
    stageNonceBytes,
} from './checkpoint-stage.js';
import {
    exactPairedProof,
    proofQuery,
    publicationPrefix,
} from './checkpoint-publication.js';

type Command = Exclude<
    Parameters<typeof transitionRetention>[1],
    { kind: 'reclaimed' | 'promote' }
>;
type Status = ReturnType<typeof transitionRetention>['status'];

const active = new WeakSet<FileHandle>();

/**
 * Use only with the original handle borrowed from withCheckpointDirectory.
 * Await the operation before releasing the lease; any other catalog access
 * must honor that lease. Do not retry inside a lease after a storage failure.
 */
async function use<T>(
    root: FileHandle,
    operation: () => Promise<T>,
): Promise<T> {
    if (active.has(root))
        throw new Error('Checkpoint retention store unavailable');
    active.add(root);
    // On failure leave this borrowed handle unavailable for the rest of its
    // lease. Recovery must start from a fresh handle and a validated reopen.
    const result = await operation();
    active.delete(root);
    return result;
}

/** Only for an independently known new store; never a reopen fallback. */
export function initializeRetentionStore(root: FileHandle): Promise<void> {
    return use(root, async () => {
        await CheckpointCatalog.initialize(
            root,
            encodeRetention(emptyRetention()),
        );
    });
}

/** Returns a metadata snapshot, not an artifact pin or authority. */
export function readRetentionStore(root: FileHandle) {
    return use(root, async () => {
        const catalog = await CheckpointCatalog.open(root);
        return decodeRetention(await catalog.read());
    });
}

/**
 * Trusted internal bookkeeping only. No raw promotion or charge release.
 * Callers with captured bytes use stageRetentionPublication instead of reserve.
 */
export async function applyRetentionStore(
    root: FileHandle,
    command: Command,
): Promise<Status> {
    const requested = structuredClone(command);
    switch (requested.kind) {
        case 'enroll':
        case 'reserve':
        case 'discard':
            break;
        default:
            throw new Error('Invalid checkpoint retention store command');
    }
    return use(root, async () => {
        const catalog = await CheckpointCatalog.open(root);
        const result = transitionRetention(
            decodeRetention(await catalog.read()),
            requested,
        );
        if (result.status === 'applied')
            await catalog.replace(encodeRetention(result.state));
        return result.status;
    });
}

function matchesScope(
    attempt: PublicationAttempt,
    current: { workerId: string; ownerScope: string } | undefined,
): boolean {
    return (
        !current ||
        (current.workerId === attempt.workerId &&
            current.ownerScope === attempt.lease.ownerScope)
    );
}

/**
 * Called under capture admission with the same exclusive private store lease
 * used for promotion. Charge the exact envelope before writing; an abandoned
 * or ambiguous stage stays charged. Never expose this path to an executor.
 */
export async function stageRetentionPublication(
    root: FileHandle,
    attempt: PublicationAttempt,
    payload: Buffer,
    expiresAt: number,
): Promise<{ status: Status; commitment?: string }> {
    const requested = structuredClone(attempt);
    const prefix = publicationPrefix(requested);
    if (
        !payload.length ||
        payload.length > maxStagePayloadBytes - prefix.length
    )
        return { status: 'invalid' };
    const bytes = Buffer.concat([prefix, payload]);
    return use(root, async () => {
        const catalog = await CheckpointCatalog.open(root);
        const state = decodeRetention(await catalog.read());
        const { lane, sequence } = requested.ref;
        if (
            !matchesScope(
                requested,
                state.lanes.get(lane)?.verified?.publication,
            )
        )
            return { status: 'conflict' };
        const result = transitionRetention(state, {
            kind: 'reserve',
            lane,
            expectedSequence: sequence - 1,
            bytes: bytes.length + stageNonceBytes,
            expiresAt,
            now: Date.now(),
        });
        if (result.status !== 'applied') return { status: result.status };
        await catalog.replace(encodeRetention(result.state));
        const commitment = await new CheckpointStage(root).stage(bytes);
        const entry = result.state.lanes.get(lane);
        if (!entry?.pending) throw new Error('Checkpoint reservation missing');
        const lanes = new Map(result.state.lanes);
        lanes.set(lane, {
            ...entry,
            pending: {
                ...entry.pending,
                publication: {
                    workerId: requested.workerId,
                    ownerScope: requested.lease.ownerScope,
                    digest: commitment,
                    payloadBytes: bytes.length,
                },
            },
        });
        await catalog.replace(encodeRetention({ ...result.state, lanes }));
        return { status: 'applied', commitment };
    });
}

/**
 * The caller holds both the source's local commit fence and the private store
 * lease through completion. The bridge read is bounded and must honor abort;
 * don't race it and release the lease while an authority check is in flight.
 * There is no raw promote, inference from tickets, or lookup of another digest.
 */
export async function publishRetentionCheckpoint(
    root: FileHandle,
    attempt: PublicationAttempt,
    commitment: string,
    expectedVerified: Ref | null,
    authority: PublicationAuthority,
): Promise<Status | 'unavailable'> {
    const requested = structuredClone(attempt);
    const expected = structuredClone(expectedVerified);
    const prefix = publicationPrefix(requested);
    if (!isLane(commitment)) return 'invalid';
    return use(root, async () => {
        const catalog = await CheckpointCatalog.open(root);
        const state = decodeRetention(await catalog.read());
        const { lane, sequence } = requested.ref;
        const current = state.lanes.get(lane);
        if (!current) return 'missing';
        if (current.restore?.phase === 'held') return 'conflict';
        if (!matchesScope(requested, current.verified?.publication))
            return 'conflict';
        const pending = current.pending;
        const binding = pending?.publication;
        if (
            pending?.ref.sequence !== sequence ||
            !binding ||
            binding.digest !== commitment ||
            !matchesScope(requested, binding) ||
            (expected === null
                ? current.verified !== null
                : expected.lane !== lane ||
                  expected.sequence !== current.verified?.ref.sequence)
        )
            return 'conflict';
        if (pending.expiresAt <= Date.now()) return 'expired';
        if (!authority.isCurrent(requested)) return 'unavailable';
        const length = binding.payloadBytes;
        if (length <= prefix.length || length > maxStagePayloadBytes)
            return 'conflict';
        const bytes = await new CheckpointStage(root).read(commitment, length);
        if (!bytes.subarray(0, prefix.length).equals(prefix)) return 'conflict';
        const remaining = pending.expiresAt - Date.now();
        if (remaining <= 0) return 'expired';
        const query = proofQuery(requested, commitment);
        const signal = AbortSignal.timeout(Math.min(5_000, remaining));
        const proof = await authority.readPairedProof(query, signal);
        if (
            signal.aborted ||
            !exactPairedProof(proof, query) ||
            !authority.isCurrent(requested)
        )
            return 'unavailable';
        const result = transitionRetention(state, {
            kind: 'promote',
            ref: requested.ref,
            expectedVerified: expected,
            now: Date.now(),
        });
        if (result.status === 'applied')
            await catalog.replace(encodeRetention(result.state));
        return result.status;
    });
}

function replaceHold(state: State, lane: string, restore: RestoreHold): Buffer {
    const entry = state.lanes.get(lane);
    if (!entry) throw new Error('Retained restore source is missing');
    const lanes = new Map(state.lanes);
    lanes.set(lane, { ...entry, restore });
    return encodeRetention({ ...state, lanes });
}

/**
 * Exact restore read under the private store lease AND an independently admitted
 * exclusive destination reservation. Status may only resume an existing hold.
 * No journal or destination is created here. The caller keeps its destination
 * fence through consumption; the durable retention hold outlives either lease.
 * The producer must already have durably installed the worker-owned Git ref.
 * All removers of those refs must take the same lease and check holds below.
 * Unsupported, revoked or mismatched reservations must never reach materialization.
 */
export async function readHeldCheckpoint(
    root: FileHandle,
    request: RestoreRequest,
    mode: 'start' | 'status',
    authority: RestoreAuthority,
    signal: AbortSignal,
) {
    if (mode !== 'start' && mode !== 'status') return;
    const requested = structuredClone(request);
    const { publication, digest, restoreId, destinationReservation } =
        requested;
    const { key, prefix } = restoreBinding(requested);
    const { lane, sequence } = publication.ref;
    return use(root, async () => {
        if (
            signal.aborted ||
            authority.isCurrent(structuredClone(requested)) !== true
        )
            return;
        const catalog = await CheckpointCatalog.open(root);
        const state = decodeRetention(await catalog.read());
        const current = state.lanes.get(lane);
        const artifact = current?.verified;
        const binding = artifact?.publication;
        if (
            artifact?.ref.sequence !== sequence ||
            !binding ||
            binding.digest !== digest ||
            !matchesScope(publication, binding)
        )
            return;
        const prior = current?.restore;
        if (prior) {
            if (
                prior.phase !== 'held' ||
                prior.key !== key ||
                prior.restoreId !== restoreId ||
                prior.destinationReservation !== destinationReservation
            )
                return;
        } else {
            if (mode !== 'start') return;
            for (const entry of state.lanes.values()) {
                if (
                    entry.restore?.restoreId === restoreId ||
                    entry.restore?.destinationReservation ===
                        destinationReservation
                )
                    return;
            }
        }
        const bytes = await new CheckpointStage(root).read(
            digest,
            binding.payloadBytes,
        );
        if (
            bytes.length <= prefix.length ||
            !bytes.subarray(0, prefix.length).equals(prefix)
        )
            return;
        const checkpoint = decodeRestoreCheckpoint(
            bytes.subarray(prefix.length),
        );
        if (prior && prior.head !== checkpoint.head) return;
        await assertRestorePin(authority.git, checkpoint.head, signal);
        // A matching ref alone doesn't establish that its commit is present.
        const type = await authority.git(['cat-file', '-t', checkpoint.head], {
            maxBytes: 32,
            signal,
        });
        if (!type.equals(Buffer.from('commit\n'))) return;
        if (
            signal.aborted ||
            authority.isCurrent(structuredClone(requested)) !== true
        )
            return;
        if (!prior) {
            await catalog.replace(
                replaceHold(state, lane, {
                    key,
                    restoreId,
                    destinationReservation,
                    sequence,
                    digest,
                    head: checkpoint.head,
                    phase: 'held',
                }),
            );
            if (
                signal.aborted ||
                authority.isCurrent(structuredClone(requested)) !== true
            )
                return;
        }
        return { selector: { sequence, digest }, checkpoint };
    });
}

/**
 * Compare-release under the same exclusive destination fence as the reader.
 * Borrow its already isolated journal; acquire the destination fence before
 * the store lease. Only an exact durable journal outcome can permit release.
 * As with restore status, reconciling an interrupted reservation requires
 * proving the old materializer is stopped before borrowing this journal.
 * Never infer terminality from lease loss, process death or elapsed time. The
 * tombstone prevents the source's one-shot restore journal from being reopened
 * as a different attempt; it does not keep the artifact rooted.
 */
export async function releaseCheckpointHold(
    root: FileHandle,
    request: RestoreRequest,
    journal: FileHandle,
    authority: RestoreReleaseAuthority,
    signal: AbortSignal,
): Promise<boolean> {
    const requested = structuredClone(request);
    const { key } = restoreBinding(requested);
    const { lane } = requested.publication.ref;
    return use(root, async () => {
        if (
            signal.aborted ||
            authority.isCurrent(structuredClone(requested)) !== true
        )
            return false;
        const catalog = await CheckpointCatalog.open(root);
        const state = decodeRetention(await catalog.read());
        const prior = state.lanes.get(lane)?.restore;
        if (
            !prior ||
            prior.key !== key ||
            prior.restoreId !== requested.restoreId ||
            prior.destinationReservation !== requested.destinationReservation
        )
            return false;
        if (prior.phase === 'released') return true;
        if (root === journal) return false;
        const terminal = await reconcileRestoreJournal(
            journal,
            prior.destinationReservation,
        );
        if (terminal.phase === 'absent') return false;
        if (
            terminal.phase === 'restored' &&
            (signal.aborted ||
                authority.isCurrent(structuredClone(requested)) !== true ||
                (await authority.canReleaseRestored(
                    structuredClone(requested),
                    terminal.target,
                    signal,
                )) !== true)
        )
            return false;
        if (
            signal.aborted ||
            authority.isCurrent(structuredClone(requested)) !== true
        )
            return false;
        await catalog.replace(
            replaceHold(state, lane, { ...prior, phase: 'released' }),
        );
        return true;
    });
}

/**
 * Required fence for worker-owned checkpoint HEAD ref removal. Callers hold the
 * same exclusive private store lease and must separately exclude all other
 * Git retention roots and concurrent writers. A common Git directory must not
 * share checkpoint refs with an unfenced reclamation path or another catalog.
 * Keep the lease until deletion (and any Git subprocess) has fully settled.
 * This never runs Git GC, removes a source lane, or releases a catalog charge.
 */
export function withUnheldCheckpointHead(
    root: FileHandle,
    head: string,
    reclaim: () => Promise<void>,
): Promise<boolean> {
    return use(root, async () => {
        if (!isCheckpointHead(head)) return false;
        const catalog = await CheckpointCatalog.open(root);
        const state = decodeRetention(await catalog.read());
        for (const lane of state.lanes.values()) {
            if (lane.restore?.phase === 'held' && lane.restore.head === head)
                return false;
        }
        await reclaim();
        return true;
    });
}

/** Reclaim one known proof-bound garbage entry, never a pending or verified root. */
export function reclaimRetentionCheckpoint(
    root: FileHandle,
    ref: Ref,
    digest: string,
): Promise<Status> {
    const requested = structuredClone(ref);
    return use(root, async () => {
        const catalog = await CheckpointCatalog.open(root);
        const state = decodeRetention(await catalog.read());
        const entry = state.garbage.find(
            ({ ref }) =>
                ref.lane === requested.lane &&
                ref.sequence === requested.sequence,
        );
        const binding = entry?.publication;
        if (!binding || binding.digest !== digest) return 'conflict';
        const result = transitionRetention(state, {
            kind: 'reclaimed',
            ref: requested,
        });
        if (result.status !== 'applied') return result.status;
        await new CheckpointStage(root).reclaim(digest, binding.payloadBytes);
        await catalog.replace(encodeRetention(result.state));
        return result.status;
    });
}
