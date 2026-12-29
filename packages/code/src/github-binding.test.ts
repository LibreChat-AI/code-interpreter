import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';

import {
  acceptedRepositoryValues,
  bindRememberedRepositories,
  bindRepositories,
  parseAcceptedRepository,
} from './github-binding.js';

const host = 'github.com';

function bind(
  remembered: Record<string, string | null> | undefined,
  current: Array<[string, string | undefined]>,
  accepted: Array<[string, string]> = [],
) {
  return bindRepositories({ host, remembered, current: new Map(current), accepted: new Map(accepted) });
}

test('a folder keeps the repository this worker first saw there', () => {
  const first = bind(undefined, [['/work/app', 'owner/app'], ['/work/notes', undefined]]);
  assert.deepEqual([...first.repositories], [['/work/app', 'owner/app'], ['/work/notes', undefined]]);
  assert.deepEqual(first.remembered, { '/work/app': 'owner/app', '/work/notes': null });
  assert.deepEqual(first.notices, []);

  // Upper and lower case name the same repository.
  const same = bind(first.remembered, [['/work/app', 'Owner/App'], ['/work/notes', undefined]]);
  assert.equal(same.repositories.get('/work/app'), 'Owner/App');
  assert.deepEqual(same.remembered, first.remembered);
  assert.deepEqual(same.notices, []);
});

test('another repository in a folder gets no token until its owner accepts it by name', () => {
  const remembered = { '/work/app': 'owner/app' };
  const changed = bind(remembered, [['/work/app', 'other/secrets']]);
  assert.equal(changed.repositories.get('/work/app'), undefined);
  assert.deepEqual(changed.remembered, remembered);
  assert.equal(changed.notices.length, 1);
  assert.match(changed.notices[0], /^GitHub: \/work\/app now has origin other\/secrets\. This worker first saw owner\/app there\./);
  assert.match(changed.notices[0], /--github-accept-repository '\/work\/app=other\/secrets' /);
  assert.match(changed.notices[0], /LIBRECHAT_CODE_GITHUB_ACCEPT_REPOSITORY='\/work\/app=other\/secrets'\)/);

  const accepted = bind(remembered, [['/work/app', 'other/secrets']], [['/work/app', 'Other/Secrets']]);
  assert.equal(accepted.repositories.get('/work/app'), 'other/secrets');
  assert.deepEqual(accepted.remembered, { '/work/app': 'other/secrets' });
  assert.deepEqual(accepted.notices, ['GitHub: /work/app is now bound to other/secrets.']);

  // The same value left in a service accepts nothing more once origin changes again.
  const again = bind(accepted.remembered, [['/work/app', 'third/place']], [['/work/app', 'other/secrets']]);
  assert.equal(again.repositories.get('/work/app'), undefined);
  assert.deepEqual(again.remembered, accepted.remembered);
  assert.match(again.notices[0], /names other\/secrets for \/work\/app, but its origin names third\/place\. Nothing was accepted\./);
  assert.match(again.notices[1], /now has origin third\/place\. This worker first saw other\/secrets there\./);

  // Left in place while origin stays as accepted, it says nothing.
  assert.deepEqual(bind(accepted.remembered, [['/work/app', 'other/secrets']], [['/work/app', 'other/secrets']]).notices, []);
});

test('a folder first seen without a repository needs the same yes when one appears', () => {
  const remembered = { '/work/notes': null };
  const appeared = bind(remembered, [['/work/notes', 'owner/app']]);
  assert.equal(appeared.repositories.get('/work/notes'), undefined);
  assert.deepEqual(appeared.remembered, remembered);
  assert.match(appeared.notices[0], /now has origin owner\/app\. This worker first saw no repository there\./);

  const accepted = bind(remembered, [['/work/notes', 'owner/app']], [['/work/notes', 'owner/app']]);
  assert.equal(accepted.repositories.get('/work/notes'), 'owner/app');
  assert.deepEqual(accepted.remembered, { '/work/notes': 'owner/app' });
});

test('a folder whose origin is gone keeps what was remembered and gets no token', () => {
  const remembered = { '/work/app': 'owner/app' };
  const gone = bind(remembered, [['/work/app', undefined]], [['/work/app', 'owner/app']]);
  assert.equal(gone.repositories.get('/work/app'), undefined);
  assert.deepEqual(gone.remembered, remembered);
  assert.match(gone.notices[0], /names owner\/app for \/work\/app, but its origin names no repository on github\.com\. Nothing was accepted\./);
  assert.equal(gone.notices.length, 1);

  // The repository it had is bound again without a question.
  assert.equal(bind(remembered, [['/work/app', 'owner/app']]).repositories.get('/work/app'), 'owner/app');
});

test('another host than github.com is part of the name', () => {
  const bound = bindRepositories({
    host: 'git.example.test',
    remembered: { '/work/app': 'owner/app' },
    current: new Map([['/work/app', 'owner/app']]),
    accepted: new Map(),
  });
  assert.equal(bound.repositories.get('/work/app'), undefined);
  assert.match(bound.notices[0], /now has origin git\.example\.test\/owner\/app\. This worker first saw owner\/app there\./);
  assert.match(bound.notices[0], /'\/work\/app=git\.example\.test\/owner\/app'/);
});

test('a value to accept names a folder and a checked repository', () => {
  assert.deepEqual(parseAcceptedRepository('/work/a=b/app=owner/app'), { folder: '/work/a=b/app', repository: 'owner/app' });
  assert.deepEqual(parseAcceptedRepository('/work/app=git.example.test/owner/app').repository, 'git.example.test/owner/app');
  for (const value of ['/work/app', '=owner/app', '/work/app=owner', '/work/app=https://user:secret@github.com/owner/app', '/work/app=owner/app\n']) {
    assert.throws(() => parseAcceptedRepository(value), /--github-accept-repository takes "<folder>=<owner>\/<name>"/, value);
  }
  assert.deepEqual(
    acceptedRepositoryValues(
      ['run', '--github-accept-repository', '/a=o/a', '--github-accept-repository=/b=o/b'],
      { LIBRECHAT_CODE_GITHUB_ACCEPT_REPOSITORY: ' /c=o/c ' },
    ),
    ['/a=o/a', '/b=o/b', '/c=o/c'],
  );
  assert.deepEqual(acceptedRepositoryValues(['run'], { LIBRECHAT_CODE_GITHUB_ACCEPT_REPOSITORY: '' }), []);
});

async function state(t: TestContext): Promise<{ base: string; path: string; folder: string }> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'github-binding-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  await chmod(base, 0o700);
  const folder = join(base, 'project');
  await mkdir(folder);
  return { base, path: join(base, 'state', 'github-repositories', 'worker.json'), folder };
}

test('the binding is kept in the worker\'s own file between starts', { skip: process.platform === 'win32' }, async t => {
  const { path, folder } = await state(t);
  const start = (repository: string | undefined, accepted: string[] = []) =>
    bindRememberedRepositories({ path, host, current: new Map([[folder, repository]]), accepted });

  const first = await start('owner/app');
  assert.equal(first.repositories.get(folder), 'owner/app');
  assert.match(first.notices[0], /has not remembered a repository for its folders yet\. Each folder is bound anew/);
  assert.equal(first.directory, join(path, '..'));
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { version: 1, folders: { [folder]: 'owner/app' } });

  const unchanged = await start('owner/app');
  assert.deepEqual(unchanged.notices, []);
  assert.equal(unchanged.repositories.get(folder), 'owner/app');

  const changed = await start('other/secrets');
  assert.equal(changed.repositories.get(folder), undefined);
  assert.equal(changed.notices.length, 1);

  // The folder may be given as the owner types it.
  const accepted = await start('other/secrets', [`${folder}/../project=other/secrets`]);
  assert.equal(accepted.repositories.get(folder), 'other/secrets');
  assert.deepEqual(accepted.notices, [`GitHub: ${folder} is now bound to other/secrets.`]);
  assert.deepEqual((await start('other/secrets')).notices, []);

  const elsewhere = await start('other/secrets', ['/not/a/folder=other/secrets']);
  assert.match(elsewhere.notices[0], /names \/not\/a\/folder, which is not one of this worker's folders\. Nothing was accepted\./);
});

test('a state file that cannot be read binds every folder anew and says so', { skip: process.platform === 'win32' }, async t => {
  const { path, folder } = await state(t);
  const start = (repository: string) =>
    bindRememberedRepositories({ path, host, current: new Map([[folder, repository]]), accepted: [] });
  await start('owner/app');

  await writeFile(path, '{"version":1,"folders":{"/x":"https://user:secret@github.com/o/n"}}', { mode: 0o600 });
  const unreadable = await start('other/secrets');
  assert.equal(unreadable.repositories.get(folder), 'other/secrets');
  assert.match(unreadable.notices[0], /could not be read\. Each folder is bound anew to the repository its origin names now\./);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { version: 1, folders: { [folder]: 'other/secrets' } });
});

test('a state file inside one of the folders is not used', { skip: process.platform === 'win32' }, async t => {
  const { folder } = await state(t);
  const path = join(folder, '.state', 'worker.json');
  const bound = await bindRememberedRepositories({ path, host, current: new Map([[folder, 'owner/app']]), accepted: [] });
  assert.equal(bound.repositories.get(folder), 'owner/app');
  assert.equal(bound.directory, undefined);
  assert.match(bound.notices[0], /keeps its own files inside one of its folders/);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
});
