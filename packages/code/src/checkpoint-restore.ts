import { createHash } from 'node:crypto';

import type { PublicationAttempt } from './checkpoint-publication.js';
import type {
    CheckpointGit,
    WorktreeCheckpoint,
} from './worktree-checkpoint.js';

import { publicationPrefix } from './checkpoint-publication.js';
import { isCheckpointHead, isLane } from './checkpoint-retention.js';
import { maxStagePayloadBytes } from './checkpoint-stage.js';
import { restoreData } from './restore-overlay.js';

export type RestoreRequest = Readonly<{
    publication: PublicationAttempt;
    digest: string;
    restoreId: string;
    /** Exact journal key of the independently fenced deterministic destination. */
    destinationReservation: string;
}>;

/** Trusted worker code only. None of these checks can be supplied by a peer. */
export interface RestoreAuthority {
    /** Check paired support, current worker/owner/source and the exact durable destination fence. */
    isCurrent(request: RestoreRequest): boolean;
    /** Confined Git reader for the admitted source's shared Git directory, not a peer-supplied path. */
    git: CheckpointGit;
}

export interface RestoreReleaseAuthority
    extends Pick<RestoreAuthority, 'isCurrent'> {
    /**
     * Verify the exact target has a durable decision ending its need for these
     * bytes. Read durable evidence only; do not reenter the holding store lease.
     * The journal fingerprint alone is not a verification or attach decision.
     */
    canReleaseRestored(
        request: RestoreRequest,
        target: string,
        signal: AbortSignal,
    ): Promise<boolean>;
}

export function restoreBinding(request: RestoreRequest) {
    const { digest, restoreId, destinationReservation } = request;
    if (![digest, restoreId, destinationReservation].every(isLane))
        throw new Error('Invalid retained restore request');
    const prefix = publicationPrefix(request.publication);
    const key = createHash('sha256')
        .update('librechat/checkpoint-restore/v1\0')
        .update(prefix)
        .update(digest)
        .update(restoreId)
        .update(destinationReservation)
        .digest('hex');
    return { prefix, key };
}

/** Wire format staged inside the existing proof-bound publication envelope. */
export function encodeRestoreCheckpoint(
    checkpoint: WorktreeCheckpoint,
): Buffer {
    const data = restoreData(checkpoint);
    const layer = (changes: WorktreeCheckpoint['staged']) =>
        changes.map(change =>
            change.mode === null
                ? [change.path, null]
                : [change.path, change.mode, change.bytes.toString('base64')],
        );
    return Buffer.from(
        JSON.stringify([
            'librechat/worktree-checkpoint/v1',
            data.head,
            layer(data.staged),
            layer(data.working),
        ]),
    );
}

export function decodeRestoreCheckpoint(bytes: Buffer): WorktreeCheckpoint {
    const invalid = (): never => {
        throw new Error('Invalid retained restore payload');
    };
    if (!bytes.length || bytes.length > maxStagePayloadBytes) invalid();
    let value: unknown;
    try {
        value = JSON.parse(
            new TextDecoder('utf-8', { fatal: true }).decode(bytes),
        );
    } catch {
        return invalid();
    }
    if (
        !Array.isArray(value) ||
        value.length !== 4 ||
        value[0] !== 'librechat/worktree-checkpoint/v1' ||
        !isCheckpointHead(value[1])
    )
        return invalid();
    let budget = 8 * 1024 * 1024;
    const layer = (items: unknown): WorktreeCheckpoint['staged'] => {
        if (!Array.isArray(items) || items.length > 4096) return invalid();
        return items.map(item => {
            if (!Array.isArray(item) || typeof item[0] !== 'string')
                return invalid();
            const [path, mode, encoded] = item;
            if (item.length === 2 && mode === null) return { path, mode };
            if (
                item.length !== 3 ||
                (mode !== '100644' && mode !== '100755') ||
                typeof encoded !== 'string' ||
                encoded.length >
                    Math.ceil(Math.min(budget, 2 * 1024 * 1024) / 3) * 4
            )
                return invalid();
            const bytes = Buffer.from(encoded, 'base64');
            budget -= bytes.length;
            if (budget < 0 || bytes.toString('base64') !== encoded)
                return invalid();
            return { path, mode, bytes };
        });
    };
    return restoreData({
        head: value[1],
        staged: layer(value[2]),
        working: layer(value[3]),
    });
}
