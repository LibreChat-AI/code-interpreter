import { homedir } from 'node:os';
import { lstat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import { assertPrivateStorageAncestors } from './private-storage.js';

/** Where the worker keeps its key, settings, files and the markers that stop it after a lost command. */
const STATE_FOLDERS = ['.config/librechat', '.local/state/librechat', '.local/share/librechat'];

const shellWord = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

async function sharedFolders(home: string): Promise<string[]> {
  const candidates = new Set([home]);
  for (const folder of STATE_FOLDERS) {
    for (let path = join(home, folder); relative(home, path) !== ''; path = dirname(path)) candidates.add(path);
  }
  const shared = await Promise.all([...candidates].map(async path => {
    const metadata = await lstat(path).catch(() => undefined);
    return metadata?.isDirectory() && metadata.uid === process.getuid?.() && (metadata.mode & 0o022) !== 0;
  }));
  return [...candidates].filter((_, index) => shared[index]).sort((a, b) => a.split(sep).length - b.split(sep).length);
}

/**
 * The worker refuses state another account could replace. A login umask of 002, usual on Ubuntu,
 * leaves folders such as `~/.local` that way, so setup says how to fix it before it pairs.
 */
export async function privateFolderFix(home: string = homedir()): Promise<string | undefined> {
  try {
    for (const folder of STATE_FOLDERS) await assertPrivateStorageAncestors(join(home, folder), true);
    return undefined;
  } catch (error) {
    const shared = await sharedFolders(home);
    if (shared.length === 0) throw error;
    return `chmod go-w ${shared.map(shellWord).join(' ')}`;
  }
}
