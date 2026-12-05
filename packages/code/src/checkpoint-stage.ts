import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, opendir, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';

export const maxStagePayloadBytes = 16 * 1024 * 1024;
export const stageNonceBytes = 32;
const maxEntries = 32;
const key = /^[a-f0-9]{64}$/;
const domain = 'librechat/checkpoint-stage/v1\0';

function unavailable(): never {
    throw new Error('Checkpoint staging unavailable');
}

function commitment(bytes: Buffer): string {
    return createHash('sha256').update(domain).update(bytes).digest('hex');
}

/**
 * Internal storage only, not proof of settlement, eligibility, or publication.
 * The caller must supply an exclusively leased, pinned Linux directory on a
 * supported durable local filesystem, already excluded from ALL sandbox and
 * host-side tool access. The caller owns that handle and its lifetime.
 */
export class CheckpointStage {
    private busy = false;

    constructor(private readonly root: FileHandle) {}

    private async directory(): Promise<string> {
        const info = await this.root.stat();
        if (
            process.platform !== 'linux' ||
            !info.isDirectory() ||
            info.uid !== process.getuid?.() ||
            (info.mode & 0o7777) !== 0o700
        )
            unavailable();
        return `/proc/self/fd/${this.root.fd}`;
    }

    /** Bytes encode the caller's immutable manifest and payload together. */
    async stage(payload: Buffer): Promise<string> {
        if (
            this.busy ||
            !payload.length ||
            payload.length > maxStagePayloadBytes
        )
            unavailable();
        this.busy = true;
        try {
            // Snapshot caller bytes before yielding; the private nonce prevents a digest oracle.
            const bytes = Buffer.concat([
                randomBytes(stageNonceBytes),
                payload,
            ]);
            const digest = commitment(bytes);
            const directory = await this.directory();
            const entries = await opendir(directory);
            let count = 0;
            for await (const _ of entries)
                if (++count >= maxEntries) unavailable();

            const temporary = `${directory}/.stage-${digest}`;
            const final = `${directory}/${digest}`;
            const file = await open(temporary, 'wx', 0o600);
            try {
                await file.writeFile(bytes);
                await file.sync();
                await file.close();
                // No replacement, even if the name already exists. Both names are in one directory.
                await link(temporary, final);
            } finally {
                try {
                    await file.close();
                } finally {
                    await unlink(temporary);
                }
            }
            await this.root.sync();
            return digest;
        } finally {
            this.busy = false;
        }
    }

    /** Only after catalog GC proves this exact artifact unreachable under the store lease. */
    async reclaim(digest: string, payloadBytes: number): Promise<void> {
        if (!key.test(digest)) unavailable();
        const path = `${await this.directory()}/${digest}`;
        const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
        });
        if (info) {
            if (
                !info.isFile() ||
                info.uid !== process.getuid?.() ||
                (info.mode & 0o7777) !== 0o600 ||
                info.nlink !== 1 ||
                info.size !== payloadBytes + stageNonceBytes
            )
                unavailable();
            await unlink(path);
        }
        // A retry after unlink but before metadata commit must sync absence too.
        await this.root.sync();
    }

    /** Only returns intact staged bytes; a caller must separately consume fresh bridge proof. */
    async read(digest: string, expectedPayloadBytes?: number): Promise<Buffer> {
        if (!key.test(digest)) unavailable();
        const directory = await this.directory();
        const file = await open(
            `${directory}/${digest}`,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
            const info = await file.stat();
            if (
                !info.isFile() ||
                info.uid !== process.getuid?.() ||
                (info.mode & 0o7777) !== 0o600 ||
                info.nlink !== 1 ||
                (expectedPayloadBytes !== undefined &&
                    info.size !== expectedPayloadBytes + stageNonceBytes) ||
                info.size <= stageNonceBytes ||
                info.size > maxStagePayloadBytes + stageNonceBytes
            )
                unavailable();
            const bytes = Buffer.alloc(info.size + 1);
            let offset = 0;
            while (offset < bytes.length) {
                const { bytesRead } = await file.read(
                    bytes,
                    offset,
                    bytes.length - offset,
                    offset,
                );
                if (!bytesRead) break;
                offset += bytesRead;
            }
            const content = bytes.subarray(0, offset);
            if (offset !== info.size || commitment(content) !== digest)
                unavailable();
            return content.subarray(stageNonceBytes);
        } finally {
            await file.close();
        }
    }
}
