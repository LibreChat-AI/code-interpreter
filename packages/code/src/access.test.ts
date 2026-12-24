import assert from 'node:assert/strict';
import test from 'node:test';

import { ACCESS_LEVELS, accessGrants, accessLevelOf, askAccess, describeAccess } from './access.js';

function answering(...answers: string[]) {
  let written = '';
  return {
    prompts: {
      ask: async (message: string) => {
        written += message;
        const answer = answers.shift();
        assert.notEqual(answer, undefined, 'unexpected question');
        return answer!;
      },
      write: (message: string) => { written += message; },
    },
    written: () => written,
    left: () => answers.length,
  };
}

test('every level maps to its own grants and back', () => {
  for (const level of ACCESS_LEVELS) assert.equal(accessLevelOf(accessGrants(level)), level);
  assert.deepEqual(accessGrants('run'), { allowWorkspaceWrites: true, allowWorkspaceCommands: true });
  assert.equal(accessGrants('full').commandPolicy, 'full');
  const mixed = { allowWorkspaceWrites: false, allowWorkspaceCommands: true };
  assert.equal(accessLevelOf(mixed), undefined);
  assert.match(describeAccess(mixed), /file changes off, commands on/);
});

test('Enter chooses contained commands, and numbers and names choose the rest', async () => {
  for (const [answer, level] of [['', 'run'], ['1', 'read'], ['2', 'edit'], ['3', 'run'], ['Edit', 'edit']])
    assert.equal(await askAccess(answering(answer).prompts), level);
});

test('full access needs the word typed out, and anything else asks again', async () => {
  const typed = answering('4', 'full');
  assert.equal(await askAccess(typed.prompts), 'full');
  assert.match(typed.written(), /read files outside the folder and send them/);
  for (const slip of ['', 'y', 'yes', '4']) {
    const slipped = answering('4', slip, '1');
    assert.equal(await askAccess(slipped.prompts), 'read');
    assert.equal(slipped.left(), 0);
  }
});

test('an unknown answer is asked again rather than guessed', async () => {
  const wrong = answering('5', '0', '-1', 'all', '1.5', '2');
  assert.equal(await askAccess(wrong.prompts), 'edit');
  assert.equal(wrong.left(), 0);
});
