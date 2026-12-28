import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import {
    copyFile,
    mkdir,
    mkdtemp,
    open,
    readFile,
    readdir,
    rm,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { CheckpointCatalog } from './checkpoint-catalog.js';
import { admitRestoreJournal, reconcileRestoreJournal } from './restore-journal.js';

const skip = process.platform !== 'linux';
const key = 'a'.repeat(64);
const target = 'b'.repeat(64);
const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const reserved = Buffer.from(JSON.stringify({ key, phase: 'reserved' }));
const restored = Buffer.from(
    JSON.stringify({ key, phase: 'restored', target }),
);
const noCreate = async (): Promise<never> => assert.fail('creation replayed');

async function fixture(t: TestContext) {
    const path = await mkdtemp(join(tmpdir(), 'restore-journal-'));
    t.after(() => rm(path, { recursive: true, force: true }));
    const dir = join(path, 'journal');
    await mkdir(dir, { mode: 0o700 });
    const root = await open(dir, flags);
    t.after(() => root.close());
    return { path, dir, root, temp: join(dir, '.catalog.tmp') };
}

for (const point of ['reserved', 'materializing', 'committed']) {
    test(
        `reconciles a worker killed at ${point} without recreating`,
        { skip },
        async t => {
            const { path, dir, root } = await fixture(t);
            const lane = join(path, 'target');
            const result = spawnSync(
                process.execPath,
                [
                    '--input-type=module',
                    '-e',
                    `
                import { open, writeFile } from 'node:fs/promises';
                import { admitRestoreJournal, reconcileRestoreJournal } from ${JSON.stringify(new URL('./restore-journal.js', import.meta.url).href)};
                const [dir, lane, key, target, point] = process.argv.slice(1);
                const root = await open(dir, ${flags});
                const kill = () => process.kill(process.pid, 'SIGKILL');
                await reconcileRestoreJournal(root, key, async () => {
                    if (point === 'reserved') kill();
                    await writeFile(lane, point === 'materializing' ? 'partial' : 'complete', { flag: 'wx', flush: true });
                    if (point === 'materializing') kill();
                    return target;
                });
                if (point === 'committed') kill();
            `,
                    dir,
                    lane,
                    key,
                    target,
                    point,
                ],
                { encoding: 'utf8', timeout: 10_000 },
            );
            assert.ifError(result.error);
            assert.equal(result.signal, 'SIGKILL', result.stderr);
            const expected =
                point === 'committed'
                    ? { phase: 'restored', target }
                    : { phase: 'rejected' };
            assert.deepEqual(
                await reconcileRestoreJournal(root, key),
                expected,
            );
            assert.deepEqual(
                await reconcileRestoreJournal(root, key, noCreate),
                expected,
            );
            await assert.rejects(
                reconcileRestoreJournal(root, 'c'.repeat(64), noCreate),
                /conflicting/,
            );
            if (point === 'reserved') {
                await assert.rejects(readFile(lane), { code: 'ENOENT' });
            } else {
                assert.equal(
                    await readFile(lane, 'utf8'),
                    point === 'committed' ? 'complete' : 'partial',
                );
            }
            assert.deepEqual(await readdir(dir), ['catalog']);
        },
    );
}

test(
    'a complete but unpublished success cannot settle a reservation',
    { skip },
    async t => {
        const { path, root, temp, dir } = await fixture(t);
        await CheckpointCatalog.initialize(root, reserved);
        const staging = join(path, 'staging');
        await mkdir(staging, { mode: 0o700 });
        const handle = await open(staging, flags);
        try {
            await CheckpointCatalog.initialize(handle, restored);
        } finally {
            await handle.close();
        }
        await copyFile(join(staging, 'catalog'), temp);
        assert.deepEqual(await reconcileRestoreJournal(root, key, noCreate), {
            phase: 'rejected',
        });
        const reopened = await open(dir, flags);
        try {
            assert.deepEqual(await reconcileRestoreJournal(reopened, key), {
                phase: 'rejected',
            });
        } finally {
            await reopened.close();
        }
        assert.deepEqual(await readdir(dir), ['catalog']);
    },
);

test(
    'status does not initialize and interrupted initialization remains ambiguous',
    { skip },
    async t => {
        const { root, dir, temp } = await fixture(t);
        assert.deepEqual(await reconcileRestoreJournal(root, key), {
            phase: 'absent',
        });
        assert.deepEqual(await readdir(dir), []);
        await writeFile(temp, reserved, { mode: 0o600 });
        await assert.rejects(reconcileRestoreJournal(root, key), /conflicting/);
        await assert.rejects(
            reconcileRestoreJournal(root, key, noCreate),
            /conflicting/,
        );
        assert.deepEqual(await readFile(temp), reserved);
        assert.deepEqual(await readdir(dir), ['.catalog.tmp']);
    },
);

test(
    'conflicting or invalid publication cannot authorize temp removal',
    { skip },
    async t => {
        const { root, temp } = await fixture(t);
        const store = await CheckpointCatalog.initialize(root, reserved);
        await writeFile(temp, 'staging', { mode: 0o600 });
        await assert.rejects(
            reconcileRestoreJournal(root, target, noCreate),
            /conflicting/,
        );
        assert.equal(await readFile(temp, 'utf8'), 'staging');
        await rm(temp);
        await store.replace(
            Buffer.from(
                `{"key":"${key}","phase":"restored","phase":"reserved"}`,
            ),
        );
        await writeFile(temp, 'staging', { mode: 0o600 });
        await assert.rejects(
            reconcileRestoreJournal(root, key, noCreate),
            /conflicting/,
        );
        assert.equal(await readFile(temp, 'utf8'), 'staging');
    },
);

test('unexpected replacement types block reconciliation', { skip }, async t => {
    const { root, temp, dir } = await fixture(t);
    await CheckpointCatalog.initialize(root, reserved);
    await symlink('catalog', temp);
    await assert.rejects(
        reconcileRestoreJournal(root, key, noCreate),
        /temporary file/,
    );
    assert.deepEqual(
        await readFile(join(dir, 'catalog')),
        await readFile(temp),
    );
});

test(
    'failed terminal directory sync reports no success until reopen confirms it',
    { skip },
    async t => {
        const { root, dir } = await fixture(t);
        await assert.rejects(
            reconcileRestoreJournal(root, key, async () => {
                t.mock.method(root, 'sync', async () => {
                    throw new Error('terminal sync failed');
                });
                return target;
            }),
            /terminal sync failed/,
        );
        const reopened = await open(dir, flags);
        try {
            assert.deepEqual(
                await reconcileRestoreJournal(reopened, key, noCreate),
                { phase: 'restored', target },
            );
        } finally {
            await reopened.close();
        }
    },
);

test(
    'process death after admission allows only the same unstarted attempt',
    { skip },
    async t => {
        const { root, dir } = await fixture(t);
        const result = spawnSync(process.execPath, [
            '--input-type=module',
            '-e',
            `
            import { open } from 'node:fs/promises';
            import { admitRestoreJournal } from ${JSON.stringify(new URL('./restore-journal.js', import.meta.url).href)};
            const root = await open(process.argv[1], ${flags});
            await admitRestoreJournal(root, process.argv[2], async () => {});
            process.kill(process.pid, 'SIGKILL');
        `,
            dir,
            key
        ]);
        assert.equal(result.signal, 'SIGKILL', result.stderr.toString());
        assert.equal(await admitRestoreJournal(root, key), 'admitted');
        assert.deepEqual(await reconcileRestoreJournal(root, key), {
            phase: 'absent'
        });
        await assert.rejects(
            admitRestoreJournal(root, target, noCreate),
            /conflicting/
        );
        assert.deepEqual(
            await reconcileRestoreJournal(root, key, async () => target),
            {
                phase: 'restored',
                target
            }
        );
        assert.deepEqual(await reconcileRestoreJournal(root, key, noCreate), {
            phase: 'restored',
            target
        });
    }
);
