import assert from 'node:assert/strict';
import test from 'node:test';

import { checkCommandTools, formatToolReport } from './prerequisites.js';

function machine(failing: string[], outputs: Record<string, string> = {}) {
  return async (command: string, args: readonly string[]) => {
    const key = [command, ...args].join(' ');
    const fails = failing.some(name => name === command || key.startsWith(`${name} `));
    return { code: fails ? 1 : 0, output: outputs[command] ?? '' };
  };
}

test('a ready Linux machine passes and shows the sandbox test', async () => {
  const report = await checkCommandTools('linux', machine([]));
  assert.equal(report.fix, undefined);
  assert.match(formatToolReport(report), /ok {7}sandbox test/);
});

test('missing Linux tools become one command for the package manager in use', async () => {
  const apt = await checkCommandTools('linux', machine(['bwrap', 'socat', 'rg']));
  assert.equal(apt.fix, 'sudo apt-get update && sudo apt-get install -y bubblewrap socat ripgrep');
  assert.match(formatToolReport(apt), /missing {2}ripgrep/);
  const dnf = await checkCommandTools('linux', machine(['rg', 'apt-get']));
  assert.equal(dnf.fix, 'sudo dnf install -y ripgrep');
  const none = await checkCommandTools('linux', machine(['rg', 'apt-get', 'dnf', 'pacman', 'zypper']));
  assert.equal(none.fix, 'Install these with your package manager: ripgrep');
});

test('a machine that refuses the sandbox gets the AppArmor fix only when that is the cause', async () => {
  const ubuntu = await checkCommandTools('linux', machine(['bwrap --unshare-user'], { sysctl: '1\n' }));
  assert.match(ubuntu.fix ?? '', /apparmor_parser/);
  assert.equal(ubuntu.tools.at(-1)?.ok, false);
  const other = await checkCommandTools('linux', machine(['bwrap --unshare-user'], { sysctl: '0\n', bwrap: 'bwrap: No permissions\n' }));
  assert.match(other.fix ?? '', /does not let bubblewrap create a sandbox: bwrap: No permissions/);
});

test('macOS never starts the git stub that opens an install dialog', async () => {
  const started: string[] = [];
  const report = await checkCommandTools('darwin', async command => {
    started.push(command);
    return { code: command === 'xcode-select' ? 2 : 0, output: '' };
  });
  assert.deepEqual(started, ['xcode-select']);
  assert.equal(report.fix, 'xcode-select --install');
});

test('Windows is pointed to WSL2', async () => {
  assert.match((await checkCommandTools('win32', machine([]))).fix ?? '', /WSL2/);
});
