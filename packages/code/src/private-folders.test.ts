import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { privateFolderFix } from './private-folders.js';

test('folders other accounts can write to get one command that fixes them', async t => {
  // Beside the account's own files: /tmp is not a place this worker keeps state.
  const home = await realpath(await mkdtemp(join(homedir(), ".lc-private-folders it's-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  assert.equal(await privateFolderFix(home), undefined);

  await mkdir(join(home, '.local', 'state'), { recursive: true });
  await chmod(join(home, '.local'), 0o775);
  await chmod(join(home, '.local', 'state'), 0o775);
  const fix = await privateFolderFix(home);
  assert.match(fix ?? '', /^chmod go-w '.*\.local' '.*\.local\/state'$/);
  execFileSync('/bin/sh', ['-c', fix ?? 'exit 1']);
  assert.equal(await privateFolderFix(home), undefined);
});
