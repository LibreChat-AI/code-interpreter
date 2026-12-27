import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';

/** Read by the clients of the service, never by the service. */
export const tokenFile = () =>
    process.env.EXTRACTION_TOKEN_FILE ?? '/run/extraction/token';

/** Read by the service: the SHA-256 of the token, which is enough to recognize it. */
export const verifierFile = () =>
    process.env.EXTRACTION_VERIFIER_FILE ??
    '/run/extraction-verifier/token.sha256';

export const digest = (token: string) =>
    createHash('sha256').update(token).digest('hex');

/** Reads a file that holds 64 hexadecimal digits and nothing else. */
export async function readSecret(path: string): Promise<string> {
    const file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size !== 64 || (stat.mode & 0o777) !== 0o444)
            throw new Error('INVALID_TOKEN_FILE');
        const bytes = Buffer.alloc(65);
        const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
        const secret = bytes.toString('utf8', 0, bytesRead);
        if (!/^[a-f0-9]{64}$/.test(secret))
            throw new Error('INVALID_TOKEN_FILE');
        return secret;
    } finally {
        await file.close();
    }
}
