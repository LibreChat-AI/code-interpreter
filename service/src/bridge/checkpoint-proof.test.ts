import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';

import { expect, spyOn, test } from 'bun:test';
import express from 'express';
import Redis from 'ioredis';
import type { RedisValue } from 'ioredis';

import { createBridgeIdentity, signBridgeRequest } from '../../../packages/code/src/identity';
import { workspaceIsolationKey } from '../../../packages/code/src/protocol';
import { RedisWorkspaceRequests } from '../workspace-tools/requests';
import { splitCheckpointSettlement } from './checkpoint';
import { parseCheckpointProofRequest } from './checkpoint-proof';
import { RedisBridgePairingStore } from './pairing';
import { createBridgeRouter } from './router';
import { RedisBridgeStore } from './store';

const prefix = 'codeapi:bridge:v1';
const id = 'checkpoint-worker';
const incarnationId = 'incarnation-original';
const binding = { tenantId: 'tenant-a', principal: { type: 'tenant', id: 'tenant-a' } } as const;
const body = { protocolVersion: 1, version: 1, incarnationId, originalIncarnationId: incarnationId,
  generation: 1, slot: 0, epoch: '1', commitment: 'b'.repeat(64) } as const;
const creation = { protocolVersion: 1, operation: 'create_worktree', workspaceId: 'primary',
  worktree: 'lane-a', commit: 'a'.repeat(40) } as const;
const workerKey = `${prefix}:worker:${id}`;
const workspaceFence = (lane?: string) => `${workerKey}:workspace:${createHash('sha256')
  .update(`native-workspace:${workspaceIsolationKey('primary', undefined, lane)}`).digest('hex')}:quarantined`;
const fence = workspaceFence(creation.worktree);
const epochKey = `${fence}:epoch`;
const stopKey = `${workerKey}:incarnation:${incarnationId}:fenced`;

test('proof accepts only the complete bounded ticket without lease authority', () => {
  expect(parseCheckpointProofRequest(body)).toEqual(body);
  for (const wrong of [null, [], { ...body, leaseToken: 'ignored' }, { ...body, epoch: 1 },
    { ...body, epoch: '01' }, { ...body, epoch: '1'.repeat(20) }, { ...body, generation: '1' },
    { ...body, slot: 8 }, { ...body, originalIncarnationId: 'short' }, { ...body, commitment: 'B'.repeat(64) }]) {
    expect(parseCheckpointProofRequest(wrong)).toBeUndefined();
  }
});

const candidateV1 = { version: 1, epoch: '9007199254740993', commitment: body.commitment };

test('settlement candidate sidecar accepts only the exact bounded V1 shape', () => {
  const settlement = { protocolVersion: 1, generation: 1, incarnationId,
    leaseToken: 'a'.repeat(32), status: 'fulfilled', result: creation } as const;
  expect(splitCheckpointSettlement(settlement).settlement).toBe(settlement);
  const { epoch, commitment } = candidateV1;
  const { status, result, ...lease } = settlement;
  const envelope = { ...lease, checkpointCandidateV1: candidateV1, status, result };
  expect(splitCheckpointSettlement(envelope)).toEqual({ settlement, candidate: { epoch, commitment } });
  expect(JSON.stringify(splitCheckpointSettlement(envelope).settlement)).toBe(JSON.stringify(settlement));
  expect(envelope.checkpointCandidateV1).toBe(candidateV1);
  for (const malformed of [undefined, null, [], 'v1', { epoch, commitment },
    { ...candidateV1, version: '1' }, { ...candidateV1, version: 2 }, { ...candidateV1, nested: {} },
    ...[1, '', '0', '01', '-1', '1e3', '1\n', '1'.repeat(20)].map(epoch => ({ ...candidateV1, epoch })),
    ...[1, {}, 'a'.repeat(63), 'a'.repeat(65), 'B'.repeat(64), 'b'.repeat(63) + '\n']
      .map(commitment => ({ ...candidateV1, commitment }))]) {
    expect(splitCheckpointSettlement({ ...envelope, checkpointCandidateV1: malformed })).toEqual({ settlement });
  }
});

// Opt in with a short writable parent path and Redis >=7.2. Each test owns its
// Redis process, socket and AOF files; no shared Redis URL or FLUSHALL.
const parent = process.env.BRIDGE_TEST_AOF_DIR;
const persistent = parent ? test : test.skip;

async function fixture({ seedCommitment = true } = {}) {
  const dir = await mkdtemp(join(resolve(parent!), 'proof-'));
  const socket = join(dir, 'r.sock');
  let process: ReturnType<typeof spawn> | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  let redis: Redis | undefined;
  async function stop() {
    if (process == null || process.exitCode != null || process.signalCode != null) return;
    const exited = once(process, 'exit');
    process.kill('SIGKILL');
    await exited;
  }
  async function start() {
    await rm(socket, { force: true });
    process = spawn('redis-server', ['--port', '0', '--unixsocket', socket, '--dir', dir,
      '--save', '', '--appendonly', 'yes', '--appendfsync', 'everysec'], { stdio: 'ignore' });
    for (let i = 0; i < 100; i++) {
      if (await stat(socket).then(s => s.isSocket(), () => false)) return;
      await Bun.sleep(20);
    }
    throw new Error('Persistent test Redis did not start');
  }
  async function close() {
    server?.close();
    server?.closeAllConnections();
    redis?.disconnect();
    await stop();
    await rm(dir, { recursive: true, force: true });
  }
  try {
    await start();
    const client = redis = new Redis({ path: socket, commandTimeout: 3000 });
    expect(await client.call('COMMAND', 'INFO', 'WAITAOF')).not.toEqual([null]);
    const store = new RedisBridgeStore(client, 600, 3000, 3, false, false, true, { durableReplicas: 0 });
    const pairings = new RedisBridgePairingStore(client);
    const identity = createBridgeIdentity();
    const code = (await pairings.issue(id, binding)).code;
    const { credential } = await pairings.redeem({ workerId: id, code, publicKey: identity.publicKey });
    const path = `/paired/workers/${id}/assignments/placeholder/checkpoint-proof`;
    const sign = (path: string, body: string, nonce: string = randomUUID()) => {
      const proof = { credential, method: 'POST', path, body, nonce, timestamp: new Date().toISOString() };
      return { ...proof, signature: signBridgeRequest(identity.privateKey, proof) };
    };
    const auth = await pairings.authorize({ ...sign(path, '{}'), workerId: id });
    const registration: Parameters<typeof store.register>[0] = { protocolVersion: 1, workerId: id, incarnationId, binding, identityId: auth.identityId,
      capabilities: { sandboxProfile: 'native-srt', statefulWorkspace: false, runtimes: ['bash'],
        workspaceLeaseSlots: 2, requiresReadyConfirmation: true, workspaceTools: { protocolVersion: 1,
          worktreeOwnerScope: true, operations: ['create_worktree'], workspaces: [{ id: 'primary',
            workspaceScopes: ['git_linked_worktree'], operations: ['create_worktree'] }] } } };
    const generation = await store.register(registration, auth);
    await store.confirmReady(id, incarnationId, generation);
    const requests = new RedisWorkspaceRequests(client, store);
    const owner = { tenantId: binding.tenantId, userId: 'user-a', principalSource: 'librechat_jwt' } as const;
    await requests.submit({ owner, workerId: id, requireTenantBinding: true, requestId: randomUUID(),
      request: creation, queueWaitMs: 300_000, executionTimeoutMs: 30_000 });
    await requests.reconcile();
    const assignment = (await store.lease(id, incarnationId, 0, undefined, auth.identityId, 0))!;
    const assignmentId = assignment.assignmentId;
    const receipt = `${prefix}:assignment:${assignmentId}:workspace-fence-owner`;
    const ticket = { ...body, generation: assignment.generation, epoch: (await client.hget(receipt, 'epoch'))! };
    await client.hset(receipt, 'checkpointAdmissionV1', JSON.stringify({ version: 1,
      epoch: ticket.epoch, ownerScope: assignment.worktreeOwnerScope, tenantId: binding.tenantId,
      pairingGeneration: String(auth.pairingGeneration) }));
    await store.acknowledgeLease(id, incarnationId, assignmentId, assignment.generation, assignment.leaseToken);
    const lease = { protocolVersion: 1, incarnationId, generation: assignment.generation, leaseToken: assignment.leaseToken } as const;
    const settlement = { ...lease, status: 'fulfilled', result: creation } as const;
    if (seedCommitment) await store.settle(id, assignmentId, settlement, undefined, auth.identityId, false, ticket, auth);
    const seal = async () => {
      await store.confirmWorkspaceCleanup(id, assignmentId, { ...lease, status: 'rejected', error: 'local cleanup' },
        undefined, auth.identityId, ticket, auth);
      const active = 'codeapi:workspace-requests:v1:active';
      for (const key of await client.zrange(active, 0, -1)) await client.zadd(active, 0, key);
      await requests.reconcile();
      expect(await client.hget(receipt, 'checkpointCertificateV1')).not.toBeNull();
    };
    const app = express();
    app.use(express.json());
    app.use('/paired', createBridgeRouter({ store, pairings, authMode: 'paired', adminToken: '', configuredWorkerId: id }));
    app.use('/static', createBridgeRouter({ store, pairings, authMode: 'static', adminToken: '', configuredWorkerId: id }));
    app.use('/off', createBridgeRouter({ store: new RedisBridgeStore(client), pairings, authMode: 'paired', adminToken: '', configuredWorkerId: id }));
    server = createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address == null || typeof address === 'string') throw new Error('Expected TCP listener');
    const post = (request: object, nonce?: string, mount = 'paired', signed = true, operation = 'checkpoint-proof') => {
      const path = `/${mount}/workers/${id}/assignments/${assignmentId}/${operation}`;
      const proof = sign(path, JSON.stringify(request), nonce);
      return fetch(`http://127.0.0.1:${address.port}${proof.path}`, { method: 'POST', body: proof.body,
        headers: { 'Content-Type': 'application/json', ...(signed ? { Authorization: `Bridge ${credential}`,
          'X-LibreChat-Code-Timestamp': proof.timestamp, 'X-LibreChat-Code-Nonce': proof.nonce,
          'X-LibreChat-Code-Signature': proof.signature } : {}) } });
    };
    return { client, store, auth, socket, assignmentId, ticket, receipt, registration, lease, settlement, seal, post, stop, start, close };
  } catch (error) {
    await close();
    throw error;
  }
}

persistent('paired HTTP settlement strips valid and malformed sidecars without changing stored bytes or retries', async () => {
  const f = await fixture({ seedCommitment: false });
  try {
    const sidecar = { ...candidateV1, epoch: f.ticket.epoch };
    const settlementKey = `${prefix}:assignment:${f.assignmentId}:settlement`;
    const envelope = { ...f.settlement, checkpointCandidateV1: sidecar };
    expect((await f.post(envelope, undefined, 'paired', false, 'settle')).status).toBe(401);
    expect(await f.client.get(settlementKey)).toBeNull();
    for (const request of [envelope,
      { ...f.settlement, checkpointCandidateV1: { ...sidecar, version: 2 } }, f.settlement]) {
      const response = await f.post(request, undefined, 'paired', true, 'settle');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ protocolVersion: 1, accepted: true });
      expect(await f.client.get(settlementKey)).toBe(JSON.stringify(f.settlement));
      expect(await f.client.hget(f.receipt, 'checkpointCommitment')).toBeNull();
    }
  } finally { await f.close(); }
});

for (const operation of ['settle', 'quarantine', 'workspace-cleanup'] as const) {
  persistent(`paired HTTP ${operation} with rejected payload cannot add a checkpoint vote`, async () => {
    const f = await fixture({ seedCommitment: operation === 'workspace-cleanup' });
    try {
      const intent = { ...f.lease, status: 'rejected', error: 'local cleanup' };
      const request = { ...intent, checkpointCandidateV1: { ...candidateV1, epoch: f.ticket.epoch } };
      const response = await f.post(request, undefined, 'paired', true, operation);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ protocolVersion: 1, accepted: true });
      const cleanup = operation === 'workspace-cleanup';
      expect(await f.client.get(`${prefix}:assignment:${f.assignmentId}:settlement`))
        .toBe(JSON.stringify(cleanup ? f.settlement : intent));
      expect(await f.client.hget(f.receipt, 'checkpointCommitment')).toBe(cleanup ? f.ticket.commitment : null);
      if (cleanup) expect(await f.client.hget(f.receipt, 'localCleanup')).toBe('1');
      expect(await f.client.hget(f.receipt, 'checkpointCleanupVote')).toBeNull();
      expect(await f.client.hget(f.receipt, 'checkpointCertificateV1')).toBeNull();
    } finally { await f.close(); }
  });
}

persistent('signed proof retries preserve the certificate and survive a Redis SIGKILL', async () => {
  const f = await fixture();
  try {
    expect((await f.post(f.ticket, undefined, 'off')).status).toBe(404);
    expect((await f.post(f.ticket, undefined, 'static')).status).toBe(404);
    expect((await f.post(f.ticket, undefined, 'paired', false)).status).toBe(401);
    const nonce = randomUUID();
    const pending = await f.post(f.ticket, nonce);
    expect(pending.headers.get('Cache-Control')).toBe('no-store');
    expect(await pending.json()).toEqual({ state: 'pending' });
    expect((await f.post(f.ticket, nonce)).status).toBe(401);
    expect(await f.client.hget(f.receipt, 'proofBarrier')).toBeNull();
    await f.seal();
    const priorExpiry = await f.client.call('PEXPIRETIME', f.receipt);
    const prior = await f.client.hgetall(f.receipt);
    // Ignore the first successful response as if delivery were lost.
    const discarded = await f.post(f.ticket);
    expect(await discarded.json()).toMatchObject({ state: 'proven' });
    const mark = await f.client.hget(f.receipt, 'proofBarrier');
    const { protocolVersion, incarnationId: _caller, ...echo } = f.ticket;
    const proof = { ...echo, state: 'proven' as const, assignmentId: f.assignmentId,
      committedAtMs: JSON.parse(prior.checkpointCertificateV1).committedAtMs };
    expect(await (await f.post(f.ticket)).json()).toEqual(proof);
    const { proofBarrier, ...after } = await f.client.hgetall(f.receipt);
    expect(proofBarrier).not.toBe(mark);
    expect(after).toEqual(prior);
    expect(await f.client.call('PEXPIRETIME', f.receipt)).toBe(priorExpiry);
    expect(await f.client.get(fence)).toBeNull();
    f.client.disconnect();
    await f.stop();
    await f.start();
    const reopened = new Redis({ path: f.socket });
    try {
      expect(await reopened.hget(f.receipt, 'proofBarrier')).toBe(proofBarrier);
      expect(await reopened.hget(f.receipt, 'checkpointCertificateV1')).toBe(prior.checkpointCertificateV1);
      const store = new RedisBridgeStore(reopened, 600, 3000, 3, false, false, true, { durableReplicas: 0 });
      expect(await store.checkpointProof(id, f.assignmentId, f.ticket, f.auth)).toEqual(proof);
    } finally { reopened.disconnect(); }
  } finally { await f.close(); }
}, 20_000);

persistent('proof revalidates fences, epoch, pairing and credential after a real barrier', async () => {
  const f = await fixture();
  try {
    await f.seal();
    const unavailable = { state: 'unavailable' } as const;
    for (const mismatch of [{ slot: 1 }, { generation: f.ticket.generation + 1 }, { epoch: '9007199254740993' },
      { commitment: 'c'.repeat(64) }, { originalIncarnationId: 'different-original' }]) {
      expect(await (await f.post({ ...f.ticket, ...mismatch })).json()).toEqual(unavailable);
    }
    expect(await f.store.checkpointProof(id, f.assignmentId, f.ticket, { ...f.auth, binding: { ...binding, tenantId: 'tenant-b' } })).toEqual(unavailable);
    expect(await f.store.checkpointProof(id, f.assignmentId, f.ticket, { ...f.auth, identityId: 'other' })).toEqual(unavailable);
    expect(await f.client.hget(f.receipt, 'proofBarrier')).toBeNull();
    for (const key of [workspaceFence(), fence, stopKey, `${workerKey}:incarnation:${incarnationId}:quarantined`]) {
      await f.client.set(key, 'blocked');
      expect(await (await f.post(f.ticket)).json()).toEqual(unavailable);
      await f.client.del(key);
    }
    const duplicate = f.client.duplicate.bind(f.client);
    let invalidate = () => f.client.set(`${prefix}:identity:${id}`, 'new-credential');
    const race = spyOn(f.client, 'duplicate').mockImplementation(options => {
      const connection = duplicate(options);
      const call = connection.call.bind(connection);
      spyOn(connection, 'call').mockImplementation((async (command: string, ...args: RedisValue[]) => {
        const result = await call(command, ...args);
        if (command === 'WAITAOF') await invalidate();
        return result;
      }) as Redis['call']);
      return connection;
    });
    try {
      expect(await (await f.post(f.ticket)).json()).toEqual(unavailable);
      await f.client.set(`${prefix}:identity:${id}`, f.auth.activeCredentialId);
      invalidate = () => f.client.set(epochKey, '9007199254740993');
      expect(await (await f.post(f.ticket)).json()).toEqual(unavailable);
    } finally { race.mockRestore(); }
    expect(await f.client.hget(f.receipt, 'proofBarrier')).not.toBeNull();
    expect(await (await f.post(f.ticket)).json()).toEqual(unavailable);
    await f.client.set(epochKey, f.ticket.epoch, 'KEEPTTL');
    await f.store.resetWorkspace(id, incarnationId, `native-workspace:${workspaceIsolationKey('primary', undefined, creation.worktree)}`);
    expect(await (await f.post(f.ticket)).json()).toEqual(unavailable);
    await f.client.set(epochKey, f.ticket.epoch, 'KEEPTTL');
    await f.client.pexpire(f.receipt, 1);
    await Bun.sleep(5);
    expect(await (await f.post(f.ticket)).json()).toEqual(unavailable);
    expect(await f.client.exists(f.receipt)).toBe(0);
  } finally { await f.close(); }
}, 15_000);

persistent('missing replica fsync, AOF disabled, and a dropped barrier connection fail closed', async () => {
  const f = await fixture();
  try {
    await f.seal();
    const unavailable = { state: 'unavailable' } as const;
    const replicaRequired = new RedisBridgeStore(f.client, 600, 3000, 3, false, false, true, { durableReplicas: 1 });
    expect(await replicaRequired.checkpointProof(id, f.assignmentId, f.ticket, f.auth)).toEqual(unavailable);
    const duplicate = f.client.duplicate.bind(f.client);
    const drop = spyOn(f.client, 'duplicate').mockImplementation(options => {
      const connection = duplicate(options);
      const call = connection.call.bind(connection);
      spyOn(connection, 'call').mockImplementation((async (command: string, ...args: RedisValue[]) => {
        const result = await call(command, ...args);
        if (command === 'WAITAOF') connection.disconnect();
        return result;
      }) as Redis['call']);
      return connection;
    });
    try { expect(await (await f.post(f.ticket)).json()).toEqual(unavailable); } finally { drop.mockRestore(); }
    expect(await (await f.post(f.ticket)).json()).toMatchObject({ state: 'proven' });
    // Live handover records the same fence as confirmed stop, so even a sealed
    // certificate cannot be retrieved through this ambiguous history.
    const next = 'incarnation-successor';
    await f.store.register({ ...f.registration, incarnationId: next }, f.auth);
    expect(await f.client.get(stopKey)).toBe('1');
    expect(await (await f.post({ ...f.ticket, incarnationId: next })).json()).toEqual(unavailable);
    expect(await (await f.post(f.ticket)).json()).toEqual(unavailable);
    // Model a same-identity restart after the old registration naturally expired.
    // No original stop/replacement fence was written in that ordering.
    await f.client.del(stopKey);
    const restarted = { ...f.ticket, incarnationId: next };
    expect(await (await f.post(restarted)).json()).toMatchObject({ state: 'proven', originalIncarnationId: incarnationId });
    await f.client.config('SET', 'appendonly', 'no');
    expect(await (await f.post(restarted)).json()).toEqual(unavailable);
  } finally { await f.close(); }
}, 15_000);


persistent('a primary timeline change on the same connection invalidates an acknowledged barrier', async () => {
  const f = await fixture();
  try {
    await f.seal();
    const duplicate = f.client.duplicate.bind(f.client);
    const timeline = spyOn(f.client, 'duplicate').mockImplementation(options => {
      const connection = duplicate(options);
      const call = connection.call.bind(connection);
      spyOn(connection, 'call').mockImplementation((async (command: string, ...args: RedisValue[]) => {
        const result = await call(command, ...args);
        if (command === 'WAITAOF') {
          // Demote and immediately promote this disposable Redis without moving
          // the socket or changing the receipt. Its replication ID must change.
          await f.client.call('REPLICAOF', '127.0.0.1', '1');
          await f.client.call('REPLICAOF', 'NO', 'ONE');
        }
        return result;
      }) as Redis['call']);
      return connection;
    });
    try { expect(await (await f.post(f.ticket)).json()).toEqual({ state: 'unavailable' }); }
    finally { timeline.mockRestore(); }
    expect(await (await f.post(f.ticket)).json()).toMatchObject({ state: 'proven' });
  } finally { await f.close(); }
}, 15_000);
