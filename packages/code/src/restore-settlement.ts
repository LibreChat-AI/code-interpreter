import type { FileHandle } from 'node:fs/promises';

import { reconcileRestoreJournal } from './restore-journal.js';

export type RestoreSettlement =
    | { state: 'not_started' }
    | { state: 'rejected' }
    | { state: 'settled' };

type Prepare = () => Promise<() => Promise<string>>;

/** All calls (including verification) run under the parent's exclusive reservation. */
export async function settleRestore(
    journal: FileHandle,
    key: string,
    assertAbsent: () => Promise<void>,
    prepare?: Prepare
): Promise<RestoreSettlement> {
    const existing = await reconcileRestoreJournal(journal, key);
    if (existing.phase === 'restored') return { state: 'settled' };
    if (existing.phase === 'rejected') return { state: 'rejected' };
    await assertAbsent();
    if (!prepare) return { state: 'not_started' };

    // Preflight errors need not consume the attempt. Only the materializer runs
    // after durable reservation publication; it must recheck target absence.
    const create = await prepare();
    const terminal = await reconcileRestoreJournal(journal, key, async () => {
        await assertAbsent();
        return create();
    });
    if (terminal.phase === 'restored') return { state: 'settled' };
    if (terminal.phase === 'rejected') return { state: 'rejected' };
    throw new Error('Restore settlement missing after start');
}

export async function verifySettledRestore<T>(
    journal: FileHandle,
    key: string,
    verify: (fingerprint: string) => Promise<T>
): Promise<T> {
    const terminal = await reconcileRestoreJournal(journal, key);
    if (terminal.phase !== 'restored') {
        throw new Error('Restore has no committed target');
    }
    return verify(terminal.target);
}
