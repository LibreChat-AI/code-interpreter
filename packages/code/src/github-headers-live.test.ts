import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';

import { certify } from './certificate-fixture.test.js';
import {
    gitHubCliTokenEnvironmentName, gitHubCommandCredentialEnvironment, gitHubMaskedCredentialVariables,
    wrapGitHubCredentialCommand,
} from './github.js';
import { NativeSrtWorkspaceCommandSandbox } from './native-sandbox.js';

const HOST = 'localhost';

test('real SRT: sign-in values are sent in headers only', {
    skip: !['linux', 'darwin'].includes(process.platform) || process.env.LIBRECHAT_CODE_LIVE_SRT_TESTS !== '1',
    timeout: 110_000,
}, async t => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'github-headers-')));
    const root = join(home, 'project');
    await mkdir(root);
    const { authority, key, cert } = await certify(home, [HOST]);
    const received: Array<{ authorization?: string; body: string }> = [];
    const server = createServer({ key, cert }, (request, response) => {
        let body = '';
        request.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        request.on('end', () => {
            received.push({ authorization: request.headers.authorization, body });
            response.end('ok');
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');

    const token = 'made-up-token-for-this-test-0123456789-0123456789';
    const trusted = getCACertificates();
    setDefaultCACertificates([...trusted, authority]);
    const sandbox = new NativeSrtWorkspaceCommandSandbox({
        workspaceRoot: root,
        homeDirectory: home,
        allowedDomains: [HOST],
        maskedEnvironment: {
            variables: gitHubMaskedCredentialVariables(HOST),
            resolve: async () => gitHubCommandCredentialEnvironment({ value: token }, HOST),
            wrapCommand: (command, platform, environment) =>
                wrapGitHubCredentialCommand(command, HOST, platform, environment),
        },
    });
    t.after(async () => {
        await sandbox.close();
        setDefaultCACertificates(trusted);
        server.closeAllConnections();
        server.close();
        await rm(home, { recursive: true, force: true });
    });

    const name = gitHubCliTokenEnvironmentName(HOST);
    const run = (command: string) => sandbox.execute({
        protocolVersion: 1, operation: 'execute_command', workspaceId: 'primary', command, timeoutMs: 30_000,
    });
    const send = `curl -sS --noproxy '' -H "Authorization: token $${name}"`;
    const url = `https://${HOST}:${address.port}/`;

    for (const [framing, option] of [['sized', ''], ['chunked', "-H 'Transfer-Encoding: chunked'"]]) {
        received.length = 0;
        const result = await run(
            `printf %s "written $${name}" > body.txt && ${send} ${option} --data-binary @body.txt ${url}`,
        );
        assert.equal(result.stdout, 'ok', result.stderr);
        const written = await readFile(join(root, 'body.txt'), 'utf8');
        assert.ok(!written.includes(token));
        assert.deepEqual(received, [{ authorization: `token ${token}`, body: written }], framing);
    }
});
