export const maxLanes = 256;
export const maxArtifacts = 256;
export const maxBytes = 512 * 1024 * 1024;
const incarnation = /^[0-9a-f]{64}$/;

export type Ref = Readonly<{ lane: string; sequence: number }>;
export type Publication = Readonly<{
    workerId: string;
    ownerScope: string;
    digest: string;
    payloadBytes: number;
}>;
export type Artifact = Readonly<{
    ref: Ref;
    bytes: number;
    publication?: Publication;
}>;
type Pending = Artifact & Readonly<{ expiresAt: number }>;
export type RestoreHold = Readonly<{
    key: string;
    restoreId: string;
    destinationReservation: string;
    sequence: number;
    digest: string;
    head: string;
    phase: 'held' | 'released';
}>;
export type Lane = Readonly<{
    sequence: number;
    pending: Pending | null;
    verified: Artifact | null;
    restore?: RestoreHold;
}>;
export type State = Readonly<{
    lanes: ReadonlyMap<string, Lane>;
    garbage: readonly Artifact[];
    artifacts: number;
    bytes: number;
}>;
type Command =
    | { kind: 'enroll'; lane: string }
    | {
          kind: 'reserve';
          lane: string;
          expectedSequence: number;
          bytes: number;
          expiresAt: number;
          now: number;
      }
    | {
          kind: 'promote';
          ref: Ref;
          expectedVerified: Ref | null;
          now: number;
      }
    | { kind: 'discard'; ref: Ref }
    | { kind: 'reclaimed'; ref: Ref };
type Status =
    | 'applied'
    | 'invalid'
    | 'missing'
    | 'conflict'
    | 'full'
    | 'expired'
    | 'already-current';

export function emptyRetention(): State {
    return { lanes: new Map(), garbage: [], artifacts: 0, bytes: 0 };
}

function same(left: Ref | null, right: Ref | null): boolean {
    if (left === null || right === null) return left === right;
    return left.lane === right.lane && left.sequence === right.sequence;
}

export function isLane(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        value.length === 64 &&
        incarnation.test(value)
    );
}

export function isCheckpointHead(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        (value.length === 40 || value.length === 64) &&
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
    );
}

function time(value: number): boolean {
    return Number.isSafeInteger(value) && value >= 0;
}

/**
 * Internal bookkeeping for a trusted worker adapter, not an admission, proof,
 * or persistence API. Lane keys are opaque, nonreused identities for the exact
 * admitted incarnation and authority scope, not worktree names or paths. A ref
 * is unique within one store lifetime; this slice never drops lane high-water marks.
 * Use only emptyRetention or a validated authoritative state, never request data.
 * `now` and `expiresAt` must use the same trusted timebase; unverifiable time means
 * no promotion. Verified expiry, retirement, and owner quotas are outside this slice.
 *
 * The adapter must serialize read/check/transition/durable commit on authoritative
 * state. Commit reservations (sequence and worst-case byte charge) before writing
 * bytes; a reservation alone says nothing about whether an artifact exists. Only
 * dispatch promote after verifying durable immutable bytes and fresh same-attempt
 * proof and rechecking live authority, incarnation and deadline under the commit
 * fence. Persist the new pointer and old garbage mark in one atomic commit before
 * reporting success. An already-current result is read-only, not fresh authority.
 *
 * Discard only the exact failed/abandoned attempt (including expired attempts).
 * Reclaim only durable garbage, after excluding readers and writers; acknowledge
 * only after durable deletion or verified durable absence, then atomically release
 * its charge. On an ambiguous commit, reload and validate or stop; never infer an
 * empty store, reuse a ref, reconstruct authority from bytes, or delete on a guess.
 */
export function transitionRetention(
    state: State,
    command: Command,
): { status: Status; state: State } {
    const reject = (status: Exclude<Status, 'applied'>) => ({ status, state });
    const lane = 'lane' in command ? command.lane : command.ref.lane;
    const current = state.lanes.get(lane);
    const update = (entry: Lane, changes: Partial<State> = {}) => {
        const lanes = new Map(state.lanes);
        lanes.set(lane, entry);
        return {
            status: 'applied' as const,
            state: { ...state, ...changes, lanes },
        };
    };

    if (command.kind === 'enroll') {
        if (!isLane(lane)) return reject('invalid');
        if (current) return reject('conflict');
        if (state.lanes.size >= maxLanes) return reject('full');
        return update({ sequence: 0, pending: null, verified: null });
    }
    if (!current) return reject('missing');

    if (command.kind === 'reclaimed') {
        const index = state.garbage.findIndex(entry =>
            same(entry.ref, command.ref),
        );
        if (index < 0) return reject('conflict');
        return {
            status: 'applied',
            state: {
                ...state,
                garbage: state.garbage.filter((_, i) => i !== index),
                artifacts: state.artifacts - 1,
                bytes: state.bytes - state.garbage[index].bytes,
            },
        };
    }

    if (command.kind === 'reserve') {
        const { bytes, expiresAt, now, expectedSequence } = command;
        if (
            !time(now) ||
            !time(expiresAt) ||
            !Number.isSafeInteger(bytes) ||
            bytes <= 0
        )
            return reject('invalid');
        if (expiresAt <= now) return reject('expired');
        if (current.sequence !== expectedSequence || current.pending)
            return reject('conflict');
        if (
            current.sequence === Number.MAX_SAFE_INTEGER ||
            state.artifacts >= maxArtifacts ||
            bytes > maxBytes - state.bytes
        )
            return reject('full');
        const sequence = current.sequence + 1;
        const pending = { ref: { lane, sequence }, bytes, expiresAt };
        return update(
            { ...current, sequence, pending },
            { artifacts: state.artifacts + 1, bytes: state.bytes + bytes },
        );
    }

    if (
        command.kind === 'promote' &&
        same(current.verified?.ref ?? null, command.ref)
    )
        return reject('already-current');
    const pending = current.pending;
    if (!pending || !same(pending.ref, command.ref)) return reject('conflict');
    const { expiresAt: _expiresAt, ...candidate } = pending;
    if (command.kind === 'discard') {
        return update(
            { ...current, pending: null },
            { garbage: [...state.garbage, candidate] },
        );
    }
    // Rotation would remove the exact verified root needed for restart.
    if (current.restore?.phase === 'held') return reject('conflict');
    if (!time(command.now)) return reject('invalid');
    if (pending.expiresAt <= command.now) return reject('expired');
    if (!same(current.verified?.ref ?? null, command.expectedVerified))
        return reject('conflict');
    return update(
        { ...current, pending: null, verified: candidate },
        current.verified
            ? { garbage: [...state.garbage, current.verified] }
            : undefined,
    );
}
