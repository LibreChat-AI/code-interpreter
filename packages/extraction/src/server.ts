import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { ExtractionError, limits, operations } from './protocol.js';
import { Queue } from './queue.js';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Content, ErrorCode, Path, Request } from './protocol.js';
import type { Backend } from './backend.js';

export interface ServerOptions {
    /** SHA-256 of the token, in hexadecimal digits. */
    verifier: string;
    concurrency: number;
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
]);

function reply(res: ServerResponse, status: number, value: unknown): void {
    const bytes = Buffer.from(JSON.stringify(value));
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': bytes.length,
        Connection: 'close',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    });
    res.end(bytes);
}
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

/** The request as its headers describe it, before any of its body is read. */
function readRequest(
    { headers, rawHeaders }: IncomingMessage,
    path: Path
): Request & { length: number } {
    const refused = () => new ExtractionError('INVALID_REQUEST');
    const seen = new Set<string>();
    for (let i = 0; i < rawHeaders.length; i += 2) {
        const name = rawHeaders[i]!.toLowerCase();
        if (
            single.has(name) ? seen.has(name) : name.startsWith('x-extraction-')
        )
            throw refused();
        seen.add(name);
    }
    const { formats, inputBytes } = operations[path];
    const format = formats.find(
        known => known === headers['x-extraction-format']
    );
    const offline = headers['x-extraction-offline'];
    const metafiles = headers['x-extraction-metafile-limits'];
    const length = headers['content-length'];
    if (
        !format ||
        headers['content-type'] !== 'application/octet-stream' ||
        headers['x-extraction-version'] !== '1' ||
        headers['transfer-encoding'] ||
        (path !== '/v1/preview' && (offline ?? metafiles) !== undefined) ||
        (offline !== undefined && offline !== '1') ||
        length === undefined ||
        !/^[1-9]\d*$/.test(length)
    )
        throw refused();
    if (Number(length) > inputBytes) throw new ExtractionError('INPUT_LIMIT');
    return {
        path,
        format,
        length: Number(length),
        ...(offline && { offline: true }),
        ...(typeof metafiles === 'string' && {
            metafileLimits: readLimits(metafiles),
        }),
    };
}

export function extractionServer(
    backend: Backend,
    {
        verifier,
        concurrency,
        deadlineMs,
        isolation,
        waiting = 64,
        waitMs = 30_000,
    }: ServerOptions
): Server {
    if (!/^[a-f0-9]{64}$/.test(verifier)) throw new Error('INVALID_VERIFIER');
    const expected = Buffer.from(verifier, 'hex');
    const queue = new Queue(concurrency, waiting, waitMs);
    const capabilities = {
        version: 1,
        operations: Object.fromEntries(
            Object.entries(operations).map(([path, { operation, ...rest }]) => [
                operation,
                { path, ...rest },
            ])
        ),
        limits: { ...limits, concurrency, waiting, waitMs, deadlineMs },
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

    /** Writes the upload into the directory of its job and returns its SHA-256. */
    async function receive(
        req: IncomingMessage,
        job: string,
        length: number,
        signal: AbortSignal
    ): Promise<string> {
        const hash = createHash('sha256');
        const file = await open(join(job, 'input'), 'wx', 0o600);
        let size = 0;
        try {
            for await (const chunk of req) {
                signal.throwIfAborted();
                size += chunk.length;
                if (size > length) break;
                hash.update(chunk);
                await file.writeFile(chunk);
            }
        } finally {
            await file.close();
        }
        if (size !== length) throw new ExtractionError('INVALID_REQUEST');
        return hash.digest('hex');
    }

    async function read(
        req: IncomingMessage,
        { length, ...request }: Request & { length: number },
        signal: AbortSignal
    ): Promise<{ inputSha256: string; content: Content }> {
        const job = await backend.create();
        try {
            const inputSha256 = await receive(req, job, length, signal);
            signal.throwIfAborted();
            return {
                inputSha256,
                content: await backend.run(job, request, signal),
            };
        } finally {
            await backend.cleanup(job);
        }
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
        if (req.method !== 'POST' || !isPath(req.url))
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
        let entered = false;
        try {
            const request = readRequest(req, req.url);
            if (!backend.healthy) throw new ExtractionError('UNAVAILABLE');
            // The upload waits in the connection and not on the disk.
            await queue.enter(signal);
            entered = true;
            deadline = setTimeout(() => {
                controller.abort(new ExtractionError('DEADLINE'));
                if (!req.complete) req.destroy();
                if (res.headersSent) res.destroy();
            }, deadlineMs);
            const { inputSha256, content } = await read(req, request, signal);
            signal.throwIfAborted();
            reply(res, 200, {
                version: 1,
                operation: operations[request.path].operation,
                format: request.format,
                inputSha256,
                ...content,
            });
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
    server.maxConnections = 128;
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
