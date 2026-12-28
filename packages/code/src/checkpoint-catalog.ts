import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';

const ceiling = 1024 * 1024;
const magic = Buffer.from('librechat/checkpoint-catalog/v1\0');
const header = magic.length + 32;
const catalog = 'catalog';
const temporary = '.catalog.tmp';

function checksum(payload: Buffer): Buffer {
    return createHash('sha256').update(magic).update(payload).digest();
}

function encode(payload: Buffer): Buffer {
    if (!payload.length || payload.length > ceiling - header) {
        throw new Error('Invalid checkpoint catalog payload size');
    }
    const bytes = Buffer.alloc(header + payload.length);
    magic.copy(bytes);
    payload.copy(bytes, header);
    checksum(bytes.subarray(header)).copy(bytes, magic.length);
    return bytes;
}

async function read(path: string): Promise<Buffer> {
    const uid = process.geteuid?.();
    const file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
        const info = await file.stat();
        const { size, mode, uid: owner, nlink } = info;
        if (
            !info.isFile() ||
            owner !== uid ||
            (mode & 0o7777) !== 0o600 ||
            nlink !== 1 ||
            size <= header ||
            size > ceiling
        ) {
            throw new Error('Invalid checkpoint catalog file');
        }
        const bytes = Buffer.alloc(size);
        let offset = 0;
        while (offset < size) {
            const { bytesRead } = await file.read(
                bytes,
                offset,
                size - offset,
                offset
            );
            if (!bytesRead) throw new Error('Truncated checkpoint catalog');
            offset += bytesRead;
        }
        const payload = bytes.subarray(header);
        if (
            (await file.stat()).size !== size ||
            !bytes.subarray(0, magic.length).equals(magic) ||
            !bytes.subarray(magic.length, header).equals(checksum(payload))
        ) {
            throw new Error('Invalid checkpoint catalog checksum or version');
        }
        return payload;
    } finally {
        await file.close();
    }
}

async function assertAbsent(path: string): Promise<void> {
    try {
        await lstat(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
    }
    throw new Error('Checkpoint catalog already exists');
}

/**
 * Internal opaque storage, not retention policy. The caller validates payload
 * semantics and supplies a borrowed, syncable Linux directory handle on a
 * supported durable local filesystem and trusted procfs. It must hold an
 * exclusive lease for the entire use of this instance, keep the directory
 * private from all tools, and allow no other catalog instance or writer to
 * access it concurrently. Never retain this object past that lease.
 *
 * A leftover temp is not a catalog. It blocks writes without blocking reads
 * of a valid catalog. Only separate recovery may assess or remove it.
 */
export class CheckpointCatalog {
    private busy = false;
    private failed = false;

    private constructor(private readonly root: FileHandle) {}

    /** For a known new catalog only, never a fallback when reopening fails. */
    static async initialize(
        root: FileHandle,
        payload: Buffer
    ): Promise<CheckpointCatalog> {
        const store = new CheckpointCatalog(root);
        await store.publish(encode(payload), true);
        return store;
    }

    /** Revalidate the published file and confirm the directory entry is durable. */
    static async open(root: FileHandle): Promise<CheckpointCatalog> {
        const store = new CheckpointCatalog(root);
        await store.read();
        await root.sync();
        return store;
    }

    /**
     * Discard only an unpublished replacement, never complete initialization or
     * promote staging bytes. Returns false when there was nothing to discard.
     * The caller must retain the same exclusive lease and open handle through
     * validation and directory sync. The trusted validator must not reenter
     * catalog operations, mutate the directory, or release the handle or lease.
     */
    static async recoverInterruptedReplacement(
        root: FileHandle,
        validate: (payload: Buffer) => boolean | Promise<boolean>
    ): Promise<boolean> {
        return new CheckpointCatalog(root).run(async directory => {
            const payload = await read(`${directory}/${catalog}`);
            if ((await validate(payload)) !== true) {
                throw new Error('Invalid checkpoint catalog semantics');
            }

            const path = `${directory}/${temporary}`;
            const info = await lstat(path).catch(
                (error: NodeJS.ErrnoException) => {
                    if (error.code === 'ENOENT') return null;
                    throw error;
                }
            );
            if (info) {
                // A crash before chmod/write can leave a umask-restricted mode
                // and any size from zero to the full record. Do not read it.
                if (
                    !info.isFile() ||
                    info.uid !== process.geteuid?.() ||
                    (info.mode & 0o7777 & ~0o600) !== 0 ||
                    info.nlink !== 1 ||
                    info.size > ceiling
                ) {
                    throw new Error(
                        'Invalid checkpoint catalog temporary file'
                    );
                }
                // Linux unlinks by name, not inode. The lease and private
                // directory exclude swaps between lstat and unlink.
                await unlink(path);
            }
            // Also sync on a retry after an unlink whose sync failed.
            await root.sync();
            return info !== null;
        });
    }

    read(): Promise<Buffer> {
        return this.run(directory => read(`${directory}/${catalog}`));
    }

    async replace(payload: Buffer): Promise<void> {
        await this.publish(encode(payload), false);
    }

    private publish(bytes: Buffer, initialize: boolean): Promise<void> {
        return this.run(async directory => {
            const path = `${directory}/${catalog}`;
            const temp = `${directory}/${temporary}`;
            if (initialize) await assertAbsent(path);
            else await read(path);

            // The fixed exclusive name bounds abandoned staging to one file.
            const file = await open(
                temp,
                constants.O_WRONLY |
                    constants.O_CREAT |
                    constants.O_EXCL |
                    constants.O_NOFOLLOW,
                0o600
            );
            try {
                await file.chmod(0o600);
                await file.writeFile(bytes);
                await file.sync();
            } finally {
                await file.close();
            }
            // The lease holds across the destination check and publish. No
            // writes to the old or newly published inode, nor rollback on error.
            await rename(temp, path);
            await this.root.sync();
        });
    }

    private async run<T>(
        operation: (directory: string) => Promise<T>
    ): Promise<T> {
        if (this.failed || this.busy)
            throw new Error('Checkpoint catalog unavailable');
        this.busy = true;
        try {
            const uid = process.geteuid?.();
            if (process.platform !== 'linux' || uid === undefined) {
                throw new Error('Checkpoint catalog requires Linux');
            }
            const info = await this.root.stat();
            if (
                !info.isDirectory() ||
                info.uid !== uid ||
                (info.mode & 0o7777) !== 0o700
            ) {
                throw new Error('Invalid checkpoint catalog directory');
            }
            return await operation(`/proc/self/fd/${this.root.fd}`);
        } catch (error) {
            this.failed = true;
            throw error;
        } finally {
            this.busy = false;
        }
    }
}
