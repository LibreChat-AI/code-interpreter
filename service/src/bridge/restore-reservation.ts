import { createHash } from 'node:crypto';

import type Redis from 'ioredis';
import type { RedisBridgePairingStore } from './pairing';
import type { RestoreEvidence, RestoreSelector } from '../../../packages/code/src/restore-evidence';

import { isValidBridgeWorkerId } from '../../../packages/code/src/protocol';
import { credentialDigestKey, workerIdentityKey, workerPairingGenerationKey, workerStableIdentityKey } from './pairing';

export interface RestoreCheckout {
  workerId: string;
  workerIdentityId: string;
  pairingGeneration: number;
  tenantId: string;
  /** Durable enrollment, not the bridge registration incarnation or a path. */
  checkoutIncarnation: string;
  /** Device and inode of the pinned physical checkout; decimal strings. */
  device: string;
  inode: string;
}

export interface RestoreReservation {
  checkout: RestoreCheckout;
  ownerScope: string;
  sourceIncarnation: string;
  sourceGuard: Readonly<{ ownerId: string; quarantinedAt: string }>;
  restoreId: string;
  selector: RestoreSelector;
  /** Exact proof-bound publication/restore hold key from restoreBinding. */
  retainedBinding: string;
  /** Deterministic reservation key; the lane name is `restore-${destination}`. */
  destination: string;
}

interface RestoreRunPin {
  reservation: RestoreReservation;
  evidence: RestoreEvidence;
  /** Canonical digest of the immutable row/selection/attachment epoch/commit mapping. */
  bindingDigest: string;
}

interface RestoreRun {
  /** Post-claim revision returned by the winning Mongo CAS, never a reread. */
  serial: number;
  /** Canonical exact grant digest (holder, fingerprint and execution ID), shared by both purposes. */
  grantDigest: string;
}

declare const verifiedRunPermit: unique symbol;

/** Internal verifier output only. There is deliberately no producer in this slice. */
export interface VerifiedRestoreRunPermit {
  readonly [verifiedRunPermit]: true;
  readonly pin: RestoreRunPin;
  readonly run: RestoreRun;
  readonly expires: number;
  readonly credential: string;
  readonly assignmentId: string;
  /** SHA-256 of the exact server-side serialized request, not a client hash. */
  readonly requestDigest: string;
}

type Paired = Awaited<ReturnType<RedisBridgePairingStore['authorize']>>;

const digest = /^[0-9a-f]{64}$/;
const decimal = /^(0|[1-9][0-9]{0,19})$/;
const maxRevision = 2147483647;

const idleRevision = `
local function idleRevision(state)
  local rev = string.match(state, '^idle:(%d+)$')
  if rev and #rev <= 10 and tonumber(rev) <= 2147483647 and tostring(tonumber(rev)) == rev then return rev end
end
`;

/** Internal only. Callers must pin the route to the verified physical checkout,
 * exclude legacy replicas and other ingress, and prove the lane drained before
 * opting in. Never derive this configuration from requests or registration. */
export interface RestoreDispatchEnrollment {
    readonly checkout: Readonly<RestoreCheckout>;
    readonly workspaceId: string;
}

/** Compose with bridge admission; claim *before* publishing executable work.
 * If a later command in the same script fails, the claim deliberately stays. */
export function restoreDispatchWriter(checkout: RestoreCheckout) {
    const { key, field, enrollment, binding } = checkoutKeys(checkout);
    const prefix = (
        key: string,
        field: string,
        enrollment: string,
        binding: string
    ) => `
    local function dispatchState()
      if redis.call('PTTL', ${key}) ~= -1 or redis.call('HGET', ${key}, ${enrollment}) ~= ${binding} then return '' end
      local state = redis.call('HGET', ${key}, ${field})
      if not state or string.sub(state, 1, #${binding}) ~= ${binding} then return '' end
      return string.sub(state, #${binding} + 1)
    end`;
    return {
        key,
        args: [field, enrollment, binding],
        claim: (
            key: string,
            field: string,
            enrollment: string,
            binding: string,
            exact: string
        ) => `
      ${idleRevision}
      ${prefix(key, field, enrollment, binding)}
      local rev = idleRevision(dispatchState())
      if not rev or tonumber(rev) == 2147483647 then return -5 end
      redis.call('HSET', ${key}, ${field}, ${binding} .. 'dispatch:' .. tostring(tonumber(rev) + 1) .. ':' .. ${exact})`,
        requireDispatch: (key: string, field: string, enrollment: string, binding: string, exact: string) => `
      ${prefix(key, field, enrollment, binding)}
      ${idleRevision}
      local rev, owner = string.match(dispatchState(), '^dispatch:(%d+):(.+)$')
      if owner ~= ${exact} or not idleRevision('idle:' .. rev) or rev == '0' then return 0 end`,
        finish: (
            key: string,
            field: string,
            enrollment: string,
            binding: string,
            exact: string
        ) => `
      ${prefix(key, field, enrollment, binding)}
      ${idleRevision}
      local rev, owner = string.match(dispatchState(), '^dispatch:(%d+):(.+)$')
      if owner == ${exact} and idleRevision('idle:' .. rev) and rev ~= '0' then redis.call('HSET', ${key}, ${field}, ${binding} .. 'idle:' .. rev) end`,
    };
}

function matches(value: string, pattern: RegExp): boolean {
  return typeof value === 'string' && pattern.test(value);
}

function text(value: string, max: number): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function checkoutKeys(input: RestoreCheckout) {
  const { workerId, workerIdentityId, pairingGeneration, tenantId, checkoutIncarnation, device, inode } = input;
  if ((typeof workerId !== 'string' || !isValidBridgeWorkerId(workerId)) ||
    !matches(workerIdentityId, /^[a-zA-Z0-9_-]{24}$/) ||
    !Number.isSafeInteger(pairingGeneration) || pairingGeneration < 0 ||
    !text(tenantId, 256) || !matches(checkoutIncarnation, digest) ||
    !matches(device, decimal) || !matches(inode, decimal) || inode === '0') {
    throw new Error('Invalid restore checkout identity');
  }
  return {
    key: `codeapi:bridge:restore-reservations:v1:${workerId}`,
    // An alias or pairing change must not put writers in a different gate.
    field: `checkout:${device}:${inode}`,
    enrollment: `enrollment:${checkoutIncarnation}`,
    binding: JSON.stringify([workerId, workerIdentityId, pairingGeneration, tenantId, checkoutIncarnation, device, inode]) + ':',
  };
}

// A single key and one mutating command per transition. Redis Lua does not roll
// back earlier writes if a subsequent write errors.
const transition = `
${idleRevision}
local command, checkout, enrollment, binding, operation, exact, evidence = unpack(ARGV)
local key = KEYS[1]
local ttl = redis.call('PTTL', key)
if ttl ~= -1 and ttl ~= -2 then return 'unavailable' end
local state = redis.call('HGET', key, checkout)
local enrolled = redis.call('HGET', key, enrollment)
if command == 'enroll' then
  if state or enrolled then return 'unavailable' end
  redis.call('HSET', key, checkout, binding .. 'idle:0', enrollment, binding)
  return 'enrolled'
end
if enrolled ~= binding or not state or string.sub(state, 1, #binding) ~= binding then
  return 'unavailable'
end
state = string.sub(state, #binding + 1)
local idle = idleRevision(state)
if command == 'claim' then
  if not idle or tonumber(idle) == 2147483647 then return 'unavailable' end
  local revision = tostring(tonumber(idle) + 1)
  redis.call('HSET', key, checkout, binding .. 'writer:' .. revision)
  return revision
end
if command == 'finish' then
  if state ~= 'writer:' .. operation then return 'unavailable' end
  redis.call('HSET', key, checkout, binding .. 'idle:' .. operation)
  return 'finished'
end
local record = redis.call('HGET', key, operation)
exact = binding .. exact
local held = 'restore:' .. operation
local prefix = exact .. ':verified:v1:'
if state == held and record then
  if command == 'verify' then
    local verified = prefix .. evidence
    if record == verified then return 'existing' end
    if record ~= exact then return 'unavailable' end
    redis.call('HSET', key, operation, verified)
    return 'recorded'
  end
  if record == exact then return 'existing' end
  if string.sub(record, 1, #prefix) == prefix then
    local dev, ino, regDev, regIno = string.match(string.sub(record, #prefix + 1), '^(%d+):(%d+):(%d+):(%d+)$')
    local function decimal(value) return value and #value <= 20 and (value == '0' or string.sub(value, 1, 1) ~= '0') end
    if decimal(dev) and decimal(ino) and ino ~= '0' and decimal(regDev) and decimal(regIno) and regIno ~= '0' then
      return 'existing'
    end
  end
end
if command ~= 'reserve' or not idle or record then return 'unavailable' end
redis.call('HSET', key, checkout, binding .. held, operation, exact)
return 'reserved'
`;

// Non-expiring interlock for seal and lost replies. The ordinary assignment
// owns the queue, lease and ACK; this field never publishes work separately.
const runTransition = `
local function restoreRun(command, k, a)
  local checkout, enrollment, binding, operation, verified, pin, serial, grant,
    expiry, generation, identity, credential, ref, incarnation, ready, registration = unpack(ARGV, a, a + 15)
  local key = KEYS[k]
  if redis.call('PTTL', key) ~= -1 or redis.call('HGET', key, enrollment) ~= binding or
     redis.call('HGET', key, checkout) ~= binding .. 'restore:' .. operation or
     redis.call('HGET', key, operation) ~= verified then return 'unavailable' end
  local slot = 'run:v1:' .. checkout
  local current = redis.call('HGET', key, slot)
  local zero = pin .. ':0'
  if command == 'pin' then
    if current then return current == zero and 'pinned' or 'unavailable' end
    redis.call('HSET', key, slot, zero)
    return 'pinned'
  end
  if not current or string.sub(current, 1, #pin + 1) ~= pin .. ':' then return 'unavailable' end
  local state = string.sub(current, #pin + 2)
  local marker, last = string.find(state, ':intent:', 1, true)
  local phase = ':intent:'
  if not marker then
    marker, last = string.find(state, ':started:', 1, true)
    phase = ':started:'
  end
  local outstanding
  if marker then
    outstanding = string.sub(state, last + 1)
    local active, grantDigest, ref = string.match(outstanding, '^([1-9]%d*):([0-9a-f]+):([0-9a-f]+)$')
    if not active or #active > 16 or tonumber(active) > 9007199254740991 or #grantDigest ~= 64 or #ref ~= 64 then
      return 'unavailable'
    end
    state = string.sub(state, 1, marker - 1)
  end
  local floor, receipt = '0', nil
  if state ~= '0' then
    floor, receipt = string.match(state, '^([1-9]%d*):([0-9a-f]+)$')
    if not floor or #floor > 16 or tonumber(floor) > 9007199254740991 or #receipt ~= 64 then
      return 'unavailable'
    end
  end
  local owner = serial .. ':' .. grant .. ':'
  if command == 'seal' then
    if outstanding then
      -- The exact owner fences admission; sealing is not closure evidence.
      if tonumber(serial) > tonumber(floor) and string.sub(outstanding, 1, #owner) == owner then
        redis.call('HSET', key, slot, pin .. ':' .. serial .. ':' .. grant .. phase .. outstanding)
      end
      return 'unavailable'
    end
    if tonumber(serial) < tonumber(floor) then return 'unavailable' end
    if serial == floor then return receipt == grant and 'sealed-empty' or 'unavailable' end
    redis.call('HSET', key, slot, pin .. ':' .. serial .. ':' .. grant)
    return 'sealed-empty'
  end
  if command == 'close-observed' then
    if phase ~= ':started:' or outstanding ~= owner .. ref or floor ~= serial or receipt ~= grant then return 'unavailable' end
    if (redis.call('GET', KEYS[k+1]) or '0') ~= generation or redis.call('GET', KEYS[k+2]) ~= identity or
       redis.call('GET', KEYS[k+3]) ~= credential or redis.call('EXISTS', KEYS[k+4]) ~= 1 or
       redis.call('GET', KEYS[k+7]) ~= incarnation then return 'unavailable' end
    redis.call('HSET', key, slot, pin .. ':' .. state)
    return 'closed'
  end
  if (command ~= 'probe' and command ~= 'publish' and command ~= 'start') or tonumber(serial) <= tonumber(floor) then return 'unavailable' end
  if (redis.call('GET', KEYS[k+1]) or '0') ~= generation or redis.call('GET', KEYS[k+2]) ~= identity or
     redis.call('GET', KEYS[k+3]) ~= credential or redis.call('EXISTS', KEYS[k+4]) ~= 1 then return 'unavailable' end
  local now = redis.call('TIME')
  if tonumber(expiry) <= tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000) then return 'unavailable' end
  if command == 'probe' then return 'above-floor' end
  if redis.call('EXISTS', KEYS[k+5], KEYS[k+6]) ~= 0 or
     redis.call('GET', KEYS[k+7]) ~= incarnation or redis.call('GET', KEYS[k+8]) ~= ready or
     redis.call('GET', KEYS[k+9]) ~= registration then return 'unavailable' end
  local exact = owner .. ref
  if command == 'start' then
    if phase ~= ':intent:' or outstanding ~= exact then return 'unavailable' end
    redis.call('HSET', key, slot, pin .. ':' .. state .. ':started:' .. exact)
    return 'started'
  end
  if outstanding then return 'unavailable' end
  redis.call('HSET', key, slot, current .. ':intent:' .. exact)
  return 'published'
end
`;

type DarkRunPublication = Readonly<{
  ref: string;
  incarnation: string;
  ready: string;
  registration: string;
  keys: readonly [drain: string, fenced: string, activeIncarnation: string, ready: string, registration: string];
}>;

/** Compose the held restore interlock with the ordinary publication and start CAS. */
export function restoreRunAssignment(permit: VerifiedRestoreRunPermit, publication: DarkRunPublication) {
  if (!Number.isSafeInteger(permit.expires) || permit.expires < 1 ||
    !matches(permit.credential, digest) || !matches(publication.ref, digest) || !matches(permit.requestDigest, digest)) return;
  // The exact owner includes the immutable permit inputs, not just the assignment.
  // In particular a new expiry must not extend the replay window for an old owner.
  const ref = createHash('sha256').update(JSON.stringify([
    'librechat/restore-run-assignment/v1', publication.ref, permit.requestDigest, permit.credential, permit.expires, publication.ready,
  ])).digest('hex');
  const cas = runCAS(permit.pin, permit.run, permit.expires, permit.credential, publication, ref);
  if (cas != null) return { ...cas, publish: (key: number, arg: number) =>
    `${runTransition}\nif restoreRun('publish', ${key}, ${arg}) ~= 'published' then return 0 end`, start: (key: number, arg: number) =>
    `${runTransition}\nif restoreRun('start', ${key}, ${arg}) ~= 'started' then return 0 end`,
    closeObserved: (key: number, arg: number) =>
      `${runTransition}\nreturn restoreRun('close-observed', ${key}, ${arg}) == 'closed' and 1 or 0` };
}

function runCAS(pin: RestoreRunPin, run?: RestoreRun, expires = 0, credential = '', publication?: DarkRunPublication, ref?: string) {
  if (!matches(pin.bindingDigest, digest) || (run != null &&
    (!Number.isSafeInteger(run.serial) || run.serial < 1 || !matches(run.grantDigest, digest)))) return;
  const { reservation } = pin;
  const evidence = verifiedEvidence(reservation, pin.evidence);
  if (evidence == null) return;
  const checkout = reservation.checkout;
  const { key, field, enrollment, binding } = checkoutKeys(checkout);
  return {
    keys: [key, ...(credential === '' ? [] : [workerPairingGenerationKey(checkout.workerId),
      workerStableIdentityKey(checkout.workerId), workerIdentityKey(checkout.workerId), credentialDigestKey(credential),
      ...(publication?.keys ?? [])])],
    args: [field, enrollment, binding, `operation:${reservation.restoreId}`,
      `${binding}${reservationIdentity(reservation)}:verified:v1:${evidence}`,
      pin.bindingDigest, String(run?.serial ?? 0), run?.grantDigest ?? '', String(expires),
      String(checkout.pairingGeneration), checkout.workerIdentityId, credential,
      ...(publication == null ? [] : [ref!, publication.incarnation, publication.ready, publication.registration])],
  };
}

function restoreRun(redis: Pick<Redis, 'eval'>, command: 'pin' | 'seal' | 'probe', pin: RestoreRunPin,
  run?: RestoreRun, expires = 0, credential = '') {
  if (command !== 'pin' && run == null) return;
  const cas = runCAS(pin, run, expires, credential);
  if (cas != null) return redis.eval(`${runTransition}\nreturn restoreRun(ARGV[1], 1, 2)`,
    cas.keys.length, ...cas.keys, command, ...cas.args);
}

/** Dark persistence only: no caller authentication, local quiet proof, or attach.
 * A restore has no release transition here. Its exact retry is a read, not a
 * second execution claim. Requires a durable, non-evicting Redis; do not enroll
 * a previously enrolled checkout on missing state or use this after data loss.
 */
export class RedisRestoreReservations {
  constructor(private readonly redis: Pick<Redis, 'eval'>) {}

  /** Only for a newly verified physical checkout, never restart/recovery. */
  async enroll(checkout: RestoreCheckout): Promise<boolean> {
    return (await this.run(checkout, 'enroll')) === 'enrolled';
  }

  /** One competing writer per checkout. A lost reply does not free its claim. */
  async claimWriter(checkout: RestoreCheckout): Promise<number | undefined> {
    const reply = await this.run(checkout, 'claim');
    if (typeof reply === 'string' && /^[1-9][0-9]{0,9}$/.test(reply) && Number(reply) <= maxRevision) {
      return Number(reply);
    }
  }

  /** The future caller must independently prove this exact writer stopped. */
  async finishWriter(checkout: RestoreCheckout, revision: number): Promise<boolean> {
    if (!Number.isInteger(revision) || revision < 1 || revision > maxRevision) return false;
    return (await this.run(checkout, 'finish', String(revision))) === 'finished';
  }

  async reserve(input: RestoreReservation): Promise<'reserved' | 'existing' | 'unavailable'> {
    const reply = await this.reservation(input, 'reserve');
    return reply === 'reserved' || reply === 'existing' ? reply : 'unavailable';
  }

  async has(input: RestoreReservation): Promise<boolean> {
    return (await this.reservation(input, 'lookup')) === 'existing';
  }

  /**
   * Storage CAS only. Invoke inside the trusted worker verification continuation.
   * Never accept a wire assertion or use a matching row as fresh authorization.
   * No read-only evidence replay: a retry supplies freshly verified evidence.
   * An acknowledged write requires a durable, non-evicting Redis (e.g.
   * appendfsync always in an isolated standalone cell). A lost reply is ambiguous.
   */
  async recordVerified(input: RestoreReservation, observation: RestoreEvidence): Promise<'recorded' | 'existing' | 'unavailable'> {
    const evidence = verifiedEvidence(input, observation);
    if (evidence == null) return 'unavailable';
    const reply = await this.reservation(input, 'verify', evidence);
    return reply === 'recorded' || reply === 'existing' ? reply : 'unavailable';
  }

  /** Trusted one-time fixture provisioning, never from a permit or on recovery. */
  async pinDarkRun(pin: RestoreRunPin): Promise<boolean> {
    return await restoreRun(this.redis, 'pin', pin) === 'pinned';
  }

  /** Trusted exact seal input only. Revocation does not prevent sealing an empty slot.
   * Not a verifyRunDrain port: an outstanding intent cannot be retired here. */
  async sealDarkRun(pin: RestoreRunPin, run: RestoreRun): Promise<'sealed-empty' | 'unavailable'> {
    return await restoreRun(this.redis, 'seal', pin, run) === 'sealed-empty' ? 'sealed-empty' : 'unavailable';
  }

  /** Read-only fence probe, NOT authorization to publish after this call returns. */
  async probeDarkRun(pin: RestoreRunPin, run: RestoreRun, expires: number, paired: Paired): Promise<boolean> {
    const checkout = pin.reservation.checkout;
    if (!Number.isSafeInteger(expires) || expires < 1 || paired.workerId !== checkout.workerId ||
      paired.identityId !== checkout.workerIdentityId || paired.pairingGeneration !== checkout.pairingGeneration ||
      paired.binding?.tenantId !== checkout.tenantId || paired.credentialId !== paired.activeCredentialId ||
      !matches(paired.credentialId, digest)) return false;
    return await restoreRun(this.redis, 'probe', pin, run, expires, paired.credentialId) === 'above-floor';
  }

  private reservation(input: RestoreReservation, command: 'lookup' | 'reserve' | 'verify', evidence = '') {
    return this.run(input.checkout, command, `operation:${input.restoreId}`, reservationIdentity(input), evidence);
  }

  private run(checkout: RestoreCheckout, command: 'enroll' | 'claim' | 'finish' | 'lookup' | 'reserve' | 'verify', operation = '', exact = '', evidence = '') {
    const { key, field, enrollment, binding } = checkoutKeys(checkout);
    return this.redis.eval(transition, 1, key, command, field, enrollment, binding, operation, exact, evidence);
  }
}

function verifiedEvidence(input: RestoreReservation, observation: RestoreEvidence) {
  const { target } = observation;
  if (observation.workerId !== input.checkout.workerId ||
    observation.checkout.dev !== input.checkout.device || observation.checkout.ino !== input.checkout.inode ||
    observation.ownerScope !== input.ownerScope || observation.sourceIncarnation !== input.sourceIncarnation ||
    observation.sourceGuard.ownerId !== input.sourceGuard.ownerId ||
    observation.sourceGuard.quarantinedAt !== input.sourceGuard.quarantinedAt ||
    observation.selector.sequence !== input.selector.sequence || observation.selector.digest !== input.selector.digest ||
    observation.restoreId !== input.restoreId || observation.destination !== input.destination ||
    observation.retainedBinding !== input.retainedBinding || target.worktree !== `restore-${input.destination}` ||
    ![target.lane, target.registration].every(id => matches(id.dev, decimal) && matches(id.ino, decimal) && id.ino !== '0')) {
    return;
  }
  return [target.lane.dev, target.lane.ino, target.registration.dev, target.registration.ino].join(':');
}

function reservationIdentity(input: RestoreReservation) {
  const { ownerScope, sourceIncarnation, sourceGuard, restoreId, destination, selector, retainedBinding } = input;
  if (![ownerScope, sourceIncarnation, restoreId, destination, retainedBinding].every(value => matches(value, digest)) ||
    !Number.isSafeInteger(selector?.sequence) || selector.sequence < 1 || !matches(selector.digest, digest) ||
    !text(sourceGuard?.ownerId, 512) || !text(sourceGuard?.quarantinedAt, 64) ||
    !Number.isFinite(Date.parse(sourceGuard.quarantinedAt))) {
    throw new Error('Invalid restore reservation identity');
  }
  return JSON.stringify([
    ownerScope, sourceIncarnation, sourceGuard.ownerId, sourceGuard.quarantinedAt, restoreId, destination, selector.sequence, selector.digest, retainedBinding,
  ]);
}
