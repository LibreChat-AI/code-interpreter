import type Redis from 'ioredis';

import { isValidBridgeWorkerId } from '../../../packages/code/src/protocol';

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
  /** Deterministic reservation key; the lane name is `restore-${destination}`. */
  destination: string;
}

const digest = /^[0-9a-f]{64}$/;
const decimal = /^(0|[1-9][0-9]{0,19})$/;
const maxRevision = 2147483647;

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
local command, checkout, enrollment, binding, operation, exact = unpack(ARGV)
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
local idle = string.match(state, '^idle:(%d+)$')
if idle and (#idle > 10 or tonumber(idle) > 2147483647 or tostring(tonumber(idle)) ~= idle) then
  return 'unavailable'
end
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
if state == held and record == exact then return 'existing' end
if command ~= 'reserve' or not idle or record then return 'unavailable' end
redis.call('HSET', key, checkout, binding .. held, operation, exact)
return 'reserved'
`;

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

  private reservation(input: RestoreReservation, command: 'lookup' | 'reserve') {
    const { checkout, ownerScope, sourceIncarnation, sourceGuard, restoreId, destination } = input;
    if (![ownerScope, sourceIncarnation, restoreId, destination].every(value => matches(value, digest)) ||
      !text(sourceGuard?.ownerId, 512) || !text(sourceGuard?.quarantinedAt, 64) ||
      !Number.isFinite(Date.parse(sourceGuard.quarantinedAt))) {
      throw new Error('Invalid restore reservation identity');
    }
    return this.run(checkout, command, `operation:${restoreId}`, JSON.stringify([
      ownerScope, sourceIncarnation, sourceGuard.ownerId, sourceGuard.quarantinedAt, restoreId, destination,
    ]));
  }

  private run(checkout: RestoreCheckout, command: 'enroll' | 'claim' | 'finish' | 'lookup' | 'reserve', operation = '', exact = '') {
    const { key, field, enrollment, binding } = checkoutKeys(checkout);
    return this.redis.eval(transition, 1, key, command, field, enrollment, binding, operation, exact);
  }
}
