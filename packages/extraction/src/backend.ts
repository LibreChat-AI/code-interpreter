import { join } from 'node:path';
import { constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { mkdtemp, open, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { ExtractionError, limits, mimeTypes, readResult } from './protocol.js';
import type { Content, Path, Request } from './protocol.js';
import type { Settings } from './config.js';

export interface Backend {
    healthy: boolean;
    /** A new, empty directory for one job. */
    create(): Promise<string>;
    /** Reads the file `input` in the directory of the job. */
    run(job: string, request: Request, signal: AbortSignal): Promise<Content>;
    cleanup(job: string): Promise<void>;
}
export interface Runtime {
    /** Holds the directories of the jobs and nothing else. */
    jobs: string;
    /** The service is the first process of a container, which has everything to itself. */
    container: boolean;
    guard: string;
    seal: string;
    /** Ends a job that runs without the seal. */
    sealed: string;
    node: string;
    program: string;
}

/** Exit code of the guard when it could not set up a job. */
const NO_ISOLATION = 125;
const PREFIX = 'job-';
const jobOperations: Record<Path, string> = {
    '/v1/extract-text': 'text',
    '/v1/preview': 'preview',
    '/v1/pdf-page-count': 'page-count',
};

const remove = (path: string) =>
    rm(path, { recursive: true, force: true, maxRetries: 0 });
const isMissing = (error: unknown) =>
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ESRCH');

/**
 * Whether a process of the same user could look into this one or another one that runs already.
 * The kernel gives the files of a process to root if its program is not readable, and only then
 * is it closed to a job that has no Landlock.
 */
async function hasOpenProcesses(): Promise<boolean> {
    const user = process.getuid?.();
    for (const pid of await readdir('/proc')) {
        if (!/^\d+$/.test(pid)) continue;
        try {
            if ((await stat(`/proc/${pid}/environ`)).uid === user) return true;
        } catch (error) {
            if (!isMissing(error)) throw error;
        }
    }
    return false;
}

export class RestrictedBackend implements Backend {
    healthy = true;
    /** Landlock ABI of the kernel, 0 without. Known after `start`. */
    landlock = 0;

    constructor(
        private readonly runtime: Runtime,
        private readonly settings: Settings
    ) {}

    /** Finds out what the kernel offers and reads a first document. */
    async start(): Promise<void> {
        const { signal, code } = await this.spawn(['landlock']);
        if (signal || code === null || code === NO_ISOLATION)
            throw new Error('ISOLATION_UNAVAILABLE');
        this.landlock = code;
        if (this.settings.requireLandlock && code < 3)
            throw new Error('LANDLOCK_UNAVAILABLE');
        if (!code && (await hasOpenProcesses()))
            throw new Error('SERVICE_PROCESS_READABLE');
        // A service that ended in the middle of a job left its directory.
        await this.clear();
        const job = await this.create();
        try {
            await writeFile(join(job, 'input'), 'a,b\n1,2\n');
            await this.run(
                job,
                { path: '/v1/preview', format: 'csv' },
                AbortSignal.timeout(this.settings.deadlineMs)
            );
        } finally {
            await this.cleanup(job);
        }
    }

    /** Without Landlock a job could read the files of another one, so there is no other one. */
    get concurrency(): number {
        return this.landlock ? this.settings.concurrency : 1;
    }

    async create(): Promise<string> {
        if (!this.healthy) throw new ExtractionError('UNAVAILABLE');
        return mkdtemp(join(this.runtime.jobs, PREFIX));
    }

    private spawn(
        args: string[],
        abort?: AbortSignal
    ): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
        return new Promise((resolve, reject) => {
            const child = spawn(this.runtime.guard, args, {
                stdio: 'ignore',
                env: {},
            });
            const kill = () => child.kill('SIGKILL');
            abort?.addEventListener('abort', kill, { once: true });
            if (abort?.aborted) kill();
            child.once('error', () => {
                abort?.removeEventListener('abort', kill);
                reject(new ExtractionError('UNAVAILABLE'));
            });
            child.once('close', (code, signal) => {
                abort?.removeEventListener('abort', kill);
                resolve({ code, signal });
            });
        });
    }

    async run(
        job: string,
        { path, format, offline, metafileLimits }: Request,
        signal: AbortSignal
    ): Promise<Content> {
        const { node, program, seal, sealed } = this.runtime;
        await writeFile(
            join(job, 'job.json'),
            JSON.stringify({
                operation: jobOperations[path],
                name: `document.${format}`,
                mimeType: mimeTypes[format],
                offline,
                metafileLimits,
            }),
            { flag: 'wx', mode: 0o600 }
        );
        signal.throwIfAborted();
        const { code } = await this.spawn(
            [
                job,
                node,
                program,
                seal,
                sealed,
                String(process.pid),
                String(this.settings.heapMb),
                // One job may use several processors.
                String(Math.ceil(this.settings.deadlineMs / 1000) * 4),
            ],
            signal
        );
        signal.throwIfAborted();
        if (code !== 0)
            throw new ExtractionError(
                code === NO_ISOLATION ? 'UNAVAILABLE' : 'RESOURCE_LIMIT'
            );
        return readResult(await this.read(join(job, 'result.json')), {
            path,
            format,
        });
    }

    private async read(path: string): Promise<Buffer> {
        const file = await open(
            path,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        ).catch(() => {
            throw new ExtractionError('INVALID_DOCUMENT');
        });
        try {
            const found = await file.stat();
            if (!found.isFile() || found.nlink !== 1)
                throw new ExtractionError('INVALID_DOCUMENT');
            if (found.size > limits.resultBytes)
                throw new ExtractionError('OUTPUT_LIMIT');
            const bytes = Buffer.alloc(found.size);
            const { bytesRead } = await file.read(bytes, 0, found.size, 0);
            return bytes.subarray(0, bytesRead);
        } finally {
            await file.close();
        }
    }

    /** Empties the places a job may have written to, once no job runs. */
    private async clear(): Promise<void> {
        const { jobs, container } = this.runtime;
        // Without Landlock a job is not limited to its own directory.
        const everywhere = container && !this.landlock;
        for (const place of everywhere ? [jobs, '/dev/shm'] : [jobs])
            for (const name of await readdir(place))
                if (everywhere || name.startsWith(PREFIX))
                    await remove(join(place, name));
    }

    async cleanup(job: string): Promise<void> {
        try {
            await remove(job);
            if (!this.landlock) await this.clear();
        } catch {
            this.healthy = false;
            throw new ExtractionError('UNAVAILABLE');
        }
    }
}
