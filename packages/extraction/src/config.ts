import { isIP } from 'node:net';

export function endpoint() {
    const host = process.env.EXTRACTION_HOST || '0.0.0.0';
    const port = process.env.EXTRACTION_PORT || '8000';
    if (!isIP(host) || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)
        throw new Error('INVALID_ENDPOINT');
    return { host, port: Number(port) };
}

function number(name: string, fallback: number, most: number): number {
    const value = process.env[name] || String(fallback);
    if (!/^[1-9]\d{0,8}$/.test(value) || Number(value) > most)
        throw new Error(`${name} must be a number from 1 to ${most}`);
    return Number(value);
}

export interface Settings {
    /** Files read at the same time. */
    concurrency: number;
    /** Time for one file, its upload included, waiting for a turn not. */
    deadlineMs: number;
    /** JavaScript heap of one job. */
    heapMb: number;
    /** Refuse to start without Landlock ABI 3. */
    requireLandlock: boolean;
}

export const settings = (): Settings => ({
    concurrency: number('EXTRACTION_CONCURRENCY', 2, 64),
    deadlineMs: number('EXTRACTION_DEADLINE_MS', 60_000, 600_000),
    heapMb: number('EXTRACTION_HEAP_MB', 1024, 16_384),
    requireLandlock: process.env.EXTRACTION_REQUIRE_LANDLOCK === 'true',
});
