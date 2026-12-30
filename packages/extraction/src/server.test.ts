import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Backend } from './backend.js';
import { ExtractionError, limits, operations, picture } from './protocol.js';
import type {
    Content,
    PictureContent,
    PictureRequest,
    Request,
} from './protocol.js';
import { extractionServer } from './server.js';
import type { ServerOptions } from './server.js';

const TOKEN = 'a'.repeat(64);
const BODY = 'test';
const sha256 = (text: string) =>
    createHash('sha256').update(text).digest('hex');
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const text: Content = {
    textBytes: 1,
    segments: [{ kind: 'page', index: 1, text: 'a' }],
};

const facts = {
    format: 'webp',
    width: 2,
    height: 1,
    upright: { width: 2, height: 1 },
    orientation: 1,
    pages: 1,
};
const MOST = 1024;

async function fixture(t: TestContext, options: Partial<ServerOptions> = {}) {
    const root = await mkdtemp(join(tmpdir(), 'extraction-test-'));
    const events: string[] = [];
    const requests: Request[] = [];
    const pictures: (PictureRequest & { input: string; overlay?: string })[] =
        [];
    const backend: Backend = {
        healthy: true,
        create: async () => {
            events.push('create');
            return mkdtemp(join(root, 'job-'));
        },
        run: async (job, request) => {
            events.push('run');
            requests.push(request);
            assert.equal(await readFile(join(job, 'input'), 'utf8'), BODY);
            return text;
        },
        change: async (job, request) => {
            events.push('change');
            const file = (name: string) => readFile(join(job, name), 'utf8');
            pictures.push({
                ...request,
                input: await file('input'),
                ...(request.overlayBytes && { overlay: await file('overlay') }),
            });
            return { facts, output: Buffer.from('new picture') };
        },
        cleanup: async job => {
            events.push('cleanup');
            await rm(job, { recursive: true });
        },
    };
    const server = extractionServer(backend, {
        verifier: sha256(TOKEN),
        concurrency: 2,
        pictureConcurrency: 2,
        pictureBytes: MOST,
        deadlineMs: 2000,
        isolation: { landlock: 7 },
        ...options,
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(typeof address === 'object' && address);
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        await rm(root, { recursive: true, force: true });
    });
    return { backend, events, requests, pictures, root, port: address.port };
}
const headers = {
    Authorization: `Bearer ${TOKEN}`,
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(BODY.length),
    'X-Extraction-Version': '1',
    'X-Extraction-Format': 'pdf',
};
interface Options {
    path?: string;
    method?: string;
    body?: string;
    headers?: Record<string, string | string[] | undefined>;
}
function open(port: number, { path, method, ...options }: Options = {}) {
    return request({
        host: '127.0.0.1',
        port,
        path: path ?? '/v1/extract-text',
        method: method ?? 'POST',
        headers: Object.fromEntries(
            Object.entries({ ...headers, ...options.headers }).filter(
                ([, value]) => value !== undefined
            )
        ),
    });
}
function send(port: number, options: Options = {}) {
    return new Promise<{ status?: number; body: any }>((resolve, reject) => {
        const req = open(port, options);
        req.on('error', reject);
        req.on('response', res => {
            let body = '';
            res.on('data', bytes => (body += bytes));
            res.on('end', () =>
                resolve({ status: res.statusCode, body: JSON.parse(body) })
            );
        });
        req.end(options.method === 'GET' ? undefined : options.body ?? BODY);
    });
}
/** Sends a picture. The answer has the picture as its body and the rest in a header. */
function change(port: number, job: unknown, body = BODY) {
    return new Promise<{ status?: number; result: any; body: string }>(
        (resolve, reject) => {
            const req = open(port, {
                path: picture.path,
                headers: {
                    'Content-Length': String(body.length),
                    'X-Extraction-Format': undefined,
                    'X-Extraction-Picture': JSON.stringify(job),
                },
            });
            req.on('error', reject);
            req.on('response', res => {
                let text = '';
                const header = res.headers['x-extraction-result'];
                res.on('data', bytes => (text += bytes));
                res.on('end', () =>
                    resolve({
                        status: res.statusCode,
                        result:
                            typeof header === 'string'
                                ? JSON.parse(header)
                                : undefined,
                        body: text,
                    })
                );
            });
            req.end(body);
        }
    );
}
const refused = async (
    port: number,
    options: Options,
    status: number,
    code: string
) =>
    assert.deepEqual(
        await send(port, options),
        { status, body: { error: { code } } },
        JSON.stringify(options)
    );
/** Never ends by itself, as a parser that hangs. */
const hang = (_job: string, _request: Request, signal: AbortSignal) =>
    new Promise<Content>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
        })
    );

test('reads a file once and answers when its directory is gone', async t => {
    const f = await fixture(t);
    const { status, body } = await send(f.port);
    assert.equal(status, 200);
    assert.deepEqual(body, {
        version: 1,
        operation: 'document.extract-text',
        format: 'pdf',
        inputSha256: sha256(BODY),
        ...text,
    });
    assert.deepEqual(f.events, ['create', 'run', 'cleanup']);
    assert.deepEqual(await readdir(f.root), []);
});

test('hands each operation its format and the options of a preview', async t => {
    const f = await fixture(t);
    for (const [path, { formats, operation }] of Object.entries(operations))
        for (const format of formats) {
            const response = await send(f.port, {
                path,
                headers: { 'X-Extraction-Format': format },
            });
            assert.equal(response.body.operation, operation);
            assert.deepEqual(f.requests.at(-1), { path, format });
        }
    await send(f.port, {
        path: '/v1/preview',
        headers: {
            'X-Extraction-Format': 'pptx',
            'X-Extraction-Offline': '1',
            'X-Extraction-Metafile-Limits': '{"maxRecords":10}',
        },
    });
    assert.deepEqual(f.requests.at(-1), {
        path: '/v1/preview',
        format: 'pptx',
        offline: true,
        metafileLimits: { maxRecords: 10 },
    });
});

test('refuses requests it does not know before it reads them', async t => {
    const f = await fixture(t);
    const preview = (name: string, value: string): Options => ({
        path: '/v1/preview',
        headers: { 'X-Extraction-Format': 'pptx', [name]: value },
    });
    const invalid: Options[] = [
        { headers: { 'X-Extraction-Format': 'csv' } },
        { headers: { 'X-Extraction-Format': undefined } },
        { headers: { 'X-Extraction-Format': ['pdf', 'pdf'] } },
        { headers: { 'X-Extraction-Version': '2' } },
        { headers: { 'X-Extraction-Url': 'https://example.com' } },
        { headers: { 'X-Extraction-Offline': '1' } },
        { headers: { 'Content-Type': 'text/plain' } },
        { path: '/v1/preview' },
        {
            path: '/v1/pdf-page-count',
            headers: { 'X-Extraction-Format': 'docx' },
        },
        preview('X-Extraction-Offline', 'yes'),
        { headers: { 'X-Extraction-Picture': '{"operation":"inspect"}' } },
        { path: picture.path },
        ...[
            undefined,
            'x',
            '[]',
            '{}',
            '{"operation":"run"}',
            '{"operation":"inspect","overlayBytes":1}',
            '{"operation":"change","overlayBytes":-1}',
            '{"operation":"change","overlayBytes":"1"}',
            // Nothing would be left for the picture.
            `{"operation":"change","overlayBytes":${BODY.length}}`,
        ].map(job => ({
            path: picture.path,
            headers: {
                'X-Extraction-Format': undefined,
                'X-Extraction-Picture': job,
            },
        })),
        ...['x', '[]', 'null', '{"a":-1}', '{"a":"1"}', '{"a b":1}'].map(
            value => preview('X-Extraction-Metafile-Limits', value)
        ),
    ];
    for (const options of invalid)
        await refused(f.port, options, 400, 'INVALID_REQUEST');
    for (const path of ['/v1/extract-text?path=x', '/v1/exec', '/toString'])
        await refused(f.port, { path }, 404, 'INVALID_REQUEST');
    for (const [path, { inputBytes, formats }] of Object.entries(operations)) {
        const large = {
            path,
            headers: {
                'X-Extraction-Format': formats[0],
                'Content-Length': String(inputBytes + 1),
            },
            body: 'x'.repeat(inputBytes + 1),
        };
        await refused(f.port, large, 413, 'INPUT_LIMIT');
    }
    const large = await change(
        f.port,
        { operation: 'inspect' },
        'x'.repeat(MOST + 1)
    );
    assert.equal(large.status, 413);
    assert.deepEqual(f.events, []);
});

test('asks for the token before anything else', async t => {
    const f = await fixture(t);
    f.backend.healthy = false;
    for (const Authorization of [
        undefined,
        '',
        `Bearer ${'b'.repeat(64)}`,
        `Bearer ${'A'.repeat(64)}`,
        `Bearer ${sha256(TOKEN)}`,
        [headers.Authorization, headers.Authorization],
    ])
        for (const path of ['/v1/capabilities', '/v1/extract-text', '/x'])
            await refused(
                f.port,
                { path, headers: { Authorization } },
                401,
                'UNAUTHORIZED'
            );
    assert.deepEqual(f.events, []);
});

test('says whether it is healthy without a token, and what it can do with one', async t => {
    const f = await fixture(t);
    const health: Options = {
        method: 'GET',
        path: '/v1/health',
        headers: { Authorization: undefined },
    };
    assert.deepEqual(await send(f.port, health), {
        status: 200,
        body: { healthy: true },
    });
    const { body } = await send(f.port, {
        method: 'GET',
        path: '/v1/capabilities',
    });
    assert.equal(body.limits.concurrency, 2);
    assert.deepEqual(body.isolation, { landlock: 7 });
    assert.deepEqual(body.operations['document.pdf-page-count'], {
        path: '/v1/pdf-page-count',
        formats: ['pdf'],
        inputBytes: 32 * 1024 * 1024,
    });
    assert.deepEqual(body.operations['picture.process'], {
        path: '/v1/picture',
        inputBytes: MOST,
    });
    f.backend.healthy = false;
    assert.equal((await send(f.port, health)).status, 503);
    await refused(f.port, {}, 503, 'UNAVAILABLE');
});

test('answers failures of a file with their code after the cleanup', async t => {
    const f = await fixture(t);
    for (const [error, status, code] of [
        [new ExtractionError('ENCRYPTED_DOCUMENT'), 422, 'ENCRYPTED_DOCUMENT'],
        [new ExtractionError('RESOURCE_LIMIT'), 422, 'RESOURCE_LIMIT'],
        [new ExtractionError('STRUCTURE_LIMIT'), 413, 'STRUCTURE_LIMIT'],
        [new Error('/jobs/secret'), 503, 'UNAVAILABLE'],
    ] as const) {
        f.backend.run = async () => {
            throw error;
        };
        await refused(f.port, {}, status, code);
        assert.equal(f.events.at(-1), 'cleanup');
        assert.deepEqual(await readdir(f.root), []);
    }
});

test('a failed cleanup hides the result and stops the service', async t => {
    const f = await fixture(t);
    f.backend.cleanup = async () => {
        f.backend.healthy = false;
        throw new ExtractionError('UNAVAILABLE');
    };
    await refused(f.port, {}, 503, 'UNAVAILABLE');
    await refused(f.port, {}, 503, 'UNAVAILABLE');
    assert.equal(f.events.filter(event => event === 'run').length, 1);
});

test('ends a job at its deadline and cleans up after its end', async t => {
    const f = await fixture(t, { deadlineMs: 50 });
    f.backend.run = (...args) =>
        hang(...args).catch(async error => {
            await sleep(15);
            f.events.push('ended');
            throw error;
        });
    await refused(f.port, {}, 504, 'DEADLINE');
    assert.deepEqual(f.events, ['create', 'ended', 'cleanup']);
});

test('ends a job when its client goes away', async t => {
    const f = await fixture(t);
    const ended = new Promise<unknown>(resolve => {
        f.backend.run = (...args) =>
            hang(...args).catch(error => {
                resolve(error.code);
                throw error;
            });
    });
    const req = open(f.port);
    req.on('error', () => {});
    req.end(BODY);
    while (!f.events.includes('create')) await sleep(5);
    await sleep(20);
    req.destroy();
    assert.equal(await ended, 'CANCELLED');
});

test('an upload that stops or stalls frees its turn', async t => {
    const f = await fixture(t, { concurrency: 1, deadlineMs: 100 });
    for (const stop of [true, false]) {
        const req = open(f.port);
        req.on('error', () => {});
        req.write('t');
        await sleep(30);
        if (stop) req.destroy();
        await sleep(120);
        assert.deepEqual(await readdir(f.root), []);
    }
    assert.equal(f.events.includes('run'), false);
    assert.equal((await send(f.port)).status, 200);
});

test('ten files at once all get their turn, two at a time', async t => {
    const f = await fixture(t);
    let active = 0;
    let most = 0;
    f.backend.run = async () => {
        most = Math.max(most, ++active);
        await sleep(20);
        active--;
        return text;
    };
    const all = await Promise.all(
        Array.from({ length: 10 }, () => send(f.port))
    );
    assert.ok(all.every(({ status }) => status === 200));
    assert.equal(most, 2);
});

test('a file that waits is not on the disk, and too many are refused', async t => {
    const f = await fixture(t, { concurrency: 1, waiting: 1, waitMs: 60 });
    f.backend.run = hang;
    const first = open(f.port);
    first.on('error', () => {});
    first.end(BODY);
    while (!f.events.includes('create')) await sleep(5);
    // Larger than what the connection holds, to see that the answer still arrives.
    const body = 'x'.repeat(8 * 1024 * 1024);
    const large = { body, headers: { 'Content-Length': String(body.length) } };
    await Promise.all([
        refused(f.port, large, 429, 'BUSY'),
        refused(f.port, large, 429, 'BUSY'),
    ]);
    assert.equal((await readdir(f.root)).length, 1);
    first.destroy();
});

test('a client that does not read its answer keeps its turn until the deadline', async t => {
    const f = await fixture(t, { concurrency: 1, deadlineMs: 300, waiting: 0 });
    f.backend.run = async () => ({ html: 'a'.repeat(limits.textBytes) });
    const slow = open(f.port);
    slow.on('error', () => {});
    slow.on('response', res => res.pause().on('error', () => {}));
    slow.end(BODY);
    while (!f.events.includes('cleanup')) await sleep(5);
    await refused(f.port, {}, 429, 'BUSY');
    await sleep(350);
    f.backend.run = async () => text;
    assert.equal((await send(f.port)).status, 200);
    slow.destroy();
});

test('answers expectations without waiting for a body', async t => {
    const f = await fixture(t);
    for (const [Expect, Authorization, status] of [
        ['100-continue', undefined, 401],
        ['unsupported', undefined, 401],
        ['100-continue', headers.Authorization, 400],
    ] as const) {
        const req = open(f.port, { headers: { Expect, Authorization } });
        req.on('error', () => {});
        req.flushHeaders();
        const [res] = await once(req, 'response');
        assert.equal(res.statusCode, status);
        assert.equal(res.headers.connection, 'close');
        req.destroy();
    }
    assert.deepEqual(f.events, []);
});

test('answers a picture with the new one, and what it is in a header', async t => {
    const f = await fixture(t);
    const passes = [{ upright: true, format: 'webp' }];
    assert.deepEqual(await change(f.port, { operation: 'change', passes }), {
        status: 200,
        result: {
            version: 1,
            operation: 'picture.process',
            inputSha256: sha256(BODY),
            facts,
            changed: true,
        },
        body: 'new picture',
    });
    assert.deepEqual(f.pictures, [
        {
            job: { operation: 'change', passes, hasOverlay: false },
            overlayBytes: 0,
            input: BODY,
        },
    ]);
    assert.deepEqual(f.events, ['create', 'change', 'cleanup']);

    f.backend.change = async () => ({ facts });
    const { result, body } = await change(f.port, { operation: 'verify' });
    assert.equal(result.changed, false);
    assert.equal(body, '');
    f.backend.change = async () => {
        throw new ExtractionError('INVALID_PICTURE');
    };
    assert.deepEqual(await change(f.port, { operation: 'verify' }), {
        status: 422,
        result: undefined,
        body: '{"error":{"code":"INVALID_PICTURE"}}',
    });
    assert.deepEqual(await readdir(f.root), []);
});

test('takes the overlay off the end of the body', async t => {
    const f = await fixture(t);
    const job = { operation: 'change', passes: [], overlayBytes: 3 };
    const { result } = await change(f.port, job, 'pictureTOP');
    assert.equal(result.inputSha256, sha256('pictureTOP'));
    assert.equal(f.pictures[0]?.input, 'picture');
    assert.equal(f.pictures[0]?.overlay, 'TOP');

    // In pieces, with the border in the middle of one.
    const req = open(f.port, {
        path: picture.path,
        headers: {
            'Content-Length': '10',
            'X-Extraction-Format': undefined,
            'X-Extraction-Picture': JSON.stringify(job),
        },
    });
    const response = once(req, 'response');
    for (const piece of ['pic', 'tureT', 'O', 'P']) {
        req.write(piece);
        await sleep(20);
    }
    req.end();
    const [res] = await response;
    res.resume();
    assert.equal(res.statusCode, 200);
    assert.equal(f.pictures[1]?.input, 'picture');
    assert.equal(f.pictures[1]?.overlay, 'TOP');
});

/** Documents that stay until `end`, so that the turns of the pictures can be seen. */
async function busy(
    t: TestContext,
    options: Partial<ServerOptions>
): Promise<Awaited<ReturnType<typeof fixture>> & { end: () => void }> {
    const f = await fixture(t, options);
    let end = () => {};
    const ended = new Promise<void>(resolve => (end = resolve));
    f.backend.run = async () => {
        f.events.push('run');
        await ended;
        return text;
    };
    f.backend.change = async (): Promise<PictureContent> => {
        f.events.push('change');
        return { facts };
    };
    return { ...f, end };
}

test('pictures do not wait for documents', async t => {
    const f = await busy(t, { concurrency: 1, pictureConcurrency: 1 });
    const document = send(f.port);
    while (!f.events.includes('run')) await sleep(5);
    const { status } = await change(f.port, { operation: 'inspect' });
    assert.equal(status, 200);
    f.end();
    assert.equal((await document).status, 200);
});

test('with one turn for all, pictures wait for the running document only', async t => {
    const f = await busy(t, { concurrency: 1, pictureConcurrency: 0 });
    const documents = [send(f.port)];
    while (!f.events.includes('run')) await sleep(5);
    documents.push(send(f.port));
    await sleep(50);
    const pictures = [1, 2].map(() => change(f.port, { operation: 'inspect' }));
    await sleep(50);
    assert.equal(f.events.includes('change'), false);
    f.end();
    const all = await Promise.all([...documents, ...pictures]);
    assert.ok(all.every(({ status }) => status === 200));
    assert.deepEqual(
        f.events.filter(event => event === 'run' || event === 'change'),
        ['run', 'change', 'change', 'run']
    );
});
