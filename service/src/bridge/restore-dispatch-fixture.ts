import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

import {
    createBridgeIdentity,
    signBridgeRequest,
} from '../../../packages/code/src/identity';
import type { BridgeAssignment, WorkspaceToolRequest } from '../../../packages/code/src/protocol';
import { applyPrincipal } from '../auth/principal';
import { createTestRedisAof } from '../test/redis';
import { RedisWorkspaceRequests } from '../workspace-tools/requests';
import { createWorkspaceToolsRouter } from '../workspace-tools/router';
import { RedisBridgePairingStore } from './pairing';
import type { RestoreReservation } from './restore-reservation';
import { RedisRestoreReservations } from './restore-reservation';
import { createBridgeRouter } from './router';
import { RedisBridgeStore } from './store';

export const pid = {
    userId: 'user',
    tenantId: 'tenant',
    principalSource: 'librechat_jwt',
} as const;
export const workerId = 'restore-test';
export const incarnationId = 'restore-test-current';
const worker = `/workers/${workerId}`;
export const write = {
    protocolVersion: 1,
    operation: 'write_file',
    workspaceId: 'primary',
    worktree: 'lane',
    path: 'test.txt',
    content: 'example',
} as const;
export const read = {
    protocolVersion: 1,
    operation: 'read_file',
    workspaceId: write.workspaceId,
    worktree: write.worktree,
    path: write.path,
} as const;
export const operations = ['read_file', 'write_file'] as const;
export const paths = [
    ['direct', write],
    ['durable', write],
    ['direct', read],
    ['durable', read],
] as const;
export const queue = `codeapi:bridge:v1:worker:${workerId}:incarnation:${incarnationId}:assignments:slot:0`;
export const ack = `codeapi:bridge:v1:worker:${workerId}:incarnation:${incarnationId}:lease-ack:slot:0`;

type Client = Awaited<
    ReturnType<Awaited<ReturnType<typeof createTestRedisAof>>['reopen']>
>;

export type Fixture = Awaited<ReturnType<typeof setup>>;

export async function withFixture(run: (fixture: Fixture) => Promise<void>) {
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
    const { credential, expiresAt } = await pairings.redeem({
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
    const root = join(dir, 'checkout');
    await mkdir(root);
    const file = await stat(root, { bigint: true });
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
        selector: { sequence: 1, digest: '6'.repeat(64) },
        retainedBinding: '7'.repeat(64),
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
        const router = createBridgeRouter({
            enabled: true,
            store,
            pairings: new RedisBridgePairingStore(client),
            authMode: 'paired',
            configuredWorkerId: workerId,
            adminToken: 'fixture',
        });
        app.use(['/bridge', '/'], router);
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
            request: WorkspaceToolRequest = write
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
        const register = async (
            advertised: readonly WorkspaceToolRequest['operation'][] = operations,
            ownerScope = false,
        ) => {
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
                        ...(ownerScope ? { worktreeOwnerScope: true } : {}),
                        operations: advertised,
                        workspaces: [
                            {
                                id: write.workspaceId,
                                workspaceScopes: ['git_linked_worktree'],
                                operations: advertised,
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
            store,
            url,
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
    return {
        aof,
        redis,
        auth,
        intent,
        reservations,
        start,
        root,
        dir,
        identity: { privateKey: identity.privateKey, credential, expiresAt },
    };
}

export function settle(assignment: BridgeAssignment) {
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
            workspaceId: write.workspaceId,
            path: write.path,
            ...('operation' in assignment.request &&
            assignment.request.operation === 'read_file'
                ? {
                      operation: 'read_file',
                      content: write.content,
                      startLine: 1,
                      endLine: 1,
                      truncated: false,
                  }
                : { operation: 'write_file', created: true, bytesWritten: 7 }),
        },
    };
    return { path, ownership, cleanup, outcome };
}

export async function reconcileOutcome(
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
