import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { resolveNativeSrtCommandPolicy } from './native-policy.js';
import { NativeSrtWorkspaceCommandSandbox } from './native-sandbox.js';

test('real SRT: full access reads the disk, hides credentials, and writes only the workspace', {
    skip: !['linux', 'darwin'].includes(process.platform) || process.env.LIBRECHAT_CODE_LIVE_SRT_TESTS !== '1',
    timeout: 110_000,
}, async t => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'full-access-home-')));
    const root = join(home, 'project');
    const elsewhere = join(home, 'elsewhere');
    await Promise.all([root, elsewhere, join(home, '.ssh'), join(home, '.config', 'librechat', 'code'), join(home, 'vault')]
        .map(path => mkdir(path, { recursive: true })));
    await Promise.all([
        writeFile(join(home, 'notes.txt'), 'ordinary\n'),
        writeFile(join(home, '.ssh', 'id_test'), 'SECRET\n'),
        writeFile(join(home, '.npmrc'), 'SECRET\n'),
        writeFile(join(home, '.bashrc'), 'export TOKEN=SECRET\n'),
        writeFile(join(home, '.bash_profile'), 'export TOKEN=SECRET\n'),
        writeFile(join(home, '.zshenv'), 'export TOKEN=SECRET\n'),
        writeFile(join(home, '.zshrc'), 'export TOKEN=SECRET\n'),
        writeFile(join(home, '.config', 'librechat', 'code', 'machine.json'), 'SECRET\n'),
        writeFile(join(home, 'vault', 'credentials'), 'SECRET\n'),
        symlink(join(home, 'vault'), join(home, '.aws')),
        symlink('/dev/null', join(home, '.bash_history')),
    ]);
    const requests: string[] = [];
    const server = createServer((request, response) => { requests.push(request.url ?? ''); response.end('host service'); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const sandbox = new NativeSrtWorkspaceCommandSandbox({
        workspaceRoot: root,
        homeDirectory: home,
        commandPolicy: resolveNativeSrtCommandPolicy('full'),
        environment: { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: home },
    });
    t.after(async () => {
        await sandbox.close();
        server.closeAllConnections();
        server.close();
        await rm(home, { recursive: true, force: true });
    });
    const run = (command: string) => sandbox.execute({
        protocolVersion: 1, operation: 'execute_command', workspaceId: 'primary', command, timeoutMs: 30_000,
    });

    const ordinary = await run(`cat '${home}/notes.txt'`);
    assert.equal(ordinary.stdout, 'ordinary\n', ordinary.stderr);

    // An earlier absent location is hidden once it appears.
    await mkdir(join(home, '.kube'));
    await writeFile(join(home, '.kube', 'config'), 'SECRET\n');
    for (const path of ['.ssh/id_test', '.npmrc', '.config/librechat/code/machine.json', '.aws/credentials', 'vault/credentials', '.kube/config'])
        assert.doesNotMatch((await run(`cat '${home}/${path}'`)).stdout, /SECRET/, path);

    // Shell start files are hidden, and shells started by a command still start without complaint.
    for (const path of ['.bashrc', '.bash_profile', '.zshenv', '.zshrc'])
        assert.doesNotMatch((await run(`cat '${home}/${path}'`)).stdout, /SECRET/, path);
    for (const shell of ['bash -lc', 'bash -ic', 'zsh -c', 'zsh -lic']) {
        const started = await run(`command -v ${shell.split(' ')[0]} >/dev/null || { echo ok; exit 0; }; ${shell} 'echo ok; echo "token=$TOKEN"' 2>&1`);
        assert.equal(started.exitCode, 0, shell);
        assert.match(started.stdout, /^ok$/m, shell);
        assert.doesNotMatch(started.stdout, /SECRET|denied|not permitted/i, shell);
    }

    // A link that is pointed elsewhere takes the hiding with it, and its old target stays hidden.
    await mkdir(join(home, 'rotated'));
    await writeFile(join(home, 'rotated', 'credentials'), 'SECRET\n');
    await rm(join(home, '.aws'));
    await symlink(join(home, 'rotated'), join(home, '.aws'));
    for (const path of ['.aws/credentials', 'rotated/credentials', 'vault/credentials'])
        assert.doesNotMatch((await run(`cat '${home}/${path}'`)).stdout, /SECRET/, path);

    assert.equal((await run('echo made > made.txt && echo discarded > /dev/null')).exitCode, 0);
    assert.equal(await readFile(join(root, 'made.txt'), 'utf8'), 'made\n');
    for (const change of [
        `echo x > '${elsewhere}/new'`, `echo x >> '${home}/notes.txt'`, `rm -f '${home}/notes.txt'`,
        `echo x > '${home}/.bashrc'`, `mv '${home}/.ssh' '${home}/moved'`, `mkdir '${home}/.cache'`,
        `mv '${home}/vault' '${home}/open'`,
    ]) assert.notEqual((await run(change)).exitCode, 0, change);
    assert.equal(await readFile(join(home, 'notes.txt'), 'utf8'), 'ordinary\n');

    const cache = await run('mkdir -p "$npm_config_cache" && touch "$npm_config_cache/x" && echo "$npm_config_cache"');
    assert.equal(cache.exitCode, 0, cache.stderr);
    assert.ok(!cache.stdout.startsWith(home));

    const local = await run(`python3 -c "
import socket
server = socket.create_server(('127.0.0.1', 0))
client = socket.create_connection(server.getsockname())
print('local server works')"`);
    assert.equal(local.stdout, 'local server works\n', local.stderr);

    // --proxy and --noproxy '' ask the proxy outside the sandbox, which could reach these.
    for (const target of [`127.0.0.1:${address.port}`, `localhost:${address.port}`, '169.254.169.254', 'metadata.google.internal']) {
        const refused = await run(`curl -sS --max-time 10 --noproxy '' --proxy "$HTTP_PROXY" 'http://${target}/probe'`);
        assert.doesNotMatch(refused.stdout, /host service/, target);
    }
    assert.deepEqual(requests, []);

    const internet = await run('curl -sS --max-time 20 --retry 2 -o /dev/null -w "%{http_code}" https://registry.npmjs.org/');
    assert.equal(internet.stdout, '200', internet.stderr);

    if (process.platform === 'linux') {
        const socket = await run('python3 -c "import socket; socket.socket(socket.AF_UNIX)"');
        assert.match(socket.stderr, /PermissionError/);
    }
});
