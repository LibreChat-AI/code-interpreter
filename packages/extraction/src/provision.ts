import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest, readSecret, tokenFile, verifierFile } from './credential.js';

const isMissing = (error: unknown) =>
    error instanceof Error && 'code' in error && error.code === 'ENOENT';
const exists = (error: unknown) =>
    error instanceof Error && 'code' in error && error.code === 'EEXIST';

/** Writes a complete file under a temporary name and hands it to `publish`. */
async function write(
    path: string,
    content: string,
    publish: (temporary: string) => Promise<void>
): Promise<void> {
    const directory = dirname(path);
    // A volume may be open to everyone. A directory made here is not.
    await mkdir(directory, { recursive: true, mode: 0o755 });
    const stat = await lstat(directory);
    if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o755)
        throw new Error('INVALID_TOKEN_DIRECTORY');
    const temporary = join(
        directory,
        `.token-${randomBytes(16).toString('hex')}`
    );
    const file = await open(
        temporary,
        constants.O_WRONLY |
            constants.O_CREAT |
            constants.O_EXCL |
            constants.O_NOFOLLOW,
        0o600
    );
    try {
        try {
            await file.writeFile(content, 'ascii');
            await file.chmod(0o444);
            await file.sync();
        } finally {
            await file.close();
        }
        await publish(temporary);
        const parent = await open(
            directory,
            constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
        );
        try {
            await parent.sync();
        } finally {
            await parent.close();
        }
    } finally {
        await unlink(temporary).catch((error: unknown) => {
            if (!isMissing(error)) throw error;
        });
    }
}

/** Creates the token once, for the clients, and its digest, for the service. */
export async function provision(
    token: string = tokenFile(),
    verifier: string = verifierFile()
): Promise<void> {
    try {
        await readSecret(token);
    } catch (error) {
        if (!isMissing(error)) throw error;
        await write(token, randomBytes(32).toString('hex'), async temporary => {
            try {
                // Never replaces the token of a provisioner that was faster.
                await link(temporary, token);
            } catch (failure) {
                if (!exists(failure)) throw failure;
            }
        });
    }
    const expected = digest(await readSecret(token));
    try {
        if ((await readSecret(verifier)) === expected) return;
    } catch (error) {
        if (!isMissing(error)) throw error;
    }
    await write(verifier, expected, temporary => rename(temporary, verifier));
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    provision().catch(() => {
        console.error('EXTRACTION_PROVISION_UNAVAILABLE');
        process.exitCode = 1;
    });
}
