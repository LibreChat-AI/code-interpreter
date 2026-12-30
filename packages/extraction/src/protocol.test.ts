import assert from 'node:assert/strict';
import { test } from 'node:test';
import { limits, readPictureResult, readResult } from './protocol.js';
import type { Format, Path } from './protocol.js';

const read = (
    result: unknown,
    path: Path = '/v1/extract-text',
    format: Format = 'pdf'
) => readResult(Buffer.from(JSON.stringify(result)), { path, format });
const page = (index: number, text: string) => ({ kind: 'page', index, text });
const pages = (...segments: unknown[]) => ({ ok: true, segments });

test('takes over ordered pages and counts their bytes', () => {
    assert.deepEqual(read(pages(page(1, 'a'), page(2, '\u00e4'))), {
        textBytes: 3,
        segments: [page(1, 'a'), page(2, '\u00e4')],
    });
    for (const result of [
        pages(),
        pages(page(2, 'a')),
        pages(page(1, 'a'), page(1, 'b')),
        pages({ kind: 'document', index: 1, text: 'a' }),
        pages({ kind: 'page', index: 1, text: 1 }),
        pages(null),
        { ok: true },
        { segments: [page(1, 'a')] },
        [],
        null,
        'text',
    ])
        assert.throws(() => read(result), /INVALID_DOCUMENT/);
    assert.throws(() => read(pages(page(1, ' '))), /EMPTY_OUTPUT/);
});

test('takes over nothing the operation does not know', () => {
    const segment = { kind: 'document', index: 1, text: 'a', extra: 'b' };
    assert.deepEqual(
        read({ ok: true, segments: [segment], extra: 'b' }, undefined, 'docx'),
        {
            textBytes: 1,
            segments: [{ kind: 'document', index: 1, text: 'a' }],
        }
    );
    assert.deepEqual(read({ ok: true, html: '<p>', pages: 1 }, '/v1/preview'), {
        html: '<p>',
    });
    assert.throws(
        () => read(pages(page(1, 'a')), '/v1/preview'),
        /INVALID_DOCUMENT/
    );
});

test('replaces text that is not valid Unicode, refuses bytes that are not UTF-8', () => {
    assert.deepEqual(read(pages(page(1, 'a\ud800'))), {
        textBytes: 4,
        segments: [page(1, 'a\ufffd')],
    });
    for (const bytes of [
        Buffer.from([0xff]),
        Buffer.from('{'),
        Buffer.alloc(0),
    ])
        assert.throws(
            () =>
                readResult(bytes, { path: '/v1/extract-text', format: 'pdf' }),
            /INVALID_DOCUMENT/
        );
});

test('accepts the exact limits and nothing above', () => {
    const text = 'x'.repeat(limits.textBytes);
    assert.doesNotThrow(() => read(pages(page(1, text))));
    assert.throws(() => read(pages(page(1, `${text}x`))), /OUTPUT_LIMIT/);
    assert.throws(
        () => read({ ok: true, html: `${text}x` }, '/v1/preview'),
        /OUTPUT_LIMIT/
    );
    const many = Array.from({ length: limits.maxSegments + 1 }, (_, i) =>
        page(i + 1, 'a')
    );
    assert.throws(() => read(pages(...many)), /STRUCTURE_LIMIT/);
    assert.doesNotThrow(() =>
        read(pages(...many.slice(1).map((_, i) => page(i + 1, 'a'))))
    );
});

test('counts pages', () => {
    assert.deepEqual(read({ ok: true, pages: 601 }, '/v1/pdf-page-count'), {
        pages: 601,
    });
    for (const count of [0, -1, 1.5, '1', null])
        assert.throws(
            () => read({ ok: true, pages: count }, '/v1/pdf-page-count'),
            /INVALID_DOCUMENT/
        );
});

test('passes on known errors only', () => {
    assert.throws(
        () => read({ ok: false, code: 'ENCRYPTED_DOCUMENT' }),
        /ENCRYPTED_DOCUMENT/
    );
    for (const code of ['UNAVAILABLE', '<script>', undefined])
        assert.throws(() => read({ ok: false, code }), /INVALID_DOCUMENT/);
});

test('takes over what a picture is, and nothing else', () => {
    const facts = {
        format: 'heif',
        compression: 'av1',
        width: 4,
        height: 3,
        upright: { width: 3, height: 4 },
        orientation: 6,
        pages: 1,
    };
    const take = (result: unknown) =>
        readPictureResult(Buffer.from(JSON.stringify(result)));
    assert.deepEqual(
        take({ ok: true, changed: true, extra: 1, facts: { ...facts, a: 1 } }),
        { facts, changed: true }
    );
    for (const result of [
        null,
        { ok: false, code: 'INVALID_PICTURE' },
        { ok: false, code: 'ENCRYPTED_DOCUMENT' },
        { ok: true },
        { ok: true, facts: { ...facts, width: 0 } },
        { ok: true, facts: { ...facts, width: '4' } },
        { ok: true, facts: { ...facts, pages: 1.5 } },
        { ok: true, facts: { ...facts, format: 'a b' } },
        { ok: true, facts: { ...facts, format: 'x\r\ny' } },
        { ok: true, facts: { ...facts, upright: undefined } },
    ])
        assert.throws(() => take(result), /INVALID_PICTURE/);
});
