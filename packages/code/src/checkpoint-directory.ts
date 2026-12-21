import { constants } from 'node:fs';
import { open, readlink, statfs } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';

import { readLinuxMountInfo } from './identity-mount.js';
import { ProcessLockBusyError, tryLockDescriptor } from './process-lock.js';

const MAX_PATH_BYTES = 4095;
const MAX_COMPONENTS = 64;
const DIRECTORY =
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const PROC_SUPER_MAGIC = 0x9fa0n;
const EXT4_SUPER_MAGIC = 0xef53n;
const XFS_SUPER_MAGIC = 0x58465342n;

interface CheckpointDirectory {
    readonly path: string;
    readonly dev: bigint;
    readonly ino: bigint;
    readonly mountId: string;
}

/**
 * Must complete isolation admission against all grants and keep them pinned
 * through the operation. A rejection must roll back any partial pins; on
 * success the reservation calls the returned release function even if its
 * subsequent revalidation or operation fails.
 */
type VerifyIsolation = (
    directory: CheckpointDirectory
) => Promise<() => void | Promise<void>>;

function components(path: string): string[] {
    if (
        typeof path !== 'string' ||
        path.length > MAX_PATH_BYTES ||
        Buffer.byteLength(path) > MAX_PATH_BYTES ||
        !path.startsWith('/') ||
        Buffer.from(path).toString('utf8') !== path ||
        path.includes('\0')
    ) {
        throw new Error('Invalid checkpoint directory path');
    }
    const parts = path.slice(1).split('/');
    if (
        parts.length > MAX_COMPONENTS ||
        parts.some(
            part =>
                !part ||
                part === '.' ||
                part === '..' ||
                Buffer.byteLength(part) > 255
        )
    ) {
        throw new Error('Invalid checkpoint directory path');
    }
    return parts;
}

function descriptor(handle: FileHandle): string {
    return `/proc/self/fd/${handle.fd}`;
}

function assertOwned(status: BigIntStats, uid: bigint): void {
    if (
        !status.isDirectory() ||
        status.uid !== uid ||
        (status.mode & 0o7777n) !== 0o700n
    ) {
        throw new Error(
            'Checkpoint directory must be owned by the worker with mode 0700'
        );
    }
}

async function openDirectory(
    parts: readonly string[],
    uid: bigint
): Promise<FileHandle> {
    let handle = await open('/', DIRECTORY);
    try {
        for (const part of parts) {
            const status = await handle.stat({ bigint: true });
            if (
                (status.uid !== 0n && status.uid !== uid) ||
                (status.mode & 0o022n) !== 0n
            ) {
                throw new Error('Untrusted checkpoint directory ancestor');
            }
            const parent = handle;
            handle = await open(`${descriptor(parent)}/${part}`, DIRECTORY);
            await parent.close();
        }
        return handle;
    } catch (error) {
        await handle.close();
        throw error;
    }
}

async function mountId(handle: FileHandle): Promise<string> {
    const info = await open(`/proc/self/fdinfo/${handle.fd}`, 'r');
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
            throw new Error('Cannot identify checkpoint directory mount');
        }
        return ids[0][1];
    } finally {
        await info.close();
    }
}

async function assertFilesystem(handle: FileHandle, id: string): Promise<void> {
    const { type } = await statfs(descriptor(handle), { bigint: true });
    if (type !== EXT4_SUPER_MAGIC && type !== XFS_SUPER_MAGIC) {
        throw new Error(
            'Checkpoint directory requires a local ext4 or XFS filesystem'
        );
    }
    // The magic is shared by ext2/3/4; use the pinned descriptor's mount ID,
    // not the path or device alone, to corroborate the mounted driver.
    const matches = (await readLinuxMountInfo())
        .split('\n')
        .filter(line => line.startsWith(`${id} `));
    const filesystem = type === EXT4_SUPER_MAGIC ? 'ext4' : 'xfs';
    if (
        matches.length !== 1 ||
        matches[0].split(' - ')[1]?.split(' ')[0] !== filesystem
    ) {
        throw new Error(
            'Checkpoint directory requires a local ext4 or XFS filesystem'
        );
    }
}

async function revalidate(
    handle: FileHandle,
    directory: CheckpointDirectory,
    parts: readonly string[],
    uid: bigint
): Promise<void> {
    const current = await openDirectory(parts, uid);
    try {
        const status = await current.stat({ bigint: true });
        assertOwned(status, uid);
        assertOwned(await handle.stat({ bigint: true }), uid);
        if (
            status.dev !== directory.dev ||
            status.ino !== directory.ino ||
            (await mountId(current)) !== directory.mountId ||
            !(
                await readlink(descriptor(current), { encoding: 'buffer' })
            ).equals(Buffer.from(directory.path))
        ) {
            throw new Error('Checkpoint directory changed during reservation');
        }
    } finally {
        await current.close();
    }
}

/**
 * Reserves an existing directory against cooperating processes only. Assumes
 * trusted Linux procfs and mount administration. Ownership, inode checks and
 * flock are not isolation from the worker UID, privileged actors or aliases;
 * the mandatory verifier supplies admission and pins the grant set.
 * The operation gets a borrowed descriptor path and handle, valid only until
 * it settles. Await all operations on them and never expose, close, retain or
 * duplicate the handle; this reservation owns it and its lock.
 */
export async function withCheckpointDirectory<T>(
    path: string,
    verifyIsolation: VerifyIsolation,
    operation: (descriptorPath: string, handle: FileHandle) => Promise<T>
): Promise<T> {
    if (process.platform !== 'linux' || process.geteuid === undefined) {
        throw new Error('Checkpoint directory reservation requires Linux');
    }
    const parts = components(path);
    if (
        (await statfs('/proc/self/fd', { bigint: true })).type !==
        PROC_SUPER_MAGIC
    ) {
        throw new Error('Checkpoint directory reservation requires procfs');
    }
    const uid = BigInt(process.geteuid());
    const handle = await openDirectory(parts, uid);
    try {
        const status = await handle.stat({ bigint: true });
        assertOwned(status, uid);
        const { dev, ino } = status;
        const id = await mountId(handle);
        const directory = Object.freeze({ path, dev, ino, mountId: id });
        await assertFilesystem(handle, id);
        if (!(await tryLockDescriptor(handle.fd))) {
            throw new ProcessLockBusyError(
                'Checkpoint directory reservation is active'
            );
        }
        await revalidate(handle, directory, parts, uid);
        const release = await verifyIsolation(directory);
        if (typeof release !== 'function')
            throw new Error(
                'Checkpoint isolation verifier did not return a release function'
            );
        try {
            await revalidate(handle, directory, parts, uid);
            return await operation(descriptor(handle), handle);
        } finally {
            await release();
        }
    } finally {
        await handle.close();
    }
}
