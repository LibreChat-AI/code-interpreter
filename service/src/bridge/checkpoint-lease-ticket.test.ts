import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, spyOn, test } from 'bun:test';
import express from 'express';

import {
    createBridgeIdentity,
    signBridgeRequest,
} from '../../../packages/code/src/identity';
import { workspaceIsolationKey } from '../../../packages/code/src/protocol';
import { startTestRedis } from '../test/redis';
import type { WorkspaceRequestOwner } from '../workspace-tools/requests';
import { RedisWorkspaceRequests } from '../workspace-tools/requests';
import { RedisBridgePairingStore, credentialDigestKey } from './pairing';
import { createBridgeRouter } from './router';
import { RedisBridgeStore } from './store';

const workerId = 'checkpoint-worker';
const incarnationId = 'checkpoint-incarnation';
const worker = `codeapi:bridge:v1:worker:${workerId}`;
const binding = {
    tenantId: 'tenant',
    principal: { type: 'tenant', id: 'tenant' },
} as const;
const owner = {
    tenantId: binding.tenantId,
    userId: 'user',
    principalSource: 'librechat_jwt',
} as const;
const creation = {
    protocolVersion: 1,
    operation: 'create_worktree',
    workspaceId: 'primary',
    worktree: 'lane',
    commit: 'a'.repeat(40),
} as const;
const epochKey = `${worker}:workspace:${createHash('sha256')
    .update(
        `native-workspace:${workspaceIsolationKey(
            'primary',
            undefined,
            'lane'
        )}`
    )
    .digest('hex')}:quarantined:epoch`;

async function fixture(
    options: {
        enabled?: boolean;
        optIn?: true;
        scope?: true;
        paired?: boolean;
        bound?: boolean;
        requireTenantBinding?: boolean;
        trusted?: boolean;
        slots?: number;
        remove?: boolean;
    } = {}
) {
    const redis = await startTestRedis();
    const pairings = new RedisBridgePairingStore(redis);
    const store = new RedisBridgeStore(
        redis,
        600,
        1000,
        2,
        false,
        true,
        false,
        undefined,
        options.enabled === false ? undefined : true
    );
    const identity = createBridgeIdentity();
    const app = express();
    const paired = options.paired !== false;
    app.use(express.json());
    app.use(
        createBridgeRouter({
            enabled: true,
            store,
            pairings,
            authMode: paired ? 'paired' : 'static',
            configuredWorkerId: workerId,
            adminToken: 'test-admin',
        })
    );
    const server = createServer(app);
    async function close(): Promise<void> {
        server.close();
        server.closeAllConnections();
        await redis.closeTestServer();
    }
    try {
        const credential = paired
            ? (
                  await pairings.redeem({
                      workerId,
                      code: (
                          await pairings.issue(
                              workerId,
                              options.bound === false ? undefined : binding
                          )
                      ).code,
                      publicKey: identity.publicKey,
                  })
              ).credential
            : '';
        const authArgs = (path: string, payload: object, key = credential) => {
            const proof = {
                credential: key,
                path,
                method: 'POST',
                timestamp: new Date().toISOString(),
                nonce: randomUUID(),
                body: JSON.stringify(payload),
            };
            return {
                ...proof,
                signature: signBridgeRequest(identity.privateKey, proof),
            };
        };
        const auth = paired
            ? await pairings.authorize({ ...authArgs('/test', {}), workerId })
            : undefined;
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (address == null || typeof address === 'string')
            throw new Error('Expected a local TCP listener');
        const post = async (
            path: string,
            payload: object,
            key = credential
        ) => {
            const proof = authArgs(path, payload, key);
            return fetch(`http://127.0.0.1:${address.port}${path}`, {
                method: 'POST',
                body: proof.body,
                headers: {
                    'Content-Type': 'application/json',
                    ...(paired
                        ? {
                              Authorization: `Bridge ${key}`,
                              'X-LibreChat-Code-Timestamp': proof.timestamp,
                              'X-LibreChat-Code-Nonce': proof.nonce,
                              'X-LibreChat-Code-Signature': proof.signature,
                          }
                        : { Authorization: 'Bearer test-admin' }),
                },
            });
        };
        const operations = ['create_worktree', 'remove_worktree'] as const;
        const registered = await post('/workers/register', {
            protocolVersion: 1,
            workerId,
            incarnationId,
            capabilities: {
                sandboxProfile: 'native-srt',
                statefulWorkspace: false,
                runtimes: ['bash'],
                workspaceLeaseSlots: options.slots ?? 2,
                requiresReadyConfirmation: true,
                checkpointLeaseTicketV1: options.optIn,
                workspaceTools: {
                    protocolVersion: 1,
                    worktreeOwnerScope: options.scope,
                    operations,
                    workspaces: [
                        {
                            id: 'primary',
                            workspaceScopes: ['git_linked_worktree'],
                            operations,
                        },
                    ],
                },
            },
        });
        expect(registered.status).toBe(200);
        const registration = await registered.json();
        expect(
            (
                await post(`/workers/${workerId}/ready`, {
                    protocolVersion: 1,
                    incarnationId,
                    registrationGeneration: registration.registrationGeneration,
                })
            ).status
        ).toBe(200);
        const requests = new RedisWorkspaceRequests(redis, store);
        const submit = (
            caller: WorkspaceRequestOwner = options.trusted === false
                ? { ...owner, principalSource: undefined }
                : owner
        ) =>
            requests.submit({
                owner: caller,
                workerId,
                requireTenantBinding:
                    options.requireTenantBinding ??
                    (paired && options.bound !== false),
                requestId: randomUUID(),
                request: options.remove
                    ? {
                          protocolVersion: 1,
                          operation: 'remove_worktree',
                          workspaceId: creation.workspaceId,
                          worktree: creation.worktree,
                      }
                    : creation,
                queueWaitMs: 300_000,
                executionTimeoutMs: 30_000,
            });
        const lease = (
            optIn = true,
            slot: number | undefined = options.slots === 1 ? undefined : 0,
            key = credential
        ) =>
            post(
                `/workers/${workerId}/lease`,
                {
                    protocolVersion: 1,
                    incarnationId,
                    waitMs: 0,
                    workspaceLeaseSlot: slot,
                    ...(optIn ? { checkpointLeaseTicketV1: true } : {}),
                },
                key
            );
        return {
            redis,
            store,
            requests,
            registration,
            submit,
            lease,
            auth,
            credential,
            pairings,
            close,
        };
    } catch (error) {
        await close();
        throw error;
    }
}

const negotiated = { optIn: true, scope: true } as const;
const receiptKey = (id: string) =>
    `codeapi:bridge:v1:assignment:${id}:workspace-fence-owner`;

test('enqueue binds the exact epoch and duplicate authenticated leases return the same inert ticket', async () => {
    const f = await fixture(negotiated);
    try {
        expect(f.registration.supportedCheckpointLeaseTicketV1).toBe(true);
        await f.redis.set(epochKey, '9007199254740992');
        const status = await f.submit();
        expect(status).not.toHaveProperty('checkpointLeaseTicket');
        await f.requests.reconcile();
        expect(await f.redis.get(epochKey)).toBe('9007199254740993');
        const wrong = await f.lease(true, 0, 'invalid-credential');
        expect(wrong.status).toBe(401);
        expect(
            (await (await f.lease(true, 1)).json()).assignment
        ).toBeUndefined();
        const oldPoll = (await (await f.lease(false)).json()).assignment;
        expect(oldPoll.worktreeOwnerScope).toMatch(/^[a-f0-9]{64}$/);
        expect(oldPoll).not.toHaveProperty('checkpointLeaseTicket');
        const [first, second] = await Promise.all([f.lease(), f.lease()]);
        const a = (await first.json()).assignment;
        expect(a.assignmentId).toBe(oldPoll.assignmentId);
        expect(a.checkpointLeaseTicket).toEqual({
            version: 1,
            epoch: '9007199254740993',
        });
        expect((await second.json()).assignment.checkpointLeaseTicket).toEqual(
            a.checkpointLeaseTicket
        );
        const receipt = receiptKey(a.assignmentId);
        expect(await f.redis.hget(receipt, 'epoch')).toBe(
            a.checkpointLeaseTicket.epoch
        );
        expect(await f.redis.hget(receipt, 'checkpointAdmissionV1')).toBeNull();
    } finally {
        await f.close();
    }
});

const legacyCases = [
    ['default-off server', { ...negotiated, enabled: false }, false],
    ['ownership-only worker', { scope: true }, false],
    ['worker without ownership', { optIn: true }, false],
    ['static worker', { ...negotiated, paired: false }, false],
    ['unbound paired worker', { ...negotiated, bound: false }, false],
    ['single-slot worker', { ...negotiated, slots: 1 }, false],
    [
        'non-tenant-required request',
        { ...negotiated, requireTenantBinding: false },
        true,
    ],
    ['untrusted owner', { ...negotiated, trusted: false }, true],
    ['worktree removal', { ...negotiated, remove: true }, true],
] as const;

test.each(legacyCases)(
    '%s gets ordinary work without a ticket',
    async (_name, options, offered) => {
        const f = await fixture(options);
        try {
            expect(f.registration.supportedCheckpointLeaseTicketV1).toBe(
                offered ? true : undefined
            );
            await f.submit();
            await f.requests.reconcile();
            const response = await f.lease();
            expect(response.status).toBe(200);
            const { assignment } = await response.json();
            expect(assignment).toBeDefined();
            expect(assignment).not.toHaveProperty('checkpointLeaseTicket');
            expect(
                await f.redis.hget(
                    receiptKey(assignment.assignmentId),
                    'checkpointLeaseTicketV1'
                )
            ).toBeNull();
        } finally {
            await f.close();
        }
    }
);

test.each([
    'epoch advanced',
    'credential rotated',
    'pairing changed',
    'slot revoked',
    'deadline expired',
] as const)(
    '%s suppresses the ticket even on a duplicate claim',
    async violation => {
        const f = await fixture(negotiated);
        try {
            await expect(
                f.submit({ ...owner, tenantId: 'other' })
            ).rejects.toMatchObject({ code: 'WORKER_UNAUTHORIZED' });
            await f.submit();
            await f.requests.reconcile();
            const { assignment } = await (await f.lease()).json();
            expect(assignment.checkpointLeaseTicket).toEqual({
                version: 1,
                epoch: '1',
            });
            if (violation === 'epoch advanced') await f.redis.incr(epochKey);
            if (violation === 'credential rotated')
                await f.pairings.rotate(workerId, f.auth!.credentialId);
            if (violation === 'pairing changed')
                await f.redis.incr(
                    `codeapi:bridge:v1:pairing-generation:${workerId}`
                );
            if (violation === 'slot revoked')
                await f.redis.hdel(`${worker}:workspace-slots`, 'a:0');
            if (violation === 'deadline expired')
                await f.redis.del(
                    `codeapi:bridge:v1:assignment:${assignment.assignmentId}:deadline`
                );
            const response = await f.lease();
            expect(response.status).toBe(200);
            expect((await response.json()).assignment).not.toHaveProperty(
                'checkpointLeaseTicket'
            );
        } finally {
            await f.close();
        }
    }
);

test('credential lost after authorization cannot issue a ticket', async () => {
    const f = await fixture(negotiated);
    try {
        await f.submit();
        await f.requests.reconcile();
        await f.redis.del(credentialDigestKey(f.auth!.credentialId));
        const assignment = await f.store.lease(
            workerId,
            incarnationId,
            0,
            undefined,
            f.auth!.identityId,
            0,
            f.auth
        );
        expect(assignment).toBeDefined();
        expect(assignment).not.toHaveProperty('checkpointLeaseTicket');
    } finally {
        await f.close();
    }
});

test('enqueue CAS continues ordinary work if opt-in is withdrawn after the registration read', async () => {
    const f = await fixture(negotiated);
    const other = f.redis.duplicate();
    const send = f.redis.sendCommand.bind(f.redis);
    let raced = false;
    const hook = spyOn(f.redis, 'sendCommand').mockImplementation(
        (command, stream) => {
            if (
                !raced &&
                command.name === 'eval' &&
                String(command.args[0]).includes(
                    "'checkpointLeaseTicketV1', cjson.encode"
                )
            ) {
                raced = true;
                return (async () => {
                    const raw = JSON.parse((await other.get(worker))!);
                    delete raw.capabilities.checkpointLeaseTicketV1;
                    await other.set(worker, JSON.stringify(raw), 'KEEPTTL');
                    return send(command, stream);
                })();
            }
            return send(command, stream);
        }
    );
    try {
        await f.submit();
        await f.requests.reconcile();
        expect(raced).toBe(true);
        const { assignment } = await (await f.lease()).json();
        expect(assignment.worktreeOwnerScope).toMatch(/^[a-f0-9]{64}$/);
        expect(assignment).not.toHaveProperty('checkpointLeaseTicket');
        expect(
            await f.redis.hget(receiptKey(assignment.assignmentId), 'epoch')
        ).toBe('1');
        expect(
            await f.redis.hget(
                receiptKey(assignment.assignmentId),
                'checkpointLeaseTicketV1'
            )
        ).toBeNull();
    } finally {
        hook.mockRestore();
        other.disconnect();
        await f.close();
    }
});
