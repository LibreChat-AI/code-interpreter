import { afterEach, beforeEach, expect, test } from 'bun:test';
import Redis from 'ioredis';

import type { RestoreReservation } from './restore-reservation';

import { startTestRedis } from '../test/redis';
import { RedisRestoreReservations } from './restore-reservation';

const intent: RestoreReservation = {
  checkout: {
    workerId: 'worker-1', workerIdentityId: 'a'.repeat(24), pairingGeneration: 1,
    tenantId: 'tenant-1', checkoutIncarnation: '1'.repeat(64), device: '21', inode: '123',
  },
  ownerScope: '2'.repeat(64), sourceIncarnation: '3'.repeat(64),
  sourceGuard: { ownerId: 'assignment-1', quarantinedAt: '2026-01-01T00:00:00.000Z' },
  restoreId: '4'.repeat(64), destination: '5'.repeat(64),
};
const checkout = intent.checkout;
const other = { ...checkout, inode: '124', checkoutIncarnation: '6'.repeat(64) };
const key = `codeapi:bridge:restore-reservations:v1:${checkout.workerId}`;
let redis: Awaited<ReturnType<typeof startTestRedis>>;
let peer: Redis;
let store: RedisRestoreReservations;
let contender: RedisRestoreReservations;

beforeEach(async () => {
  redis = await startTestRedis();
  peer = new Redis({ path: redis.options.path, retryStrategy: () => null, maxRetriesPerRequest: 0 });
  store = new RedisRestoreReservations(redis);
  contender = new RedisRestoreReservations(peer);
});

afterEach(async () => {
  peer?.disconnect();
  await redis?.closeTestServer();
});

test('writer and restore contend atomically through separate connections', async () => {
  expect(await store.enroll(checkout)).toBe(true);
  const [writer, reservation] = await Promise.all([
    contender.claimWriter(checkout), store.reserve(intent),
  ]);
  if (reservation === 'reserved') {
    expect(writer).toBeUndefined();
  } else {
    expect(reservation).toBe('unavailable');
    expect(writer).toBe(1);
    expect(await store.finishWriter(checkout, 2)).toBe(false);
    expect(await store.reserve(intent)).toBe('unavailable');
    expect(await contender.finishWriter(checkout, 1)).toBe(true);
    expect(await store.reserve(intent)).toBe('reserved');
  }
  expect(await contender.claimWriter(checkout)).toBeUndefined();
  expect(await contender.has(intent)).toBe(true);
  expect(await redis.pttl(key)).toBe(-1);
});

test('a retried writer completion cannot release a newer writer', async () => {
  await store.enroll(checkout);
  expect(await store.claimWriter(checkout)).toBe(1);
  expect(await contender.finishWriter(checkout, 1)).toBe(true);
  expect(await contender.claimWriter(checkout)).toBe(2);
  expect(await store.finishWriter(checkout, 1)).toBe(false);
  expect(await store.reserve(intent)).toBe('unavailable');
  expect(await contender.finishWriter(checkout, 2)).toBe(true);
  expect(await store.reserve(intent)).toBe('reserved');
});

test('same operation converges only on the exact paired source, guard and destination', async () => {
  await store.enroll(checkout);
  await store.enroll(other);
  const replies = await Promise.all([store.reserve(intent), contender.reserve(intent)]);
  expect(replies.sort()).toEqual(['existing', 'reserved']);
  for (const wrong of [
    { checkout: { ...checkout, workerId: 'worker-2' } },
    { checkout: { ...checkout, workerIdentityId: 'b'.repeat(24) } },
    { checkout: { ...checkout, pairingGeneration: 2 } },
    { checkout: { ...checkout, tenantId: 'tenant-2' } },
    { checkout: { ...checkout, checkoutIncarnation: other.checkoutIncarnation } },
    { checkout: other },
    { ownerScope: '7'.repeat(64) },
    { sourceIncarnation: '8'.repeat(64) },
    { sourceGuard: { ...intent.sourceGuard, ownerId: 'assignment-2' } },
    { sourceGuard: { ...intent.sourceGuard, quarantinedAt: '2026-01-02T00:00:00.000Z' } },
    { restoreId: '9'.repeat(64) },
    { destination: 'a'.repeat(64) },
  ]) {
    expect(await contender.has({ ...intent, ...wrong })).toBe(false);
    expect(await contender.reserve({ ...intent, ...wrong })).toBe('unavailable');
  }
  expect(await contender.enroll({ ...checkout, pairingGeneration: 2 })).toBe(false);
  expect(await contender.enroll({ ...checkout, inode: '125' })).toBe(false);
  expect(await contender.claimWriter(other)).toBe(1);
  expect(await store.has(intent)).toBe(true);
});

test('missing, expiring or incomplete state never becomes an idle checkout', async () => {
  expect(await store.has(intent)).toBe(false);
  expect(await store.reserve(intent)).toBe('unavailable');
  expect(await store.claimWriter(checkout)).toBeUndefined();
  expect(await redis.exists(key)).toBe(0);
  await store.enroll(checkout);
  expect(await store.reserve(intent)).toBe('reserved');
  await redis.pexpire(key, 60_000);
  expect(await store.has(intent)).toBe(false);
  expect(await store.reserve(intent)).toBe('unavailable');
  expect(await store.claimWriter(checkout)).toBeUndefined();
  await redis.persist(key);
  await redis.hdel(key, `operation:${intent.restoreId}`);
  expect(await store.has(intent)).toBe(false);
  expect(await store.reserve(intent)).toBe('unavailable');
  expect(await store.claimWriter(checkout)).toBeUndefined();
  await redis.hdel(key, `checkout:${checkout.device}:${checkout.inode}`);
  expect(await store.enroll(checkout)).toBe(false);
  expect(await store.reserve(intent)).toBe('unavailable');
});
