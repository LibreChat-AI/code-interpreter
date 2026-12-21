import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import {
    chmod,
    link,
    mkdir,
    mkdtemp,
    open,
    readdir,
    rename,
    rm,
    stat,
    symlink,
    unlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { CheckpointStage } from './checkpoint-stage.js';

const skip = process.platform !== 'linux';
const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

async function fixture(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'checkpoint-stage-'));
    const path = join(dir, 'stage');
    await mkdir(path, { mode: 0o700 });
    const root = await open(path, flags);
    t.after(async () => {
        await root.close();
        await rm(dir, { recursive: true, force: true });
    });
    return { dir, path, store: new CheckpointStage(root) };
}

test(
    'reopens intact staged bytes after the writer is killed',
    { skip },
    async t => {
        const { path, store } = await fixture(t);
        const result = spawnSync(
            process.execPath,
            [
                '--input-type=module',
                '-e',
                `
    import { open } from 'node:fs/promises';
    import { writeSync } from 'node:fs';
    import { CheckpointStage } from ${JSON.stringify(
        new URL('./checkpoint-stage.js', import.meta.url).href
    )};
    const root = await open(process.argv[1], ${flags});
    const digest = await new CheckpointStage(root).stage(Buffer.from('fixture'));
    writeSync(1, digest);
    process.kill(process.pid, 'SIGKILL');
  `,
                path,
            ],
            { encoding: 'utf8', timeout: 10000 }
        );
        assert.equal(result.signal, 'SIGKILL', result.stderr);
        const digest = result.stdout;
        assert.match(digest, /^[a-f0-9]{64}$/);
        assert.deepEqual(await readdir(path), [digest]);
        assert.equal((await stat(join(path, digest))).mode & 0o777, 0o600);
        assert.deepEqual(await store.read(digest), Buffer.from('fixture'));
        assert.notEqual(await store.stage(Buffer.from('fixture')), digest);
    }
);

test(
    'remains pinned when the directory name is replaced',
    { skip },
    async t => {
        const { dir, path, store } = await fixture(t);
        const saved = join(dir, 'saved');
        await rename(path, saved);
        await mkdir(path, { mode: 0o700 });
        const digest = await store.stage(Buffer.from('fixture'));
        assert.deepEqual(await readdir(saved), [digest]);
        assert.deepEqual(await readdir(path), []);
        assert.deepEqual(await store.read(digest), Buffer.from('fixture'));
    }
);

test(
    'rejects malformed IDs, private-mode violations, altered bytes and non-regular entries',
    { skip },
    async t => {
        const { path, store } = await fixture(t);
        const digest = await store.stage(Buffer.from('fixture'));
        const file = join(path, digest);
        await assert.rejects(store.read('../outside'));
        await chmod(file, 0o640);
        await assert.rejects(store.read(digest));
        await chmod(file, 0o600);
        await link(file, join(path, 'alias'));
        await assert.rejects(store.read(digest));
        await unlink(join(path, 'alias'));
        await writeFile(file, Buffer.alloc(39));
        await assert.rejects(store.read(digest));
        await unlink(file);
        await symlink('/dev/null', file);
        await assert.rejects(store.read(digest));
        await unlink(file);
        execFileSync('mkfifo', ['-m', '600', file]);
        await assert.rejects(store.read(digest));
        await chmod(path, 0o750);
        await assert.rejects(store.stage(Buffer.from('fixture')));
    }
);

test(
    'bounds payload and staging entries without displacing intact bytes',
    { skip },
    async t => {
        const { path, store } = await fixture(t);
        await assert.rejects(store.stage(Buffer.alloc(16 * 1024 * 1024 + 1)));
        const first = store.stage(Buffer.from('fixture'));
        await assert.rejects(store.stage(Buffer.from('concurrent')));
        const digest = await first;
        for (let index = 0; index < 31; index++) {
            await writeFile(join(path, `.orphan-${index}`), '', {
                mode: 0o600,
            });
        }
        await assert.rejects(store.stage(Buffer.from('over capacity')));
        assert.deepEqual(await store.read(digest), Buffer.from('fixture'));
    }
);
