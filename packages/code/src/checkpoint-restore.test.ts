import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
    link,
    mkdir,
    mkdtemp,
    open,
    readFile,
    rm,
    unlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { FileHandle } from 'node:fs/promises';
import type { TestContext } from 'node:test';
import type { RestoreAuthority, RestoreRequest } from './checkpoint-restore.js';

import { tryLockDescriptor } from './process-lock.js';
import { reconcileRestoreJournal } from './restore-journal.js';
import { encodeRestoreCheckpoint } from './checkpoint-restore.js';
import { restoreGit } from './restore-overlay.js';
import { CheckpointCatalog } from './checkpoint-catalog.js';
import { decodeRetention } from './checkpoint-retention-codec.js';
import {
    applyRetentionStore,
    initializeRetentionStore,
    publishRetentionCheckpoint,
    readHeldCheckpoint,
    readRetentionStore,
    reclaimRetentionCheckpoint,
    releaseCheckpointHold,
    stageRetentionPublication,
    withUnheldCheckpointHead,
} from './checkpoint-retention-store.js';

const options = { skip: process.platform !== 'linux', timeout: 15_000 };
const hex = (digit: string) => digit.repeat(64);
const lane = hex('a');
const signal = new AbortController().signal;
const publication = (sequence: number) => ({
    workerId: 'worker',
    ref: { lane, sequence },
    lease: {
        ownerScope: hex('b'),
        assignmentId: `durable-${'a'.repeat(24)}`,
        incarnationId: 'c'.repeat(24),
        generation: 1,
        slot: 0,
    },
    epoch: '1',
});

async function fixture(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'checkpoint-restore-'));
    t.after(() => rm(dir, { force: true, recursive: true }));
    const store = join(dir, 'store');
    const checkout = join(dir, 'checkout');
    const journal = join(dir, 'journal');
    for (const path of [store, checkout, journal])
        await mkdir(path, { mode: 0o700 });
    function git(...args: string[]) {
        return execFileSync('git', ['-C', checkout, ...args], {
            encoding: 'utf8',
        }).trim();
    }
    git('init', '-q');
    git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-qm',
        'checkpoint',
    );
    const head = git('rev-parse', 'HEAD');
    const pin = `refs/librechat/checkpoints/${head}`;
    git('update-ref', pin, head);
    const checkpoint = {
        head,
        staged: [
            {
                path: 'staged.txt',
                mode: '100644' as const,
                bytes: Buffer.from([0, 255]),
            },
        ],
        working: [{ path: 'staged.txt', mode: null }],
    };
    async function lease<T>(
        operation: (root: FileHandle) => Promise<T>,
        path = store,
    ) {
        const root = await open(path);
        try {
            assert.equal(await tryLockDescriptor(root.fd), true);
            return await operation(root);
        } finally {
            await root.close();
        }
    }
    async function stage(
        sequence: number,
        bytes = encodeRestoreCheckpoint(checkpoint),
    ) {
        const result = await lease(root =>
            stageRetentionPublication(
                root,
                publication(sequence),
                bytes,
                Date.now() + 60_000,
            ),
        );
        assert.equal(result.status, 'applied');
        assert.ok(result.commitment);
        return result.commitment;
    }
    function publish(sequence: number, digest: string) {
        const attempt = publication(sequence);
        return lease(root =>
            publishRetentionCheckpoint(
                root,
                attempt,
                digest,
                sequence === 1 ? null : publication(sequence - 1).ref,
                {
                    isCurrent: () => true,
                    readPairedProof: async ({
                        workerId: _worker,
                        ...query
                    }) => ({ ...query, state: 'proven', committedAtMs: 1 }),
                },
            ),
        );
    }
    await lease(initializeRetentionStore);
    assert.equal(
        await lease(root =>
            applyRetentionStore(root, { kind: 'enroll', lane }),
        ),
        'applied',
    );
    const digest = await stage(1);
    assert.equal(await publish(1, digest), 'applied');
    const request = {
        publication: publication(1),
        digest,
        restoreId: hex('d'),
        destinationReservation: hex('e'),
    };
    const authority: RestoreAuthority = {
        isCurrent: () => true,
        git: restoreGit(checkout),
    };
    const read = (
        input = request,
        mode: 'start' | 'status' = 'start',
        auth = authority,
    ) => lease(root => readHeldCheckpoint(root, input, mode, auth, signal));
    return {
        authority,
        checkout,
        checkpoint,
        git,
        head,
        journal,
        lease,
        pin,
        publish,
        read,
        request,
        stage,
        store,
    };
}

for (const point of ['held', 'reserved', 'settled']) {
    test(
        `SIGKILL after ${point} preserves exact bytes and HEAD until durable release`,
        options,
        async t => {
            const f = await fixture(t);
            const second = await f.stage(2);
            assert.equal(await f.read(f.request, 'status'), undefined);
            const command = `
            import assert from 'node:assert/strict';
            import { open } from 'node:fs/promises';
            import { readHeldCheckpoint } from ${JSON.stringify(
                new URL('./checkpoint-retention-store.js', import.meta.url)
                    .href,
            )};
            import { restoreGit } from ${JSON.stringify(
                new URL('./restore-overlay.js', import.meta.url).href,
            )};
            import { reconcileRestoreJournal } from ${JSON.stringify(
                new URL('./restore-journal.js', import.meta.url).href,
            )};
            import { tryLockDescriptor } from ${JSON.stringify(
                new URL('./process-lock.js', import.meta.url).href,
            )};
            const [store, checkout, journal, raw, point] = process.argv.slice(1);
            const request = JSON.parse(raw);
            const signal = new AbortController().signal;
            const root = await open(store);
            assert.equal(await tryLockDescriptor(root.fd), true);
            assert.ok(await readHeldCheckpoint(root, request, 'start', { isCurrent: () => true, git: restoreGit(checkout) }, signal));
            await root.close();
            const kill = () => process.kill(process.pid, 'SIGKILL');
            if (point !== 'held') {
                const target = await open(journal);
                assert.equal(await tryLockDescriptor(target.fd), true);
                await reconcileRestoreJournal(target, request.destinationReservation, async () => {
                    if (point === 'reserved') kill();
                    return 'f'.repeat(64);
                });
            }
            kill();
        `;
            const child = spawnSync(
                process.execPath,
                [
                    '--input-type=module',
                    '-e',
                    command,
                    f.store,
                    f.checkout,
                    f.journal,
                    JSON.stringify(f.request),
                    point,
                ],
                { encoding: 'utf8', timeout: 8000 },
            );
            assert.ifError(child.error);
            assert.equal(child.signal, 'SIGKILL', child.stderr);
            const before = await f.lease(readRetentionStore);
            assert.equal(await f.publish(2, second), 'conflict');
            assert.equal(
                await f.lease(root =>
                    reclaimRetentionCheckpoint(
                        root,
                        f.request.publication.ref,
                        f.request.digest,
                    ),
                ),
                'conflict',
            );
            assert.equal(
                await f.lease(root =>
                    withUnheldCheckpointHead(root, f.head, async () =>
                        assert.fail('HEAD reclaimed'),
                    ),
                ),
                false,
            );
            assert.deepEqual(await f.lease(readRetentionStore), before);
            assert.deepEqual(await f.read(f.request, 'status'), {
                selector: { sequence: 1, digest: f.request.digest },
                checkpoint: f.checkpoint,
            });
            const key = f.request.destinationReservation;
            const journal = await f.lease(
                root => reconcileRestoreJournal(root, key),
                f.journal,
            );
            assert.equal(
                journal.phase,
                point === 'held'
                    ? 'absent'
                    : point === 'reserved'
                    ? 'rejected'
                    : 'restored',
            );
            const release = (canReleaseRestored: () => Promise<boolean>) =>
                f.lease(
                    journal =>
                        f.lease(root =>
                            releaseCheckpointHold(
                                root,
                                f.request,
                                journal,
                                { ...f.authority, canReleaseRestored },
                                signal,
                            ),
                        ),
                    f.journal,
                );
            // An absent journal or a restored receipt without verification cannot unpin.
            const released = await release(async () => false);
            assert.equal(released, journal.phase === 'rejected');
            if (!released) return;
            assert.equal(
                await release(async () => assert.fail('terminal proof reread')),
                true,
            );
            assert.equal(await f.read(), undefined);
            assert.equal(await f.publish(2, second), 'applied');
            const reclaim = () =>
                f.lease(root =>
                    reclaimRetentionCheckpoint(
                        root,
                        f.request.publication.ref,
                        f.request.digest,
                    ),
                );
            assert.equal(await reclaim(), 'applied');
            assert.equal(await reclaim(), 'conflict');
            await assert.rejects(readFile(join(f.store, f.request.digest)), {
                code: 'ENOENT',
            });
            assert.equal(
                (await f.lease(readRetentionStore)).artifacts,
                before.artifacts - 1,
            );
        },
    );
}

test(
    'exact reader denies pending, foreign, released and cross-wired bindings',
    options,
    async t => {
        const f = await fixture(t);
        const { request } = f;
        const pending = await f.stage(2);
        assert.equal(
            await f.read({
                ...request,
                publication: publication(2),
                digest: pending,
            }),
            undefined,
        );
        assert.equal(await f.read({ ...request, digest: pending }), undefined);
        const wrongIncarnation = {
            ...request,
            publication: {
                ...request.publication,
                lease: {
                    ...request.publication.lease,
                    incarnationId: 'd'.repeat(24),
                },
            },
        };
        assert.equal(await f.read(wrongIncarnation), undefined);
        assert.equal(
            (await f.lease(readRetentionStore)).lanes.get(lane)?.restore,
            undefined,
        );
        assert.ok(await f.read());
        const wrong: RestoreRequest[] = [
            wrongIncarnation,
            { ...request, restoreId: hex('1') },
            { ...request, destinationReservation: hex('2') },
            {
                ...request,
                publication: { ...request.publication, workerId: 'other' },
            },
            {
                ...request,
                publication: {
                    ...request.publication,
                    lease: {
                        ...request.publication.lease,
                        ownerScope: hex('3'),
                    },
                },
            },
        ];
        for (const input of wrong) assert.equal(await f.read(input), undefined);
        assert.equal(
            await f.read(request, 'status', {
                ...f.authority,
                isCurrent: () => false,
            }),
            undefined,
        );
        const aborted = AbortSignal.abort();
        assert.equal(
            await f.lease(root =>
                readHeldCheckpoint(
                    root,
                    request,
                    'status',
                    f.authority,
                    aborted,
                ),
            ),
            undefined,
        );
        assert.equal(
            await f.lease(
                journal =>
                    f.lease(root =>
                        releaseCheckpointHold(
                            root,
                            wrong[1],
                            journal,
                            {
                                ...f.authority,
                                canReleaseRestored: async () =>
                                    assert.fail('foreign terminal query'),
                            },
                            signal,
                        ),
                    ),
                f.journal,
            ),
            false,
        );
    },
);

test(
    'missing Git pin, corrupt bytes, and ambiguous replacement never return payload',
    options,
    async t => {
        const f = await fixture(t);
        f.git('update-ref', '-d', f.pin);
        await assert.rejects(f.read());
        f.git('update-ref', f.pin, f.head);
        const file = join(f.store, f.request.digest);
        const alias = join(f.store, 'alias');
        const bytes = await readFile(file);
        await link(file, alias);
        await assert.rejects(f.read());
        await unlink(alias);
        await writeFile(file, bytes.subarray(0, -1));
        await assert.rejects(f.read());
        await writeFile(file, bytes);
        assert.equal(
            (await f.lease(readRetentionStore)).lanes.get(lane)?.restore,
            undefined,
        );

        await writeFile(join(f.store, '.catalog.tmp'), '', { mode: 0o600 });
        await assert.rejects(f.read(), { code: 'EEXIST' });
        assert.equal(await f.read(f.request, 'status'), undefined);
        assert.equal(
            await f.lease(root =>
                CheckpointCatalog.recoverInterruptedReplacement(root, bytes =>
                    Boolean(decodeRetention(bytes)),
                ),
            ),
            true,
        );
        assert.ok(await f.read());
    },
);

test(
    'a synced-on-reopen hold survives a failed directory sync without disclosure',
    options,
    async t => {
        const f = await fixture(t);
        await f.lease(async root => {
            const sync = root.sync.bind(root);
            let calls = 0;
            root.sync = async () => {
                if (++calls === 2)
                    throw new Error('injected hold sync failure');
                await sync();
            };
            await assert.rejects(
                readHeldCheckpoint(
                    root,
                    f.request,
                    'start',
                    f.authority,
                    signal,
                ),
                /hold sync failure/,
            );
            await assert.rejects(readRetentionStore(root), /store unavailable/);
        });
        assert.equal(
            (await f.lease(readRetentionStore)).lanes.get(lane)?.restore?.phase,
            'held',
        );
        assert.ok(await f.read(f.request, 'status'));
    },
);

test(
    'reclamation is fenced while a live consumer holds the artifact',
    options,
    async t => {
        const f = await fixture(t);
        const second = await f.stage(2);
        const held = await f.read();
        assert.ok(held);
        const child = spawnSync(
            process.execPath,
            [
                '--input-type=module',
                '-e',
                `
        import assert from 'node:assert/strict';
        import { open } from 'node:fs/promises';
        import { tryLockDescriptor } from ${JSON.stringify(
            new URL('./process-lock.js', import.meta.url).href,
        )};
        import { reclaimRetentionCheckpoint, withUnheldCheckpointHead } from ${JSON.stringify(
            new URL('./checkpoint-retention-store.js', import.meta.url).href,
        )};
        const [store, raw, head] = process.argv.slice(1);
        const request = JSON.parse(raw);
        const root = await open(store);
        assert.equal(await tryLockDescriptor(root.fd), true);
        assert.equal(await reclaimRetentionCheckpoint(root, request.publication.ref, request.digest), 'conflict');
        assert.equal(await withUnheldCheckpointHead(root, head, async () => assert.fail('reclaimed live HEAD')), false);
        await root.close();
    `,
                f.store,
                JSON.stringify(f.request),
                f.head,
            ],
            { encoding: 'utf8', timeout: 8000 },
        );
        assert.ifError(child.error);
        assert.equal(child.status, 0, child.stderr);
        assert.equal(await f.publish(2, second), 'conflict');
        assert.deepEqual(held.checkpoint, f.checkpoint);
    },
);
