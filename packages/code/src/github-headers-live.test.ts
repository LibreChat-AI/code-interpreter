import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';

import {
    gitHubCliTokenEnvironmentName, gitHubCommandCredentialEnvironment, gitHubMaskedCredentialVariables,
    wrapGitHubCredentialCommand,
} from './github.js';
import { NativeSrtWorkspaceCommandSandbox } from './native-sandbox.js';

const HOST = 'localhost';

/** A certificate for `localhost` from an authority that only this test trusts. */
async function certify(directory: string): Promise<{ authority: string; key: string; cert: string }> {
    const at = (name: string) => join(directory, name);
    const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: 'ignore' });
    await writeFile(at('ca.cnf'), [
        '[req]', 'distinguished_name=dn', 'x509_extensions=ca', 'prompt=no', '[dn]', 'CN=test authority', '[ca]',
        'basicConstraints=critical,CA:TRUE', 'keyUsage=critical,keyCertSign,cRLSign', 'subjectKeyIdentifier=hash', '',
    ].join('\n'));
    await writeFile(at('leaf.ext'), `subjectAltName=DNS:${HOST}\nextendedKeyUsage=serverAuth\n`);
    openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', at('ca.cnf'), '-keyout', at('ca.key'), '-out', at('ca.pem'));
    openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${HOST}`, '-keyout', at('leaf.key'), '-out', at('leaf.csr'));
    openssl('x509', '-req', '-in', at('leaf.csr'), '-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial', '-days', '2', '-extfile', at('leaf.ext'), '-out', at('leaf.pem'));
    const [authority, key, cert] = await Promise.all(['ca.pem', 'leaf.key', 'leaf.pem'].map(name => readFile(at(name), 'utf8')));
    return { authority, key, cert };
}

test('real SRT: sign-in values are sent in headers only', {
    skip: !['linux', 'darwin'].includes(process.platform) || process.env.LIBRECHAT_CODE_LIVE_SRT_TESTS !== '1',
    timeout: 110_000,
}, async t => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'github-headers-')));
    const root = join(home, 'project');
    await mkdir(root);
    const { authority, key, cert } = await certify(home);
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
