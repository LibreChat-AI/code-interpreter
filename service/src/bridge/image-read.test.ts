import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import Redis from 'ioredis';
import RedisMock from 'ioredis-mock';
import { BRIDGE_PROTOCOL_VERSION } from '../../../packages/code/src/protocol';
import type { WorkspaceReadFileRequest } from '../../../packages/code/src/protocol';
import logger from '../logger';
import { RedisBridgeStore } from './store';
import type { CodeBridgeAssignment, CodeBridgeWorkspaceSettlement } from './store';

const picture = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(4096, 7)]);
const content = picture.toString('base64');
const incarnationId = 'incarnation-00000001';
const workerId = 'image-worker';
const request: WorkspaceReadFileRequest = {
  protocolVersion: BRIDGE_PROTOCOL_VERSION, operation: 'read_file', workspaceId: 'primary', path: 'shot.png', encoding: 'base64',
};
const settlementKey = (id: string): string => `codeapi:bridge:v1:assignment:${id}:settlement`;

// Optional real Redis run: use a test server. Keys are isolated per test and cleaned up by prefix.
const redisUrl = process.env.BRIDGE_TEST_REDIS_URL;
for (const backend of ['mock', 'redis'] as const) {
  const suite = backend === 'redis' && (redisUrl == null || redisUrl === '') ? describe.skip : describe;
  suite(`pictures from a workspace (${backend})`, () => {
    let admin: Redis;
    let redis: Redis;
    let workerRedis: Redis;
    let prefix: string;
    let store: RedisBridgeStore;
    let worker: RedisBridgeStore;

    beforeEach(() => {
      prefix = `image-test:${randomUUID()}:`;
      const connect = (keyPrefix?: string): Redis => backend === 'redis'
        ? new Redis(redisUrl!, { keyPrefix })
        : new RedisMock({ keyPrefix }) as unknown as Redis;
      [admin, redis, workerRedis] = [connect(), connect(prefix), connect(prefix)];
      store = new RedisBridgeStore(redis, 60, 1000, 2);
      worker = new RedisBridgeStore(workerRedis, 60, 1000, 2);
    });
    afterEach(async () => {
      const keys = await admin.keys(`${prefix}*`);
      if (keys.length) await admin.del(...keys);
      for (const connection of [admin, redis, workerRedis]) connection.disconnect();
    });

    /** Every string Redis still holds for this test, to prove where the picture is not. */
    async function stored(): Promise<string[]> {
      const values: string[] = [];
      for (const key of await admin.keys(`${prefix}*`)) {
        if (await admin.type(key) === 'string') values.push(await admin.get(key) ?? '');
        else if (await admin.type(key) === 'hash') values.push(JSON.stringify(await admin.hgetall(key)));
      }
      return values;
    }
    async function register(readFileFeatures?: ['image'], workspaceLeaseSlots?: number, incarnation = incarnationId): Promise<void> {
      const generation = await worker.register({
        protocolVersion: BRIDGE_PROTOCOL_VERSION, workerId, incarnationId: incarnation,
        capabilities: {
          statefulWorkspace: true, sandboxProfile: 'nsjail', runtimes: ['bash'],
          ...(workspaceLeaseSlots ? { workspaceLeaseSlots, requiresReadyConfirmation: true } : {}),
          workspaceTools: {
            protocolVersion: BRIDGE_PROTOCOL_VERSION, operations: ['read_file'], workspaces: [{ id: 'primary' }, { id: 'second' }],
            ...(readFileFeatures ? { readFileFeatures } : {}),
          },
        },
      });
      if (workspaceLeaseSlots) await worker.confirmReady(workerId, incarnation, generation);
    }
    async function start(slot?: number, timeoutMs = 5_000): Promise<{
      controller: AbortController; completion: Promise<CodeBridgeWorkspaceSettlement>; assignment: CodeBridgeAssignment;
    }> {
      await register(['image'], slot === undefined ? undefined : 2);
      const controller = new AbortController();
      const completion = store.dispatchWorkspaceTool({
        workerId, request, deadlineAtMs: Date.now() + timeoutMs, executionTimeoutMs: timeoutMs, signal: controller.signal,
      });
      void completion.catch(() => undefined);
      const assignment = (await worker.lease(workerId, incarnationId, 1_000, undefined, undefined, slot))!;
      expect(assignment).toMatchObject({ executionKind: 'workspace_tool', request });
      await worker.acknowledgeLease(workerId, incarnationId, assignment.assignmentId, assignment.generation, assignment.leaseToken);
      return { controller, completion, assignment };
    }
    const answer = (assignment: CodeBridgeAssignment, changes = {}): CodeBridgeWorkspaceSettlement => ({
      protocolVersion: BRIDGE_PROTOCOL_VERSION, incarnationId, generation: assignment.generation, leaseToken: assignment.leaseToken,
      status: 'fulfilled',
      result: {
        protocolVersion: BRIDGE_PROTOCOL_VERSION, operation: 'read_file', workspaceId: 'primary', path: 'shot.png',
        encoding: 'base64', mimeType: 'image/png', content, bytes: picture.length,
        sha256: createHash('sha256').update(picture).digest('hex'), ...changes,
      },
    });

    test('is gone after delivery, and a repeated settlement is still acknowledged', async () => {
      const { completion, assignment } = await start();
      await worker.settle(workerId, assignment.assignmentId, answer(assignment));
      expect(await completion).toMatchObject({ status: 'fulfilled', result: { content } });

      expect((await stored()).filter(value => value.includes(content))).toEqual([]);
      const left = await redis.get(settlementKey(assignment.assignmentId));
      expect(JSON.parse(left!)).toEqual({ status: 'delivered', workerId, sha1: expect.stringMatching(/^[a-f0-9]{40}$/) });
      expect(await redis.pttl(settlementKey(assignment.assignmentId))).toBeLessThanOrEqual(35_000);

      await worker.settle(workerId, assignment.assignmentId, answer(assignment));
      expect(await redis.get(settlementKey(assignment.assignmentId))).toBe(left);
      await expect(worker.settle(workerId, assignment.assignmentId, answer(assignment, { path: 'other.png' })))
        .rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
    });

    test('is gone after delivery on a worker with parallel lanes, and its cleanup still releases the workspace', async () => {
      const { completion, assignment } = await start(0);
      await worker.settle(workerId, assignment.assignmentId, answer(assignment));
      expect(await completion).toMatchObject({ status: 'fulfilled' });
      expect((await stored()).filter(value => value.includes(content))).toEqual([]);
      await worker.confirmWorkspaceCleanup(workerId, assignment.assignmentId, {
        protocolVersion: BRIDGE_PROTOCOL_VERSION, incarnationId, generation: assignment.generation, leaseToken: assignment.leaseToken,
        status: 'rejected', error: 'cleanup',
      });
      const next = store.dispatchWorkspaceTool({
        workerId, request, deadlineAtMs: Date.now() + 5_000, signal: new AbortController().signal,
      });
      void next.catch(() => undefined);
      const following = await worker.lease(workerId, incarnationId, 1_000, undefined, undefined, 0);
      expect(following).toBeDefined();
      await worker.settle(workerId, following!.assignmentId, answer(following!));
      expect(await next).toMatchObject({ status: 'fulfilled' });
    });

    test('a repeated answer is accepted only from the worker that owns the assignment', async () => {
      const { completion, assignment } = await start();
      const sent = answer(assignment);
      const repeat = (from = workerId, identityId?: string): Promise<void> =>
        worker.settle(from, assignment.assignmentId, sent, undefined, identityId);
      await repeat();
      await completion;
      await repeat();
      await expect(repeat('other-worker')).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
      await expect(repeat(workerId, 'other-identity')).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
      await register(['image'], undefined, 'incarnation-00000002');
      await expect(repeat()).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
    });

    test('a repeat that overlaps the delivery follows the same rule', async () => {
      const { completion, assignment } = await start(0);
      await worker.settle(workerId, assignment.assignmentId, answer(assignment));
      await completion;
      const read = workerRedis.get.bind(workerRedis);
      let commits = 0;
      const evaluate = workerRedis.eval.bind(workerRedis);
      workerRedis.eval = ((...args: Parameters<typeof evaluate>) => { commits += 1; return evaluate(...args); }) as Redis['eval'];
      const overlap = (from: string): Promise<void> => {
        // The first look comes before the picture is stored, the commit after it was handed on.
        let first = true;
        workerRedis.get = ((key: string) => {
          if (!first || key !== settlementKey(assignment.assignmentId)) return read(key);
          first = false;
          return Promise.resolve(null);
        }) as Redis['get'];
        return worker.settle(from, assignment.assignmentId, answer(assignment));
      };
      await expect(overlap('other-worker')).rejects.toMatchObject({ code: 'WORKER_MISMATCH' });
      expect(commits).toBe(0);
      await overlap(workerId);
      expect(commits).toBe(1);
    });

    test('is never kept when the caller left before the worker answered', async () => {
      const { controller, completion, assignment } = await start();
      controller.abort();
      await expect(completion).rejects.toMatchObject({ code: 'ASSIGNMENT_EXPIRED' });
      await expect(worker.settle(workerId, assignment.assignmentId, answer(assignment))).rejects.toBeDefined();
      expect((await stored()).filter(value => value.includes(content))).toEqual([]);
    });

    test('is gone when the caller leaves while the answer arrives', async () => {
      const { controller, completion, assignment } = await start();
      const settled = worker.settle(workerId, assignment.assignmentId, answer(assignment));
      controller.abort();
      await Promise.allSettled([settled, completion]);
      expect((await stored()).filter(value => value.includes(content))).toEqual([]);
    });

    test('is gone when the answer is refused', async () => {
      const { completion, assignment } = await start();
      await worker.settle(workerId, assignment.assignmentId, answer(assignment, { sha256: '0'.repeat(64) }));
      await expect(completion).rejects.toMatchObject({ code: 'RESULT_INVALID' });
      expect((await stored()).filter(value => value.includes(content))).toEqual([]);
    });

    test('reaches the caller even when Redis cannot let go of it', async () => {
      const { completion, assignment } = await start();
      const evaluate = redis.eval.bind(redis);
      const warned = spyOn(logger, 'warn').mockImplementation(() => logger);
      redis.eval = ((script: string, ...rest: Parameters<Redis['eval']> extends [unknown, ...infer R] ? R : never) =>
        rest.some(value => typeof value === 'string' && value.includes('"delivered"'))
          ? Promise.reject(new Error('Redis is away'))
          : evaluate(script, ...rest)) as Redis['eval'];
      await worker.settle(workerId, assignment.assignmentId, answer(assignment));
      expect(await completion).toMatchObject({ status: 'fulfilled', result: { content } });
      expect(warned).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warned.mock.calls)).not.toContain(content);
      expect(await workerRedis.pttl(settlementKey(assignment.assignmentId))).toBeLessThanOrEqual(35_000);
      warned.mockRestore();
    });

    test('ends with the error when Redis fails during the wait, and holds up no other picture', async () => {
      const { completion } = await start(undefined, 1_000);
      const failed = (): Promise<never> => Promise.reject(new Error('Redis is away'));
      redis.exists = failed as unknown as Redis['exists'];
      redis.get = failed as unknown as Redis['get'];
      await expect(completion).rejects.toThrow('Redis is away');
      expect(await store.transferPicture(async () => 'next')).toBe('next');
    });

    test('is fetched after the one before it, also when a look for it got no answer', async () => {
      const { completion, assignment } = await start();
      const look = redis.exists.bind(redis);
      let looks = 0;
      redis.exists = ((key: string) => { looks += 1; return looks === 1 ? new Promise(() => undefined) : look(key); }) as Redis['exists'];
      const read = redis.get.bind(redis);
      const steps: string[] = [];
      redis.get = ((key: string) => {
        if (key === settlementKey(assignment.assignmentId)) steps.push('fetched');
        return read(key);
      }) as Redis['get'];
      let finish = (): void => undefined;
      const other = store.transferPicture(async () => {
        await new Promise<void>(resolve => { finish = resolve; });
        steps.push('other ends');
      });
      await worker.settle(workerId, assignment.assignmentId, answer(assignment));
      for (let i = 0; i < 300 && looks < 2; i += 1) await Bun.sleep(10);
      await Bun.sleep(100);
      finish();
      await other;
      expect(await completion).toMatchObject({ status: 'fulfilled', result: { content } });
      expect(steps).toEqual(['other ends', 'fetched']);
    });

    test('takes its turn for the last look at the deadline too', async () => {
      const { completion, assignment } = await start(undefined, 700);
      redis.exists = (() => Promise.reject(new Error('Redis is away'))) as unknown as Redis['exists'];
      const evaluate = redis.eval.bind(redis);
      const steps: string[] = [];
      redis.eval = ((script: string, ...rest: Parameters<Redis['eval']> extends [unknown, ...infer R] ? R : never) => {
        if (script.startsWith('local settlement')) steps.push('last look');
        return evaluate(script, ...rest);
      }) as Redis['eval'];
      const other = store.transferPicture(async () => { await Bun.sleep(1_000); steps.push('other ends'); });
      await worker.settle(workerId, assignment.assignmentId, answer(assignment));
      expect(await completion).toMatchObject({ status: 'fulfilled', result: { content } });
      await other;
      expect(steps).toEqual(['other ends', 'last look']);
    });

    test('a refusal is stored and repeated like any other', async () => {
      const { completion, assignment } = await start(0);
      const refusal: CodeBridgeWorkspaceSettlement = {
        protocolVersion: BRIDGE_PROTOCOL_VERSION, incarnationId, generation: assignment.generation, leaseToken: assignment.leaseToken,
        status: 'rejected', error: 'no picture', errorCode: 'NOT_AN_IMAGE',
      };
      await worker.settle(workerId, assignment.assignmentId, refusal);
      expect(await completion).toMatchObject({ status: 'rejected', errorCode: 'NOT_AN_IMAGE' });
      await worker.settle(workerId, assignment.assignmentId, refusal);
    });

    test('expires by itself when the server that waited for it has ended', async () => {
      const { completion, assignment } = await start();
      // The waiting server is gone: none of its Redis work happens any more.
      redis.get = (() => new Promise(() => undefined)) as unknown as Redis['get'];
      redis.eval = (() => new Promise(() => undefined)) as unknown as Redis['eval'];
      void completion.catch(() => undefined);
      await worker.settle(workerId, assignment.assignmentId, answer(assignment));
      const ttl = await workerRedis.pttl(settlementKey(assignment.assignmentId));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(Date.parse(assignment.expiresAt) - Date.now() + 31_000);
    });

    test('moves one picture at a time, also after one fails', async () => {
      const steps: string[] = [];
      const step = (name: string, fails = false) => store.transferPicture(async () => {
        steps.push(`${name} starts`);
        await Bun.sleep(5);
        steps.push(`${name} ends`);
        if (fails) throw new Error(name);
        return name;
      });
      expect(await Promise.allSettled([step('a'), step('b', true), step('c')])).toMatchObject([
        { value: 'a' }, { reason: { message: 'b' } }, { value: 'c' },
      ]);
      expect(steps).toEqual(['a starts', 'a ends', 'b starts', 'b ends', 'c starts', 'c ends']);
    });

    test('is not held up by another picture whose worker is slow', async () => {
      const { controller, completion } = await start(0);
      const second = store.dispatchWorkspaceTool({
        workerId, request: { ...request, workspaceId: 'second' }, deadlineAtMs: Date.now() + 5_000, signal: new AbortController().signal,
      });
      void second.catch(() => undefined);
      const assignment = (await worker.lease(workerId, incarnationId, 1_000, undefined, undefined, 1))!;
      await worker.settle(workerId, assignment.assignmentId, answer(assignment, { workspaceId: 'second' }));
      expect(await second).toMatchObject({ status: 'fulfilled', result: { workspaceId: 'second' } });
      controller.abort();
      await expect(completion).rejects.toMatchObject({ code: 'ASSIGNMENT_EXPIRED' });
    });

    test('is asked only of a worker that announced pictures', async () => {
      await register();
      await expect(store.dispatchWorkspaceTool({
        workerId, request, deadlineAtMs: Date.now() + 1_000, signal: new AbortController().signal,
      })).rejects.toMatchObject({ code: 'WORKER_MISMATCH' });
      expect(await worker.lease(workerId, incarnationId, 10)).toBeUndefined();
    });
  });
}
