import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';

import { BridgeProtocolError } from './protocol.js';

const MOUNTINFO_MAX_BYTES = 4 * 1024 * 1024;

function decode(path: string): string {
  if (!path?.startsWith('/') || /\\(?!040|011|012|134)/.test(path))
    throw new BridgeProtocolError('Cannot verify identity mount status: malformed /proc/self/mountinfo');
  return path.replace(/\\(040|011|012|134)/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

/** mountinfo describes this process's namespace, including same-device bind mounts. */
interface Mount { id: string; dev: string; root: string | null; path: string }

function* mounts(mountinfo: string): Generator<Mount> {
  for (const line of mountinfo.trimEnd().split('\n')) {
    const fields = line.split(' ');
    const separator = fields.indexOf('-', 6);
    if (
      separator < 6 || fields.length !== separator + 4 ||
      !/^\d+$/.test(fields[0] ?? '') || !/^\d+$/.test(fields[1] ?? '') ||
      !/^\d+:\d+$/.test(fields[2] ?? '')
    ) throw new BridgeProtocolError('Cannot verify identity mount status: malformed /proc/self/mountinfo');
    // Linux prints nsfs bind roots as namespace handles, not filesystem paths.
    const opaque = fields[separator + 1] === 'nsfs' && /^[a-z_]+:\[[0-9]+\]$/.test(fields[3]);
    yield { id: fields[0], dev: fields[2], root: opaque ? null : decode(fields[3]), path: decode(fields[4]) };
  }
}

export function identityIsMountPoint(mountinfo: string, entryPath: string, includeDescendants = false): boolean {
  let mounted = false;
  for (const { path } of mounts(mountinfo)) {
    if (path === entryPath || (includeDescendants && path.startsWith(entryPath + '/'))) mounted = true;
  }
  return mounted;
}

/** Reject mount boundaries in a grant, and aliases of its ancestors. A self-bind
 * at an ancestor can preserve the exact mapping (e.g. a private mount namespace).
 * The caller still owns trusted administration of the namespace and all grants. */
export function identityHasRedirectedMount(mountinfo: string, entry: string): boolean {
  return unredirectedMountId(mountinfo, entry) === undefined;
}

export function unredirectedMountId(mountinfo: string, entry: string): string | undefined {
  const ancestors: Mount[] = [];
  for (const mount of mounts(mountinfo)) {
    if (mount.path === entry || mount.path.startsWith(entry + '/')) return;
    if (mount.path === '/' || entry.startsWith(mount.path + '/')) ancestors.push(mount);
  }
  ancestors.sort((a, b) => a.path.length - b.path.length);
  const base = ancestors[0];
  if (base?.path !== '/' || base.root == null) return;
  if (ancestors.slice(1).some((mount, index) => {
    const parent = ancestors[index];
    return mount.root == null || parent.root == null ||
      mount.path === parent.path || mount.dev !== parent.dev ||
      mount.root !== join(parent.root, relative(parent.path, mount.path));
  })) return;
  return ancestors.at(-1)?.id;
}

export async function assertIdentityIsNotMountPoint(path: string): Promise<void> {
  // Resolve the parent, not the leaf: rename replaces a leaf symlink itself.
  const entryPath = join(await realpath(dirname(path)), basename(path));
  if (process.platform === 'darwin') {
    const metadata = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    // A missing entry cannot be mounted; rename replaces a symlink itself.
    if (metadata === undefined || metadata.isSymbolicLink()) return;
    const { macOsMountPoint } = await import('./macos-storage.js');
    if (await realpath(macOsMountPoint(entryPath)) === entryPath) {
      throw new BridgeProtocolError(`Bridge identity path ${path} is a mount point and cannot be atomically replaced.`);
    }
    return;
  }
  const content = await readLinuxMountInfo();
  if (identityIsMountPoint(content, entryPath)) {
    throw new BridgeProtocolError(
      `Bridge identity path ${path} is a mount point and cannot be atomically replaced. ` +
        'Mount its containing directory instead, or choose an unmounted identity file.',
    );
  }
}

export async function readLinuxMountInfo(): Promise<string> {
  try {
    const handle = await open('/proc/self/mountinfo', 'r');
    try {
      const buffer = Buffer.alloc(MOUNTINFO_MAX_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > MOUNTINFO_MAX_BYTES) throw new Error('mount table exceeds limit');
      return buffer.toString('utf8', 0, length);
    } finally {
      await handle.close();
    }
  } catch {
    throw new BridgeProtocolError(
      'Cannot verify identity mount status: /proc/self/mountinfo must be readable ' +
        'and no larger than 4 MiB. Use an environment with procfs available.',
    );
  }
}

export async function readLinuxMountId(fd: number): Promise<string> {
    const info = await open(`/proc/self/fdinfo/${fd}`, 'r');
    try {
        const limit = 4096;
        const buffer = Buffer.alloc(limit);
        let length = 0;
        while (length < limit) {
            const { bytesRead } = await info.read(
                buffer,
                length,
                limit - length,
                null
            );
            if (bytesRead === 0) break;
            length += bytesRead;
        }
        const ids = [
            ...buffer
                .toString('ascii', 0, length)
                .matchAll(/^mnt_id:\s*([0-9]+)$/gm),
        ];
        if (length === limit || ids.length !== 1) {
            throw new Error('Cannot identify descriptor mount');
        }
        return ids[0][1];
    } finally {
        await info.close();
    }
}
