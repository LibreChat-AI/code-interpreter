import type { FileHandle } from 'node:fs/promises';

import {
    decodeRetention,
    encodeRetention,
} from './checkpoint-retention-codec.js';
import { emptyRetention, transitionRetention } from './checkpoint-retention.js';
import { CheckpointCatalog } from './checkpoint-catalog.js';

type Command = Exclude<
    Parameters<typeof transitionRetention>[1],
    { kind: 'reclaimed' }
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
    operation: () => Promise<T>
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
            encodeRetention(emptyRetention())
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
 * Dark bookkeeping only. Live authority, durable bytes and fresh proof must
 * be joined under the commit fence before wiring promotion into the runtime.
 * The input is a trusted internal command; no operation releases charges.
 */
export async function applyRetentionStore(
    root: FileHandle,
    command: Command
): Promise<Status> {
    const requested = structuredClone(command);
    switch (requested.kind) {
        case 'enroll':
        case 'reserve':
        case 'promote':
        case 'discard':
            break;
        default:
            throw new Error('Invalid checkpoint retention store command');
    }
    return use(root, async () => {
        const catalog = await CheckpointCatalog.open(root);
        const result = transitionRetention(
            decodeRetention(await catalog.read()),
            requested
        );
        if (result.status === 'applied')
            await catalog.replace(encodeRetention(result.state));
        return result.status;
    });
}
