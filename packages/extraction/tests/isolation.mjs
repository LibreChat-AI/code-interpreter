// Runs in the container in the place of the service, as its first process.
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { RestrictedBackend } from '/opt/extraction/dist/backend.js';

assert.equal(process.pid, 1);
const landlock = process.argv[2] !== 'without-landlock';
const settings = {
    concurrency: 2,
    pictureConcurrency: 1,
    pictureMb: 128,
    deadlineMs: 10_000,
    heapMb: 1024,
    requireLandlock: false,
};
const runtime = {
    jobs: '/jobs',
    container: true,
    guard: '/opt/extraction/native/guard',
    seal: '/opt/extraction/native/seal.so',
    sealed: '/opt/extraction/native/sealed.cjs',
    node: process.execPath,
};
const documents = '/opt/extraction/node_modules/@librechat/documents/dist';
const program = `${documents}/worker.cjs`;
const pictures = `${documents}/pictures.cjs`;
const start = async (options, changes) => {
    const backend = new RestrictedBackend(
        { ...runtime, program, pictures, ...changes },
        options
    );
    await backend.start();
    return backend;
};
// What an earlier service left behind does not keep this one from starting.
await mkdir('/jobs/job-left');
const {
    landlock: abi,
    concurrency,
    pictureConcurrency,
} = await start(settings);
assert.deepEqual(await readdir('/jobs'), []);
assert.equal(abi > 0, landlock);
assert.equal(concurrency, landlock ? 2 : 1);
assert.equal(pictureConcurrency, landlock ? 1 : 0);
if (abi < 3)
    await assert.rejects(
        start({ ...settings, requireLandlock: true }),
        /LANDLOCK_UNAVAILABLE/
    );

/** Runs a program of these tests in the place of the document program. */
async function run(
    name,
    input,
    signal = AbortSignal.timeout(30_000),
    changes = {},
    asPicture = false
) {
    const probe = `/tests/probe/${name}.cjs`;
    const backend = new RestrictedBackend(
        { ...runtime, program: probe, pictures: probe, ...changes },
        settings
    );
    backend.landlock = abi;
    const job = await backend.create();
    await writeFile(join(job, 'input'), input);
    const result = await (asPicture
        ? backend.change(
              job,
              { job: { operation: 'verify' }, overlayBytes: 0 },
              signal
          )
        : backend.run(
              job,
              { path: '/v1/pdf-page-count', format: 'pdf' },
              signal
          )
    ).catch(error => error);
    const report = await readFile(join(job, 'report'), 'utf8').catch(() => '');
    await backend.cleanup(job);
    return { result, report };
}

// Files a job has no business with. The directory of another job exists with Landlock only.
const other = '/jobs/other';
const paths = [
    'w/opt/extraction/dist/main.js',
    'w/opt/extraction/native/seal.so',
    `w${program}`,
    'w/etc/passwd',
    'r/etc/shadow',
];
if (landlock) {
    await writeFile(other, 'of another job');
    paths.push(
        `r${other}`,
        `w${other}`,
        'r/opt/extraction/package.json',
        'r/run/extraction-verifier/token.sha256'
    );
}
for (const asPicture of [false, true]) {
    const { report } = await run(
        'worker',
        [abi, ...paths, ''].join('\n'),
        undefined,
        {},
        asPicture
    );
    assert.equal(report, 'done\n');
}
if (landlock) assert.equal(await readFile(other, 'utf8'), 'of another job');
// The token is not in the reach of a job because it is not in the container.
assert.equal(existsSync('/run/extraction/token'), false);

// The dynamic loader starts a program also without a library that it cannot load. No job may run then.
for (const seal of [
    '/opt/extraction/native/missing.so',
    '/tests/unreadable.so',
    '/tests/client.mjs',
]) {
    await assert.rejects(start(settings, { seal }), { code: 'UNAVAILABLE' });
    const { result, report } = await run('mark', '', undefined, { seal });
    assert.equal(result.code, 'UNAVAILABLE', seal);
    assert.equal(report, '', seal);
}
assert.equal((await run('mark', '')).report, 'ran');

for (const attempt of ['heap', 'memory', 'file'])
    for (const asPicture of [false, true]) {
        const { result } = await run(
            'limits',
            attempt,
            undefined,
            {},
            asPicture
        );
        assert.equal(result.code, 'RESOURCE_LIMIT', attempt);
    }
for (const delay of [0, 300]) {
    const reason = new Error('CANCELLED');
    const controller = new AbortController();
    setTimeout(() => controller.abort(reason), delay);
    const { result } = await run('limits', 'hang', controller.signal);
    assert.equal(result, reason);
}
assert.deepEqual((await run('limits', 'leave')).result, { pages: 1 });
assert.deepEqual(await readdir('/dev/shm'), []);
assert.deepEqual(await readdir('/jobs'), landlock ? ['other'] : []);
console.log(`Isolation verified, Landlock ABI ${abi}`);
process.exit(0);
