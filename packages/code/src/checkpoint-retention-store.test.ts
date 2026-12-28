import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import {
    mkdtemp,
    open,
    readFile,
    readdir,
    rm,
    stat,
    unlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { FileHandle } from 'node:fs/promises';

import {
    applyRetentionStore,
    initializeRetentionStore,
    readRetentionStore,
    publishRetentionCheckpoint,
    stageRetentionPublication,
} from './checkpoint-retention-store.js';
import { publicationPrefix } from './checkpoint-publication.js';
import { CheckpointStage } from './checkpoint-stage.js';
import type {
    ProofQuery,
    PublicationAttempt,
    PublicationAuthority,
} from './checkpoint-publication.js';
import { emptyRetention } from './checkpoint-retention.js';
import { CheckpointCatalog } from './checkpoint-catalog.js';
import { tryLockDescriptor } from './process-lock.js';

const options = { skip: process.platform !== 'linux' };
const lane = 'a'.repeat(64);
const ref = (sequence: number) => ({ lane, sequence });
const enroll = { kind: 'enroll', lane } as const;
const reserve = (expectedSequence: number) =>
    ({
        kind: 'reserve',
        lane,
        expectedSequence,
        bytes: 4,
        now: 0,
        expiresAt: 10,
    }) as const;
const attempt = (sequence: number): PublicationAttempt => ({
    workerId: 'worker',
    ref: ref(sequence),
    lease: {
        ownerScope: 'b'.repeat(64),
        assignmentId: `durable-${String(sequence).padStart(24, '0')}`,
        incarnationId: 'c'.repeat(24),
        generation: sequence,
        slot: 0,
    },
    epoch: String(sequence),
});
const proof = ({ workerId: _worker, ...query }: ProofQuery) => ({
    ...query,
    state: 'proven',
    committedAtMs: 1,
});
const authority: PublicationAuthority = {
    readPairedProof: async query => proof(query),
    isCurrent: () => true,
};
const payload = Buffer.from('pinned HEAD and captured bytes');

async function stage(root: FileHandle, sequence: number) {
    const result = await stageRetentionPublication(
        root,
        attempt(sequence),
        payload,
        Date.now() + 60_000,
    );
    assert.equal(result.status, 'applied');
    assert.ok(result.commitment);
    return result.commitment;
}

async function fixture(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'checkpoint-retention-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    // Use real flock without a production grant verifier or mount admission.
    async function lease<T>(
        operation: (root: FileHandle) => Promise<T>,
    ): Promise<T> {
        const root = await open(
            dir,
            constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        try {
            assert.equal(await tryLockDescriptor(root.fd), true);
            return await operation(root);
        } finally {
            await root.close();
        }
    }
    return { dir, file: join(dir, 'catalog'), lease };
}

test(
    'reopens durable metadata and atomically replaces the verified pointer and garbage root',
    options,
    async t => {
        const { dir, file, lease } = await fixture(t);
        const apply = (command: Parameters<typeof applyRetentionStore>[1]) =>
            lease(root => applyRetentionStore(root, command));
        await lease(initializeRetentionStore);
        assert.deepEqual(await lease(readRetentionStore), emptyRetention());
        assert.equal(await apply(enroll), 'applied');
        const first = await lease(root => stage(root, 1));
        const secondAttempt = attempt(2);
        assert.equal(
            await lease(root =>
                publishRetentionCheckpoint(
                    root,
                    attempt(1),
                    first,
                    null,
                    authority,
                ),
            ),
            'applied',
        );
        const second = await lease(root => stage(root, 2));
        const before = await lease(readRetentionStore);
        const inode = (await stat(file)).ino;
        assert.equal(await apply(reserve(2)), 'conflict');
        assert.equal((await stat(file)).ino, inode);
        assert.equal(
            await lease(root =>
                publishRetentionCheckpoint(
                    root,
                    secondAttempt,
                    second,
                    ref(1),
                    authority,
                ),
            ),
            'applied',
        );
        assert.notEqual((await stat(file)).ino, inode);
        const after = await lease(readRetentionStore);
        const binding = (sequence: number, digest: string) => {
            const payloadBytes =
                publicationPrefix(attempt(sequence)).length + payload.length;
            return {
                ref: ref(sequence),
                bytes: payloadBytes + 32,
                publication: {
                    workerId: 'worker',
                    ownerScope: attempt(sequence).lease.ownerScope,
                    digest,
                    payloadBytes,
                },
            };
        };
        assert.deepEqual(after.lanes.get(lane), {
            sequence: 2,
            pending: null,
            verified: binding(2, second),
        });
        assert.deepEqual(after.garbage, [binding(1, first)]);
        assert.equal(after.bytes, before.bytes);
        assert.equal(after.artifacts, before.artifacts);
        const committed = (await stat(file)).ino;
        assert.equal(
            await lease(root =>
                publishRetentionCheckpoint(
                    root,
                    secondAttempt,
                    second,
                    ref(1),
                    authority,
                ),
            ),
            'conflict',
        );
        assert.equal((await stat(file)).ino, committed);
        assert.deepEqual(
            await lease(root => new CheckpointStage(root).read(second)),
            Buffer.concat([publicationPrefix(secondAttempt), payload]),
        );
    },
);

test(
    'rejects missing and semantically corrupt catalogs without initializing or replacing them',
    options,
    async t => {
        const { dir, file, lease } = await fixture(t);
        await assert.rejects(
            lease(root => applyRetentionStore(root, enroll)),
            { code: 'ENOENT' },
        );
        assert.deepEqual(await readdir(dir), []);
        await lease(async root => {
            await CheckpointCatalog.initialize(
                root,
                Buffer.from(
                    '{"version":1,"lanes":[],"garbage":[],"artifacts":1,"bytes":1}',
                ),
            );
        });
        const bytes = await readFile(file);
        await assert.rejects(
            lease(readRetentionStore),
            /Invalid checkpoint retention payload/,
        );
        await assert.rejects(
            lease(root => applyRetentionStore(root, enroll)),
            /Invalid checkpoint retention payload/,
        );
        await assert.rejects(lease(initializeRetentionStore), /already exists/);
        assert.deepEqual(await readFile(file), bytes);
        await unlink(file);
        assert.deepEqual(await readdir(dir), []);
    },
);

test(
    'rejects concurrent work on the same leased handle and refuses charge release',
    options,
    async t => {
        const { file, lease } = await fixture(t);
        await lease(async root => {
            await initializeRetentionStore(root);
            const first = applyRetentionStore(root, enroll);
            await assert.rejects(
                applyRetentionStore(root, enroll),
                /unavailable/,
            );
            assert.equal(await first, 'applied');
            assert.equal(
                await applyRetentionStore(root, reserve(0)),
                'applied',
            );
            assert.equal(
                await applyRetentionStore(root, {
                    kind: 'discard',
                    ref: ref(1),
                }),
                'applied',
            );
            const before = await readFile(file);
            await assert.rejects(
                // @ts-expect-error The dark store must not acknowledge reclamation.
                applyRetentionStore(root, { kind: 'reclaimed', ref: ref(1) }),
                /Invalid checkpoint retention store command/,
            );
            assert.deepEqual(await readFile(file), before);
            assert.equal((await readRetentionStore(root)).bytes, 4);
        });
    },
);

test(
    'does not acknowledge ambiguous replacement and requires a fresh lease for reopen',
    options,
    async t => {
        const { lease } = await fixture(t);
        await lease(initializeRetentionStore);
        await lease(async root => {
            const sync = root.sync.bind(root);
            let calls = 0;
            t.mock.method(root, 'sync', async () => {
                if (++calls === 2)
                    throw new Error('injected directory sync failure');
                await sync();
            });
            await assert.rejects(
                applyRetentionStore(root, enroll),
                /injected directory sync failure/,
            );
            await assert.rejects(readRetentionStore(root), /unavailable/);
            assert.equal(calls, 2);
        });
        const state = await lease(readRetentionStore);
        assert.equal(state.lanes.get(lane)?.sequence, 0);
    },
);

test(
    'rejects mismatched proof, stage and source scope without publishing',
    options,
    async t => {
        const { lease, file, dir } = await fixture(t);
        await lease(initializeRetentionStore);
        await lease(root => applyRetentionStore(root, enroll));
        const digest = await lease(root => stage(root, 1));
        const requested = attempt(1);
        const crosswired = await lease(root =>
            new CheckpointStage(root).stage(
                Buffer.concat([
                    publicationPrefix(requested),
                    Buffer.alloc(payload.length, 1),
                ]),
            ),
        );
        const publish = (
            overrides: Partial<PublicationAuthority> = {},
            input = requested,
            commitment = digest,
        ) =>
            lease(root =>
                publishRetentionCheckpoint(root, input, commitment, null, {
                    ...authority,
                    ...overrides,
                }),
            );
        const before = await readFile(file);
        for (const wrong of [
            { ...requested, workerId: 'other' },
            {
                ...requested,
                lease: { ...requested.lease, ownerScope: 'd'.repeat(64) },
            },
            { ...requested, ref: { lane: 'd'.repeat(64), sequence: 1 } },
            { ...requested, ref: ref(2) },
            {
                ...requested,
                lease: { ...requested.lease, incarnationId: 'd'.repeat(24) },
            },
        ]) {
            assert.notEqual(
                await publish(
                    {
                        readPairedProof: async () =>
                            assert.fail('unexpected proof read'),
                    },
                    wrong,
                ),
                'applied',
            );
        }
        assert.equal(
            await publish(
                {
                    readPairedProof: async () =>
                        assert.fail('unexpected proof read'),
                },
                requested,
                crosswired,
            ),
            'conflict',
        );
        for (const mismatch of [
            { version: 2 },
            { assignmentId: 'other' },
            { originalIncarnationId: 'other' },
            { epoch: '2' },
            { slot: 1 },
            { generation: 2 },
            { commitment: crosswired },
            { committedAtMs: 0 },
            { extra: true },
        ]) {
            assert.equal(
                await publish({
                    readPairedProof: async query => ({
                        ...proof(query),
                        ...mismatch,
                    }),
                }),
                'unavailable',
            );
        }
        for (const response of [
            { state: 'pending' },
            { state: 'unavailable' },
            { version: 1, epoch: '1' },
        ]) {
            assert.equal(
                await publish({ readPairedProof: async () => response }),
                'unavailable',
            );
        }
        let current = true;
        assert.equal(
            await publish({
                readPairedProof: async query => {
                    current = false;
                    return proof(query);
                },
                isCurrent: () => current,
            }),
            'unavailable',
        );
        await assert.rejects(
            lease(root =>
                applyRetentionStore(root, {
                    // @ts-expect-error Raw promotion must not cross the catalog adapter.
                    kind: 'promote',
                    ref: ref(1),
                    expectedVerified: null,
                    now: 1,
                }),
            ),
            /Invalid checkpoint retention store command/,
        );
        assert.deepEqual(await readFile(file), before);
        await unlink(join(dir, digest));
        await assert.rejects(
            publish({
                readPairedProof: async () =>
                    assert.fail('unexpected proof read'),
            }),
            { code: 'ENOENT' },
        );
        assert.deepEqual(await readFile(file), before);
    },
);

for (const point of ['before-publish', 'after-publish']) {
    test(
        `retains exactly the staged HEAD and bytes after SIGKILL ${point}`,
        options,
        async t => {
            const { dir, lease } = await fixture(t);
            await lease(initializeRetentionStore);
            await lease(root => applyRetentionStore(root, enroll));
            const input = attempt(1);
            const captured = Buffer.from(
                JSON.stringify({
                    head: 'a'.repeat(40),
                    staged: 'index',
                    working: 'worktree',
                }),
            );
            const child = spawnSync(
                process.execPath,
                [
                    '--input-type=module',
                    '-e',
                    `
            import assert from 'node:assert/strict';
            import { open } from 'node:fs/promises';
            import { stageRetentionPublication, publishRetentionCheckpoint } from ${JSON.stringify(new URL('./checkpoint-retention-store.js', import.meta.url).href)};
            import { tryLockDescriptor } from ${JSON.stringify(new URL('./process-lock.js', import.meta.url).href)};
            const [dir, input, captured, point] = process.argv.slice(1);
            const root = await open(dir);
            assert.equal(await tryLockDescriptor(root.fd), true);
            const attempt = JSON.parse(input);
            const { status, commitment } = await stageRetentionPublication(root, attempt, Buffer.from(captured), Date.now() + 60_000);
            assert.equal(status, 'applied');
            if (point === 'after-publish') {
                assert.equal(await publishRetentionCheckpoint(root, attempt, commitment, null, {
                    isCurrent: () => true,
                    readPairedProof: async ({ workerId, ...query }) => ({ ...query, state: 'proven', committedAtMs: 1 }),
                }), 'applied');
            }
            process.kill(process.pid, 'SIGKILL');
        `,
                    dir,
                    JSON.stringify(input),
                    captured.toString(),
                    point,
                ],
                { encoding: 'utf8', timeout: 10_000 },
            );
            assert.ifError(child.error);
            assert.equal(child.signal, 'SIGKILL', child.stderr);
            const lane = (await lease(readRetentionStore)).lanes.get(
                input.ref.lane,
            );
            const verified = point === 'after-publish';
            assert.equal(Boolean(lane?.verified), verified);
            assert.equal(Boolean(lane?.pending), !verified);
            const binding = (verified ? lane?.verified : lane?.pending)
                ?.publication;
            assert.ok(binding);
            const bytes = await lease(root =>
                new CheckpointStage(root).read(
                    binding.digest,
                    binding.payloadBytes,
                ),
            );
            assert.deepEqual(
                bytes,
                Buffer.concat([publicationPrefix(input), captured]),
            );
        },
    );
}

test(
    'an ambiguous publication sync cannot report success or reuse the lease',
    options,
    async t => {
        const { lease } = await fixture(t);
        await lease(initializeRetentionStore);
        await lease(root => applyRetentionStore(root, enroll));
        const digest = await lease(root => stage(root, 1));
        await lease(async root => {
            const sync = root.sync.bind(root);
            let calls = 0;
            t.mock.method(root, 'sync', async () => {
                if (++calls === 2)
                    throw new Error('injected publication sync failure');
                await sync();
            });
            await assert.rejects(
                publishRetentionCheckpoint(
                    root,
                    attempt(1),
                    digest,
                    null,
                    authority,
                ),
                /injected publication sync failure/,
            );
            await assert.rejects(readRetentionStore(root), /unavailable/);
        });
        const verified = (await lease(readRetentionStore)).lanes.get(
            lane,
        )?.verified;
        assert.equal(verified?.publication?.digest, digest);
    },
);
