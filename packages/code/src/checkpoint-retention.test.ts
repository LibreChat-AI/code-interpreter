import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyRetention, transitionRetention } from './checkpoint-retention.js';

type Command = Parameters<typeof transitionRetention>[1];
type Status = ReturnType<typeof transitionRetention>['status'];

const lane = 'a'.repeat(64);
const other = 'b'.repeat(64);
const bytes = 16 * 1024 * 1024;

function fixture() {
    let state = emptyRetention();
    return {
        read: () => state,
        apply(command: Command, status: Status = 'applied') {
            const result = transitionRetention(state, command);
            assert.equal(result.status, status);
            if (status !== 'applied') assert.strictEqual(result.state, state);
            state = result.state;
        },
    };
}

function reserve(expectedSequence: number, charge = bytes, id = lane): Command {
    return {
        kind: 'reserve',
        lane: id,
        expectedSequence,
        bytes: charge,
        now: 10,
        expiresAt: 20,
    };
}

function ref(sequence: number, id = lane) {
    return { lane: id, sequence };
}

function promote(
    sequence: number,
    expectedVerified: ReturnType<typeof ref> | null,
    now = 11
): Command {
    return { kind: 'promote', ref: ref(sequence), expectedVerified, now };
}

test('requires explicit enrollment and never resets an enrolled incarnation', () => {
    const { apply, read } = fixture();
    apply(reserve(0), 'missing');
    apply(promote(1, null), 'missing');
    apply({ kind: 'enroll', lane: 'worktree-name' }, 'invalid');
    apply({ kind: 'enroll', lane });
    const before = read();
    apply(reserve(0));
    assert.deepEqual(before.lanes.get(lane), {
        sequence: 0,
        pending: null,
        verified: null,
    });
    assert.equal(before.bytes, 0);
    apply({ kind: 'enroll', lane }, 'conflict');
    apply(reserve(1), 'conflict');
    apply({ kind: 'discard', ref: ref(1) });
    apply({ kind: 'reclaimed', ref: ref(1) });
    apply(reserve(0), 'conflict');
    apply(reserve(1));
    assert.deepEqual(read().lanes.get(lane)?.pending?.ref, ref(2));
});

test('promotes only the exact pending attempt and expected pointer, including absence', () => {
    const { apply, read } = fixture();
    apply({ kind: 'enroll', lane });
    apply({ kind: 'enroll', lane: other });
    apply(reserve(0));
    apply(reserve(0, bytes, other));
    apply(promote(1, ref(1, other)), 'conflict');
    apply(promote(1, null));
    apply(reserve(1));
    apply(promote(2, null), 'conflict');
    apply(promote(2, ref(1, other)), 'conflict');
    apply(promote(2, ref(2)), 'conflict');
    apply({ kind: 'discard', ref: ref(2, other) }, 'conflict');
    const before = read();
    apply(promote(2, ref(1)));
    assert.deepEqual(before.lanes.get(lane)?.verified?.ref, ref(1));
    assert.deepEqual(before.lanes.get(lane)?.pending?.ref, ref(2));
    assert.deepEqual(before.garbage, []);
    assert.deepEqual(read().lanes.get(lane)?.verified?.ref, ref(2));
    assert.equal(read().lanes.get(lane)?.pending, null);
    assert.deepEqual(read().lanes.get(other)?.pending?.ref, ref(1, other));
    assert.deepEqual(read().garbage, [{ ref: ref(1), bytes }]);
    assert.equal(read().bytes, before.bytes);
    assert.equal(read().artifacts, before.artifacts);
});

test('expiration, failed attempts, and stale or lost retries preserve the latest verified pointer', () => {
    const { apply, read } = fixture();
    apply({ kind: 'enroll', lane });
    apply(reserve(0));
    apply(promote(1, null));
    apply(promote(1, null, 21), 'already-current');
    apply(reserve(1));
    apply(promote(2, ref(1), Number.NaN), 'invalid');
    apply(promote(2, ref(1), 20), 'expired');
    apply({ kind: 'reclaimed', ref: ref(2) }, 'conflict');
    apply({ kind: 'discard', ref: ref(2) });
    assert.deepEqual(read().lanes.get(lane)?.verified?.ref, ref(1));
    assert.equal(read().bytes, 2 * bytes);
    apply(reserve(1), 'conflict');
    apply(reserve(2));
    apply(promote(2, ref(1)), 'conflict');
    apply({ kind: 'discard', ref: ref(2) }, 'conflict');
    apply(promote(3, ref(1)));
    apply(promote(1, null), 'conflict');
    apply(promote(3, ref(1)), 'already-current');
    apply({ kind: 'reclaimed', ref: ref(3) }, 'conflict');
    apply({ kind: 'discard', ref: ref(3) }, 'conflict');
    assert.deepEqual(read().lanes.get(lane)?.verified?.ref, ref(3));
});

test('5,000 synthetic promotions plateau at two charged entries with simulated cleanup', () => {
    const { apply, read } = fixture();
    apply({ kind: 'enroll', lane });
    for (let seq = 1; seq <= 5_000; seq++) {
        const prior = seq === 1 ? null : ref(seq - 1);
        apply(reserve(seq - 1));
        apply(promote(seq, prior));
        assert.equal(read().lanes.size, 1);
        assert.equal(read().artifacts, prior ? 2 : 1);
        assert.equal(read().bytes, (prior ? 2 : 1) * bytes);
        assert.equal(read().garbage.length, prior ? 1 : 0);
        assert.deepEqual(read().lanes.get(lane)?.verified?.ref, ref(seq));
        if (prior) {
            apply({ kind: 'reclaimed', ref: prior });
            apply({ kind: 'reclaimed', ref: prior }, 'conflict');
        }
        assert.equal(read().artifacts, 1);
        assert.equal(read().bytes, bytes);
        assert.equal(read().garbage.length, 0);
    }
});

test('byte and entry exhaustion keep the last verified entry and charge garbage until acknowledged', () => {
    for (const [size, limit] of [
        [bytes, 32],
        [1, 256],
    ]) {
        const { apply, read } = fixture();
        apply({ kind: 'enroll', lane });
        for (let seq = 1; seq <= limit; seq++) {
            apply(reserve(seq - 1, size));
            apply(promote(seq, seq === 1 ? null : ref(seq - 1)));
        }
        apply(reserve(limit, size), 'full');
        assert.deepEqual(read().lanes.get(lane)?.verified?.ref, ref(limit));
        assert.equal(read().garbage.length, limit - 1);
        assert.equal(read().bytes, limit * size);
        assert.equal(read().artifacts, limit);
        apply({ kind: 'reclaimed', ref: ref(1) });
        apply(reserve(limit, size));
        assert.deepEqual(read().lanes.get(lane)?.verified?.ref, ref(limit));
    }
});

test('caps lane metadata and fails closed on sequence exhaustion', () => {
    const { apply, read } = fixture();
    for (let i = 0; i < 256; i++) {
        apply({ kind: 'enroll', lane: i.toString(16).padStart(64, '0') });
    }
    apply({ kind: 'enroll', lane }, 'full');
    assert.equal(read().lanes.size, 256);

    const last = Number.MAX_SAFE_INTEGER;
    const verified = { ref: ref(last - 1), bytes };
    const seed = {
        ...emptyRetention(),
        lanes: new Map([
            [lane, { sequence: last - 1, pending: null, verified }],
        ]),
        artifacts: 1,
        bytes,
    };
    const reserved = transitionRetention(seed, reserve(last - 1));
    assert.equal(reserved.status, 'applied');
    const promoted = transitionRetention(
        reserved.state,
        promote(last, ref(last - 1))
    );
    assert.equal(promoted.status, 'applied');
    const exhausted = transitionRetention(promoted.state, reserve(last));
    assert.equal(exhausted.status, 'full');
    assert.strictEqual(exhausted.state, promoted.state);
    assert.deepEqual(exhausted.state.lanes.get(lane)?.verified?.ref, ref(last));
});
