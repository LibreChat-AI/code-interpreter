import assert from 'node:assert/strict';
import {
    chmod,
    mkdir,
    mkdtemp,
    readFile,
    readdir,
    rm,
    stat,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { endpoint, settings } from './config.js';
import { readSecret } from './credential.js';
import { provision } from './provision.js';

async function directories() {
    const root = await mkdtemp(join(tmpdir(), 'credential-'));
    const [client, service] = [join(root, 'client'), join(root, 'service')];
    for (const directory of [client, service]) {
        await mkdir(directory);
        await chmod(directory, 0o755);
    }
    return {
        client,
        service,
        token: join(client, 'token'),
        verifier: join(service, 'token.sha256'),
        remove: () => rm(root, { recursive: true }),
    };
}
const sha256 = (text: string) =>
    createHash('sha256').update(text).digest('hex');

test('provisioning is concurrent, idempotent and gives the service a digest only', async () => {
    const f = await directories();
    try {
        await Promise.all(
            Array.from({ length: 8 }, () => provision(f.token, f.verifier))
        );
        const token = await readSecret(f.token);
        assert.equal(await readSecret(f.verifier), sha256(token));
        await provision(f.token, f.verifier);
        assert.equal(await readSecret(f.token), token);
        assert.deepEqual(await readdir(f.client), ['token']);
        assert.deepEqual(await readdir(f.service), ['token.sha256']);
    } finally {
        await f.remove();
    }
});

test('a volume that is open to everyone gets directories that are not', async () => {
    const f = await directories();
    try {
        for (const volume of [f.client, f.service]) await chmod(volume, 0o2777);
        await assert.rejects(provision(f.token, f.verifier));
        const token = join(f.client, 'own', 'token');
        const verifier = join(f.service, 'own', 'token.sha256');
        await provision(token, verifier);
        await provision(token, verifier);
        assert.equal(
            await readSecret(verifier),
            sha256(await readSecret(token))
        );
        for (const file of [token, verifier])
            assert.equal((await stat(dirname(file))).mode & 0o777, 0o755);
    } finally {
        await f.remove();
    }
});

test('a digest that is missing or belongs to another token is written again', async () => {
    const f = await directories();
    try {
        await writeFile(f.token, 'a'.repeat(64), { mode: 0o444 });
        await provision(f.token, f.verifier);
        assert.equal(await readSecret(f.verifier), sha256('a'.repeat(64)));
        await rm(f.verifier);
        await writeFile(f.verifier, 'b'.repeat(64), { mode: 0o444 });
        await provision(f.token, f.verifier);
        assert.equal(await readSecret(f.verifier), sha256('a'.repeat(64)));
        assert.equal(await readSecret(f.token), 'a'.repeat(64));
    } finally {
        await f.remove();
    }
});

test('invalid tokens, symlinks and other files are refused and left alone', async () => {
    const f = await directories();
    try {
        const target = join(f.client, 'valid');
        await writeFile(target, 'a'.repeat(64), { mode: 0o444 });
        for (const [name, value, mode] of [
            ['short', 'a', 0o444],
            ['uppercase', 'A'.repeat(64), 0o444],
            ['oversize', 'a'.repeat(4096), 0o444],
            ['writable', 'a'.repeat(64), 0o644],
        ] as const) {
            const path = join(f.client, name);
            await writeFile(path, value, { mode });
            await assert.rejects(provision(path, f.verifier));
            assert.equal(await readFile(path, 'utf8'), value);
        }
        for (const [name, destination] of [
            ['link', target],
            ['dangling', join(f.client, 'missing')],
        ] as const) {
            const path = join(f.client, name);
            await symlink(destination, path);
            await assert.rejects(provision(path, f.verifier));
        }
        await assert.rejects(readSecret(f.client));
        assert.deepEqual(await readdir(f.service), []);
    } finally {
        await f.remove();
    }
});

test('settings are bounded numbers with defaults, empty means unset', () => {
    const names = [
        'EXTRACTION_CONCURRENCY',
        'EXTRACTION_PICTURE_CONCURRENCY',
        'EXTRACTION_PICTURE_MB',
        'EXTRACTION_DEADLINE_MS',
        'EXTRACTION_HEAP_MB',
    ];
    const defaults = settings();
    try {
        for (const name of names) {
            process.env[name] = '';
            assert.deepEqual(settings(), defaults);
            for (const value of ['0', '-1', '1.5', '1e3', 'x', '999999999']) {
                process.env[name] = value;
                assert.throws(settings, new RegExp(name));
            }
            process.env[name] = '7';
            assert.ok(Object.values(settings()).includes(7));
            delete process.env[name];
        }
    } finally {
        for (const name of names) delete process.env[name];
    }
});

test('endpoint defaults and deployment overrides are bounded literal IP addresses', () => {
    const previous = {
        host: process.env.EXTRACTION_HOST,
        port: process.env.EXTRACTION_PORT,
    };
    try {
        delete process.env.EXTRACTION_HOST;
        delete process.env.EXTRACTION_PORT;
        assert.deepEqual(endpoint(), { host: '0.0.0.0', port: 8000 });
        process.env.EXTRACTION_HOST = process.env.EXTRACTION_PORT = '';
        assert.deepEqual(endpoint(), { host: '0.0.0.0', port: 8000 });
        process.env.EXTRACTION_HOST = '::';
        process.env.EXTRACTION_PORT = '9000';
        assert.deepEqual(endpoint(), { host: '::', port: 9000 });
        for (const port of ['0', '65536', '08', '-1', 'x']) {
            process.env.EXTRACTION_PORT = port;
            assert.throws(endpoint);
        }
        process.env.EXTRACTION_PORT = '8000';
        process.env.EXTRACTION_HOST = '/socket/forbidden';
        assert.throws(endpoint);
    } finally {
        for (const [key, value] of [
            ['EXTRACTION_HOST', previous.host],
            ['EXTRACTION_PORT', previous.port],
        ]) {
            if (value === undefined) delete process.env[key!];
            else process.env[key!] = value;
        }
    }
});
