// Uses the service as LibreChat does.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { deflateRawSync, crc32 } from 'node:zlib';

const host = process.env.EXTRACTION_HOST ?? 'extraction';
const port = process.env.EXTRACTION_PORT ?? 8000;
const token = readFileSync(
    process.env.EXTRACTION_TOKEN_FILE ?? '/run/extraction/token',
    'ascii'
);
// The library of the picture program, to draw samples and to look at the results.
const sharp = createRequire(
    '/opt/extraction/node_modules/@librechat/documents/package.json'
)('sharp');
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
                res.on('end', () => {
                    const body = Buffer.concat(chunks);
                    const result = res.headers['x-extraction-result'];
                    resolve({
                        status: res.statusCode,
                        value: JSON.parse(result ?? body.toString()),
                        body,
                    });
                });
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
const { 'picture.process': picture, ...documents } = capabilities.operations;
for (const [operation, { path, formats }] of Object.entries(documents))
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

/** Sends a picture, and behind it the overlay where there is one. */
const change = (job, input, overlay = Buffer.alloc(0)) =>
    send(picture.path, undefined, Buffer.concat([input, overlay]), {
        'X-Extraction-Format': [],
        'X-Extraction-Picture': JSON.stringify({
            ...job,
            overlayBytes: overlay.length,
        }),
    });
const plain = (width, height, background) =>
    sharp({ create: { width, height, channels: 3, background } });
const photo = await plain(1200, 900, '#48a')
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();
const upload = {
    operation: 'change',
    passes: [
        { upright: true, fit: { to: 'high', longest: 2000 } },
        { format: 'webp', unlessAlready: true },
    ],
};
const uploaded = await change(upload, photo);
assert.equal(uploaded.status, 200, uploaded.value.error?.code);
assert.equal(uploaded.value.changed, true);
assert.equal(
    uploaded.value.inputSha256,
    createHash('sha256').update(photo).digest('hex')
);
const { format, width, height } = await sharp(uploaded.body).metadata();
assert.deepEqual([format, width, height], ['webp', 768, 1024]);
assert.deepEqual(uploaded.value.facts.upright, { width, height });

const inspected = await change({ operation: 'inspect' }, photo);
assert.equal(inspected.value.changed, false);
assert.equal(inspected.body.length, 0);
assert.deepEqual(inspected.value.facts.upright, { width: 900, height: 1200 });

// Every format that people upload, also the ones that are only converted.
for (const name of ['png', 'jpeg', 'webp', 'gif', 'avif', 'tiff']) {
    const input = await plain(64, 48, '#a40').toFormat(name).toBuffer();
    const { status, value } = await change(
        { operation: 'verify', format: 'png' },
        input
    );
    assert.equal(status, 200, name);
    assert.equal(value.facts.format, 'png', name);
}
// Without a font every letter would be the same empty box.
const written = await Promise.all(
    ['ill', 'WMW'].map(text =>
        change(
            { operation: 'change', passes: [{ format: 'png' }] },
            Buffer.from(
                `<svg xmlns="http://www.w3.org/2000/svg" width="90" height="30"><text y="20" font-family="Arial">${text}</text></svg>`
            )
        )
    )
);
assert.ok(written.every(({ status }) => status === 200));
assert.notDeepEqual(written[0].body, written[1].body);

const overlay = await plain(8, 8, '#f00').png().toBuffer();
const labelled = await change(
    { operation: 'change', passes: [{ overlay: { left: 0, top: 0 } }] },
    await plain(64, 48, '#00f').png().toBuffer(),
    overlay
);
const [red, , blue] = await sharp(labelled.body).raw().toBuffer();
assert.deepEqual([red, blue], [255, 0]);

for (const operation of ['inspect', 'verify', 'change']) {
    const { status, value } = await change(
        { operation, ...(operation === 'change' && { passes: [{}] }) },
        Buffer.from('no picture')
    );
    assert.equal(status, 422);
    assert.equal(value.error.code, 'INVALID_PICTURE', operation);
}
// 48 megapixels are more than 100 MB of pixels. A job keeps them in memory, without a temporary file.
const large = await plain(8064, 6048, '#48a')
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();
const whole = await change({ operation: 'verify' }, large);
assert.equal(whole.status, 200, whole.value.error?.code);
assert.deepEqual(whole.value.facts.upright, { width: 6048, height: 8064 });

const largest = Buffer.alloc(picture.inputBytes);
photo.copy(largest);
assert.equal((await change({ operation: 'inspect' }, largest)).status, 200);
const beyond = Buffer.alloc(picture.inputBytes + 1);
assert.equal((await change({ operation: 'inspect' }, beyond)).status, 413);

// Ten at once, with documents in between.
const mixed = await Promise.all([
    ...Array.from({ length: 10 }, () => change(upload, photo)),
    ...Array.from({ length: 4 }, () =>
        send(text, 'docx', fixture('sample.docx'))
    ),
]);
assert.ok(mixed.every(({ status }) => status === 200));
console.log(
    `Every format of ${Object.keys(capabilities.operations).join(', ')} read`
);
