import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getCACertificates, setDefaultCACertificates, TLSSocket } from 'node:tls';

import { certify } from './certificate-fixture.test.js';
import { NativeWorkspaceCommandPool } from './native-pool.js';
import { NativeSrtWorkspaceCommandSandbox } from './native-sandbox.js';
import type { IncomingMessage } from 'node:http';
import type { CommandSecret } from './secrets-protocol.js';

const API = 'api.example.test';
const OTHER = 'other.example.test';

test('real SRT: a command uses a secret through its placeholder, at its hosts only', {
    // Bun's `https` cannot send made-up hosts to a local server. `github-headers-live` covers headers there.
    skip: !['linux', 'darwin'].includes(process.platform) || process.env.LIBRECHAT_CODE_LIVE_SRT_TESTS !== '1' ||
        process.versions.bun !== undefined,
    timeout: 110_000,
}, async t => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'command-secrets-')));
    const root = join(home, 'project');
    await mkdir(root);
    const { authority, key, cert } = await certify(home, [API, OTHER]);
    const received: Array<{ host?: string | false | null; key?: string; body: string }> = [];
    const server = https.createServer({ key, cert }, (request, response) => {
        let body = '';
        request.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        request.on('end', () => {
            const sent = String(request.headers['x-key']);
            const { socket } = request;
            received.push({ host: socket instanceof TLSSocket ? socket.servername : undefined, key: sent, body });
            response.end(`got ${sent}`);
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const { port } = address;

    // The two made-up hosts have no address: their connections go to the server above.
    const { request } = https;
    const routed = (options: https.RequestOptions, respond?: (response: IncomingMessage) => void) =>
        request([API, OTHER].includes(String(options.host)) ? { ...options, host: '127.0.0.1', port } : options, respond);
    Object.assign(https, { request: routed });
    syncBuiltinESMExports();
    const trusted = getCACertificates();
    setDefaultCACertificates([...trusted, authority]);
    const sandbox = new NativeSrtWorkspaceCommandSandbox({ workspaceRoot: root, homeDirectory: home, allowedDomains: [API, OTHER] });
    t.after(async () => {
        await sandbox.close();
        Object.assign(https, { request });
        syncBuiltinESMExports();
        setDefaultCACertificates(trusted);
        server.closeAllConnections();
        server.close();
        await rm(home, { recursive: true, force: true });
    });

    const run = (command: string, secrets?: CommandSecret[]) => sandbox.execute({
        protocolVersion: 1, operation: 'execute_command', workspaceId: 'primary', command, timeoutMs: 30_000,
    }, undefined, { secrets });
    const send = (host: string, value: string, body = '') =>
        `curl -sS -H "X-Key: ${value}" --data-binary "${body}" https://${host}/`;
    const secret = (value: string): CommandSecret[] => [{ name: 'SHOP_KEY', value, hosts: [API] }];
    const first = 'made-up-value-of-the-first-agent';
    const second = 'made-up-value-of-the-second-agent';

    const own = await run(`printf %s "$SHOP_KEY" > first.txt && ${send(API, '$SHOP_KEY', '$SHOP_KEY')}`, secret(first));
    const placeholder = await readFile(join(root, 'first.txt'), 'utf8');
    assert.ok(placeholder.length > 0 && !placeholder.includes(first));
    assert.equal(own.stdout, 'got [secret]', own.stderr);
    assert.deepEqual(received, [{ host: API, key: first, body: placeholder }]);

    received.length = 0;
    const elsewhere = await run(send(OTHER, '$SHOP_KEY'), secret(first));
    assert.equal(elsewhere.stdout, `got ${placeholder}`, elsewhere.stderr);
    assert.deepEqual(received, [{ host: OTHER, key: placeholder, body: '' }]);

    received.length = 0;
    const next = await run(`${send(API, '$SHOP_KEY')} && ${send(API, '$(cat first.txt)')}`, secret(second));
    assert.equal(next.stdout, `got [secret]got ${placeholder}`, next.stderr);
    assert.deepEqual(received.map(({ key }) => key), [second, placeholder]);

    const none = await run('printf %s "${SHOP_KEY-unset}"');
    assert.equal(none.stdout, 'unset', none.stderr);
});

test('real SRT: executors keep the secrets of one command from the next', {
    skip: !['linux', 'darwin'].includes(process.platform) || process.env.LIBRECHAT_CODE_LIVE_SRT_TESTS !== '1',
    timeout: 110_000,
}, async t => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'command-secrets-')));
    const root = join(home, 'project');
    await mkdir(root);
    const pool = new NativeWorkspaceCommandPool(new Map([['primary', { workspaceRoot: root, homeDirectory: home, allowedDomains: [API] }]]), 2);
    t.after(async () => {
        await pool.close();
        await rm(home, { recursive: true, force: true });
    });
    const run = async (secrets?: CommandSecret[], detached?: true) => {
        const result = await pool.execute({
            protocolVersion: 1, operation: 'execute_command', workspaceId: 'primary', command: 'printf %s "${SHOP_KEY-unset}"',
            timeoutMs: 30_000, ...(detached ? { detached } : {}),
        }, undefined, { secrets });
        assert.equal(result.exitCode, 0, result.stderr);
        return result.stdout;
    };
    const secret = (value: string): CommandSecret[] => [{ name: 'SHOP_KEY', value, hosts: [API] }];

    assert.equal(await run(), 'unset');
    const first = await run(secret('made-up-value-of-the-first-agent'));
    assert.match(first, /^fake_value_/);
    assert.equal(await run(secret('made-up-value-of-the-first-agent')), first);
    const second = await run(secret('made-up-value-of-the-second-agent'));
    assert.match(second, /^fake_value_/);
    assert.notEqual(second, first);
    assert.match(await run(secret('made-up-value-of-the-first-agent'), true), /^fake_value_/);
    assert.equal(await run(undefined, true), 'unset');
    assert.equal(await run(), 'unset');
});
