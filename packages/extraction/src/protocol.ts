const MiB = 1024 * 1024;
const spreadsheets = ['xlsx', 'xls', 'xlsb', 'ods'] as const;

export const limits = Object.freeze({
    textBytes: 15 * MiB,
    /** A text may take twice its size and more as JSON. */
    resultBytes: 64 * MiB,
    maxSegments: 20_000,
});

/** What the service does, by path. */
export const operations = Object.freeze({
    '/v1/extract-text': {
        operation: 'document.extract-text',
        formats: ['pdf', 'docx', 'pptx', 'odt', ...spreadsheets],
        inputBytes: 15 * MiB,
    },
    '/v1/preview': {
        operation: 'document.preview',
        formats: ['docx', 'pptx', 'csv', ...spreadsheets],
        inputBytes: 32 * MiB,
    },
    '/v1/pdf-page-count': {
        operation: 'document.pdf-page-count',
        formats: ['pdf'],
        inputBytes: 32 * MiB,
    },
} as const);
export type Path = keyof typeof operations;
export type Format = typeof operations[Path]['formats'][number];

const office = 'application/vnd.openxmlformats-officedocument';
export const mimeTypes: Readonly<Record<Format, string>> = Object.freeze({
    pdf: 'application/pdf',
    docx: `${office}.wordprocessingml.document`,
    pptx: `${office}.presentationml.presentation`,
    xlsx: `${office}.spreadsheetml.sheet`,
    xls: 'application/vnd.ms-excel',
    xlsb: 'application/vnd.ms-excel.sheet.binary.macroenabled.12',
    ods: 'application/vnd.oasis.opendocument.spreadsheet',
    odt: 'application/vnd.oasis.opendocument.text',
    csv: 'text/csv',
});

/** The answers of the document program for a file it cannot read. */
const documentErrors = [
    'INPUT_LIMIT',
    'DECOMPRESSION_LIMIT',
    'STRUCTURE_LIMIT',
    'ENCRYPTED_DOCUMENT',
    'EMPTY_OUTPUT',
    'UNSUPPORTED_FORMAT',
    'INVALID_DOCUMENT',
] as const;
export type ErrorCode =
    | typeof documentErrors[number]
    | 'INVALID_REQUEST'
    | 'OUTPUT_LIMIT'
    | 'RESOURCE_LIMIT'
    | 'BUSY'
    | 'DEADLINE'
    | 'CANCELLED'
    | 'UNAVAILABLE';
export class ExtractionError extends Error {
    constructor(readonly code: ErrorCode) {
        super(code);
    }
}

export interface Request {
    path: Path;
    format: Format;
    /** Preview: load no viewer from a CDN. */
    offline?: boolean;
    /** Preview: limits for EMF and WMF pictures in presentations. */
    metafileLimits?: Record<string, number>;
}
export interface Segment {
    kind: 'page' | 'document';
    index: number;
    text: string;
}
export type Content =
    | { textBytes: number; segments: Segment[] }
    | { html: string }
    | { pages: number };

const invalid = (): never => {
    throw new ExtractionError('INVALID_DOCUMENT');
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

function readSegments(value: unknown, format: Format): Content {
    if (!Array.isArray(value) || !value.length) return invalid();
    if (value.length > (format === 'pdf' ? limits.maxSegments : 1))
        throw new ExtractionError('STRUCTURE_LIMIT');
    const kind = format === 'pdf' ? 'page' : 'document';
    let textBytes = 0;
    const segments = value.map((segment: unknown, position): Segment => {
        const index = position + 1;
        if (
            !isRecord(segment) ||
            segment.kind !== kind ||
            segment.index !== index ||
            typeof segment.text !== 'string'
        )
            return invalid();
        const text = segment.text.toWellFormed();
        textBytes += Buffer.byteLength(text);
        return { kind, index, text };
    });
    if (textBytes > limits.textBytes) throw new ExtractionError('OUTPUT_LIMIT');
    if (!segments.some(({ text }) => text.trim()))
        throw new ExtractionError('EMPTY_OUTPUT');
    return { textBytes, segments };
}

/**
 * Takes over what the document program left. That program read an unknown file, so nothing in its
 * result counts before it was checked here.
 */
export function readResult(
    bytes: Buffer,
    { path, format }: Pick<Request, 'path' | 'format'>
): Content {
    let result: unknown;
    try {
        result = JSON.parse(
            new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        );
    } catch {
        return invalid();
    }
    if (!isRecord(result)) return invalid();
    if (result.ok !== true) {
        const code = documentErrors.find(known => known === result.code);
        throw new ExtractionError(code ?? 'INVALID_DOCUMENT');
    }
    if (path === '/v1/extract-text')
        return readSegments(result.segments, format);
    if (path === '/v1/preview') {
        if (typeof result.html !== 'string' || !result.html) return invalid();
        const html = result.html.toWellFormed();
        if (Buffer.byteLength(html) > limits.textBytes)
            throw new ExtractionError('OUTPUT_LIMIT');
        return { html };
    }
    const { pages } = result;
    return typeof pages === 'number' && Number.isSafeInteger(pages) && pages > 0
        ? { pages }
        : invalid();
}
