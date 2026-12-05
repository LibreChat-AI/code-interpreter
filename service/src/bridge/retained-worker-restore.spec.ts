import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'bun:test';

import type { FileHandle } from 'node:fs/promises';
import type { PublicationAuthority, PublicationAttempt } from '../../../packages/code/src/checkpoint-publication';
import type { RestoreDestination, WorktreeRestoreIntent } from '../../../packages/code/src/worktree-restore';
import type { RestoreReservation } from './restore-reservation';

import { exactPairedProof, proofQuery } from '../../../packages/code/src/checkpoint-publication';
import { withCheckpointDirectory } from '../../../packages/code/src/checkpoint-directory';
import {
  applyRetentionStore,
  initializeRetentionStore,
  publishRetentionCheckpoint,
  readRetentionStore,
  stageRetentionPublication,
  withUnheldCheckpointHead,
} from '../../../packages/code/src/checkpoint-retention-store';
import { encodeRestoreCheckpoint, restoreBinding } from '../../../packages/code/src/checkpoint-restore';
import { ManagedCheckoutAdmission } from '../../../packages/code/src/managed-checkout';
import { createBridgeIdentity, signBridgeRequest } from '../../../packages/code/src/identity';
import { workspaceIsolationKey } from '../../../packages/code/src/protocol';
import { restoreGit } from '../../../packages/code/src/restore-overlay';
import { captureWorkspaceRootIdentity } from '../../../packages/code/src/root-identity';
import {
  defaultWorkspaceQuarantinePath,
  saveWorkspaceMutationQuarantine,
} from '../../../packages/code/src/storage';
import { WorkerRestoreAdmission } from '../../../packages/code/src/worker-restore-admission';
import { workspaceMutationGuard } from '../../../packages/code/src/workspace-guards';
import { captureWorktreeCheckpoint } from '../../../packages/code/src/worktree-checkpoint';
import { WorktreeLifecycle } from '../../../packages/code/src/worktree-lifecycle';
import { createTestRedisAof } from '../test/redis';
import { RedisWorkspaceRequests } from '../workspace-tools/requests';
import { RedisBridgePairingStore } from './pairing';
import { RedisRestoreReservations } from './restore-reservation';
import { RedisBridgeStore } from './store';

const parent = process.env.CHECKPOINT_TEST_ROOT;
const workerId = 'restore-fixture-worker';
const incarnationId = 'restore-fixture-incarnation';
const workspaceId = 'project';
const sourceName = 'original';
const binding = {
  tenantId: 'fixture',
  principal: { type: 'tenant', id: 'fixture' },
} as const;
const nonce = () => randomBytes(32).toString('hex');

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof createTestRedisAof>>['reopen']>>;
const bridge = (redis: Client) =>
  new RedisBridgeStore(redis, 600, 3000, 2, false, false, true, { durableReplicas: 0 }, true);

function git(cwd: string, ...args: string[]) {
  return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 5000,
    env: {
      PATH: '/usr/bin:/bin',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      LC_ALL: 'C',
    },
  });
}

async function leaseSource(redis: Client, head: string, current: () => Client) {
  const store = bridge(redis);
  const pairings = new RedisBridgePairingStore(redis);
  const identity = createBridgeIdentity();
  const { credential } = await pairings.redeem({
    workerId,
    publicKey: identity.publicKey,
    code: (await pairings.issue(workerId, binding)).code,
  });
  const authorize = (path: string, body: object) => {
    const proof = {
      credential,
      method: 'POST',
      path,
      body: JSON.stringify(body),
      nonce: randomUUID(),
      timestamp: new Date().toISOString(),
    };
    return new RedisBridgePairingStore(current()).authorize({
      ...proof,
      workerId,
      signature: signBridgeRequest(identity.privateKey, proof),
    });
  };
  const auth = await authorize('/workers/register', { workerId });
  assert.ok(auth.identityId);
  const operations = ['create_worktree'] as const;
  const generation = await store.register(
    {
      protocolVersion: 1,
      workerId,
      incarnationId,
      binding,
      identityId: auth.identityId,
      credentialId: auth.credentialId,
      capabilities: {
        sandboxProfile: 'native-srt',
        statefulWorkspace: false,
        runtimes: ['bash'],
        workspaceLeaseSlots: 2,
        requiresReadyConfirmation: true,
        checkpointLeaseTicketV1: true,
        workspaceTools: {
          protocolVersion: 1,
          worktreeOwnerScope: true,
          operations: [...operations],
          workspaces: [
            {
              id: workspaceId,
              workspaceScopes: ['git_linked_worktree'],
              operations: [...operations],
            },
          ],
        },
      },
    },
    auth,
  );
  await store.confirmReady(workerId, incarnationId, generation);
  const creation = {
    protocolVersion: 1,
    operation: 'create_worktree',
    workspaceId,
    worktree: sourceName,
    commit: head,
  } as const;
  const requests = new RedisWorkspaceRequests(redis, store);
  await requests.submit({
    owner: {
      tenantId: binding.tenantId,
      userId: 'fixture-user',
      principalSource: 'librechat_jwt',
    },
    workerId,
    requireTenantBinding: true,
    requestId: randomUUID(),
    request: creation,
    queueWaitMs: 60_000,
    executionTimeoutMs: 30_000,
  });
  await requests.reconcile();
  const assignment = await store.lease(workerId, incarnationId, 0, undefined, auth.identityId, 0, auth);
  assert.ok(assignment?.checkpointLeaseTicket && assignment.worktreeOwnerScope);
  const {
    assignmentId,
    worktreeOwnerScope: ownerScope,
    checkpointLeaseTicket: { epoch },
  } = assignment;
  const publication: PublicationAttempt = {
    workerId,
    ref: { lane: nonce(), sequence: 1 },
    epoch,
    lease: {
      assignmentId,
      incarnationId,
      generation: assignment.generation,
      slot: 0,
      ownerScope,
    },
  };
  await store.acknowledgeLease(
    workerId,
    incarnationId,
    assignmentId,
    assignment.generation,
    assignment.leaseToken,
  );
  const receipt = `codeapi:bridge:v1:assignment:${assignmentId}:workspace-fence-owner`;
  // A merged dark ticket is inert. Seed only the enrollment vote gate used by the
  // existing proof fixture; never write the commitment, votes, or certificate.
  assert.equal(await redis.hget(receipt, 'checkpointAdmissionV1'), null);
  await redis.hset(
    receipt,
    'checkpointAdmissionV1',
    JSON.stringify({
      version: 1,
      epoch,
      ownerScope,
      tenantId: binding.tenantId,
      pairingGeneration: String(auth.pairingGeneration),
    }),
  );
  const settle = async (commitment: string) => {
    const lease = {
      protocolVersion: 1,
      incarnationId,
      generation: assignment.generation,
      leaseToken: assignment.leaseToken,
    } as const;
    const candidate = { epoch, commitment };
    await store.settle(
      workerId,
      assignmentId,
      { ...lease, status: 'fulfilled', result: creation },
      undefined,
      auth.identityId,
      false,
      candidate,
      auth,
    );
    await store.confirmWorkspaceCleanup(
      workerId,
      assignmentId,
      { ...lease, status: 'rejected', error: 'fixture cleanup' },
      undefined,
      auth.identityId,
      candidate,
      auth,
    );
    // Make the bounded reconciliation pass due, without sleeping or altering any vote.
    const active = 'codeapi:workspace-requests:v1:active';
    const [key, ...others] = await redis.zrange(active, 0, 1);
    assert.ok(key && !others.length);
    await redis.zadd(active, 0, key);
    await requests.reconcile();
  };
  const authority: PublicationAuthority = {
    isCurrent: attempt => JSON.stringify(attempt) === JSON.stringify(publication),
    async readPairedProof({ workerId: pairedWorker, assignmentId: id, ...query }, signal) {
      assert.equal(pairedWorker, workerId);
      const body = { ...query, protocolVersion: 1 as const, incarnationId };
      const paired = await authorize(`/workers/${workerId}/assignments/${id}/checkpoint-proof`, body);
      signal.throwIfAborted();
      return bridge(current()).checkpointProof(workerId, id, body, paired);
    },
  };
  return {
    identityId: auth.identityId,
    pairingGeneration: auth.pairingGeneration,
    publication,
    authority,
    settle,
  };
}

// Explicit opt-in: parent must be writable through trusted ancestors on local
// ext4/XFS. Redis >=7.2 uses its own Unix socket, no TCP, appendfsync always.
// From service/: CHECKPOINT_TEST_ROOT="$HOME" bun test src/bridge/retained-worker-restore.spec.ts
const live = process.platform === 'linux' && parent ? test : test.skip;
live(
  'restores a proof-backed checkpoint and reopens a lost result without replay or release',
  async () => {
    assert.ok(parent);
    const home = await mkdtemp(join(await realpath(parent), 'restore-'));
    try {
      const durable = await createTestRedisAof(home);
      try {
        let redis = await durable.reopen();
        assert.notDeepEqual(await redis.call('COMMAND', 'INFO', 'WAITAOF'), [null]);
        const checkout = join(home, 'project');
        const journal = join(home, 'journal');
        const retention = join(home, 'retention');
        await Promise.all([checkout, journal, retention].map(path => mkdir(path, { mode: 0o700 })));
        // Enroll exact directory descriptors. No sandbox, mounts, grants or other local
        // writers are started by this fixture. Do not use this as a production verifier.
        type Directory = Parameters<Parameters<typeof withCheckpointDirectory>[1]>[0];
        const directories = new Map<string, Directory>();
        for (const path of [journal, retention]) {
          await withCheckpointDirectory(
            path,
            async directory => {
              directories.set(path, directory);
              return () => {};
            },
            async () => {},
          );
        }
        const isolate = async (directory: Directory) => {
          const enrolled = directories.get(directory.path);
          if (
            directory.dev !== enrolled?.dev ||
            directory.ino !== enrolled.ino ||
            directory.mountId !== enrolled.mountId
          )
            throw new Error('Fixture directory enrollment changed');
          return () => {};
        };
        const retain = <T>(task: (root: FileHandle) => Promise<T>) =>
          withCheckpointDirectory(retention, isolate, (_path, root) => task(root));
        git(checkout, 'init', '-q');
        await writeFile(join(checkout, 'tracked'), 'base\n');
        await writeFile(join(checkout, 'deleted'), 'remove me\n');
        git(checkout, 'add', '.');
        git(
          checkout,
          '-c',
          'user.name=Restore Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '-qm',
          'fixture base',
        );
        const head = git(checkout, 'rev-parse', 'HEAD').trim();
        const pin = `refs/librechat/checkpoints/${head}`;
        const { identityId, pairingGeneration, publication, authority, settle } = await leaseSource(redis, head, () => redis);
        const lane = join(checkout, '.worktrees', sourceName);
        git(checkout, 'worktree', 'add', '-qd', lane, head);
        git(checkout, 'update-ref', pin, head);
        const source = {
          ownerScope: publication.lease.ownerScope,
          checkout: await captureWorkspaceRootIdentity(checkout),
          common: await captureWorkspaceRootIdentity(join(checkout, '.git')),
          lane: await captureWorkspaceRootIdentity(lane),
          registration: await captureWorkspaceRootIdentity(join(checkout, '.git', 'worktrees', sourceName)),
        };
        await writeFile(join(lane, 'tracked'), 'staged\n');
        git(lane, 'add', 'tracked');
        git(lane, 'rm', '-q', 'deleted');
        const working = Buffer.from([0, 42, 255, 10]);
        await writeFile(join(lane, 'tracked'), working);
        await writeFile(join(lane, 'tool'), 'literal executable bytes\n', {
          mode: 0o700,
        });
        const checkpoint = await captureWorktreeCheckpoint(source, source, restoreGit(lane));
        assert.ok(checkpoint);
        await retain(initializeRetentionStore);
        assert.equal(
          await retain(root =>
            applyRetentionStore(root, {
              kind: 'enroll',
              lane: publication.ref.lane,
            }),
          ),
          'applied',
        );
        const { commitment: digest } = await retain(root =>
          stageRetentionPublication(root, publication, encodeRestoreCheckpoint(checkpoint), Date.now() + 60_000),
        );
        assert.ok(digest);
        const publish = () =>
          retain(root => publishRetentionCheckpoint(root, publication, digest, null, authority));
        assert.equal(await publish(), 'unavailable');
        await settle(digest);
        assert.equal(await publish(), 'applied');

        // Simulate later damage, not merely copying the now-quarantined source.
        await writeFile(join(lane, 'tracked'), 'new dirty source\n');
        git(lane, 'add', 'tracked');
        await writeFile(join(lane, 'tracked'), 'new working source\n');
        const options = {
          codeApiUrl: 'https://fixture.invalid',
          workerId,
          homeDirectory: home,
        };
        const guard = (workspaceRoot: string) => defaultWorkspaceQuarantinePath({ ...options, workspaceRoot });
        const quarantine = {
          ownerId: `${incarnationId}:interrupted`,
          quarantinedAt: new Date().toISOString(),
        };
        await saveWorkspaceMutationQuarantine(guard(lane), {
          ...quarantine,
          version: 1,
          workerId,
          workspaceId: workspaceIsolationKey(workspaceId, undefined, sourceName),
          reason: 'fixture interruption',
        });
        const intent: WorktreeRestoreIntent = {
          operation: 'fixture-restore',
          workspaceId,
          sourceName,
          sourceId: publication.ref.lane,
          source,
          selector: { sequence: publication.ref.sequence, digest },
          quarantine,
        };
        const enrolled = {
          workerId,
          workerIdentityId: identityId,
          pairingGeneration,
          tenantId: binding.tenantId,
          checkoutIncarnation: nonce(),
          device: source.checkout.dev,
          inode: source.checkout.ino,
        };
        assert.equal(await new RedisRestoreReservations(redis).enroll(enrolled), true);
        let creates = 0;
        const physical = await ManagedCheckoutAdmission.create({
          workerId, workspaceId,
          roots: [{ id: workspaceId, root: checkout, identity: source.checkout, writable: true }],
          common: source.common,
          source: { name: sourceName, lane: source.lane, registration: source.registration },
          // This fixture starts restore only. No ordinary writer is enrolled here.
          begin: async () => false,
        });
        let reserved: RestoreReservation | undefined;
        let active = false;
        class Lifecycle extends WorktreeLifecycle {
          override create(...args: Parameters<WorktreeLifecycle['create']>) {
            creates++;
            return super.create(...args);
          }
        }
        const worker = () => {
          const reservations = new RedisRestoreReservations(redis);
          return new WorkerRestoreAdmission(
            {
              ...options,
              lifecycle: new Lifecycle(),
              checkoutQuarantines: new Map([[workspaceId, guard(checkout)]]),
              projects: new Map([
                [
                  workspaceId,
                  {
                    root: checkout,
                    identity: source.checkout,
                    writable: true,
                    lifecycleEligible: true,
                    command: { workspaceRoot: checkout },
                    repositoryInstructions: false,
                  },
                ],
              ]),
            },
            {
              async withExclusive(candidate, destination: RestoreDestination, mode, signal, task) {
                assert.deepEqual(candidate, intent);
                const restoreId = createHash('sha256')
                  .update(JSON.stringify(['librechat/restore-id/v1', workerId, intent.operation]))
                  .digest('hex');
                const row = {
                  checkout: enrolled,
                  ownerScope: source.ownerScope,
                  sourceIncarnation: intent.sourceId,
                  sourceGuard: quarantine,
                  restoreId,
                  selector: intent.selector,
                  retainedBinding: restoreBinding({ publication, digest, restoreId, destinationReservation: destination.key }).key,
                  destination: destination.key,
                };
                if (mode === 'start') assert.notEqual(await reservations.reserve(row), 'unavailable');
                assert.equal(await reservations.has(row), true);
                reserved = row;
                assert.equal(active, false);
                active = true;
                try {
                  return await task({
                    journal,
                    retention,
                    verifyIsolation: isolate,
                    isCurrent: request =>
                      active && !signal.aborted &&
                      request.restoreId === row.restoreId &&
                      request.destinationReservation === row.destination &&
                      request.digest === digest &&
                      JSON.stringify(request.publication) === JSON.stringify(publication),
                  });
                } finally {
                  active = false;
                }
              },
            },
            physical,
          );
        };
        const snapshot = async () => ({
          identity: await captureWorkspaceRootIdentity(lane),
          registration: await captureWorkspaceRootIdentity(source.registration.path),
          head: git(lane, 'rev-parse', 'HEAD'),
          tool: await readFile(join(lane, 'tool')),
          index: await readFile(join(source.registration.path, 'index')),
          working: await readFile(join(lane, 'tracked')),
          guard: await readFile(guard(lane)),
        });
        const original = await snapshot();
        // Discard a completed response at the caller boundary, then lose the Redis
        // process. Reopen the same AOF, worker enrollment, retention and journal.
        await assert.rejects(
          (async () => {
            await worker().recover(intent, publication, 'start');
            throw new Error('fixture: lost restore reply');
          })(),
          /fixture: lost restore reply/,
        );
        assert.ok(reserved);
        assert.equal(creates, 1);
        const persist = (worker: WorkerRestoreAdmission, expected: 'recorded' | 'existing') =>
          worker.withVerifiedTarget(intent, publication, async (verified, signal) => {
            assert.equal(active, true);
            assert.ok(reserved);
            // Publication provenance is real; the fixture still supplies the local
            // admission join and does not authenticate a LibreChat attach intent.
            const query = proofQuery(publication, digest);
            assert.equal(exactPairedProof(await authority.readPairedProof(query, signal), query), true);
            signal.throwIfAborted();
            const reservations = new RedisRestoreReservations(redis);
            assert.equal(await reservations.recordVerified(reserved, verified), expected);
            assert.equal(active, true);
            signal.throwIfAborted();
            return verified.target;
          });
        // The verified result was committed under admission, but the caller did not receive it.
        await assert.rejects(
          persist(worker(), 'recorded').then(() => { throw new Error('fixture: lost evidence reply'); }),
          /fixture: lost evidence reply/,
        );
        assert.equal(active, false);
        await durable.stop('SIGKILL');
        redis = await durable.reopen();
        const reopened = worker();
        assert.deepEqual(await reopened.recover(intent, publication, 'status'), { state: 'settled' });
        assert.deepEqual(await reopened.recover(intent, publication, 'start'), {
          state: 'settled',
        });
        const verified = await persist(reopened, 'existing');
        const target = {
          worktree: verified.worktree,
          lane: { ...verified.lane, path: join(checkout, '.worktrees', verified.worktree) },
          registration: { ...verified.registration, path: join(source.common.path, 'worktrees', verified.worktree) },
        };
        assert.notDeepEqual([target.lane.dev, target.lane.ino], [source.lane.dev, source.lane.ino]);
        assert.notDeepEqual(
          [target.registration.dev, target.registration.ino],
          [source.registration.dev, source.registration.ino],
        );
        assert.deepEqual(target.lane, await captureWorkspaceRootIdentity(target.lane.path));
        assert.deepEqual(target.registration, await captureWorkspaceRootIdentity(target.registration.path));
        assert.equal(git(target.lane.path, 'rev-parse', 'HEAD').trim(), head);
        assert.equal(git(target.lane.path, 'show', ':tracked'), 'staged\n');
        assert.equal(git(target.lane.path, 'ls-files', 'deleted'), '');
        await assert.rejects(stat(join(target.lane.path, 'deleted')), {
          code: 'ENOENT',
        });
        assert.deepEqual(await readFile(join(target.lane.path, 'tracked')), working);
        assert.equal(await readFile(join(target.lane.path, 'tool'), 'utf8'), 'literal executable bytes\n');
        assert.equal((await stat(join(target.lane.path, 'tool'))).mode & 0o111, 0o111);

        // The Redis row is not a cached grant. Target drift rejects before the
        // continuation and leaves the evidence, durable hold and fence intact.
        await writeFile(join(target.lane.path, 'tracked'), 'unexpected drift');
        let invoked = false;
        await assert.rejects(reopened.withVerifiedTarget(intent, publication, async () => {
          invoked = true;
        }));
        assert.equal(invoked, false);
        await writeFile(join(target.lane.path, 'tracked'), working);
        assert.deepEqual(await persist(reopened, 'existing'), verified);

        // A valid result cannot be re-derived from a replacement journal at the
        // same path. Do not recreate it, release the operation, or unpin HEAD.
        const hold = (await retain(readRetentionStore)).lanes.get(intent.sourceId)?.restore;
        const { restoreId, destination: destinationReservation } = reserved;
        const { key } = restoreBinding({
          publication,
          digest,
          restoreId,
          destinationReservation,
        });
        assert.deepEqual(hold, {
          key,
          phase: 'held',
          restoreId,
          destinationReservation,
          sequence: publication.ref.sequence,
          digest,
          head,
        });
        await rename(journal, `${journal}-original`);
        await mkdir(journal, { mode: 0o700 });
        await assert.rejects(persist(reopened, 'existing'), /Fixture directory enrollment changed/);
        await assert.rejects(
          reopened.recover(intent, publication, 'start'),
          /Fixture directory enrollment changed/,
        );
        assert.deepEqual(await readdir(journal), []);
        assert.equal(creates, 1);
        assert.deepEqual(
          (await readdir(join(checkout, '.worktrees'))).sort(),
          [sourceName, target.worktree].sort(),
        );
        assert.deepEqual(await snapshot(), original);
        assert.equal(await new RedisRestoreReservations(redis).has(reserved), true);
        assert.equal(await new RedisRestoreReservations(redis).claimWriter(enrolled), undefined);
        for (const slot of [0, 1]) {
          assert.equal(
            await bridge(redis).lease(workerId, incarnationId, 0, undefined, identityId, slot),
            undefined,
          );
        }
        assert.deepEqual((await retain(readRetentionStore)).lanes.get(intent.sourceId)?.restore, hold);
        assert.equal(
          await retain(root => withUnheldCheckpointHead(root, head, async () => assert.fail('HEAD released'))),
          false,
        );
        assert.equal(git(checkout, 'rev-parse', pin).trim(), head);
        await assert.rejects(
          workspaceMutationGuard(
            guard(target.lane.path),
            workerId,
            workspaceIsolationKey(workspaceId, undefined, target.worktree),
            'fresh-incarnation',
          ).assertAvailable(),
        );
      } finally {
        await durable.dispose();
      }
    } finally {
      await rm(home, { force: true, recursive: true });
    }
  },
  30_000,
);
