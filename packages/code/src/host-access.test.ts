import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { hostCredentialPaths, isAllowedOutboundHost, packageCacheVariables, windowsUserDirectories } from './host-access.js';

test('open internet still excludes metadata services and the host itself', async () => {
  const unresolved = async (): Promise<string[]> => { throw new Error('must not resolve an address'); };
  for (const host of [
    '127.0.0.1', '127.9.9.9', '0.0.0.0', '169.254.169.254', '100.100.100.200', '168.63.129.16', '::1', '[::1]', '::',
    '::ffff:169.254.169.254', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe', 'fe80::1', 'fd00:ec2::254',
    'localhost', 'LOCALHOST.', 'app.localhost', 'metadata.google.internal', 'metadata.google.internal.',
  ]) assert.equal(await isAllowedOutboundHost(host, unresolved), false, host);
  for (const host of ['93.184.216.34', '192.168.1.20', '10.0.0.5', '2606:4700::1111'])
    assert.equal(await isAllowedOutboundHost(host, unresolved), true, host);
});

test('a public name that points at an internal address is refused', async () => {
  const to = (...addresses: string[]) => async () => addresses;
  assert.equal(await isAllowedOutboundHost('example.com', to('93.184.216.34')), true);
  assert.equal(await isAllowedOutboundHost('rebind.example', to('169.254.169.254')), false);
  assert.equal(await isAllowedOutboundHost('rebind.example', to('93.184.216.34', '127.0.0.1')), false);
  assert.equal(await isAllowedOutboundHost('2852039166', to('169.254.169.254')), false);
  assert.equal(await isAllowedOutboundHost('unknown.example', async () => { throw new Error('ENOTFOUND'); }), true);
});

test('credential locations cover keys, cloud and package sign-ins, browsers, and the worker itself', () => {
  for (const platform of ['linux', 'darwin'] as const) {
    const paths = hostCredentialPaths('/home/person', platform);
    for (const path of ['.ssh', '.aws', '.npmrc', '.netrc', '.git-credentials', '.config/gh', '.config/librechat', '.local/state/librechat', '.bash_history'])
      assert.ok(paths.includes(`/home/person/${path}`), path);
    assert.equal(new Set(paths).size, paths.length);
    assert.ok(!paths.some(path => '/home/person/.local/share/librechat/code/workspaces/x'.startsWith(`${path}/`)));
  }
  assert.ok(hostCredentialPaths('/Users/person', 'darwin').includes('/Users/person/Library/Keychains'));
  assert.ok(hostCredentialPaths('/home/person', 'linux').includes('/home/person/.mozilla'));
  // Key files of encryption tools, shell start files and history databases are listed on both.
  for (const platform of ['linux', 'darwin'] as const) {
    const paths = hostCredentialPaths('/home/person', platform);
    for (const path of ['.config/sops', '.age', '.zshrc', '.bashrc', '.profile', '.local/share/atuin', '.config/github-copilot'])
      assert.ok(paths.includes(`/home/person/${path}`), path);
  }
});

test('package caches all live below the private directory', () => {
  for (const path of Object.values(packageCacheVariables('/scratch'))) assert.ok(path.startsWith('/scratch/cache'));
});

test('Windows home directories are found on mounted drives only', async t => {
  const mounts = await mkdtemp(join(tmpdir(), 'host-access-'));
  t.after(() => rm(mounts, { recursive: true, force: true }));
  await Promise.all(['c/Users', 'd/data', 'wsl/Users'].map(path => mkdir(join(mounts, path), { recursive: true })));
  assert.deepEqual(await windowsUserDirectories(mounts), [join(mounts, 'c', 'Users')]);
  assert.deepEqual(await windowsUserDirectories(join(mounts, 'absent')), []);
});
