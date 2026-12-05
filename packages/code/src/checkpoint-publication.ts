import { isValidBridgeWorkerId } from './protocol.js';
import { isLane } from './checkpoint-retention.js';
import { validManagedWorktreeCreationLease } from './worktree-baseline.js';

import type { ManagedWorktreeCreationLease } from './worktree-baseline.js';
import type { Ref } from './checkpoint-retention.js';

export type PublicationAttempt = Readonly<{
    workerId: string;
    ref: Ref;
    lease: ManagedWorktreeCreationLease;
    epoch: string;
}>;

export type ProofQuery = Readonly<{
    version: 1;
    workerId: string;
    assignmentId: string;
    originalIncarnationId: string;
    generation: number;
    slot: number;
    epoch: string;
    commitment: string;
}>;

/** Supplied only by the worker, never by an executor or a request body. */
export interface PublicationAuthority {
    /** Read the fresh certificate over the current paired, authenticated bridge connection. */
    readPairedProof(query: ProofQuery, signal: AbortSignal): Promise<unknown>;
    /** Check current enrollment, exact source incarnation, pairing and local commit fence. */
    isCurrent(attempt: PublicationAttempt): boolean;
}

export function proofQuery(
    attempt: PublicationAttempt,
    commitment: string,
): ProofQuery {
    const { workerId, lease, epoch } = attempt;
    return Object.freeze({
        version: 1,
        workerId,
        assignmentId: lease.assignmentId,
        originalIncarnationId: lease.incarnationId,
        generation: lease.generation,
        slot: lease.slot,
        epoch,
        commitment,
    });
}

/** The bridge's proven response excludes workerId; authenticated routing binds it. */
export function exactPairedProof(value: unknown, query: ProofQuery): boolean {
    if (
        value === null ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        Object.keys(value).length !== 9
    )
        return false;
    const { workerId: _worker, ...expected } = query;
    const proof = value as Record<string, unknown>;
    return (
        Object.hasOwn(proof, 'state') &&
        proof.state === 'proven' &&
        Object.hasOwn(proof, 'committedAtMs') &&
        typeof proof.committedAtMs === 'number' &&
        Number.isSafeInteger(proof.committedAtMs) &&
        proof.committedAtMs > 0 &&
        Object.entries(expected).every(
            ([key, field]) => Object.hasOwn(proof, key) && proof[key] === field,
        )
    );
}

/** Exact prefix included in the commitment, not an independently trusted sidecar. */
export function publicationPrefix(attempt: PublicationAttempt): Buffer {
    const { workerId, ref, lease, epoch } = attempt;
    if (
        typeof workerId !== 'string' ||
        !isValidBridgeWorkerId(workerId) ||
        !isLane(ref.lane) ||
        !Number.isSafeInteger(ref.sequence) ||
        ref.sequence < 1 ||
        !validManagedWorktreeCreationLease(lease) ||
        typeof epoch !== 'string' ||
        !/^[1-9][0-9]{0,18}$/.test(epoch)
    )
        throw new Error('Invalid checkpoint publication attempt');
    return Buffer.from(
        JSON.stringify([
            'librechat/checkpoint-publication/v1',
            workerId,
            lease.ownerScope,
            ref.lane,
            ref.sequence,
            lease.assignmentId,
            lease.incarnationId,
            lease.generation,
            lease.slot,
            epoch,
        ]) + '\n',
    );
}
