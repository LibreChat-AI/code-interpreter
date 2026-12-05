import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
    mkdir,
    mkdtemp,
    open,
    readFile,
    readdir,
    rm,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { settleRestore, verifySettledRestore } from './restore-settlement.js';

const key = 'a'.repeat(64);
const fingerprint = 'b'.repeat(64);
const skip = process.platform !== 'linux';

for (const point of [
    'reserved',
    'materializing',
    'before-commit',
    'committed',
]) {
    test(
        `worker settlement survives process death at ${point}`,
        { skip },
        async t => {
            const path = await mkdtemp(join(tmpdir(), 'restore-settlement-'));
            t.after(() => rm(path, { recursive: true, force: true }));
            const journal = join(path, 'journal');
            const guard = join(path, 'source-guard');
            const lane = join(path, 'target');
            await mkdir(journal, { mode: 0o700 });
            await writeFile(guard, 'original fence', {
                flag: 'wx',
                flush: true,
            });
            // The fixture provides exclusive access by running one process at a time.
            // This is not an implementation of the parent reservation or route fence.
            const child = spawnSync(
                process.execPath,
                [
                    '--input-type=module',
                    '-e',
                    `
            import { open, readFile, writeFile } from 'node:fs/promises';
            import { dirname } from 'node:path';
            import assert from 'node:assert/strict';
            import { settleRestore } from ${JSON.stringify(
                new URL('./restore-settlement.js', import.meta.url).href
            )};
            const [journal, guard, lane, key, fingerprint, point] = process.argv.slice(1);
            const handle = await open(journal);
            const kill = () => process.kill(process.pid, 'SIGKILL');
            const absent = () => assert.rejects(readFile(lane), { code: 'ENOENT' });
            await settleRestore(handle, key, absent, async () => async () => {
                assert.equal(await readFile(guard, 'utf8'), 'original fence');
                if (point === 'reserved') kill();
                await writeFile(lane, point === 'materializing' ? 'partial' : 'complete', { flag: 'wx', flush: true });
                if (point === 'materializing') kill();
                const parent = await open(dirname(lane));
                await parent.sync();
                await parent.close();
                if (point === 'before-commit') kill();
                return fingerprint;
            });
            kill();
        `,
                    journal,
                    guard,
                    lane,
                    key,
                    fingerprint,
                    point,
                ],
                { encoding: 'utf8', timeout: 10_000 }
            );
            assert.ifError(child.error);
            assert.equal(child.signal, 'SIGKILL', child.stderr);
            const handle = await open(journal);
            try {
                const noReplay = async (): Promise<never> =>
                    assert.fail('attempt replayed');
                const committed = point === 'committed';
                const expected = { state: committed ? 'settled' : 'rejected' };
                assert.deepEqual(
                    await settleRestore(handle, key, noReplay),
                    expected
                );
                assert.deepEqual(
                    await settleRestore(handle, key, noReplay, noReplay),
                    expected
                );
                await assert.rejects(
                    settleRestore(handle, 'c'.repeat(64), noReplay, noReplay),
                    /conflicting/
                );
                assert.equal(await readFile(guard, 'utf8'), 'original fence');
                if (point === 'reserved') {
                    await assert.rejects(readFile(lane), { code: 'ENOENT' });
                } else {
                    assert.equal(
                        await readFile(lane, 'utf8'),
                        point === 'materializing' ? 'partial' : 'complete'
                    );
                }
                assert.deepEqual(await readdir(journal), ['catalog']);
                if (!committed) {
                    await assert.rejects(
                        verifySettledRestore(handle, key, noReplay),
                        /no committed target/
                    );
                    return;
                }
                const verify = async (expected: string) => {
                    assert.equal(expected, fingerprint);
                    assert.equal(await readFile(lane, 'utf8'), 'complete');
                    return lane;
                };
                assert.equal(
                    await verifySettledRestore(handle, key, verify),
                    lane
                );
                await writeFile(lane, 'drift');
                await assert.rejects(verifySettledRestore(handle, key, verify));
                assert.deepEqual(
                    await settleRestore(handle, key, noReplay),
                    expected
                );
            } finally {
                await handle.close();
            }
        }
    );
}

test(
    'status is read-only before start and failed preflight leaves no durable attempt',
    { skip },
    async t => {
        const dir = await mkdtemp(join(tmpdir(), 'restore-preflight-'));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const handle = await open(dir);
        try {
            const absent = async () => {};
            assert.deepEqual(await settleRestore(handle, key, absent), {
                state: 'not_started',
            });
            await assert.rejects(
                settleRestore(handle, key, absent, async () => {
                    throw new Error('payload unavailable');
                }),
                /payload unavailable/
            );
            assert.deepEqual(await readdir(dir), []);
            const conflict = async () => {
                throw new Error('target already exists');
            };
            await assert.rejects(
                settleRestore(handle, key, conflict, async () =>
                    assert.fail('unexpected preflight')
                ),
                /target already exists/
            );
            assert.deepEqual(await readdir(dir), []);
            let checks = 0;
            const recheck = async () => {
                if (++checks === 2) await conflict();
            };
            await assert.rejects(
                settleRestore(
                    handle,
                    key,
                    recheck,
                    async () => async () => assert.fail('unexpected creation')
                ),
                /target already exists/
            );
            assert.deepEqual(await settleRestore(handle, key, absent), {
                state: 'rejected',
            });
        } finally {
            await handle.close();
        }
    }
);
