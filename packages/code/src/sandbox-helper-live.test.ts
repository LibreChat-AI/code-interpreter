import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { resolveNativeSrtCommandPolicy } from './native-policy.js';
import { NativeSrtWorkspaceCommandSandbox } from './native-sandbox.js';
import { sandboxHelperPath } from './sandbox-helper.js';

test('real SRT: an installation inside the hidden home directory reveals its helper and nothing else', {
    skip: process.platform !== 'linux' || process.env.LIBRECHAT_CODE_LIVE_SRT_TESTS !== '1',
    timeout: 60_000,
}, async t => {
    const helper = (await sandboxHelperPath())!;
    const home = await realpath(fileURLToPath(new URL('..', import.meta.url)));
    assert.ok(helper.startsWith(`${home}/`));
    const digest = async () => createHash('sha256').update(await readFile(helper)).digest('hex');
    const before = await digest();
    const root = await realpath(await mkdtemp(join(tmpdir(), 'sandbox-helper-live-')));
    const sandbox = new NativeSrtWorkspaceCommandSandbox({
        workspaceRoot: root,
        homeDirectory: home,
        commandPolicy: resolveNativeSrtCommandPolicy('restricted'),
        environment: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
    });
    t.after(async () => {
        await sandbox.close();
        await rm(root, { recursive: true, force: true });
    });
    const run = (command: string) => sandbox.execute({
        protocolVersion: 1, operation: 'execute_command', workspaceId: 'primary', command, timeoutMs: 20_000,
    });

    const started = await run('echo started');
    assert.equal(started.exitCode, 0, started.stderr);
    assert.equal(started.stdout, 'started\n');

    for (const change of [
        `echo x > '${helper}'`, `echo x >> '${helper}'`, `rm -f '${helper}'`, `chmod 777 '${helper}'`,
        `mv '${helper}' '${helper}.old'`, `ln '${helper}' ./linked`, `touch other && mv -f other '${helper}'`,
    ]) assert.notEqual((await run(change)).exitCode, 0, change);
    assert.equal(await digest(), before);

    const visible = await run(`find '${home}' -type f`);
    assert.deepEqual(
        visible.stdout.trim().split('\n').filter(path => !path.endsWith('/srt-proxy-agent.jar')), [helper]);
    assert.notEqual((await run(`cat '${join(dirname(helper), '../../../package.json')}'`)).exitCode, 0);

    const socket = await run('python3 -c "import socket; socket.socket(socket.AF_UNIX)"');
    assert.match(socket.stderr, /PermissionError/);
});
