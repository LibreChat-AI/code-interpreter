import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BridgeAssignment } from '../../../packages/code/src/protocol';
import { RedisRestoreReservations } from './restore-reservation';
import {
    ack,
    operations,
    paths,
    pid,
    queue,
    read,
    reconcileOutcome,
    settle,
    withFixture,
    write,
} from './restore-dispatch-fixture';

for (const [path, request] of paths) {
    test(`${path} ${request.operation}: restore wins before dispatch; neither queue publishes a lease`, async () =>
        withFixture(async ({ start, redis, intent, reservations }) => {
            const app = await start();
            try {
                await app.register();
                expect(await reservations.enroll(intent.checkout)).toBe(true);
                const id = randomUUID();
                if (path === 'durable')
                    expect((await app.send(id, request)).status).toBe(202);
                expect(await reservations.reserve(intent)).toBe('reserved');
                if (path === 'durable') {
                    await app.requests.reconcile();
                    expect(await app.requests.get(pid, id)).toMatchObject({
                        state: 'failed',
                        error: { code: 'ASSIGNMENT_FENCED' },
                    });
                    expect(await redis.exists(`codeapi:bridge:v1:assignment:${id}`)).toBe(0);
                } else {
                    expect((await app.send(undefined, request)).status).toBe(409);
                }
                expect(await redis.llen(queue)).toBe(0);
                expect(await app.lease()).toBeUndefined();
            } finally {
                app.close();
            }
        }));

    test(`${path} ${request.operation}: enqueue wins before lease; release needs exact acknowledged settlement and cleanup`, async () =>
        withFixture(async ({ start, redis, intent, reservations }) => {
            const app = await start();
            try {
                await app.register();
                expect(await reservations.enroll(intent.checkout)).toBe(true);
                const id = randomUUID();
                const pending = app.send(path === 'durable' ? id : undefined, request);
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
                expect(assignment?.request).toEqual(request);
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

test('untargeted reads never publish an assignment, even on an idle managed checkout', async () =>
    withFixture(async ({ start, redis, intent, reservations }) => {
        const app = await start();
        try {
            await app.register();
            expect(await reservations.enroll(intent.checkout)).toBe(true);
            const untargeted = { ...read, worktree: undefined };
            expect((await app.send(undefined, untargeted)).status).toBe(409);
            const id = randomUUID();
            expect((await app.send(id, untargeted)).status).toBe(202);
            await app.requests.reconcile();
            expect(await app.requests.get(pid, id)).toMatchObject({
                state: 'failed',
                error: { code: 'ASSIGNMENT_FENCED' },
            });
            expect(await redis.exists(`codeapi:bridge:v1:assignment:${id}`)).toBe(0);
            expect(await redis.llen(queue)).toBe(0);
            expect(await app.lease()).toBeUndefined();
            expect(await reservations.reserve(intent)).toBe('reserved');
        } finally {
            app.close();
        }
    }));

test('idle managed checkout fences attached commands even if the worker advertises them', async () =>
    withFixture(async ({ start, redis, intent, reservations }) => {
        const app = await start();
        const command = {
            protocolVersion: 1,
            operation: 'execute_command',
            workspaceId: write.workspaceId,
            worktree: write.worktree,
            command: 'printf fixture',
        } as const;
        try {
            await app.register([...operations, 'execute_command']);
            expect(await reservations.enroll(intent.checkout)).toBe(true);
            expect((await app.send(undefined, command)).status).toBe(409);
            const id = randomUUID();
            expect((await app.send(id, command)).status).toBe(202);
            await reconcileOutcome(app.requests, id, 'failed');
            expect(await app.requests.get(pid, id)).toMatchObject({
                state: 'failed',
                error: { code: 'ASSIGNMENT_FENCED' },
            });
            expect(await redis.llen(queue)).toBe(0);
            expect(await app.lease()).toBeUndefined();
            expect(await reservations.reserve(intent)).toBe('reserved');
        } finally {
            app.close();
        }
    }));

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
