import type { Artifact, Lane, State } from './checkpoint-retention.js';

import {
    isLane,
    maxArtifacts,
    maxBytes,
    maxLanes,
} from './checkpoint-retention.js';

// At most 256 lane records and 256 charged artifacts with fixed-width IDs
// and safe integers. Leave slack above the largest v1 encoding, below the catalog cap.
const limit = 128 * 1024;
const version = 1;

function invalid(): never {
    throw new Error('Invalid checkpoint retention payload');
}

function record(
    value: unknown,
    keys: readonly string[]
): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        invalid();
    if (
        Object.keys(value).length !== keys.length ||
        !keys.every(key => Object.hasOwn(value, key))
    )
        invalid();
    return value as Record<string, unknown>;
}

function list(value: unknown, max: number): readonly unknown[] {
    if (!Array.isArray(value) || value.length > max) invalid();
    return value;
}

function integer(
    value: unknown,
    min: number,
    max = Number.MAX_SAFE_INTEGER
): number {
    if (
        typeof value !== 'number' ||
        !Number.isSafeInteger(value) ||
        value < min ||
        value > max ||
        Object.is(value, -0)
    )
        invalid();
    return value;
}

function wire(state: State) {
    return {
        version,
        lanes: [...state.lanes],
        garbage: state.garbage,
        artifacts: state.artifacts,
        bytes: state.bytes,
    };
}

function validate(value: unknown): State {
    const root = record(value, [
        'version',
        'lanes',
        'garbage',
        'artifacts',
        'bytes',
    ]);
    if (root.version !== version) invalid();
    const artifacts = integer(root.artifacts, 0, maxArtifacts);
    const bytes = integer(root.bytes, 0, maxBytes);
    const lanes = new Map<string, Lane>();
    const charged = new Set<string>();
    let total = 0;
    function charge(
        entry: Record<string, unknown>,
        expected?: string
    ): Artifact {
        const { lane, sequence } = record(entry.ref, ['lane', 'sequence']);
        if (!isLane(lane) || (expected !== undefined && lane !== expected))
            invalid();
        const seq = integer(sequence, 1);
        const size = integer(entry.bytes, 1, maxBytes);
        const key = `${lane}:${seq}`;
        if (
            charged.has(key) ||
            charged.size >= artifacts ||
            size > bytes - total
        )
            invalid();
        charged.add(key);
        total += size;
        return { ref: { lane, sequence: seq }, bytes: size };
    }

    for (const pair of list(root.lanes, maxLanes)) {
        const [lane, item] = list(pair, 2);
        if (!isLane(lane) || lanes.has(lane)) invalid();
        const entry = record(item, ['sequence', 'pending', 'verified']);
        const sequence = integer(entry.sequence, 0);
        const verified =
            entry.verified === null
                ? null
                : charge(record(entry.verified, ['ref', 'bytes']), lane);
        const candidate =
            entry.pending === null
                ? null
                : record(entry.pending, ['ref', 'bytes', 'expiresAt']);
        const pending = candidate && {
            ...charge(candidate, lane),
            expiresAt: integer(candidate.expiresAt, 1),
        };
        if (
            (pending && pending.ref.sequence !== sequence) ||
            (verified && verified.ref.sequence > sequence)
        )
            invalid();
        lanes.set(lane, { sequence, pending, verified });
    }

    const garbage = list(root.garbage, maxArtifacts).map(item => {
        const entry = charge(record(item, ['ref', 'bytes']));
        const lane = lanes.get(entry.ref.lane);
        if (!lane || entry.ref.sequence > lane.sequence) invalid();
        return entry;
    });
    if (charged.size !== artifacts || total !== bytes) invalid();
    return { lanes, garbage, artifacts, bytes };
}

function serialize(state: State): Buffer {
    return Buffer.from(JSON.stringify(wire(state)));
}

export function encodeRetention(state: State): Buffer {
    if (state.lanes.size > maxLanes) invalid();
    const payload = serialize(validate(wire(state)));
    if (payload.length > limit) invalid();
    return payload;
}

export function decodeRetention(payload: Buffer): State {
    if (!payload.length || payload.length > limit) invalid();
    let value: unknown;
    try {
        value = JSON.parse(payload.toString('utf8'));
    } catch {
        invalid();
    }
    const state = validate(value);
    // Byte equality enforces the v1 wire spelling and rejects duplicate fields
    // and malformed UTF-8 that JSON.parse could otherwise normalize.
    if (!serialize(state).equals(payload)) invalid();
    return state;
}
