import RedisMock from 'ioredis-mock';
import { beforeEach, expect, test } from 'bun:test';
import { createActiveLimit, leaving } from './active';

// Fake clients for one address share their data.
beforeEach(async () => {
  await new RedisMock().flushall();
});

function limit(max: number, clock = { at: 1_000 }, ttlMs = 60_000): ReturnType<typeof createActiveLimit> {
  return createActiveLimit({ commands: new RedisMock(), max, ttlMs, now: () => clock.at });
}

test('a user at the limit is refused until one of their runs ends', async () => {
  const active = limit(2);
  const first = await active.enter('tenant:user:a');
  const second = await active.enter('tenant:user:a');
  expect(first).toBeDefined();
  expect(second).toBeDefined();
  expect(await active.enter('tenant:user:a')).toBeUndefined();
  expect(await active.enter('tenant:user:b')).toBeDefined();

  await first?.();
  await first?.();
  expect(await active.enter('tenant:user:a')).toBeDefined();
  expect(await active.enter('tenant:user:a')).toBeUndefined();
});

test('the next step of an admitted run is counted and never refused', async () => {
  const active = limit(1);
  expect(await active.enter('user')).toBeDefined();
  const step = await active.enter('user', true);
  expect(step).toBeDefined();
  expect(await active.enter('user')).toBeUndefined();
});

test('a run nobody ended stops counting when its time is up', async () => {
  const clock = { at: 1_000 };
  const active = limit(1, clock, 60_000);
  expect(await active.enter('user')).toBeDefined();
  clock.at += 59_999;
  expect(await active.enter('user')).toBeUndefined();
  clock.at += 2;
  expect(await active.enter('user')).toBeDefined();
});

test('two processes share one count', async () => {
  const commands = new RedisMock();
  const one = createActiveLimit({ commands, max: 1, ttlMs: 60_000 });
  const two = createActiveLimit({ commands, max: 1, ttlMs: 60_000 });
  const leave = await one.enter('user');
  expect(await two.enter('user')).toBeUndefined();
  await leave?.();
  expect(await two.enter('user')).toBeDefined();
});

test('no limit means no Redis call', async () => {
  const commands = {
    eval: (): Promise<unknown> => Promise.reject(new Error('called')),
    zrem: (): Promise<unknown> => Promise.reject(new Error('called')),
  };
  const active = createActiveLimit({ commands, max: 0, ttlMs: 60_000 });
  const leave = await active.enter('user');
  await leave?.();
  expect(leave).toBeDefined();
});

test('runs are left when the work ends, also when it fails or a leave fails', async () => {
  const left: string[] = [];
  const failures: unknown[] = [];
  const broken = new Error('redis away');
  await expect(leaving(async (entered) => {
    entered(() => Promise.reject(broken));
    entered(async () => { left.push('second'); });
    throw new Error('work failed');
  }, (error) => failures.push(error))).rejects.toThrow('work failed');
  expect(left).toEqual(['second']);
  expect(failures).toEqual([broken]);
  expect(await leaving(() => Promise.resolve('done'))).toBe('done');
});
