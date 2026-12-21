import type {
    Artifact,
    Lane,
    Publication,
    RestoreHold,
    State,
} from './checkpoint-retention.js';

import { isValidBridgeWorkerId } from './protocol.js';
import { maxStagePayloadBytes, stageNonceBytes } from './checkpoint-stage.js';
import {
    isCheckpointHead,
    isLane,
    maxArtifacts,
    maxBytes,
    maxLanes,
} from './checkpoint-retention.js';

// At most 256 lane records and 256 charged artifacts with fixed-width IDs
// and bounded publication bindings plus at most one hold per lane.
const v1Limit = 128 * 1024;
const limit = 256 * 1024;

function invalid(): never {
    throw new Error('Invalid checkpoint retention payload');
}

function record(
    value: unknown,
    keys: readonly string[],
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
    max = Number.MAX_SAFE_INTEGER,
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
    const lanes = [...state.lanes];
    const bound =
        lanes.some(
            ([, lane]) =>
                lane.verified?.publication || lane.pending?.publication,
        ) || state.garbage.some(artifact => artifact.publication);
    return {
        version: lanes.some(([, lane]) => lane.restore) ? 3 : bound ? 2 : 1,
        lanes,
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
    if (root.version !== 1 && root.version !== 2 && root.version !== 3)
        invalid();
    const artifacts = integer(root.artifacts, 0, maxArtifacts);
    const bytes = integer(root.bytes, 0, maxBytes);
    const lanes = new Map<string, Lane>();
    const charged = new Set<string>();
    let total = 0;
    const digests = new Set<string>();
    function publication(value: unknown, size: number): Publication {
        const { workerId, ownerScope, digest, payloadBytes } = record(value, [
            'workerId',
            'ownerScope',
            'digest',
            'payloadBytes',
        ]);
        if (
            typeof workerId !== 'string' ||
            !isValidBridgeWorkerId(workerId) ||
            !isLane(ownerScope) ||
            !isLane(digest) ||
            digests.has(digest) ||
            size > maxStagePayloadBytes + stageNonceBytes
        )
            invalid();
        const length = integer(payloadBytes, 1, maxStagePayloadBytes);
        if (length + stageNonceBytes !== size) invalid();
        digests.add(digest);
        return { workerId, ownerScope, digest, payloadBytes: length };
    }

    function charge(
        value: unknown,
        expected: string,
        pending: true,
    ): NonNullable<Lane['pending']>;
    function charge(value: unknown, expected?: string): Artifact;
    function charge(
        value: unknown,
        expected?: string,
        pending = false,
    ): Artifact {
        const bound =
            root.version !== 1 &&
            typeof value === 'object' &&
            value !== null &&
            Object.hasOwn(value, 'publication');
        const keys = pending ? ['ref', 'bytes', 'expiresAt'] : ['ref', 'bytes'];
        if (bound) keys.push('publication');
        const entry = record(value, keys);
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
        const artifact = {
            ref: { lane, sequence: seq },
            bytes: size,
            ...(pending ? { expiresAt: integer(entry.expiresAt, 1) } : {}),
        };
        return bound
            ? { ...artifact, publication: publication(entry.publication, size) }
            : artifact;
    }

    const restores = new Set<string>();
    const destinations = new Set<string>();
    for (const pair of list(root.lanes, maxLanes)) {
        const [lane, item] = list(pair, 2);
        if (!isLane(lane) || lanes.has(lane)) invalid();
        const keys = ['sequence', 'pending', 'verified'];
        const held =
            root.version === 3 &&
            item !== null &&
            typeof item === 'object' &&
            Object.hasOwn(item, 'restore');
        if (held) keys.push('restore');
        const entry = record(item, keys);
        const sequence = integer(entry.sequence, 0);
        const verified =
            entry.verified === null ? null : charge(entry.verified, lane);
        const pending =
            entry.pending === null ? null : charge(entry.pending, lane, true);
        if (
            (pending && pending.ref.sequence !== sequence) ||
            (verified && verified.ref.sequence > sequence) ||
            (pending?.publication &&
                verified?.publication &&
                (pending.publication.workerId !==
                    verified.publication.workerId ||
                    pending.publication.ownerScope !==
                        verified.publication.ownerScope))
        )
            invalid();
        let restore: RestoreHold | undefined;
        if (held) {
            const {
                key,
                restoreId,
                destinationReservation,
                sequence: selected,
                digest,
                head,
                phase,
            } = record(entry.restore, [
                'key',
                'restoreId',
                'destinationReservation',
                'sequence',
                'digest',
                'head',
                'phase',
            ]);
            if (
                !isLane(key) ||
                !isLane(restoreId) ||
                !isLane(destinationReservation) ||
                !isLane(digest) ||
                !isCheckpointHead(head) ||
                (phase !== 'held' && phase !== 'released') ||
                restores.has(restoreId) ||
                destinations.has(destinationReservation)
            )
                invalid();
            const seq = integer(selected, 1, sequence);
            if (
                phase === 'held' &&
                (verified?.ref.sequence !== seq ||
                    verified.publication?.digest !== digest)
            )
                invalid();
            restores.add(restoreId);
            destinations.add(destinationReservation);
            restore = {
                key,
                restoreId,
                destinationReservation,
                sequence: seq,
                digest,
                head,
                phase,
            };
        }
        lanes.set(lane, {
            sequence,
            pending,
            verified,
            ...(restore ? { restore } : {}),
        });
    }

    const garbage = list(root.garbage, maxArtifacts).map(item => {
        const entry = charge(item);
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
    // Byte equality rejects duplicate fields, invalid UTF-8 and noncanonical versions.
    if (
        (payload.length > v1Limit && wire(state).version === 1) ||
        !serialize(state).equals(payload)
    )
        invalid();
    return state;
}
