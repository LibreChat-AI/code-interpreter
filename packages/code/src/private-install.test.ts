import assert from 'node:assert/strict';
import { appendFile, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { detachInstalledFiles } from './private-install.js';

async function fixture(t: test.TestContext) {
    const root = await mkdtemp(join(tmpdir(), 'private-install-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const modules = join(root, 'global', 'node_modules');
    /** Installs a file the way Bun does on Linux: linked to the cache and to a project. */
    const share = async (name: string, contents: string, mode = 0o644) => {
        const [path, project] = [join(modules, name), join(root, 'project', name)];
        await mkdir(dirname(path), { recursive: true });
        await mkdir(dirname(project), { recursive: true });
        await writeFile(project, contents, { mode });
        await link(project, path);
        return { path, project };
    };
    return { root, modules, share };
}

test('a project can no longer change worker or dependency files it shared', {
    skip: process.platform === 'win32',
}, async t => {
    const { modules, share } = await fixture(t);
    await share('@librechat/code/package.json', '{"dependencies":{"direct":"1"}}');
    await share('direct/package.json', '{"optionalDependencies":{"native":"1","absent":"1"}}');
    await share('native/package.json', '{}');
    const files = [
        await share('@librechat/code/dist/cli.js', 'cli'),
        await share('direct/lib/index.js', 'direct'),
        await share('native/helper', 'native', 0o755),
    ];
    const other = await share('unrelated/index.js', 'unrelated');
    const worker = join(modules, '@librechat/code');
    assert.equal(detachInstalledFiles(worker), 6);
    for (const { path, project } of files) {
        const before = await readFile(path, 'utf8');
        await appendFile(project, 'changed');
        assert.equal(await readFile(path, 'utf8'), before);
        assert.equal((await stat(path)).nlink, 1);
        assert.equal((await stat(path)).mode, (await stat(project)).mode);
    }
    assert.equal((await stat(other.path)).nlink, 2);
    assert.deepEqual((await readdir(join(modules, 'native'))).sort(), ['helper', 'package.json']);
    assert.equal(detachInstalledFiles(worker), 0);
});

test('dependencies are found through symlinked package stores', {
    skip: process.platform === 'win32',
}, async t => {
    const { root, share } = await fixture(t);
    const store = (await share('.store/code/node_modules/code/package.json', '{"dependencies":{"direct":"1"}}')).path;
    const direct = await share('.store/direct/node_modules/direct/package.json', '{}');
    await symlink(dirname(direct.path), join(dirname(store), '..', 'direct'));
    await symlink(dirname(store), join(root, 'code'));
    assert.equal(detachInstalledFiles(join(root, 'code')), 2);
    assert.equal((await stat(direct.path)).nlink, 1);
});
