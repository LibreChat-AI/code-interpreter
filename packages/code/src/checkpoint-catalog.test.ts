import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import {
    chmod,
    link,
    lstat,
    mkdir,
    mkdtemp,
    open,
    readdir,
    rename,
    rm,
    stat,
    symlink,
    truncate,
    unlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { CheckpointCatalog } from './checkpoint-catalog.js';

const skip = process.platform !== 'linux';
const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const old = Buffer.from('old');
const next = Buffer.from('new');
const ceiling = 1024 * 1024;

async function fixture(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'checkpoint-catalog-'));
    const path = join(dir, 'catalog-dir');
    await mkdir(path, { mode: 0o700 });
    const root = await open(path, flags);
    t.after(async () => {
        await root.close();
        await rm(dir, { recursive: true, force: true });
    });
    return { dir, path, root, file: join(path, 'catalog') };
}

test(
    'initialization is explicit, replacement changes inode, and reopened bytes are isolated',
    { skip },
    async t => {
        const { root, file, path } = await fixture(t);
        await assert.rejects(CheckpointCatalog.open(root), { code: 'ENOENT' });
        const store = await CheckpointCatalog.initialize(root, old);
        await assert.rejects(
            CheckpointCatalog.initialize(root, next),
            /already exists/
        );
        const prior = await stat(file);
        assert.equal(prior.mode & 0o7777, 0o600);
        assert.equal(prior.nlink, 1);
        assert.deepEqual(await store.read(), old);
        const input = Buffer.from(next);
        const replacement = store.replace(input);
        input.fill(0);
        await assert.rejects(store.read(), /unavailable/);
        await replacement;
        assert.notEqual((await stat(file)).ino, prior.ino);
        const reopened = await CheckpointCatalog.open(root);
        (await reopened.read()).fill(0);
        assert.deepEqual(await reopened.read(), next);
        assert.deepEqual(await readdir(path), ['catalog']);
    }
);

test(
    'bounds the complete on-disk record to 1 MiB, and rejects invalid input without writing',
    { skip },
    async t => {
        const { root, file } = await fixture(t);
        await assert.rejects(
            CheckpointCatalog.initialize(root, Buffer.alloc(0)),
            /payload size/
        );
        const store = await CheckpointCatalog.initialize(root, old);
        const header = (await stat(file)).size - old.length;
        const payload = Buffer.alloc(ceiling - header, 42);
        await assert.rejects(
            store.replace(Buffer.alloc(payload.length + 1)),
            /payload size/
        );
        assert.deepEqual(await store.read(), old);
        await store.replace(payload);
        assert.equal((await stat(file)).size, ceiling);
        assert.deepEqual(await store.read(), payload);
        await truncate(file, ceiling + 1);
        await assert.rejects(
            CheckpointCatalog.open(root),
            /Invalid checkpoint catalog file/
        );
    }
);

test(
    'rejects missing and corrupt replacements and never repairs them implicitly',
    { skip },
    async t => {
        const { root, file } = await fixture(t);
        const store = await CheckpointCatalog.initialize(root, old);
        const handle = await open(file, 'r+');
        try {
            await handle.write(
                Buffer.from('x'),
                0,
                1,
                (await handle.stat()).size - 1
            );
        } finally {
            await handle.close();
        }
        await assert.rejects(CheckpointCatalog.open(root), /checksum/);
        await assert.rejects(store.replace(next), /checksum/);
        await assert.rejects(store.read(), /unavailable/);
        await assert.rejects(
            CheckpointCatalog.initialize(root, next),
            /already exists/
        );
        await truncate(file, 0);
        await assert.rejects(
            CheckpointCatalog.open(root),
            /Invalid checkpoint catalog file/
        );
        await unlink(file);
        const reopened = await CheckpointCatalog.initialize(root, old);
        await unlink(file);
        await assert.rejects(reopened.replace(next), { code: 'ENOENT' });
        await assert.rejects(CheckpointCatalog.open(root), { code: 'ENOENT' });
    }
);

test(
    'rejects non-private and non-regular catalog entries and validates the pinned directory',
    { skip },
    async t => {
        const { root, path, file, dir } = await fixture(t);
        const saved = join(dir, 'saved');
        await rename(path, saved);
        await mkdir(path, { mode: 0o700 });
        await CheckpointCatalog.initialize(root, old);
        assert.deepEqual(await readdir(path), []);
        assert.deepEqual(await readdir(saved), ['catalog']);
        const pinned = join(saved, 'catalog');
        await chmod(saved, 0o750);
        await assert.rejects(
            CheckpointCatalog.open(root),
            /Invalid checkpoint catalog directory/
        );
        await chmod(saved, 0o700);
        await chmod(pinned, 0o640);
        await assert.rejects(
            CheckpointCatalog.open(root),
            /Invalid checkpoint catalog file/
        );
        await chmod(pinned, 0o600);
        await link(pinned, file);
        await assert.rejects(
            CheckpointCatalog.open(root),
            /Invalid checkpoint catalog file/
        );
        await unlink(file);
        await unlink(pinned);
        await symlink(file, pinned);
        await assert.rejects(CheckpointCatalog.open(root), { code: 'ELOOP' });
        await assert.rejects(
            CheckpointCatalog.initialize(root, next),
            /already exists/
        );
        await unlink(pinned);
        execFileSync('mkfifo', ['-m', '600', pinned]);
        await assert.rejects(
            CheckpointCatalog.open(root),
            /Invalid checkpoint catalog file/
        );
    }
);

test(
    'directory sync failure quarantines the instance until a validated reopen syncs again',
    { skip },
    async t => {
        const { root } = await fixture(t);
        const store = await CheckpointCatalog.initialize(root, old);
        const sync = t.mock.method(root, 'sync', async () => {
            throw new Error('injected sync failure');
        });
        await assert.rejects(store.replace(next), /injected sync failure/);
        await assert.rejects(store.read(), /unavailable/);
        await assert.rejects(store.replace(old), /unavailable/);
        await assert.rejects(
            CheckpointCatalog.open(root),
            /injected sync failure/
        );
        assert.equal(sync.mock.callCount(), 2);
        sync.mock.restore();
        const reopened = await CheckpointCatalog.open(root);
        assert.deepEqual(await reopened.read(), next);
        await reopened.replace(old);
        assert.deepEqual(await reopened.read(), old);
    }
);

test(
    'an existing temp is never followed or removed, including before initialization',
    { skip },
    async t => {
        const { root, dir, path } = await fixture(t);
        const other = join(dir, 'other');
        await writeFile(other, 'other', { mode: 0o600 });
        const temp = join(path, '.catalog.tmp');
        await symlink(other, temp);
        await assert.rejects(CheckpointCatalog.initialize(root, old), {
            code: 'EEXIST',
        });
        await assert.rejects(CheckpointCatalog.open(root), { code: 'ENOENT' });
        assert.deepEqual(await readdir(path), ['.catalog.tmp']);
        assert.equal((await stat(other)).size, 5);
    }
);

test(
    'recovery uses the pinned directory and discards incomplete staging only',
    { skip },
    async t => {
        const { root, path, dir } = await fixture(t);
        await CheckpointCatalog.initialize(root, old);
        const saved = join(dir, 'saved');
        await rename(path, saved);
        await mkdir(path, { mode: 0o700 });
        await writeFile(join(path, '.catalog.tmp'), 'decoy', { mode: 0o600 });
        await writeFile(join(saved, '.catalog.tmp.extra'), 'unrelated', {
            mode: 0o600,
        });
        const temp = join(saved, '.catalog.tmp');
        const prior = await stat(join(saved, 'catalog'));
        const sync = t.mock.method(root, 'sync');

        for (const bytes of [Buffer.alloc(0), Buffer.from('torn')]) {
            await writeFile(temp, bytes, { mode: 0o600 });
            await chmod(temp, 0o000);
            assert.equal(
                await CheckpointCatalog.recoverInterruptedReplacement(
                    root,
                    async payload => {
                        assert.deepEqual(payload, old);
                        assert.equal((await lstat(temp)).size, bytes.length);
                        payload.fill(0);
                        return true;
                    }
                ),
                true
            );
        }
        assert.equal(
            await CheckpointCatalog.recoverInterruptedReplacement(
                root,
                payload => payload.equals(old)
            ),
            false
        );
        assert.equal(sync.mock.callCount(), 3);
        assert.equal((await stat(join(saved, 'catalog'))).ino, prior.ino);
        assert.deepEqual((await readdir(saved)).sort(), [
            '.catalog.tmp.extra',
            'catalog',
        ]);
        assert.deepEqual(await readdir(path), ['.catalog.tmp']);
    }
);

test(
    'recovery preserves staging when published bytes or semantics cannot be verified',
    { skip },
    async t => {
        const { root, path, file } = await fixture(t);
        await CheckpointCatalog.initialize(root, old);
        const temp = join(path, '.catalog.tmp');
        await writeFile(temp, 'staging', { mode: 0o600 });
        const prior = await stat(temp);
        const sync = t.mock.method(root, 'sync');
        await assert.rejects(
            CheckpointCatalog.recoverInterruptedReplacement(root, () => false),
            /semantics/
        );
        const failure = new Error('validator failed');
        await assert.rejects(
            CheckpointCatalog.recoverInterruptedReplacement(root, async () => {
                throw failure;
            }),
            failure
        );
        const validate = t.mock.fn(() => true);
        await chmod(path, 0o750);
        await assert.rejects(
            CheckpointCatalog.recoverInterruptedReplacement(root, validate),
            /Invalid checkpoint catalog directory/
        );
        await chmod(path, 0o700);
        const handle = await open(file, 'r+');
        try {
            await handle.write('x', (await handle.stat()).size - 1);
        } finally {
            await handle.close();
        }
        await assert.rejects(
            CheckpointCatalog.recoverInterruptedReplacement(root, validate),
            /checksum/
        );
        await unlink(file);
        await assert.rejects(
            CheckpointCatalog.recoverInterruptedReplacement(root, validate),
            { code: 'ENOENT' }
        );
        assert.equal(validate.mock.callCount(), 0);
        assert.equal(sync.mock.callCount(), 0);
        assert.equal((await stat(temp)).ino, prior.ino);
        assert.equal((await stat(temp)).size, prior.size);
    }
);

test(
    'recovery keeps anomalous staging entries, including links to the catalog',
    { skip },
    async t => {
        const { root, path, file } = await fixture(t);
        await CheckpointCatalog.initialize(root, old);
        const temp = join(path, '.catalog.tmp');
        await symlink(file, temp);
        const recover = () =>
            CheckpointCatalog.recoverInterruptedReplacement(root, payload =>
                payload.equals(old)
            );
        const reject = async (
            pattern = /Invalid checkpoint catalog temporary file/
        ) => {
            const prior = await lstat(temp);
            await assert.rejects(recover(), pattern);
            assert.equal((await lstat(temp)).ino, prior.ino);
            await rm(temp, { recursive: true });
        };
        await reject();
        await mkdir(temp, { mode: 0o700 });
        await reject();
        execFileSync('mkfifo', ['-m', '600', temp]);
        await reject();
        await writeFile(temp, '', { mode: 0o600 });
        await chmod(temp, 0o640);
        await reject();
        await writeFile(temp, '', { mode: 0o600 });
        await truncate(temp, ceiling + 1);
        await reject();
        const other = join(path, 'other');
        await writeFile(other, '', { mode: 0o600 });
        await link(other, temp);
        await reject();
        assert.equal((await stat(other)).nlink, 1);
        await link(file, temp);
        await reject(/Invalid checkpoint catalog file/);
        assert.equal((await stat(file)).nlink, 1);
    }
);

test(
    'recovery reports a failed directory sync and retries it with no staging left',
    { skip },
    async t => {
        const { root, path } = await fixture(t);
        await CheckpointCatalog.initialize(root, old);
        await writeFile(join(path, '.catalog.tmp'), '', { mode: 0o600 });
        const recover = () =>
            CheckpointCatalog.recoverInterruptedReplacement(root, payload =>
                payload.equals(old)
            );
        const failure = new Error('injected sync failure');
        const sync = t.mock.method(root, 'sync', async () => {
            throw failure;
        });
        await assert.rejects(recover(), failure);
        assert.equal(sync.mock.callCount(), 1);
        assert.deepEqual(await readdir(path), ['catalog']);
        sync.mock.restore();
        const retry = t.mock.method(root, 'sync');
        assert.equal(await recover(), false);
        assert.equal(retry.mock.callCount(), 1);
    }
);

for (const phase of ['initializing', 'file-synced', 'renamed', 'committed']) {
    test(`catalog state after SIGKILL: ${phase}`, { skip }, async t => {
        const { root, path } = await fixture(t);
        if (phase !== 'initializing')
            await CheckpointCatalog.initialize(root, old);
        const result = spawnSync(
            process.execPath,
            [
                '--input-type=module',
                '-e',
                `
            import { open } from 'node:fs/promises';
            import { CheckpointCatalog } from ${JSON.stringify(
                new URL('./checkpoint-catalog.js', import.meta.url).href
            )};
            const root = await open(process.argv[1], ${flags});
            const initializing = process.argv[2] === 'initializing';
            const store = initializing ? null : await CheckpointCatalog.open(root);
            const kill = () => process.kill(process.pid, 'SIGKILL');
            if (initializing || process.argv[2] === 'file-synced') {
                const handle = await open(process.argv[1], ${flags});
                const proto = Object.getPrototypeOf(handle);
                const sync = proto.sync;
                await handle.close();
                proto.sync = async function () { await sync.call(this); kill(); };
            } else if (process.argv[2] === 'renamed') {
                root.sync = async () => { kill(); };
            }
            if (store) await store.replace(Buffer.from('new'));
            else await CheckpointCatalog.initialize(root, Buffer.from('new'));
            kill();
        `,
                path,
                phase,
            ],
            { encoding: 'utf8', timeout: 10000 }
        );
        assert.equal(result.signal, 'SIGKILL', result.stderr);
        const recover = () =>
            CheckpointCatalog.recoverInterruptedReplacement(root, payload =>
                payload.equals(old)
            );
        if (phase === 'initializing') {
            assert.deepEqual(await readdir(path), ['.catalog.tmp']);
            await assert.rejects(recover(), { code: 'ENOENT' });
            assert.deepEqual(await readdir(path), ['.catalog.tmp']);
            return;
        }
        const reopened = await CheckpointCatalog.open(root);
        if (phase === 'file-synced') {
            assert.deepEqual(await reopened.read(), old);
            assert.deepEqual((await readdir(path)).sort(), [
                '.catalog.tmp',
                'catalog',
            ]);
            await assert.rejects(reopened.replace(next), {
                code: 'EEXIST',
            });
            assert.deepEqual((await readdir(path)).sort(), [
                '.catalog.tmp',
                'catalog',
            ]);
            assert.equal(await recover(), true);
            assert.deepEqual(await readdir(path), ['catalog']);
            const recovered = await CheckpointCatalog.open(root);
            assert.deepEqual(await recovered.read(), old);
            await recovered.replace(next);
            assert.deepEqual(await recovered.read(), next);
            assert.deepEqual(await readdir(path), ['catalog']);
        } else {
            assert.deepEqual(await reopened.read(), next);
            assert.deepEqual(await readdir(path), ['catalog']);
        }
    });
}
