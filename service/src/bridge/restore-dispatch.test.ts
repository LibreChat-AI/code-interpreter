import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

import {
    createBridgeIdentity,
    signBridgeRequest,
} from '../../../packages/code/src/identity';
import type { BridgeAssignment } from '../../../packages/code/src/protocol';
import { applyPrincipal } from '../auth/principal';
import { createTestRedisAof } from '../test/redis';
import { RedisWorkspaceRequests } from '../workspace-tools/requests';
import { createWorkspaceToolsRouter } from '../workspace-tools/router';
import { RedisBridgePairingStore } from './pairing';
import type { RestoreReservation } from './restore-reservation';
import { RedisRestoreReservations } from './restore-reservation';
import { createBridgeRouter } from './router';
import { RedisBridgeStore } from './store';

const pid = {
    userId: 'user',
    tenantId: 'tenant',
    principalSource: 'librechat_jwt',
} as const;
const workerId = 'restore-test';
const incarnationId = 'restore-test-current';
const worker = `/workers/${workerId}`;
const write = {
    protocolVersion: 1,
    operation: 'write_file',
    workspaceId: 'primary',
    worktree: 'lane',
    path: 'test.txt',
    content: 'example',
} as const;
const operations = ['write_file'] as const;
const queue = `codeapi:bridge:v1:worker:${workerId}:incarnation:${incarnationId}:assignments:slot:0`;
const ack = `codeapi:bridge:v1:worker:${workerId}:incarnation:${incarnationId}:lease-ack:slot:0`;

type Client = Awaited<
    ReturnType<Awaited<ReturnType<typeof createTestRedisAof>>['reopen']>
>;

async function withFixture(
    run: (fixture: Awaited<ReturnType<typeof setup>>) => Promise<void>
) {
    const dir = await mkdtemp(join(tmpdir(), 'codeapi-restore-dispatch-'));
    const redis = await createTestRedisAof(dir);
    try {
        await run(await setup(redis, dir));
    } finally {
        await redis.dispose();
        await rm(dir, { recursive: true, force: true });
    }
}

async function setup(
    aof: Awaited<ReturnType<typeof createTestRedisAof>>,
    dir: string
) {
    const redis = await aof.reopen();
    const pairings = new RedisBridgePairingStore(redis);
    const binding = {
        tenantId: pid.tenantId,
        principal: { type: 'tenant', id: pid.tenantId },
    } as const;
    const identity = createBridgeIdentity();
    const { credential } = await pairings.redeem({
        workerId,
        publicKey: identity.publicKey,
        code: (await pairings.issue(workerId, binding)).code,
    });
    const proof = (path: string, body: object) => {
        const input = {
            credential,
            path,
            method: 'POST',
            timestamp: new Date().toISOString(),
            nonce: randomUUID(),
            body: JSON.stringify(body),
        };
        return {
            ...input,
            signature: signBridgeRequest(identity.privateKey, input),
        };
    };
    const auth = await pairings.authorize({ ...proof('/test', {}), workerId });
    const file = await stat(dir, { bigint: true });
    const intent: RestoreReservation = {
        checkout: {
            workerId,
            workerIdentityId: auth.identityId!,
            tenantId: binding.tenantId,
            pairingGeneration: auth.pairingGeneration,
            checkoutIncarnation: '1'.repeat(64),
            device: String(file.dev),
            inode: String(file.ino),
        },
        ownerScope: '2'.repeat(64),
        sourceIncarnation: '3'.repeat(64),
        sourceGuard: {
            ownerId: 'source',
            quarantinedAt: new Date().toISOString(),
        },
        restoreId: '4'.repeat(64),
        destination: '5'.repeat(64),
    };
    const reservations = new RedisRestoreReservations(redis);
    const start = async (
        client: Client = redis,
        enabled = true,
        timeoutMs?: number
    ) => {
        const store = new RedisBridgeStore(
            client,
            60,
            1000,
            2,
            false,
            true,
            false,
            undefined,
            false,
            enabled
                ? { checkout: intent.checkout, workspaceId: write.workspaceId }
                : undefined
        );
        const requests = new RedisWorkspaceRequests(client, store);
        const app = express();
        app.use(express.json());
        app.use(
            createBridgeRouter({
                enabled: true,
                store,
                pairings: new RedisBridgePairingStore(client),
                authMode: 'paired',
                configuredWorkerId: workerId,
                adminToken: 'fixture',
            })
        );
        app.use((req, _res, next) => {
            applyPrincipal(req, pid);
            next();
        });
        app.use(
            createWorkspaceToolsRouter({
                store,
                requests,
                backend: 'remote-bridge',
                configuredWorkerId: workerId,
                dynamicWorkers: false,
                timeoutMs,
                isShuttingDown: () => false,
            })
        );
        const server = createServer(app);
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (address == null || typeof address === 'string')
            throw new Error('Missing listener');
        const url = `http://127.0.0.1:${address.port}`;
        const workerPost = (path: string, body: object) => {
            const signed = proof(path, body);
            return fetch(url + path, {
                method: 'POST',
                body: signed.body,
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bridge ${credential}`,
                    'X-LibreChat-Code-Timestamp': signed.timestamp,
                    'X-LibreChat-Code-Nonce': signed.nonce,
                    'X-LibreChat-Code-Signature': signed.signature,
                },
            });
        };
        const send = (
            requestId?: string,
            request = write as Omit<typeof write, 'worktree'> & {
                worktree: string;
            }
        ) =>
            fetch(
                url +
                    `/workspace-tools/${
                        requestId == null ? 'execute' : 'requests'
                    }`,
                {
                    method: 'POST',
                    body: JSON.stringify(request),
                    headers: {
                        'Content-Type': 'application/json',
                        ...(requestId == null
                            ? {}
                            : {
                                  'X-LibreChat-Workspace-Request-Id': requestId,
                              }),
                    },
                }
            );
        const lease = async (
            waitMs = 0
        ): Promise<BridgeAssignment | undefined> => {
            const result = await workerPost(`${worker}/lease`, {
                protocolVersion: 1,
                incarnationId,
                waitMs,
                workspaceLeaseSlot: 0,
            });
            expect(result.status).toBe(200);
            return (await result.json()).assignment;
        };
        const register = async () => {
            const response = await workerPost('/workers/register', {
                protocolVersion: 1,
                workerId,
                incarnationId,
                capabilities: {
                    sandboxProfile: 'native-srt',
                    statefulWorkspace: false,
                    runtimes: ['bash'],
                    workspaceLeaseSlots: 2,
                    requiresReadyConfirmation: true,
                    workspaceTools: {
                        protocolVersion: 1,
                        operations,
                        workspaces: [
                            {
                                id: write.workspaceId,
                                workspaceScopes: ['git_linked_worktree'],
                                operations,
                            },
                        ],
                    },
                },
            });
            expect(response.status).toBe(200);
            const { registrationGeneration } = await response.json();
            expect(
                (
                    await workerPost(`${worker}/ready`, {
                        protocolVersion: 1,
                        incarnationId,
                        registrationGeneration,
                    })
                ).status
            ).toBe(200);
        };
        return {
            requests,
            register,
            send,
            lease,
            workerPost,
            close: () => {
                server.close();
                server.closeAllConnections();
            },
        };
    };
    return { aof, redis, intent, reservations, start };
}

function settle(assignment: BridgeAssignment) {
    const path = `${worker}/assignments/${assignment.assignmentId}`;
    const ownership = {
        protocolVersion: 1,
        generation: assignment.generation,
        incarnationId,
        leaseToken: assignment.leaseToken,
    };
    const cleanup = {
        ...ownership,
        status: 'rejected',
        error: 'workspace cleanup',
    };
    const outcome = {
        ...ownership,
        status: 'fulfilled',
        result: {
            protocolVersion: 1,
            operation: 'write_file',
            workspaceId: write.workspaceId,
            path: write.path,
            created: true,
            bytesWritten: 7,
        },
    };
    return { path, ownership, cleanup, outcome };
}

async function reconcileOutcome(
    requests: RedisWorkspaceRequests,
    id: string,
    state: 'completed' | 'failed' = 'completed'
) {
    const deadline = Date.now() + 2000;
    do {
        await requests.reconcile();
        if ((await requests.get(pid, id))?.state === state) return;
        await Bun.sleep(20);
    } while (Date.now() < deadline);
    throw new Error(`Durable ${state} outcome was not reconciled`);
}

for (const path of ['direct', 'durable'] as const) {
    test(`${path}: restore wins before dispatch; neither queue publishes a lease`, async () =>
        withFixture(async ({ start, intent, reservations }) => {
            const app = await start();
            try {
                await app.register();
                expect(await reservations.enroll(intent.checkout)).toBe(true);
                const id = randomUUID();
                if (path === 'durable')
                    expect((await app.send(id)).status).toBe(202);
                expect(await reservations.reserve(intent)).toBe('reserved');
                if (path === 'durable') {
                    await app.requests.reconcile();
                    expect(await app.requests.get(pid, id)).toMatchObject({
                        state: 'failed',
                        error: { code: 'ASSIGNMENT_FENCED' },
                    });
                } else expect((await app.send()).status).toBe(409);
                expect(await app.lease()).toBeUndefined();
            } finally {
                app.close();
            }
        }));

    test(`${path}: enqueue wins before lease; release needs exact acknowledged settlement and cleanup`, async () =>
        withFixture(async ({ start, redis, intent, reservations }) => {
            const app = await start();
            try {
                await app.register();
                expect(await reservations.enroll(intent.checkout)).toBe(true);
                const id = randomUUID();
                const pending = app.send(path === 'durable' ? id : undefined);
                if (path === 'durable') {
                    expect((await pending).status).toBe(202);
                    await app.requests.reconcile();
                    expect(await reservations.reserve(intent)).toBe(
                        'unavailable'
                    );
                }
                if (path === 'direct') {
                    const deadline = Date.now() + 1000;
                    while ((await redis.llen(queue)) === 0) {
                        if (Date.now() >= deadline)
                            throw new Error('Direct assignment was not queued');
                        await Bun.sleep(5);
                    }
                    expect(await reservations.reserve(intent)).toBe(
                        'unavailable'
                    );
                }
                const assignment = await app.lease(1000);
                expect(assignment?.request).toEqual(write);
                const {
                    path: leasePath,
                    ownership,
                    cleanup,
                    outcome,
                } = settle(assignment!);
                expect(await reservations.reserve(intent)).toBe('unavailable');
                expect(
                    (await app.workerPost(`${leasePath}/ack`, ownership)).status
                ).toBe(200);
                const result = await app.workerPost(
                    `${leasePath}/settle`,
                    outcome
                );
                expect(result.status).toBe(200);
                if (path === 'direct') expect((await pending).status).toBe(200);
                expect(await reservations.reserve(intent)).toBe('unavailable');
                expect(
                    (
                        await app.workerPost(`${leasePath}/workspace-cleanup`, {
                            ...cleanup,
                            generation: ownership.generation + 1,
                        })
                    ).status
                ).toBe(409);
                expect(await reservations.reserve(intent)).toBe('unavailable');
                expect(
                    (
                        await app.workerPost(
                            `${leasePath}/workspace-cleanup`,
                            cleanup
                        )
                    ).status
                ).toBe(200);
                if (path === 'durable') {
                    expect(await reservations.reserve(intent)).toBe(
                        'unavailable'
                    );
                    await reconcileOutcome(app.requests, id);
                }
                expect(await reservations.reserve(intent)).toBe('reserved');
                expect(
                    (
                        await app.workerPost(
                            `${leasePath}/workspace-cleanup`,
                            cleanup
                        )
                    ).status
                ).toBe(200);
                expect(await reservations.has(intent)).toBe(true);
            } finally {
                app.close();
            }
        }));
}

test('claimed writer survives Redis SIGKILL; an old settlement plus new cleanup cannot release it', async () =>
    withFixture(async ({ aof, start, intent, reservations }) => {
        const app = await start();
        let assignment: BridgeAssignment | undefined;
        const id = randomUUID();
        try {
            await app.register();
            expect(await reservations.enroll(intent.checkout)).toBe(true);
            expect((await app.send(id)).status).toBe(202);
            await app.requests.reconcile();
            assignment = await app.lease();
            expect(assignment).toBeDefined();
        } finally {
            app.close();
        }
        await aof.stop('SIGKILL');
        const redis = await aof.reopen();
        const reopened = new RedisRestoreReservations(redis);
        expect(await reopened.reserve(intent)).toBe('unavailable');
        const old = await start(redis, false);
        const current = await start(redis);
        try {
            const { path, ownership, cleanup, outcome } = settle(assignment!);
            expect(await current.lease()).toMatchObject({
                assignmentId: assignment!.assignmentId,
            });
            expect(
                (await old.workerPost(`${path}/ack`, ownership)).status
            ).toBe(200);
            expect(
                (await old.workerPost(`${path}/settle`, outcome)).status
            ).toBe(200);
            expect(
                (await current.workerPost(`${path}/workspace-cleanup`, cleanup))
                    .status
            ).toBe(200);
            await reconcileOutcome(current.requests, id);
            expect(await reopened.reserve(intent)).toBe('unavailable');
            const blocked = await current.send(undefined, {
                ...write,
                worktree: 'sibling',
            });
            expect(blocked.status).toBe(409);
            expect(await current.lease()).toBeUndefined();
        } finally {
            old.close();
            current.close();
        }
    }));

test('disabled replica can still enqueue against a reservation: mixed dispatch is not safe to enroll', async () =>
    withFixture(async ({ start, intent, reservations }) => {
        const old = await start(undefined, false);
        try {
            await old.register();
            expect(await reservations.enroll(intent.checkout)).toBe(true);
            expect(await reservations.reserve(intent)).toBe('reserved');
            expect((await old.send(randomUUID())).status).toBe(202);
            await old.requests.reconcile();
            expect((await old.lease())?.request).toEqual(write);
        } finally {
            old.close();
        }
    }));

test('missing enrollment denies both paths without creating a checkout', async () =>
    withFixture(async ({ start, intent, reservations }) => {
        const app = await start();
        try {
            await app.register();
            expect((await app.send()).status).toBe(409);
            const id = randomUUID();
            expect((await app.send(id)).status).toBe(202);
            await app.requests.reconcile();
            expect(await app.requests.get(pid, id)).toMatchObject({
                state: 'failed',
                error: { code: 'ASSIGNMENT_FENCED' },
            });
            expect(await app.lease()).toBeUndefined();
            expect(await reservations.reserve(intent)).toBe('unavailable');
            expect(await reservations.enroll(intent.checkout)).toBe(true);
        } finally {
            app.close();
        }
    }));

test('unacknowledged settlement and a later cleanup cannot release the writer', async () =>
    withFixture(async ({ start, intent, reservations }) => {
        const app = await start();
        try {
            await app.register();
            expect(await reservations.enroll(intent.checkout)).toBe(true);
            const id = randomUUID();
            expect((await app.send(id)).status).toBe(202);
            await app.requests.reconcile();
            const assignment = await app.lease();
            expect(assignment).toBeDefined();
            const { path, outcome, cleanup } = settle(assignment!);
            expect(
                (await app.workerPost(`${path}/settle`, outcome)).status
            ).toBe(200);
            expect(
                (await app.workerPost(`${path}/workspace-cleanup`, cleanup))
                    .status
            ).toBe(200);
            await reconcileOutcome(app.requests, id);
            expect(await reservations.reserve(intent)).toBe('unavailable');
            expect(await app.lease()).toBeUndefined();
        } finally {
            app.close();
        }
    }));

test('after SIGKILL a durable completed assignment still needs its original cleanup', async () =>
    withFixture(async ({ aof, start, intent, reservations }) => {
        const app = await start();
        let assignment: BridgeAssignment | undefined;
        try {
            await app.register();
            expect(await reservations.enroll(intent.checkout)).toBe(true);
            const id = randomUUID();
            expect((await app.send(id)).status).toBe(202);
            await app.requests.reconcile();
            assignment = await app.lease();
            expect(assignment).toBeDefined();
            const { path, ownership, outcome } = settle(assignment!);
            expect(
                (await app.workerPost(`${path}/ack`, ownership)).status
            ).toBe(200);
            expect(
                (await app.workerPost(`${path}/settle`, outcome)).status
            ).toBe(200);
            await reconcileOutcome(app.requests, id);
            expect(await reservations.reserve(intent)).toBe('unavailable');
        } finally {
            app.close();
        }
        await aof.stop('SIGKILL');
        const redis = await aof.reopen();
        const reopened = new RedisRestoreReservations(redis);
        const current = await start(redis);
        try {
            expect(await reopened.reserve(intent)).toBe('unavailable');
            expect(await current.lease()).toBeUndefined();
            const { path, cleanup } = settle(assignment!);
            expect(
                (await current.workerPost(`${path}/workspace-cleanup`, cleanup))
                    .status
            ).toBe(200);
            expect(await reopened.reserve(intent)).toBe('reserved');
        } finally {
            current.close();
        }
    }));

for (const cleanupFirst of [true, false]) {
    test(`durable rejection needs terminal outcome and cleanup (cleanup first: ${cleanupFirst})`, async () =>
        withFixture(async ({ start, redis, intent, reservations }) => {
            const app = await start();
            try {
                await app.register();
                expect(await reservations.enroll(intent.checkout)).toBe(true);
                const id = randomUUID();
                expect((await app.send(id)).status).toBe(202);
                await app.requests.reconcile();
                const assignment = (await app.lease())!;
                const { path, ownership, cleanup } = settle(assignment);
                expect(
                    (await app.workerPost(`${path}/ack`, ownership)).status
                ).toBe(200);
                expect(
                    (
                        await app.workerPost(`${path}/settle`, {
                            ...ownership,
                            status: 'rejected',
                            error: 'synthetic write rejection',
                        })
                    ).status
                ).toBe(200);
                expect(
                    await redis.exists(
                        `codeapi:bridge:v1:assignment:${assignment.assignmentId}`
                    )
                ).toBe(0);
                expect((await app.requests.get(pid, id))?.state).toBe(
                    'admitted'
                );
                const confirm = async () => {
                    expect(
                        (
                            await app.workerPost(
                                `${path}/workspace-cleanup`,
                                cleanup
                            )
                        ).status
                    ).toBe(200);
                };
                if (cleanupFirst) await confirm();
                else await reconcileOutcome(app.requests, id, 'failed');
                expect(await reservations.reserve(intent)).toBe('unavailable');
                if (cleanupFirst)
                    await reconcileOutcome(app.requests, id, 'failed');
                else await confirm();
                expect(await reservations.reserve(intent)).toBe('reserved');
            } finally {
                app.close();
            }
        }));
}

for (const claimed of [false, true]) {
    test(`durable cancellation closes a definitely unstarted writer (claimed: ${claimed})`, async () =>
        withFixture(async ({ start, redis, intent, reservations }) => {
            const app = await start();
            try {
                await app.register();
                expect(await reservations.enroll(intent.checkout)).toBe(true);
                const id = randomUUID();
                expect((await app.send(id)).status).toBe(202);
                await app.requests.reconcile();
                const assignment = claimed ? (await app.lease())! : undefined;
                const assignmentId =
                    assignment?.assignmentId ?? (await redis.lindex(queue, 0));
                expect(assignmentId).toBeTruthy();
                expect(await reservations.reserve(intent)).toBe('unavailable');
                await app.requests.cancel(pid, id);
                await reconcileOutcome(app.requests, id, 'failed');
                expect(await app.lease()).toBeUndefined();
                expect(
                    await redis.exists(
                        `codeapi:bridge:v1:assignment:${assignmentId}`
                    )
                ).toBe(0);
                if (assignment != null) {
                    const { path, ownership } = settle(assignment);
                    expect(
                        (await app.workerPost(`${path}/ack`, ownership)).status
                    ).toBe(409);
                }
                expect(await reservations.reserve(intent)).toBe('reserved');
            } finally {
                app.close();
            }
        }));
}

for (const proof of ['queued', 'claimed', 'acked', 'missing'] as const) {
    test(`expired durable writer requires positive evidence of non-execution (${proof})`, async () =>
        withFixture(async ({ start, redis, intent, reservations }) => {
            const app = await start(redis, true, 500);
            try {
                await app.register();
                expect(await reservations.enroll(intent.checkout)).toBe(true);
                const id = randomUUID();
                expect((await app.send(id)).status).toBe(202);
                await app.requests.reconcile();
                const assignmentId = await redis.lindex(queue, 0);
                expect(assignmentId).toBeTruthy();
                const expiresAt: string = JSON.parse(
                    (await redis.get(
                        `codeapi:bridge:v1:assignment:${assignmentId}`
                    ))!
                ).expiresAt;
                if (proof === 'acked') {
                    const assignment = (await app.lease())!;
                    const { path, ownership } = settle(assignment);
                    expect(
                        (await app.workerPost(`${path}/ack`, ownership)).status
                    ).toBe(200);
                    // The volatile ACK key can be lost without undoing the worker's authorization to run.
                    expect(await redis.del(ack)).toBe(1);
                }
                if (proof === 'missing') expect(await redis.del(queue)).toBe(1);
                await Bun.sleep(
                    Math.max(1, Date.parse(expiresAt) - Date.now() + 1)
                );
                // Exercise the expired lease poll before the durable request reconciles.
                if (proof === 'claimed' || proof === 'acked')
                    expect(await app.lease()).toBeUndefined();
                await reconcileOutcome(app.requests, id, 'failed');
                expect(await app.lease()).toBeUndefined();
                expect(await reservations.reserve(intent)).toBe(
                    proof === 'queued' || proof === 'claimed'
                        ? 'reserved'
                        : 'unavailable'
                );
            } finally {
                app.close();
            }
        }));
}

test('an unleased direct write releases its writer when dispatch times out', async () =>
    withFixture(async ({ start, redis, intent, reservations }) => {
        const app = await start(redis, true, 750);
        try {
            await app.register();
            expect(await reservations.enroll(intent.checkout)).toBe(true);
            const pending = app.send();
            const deadline = Date.now() + 500;
            while ((await redis.llen(queue)) === 0) {
                if (Date.now() >= deadline)
                    throw new Error('Direct assignment was not queued');
                await Bun.sleep(5);
            }
            expect(await reservations.reserve(intent)).toBe('unavailable');
            expect((await pending).status).toBe(504);
            expect(await app.lease()).toBeUndefined();
            expect(await reservations.reserve(intent)).toBe('reserved');
        } finally {
            app.close();
        }
    }));
