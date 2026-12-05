import { expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';

import { ManagedCheckoutAdmission } from '../../../packages/code/src/managed-checkout';
import { WorkspaceRootAccess } from '../../../packages/code/src/root-access';
import { captureWorkspaceRootIdentity } from '../../../packages/code/src/root-identity';
import { BridgeWorker } from '../../../packages/code/src/worker';
import { workspaceIsolationKey } from '../../../packages/code/src/protocol';
import type { WorkspaceMutationQuarantine } from '../../../packages/code/src/worker';
import type { WorktreeRestoreIntent } from '../../../packages/code/src/worktree-restore';
import type {
    BridgeAssignment,
    WorkspaceReadFileRequest,
    WorkspaceToolRequest,
} from '../../../packages/code/src/protocol';
import { BridgeAdmissionQueue } from './admission';
import { RedisBridgePairingStore } from './pairing';
import { BridgeWorkspaceSlots } from './slots';
import { workspaceAdmissionId } from './store';
import type { RestoreReservation, VerifiedRestoreRunPermit } from './restore-reservation';
import { RedisRestoreReservations } from './restore-reservation';
import type { RedisBridgeStore, DurableWorkspaceAssignment } from './store';
import type { Fixture } from './restore-dispatch-fixture';
import {
    ack,
    incarnationId,
    operations,
    paths,
    pid,
    queue,
    read,
    reconcileOutcome,
    settle,
    withFixture,
    workerId,
    write,
} from './restore-dispatch-fixture';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function runPin(intent: RestoreReservation) {
    return {
        reservation: intent,
        evidence: {
            ...intent,
            workerId,
            checkout: { dev: intent.checkout.device, ino: intent.checkout.inode },
            target: {
                worktree: `restore-${intent.destination}`,
                lane: { dev: intent.checkout.device, ino: '246' },
                registration: { dev: intent.checkout.device, ino: '247' },
            },
        },
        bindingDigest: '8'.repeat(64),
    };
}

function darkDispatch(
    pin: ReturnType<typeof runPin>,
    run: VerifiedRestoreRunPermit['run'],
    credential: string,
    expires = Date.now() + 60_000,
    operation: WorkspaceReadFileRequest | typeof write = read,
) {
    const request = { ...operation, worktree: pin.evidence.target.worktree };
    const leaseToken = randomUUID();
    const assignment: DurableWorkspaceAssignment = {
        protocolVersion: 1,
        executionKind: 'workspace_tool',
        assignmentId: randomUUID(),
        generation: 1,
        workerId,
        incarnationId,
        workerIdentityId: pin.reservation.checkout.workerIdentityId,
        worktreeOwnerScope: pin.reservation.ownerScope,
        workspaceLeaseSlot: 0,
        workspaceFence: `native-workspace:${workspaceIsolationKey(request.workspaceId, undefined, request.worktree)}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        leaseToken,
        leaseTokenHash: hash(leaseToken),
        request,
    };
    // Fixture models the verifier output; no real grant producer or wire parser exists.
    const permit = { pin, run, credential, assignmentId: assignment.assignmentId,
        requestDigest: hash(JSON.stringify(request)), expires } as VerifiedRestoreRunPermit;
    const publish = async (store: RedisBridgeStore, exact = permit, work = assignment) => {
        const active = await store['dispatchableRegistration'](workerId);
        if (active == null) throw new Error('Expected ready paired worker');
        return store['enqueueForActiveIncarnation'](work, 60, active.readyToken, undefined, undefined, active.registration, exact);
    };
    const ownerRef = (ready: string) => hash(JSON.stringify([
        'librechat/restore-run-assignment/v1', hash(JSON.stringify({ ...assignment, restoredRun: true })), permit.requestDigest, credential, expires, ready,
    ]));
    const reserve = async (redis: Fixture['redis']) => {
        const { assignmentId, expiresAt } = assignment;
        const workspace = workspaceAdmissionId(request.workspaceId, undefined, request.worktree);
        const deadline = Date.parse(expiresAt);
        const admission = new BridgeAdmissionQueue(redis);
        expect(await admission.enter(workerId, assignmentId, deadline, workspace)).toBe(true);
        try {
            expect(await new BridgeWorkspaceSlots(redis).reserve({
                workerId, incarnationId, assignmentId, workspaceId: workspace,
                capacity: 2, expiresAtMs: deadline,
            })).toBe(assignment.workspaceLeaseSlot);
        } finally {
            await admission.leave(workerId, assignmentId);
        }
    };
    return { assignment, permit, publish, ownerRef, reserve };
}

// Redis itself drops the EVAL reply. The following ECHO proves the command
// ran on that socket; it does not forward the transition result to the caller.
async function dropTransitionReply(path: string, args: (string | number)[]) {
    const encode = (parts: (string | number)[]) =>
        `*${parts.length}\r\n` + parts.map(part => {
            const value = String(part);
            return `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
        }).join('');
    const socket = createConnection(path);
    socket.setTimeout(2000, () => socket.destroy(new Error('Lost-reply barrier timed out')));
    try {
        socket.end(encode(['CLIENT', 'REPLY', 'SKIP']) + encode(['EVAL', ...args]) + encode(['ECHO', 'after-eval']));
        const chunks: Buffer[] = [];
        for await (const chunk of socket) chunks.push(chunk);
        expect(Buffer.concat(chunks).toString()).toBe('$10\r\nafter-eval\r\n');
        throw new Error('Transition reply lost');
    } finally {
        socket.destroy();
    }
}

test('dark run seal before first publication denies the delayed exact permit after lost reply and AOF reopen', async () =>
    withFixture(async ({ aof, auth, intent, redis, reservations, start, root }) => {
        const pin = runPin(intent);
        const run = { serial: 42, grantDigest: '9'.repeat(64) };
        const wrongGrant = { ...run, grantDigest: 'a'.repeat(64) };
        const wrongPin = { ...pin, bindingDigest: 'b'.repeat(64) };
        const next = { serial: 43, grantDigest: 'c'.repeat(64) };
        const expires = Date.now() + 60_000;
        const decoy = join(root, write.path);
        await writeFile(decoy, 'unchanged');
        expect(await reservations.enroll(intent.checkout)).toBe(true);
        expect(await reservations.reserve(intent)).toBe('reserved');
        expect(await reservations.pinDarkRun(pin)).toBe(false);
        expect(await reservations.recordVerified(intent, pin.evidence)).toBe('recorded');
        expect(await reservations.sealDarkRun(pin, run)).toBe('unavailable');
        expect(await reservations.pinDarkRun(pin)).toBe(true);
        expect(await reservations.pinDarkRun(wrongPin)).toBe(false);
        expect(await reservations.probeDarkRun(pin, run, expires, auth)).toBe(true);
        expect(await reservations.probeDarkRun(pin, run, 1, auth)).toBe(false);
        expect(await reservations.sealDarkRun(pin, { ...run, serial: Number.MAX_SAFE_INTEGER + 1 })).toBe('unavailable');

        const lost = new RedisRestoreReservations({
            eval: (...args: unknown[]) => dropTransitionReply(aof.socket, args.map(String)),
        });
        expect(await redis.llen(queue)).toBe(0);
        await expect(lost.sealDarkRun(pin, run)).rejects.toThrow('Transition reply lost');
        await aof.stop('SIGKILL');
        const reopened = await aof.reopen();
        const current = new RedisRestoreReservations(reopened);
        // Test denial before retrying the seal; a retry cannot recreate the evidence.
        expect(await current.probeDarkRun(pin, run, expires, auth)).toBe(false);
        expect(await current.probeDarkRun(pin, { ...run, serial: 41 }, expires, auth)).toBe(false);
        expect(await current.probeDarkRun(pin, next, expires, auth)).toBe(true);
        expect(await current.sealDarkRun(pin, wrongGrant)).toBe('unavailable');
        expect(await current.sealDarkRun(wrongPin, run)).toBe('unavailable');
        expect(await current.has(intent)).toBe(true);
        expect(await current.claimWriter(intent.checkout)).toBeUndefined();

        const app = await start(reopened);
        try {
            await app.register();
            const delayed = darkDispatch(pin, run, auth.credentialId);
            await delayed.reserve(reopened);
            expect(await delayed.publish(app.store)).toBe(false);
            await new BridgeWorkspaceSlots(reopened).release(workerId, incarnationId, delayed.assignment.assignmentId);
            expect(await current.sealDarkRun(pin, run)).toBe('sealed-empty');
            expect(await current.pinDarkRun(pin)).toBe(false);
            const target = { ...write, worktree: pin.evidence.target.worktree };
            expect((await app.send(undefined, target)).status).toBe(409);
            const requestId = randomUUID();
            expect((await app.send(requestId, target)).status).toBe(202);
            await reconcileOutcome(app.requests, requestId, 'failed');
            expect(await app.requests.get(pid, requestId)).toMatchObject({ error: { code: 'ASSIGNMENT_FENCED' } });
            expect(await reopened.llen(queue)).toBe(0);
            expect(await reopened.exists(ack)).toBe(0);
            expect(await app.lease()).toBeUndefined();
            expect(await readFile(decoy, 'utf8')).toBe('unchanged');
            const successor = darkDispatch(pin, next, auth.credentialId);
            const active = await app.store['dispatchableRegistration'](workerId);
            if (active == null) throw new Error('Expected ready paired worker');
            await new RedisBridgePairingStore(reopened).revoke(workerId);
            expect(await app.store['enqueueForActiveIncarnation'](successor.assignment, 60, active.readyToken,
                undefined, undefined, active.registration, successor.permit)).toBe(false);
        } finally {
            app.close();
        }
        expect(await current.probeDarkRun(pin, next, expires, auth)).toBe(false);
        expect(await current.sealDarkRun(pin, next)).toBe('sealed-empty');
        expect(await current.sealDarkRun(pin, run)).toBe('unavailable');
        expect(await current.has(intent)).toBe(true);
    }));

test('dark enqueue winner survives a lost reply and blocks empty drain across exact retry and AOF reopen', async () =>
    withFixture(async ({ aof, auth, intent, redis, reservations, start }) => {
        const pin = runPin(intent);
        const run = { serial: 42, grantDigest: '9'.repeat(64) };
        const next = { serial: 43, grantDigest: 'a'.repeat(64) };
        const dark = darkDispatch(pin, run, auth.credentialId);
        const { publish, permit, assignment, ownerRef, reserve } = dark;
        const key = `codeapi:bridge:restore-reservations:v1:${workerId}`;
        const field = `run:v1:checkout:${intent.checkout.device}:${intent.checkout.inode}`;
        const owner = `${run.serial}:${run.grantDigest}`;
        let ref: string;
        const app = await start();
        try {
            await app.register();
            const active = await app.store['dispatchableRegistration'](workerId);
            if (!active?.readyToken) throw new Error('Expected ready paired worker');
            ref = ownerRef(active.readyToken);
            await reserve(redis);
            expect(await reservations.enroll(intent.checkout)).toBe(true);
            expect(await reservations.reserve(intent)).toBe('reserved');
            expect(await reservations.recordVerified(intent, pin.evidence)).toBe('recorded');
            expect(await publish(app.store)).toBe(false); // no pin
            expect(await reservations.pinDarkRun(pin)).toBe(true);
            expect(await publish(app.store, { ...permit, expires: 1 })).toBe(false);
            expect(await publish(app.store, { ...permit, pin: { ...pin, bindingDigest: 'b'.repeat(64) } })).toBe(false);
            expect(await publish(app.store, { ...permit, pin: { ...pin, evidence: {
                ...pin.evidence, target: { ...pin.evidence.target, registration: { ...pin.evidence.target.registration, ino: '999' } },
            } } })).toBe(false);
            expect(await publish(app.store, { ...permit, pin: { ...pin, reservation: { ...intent, checkout: {
                ...intent.checkout, pairingGeneration: intent.checkout.pairingGeneration + 1,
            } } } })).toBe(false);
            expect(await publish(app.store, permit, { ...assignment, request: { ...read, worktree: pin.evidence.target.worktree, path: 'different.txt' } })).toBe(false);
            const drop = spyOn(redis, 'eval').mockImplementationOnce((...args) => dropTransitionReply(aof.socket, args.map(String)));
            try {
                await expect(publish(app.store)).rejects.toThrow('Transition reply lost');
            } finally {
                drop.mockRestore();
            }
        } finally {
            app.close();
        }
        const pending = `${pin.bindingDigest}:0:intent:${owner}:${ref}`;
        const sealed = `${pin.bindingDigest}:${owner}:intent:${owner}:${ref}`;
        await aof.stop('SIGKILL');
        const reopened = await aof.reopen();
        const current = new RedisRestoreReservations(reopened);
        const resumed = await start(reopened);
        try {
            expect(await reopened.pttl(key)).toBe(-1);
            expect(await reopened.hget(key, field)).toBe(pending);
            // No retry (including an exact retry) can append another queue item.
            expect(await publish(resumed.store)).toBe(false);
            expect(await publish(resumed.store, permit, { ...assignment, generation: 2 })).toBe(false);
            expect(await darkDispatch(pin, next, auth.credentialId).publish(resumed.store)).toBe(false);
            expect(await current.sealDarkRun(pin, next)).toBe('unavailable');
            expect(await current.sealDarkRun(pin, { ...run, grantDigest: next.grantDigest })).toBe('unavailable');
            expect(await publish(resumed.store)).toBe(false); // wrong seal did not fence it
            expect(await reopened.hget(key, field)).toBe(pending);
            expect(await current.sealDarkRun(pin, run)).toBe('unavailable');
            expect(await current.sealDarkRun(pin, run)).toBe('unavailable');
            expect(await publish(resumed.store)).toBe(false); // exact seal fenced retries, not drained
            expect(await reopened.hget(key, field)).toBe(sealed);
            expect(await reopened.lrange(queue, 0, -1)).toEqual([assignment.assignmentId]);
            expect(await reopened.exists(ack, `codeapi:bridge:v1:assignment:${assignment.assignmentId}`)).toBe(1);
            expect(await current.has(intent)).toBe(true);
        } finally {
            resumed.close();
        }
        await aof.stop('SIGKILL');
        const afterSeal = await aof.reopen();
        expect(await afterSeal.hget(key, field)).toBe(sealed);
        expect(await new RedisRestoreReservations(afterSeal).sealDarkRun(pin, run)).toBe('unavailable');
    }));

for (const [label, request] of [
    ['write', write],
    ['instruction read', { ...read, path: 'AGENTS.md', instructionSha256: 'f'.repeat(64) }],
] as const) {
    test(`restored ${label} cannot publish or start`, async () =>
        withFixture(async ({ auth, intent, redis, reservations, start, root }) => {
            const pin = runPin(intent);
            const run = { serial: 42, grantDigest: '9'.repeat(64) };
            const { assignment, permit, publish, reserve } = darkDispatch(pin, run, auth.credentialId, undefined, request);
            const app = await start();
            try {
                await app.register();
                expect(await reservations.enroll(intent.checkout)).toBe(true);
                expect(await reservations.reserve(intent)).toBe('reserved');
                expect(await reservations.recordVerified(intent, pin.evidence)).toBe('recorded');
                expect(await reservations.pinDarkRun(pin)).toBe(true);
                await reserve(redis);
                const gate = `codeapi:bridge:restore-reservations:v1:${workerId}`;
                const key = `codeapi:bridge:v1:assignment:${assignment.assignmentId}`;
                const receipt = `${key}:workspace-fence-owner`;
                const fence = `codeapi:bridge:v1:worker:${workerId}:workspace:${hash(assignment.workspaceFence!)}:quarantined`;
                const pinned = await redis.hgetall(gate);
                expect(await publish(app.store)).toBe(false);
                expect(await redis.hgetall(gate)).toEqual(pinned);
                expect(await redis.exists(key, `${key}:deadline`, receipt, queue, fence, `${fence}:epoch`)).toBe(0);

                // Seed an otherwise exact, ACKable lease through the real Redis
                // publication transaction, bypassing only the restored allowlist.
                const restored = app.store as unknown as { isRestoredRead(request: WorkspaceToolRequest): boolean };
                const allow = spyOn(restored, 'isRestoredRead').mockReturnValueOnce(true);
                try {
                    expect(await publish(app.store)).toBe(true);
                } finally {
                    allow.mockRestore();
                }
                const lease = (await app.lease())!;
                expect(lease.assignmentId).toBe(assignment.assignmentId);
                const { path, ownership } = settle(lease);
                expect((await app.workerPost(`${path}/ack`, ownership)).status).toBe(200);
                const held = await redis.hgetall(gate);
                const stored = await redis.get(key);
                const acked = await redis.hgetall(receipt);
                expect(held[`run:v1:checkout:${intent.checkout.device}:${intent.checkout.inode}`]).toContain(':intent:');
                expect(acked.restoreWriterAcked).toBe('1');
                const checkout = await captureWorkspaceRootIdentity(root);
                expect(await app.store['startManagedWorkspaceOperation'](checkout, lease, undefined, permit)).toBe(false);
                expect(await redis.hgetall(gate)).toEqual(held);
                expect(await redis.get(key)).toBe(stored);
                expect(await redis.hgetall(receipt)).toEqual(acked);
                expect(await redis.get(ack)).toBe(assignment.assignmentId);
                expect(await redis.get(fence)).toBe(assignment.assignmentId);
                expect(await redis.lrange(queue, 0, -1)).toEqual([]);
            } finally {
                app.close();
            }
        }));
}

for (const scenario of ['exact', 'expired', 'sealed', 'ready-replaced'] as const) {
    test(`ordinary managed start checks the restored run slot (${scenario})`, async () =>
        withFixture(async ({ aof, auth, intent, redis, reservations, start, root }) => {
            const pin = runPin(intent);
            const run = { serial: 42, grantDigest: '9'.repeat(64) };
            const dark = darkDispatch(pin, run, auth.credentialId,
                Date.now() + (scenario === 'expired' ? 1_500 : 60_000));
            const { assignment, permit, publish, reserve } = dark;
            const app = await start();
            try {
                await app.register();
                expect(await reservations.enroll(intent.checkout)).toBe(true);
                expect(await reservations.reserve(intent)).toBe('reserved');
                expect(await reservations.recordVerified(intent, pin.evidence)).toBe('recorded');
                expect(await reservations.pinDarkRun(pin)).toBe(true);
                await reserve(redis);
                expect(await publish(app.store)).toBe(true);
                expect(await redis.lrange(queue, 0, -1)).toEqual([assignment.assignmentId]);
                const key = `codeapi:bridge:v1:assignment:${assignment.assignmentId}`;
                const receipt = `${key}:workspace-fence-owner`;
                const workerKey = `codeapi:bridge:v1:worker:${workerId}`;
                const lease = (await app.lease())!;
                expect(lease.assignmentId).toBe(assignment.assignmentId);
                const checkout = await captureWorkspaceRootIdentity(root);
                const begin = (exact = permit, work = lease) => app.store['startManagedWorkspaceOperation'](checkout, work, undefined, exact);
                const slot = `run:v1:checkout:${intent.checkout.device}:${intent.checkout.inode}`;
                const gate = `codeapi:bridge:restore-reservations:v1:${workerId}`;
                expect(await begin()).toBe(false); // claimed, not ACKed
                const { path, ownership } = settle(lease);
                expect((await app.workerPost(`${path}/ack`, ownership)).status).toBe(200);
                expect(await redis.hget(receipt, 'restoreWriterAcked')).toBe('1');
                expect(await app.store.beginManagedWorkspaceWrite(checkout, lease)).toBe(false); // no permit
                expect(await begin({ ...permit, expires: permit.expires + 60_000 })).toBe(false);
                expect(await begin({ ...permit, run: { ...run, grantDigest: 'a'.repeat(64) } })).toBe(false);
                expect(await begin({ ...permit, pin: { ...pin, evidence: { ...pin.evidence, target: {
                    ...pin.evidence.target, registration: { ...pin.evidence.target.registration, ino: '999' },
                } } } })).toBe(false);
                expect(await begin(permit, { ...lease, leaseToken: randomUUID() })).toBe(false);
                expect(await redis.hget(receipt, 'restoreWriterAcked')).toBe('1');
                if (scenario === 'expired') await Bun.sleep(Math.max(0, permit.expires - Date.now() + 20));
                if (scenario === 'ready-replaced') {
                    const previous = await redis.get(`${workerKey}:ready`);
                    // The harness preserves the old lease while replacing its readiness generation.
                    await redis.incr(`${workerKey}:registration-generation`);
                    await app.register();
                    expect(await redis.get(`${workerKey}:ready`)).not.toBe(previous);
                    expect((await app.store['dispatchableRegistration'](workerId))?.readyToken).toBeTruthy();
                }
                if (scenario !== 'exact') {
                    if (scenario === 'sealed') {
                        // Seal after the assignment/readiness reads, just before
                        // the start CAS commits. An earlier probe cannot authorize it.
                        const evaluate = redis.eval.bind(redis);
                        const barrier = spyOn(redis, 'eval').mockImplementationOnce(async (...args) => {
                            expect(String(args[0])).toContain("restoreRun('start'");
                            expect(await reservations.sealDarkRun(pin, run)).toBe('unavailable');
                            return evaluate(String(args[0]), Number(args[1]), ...args.slice(2).map(String));
                        });
                        try {
                            expect(await begin()).toBe(false);
                        } finally {
                            barrier.mockRestore();
                        }
                    } else {
                        expect(await begin()).toBe(false);
                    }
                    expect(await redis.hget(receipt, 'restoreWriterAcked')).toBe('1');
                    expect(await redis.hget(gate, slot)).toContain(':intent:');
                    return;
                }
                const parent = `${workerKey}:workspace:${hash(`native-workspace:${write.workspaceId}`)}:quarantined`;
                await redis.set(parent, 'quarantined:source');
                expect(await begin()).toBe(false);
                expect(await redis.get(parent)).toBe('quarantined:source');
                await redis.del(parent);
                // A lost successful start must not be retried even if the ACK
                // key is replayed. The slot is positive start, not drain proof.
                const drop = spyOn(redis, 'eval').mockImplementationOnce((...args) => dropTransitionReply(aof.socket, args.map(String)));
                try {
                    await expect(begin()).rejects.toThrow('Transition reply lost');
                } finally {
                    drop.mockRestore();
                }
                expect(await redis.hget(receipt, 'restoreWriterAcked')).toBe('started');
                expect(await redis.hget(gate, slot)).toContain(':started:');
                expect((await app.workerPost(`${path}/ack`, ownership)).status).toBe(200);
                expect(await begin()).toBe(false);
                // Even restoring the ephemeral ACK phase does not rearm the durable slot.
                await redis.hset(receipt, 'restoreWriterAcked', '1');
                expect(await begin()).toBe(false);
                expect(await publish(app.store)).toBe(false);
                await redis.del(receipt, key, ack);
                expect(await reservations.sealDarkRun(pin, run)).toBe('unavailable');
                expect(await redis.hget(gate, slot)).toContain(`:${run.serial}:${run.grantDigest}:started:`);
                await aof.stop('SIGKILL');
                const reopened = await aof.reopen();
                expect(await reopened.hget(gate, slot)).toContain(`:${run.serial}:${run.grantDigest}:started:`);
                expect(await new RedisRestoreReservations(reopened).sealDarkRun(pin, run)).toBe('unavailable');
            } finally {
                app.close();
            }
        }));
}

function barrier() {
    let release!: () => void;
    const wait = new Promise<void>(resolve => {
        release = resolve;
    });
    return { wait, release };
}

async function physicalFixture(fixture: Fixture) {
    const { root, dir, intent } = fixture;
    const app = await fixture.start();
    try {
        const git = (...args: string[]) =>
            execFileSync(
                '/usr/bin/git',
                ['-c', 'core.hooksPath=/dev/null', ...args],
                {
                    cwd: root,
                    timeout: 5000,
                    env: {
                        PATH: '/usr/bin:/bin',
                        GIT_CONFIG_GLOBAL: '/dev/null',
                        GIT_CONFIG_NOSYSTEM: '1',
                    },
                }
            );
        git('init', '-q');
        git(
            '-c',
            'user.name=Fixture',
            '-c',
            'user.email=fixture@example.invalid',
            'commit',
            '-qm',
            'initial',
            '--allow-empty'
        );
        git('worktree', 'add', '-qd', `.worktrees/${write.worktree}`, 'HEAD');
        const other = join(dir, 'other');
        await mkdir(other);
        await writeFile(join(other, 'independent.txt'), 'unrelated');
        const checkout = await captureWorkspaceRootIdentity(root);
        const common = await captureWorkspaceRootIdentity(join(root, '.git'));
        const lane = await captureWorkspaceRootIdentity(
            join(root, '.worktrees', write.worktree)
        );
        const registration = await captureWorkspaceRootIdentity(
            join(common.path, 'worktrees', write.worktree)
        );
        const roots = [
            { id: write.workspaceId, root, identity: checkout, writable: true },
            {
                id: 'other',
                root: other,
                identity: await captureWorkspaceRootIdentity(other),
            },
        ];
        const create = (
            begin: Parameters<
                typeof ManagedCheckoutAdmission.create
            >[0]['begin']
        ) =>
            ManagedCheckoutAdmission.create({
                workerId,
                workspaceId: write.workspaceId,
                roots,
                common,
                source: { name: write.worktree, lane, registration },
                begin,
            });
        // Test seam at the existing worker guard port. Real writes and Redis are
        // exercised here; durable guard/journal storage uses the opted-in live test.
        let guardReads = 0;
        const guard = (): WorkspaceMutationQuarantine => {
            let owner: string | undefined;
            return {
                async assertAvailable() {
                    guardReads++;
                    expect(owner).toBeUndefined();
                },
                async arm(_reason, id) {
                    expect(owner).toBeUndefined();
                    owner = id;
                },
                async clear(id) {
                    expect(owner).toBe(id);
                    owner = undefined;
                },
                async quarantine(_reason, _cause, id) {
                    expect(owner).toBe(id);
                },
            };
        };
        const makeWorker = (
            admission: ManagedCheckoutAdmission,
            url = app.url,
            fetchImpl?: typeof fetch
        ) => {
            const laneGuard = guard();
            return new BridgeWorker({
                codeApiUrl: url,
                identity: fixture.identity,
                workerId,
                incarnationId,
                managedCheckout: admission,
                workspaceTools: admission.tools,
                leaseWaitMs: 1000,
                fetchImpl,
                capabilities: {
                    sandboxProfile: 'native-srt',
                    statefulWorkspace: false,
                    runtimes: ['bash'],
                    requiresReadyConfirmation: true,
                    workspaceLeaseSlots: 2,
                    workspaceTools: admission.tools.capabilities,
                },
                workspaceQuarantines: new Map(
                    roots.map(({ id }) => [id, guard()])
                ),
                linkedWorktreeQuarantineResolver: () => laneGuard,
            });
        };
        const restore: WorktreeRestoreIntent = {
            operation: 'restore',
            workspaceId: write.workspaceId,
            sourceName: write.worktree,
            sourceId: intent.sourceIncarnation,
            quarantine: intent.sourceGuard,
            selector: intent.selector,
            source: {
                checkout,
                common,
                lane,
                registration,
                ownerScope: intent.ownerScope,
            },
        };
        return {
            app,
            create,
            makeWorker,
            restore,
            file: join(lane.path, write.path),
            addLane: async (name: string) => {
                git('worktree', 'add', '-qd', `.worktrees/${name}`, 'HEAD');
                return {
                    lane: await captureWorkspaceRootIdentity(join(root, '.worktrees', name)),
                    registration: await captureWorkspaceRootIdentity(join(common.path, 'worktrees', name)),
                };
            },
            guardReads: () => guardReads,
            roots,
        };
    } catch (error) {
        app.close();
        throw error;
    }
}

for (const sealFirst of [true, false]) {
    test(`native restored read and paired cleanup do not prove drain (seal first: ${sealFirst})`, async () =>
        withFixture(async fixture => {
            const { aof, auth, intent, redis, reservations, start } = fixture;
            const { app, create, addLane } = await physicalFixture(fixture);
            const entered = barrier();
            const resume = barrier();
            let reading: ReturnType<ManagedCheckoutAdmission['readRestored']> | undefined;
            try {
                const pin = runPin(intent);
                const target = pin.evidence.target;
                const { lane, registration } = await addLane(target.worktree);
                target.lane = { dev: lane.dev, ino: lane.ino };
                target.registration = { dev: registration.dev, ino: registration.ino };
                await writeFile(join(lane.path, read.path), write.content);
                const run = { serial: 42, grantDigest: '9'.repeat(64) };
                const dark = darkDispatch(pin, run, auth.credentialId);
                const admission = await create(async () => false);
                await app.register([...operations, 'create_worktree'], true);
                expect(await reservations.enroll(intent.checkout)).toBe(true);
                expect(await reservations.reserve(intent)).toBe('reserved');
                expect(await reservations.recordVerified(intent, pin.evidence)).toBe('recorded');
                expect(await reservations.pinDarkRun(pin)).toBe(true);
                await dark.reserve(redis);
                expect(await dark.publish(app.store)).toBe(true);
                const ready = await redis.get(`codeapi:bridge:v1:worker:${workerId}:ready`);
                if (ready == null) throw new Error('Expected ready worker');
                const lease = (await app.lease())!;
                expect(lease).toMatchObject({
                    workerId,
                    executionKind: 'workspace_tool',
                    worktreeOwnerScope: pin.evidence.ownerScope,
                    request: { ...read, worktree: target.worktree },
                });
                const { path, ownership, outcome, cleanup } = settle(lease);
                expect((await app.workerPost(`${path}/ack`, ownership)).status).toBe(200);
                const gate = `codeapi:bridge:restore-reservations:v1:${workerId}`;
                const slot = `run:v1:checkout:${intent.checkout.device}:${intent.checkout.inode}`;
                const exact = `${run.serial}:${run.grantDigest}:${dark.ownerRef(ready)}`;
                const fence = app.store['restoredReadFence'](dark.permit);
                const closed: object[] = [];
                const observe = (assignment: Readonly<BridgeAssignment>, evidence: typeof fence.evidence) =>
                    closed.push({ assignment, evidence });
                if (sealFirst) {
                    expect(await reservations.sealDarkRun(pin, run)).toBe('unavailable');
                    await expect(admission.readRestored(lease, fence, undefined, observe)).rejects.toMatchObject({
                        code: 'MANAGED_CHECKOUT_UNAVAILABLE',
                    });
                    expect(closed).toEqual([]);
                    expect(await redis.hget(gate, slot)).toBe(`${pin.bindingDigest}:${run.serial}:${run.grantDigest}:intent:${exact}`);
                    return;
                }
                reading = admission.readRestored(lease, {
                    ...fence,
                    async start(...args) {
                        const started = await fence.start(...args);
                        if (!started) throw new Error('Expected native start');
                        entered.release();
                        await resume.wait;
                        return started;
                    },
                }, undefined, observe);
                await Promise.race([entered.wait, reading.then(() => { throw new Error('Read exited before barrier'); })]);
                expect(await reservations.sealDarkRun(pin, run)).toBe('unavailable');
                const sealed = `${pin.bindingDigest}:${run.serial}:${run.grantDigest}:started:${exact}`;
                expect(await redis.hget(gate, slot)).toBe(sealed);
                expect(closed).toEqual([]);
                const parent = `codeapi:bridge:v1:worker:${workerId}:workspace:${hash(`native-workspace:${write.workspaceId}`)}:quarantined`;
                await redis.set(parent, 'quarantined:source');
                resume.release();
                const result = await reading;
                expect(result).toMatchObject({ operation: 'read_file', content: write.content });
                expect(closed).toEqual([{ assignment: lease, evidence: pin.evidence }]);
                expect((await app.workerPost(`${path}/settle`, { ...outcome, result })).status).toBe(200);
                expect((await app.workerPost(`${path}/workspace-cleanup`, { ...cleanup, leaseToken: randomUUID() })).status).toBe(409);
                const evaluate = redis.eval.bind(redis);
                let lost = false;
                const drop = spyOn(redis, 'eval').mockImplementation(async (...args) => {
                    if (!lost && String(args[0]).includes("redis.call('HSET', KEYS[1], 'localCleanup', '1')")) {
                        lost = true;
                        return dropTransitionReply(aof.socket, args.map(String));
                    }
                    return evaluate(String(args[0]), Number(args[1]), ...args.slice(2).map(String));
                });
                try {
                    expect((await app.workerPost(`${path}/workspace-cleanup`, cleanup)).status).toBe(500);
                } finally {
                    drop.mockRestore();
                }
                expect(lost).toBe(true);
                const receipt = `codeapi:bridge:v1:assignment:${lease.assignmentId}:workspace-fence-owner`;
                expect(await redis.hget(receipt, 'localCleanup')).toBe('1');
                expect(await redis.hget(gate, slot)).toBe(sealed);
                await aof.stop('SIGKILL');
                const reopened = await aof.reopen();
                expect(await reopened.hget(receipt, 'localCleanup')).toBe('1');
                expect(await reopened.hget(gate, slot)).toBe(sealed);
                expect(await reopened.get(parent)).toBe('quarantined:source');
                expect(await new RedisRestoreReservations(reopened).sealDarkRun(pin, run)).toBe('unavailable');
                const restarted = await start(reopened);
                try {
                    expect((await restarted.workerPost(`${path}/workspace-cleanup`, cleanup)).status).toBe(200);
                    expect(await reopened.hget(gate, slot)).toBe(sealed);
                    expect(await reopened.get(parent)).toBe('quarantined:source');
                    const laneFence = `codeapi:bridge:v1:worker:${workerId}:workspace:${hash(dark.assignment.workspaceFence!)}:quarantined`;
                    await reopened.set(laneFence, 'quarantined:inspection');
                    expect((await restarted.workerPost(`${path}/workspace-cleanup`, cleanup)).status).toBe(409);
                    expect(await reopened.get(laneFence)).toBe('quarantined:inspection');
                    expect(await reopened.hget(gate, slot)).toBe(sealed);
                } finally {
                    restarted.close();
                }
            } finally {
                resume.release();
                await reading?.catch(() => {});
                app.close();
            }
        }));
}

test('only the exact sealed native close plus paired terminal receipt drains, even with a lost reply', async () =>
    withFixture(async fixture => {
        const { aof, auth, intent, redis, reservations } = fixture;
        const { app, create, addLane } = await physicalFixture(fixture);
        const entered = barrier();
        const resume = barrier();
        let reading: ReturnType<ManagedCheckoutAdmission['readRestored']> | undefined;
        try {
            const pin = runPin(intent);
            const target = pin.evidence.target;
            const { lane, registration } = await addLane(target.worktree);
            target.lane = { dev: lane.dev, ino: lane.ino };
            target.registration = { dev: registration.dev, ino: registration.ino };
            await writeFile(join(lane.path, read.path), write.content);
            const run = { serial: 42, grantDigest: '9'.repeat(64) };
            const dark = darkDispatch(pin, run, auth.credentialId);
            const admission = await create(async () => false);
            await app.register([...operations, 'create_worktree'], true);
            expect(await reservations.enroll(intent.checkout)).toBe(true);
            expect(await reservations.reserve(intent)).toBe('reserved');
            expect(await reservations.recordVerified(intent, pin.evidence)).toBe('recorded');
            expect(await reservations.pinDarkRun(pin)).toBe(true);
            await dark.reserve(redis);
            expect(await dark.publish(app.store)).toBe(true);
            const lease = (await app.lease())!;
            const { path, ownership, outcome, cleanup } = settle(lease);
            expect((await app.workerPost(`${path}/ack`, ownership)).status).toBe(200);
            const store = app.store;
            const exact = { ...dark.assignment, restoredRun: true } as const;
            const port = store['restoredReadDrain'](admission, dark.permit);
            const close = WorkspaceRootAccess.prototype.close;
            const hold = spyOn(WorkspaceRootAccess.prototype, 'close').mockImplementation(async function (this: WorkspaceRootAccess) {
                if (this.path === lane.path) {
                    expect(this.handle.fd).toBeGreaterThanOrEqual(0);
                    entered.release();
                    await resume.wait;
                }
                await close.call(this);
            });
            const receipt = `codeapi:bridge:v1:assignment:${lease.assignmentId}:workspace-fence-owner`;
            const gate = `codeapi:bridge:restore-reservations:v1:${workerId}`;
            const slot = `run:v1:checkout:${intent.checkout.device}:${intent.checkout.inode}`;
            const checkout = `checkout:${intent.checkout.device}:${intent.checkout.inode}`;
            const source = `codeapi:bridge:v1:worker:${workerId}:workspace:${hash(`native-workspace:${write.workspaceId}`)}:quarantined`;
            const fence = `codeapi:bridge:v1:worker:${workerId}:workspace:${hash(dark.assignment.workspaceFence!)}:quarantined`;
            let sealed: string | null;
            try {
                reading = port.read(lease);
                await Promise.race([entered.wait, reading.then(() => { throw new Error('Read exited before barrier'); })]);
                // Even a fully committed, signed terminal report cannot substitute for local close.
                expect((await app.workerPost(`${path}/settle`, outcome)).status).toBe(200);
                const committed = await store['waitForSettlement'](exact, Date.now() + 5000, new AbortController().signal);
                await store['commitPendingWorkspace'](exact, committed);
                expect((await app.workerPost(`${path}/workspace-cleanup`, cleanup)).status).toBe(200);
                expect(await redis.hmget(receipt, 'restoreWriterClosed', 'restoreCleanupCredential')).toEqual(['1', auth.credentialId]);
                expect(await reservations.sealDarkRun(pin, run)).toBe('unavailable');
                sealed = await redis.hget(gate, slot);
                expect(sealed).toContain(':started:');
                expect(await port.drain()).toBe(false);
                expect(await redis.hget(gate, slot)).toBe(sealed);
            } finally {
                resume.release();
                hold.mockRestore();
            }
            expect(await reading).toMatchObject(outcome.result);
            await expect(port.read(lease)).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
            const assignment = await redis.hget(receipt, 'restoreWriterAssignment');
            expect(assignment).toMatch(/^[a-f0-9]{40}$/);
            await redis.hset(receipt, 'restoreWriterAssignment', '0'.repeat(40));
            expect(await port.drain()).toBe(false);
            await redis.hset(receipt, 'restoreWriterAssignment', assignment!);
            await redis.hset(receipt, 'restoreCleanupCredential', '0'.repeat(64));
            expect(await port.drain()).toBe(false);
            await redis.hset(receipt, 'restoreCleanupCredential', auth.credentialId);
            await redis.hdel(receipt, 'restoreWriterClosed');
            expect(await port.drain()).toBe(false);
            await redis.hset(receipt, 'restoreWriterClosed', '1');
            await redis.set(fence, 'quarantined:inspection');
            expect(await port.drain()).toBe(false);
            expect(await redis.get(fence)).toBe('quarantined:inspection');
            expect(await redis.hget(gate, slot)).toBe(sealed!);
            await redis.del(fence); // Remove only the synthetic fixture hold.
            await redis.set(source, 'quarantined:source');
            const held = await redis.hget(gate, checkout);
            expect(held).toContain(':restore:');
            expect(await reservations.claimWriter(intent.checkout)).toBeUndefined();
            const drop = spyOn(redis, 'eval').mockImplementationOnce((...args) => dropTransitionReply(aof.socket, args.map(String)));
            try {
                await expect(port.drain()).rejects.toThrow('Transition reply lost');
            } finally {
                drop.mockRestore();
            }
            await aof.stop('SIGKILL');
            const reopened = await aof.reopen();
            expect(await reopened.hget(gate, slot)).toBe(`${pin.bindingDigest}:${run.serial}:${run.grantDigest}`);
            expect(await reopened.hget(gate, checkout)).toBe(held);
            expect(await reopened.get(source)).toBe('quarantined:source');
            const recovered = new RedisRestoreReservations(reopened);
            expect(await recovered.sealDarkRun(pin, run)).toBe('sealed-empty');
            expect(await recovered.claimWriter(intent.checkout)).toBeUndefined();
            await redis.connect(); // Replay the same in-process observer against the reopened AOF.
            try {
                expect(await port.drain()).toBe(false);
                expect(await recovered.sealDarkRun(pin, { serial: 43, grantDigest: 'a'.repeat(64) })).toBe('sealed-empty');
                expect(await port.drain()).toBe(false);
                expect(await recovered.sealDarkRun(pin, run)).toBe('unavailable');
            } finally {
                redis.disconnect();
            }
        } finally {
            resume.release();
            await reading?.catch(() => {});
            app.close();
        }
    }));

for (const [path, request] of paths) {
    const queued = path === 'durable';
    test(`${path} ${request.operation}: exact managed operation runs once; restore and replay lose`, async () =>
        withFixture(async fixture => {
            const { intent, reservations } = fixture;
            const { app, create, makeWorker, restore, file } =
                await physicalFixture(fixture);
            const entered = barrier();
            const drain = barrier();
            let execution: Promise<void> | undefined;
            try {
                const admission = await create(async (root, exact, signal) => {
                    const acquired = await app.store.beginManagedWorkspaceWrite(
                        root,
                        exact,
                        signal
                    );
                    if (acquired) {
                        entered.release();
                        await drain.wait;
                    }
                    return acquired;
                });
                const worker = makeWorker(admission);
                await worker.register();
                expect(await reservations.enroll(intent.checkout)).toBe(true);
                const id = randomUUID();
                const reading = request.operation === 'read_file';
                if (reading) {
                    await writeFile(
                        join(restore.source.checkout.path, read.path),
                        'checkout decoy'
                    );
                    await writeFile(file, 'lane content');
                }
                const pending = app.send(queued ? id : undefined, request);
                if (queued) {
                    expect((await pending).status).toBe(202);
                    await app.requests.reconcile();
                }
                const lease = await worker.lease(undefined, 0);
                expect(lease).toBeDefined();
                const wrong = {
                    ...lease!,
                    request: reading
                        ? { ...read, startLine: 2 }
                        : { ...write, path: 'different' },
                };
                await expect(worker.executeAndSettle(wrong)).rejects.toThrow(
                    'admission unavailable'
                );
                await expect(
                    worker.executeAndSettle({
                        ...lease!,
                        request: reading ? write : read,
                    })
                ).rejects.toThrow('admission unavailable');
                await expect(admission.tools.execute(request)).rejects.toThrow(
                    'admission unavailable'
                );
                execution = worker.executeAndSettle(lease!);
                await Promise.race([entered.wait, execution]);
                await expect(worker.executeAndSettle(lease!)).rejects.toThrow(
                    'admission unavailable'
                );
                await expect(
                    admission.withRestore(restore, async () => {
                        throw new Error('must not start');
                    })
                ).rejects.toThrow('admission unavailable');
                expect(await reservations.reserve(intent)).toBe('unavailable');
                if (!reading) {
                    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
                }
                drain.release();
                await execution;
                let result;
                if (queued) {
                    await reconcileOutcome(app.requests, id);
                    result = (await app.requests.get(pid, id))?.result;
                } else {
                    const response = await pending;
                    expect(response.status).toBe(200);
                    result = await response.json();
                }
                if (reading) {
                    expect(result).toMatchObject({
                        operation: 'read_file',
                        workspaceId: read.workspaceId,
                        path: read.path,
                        content: 'lane content',
                    });
                }
                expect(await readFile(file, 'utf8')).toBe(
                    reading ? 'lane content' : write.content
                );
                await expect(worker.executeAndSettle(lease!)).rejects.toThrow(
                    'admission unavailable'
                );
                expect(
                    await admission.withRestore(restore, () =>
                        reservations.reserve(intent)
                    )
                ).toBe('reserved');
            } finally {
                drain.release();
                await execution?.catch(() => undefined);
                app.close();
            }
        }));
}

test('an acknowledged managed lease with an expired Redis deadline cannot start or release the checkout', async () =>
    withFixture(async fixture => {
        const { intent, redis, reservations } = fixture;
        const { app, create, makeWorker, guardReads, file } =
            await physicalFixture(fixture);
        try {
            let attempts = 0;
            const admission = await create((root, exact, signal) => {
                attempts++;
                return app.store.beginManagedWorkspaceWrite(root, exact, signal);
            });
            const worker = makeWorker(admission);
            await worker.register();
            expect(await reservations.enroll(intent.checkout)).toBe(true);
            const id = randomUUID();
            expect((await app.send(id)).status).toBe(202);
            await app.requests.reconcile();
            const lease = await worker.lease(undefined, 0);
            expect(lease).toBeDefined();
            // Model a server-side expiry while the worker still holds the exact ACKed lease.
            const deadline = `codeapi:bridge:v1:assignment:${lease!.assignmentId}:deadline`;
            expect(await redis.pexpire(deadline, 0)).toBe(1);
            await expect(worker.executeAndSettle(lease!)).rejects.toThrow(
                'admission unavailable'
            );
            expect(attempts).toBe(1);
            expect(guardReads()).toBe(0);
            await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
            expect(await reservations.reserve(intent)).toBe('unavailable');
        } finally {
            app.close();
        }
    }));

test('a start reply after the local lease budget leaves the managed write fenced and unexecuted', async () =>
    withFixture(async fixture => {
        const { intent, reservations } = fixture;
        const { app, create, makeWorker, file, guardReads } =
            await physicalFixture(fixture);
        try {
            let starts = 0;
            const admission = await create(async (root, exact, signal) => {
                const acquired = await app.store.beginManagedWorkspaceWrite(root, exact, signal);
                if (acquired) {
                    starts++;
                    await Bun.sleep(300);
                }
                return acquired;
            });
            const worker = makeWorker(admission);
            await worker.register();
            expect(await reservations.enroll(intent.checkout)).toBe(true);
            expect((await app.send(randomUUID())).status).toBe(202);
            await app.requests.reconcile();
            const lease = await worker.lease(undefined, 0);
            expect(lease?.remainingMs).toBeGreaterThan(250);
            await expect(worker.executeAndSettle({ ...lease!, remainingMs: 250 })).rejects.toThrow(
                'Managed assignment admission expired'
            );
            expect(starts).toBe(1);
            expect(guardReads()).toBe(0);
            await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
            await expect(worker.executeAndSettle(lease!)).rejects.toThrow('admission unavailable');
            expect(await reservations.reserve(intent)).toBe('unavailable');
        } finally {
            app.close();
        }
    }));

test('lost start reply and Redis process loss never replay the write or free restore', async () =>
    withFixture(async fixture => {
        const { aof, intent, reservations } = fixture;
        const { app, create, makeWorker, file, restore } =
            await physicalFixture(fixture);
        let lease: BridgeAssignment | undefined;
        try {
            const admission = await create(async (root, exact) => {
                expect(
                    await app.store.beginManagedWorkspaceWrite(root, exact)
                ).toBe(true);
                throw new Error('fixture: lost start reply');
            });
            const worker = makeWorker(admission);
            await worker.register();
            expect(await reservations.enroll(intent.checkout)).toBe(true);
            const id = randomUUID();
            expect((await app.send(id)).status).toBe(202);
            await app.requests.reconcile();
            lease = await worker.lease(undefined, 0);
            expect(lease).toBeDefined();
            await expect(worker.executeAndSettle(lease!)).rejects.toThrow(
                'admission unavailable'
            );
            await expect(readFile(file)).rejects.toMatchObject({
                code: 'ENOENT',
            });
        } finally {
            app.close();
        }
        await aof.stop('SIGKILL');
        const redis = await aof.reopen();
        const current = await fixture.start(redis);
        try {
            const recovered = await create(
                current.store.beginManagedWorkspaceWrite.bind(current.store)
            );
            const observed: string[] = [];
            const transport: typeof fetch = Object.assign(
                async (...args: Parameters<typeof fetch>) => {
                    const response = await fetch(...args);
                    const url = String(args[0]);
                    observed.push(new URL(url).pathname.split('/').at(-1)!);
                    if (url.endsWith('/ack'))
                        throw new Error('fixture: lost repeated ACK');
                    return response;
                },
                { preconnect: fetch.preconnect }
            );
            const worker = makeWorker(recovered, current.url, transport);
            await worker.register();
            await expect(worker.lease(undefined, 0)).rejects.toThrow(
                'lost repeated ACK'
            );
            expect(observed).toContain('ack');
            expect(observed).not.toContain('settle');
            expect(observed).not.toContain('workspace-cleanup');
            await expect(worker.executeAndSettle(lease!)).rejects.toThrow(
                'admission unavailable'
            );
            expect(
                await recovered.withRestore(restore, () =>
                    new RedisRestoreReservations(redis).reserve(intent)
                )
            ).toBe('unavailable');
            await expect(readFile(file)).rejects.toMatchObject({
                code: 'ENOENT',
            });
        } finally {
            current.close();
        }
    }));

test('unsupported managed and generic ingress stops before guard or executor while disjoint host reads succeed', async () =>
    withFixture(async fixture => {
        const { app, create, makeWorker, restore, guardReads, file } =
            await physicalFixture(fixture);
        const entered = barrier();
        const release = barrier();
        let restoreTask: Promise<void> | undefined;
        try {
            let starts = 0;
            const admission = await create(async () => {
                starts++;
                return false;
            });
            const worker = makeWorker(admission);
            await worker.register();
            await expect(
                worker.resetNativeWorkspace(
                    write.workspaceId,
                    undefined,
                    undefined,
                    write.worktree
                )
            ).rejects.toThrow('admission unavailable');
            await expect(
                worker.resetWorkspace('sandbox-session')
            ).rejects.toThrow('no sandbox grants');
            await expect(
                app.store.resetWorkspace(
                    workerId,
                    incarnationId,
                    `native-workspace:${workspaceIsolationKey(
                        write.workspaceId,
                        undefined,
                        write.worktree
                    )}`
                )
            ).rejects.toThrow('Managed workspace reset is unavailable');
            expect(
                await fixture.reservations.enroll(fixture.intent.checkout)
            ).toBe(true);
            restoreTask = admission.withRestore(restore, async () => {
                expect(await fixture.reservations.reserve(fixture.intent)).toBe(
                    'reserved'
                );
                entered.release();
                await release.wait;
            });
            await Promise.race([restoreTask, entered.wait]);
            const { content: _content, ...base } = write;
            const sameSlot: Omit<BridgeAssignment, 'request'> = {
                protocolVersion: 1,
                workerId,
                incarnationId,
                assignmentId: 'unexecuted',
                generation: 1,
                leaseToken: 'unused',
                expiresAt: new Date(Date.now() + 10_000).toISOString(),
                executionKind: 'workspace_tool',
                workspaceLeaseSlot: 0,
            };
            for (const request of [
                write,
                { ...write, worktree: undefined },
                { ...write, worktree: 'sibling' },
                { ...write, worktree: `restore-${fixture.intent.destination}` },
                { ...write, path: './.git' },
                read,
                { ...read, worktree: undefined },
                { ...read, worktree: 'sibling' },
                { ...read, worktree: `restore-${fixture.intent.destination}` },
                { ...read, path: './.git' },
                { ...read, path: 'AGENTS.md', instructionSha256: 'f'.repeat(64) },
                {
                    ...base,
                    operation: 'execute_command',
                    command: 'echo forbidden',
                },
                {
                    ...base,
                    operation: 'execute_command',
                    command: 'echo forbidden',
                    detached: true,
                },
                { ...base, operation: 'remove_worktree' },
                {
                    ...base,
                    operation: 'create_worktree',
                    commit: 'f'.repeat(40),
                },
            ])
                await expect(
                    worker.executeAndSettle({
                        ...sameSlot,
                        request,
                    } as BridgeAssignment)
                ).rejects.toThrow('admission unavailable');
            for (const executionKind of [
                'sandbox',
                'workspace_programmatic',
            ] as const) {
                await expect(
                    worker.executeAndSettle({
                        ...sameSlot,
                        executionKind,
                        request: write,
                    })
                ).rejects.toThrow('admission unavailable');
            }
            expect(starts).toBe(0);
            expect(guardReads()).toBe(0);
            await expect(readFile(file)).rejects.toMatchObject({
                code: 'ENOENT',
            });
            const pending = app.send(undefined, {
                protocolVersion: 1,
                operation: 'read_file',
                workspaceId: 'other',
                path: 'independent.txt',
            });
            const lease = await worker.lease(undefined, 0);
            expect(lease).toBeDefined();
            await worker.executeAndSettle(lease!);
            const response = await pending;
            expect(response.status).toBe(200);
            expect(JSON.stringify(await response.json())).toContain(
                'unrelated'
            );
            release.release();
            await restoreTask;
            // Source names and registration paths are not reusable grants.
            await rename(
                restore.source.registration.path,
                `${restore.source.registration.path}-old`
            );
            await mkdir(restore.source.registration.path);
            for (const request of [write, read]) {
                await expect(
                    worker.executeAndSettle({ ...sameSlot, request })
                ).rejects.toThrow('admission unavailable');
            }
            expect(starts).toBe(0);
        } finally {
            release.release();
            await restoreTask?.catch(() => undefined);
            app.close();
        }
    }));
