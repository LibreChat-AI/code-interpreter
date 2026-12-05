import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';

import type { WorkspaceToolRequest } from '../../../packages/code/src/protocol';
import type { RestoreReservation } from './restore-reservation';

import { RedisWorkspaceRequests } from '../workspace-tools/requests';
import { startTestRedis } from '../test/redis';
import { RedisRestoreReservations } from './restore-reservation';
import { RedisBridgeStore } from './store';

const workerId = 'rollout-fixture';
const incarnationId = 'synthetic-incarnation';
const owner = { userId: 'fixture-user', tenantId: 'fixture-tenant' };
const write = {
  protocolVersion: 1,
  operation: 'write_file',
  workspaceId: 'primary',
  path: 'fixture.txt',
  content: 'synthetic',
} satisfies WorkspaceToolRequest;

const intent: RestoreReservation = {
  checkout: {
    workerId, workerIdentityId: 'a'.repeat(24), tenantId: owner.tenantId,
    pairingGeneration: 1, checkoutIncarnation: '1'.repeat(64), device: '21', inode: '123',
  },
  ownerScope: '2'.repeat(64), sourceIncarnation: '3'.repeat(64),
  sourceGuard: { ownerId: 'fixture-assignment', quarantinedAt: '2026-01-01T00:00:00.000Z' },
  restoreId: '4'.repeat(64), destination: '5'.repeat(64),
  selector: { sequence: 1, digest: '6'.repeat(64) },
  retainedBinding: '7'.repeat(64),
};

async function register(store: RedisBridgeStore) {
  await store.register({
    protocolVersion: 1,
    workerId,
    incarnationId,
    capabilities: {
      sandboxProfile: 'native-srt',
      statefulWorkspace: false,
      runtimes: ['bash'],
      workspaceTools: { protocolVersion: 1, operations: ['write_file'], workspaces: [{ id: write.workspaceId }] },
    },
  });
}

// Rollout prerequisite only: isolate the whole bridge cell (dispatchers,
// durable reconcilers, and worker lease ingress) on a separate Redis instance.
// Do not import old queues or allow the old worker process to keep polling.
// This test does not attest deployment routing or physical checkout quiescence.
for (const path of ['direct', 'durable'] as const) {
  test(`legacy ${path} dispatch cannot reach a worker polling an isolated Redis`, async () => {
    const legacyRedis = await startTestRedis();
    try {
      // Deliberately reuse the worker, incarnation and workspace identifiers:
      // the datastore boundary, not string-derived routing, isolates the queues.
      const legacy = new RedisBridgeStore(legacyRedis);
      await register(legacy);
      const requests = new RedisWorkspaceRequests(legacyRedis, legacy);
      const requestId = randomUUID();
      if (path === 'durable') {
        // Leave work in the old coordinator before the new lane appears. No
        // new HTTP request or route to the old API is needed to reconcile it.
        expect(await requests.submit({
          owner, requestId, workerId, request: write, requireTenantBinding: false,
          queueWaitMs: 10_000, executionTimeoutMs: 5_000,
        })).toMatchObject({ state: 'queued' });
      }

      const isolatedRedis = await startTestRedis();
      let completion: ReturnType<RedisBridgeStore['dispatchWorkspaceTool']> | undefined;
      try {
        const isolated = new RedisBridgeStore(isolatedRedis);
        await register(isolated);
        const reservations = new RedisRestoreReservations(isolatedRedis);
        expect(await reservations.enroll(intent.checkout)).toBe(true);
        expect(await reservations.reserve(intent)).toBe('reserved');
        if (path === 'durable') {
          await requests.reconcile();
          expect(await requests.get(owner, requestId)).toMatchObject({ state: 'admitted' });
          expect(await new RedisWorkspaceRequests(isolatedRedis, isolated).get(owner, requestId)).toBeUndefined();
        } else {
          completion = legacy.dispatchWorkspaceTool({
            workerId, request: write, deadlineAtMs: Date.now() + 5_000, signal: new AbortController().signal,
          });
          void completion.catch(() => undefined);
        }

        // Wait for publication before the negative poll, without consuming
        // the legacy lease. The control must still see it immediately after.
        const queue = `codeapi:bridge:v1:worker:${workerId}:incarnation:${incarnationId}:assignments`;
        const until = Date.now() + 1_000;
        let queued = await legacyRedis.lindex(queue, 0);
        while (queued == null && Date.now() < until) {
          await Bun.sleep(10);
          queued = await legacyRedis.lindex(queue, 0);
        }
        expect(queued).not.toBeNull();
        expect(await isolated.lease(workerId, incarnationId, 0)).toBeUndefined();
        expect(await reservations.has(intent)).toBe(true);

        const peer = new Redis({ path: legacyRedis.options.path, retryStrategy: () => null, maxRetriesPerRequest: 0 });
        try {
          const consumer = new RedisBridgeStore(peer);
          const assignment = await consumer.lease(workerId, incarnationId, 0);
          expect(assignment).toMatchObject({ assignmentId: queued, executionKind: 'workspace_tool', request: write });
          if (completion != null && assignment != null) {
            const { assignmentId, generation, leaseToken } = assignment;
            await consumer.acknowledgeLease(workerId, incarnationId, assignmentId, generation, leaseToken);
            // No worker executable runs; settle a synthetic rejection.
            await consumer.settle(workerId, assignmentId, {
              protocolVersion: 1, incarnationId, generation, leaseToken,
              status: 'rejected', error: 'synthetic rejection',
            });
            await expect(completion).resolves.toMatchObject({ status: 'rejected' });
          }
        } finally {
          peer.disconnect();
        }
      } finally {
        await isolatedRedis.closeTestServer();
      }
    } finally {
      await legacyRedis.closeTestServer();
    }
  }, 10_000);
}
