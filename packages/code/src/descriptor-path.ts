import { fstatSync } from 'node:fs';

/**
 * A path for listing the directory held by `fd`, even after its name is replaced.
 * macOS refuses to list `/dev/fd/N`, so use the volume file system, which names a
 * directory by device and inode. The open descriptor keeps that inode from being reused.
 */
export function heldDirectoryPath(fd: number): string {
    if (process.platform !== 'darwin') return `/proc/self/fd/${fd}`;
    const { dev, ino } = fstatSync(fd, { bigint: true });
    return `/.vol/${dev}/${ino}`;
}
