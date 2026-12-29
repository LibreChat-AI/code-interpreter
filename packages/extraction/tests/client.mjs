// Uses the service as LibreChat does.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { deflateRawSync, crc32 } from 'node:zlib';

const host = process.env.EXTRACTION_HOST ?? 'extraction';
const port = process.env.EXTRACTION_PORT ?? 8000;
const token = readFileSync(
    process.env.EXTRACTION_TOKEN_FILE ?? '/run/extraction/token',
    'ascii'
);
const fixture = name =>
    readFileSync(new URL(`fixtures/${name}`, import.meta.url));

function send(path, format, bytes, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = request(
            {
                host,
                port,
                path,
                // An internal Docker network has no answer for IPv6 addresses.
                family: 4,
                method: bytes ? 'POST' : 'GET',
                headers: {
                    Authorization: `Bearer ${token}`,
                    ...(bytes && {
                        'Content-Type': 'application/octet-stream',
                        'Content-Length': bytes.length,
                        'X-Extraction-Version': '1',
                        'X-Extraction-Format': format,
                    }),
                    ...headers,
                },
            },
            res => {
                const chunks = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('error', reject);
                res.on('end', () =>
                    resolve({
                        status: res.statusCode,
                        value: JSON.parse(Buffer.concat(chunks).toString()),
                    })
                );
            }
        );
        req.on('error', reject);
        req.end(bytes);
    });
}
/** A ZIP archive with one entry, which is `size` bytes of spaces. */
function archive(name, size) {
    const content = Buffer.alloc(size, 32);
    const data = deflateRawSync(content);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(8, 4);
    common.writeUInt32LE(crc32(content), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(size, 18);
    common.writeUInt16LE(name.length, 22);
    const file = Buffer.from(name);
    const local = Buffer.concat([
        Buffer.from('PK\x03\x04'),
        common,
        file,
        data,
    ]);
    const central = Buffer.concat([
        Buffer.from('PK\x01\x02\x14\x00'),
        common,
        Buffer.alloc(14),
        file,
    ]);
    const end = Buffer.alloc(18);
    end.writeUInt16LE(1, 4);
    end.writeUInt16LE(1, 6);
    end.writeUInt32LE(central.length, 8);
    end.writeUInt32LE(local.length, 12);
    return Buffer.concat([local, central, Buffer.from('PK\x05\x06'), end]);
}
const errorOf = async (...args) => (await send(...args)).value.error?.code;

const { value: capabilities } = await send('/v1/capabilities');
for (const [operation, { path, formats }] of Object.entries(
    capabilities.operations
))
    for (const format of formats) {
        const bytes =
            format === 'csv'
                ? Buffer.from('name,count\nabc,1\n')
                : fixture(format === 'pdf' ? 'pages.pdf' : `sample.${format}`);
        const { status, value } = await send(path, format, bytes);
        assert.equal(
            status,
            200,
            `${operation} ${format}: ${value.error?.code}`
        );
        assert.equal(value.operation, operation);
        assert.equal(
            value.inputSha256,
            createHash('sha256').update(bytes).digest('hex')
        );
        if (value.segments) {
            const text = value.segments.map(segment => segment.text).join('');
            assert.ok(text.trim(), format);
            assert.equal(value.textBytes, Buffer.byteLength(text));
        } else if (path === '/v1/preview')
            assert.match(value.html, /<html|<!doctype/i, format);
        else assert.equal(value.pages, 2);
    }

const text = '/v1/extract-text';
const pages = fixture('pages.pdf');
assert.deepEqual((await send(text, 'pdf', pages)).value.segments, [
    { kind: 'page', index: 1, text: 'First page text' },
    { kind: 'page', index: 2, text: 'Second page text' },
]);
// The document program opens the character maps of this text while it reads.
const maps = (await send(text, 'pdf', fixture('maps.pdf'))).value.segments;
assert.deepEqual(
    maps.map(segment => segment.text),
    ['請求書', '发票', '계산서', '株式会社'].map(
        word => `${word}  Total 12,800`
    )
);
const page = await send('/v1/preview', 'docx', fixture('sample.docx'), {
    'X-Extraction-Offline': '1',
});
assert.equal(page.status, 200);
assert.doesNotMatch(page.value.html, /<script[^>]+src=/i);

assert.equal(await errorOf(text, 'pdf', fixture('empty.pdf')), 'EMPTY_OUTPUT');
assert.equal(await errorOf(text, 'odt', fixture('empty.odt')), 'EMPTY_OUTPUT');
for (const format of ['pdf', 'docx', 'pptx', 'odt'])
    assert.equal(
        await errorOf(text, format, Buffer.from('no document')),
        'INVALID_DOCUMENT',
        format
    );
assert.equal(
    await errorOf(text, 'docx', archive('word/document.xml', 1 << 27)),
    'DECOMPRESSION_LIMIT'
);
assert.equal(await errorOf(text, 'csv', pages), 'INVALID_REQUEST');
const { inputBytes } = capabilities.operations['document.extract-text'];
const padded = Buffer.alloc(inputBytes, 32);
pages.copy(padded);
assert.equal((await send(text, 'pdf', padded)).status, 200);
assert.equal(
    (await send(text, 'pdf', Buffer.alloc(inputBytes + 1))).status,
    413
);

// Ten files at once, as somebody adds them to one message.
const many = await Promise.all(
    Array.from({ length: 10 }, () => send(text, 'docx', fixture('sample.docx')))
);
assert.ok(many.every(({ status }) => status === 200));
console.log(
    `Every format of ${Object.keys(capabilities.operations).join(', ')} read`
);
