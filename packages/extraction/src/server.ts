import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import {
    ExtractionError,
    limits,
    operations,
    picture,
    readPictureJob,
} from './protocol.js';
import { Queue } from './queue.js';
import type { FileHandle } from 'node:fs/promises';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { ErrorCode, Path, PictureRequest, Request } from './protocol.js';
import type { Backend } from './backend.js';

export interface ServerOptions {
    /** SHA-256 of the token, in hexadecimal digits. */
    verifier: string;
    /** Documents at the same time. */
    concurrency: number;
    /** Pictures beside them. With 0 they take their turns among the documents, and go first. */
    pictureConcurrency: number;
    /** The largest picture. */
    pictureBytes: number;
    deadlineMs: number;
    isolation: { landlock: number };
    /** Files that wait for a turn, and for how long. */
    waiting?: number;
    waitMs?: number;
}

const DISCARD_MS = 5000;
const statuses: Partial<Record<ErrorCode, number>> = {
    INVALID_REQUEST: 400,
    INPUT_LIMIT: 413,
    OUTPUT_LIMIT: 413,
    DECOMPRESSION_LIMIT: 413,
    STRUCTURE_LIMIT: 413,
    BUSY: 429,
    UNAVAILABLE: 503,
    DEADLINE: 504,
};
/** The headers a request may carry once, those of the service among them. */
const single = new Set([
    'authorization',
    'content-length',
    'content-type',
    'x-extraction-version',
    'x-extraction-format',
    'x-extraction-offline',
    'x-extraction-metafile-limits',
    'x-extraction-picture',
]);
const documentHeaders = [
    'x-extraction-format',
    'x-extraction-offline',
    'x-extraction-metafile-limits',
];

function deliver(
    res: ServerResponse,
    status: number,
    bytes: Buffer,
    headers: Record<string, string>
): void {
    res.writeHead(status, {
        ...headers,
        'Content-Length': bytes.length,
        Connection: 'close',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    });
    res.end(bytes);
}
const reply = (res: ServerResponse, status: number, value: unknown) =>
    deliver(res, status, Buffer.from(JSON.stringify(value)), {
        'Content-Type': 'application/json; charset=utf-8',
    });
const refuse = (res: ServerResponse, code: ErrorCode, status?: number) =>
    reply(res, status ?? statuses[code] ?? 422, { error: { code } });

/** Lets an upload end, because an answer in the middle of it may be lost with the connection. */
const discard = (req: IncomingMessage) =>
    new Promise<void>(resolve => {
        if (req.complete || req.destroyed) return resolve();
        const timer = setTimeout(resolve, DISCARD_MS);
        req.once('close', () => {
            clearTimeout(timer);
            resolve();
        });
        req.once('end', () => {
            clearTimeout(timer);
            resolve();
        });
        req.resume();
    });

const isPath = (url: string | undefined): url is Path =>
    url !== undefined && Object.hasOwn(operations, url);

function readLimits(value: string): Record<string, number> {
    try {
        const parsed: unknown = JSON.parse(value);
        if (typeof parsed === 'object' && parsed && !Array.isArray(parsed)) {
            const entries = Object.entries(parsed);
            if (
                entries.length <= 16 &&
                entries.every(
                    ([name, limit]) =>
                        /^[a-zA-Z]{1,40}$/.test(name) &&
                        Number.isSafeInteger(limit) &&
                        limit >= 0
                )
            )
                return Object.fromEntries(entries);
        }
    } catch {
        // Not JSON, which is refused like any other value.
    }
    throw new ExtractionError('INVALID_REQUEST');
}

const refused = () => new ExtractionError('INVALID_REQUEST');

/** Checks what every upload has in its headers, and returns the length of its body. */
function readLength(
    { headers, rawHeaders }: IncomingMessage,
    most: number
): number {
    const seen = new Set<string>();
    for (let i = 0; i < rawHeaders.length; i += 2) {
        const name = rawHeaders[i]!.toLowerCase();
        if (
            single.has(name) ? seen.has(name) : name.startsWith('x-extraction-')
        )
            throw refused();
        seen.add(name);
    }
    const length = headers['content-length'];
    if (
        headers['content-type'] !== 'application/octet-stream' ||
        headers['x-extraction-version'] !== '1' ||
        headers['transfer-encoding'] ||
        length === undefined ||
        !/^[1-9]\d*$/.test(length)
    )
        throw refused();
    if (Number(length) > most) throw new ExtractionError('INPUT_LIMIT');
    return Number(length);
}

/** The request as its headers describe it, before any of its body is read. */
function readRequest({ headers }: IncomingMessage, path: Path): Request {
    const { formats } = operations[path];
    const format = formats.find(
        known => known === headers['x-extraction-format']
    );
    const offline = headers['x-extraction-offline'];
    const metafiles = headers['x-extraction-metafile-limits'];
    if (
        !format ||
        headers['x-extraction-picture'] !== undefined ||
        (path !== '/v1/preview' && (offline ?? metafiles) !== undefined) ||
        (offline !== undefined && offline !== '1')
    )
        throw refused();
    return {
        path,
        format,
        ...(offline && { offline: true }),
        ...(typeof metafiles === 'string' && {
            metafileLimits: readLimits(metafiles),
        }),
    };
}

/** The same for a picture. Its body is the picture with the overlay behind it, if there is one. */
function readPicture(
    { headers }: IncomingMessage,
    length: number
): PictureRequest {
    const value = headers['x-extraction-picture'];
    if (
        typeof value !== 'string' ||
        documentHeaders.some(name => headers[name] !== undefined)
    )
        throw refused();
    const request = readPictureJob(value);
    if (request.overlayBytes >= length) throw refused();
    return request;
}

export function extractionServer(
    backend: Backend,
    {
        verifier,
        concurrency,
        pictureConcurrency,
        pictureBytes,
        deadlineMs,
        isolation,
        waiting = 64,
        waitMs = 30_000,
    }: ServerOptions
): Server {
    if (!/^[a-f0-9]{64}$/.test(verifier)) throw new Error('INVALID_VERIFIER');
    const expected = Buffer.from(verifier, 'hex');
    const documents = new Queue(concurrency, waiting, waitMs);
    const pictures = pictureConcurrency
        ? new Queue(pictureConcurrency, waiting, waitMs)
        : documents;
    const capabilities = {
        version: 1,
        operations: {
            ...Object.fromEntries(
                Object.entries(operations).map(
                    ([path, { operation, ...rest }]) => [
                        operation,
                        { path, ...rest },
                    ]
                )
            ),
            [picture.operation]: {
                path: picture.path,
                inputBytes: pictureBytes,
            },
        },
        limits: {
            ...limits,
            concurrency,
            pictureConcurrency,
            waiting,
            waitMs,
            deadlineMs,
        },
        isolation,
    };

    function authorized({ rawHeaders, headers }: IncomingMessage): boolean {
        const count = rawHeaders.filter(
            (name, i) => i % 2 === 0 && name.toLowerCase() === 'authorization'
        ).length;
        const token = /^Bearer ([a-f0-9]{64})$/.exec(
            headers.authorization ?? ''
        )?.[1];
        return (
            count === 1 &&
            token !== undefined &&
            timingSafeEqual(
                createHash('sha256').update(token).digest(),
                expected
            )
        );
    }
    const unauthorized = (res: ServerResponse) =>
        reply(res, 401, { error: { code: 'UNAUTHORIZED' } });

    /**
     * Writes the upload into the directory of its job and returns its SHA-256. The bytes from
     * `overlayAt` on are a file of their own.
     */
    async function receive(
        req: IncomingMessage,
        job: string,
        length: number,
        overlayAt: number,
        signal: AbortSignal
    ): Promise<string> {
        const hash = createHash('sha256');
        const create = (name: string) => open(join(job, name), 'wx', 0o600);
        const input = await create('input');
        let overlay: FileHandle | undefined;
        let size = 0;
        try {
            if (overlayAt < length) overlay = await create('overlay');
            for await (const chunk of req) {
                signal.throwIfAborted();
                const split = Math.max(0, overlayAt - size);
                size += chunk.length;
                if (size > length) break;
                hash.update(chunk);
                if (split) await input.writeFile(chunk.subarray(0, split));
                if (split < chunk.length)
                    await overlay?.writeFile(chunk.subarray(split));
            }
        } finally {
            await Promise.all([input.close(), overlay?.close()]);
        }
        if (size !== length) throw refused();
        return hash.digest('hex');
    }

    /** Runs one job from its upload to the end of its directory. */
    async function work<T>(
        req: IncomingMessage,
        length: number,
        overlayAt: number,
        signal: AbortSignal,
        run: (job: string) => Promise<T>
    ): Promise<{ inputSha256: string; content: T }> {
        const job = await backend.create();
        try {
            const inputSha256 = await receive(
                req,
                job,
                length,
                overlayAt,
                signal
            );
            signal.throwIfAborted();
            return { inputSha256, content: await run(job) };
        } finally {
            await backend.cleanup(job);
        }
    }

    /** Reads the headers of an upload. What it returns does the rest and answers. */
    function prepare(
        req: IncomingMessage,
        res: ServerResponse,
        path: Path | typeof picture.path
    ): (signal: AbortSignal) => Promise<void> {
        if (path === picture.path) {
            const length = readLength(req, pictureBytes);
            const request = readPicture(req, length);
            return async signal => {
                const { inputSha256, content } = await work(
                    req,
                    length,
                    length - request.overlayBytes,
                    signal,
                    job => backend.change(job, request, signal)
                );
                signal.throwIfAborted();
                const { facts, output } = content;
                deliver(res, 200, output ?? Buffer.alloc(0), {
                    'Content-Type': 'application/octet-stream',
                    'X-Extraction-Result': JSON.stringify({
                        version: 1,
                        operation: picture.operation,
                        inputSha256,
                        facts,
                        changed: output !== undefined,
                    }),
                });
            };
        }
        const length = readLength(req, operations[path].inputBytes);
        const request = readRequest(req, path);
        return async signal => {
            const { inputSha256, content } = await work(
                req,
                length,
                length,
                signal,
                job => backend.run(job, request, signal)
            );
            signal.throwIfAborted();
            reply(res, 200, {
                version: 1,
                operation: operations[path].operation,
                format: request.format,
                inputSha256,
                ...content,
            });
        };
    }

    async function handle(
        req: IncomingMessage,
        res: ServerResponse
    ): Promise<void> {
        const status = backend.healthy ? 200 : 503;
        // Says nothing that the open port does not say, so it needs no token.
        if (req.method === 'GET' && req.url === '/v1/health')
            return reply(res, status, { healthy: backend.healthy });
        if (!authorized(req)) return unauthorized(res);
        if (req.method === 'GET' && req.url === '/v1/capabilities')
            return reply(res, status, capabilities);
        const { url } = req;
        const isPicture = url === picture.path;
        if (req.method !== 'POST' || !(isPicture || isPath(url)))
            return refuse(res, 'INVALID_REQUEST', 404);

        const controller = new AbortController();
        const { signal } = controller;
        const cancel = () => controller.abort(new ExtractionError('CANCELLED'));
        const delivered = new Promise<void>(resolve => {
            res.once('close', () => {
                if (!res.writableFinished) cancel();
                resolve();
            });
        });
        let deadline: NodeJS.Timeout | undefined;
        const queue = isPicture ? pictures : documents;
        let entered = false;
        try {
            const answer = prepare(req, res, url);
            if (!backend.healthy) throw new ExtractionError('UNAVAILABLE');
            // The upload waits in the connection and not on the disk.
            await queue.enter(signal, isPicture);
            entered = true;
            deadline = setTimeout(() => {
                controller.abort(new ExtractionError('DEADLINE'));
                if (!req.complete) req.destroy();
                if (res.headersSent) res.destroy();
            }, deadlineMs);
            await answer(signal);
        } catch (failure) {
            const error = signal.aborted ? signal.reason : failure;
            const code =
                error instanceof ExtractionError ? error.code : 'UNAVAILABLE';
            if (!signal.aborted) await discard(req);
            if (!res.destroyed) refuse(res, code);
        } finally {
            await delivered;
            clearTimeout(deadline);
            if (entered) queue.leave();
        }
    }

    const server = createServer(
        {
            maxHeaderSize: 4096,
            requireHostHeader: true,
            connectionsCheckingInterval: 1000,
        },
        (req, res) => void handle(req, res)
    );
    // Room for the documents and the pictures that wait, and for health checks.
    server.maxConnections = 256;
    server.maxRequestsPerSocket = 1;
    server.headersTimeout = 5000;
    server.requestTimeout = waitMs + deadlineMs;
    server.setTimeout(waitMs + deadlineMs, socket => socket.destroy());
    for (const event of ['checkContinue', 'checkExpectation'] as const)
        server.on(event, (req: IncomingMessage, res: ServerResponse) =>
            authorized(req) ? refuse(res, 'INVALID_REQUEST') : unauthorized(res)
        );
    return server;
}
