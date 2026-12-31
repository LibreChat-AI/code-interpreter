import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';

test('the service itself loads nothing but Node and its own files', async () => {
    const directory = new URL('../src/', import.meta.url);
    for (const name of await readdir(directory)) {
        const source = await readFile(new URL(name, directory), 'utf8');
        for (const [, from] of source.matchAll(
            /(?:from|import\(?)\s*['"]([^'"]+)['"]/g
        ))
            assert.match(from!, /^(node:|\.\/)/, `${name} loads ${from}`);
    }
});

test('the package of the programs is the only dependency, in an exact version', async () => {
    const { dependencies } = JSON.parse(
        await readFile(new URL('../package.json', import.meta.url), 'utf8')
    );
    assert.deepEqual(Object.keys(dependencies), ['@librechat/documents']);
    assert.match(dependencies['@librechat/documents'], /^\d+\.\d+\.\d+$/);
    const { packages } = JSON.parse(
        await readFile(new URL('../package-lock.json', import.meta.url), 'utf8')
    );
    assert.match(
        packages['node_modules/@librechat/documents'].resolved,
        /^https:\/\/registry\.npmjs\.org\//
    );
});
