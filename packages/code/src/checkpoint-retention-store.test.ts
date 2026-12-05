import assert from 'node:assert/strict';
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
} from './checkpoint-retention-store.js';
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
    } as const);
const promote = (sequence: number) =>
    ({
        kind: 'promote',
        ref: ref(sequence),
        expectedVerified: sequence === 1 ? null : ref(sequence - 1),
        now: 1,
    } as const);

async function fixture(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'checkpoint-retention-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    // Use real flock without a production grant verifier or mount admission.
    async function lease<T>(
        operation: (root: FileHandle) => Promise<T>
    ): Promise<T> {
        const root = await open(
            dir,
            constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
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
        for (const command of [enroll, reserve(0), promote(1), reserve(1)]) {
            assert.equal(await apply(command), 'applied');
        }
        const before = await lease(readRetentionStore);
        const inode = (await stat(file)).ino;
        assert.equal(await apply(reserve(2)), 'conflict');
        assert.equal((await stat(file)).ino, inode);
        assert.equal(await apply(promote(2)), 'applied');
        assert.notEqual((await stat(file)).ino, inode);
        const after = await lease(readRetentionStore);
        assert.deepEqual(after.lanes.get(lane), {
            sequence: 2,
            pending: null,
            verified: { ref: ref(2), bytes: 4 },
        });
        assert.deepEqual(after.garbage, [{ ref: ref(1), bytes: 4 }]);
        assert.equal(after.bytes, before.bytes);
        assert.equal(after.artifacts, before.artifacts);
        const committed = (await stat(file)).ino;
        assert.equal(await apply(promote(2)), 'already-current');
        assert.equal((await stat(file)).ino, committed);
        assert.deepEqual(await readdir(dir), ['catalog']);
    }
);

test(
    'rejects missing and semantically corrupt catalogs without initializing or replacing them',
    options,
    async t => {
        const { dir, file, lease } = await fixture(t);
        await assert.rejects(
            lease(root => applyRetentionStore(root, enroll)),
            { code: 'ENOENT' }
        );
        assert.deepEqual(await readdir(dir), []);
        await lease(async root => {
            await CheckpointCatalog.initialize(
                root,
                Buffer.from(
                    '{"version":1,"lanes":[],"garbage":[],"artifacts":1,"bytes":1}'
                )
            );
        });
        const bytes = await readFile(file);
        await assert.rejects(
            lease(readRetentionStore),
            /Invalid checkpoint retention payload/
        );
        await assert.rejects(
            lease(root => applyRetentionStore(root, enroll)),
            /Invalid checkpoint retention payload/
        );
        await assert.rejects(lease(initializeRetentionStore), /already exists/);
        assert.deepEqual(await readFile(file), bytes);
        await unlink(file);
        assert.deepEqual(await readdir(dir), []);
    }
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
                /unavailable/
            );
            assert.equal(await first, 'applied');
            assert.equal(
                await applyRetentionStore(root, reserve(0)),
                'applied'
            );
            assert.equal(
                await applyRetentionStore(root, {
                    kind: 'discard',
                    ref: ref(1),
                }),
                'applied'
            );
            const before = await readFile(file);
            await assert.rejects(
                // @ts-expect-error The dark store must not acknowledge reclamation.
                applyRetentionStore(root, { kind: 'reclaimed', ref: ref(1) }),
                /Invalid checkpoint retention store command/
            );
            assert.deepEqual(await readFile(file), before);
            assert.equal((await readRetentionStore(root)).bytes, 4);
        });
    }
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
                /injected directory sync failure/
            );
            await assert.rejects(readRetentionStore(root), /unavailable/);
            assert.equal(calls, 2);
        });
        const state = await lease(readRetentionStore);
        assert.equal(state.lanes.get(lane)?.sequence, 0);
    }
);
