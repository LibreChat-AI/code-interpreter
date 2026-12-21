import { lstat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';

import { CheckpointCatalog } from './checkpoint-catalog.js';

export type RestoreJournalState =
    | { phase: 'absent' }
    | { phase: 'rejected' }
    | { phase: 'restored'; target: string };

type Entry =
    | { key: string; phase: 'admitted' | 'reserved' | 'rejected' }
    | { key: string; phase: 'restored'; target: string };

const digest = /^[a-f0-9]{64}$/;

function unavailable(): never {
    throw new Error('Restore journal unavailable or conflicting');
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

function parse(bytes: Buffer, key: string): Entry {
    // The longest v1 record (restored with two SHA-256 digests) is 169 bytes.
    if (bytes.length > 169) unavailable();
    const record: Partial<Entry> | null = JSON.parse(bytes.toString('utf8'));
    if (!record || record.key !== key) unavailable();
    let entry: Entry;
    if (
        record.phase === 'restored' &&
        typeof record.target === 'string' &&
        digest.test(record.target)
    ) {
        entry = { key, phase: record.phase, target: record.target };
    } else if (
        record.phase === 'admitted' ||
        record.phase === 'reserved' ||
        record.phase === 'rejected'
    ) {
        entry = { key, phase: record.phase };
    } else {
        return unavailable();
    }
    // Accept only the exact staged v1 serialization (no unknown or duplicate keys).
    if (!bytes.equals(encode(entry))) unavailable();
    return entry;
}

function encode(entry: Entry): Buffer {
    return Buffer.from(JSON.stringify(entry));
}

/**
 * Internal journal for one source incarnation. The caller holds the same
 * exclusive, non-reentrant reservation across this entire call (including
 * status-driven writes) and supplies a pinned private directory under
 * CheckpointCatalog's filesystem contract. It must not replace or reinitialize
 * the directory or release either lane's fence. The key binds the authorized
 * intent, including the exact source incarnation and deterministic target.
 *
 * Without `create`, reconcile an existing attempt but never start one. With
 * `create`, invoke it only after publishing a new reservation. The callback
 * must reject any existing target or registration (absence of a journal does
 * not prove either is absent) and return a fingerprint only after fully
 * verifying and durably syncing the exact target. A returned `restored` is a
 * record of that commit, not proof of the current target or authority to
 * attach it. `rejected` is terminal and does not authorize cleanup or unfencing.
 */
export async function reconcileRestoreJournal(
    root: FileHandle,
    key: string,
    create?: () => Promise<string>
): Promise<RestoreJournalState> {
    const entry = await readEntry(root, key);
    if (!entry || entry.phase === 'admitted') {
        if (!create) return { phase: 'absent' };
        const reserved = encode({ key, phase: 'reserved' });
        const store = entry
            ? await CheckpointCatalog.open(root)
            : await CheckpointCatalog.initialize(root, reserved);
        if (entry) await store.replace(reserved);
        const target = await create();
        if (typeof target !== 'string' || !digest.test(target)) unavailable();
        await store.replace(encode({ key, phase: 'restored', target }));
        return { phase: 'restored', target };
    }

    if (entry.phase === 'restored')
        return { phase: 'restored', target: entry.target };
    if (entry.phase === 'reserved') {
        const store = await CheckpointCatalog.open(root);
        await store.replace(encode({ key, phase: 'rejected' }));
    }
    return { phase: 'rejected' };
}

/** Claim one exact intent before fencing a destination, without arming materialization. */
export async function admitRestoreJournal(
    root: FileHandle,
    key: string,
    beforeClaim?: () => Promise<void>
): Promise<'absent' | 'admitted' | 'attempted'> {
    const entry = await readEntry(root, key);
    if (entry) return entry.phase === 'admitted' ? 'admitted' : 'attempted';
    if (!beforeClaim) return 'absent';
    await beforeClaim();
    await CheckpointCatalog.initialize(
        root,
        encode({ key, phase: 'admitted' })
    );
    return 'admitted';
}

async function readEntry(
    root: FileHandle,
    key: string
): Promise<Entry | undefined> {
    const uid = process.geteuid?.();
    if (
        process.platform !== 'linux' ||
        uid === undefined ||
        typeof key !== 'string' ||
        !digest.test(key)
    )
        unavailable();
    const info = await root.stat();
    if (
        !info.isDirectory() ||
        info.uid !== uid ||
        (info.mode & 0o7777) !== 0o700
    )
        unavailable();

    const path = `/proc/self/fd/${root.fd}`;
    if (!(await exists(`${path}/catalog`))) {
        // A temp without a publication is ambiguous, not an empty journal.
        if (await exists(`${path}/.catalog.tmp`)) unavailable();
        return;
    }
    const published: { entry?: Entry } = {};
    await CheckpointCatalog.recoverInterruptedReplacement(root, bytes => {
        published.entry = parse(bytes, key);
        return true;
    });
    return published.entry ?? unavailable();
}
