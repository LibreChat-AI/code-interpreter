import type { FileHandle } from 'node:fs/promises';
import type {
    PublicationAttempt,
    PublicationAuthority,
} from './checkpoint-publication.js';
import type { Ref } from './checkpoint-retention.js';

import {
    decodeRetention,
    encodeRetention,
} from './checkpoint-retention-codec.js';
import {
    emptyRetention,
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
