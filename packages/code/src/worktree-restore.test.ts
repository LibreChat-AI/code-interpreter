import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
    mkdir,
    mkdtemp,
    open,
    readFile,
    readdir,
    rename,
    rm,
    stat,
    symlink,
    writeFile
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { withCheckpointDirectory } from './checkpoint-directory.js';
import { encodeRestoreCheckpoint } from './checkpoint-restore.js';
import {
    applyRetentionStore,
    initializeRetentionStore,
    publishRetentionCheckpoint,
    readRetentionStore,
    stageRetentionPublication,
    withUnheldCheckpointHead
} from './checkpoint-retention-store.js';
import { workspaceMutationGuard } from './workspace-guards.js';
import { WorkerRestoreAdmission } from './worker-restore-admission.js';
import { CheckpointCatalog } from './checkpoint-catalog.js';
import { awaitRestoreGitExit } from './restore-overlay.js';
import { workspaceIsolationKey } from './protocol.js';
import { ManagedCheckoutAdmission } from './managed-checkout.js';
import { captureWorkspaceRootIdentity } from './root-identity.js';
import {
    defaultWorkspaceQuarantinePath,
    saveWorkspaceMutationQuarantine
} from './storage.js';
import { WorktreeLifecycle } from './worktree-lifecycle.js';
import { WorktreeRestore } from './worktree-restore.js';

import type {
    ProofQuery,
    PublicationAttempt
} from './checkpoint-publication.js';
import type { RestoreDestination } from './worktree-restore.js';
import type { TestContext } from 'node:test';
import type { FileHandle } from 'node:fs/promises';
import type {
    WorktreeRestoreBackend,
    WorktreeRestoreIntent
} from './worktree-restore.js';
import type { WorkspaceCreateWorktreeRequest } from './protocol.js';
import type { WorktreeCheckpoint } from './worktree-checkpoint.js';

test('keeps the Git reservation pending after the error callback until close', async () => {
    const child = new EventEmitter();
    const error = new Error('cancelled');
    let released = false;
    const result = awaitRestoreGitExit(complete => {
        complete(error);
        return child;
    }).finally(() => {
        released = true;
    });
    const rejection = assert.rejects(result, error);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(released, false);
    child.emit('close');
    await rejection;
    assert.equal(released, true);
});

function git(cwd: string, ...args: string[]): string {
    return execFileSync('/usr/bin/git', args, {
        cwd,
        encoding: 'utf8',
        env: {
            PATH: '/usr/bin:/bin',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            LC_ALL: 'C'
        }
    });
}

async function fixture(t: TestContext, base = tmpdir()) {
    const home = await mkdtemp(join(base, 'librechat-worktree-restore-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const checkout = join(home, 'project');
    const journal = join(home, 'journal');
    await mkdir(checkout);
    await mkdir(journal, { mode: 0o700 });
    git(checkout, 'init', '-q');
    await writeFile(join(checkout, 'base.txt'), 'base\n');
    await writeFile(join(checkout, 'remove.txt'), 'remove\n');
    await writeFile(
        join(checkout, '.gitattributes'),
        '*.txt filter=forbidden\n'
    );
    await writeFile(join(checkout, '.gitignore'), 'ignored\n');
    git(checkout, 'add', '.');
    git(
        checkout,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-qm',
        'base'
    );
    const head = git(checkout, 'rev-parse', 'HEAD').trim();
    git(checkout, 'update-ref', `refs/librechat/checkpoints/${head}`, head);
    const sourceName = 'original';
    const lane = join(checkout, '.worktrees', sourceName);
    const registration = join(checkout, '.git', 'worktrees', sourceName);
    git(checkout, 'worktree', 'add', '-qd', lane, head);
    await writeFile(join(lane, 'base.txt'), 'original dirty\n');
    git(lane, 'add', 'base.txt');
    const settings = {
        codeApiUrl: 'https://worker.invalid',
        workerId: 'worker',
        homeDirectory: home
    };
    const guard = (workspaceRoot: string) =>
        defaultWorkspaceQuarantinePath({ ...settings, workspaceRoot });
    const quarantine = {
        ownerId: 'old-incarnation:old-assignment',
        quarantinedAt: new Date().toISOString()
    };
    const marker = {
        version: 1 as const,
        workerId: settings.workerId,
        workspaceId: workspaceIsolationKey('project', undefined, sourceName),
        ...quarantine,
        reason: 'interrupted'
    };
    await saveWorkspaceMutationQuarantine(guard(lane), marker);
    const intent: WorktreeRestoreIntent = {
        operation: 'restore-operation',
        workspaceId: 'project',
        sourceName,
        sourceId: 'b'.repeat(64),
        source: {
            ownerScope: 'c'.repeat(64),
            checkout: await captureWorkspaceRootIdentity(checkout),
            common: await captureWorkspaceRootIdentity(join(checkout, '.git')),
            lane: await captureWorkspaceRootIdentity(lane),
            registration: await captureWorkspaceRootIdentity(registration)
        },
        selector: { sequence: 7, digest: 'a'.repeat(64) },
        quarantine
    };
    const data: WorktreeCheckpoint = {
        head,
        staged: [
            {
                path: 'base.txt',
                mode: '100644',
                bytes: Buffer.from('staged\n')
            },
            { path: 'remove.txt', mode: null }
        ],
        working: [
            {
                path: 'base.txt',
                mode: '100644',
                bytes: Buffer.from('working\n')
            },
            {
                path: 'bin/run',
                mode: '100755',
                bytes: Buffer.from('literal bytes\n')
            }
        ]
    };
    // Concurrency fixture only; not a durable cross-route fence.
    let reserved = false;
    let destination = '';
    let dropReply = false;
    const payload = {
        async readExact(): Promise<
            | {
                  selector: WorktreeRestoreIntent['selector'];
                  checkpoint: WorktreeCheckpoint;
              }
            | undefined
        > {
            return { selector: intent.selector, checkpoint: data };
        }
    };
    const backend: WorktreeRestoreBackend = {
        async withReservation(_intent, name, _mode, _signal, task) {
            if (reserved) throw new Error('busy');
            reserved = true;
            destination = name.name;
            const handle = await open(journal, 'r');
            try {
                const result = await task({
                    journal: handle,
                    assertCurrent: () => {},
                    readExact: () => payload.readExact()
                });
                if (dropReply) throw new Error('reply lost');
                return result;
            } finally {
                await handle.close();
                reserved = false;
            }
        }
    };
    const lifecycle = new WorktreeLifecycle();
    const settingsFor = (lifecycle: WorktreeLifecycle) => ({
        ...settings,
        projects: new Map([
            [
                'project',
                {
                    root: checkout,
                    identity: intent.source.checkout,
                    writable: true,
                    lifecycleEligible: true,
                    command: { workspaceRoot: checkout },
                    repositoryInstructions: false
                }
            ]
        ]),
        checkoutQuarantines: new Map([['project', guard(checkout)]]),
        lifecycle
    });
    const restore = (override = lifecycle) =>
        new WorktreeRestore({ ...settingsFor(override), backend });
    return {
        settingsFor,
        home,
        checkout,
        journal,
        lane,
        registration,
        intent,
        payload,
        restore,
        data,
        guard,
        marker,
        name: () => destination,
        dropReply: (drop: boolean) => {
            dropReply = drop;
        }
    };
}

const options = { skip: process.platform !== 'linux' };

test(
    'restores literal overlays and reconciles a lost reply without granting attachment',
    options,
    async t => {
        const f = await fixture(t);
        const original = async () =>
            Promise.all(
                [
                    join(f.lane, 'base.txt'),
                    join(f.registration, 'index'),
                    join(f.registration, 'HEAD'),
                    f.guard(f.lane)
                ].map(path => readFile(path))
            );
        const before = await original();
        const marker = join(f.home, 'executed');
        git(
            f.checkout,
            'config',
            'filter.forbidden.process',
            `touch ${marker}`
        );
        await writeFile(
            join(f.checkout, '.git', 'hooks', 'post-checkout'),
            `#!/bin/sh\ntouch '${marker}'\n`,
            { mode: 0o755 }
        );
        assert.deepEqual(await f.restore().recover(f.intent, 'status'), {
            state: 'not_started'
        });
        f.dropReply(true);
        await assert.rejects(
            f.restore().recover(f.intent, 'start'),
            /reply lost/
        );
        f.dropReply(false);
        const read = f.payload.readExact;
        let reads = 0;
        f.payload.readExact = async () => {
            reads++;
            return undefined;
        };
        const result = { state: 'settled' };
        assert.deepEqual(await f.restore().recover(f.intent, 'status'), result);
        assert.deepEqual(await f.restore().recover(f.intent, 'start'), result);
        assert.equal(reads, 0);
        await assert.rejects(f.restore().verifyTarget(f.intent));
        assert.equal(reads, 1);
        f.payload.readExact = read;
        const target = await f.restore().verifyTarget(f.intent);
        const root = target.lane.path;
        assert.notEqual(root, f.lane);
        assert.equal(
            git(root, 'rev-parse', '--abbrev-ref', 'HEAD').trim(),
            'HEAD'
        );
        assert.equal(git(root, 'show', ':base.txt'), 'staged\n');
        assert.equal(
            await readFile(join(root, 'base.txt'), 'utf8'),
            'working\n'
        );
        assert.equal(
            await readFile(join(root, 'bin/run'), 'utf8'),
            'literal bytes\n'
        );
        assert.equal((await stat(join(root, 'bin/run'))).mode & 0o777, 0o755);
        await assert.rejects(stat(join(root, 'remove.txt')), {
            code: 'ENOENT'
        });
        await assert.rejects(stat(marker), { code: 'ENOENT' });
        assert.deepEqual(await f.restore().recover(f.intent, 'status'), result);
        assert.deepEqual(await f.restore().recover(f.intent, 'start'), result);
        assert.deepEqual(await original(), before);
        assert.equal((await readdir(join(f.checkout, '.worktrees'))).length, 2);
        await assert.rejects(
            f
                .restore()
                .recover({ ...f.intent, operation: 'different' }, 'start')
        );
        await writeFile(join(root, 'ignored'), 'unexpected');
        await assert.rejects(f.restore().verifyTarget(f.intent));
        await rm(join(root, 'ignored'));
        git(root, 'update-index', '--assume-unchanged', 'base.txt');
        await assert.rejects(f.restore().verifyTarget(f.intent));
        git(root, 'update-index', '--no-assume-unchanged', 'base.txt');
        await writeFile(join(root, 'base.txt'), 'drift');
        await assert.rejects(f.restore().verifyTarget(f.intent));
        assert.deepEqual(await f.restore().recover(f.intent, 'status'), result);
        await rename(root, join(f.home, 'preserved-target'));
        await mkdir(root);
        await writeFile(
            join(root, '.git'),
            `gitdir: ${target.registration.path}\n`
        );
        await assert.rejects(f.restore().verifyTarget(f.intent));
        assert.deepEqual(await original(), before);
    }
);

test(
    'requires the original guard and rejects a checkout-wide quarantine',
    options,
    async t => {
        const f = await fixture(t);
        await assert.rejects(
            f.restore().recover(
                {
                    ...f.intent,
                    quarantine: { ...f.intent.quarantine, ownerId: 'other' }
                },
                'start'
            )
        );
        await rm(f.guard(f.lane));
        await assert.rejects(f.restore().recover(f.intent, 'start'));
        await saveWorkspaceMutationQuarantine(f.guard(f.lane), f.marker);
        await saveWorkspaceMutationQuarantine(f.guard(f.checkout), {
            ...f.marker,
            workspaceId: 'project'
        });
        await assert.rejects(f.restore().recover(f.intent, 'start'));
        assert.deepEqual(await readdir(f.journal), []);
    }
);

test(
    'rejects a replaced source incarnation and a pre-existing destination symlink',
    options,
    async t => {
        const f = await fixture(t);
        await f.restore().recover(f.intent, 'status');
        const target = join(f.checkout, '.worktrees', f.name());
        await symlink(f.lane, target);
        await assert.rejects(f.restore().recover(f.intent, 'start'));
        await rm(target);
        await rename(f.lane, join(f.home, 'preserved-original'));
        await mkdir(f.lane);
        await writeFile(join(f.lane, '.git'), `gitdir: ${f.registration}\n`);
        await assert.rejects(f.restore().recover(f.intent, 'start'));
        assert.deepEqual(await readdir(f.journal), []);
    }
);

test(
    'interrupted creation retains the partial destination and never retries even without a destination',
    options,
    async t => {
        const f = await fixture(t);
        let calls = 0;
        class Interrupted extends WorktreeLifecycle {
            override create(
                request: WorkspaceCreateWorktreeRequest,
                source: Parameters<WorktreeLifecycle['create']>[1]
            ) {
                calls++;
                return super.create(request, source, async () => {
                    throw new Error('interrupted');
                });
            }
        }
        const originalGuard = await readFile(f.guard(f.lane));
        const lifecycle = new Interrupted();
        await assert.rejects(f.restore(lifecycle).recover(f.intent, 'start'));
        const target = join(f.checkout, '.worktrees', f.name());
        assert.ok((await stat(target)).isDirectory());
        assert.deepEqual(
            await f.restore(lifecycle).recover(f.intent, 'status'),
            { state: 'rejected' }
        );
        await rm(target, { recursive: true });
        await rm(join(f.checkout, '.git', 'worktrees', f.name()), {
            recursive: true
        });
        assert.deepEqual(
            await f.restore(lifecycle).recover(f.intent, 'start'),
            { state: 'rejected' }
        );
        assert.equal(calls, 1);
        await assert.rejects(f.restore(lifecycle).verifyTarget(f.intent));
        assert.deepEqual(await readFile(f.guard(f.lane)), originalGuard);
    }
);

test(
    'rejects corrupt journal, malformed overlays and unsafe checkout config without starting new work',
    options,
    async t => {
        const f = await fixture(t);
        f.data.working.push({
            path: '../original',
            mode: '100644',
            bytes: Buffer.from('bad')
        });
        await assert.rejects(f.restore().recover(f.intent, 'start'));
        f.data.working.pop();
        git(
            f.checkout,
            'config',
            'include.path',
            join(f.home, 'untrusted-config')
        );
        await assert.rejects(f.restore().recover(f.intent, 'start'));
        git(f.checkout, 'config', '--unset', 'include.path');
        const handle = await open(f.journal, 'r');
        try {
            await (
                await CheckpointCatalog.open(handle)
            ).replace(Buffer.from('{}'));
        } finally {
            await handle.close();
        }
        await assert.rejects(f.restore().recover(f.intent, 'start'));
        assert.equal((await readdir(join(f.checkout, '.worktrees'))).length, 1);
    }
);

test(
    'only one attempt can proceed through an active restore reservation',
    options,
    async t => {
        const f = await fixture(t);
        let enter!: () => void;
        let resolve!: () => void;
        const entered = new Promise<void>(done => {
            enter = done;
        });
        const release = new Promise<void>(done => {
            resolve = done;
        });
        const read = f.payload.readExact;
        f.payload.readExact = async () => {
            enter();
            await release;
            return read();
        };
        const first = f.restore().recover(f.intent, 'start');
        await entered;
        try {
            await assert.rejects(
                f.restore().recover(f.intent, 'start'),
                /busy/
            );
            await assert.rejects(
                f
                    .restore()
                    .recover({ ...f.intent, operation: 'other' }, 'start'),
                /busy/
            );
        } finally {
            resolve();
        }
        assert.equal((await first).state, 'settled');
        assert.equal((await readdir(join(f.checkout, '.worktrees'))).length, 2);
    }
);

for (const interrupted of [false, true]) {
    test(
        `composes durable hold, fences and journal across ${interrupted ? 'interrupted checkout' : 'lost settlement'}`,
        options,
        async t => {
            const f = await fixture(
                t,
                process.env.CHECKPOINT_TEST_ROOT ?? homedir()
            );
            const retention = join(f.home, 'retention');
            await mkdir(retention, { mode: 0o700 });
            // Fixture has no sandbox grants. Production must verify the actual grant set.
            const isolate = async () => () => {};
            const store = <T>(task: (root: FileHandle) => Promise<T>) =>
                withCheckpointDirectory(retention, isolate, (_path, root) =>
                    task(root)
                );
            const publication: PublicationAttempt = {
                workerId: f.marker.workerId,
                ref: { lane: f.intent.sourceId, sequence: 1 },
                epoch: '7',
                lease: {
                    ownerScope: f.intent.source.ownerScope,
                    assignmentId: 'durable-000000000000000000000001',
                    incarnationId: 'c'.repeat(24),
                    generation: 1,
                    slot: 0
                }
            };
            const proof = {
                isCurrent: () => true,
                async readPairedProof({
                    workerId: _worker,
                    ...query
                }: ProofQuery) {
                    return { ...query, state: 'proven', committedAtMs: 1 };
                }
            };
            await store(initializeRetentionStore);
            await store(root =>
                applyRetentionStore(root, {
                    kind: 'enroll',
                    lane: publication.ref.lane
                })
            );
            const payload = encodeRestoreCheckpoint(f.data);
            const stage = (attempt: PublicationAttempt) =>
                store(root =>
                    stageRetentionPublication(
                        root,
                        attempt,
                        payload,
                        Date.now() + 60_000
                    )
                );
            const first = await stage(publication);
            assert.ok(first.commitment);
            const digest = first.commitment;
            assert.equal(
                await store(root =>
                    publishRetentionCheckpoint(
                        root,
                        publication,
                        digest,
                        null,
                        proof
                    )
                ),
                'applied'
            );
            const intent = { ...f.intent, selector: { sequence: 1, digest } };
            const before = await readFile(f.guard(f.lane));
            let selected: RestoreDestination | undefined;
            const physical = await ManagedCheckoutAdmission.create({
                workerId: f.marker.workerId,
                workspaceId: intent.workspaceId,
                roots: [
                    {
                        id: intent.workspaceId,
                        root: f.checkout,
                        identity: intent.source.checkout,
                        writable: true,
                    },
                ],
                common: intent.source.common,
                source: {
                    name: intent.sourceName,
                    lane: intent.source.lane,
                    registration: intent.source.registration,
                },
                begin: async () => false,
            });
            let supported = false;
            let calls = 0;
            let dropReply = false;
            const guard = (name: string) =>
                workspaceMutationGuard(
                    f.guard(join(f.checkout, '.worktrees', name)),
                    f.marker.workerId,
                    workspaceIsolationKey(intent.workspaceId, undefined, name),
                    'fresh-incarnation'
                );
            class Lifecycle extends WorktreeLifecycle {
                override create(
                    ...args: Parameters<WorktreeLifecycle['create']>
                ) {
                    calls++;
                    const [request, source, checkout, ...rest] = args;
                    return super.create(
                        request,
                        source,
                        async () => {
                            await assert.rejects(
                                guard(request.worktree).assertAvailable()
                            );
                            if (interrupted)
                                throw new Error('interrupted checkout');
                            return checkout();
                        },
                        ...rest
                    );
                }
            }
            const reopen = () =>
                new WorkerRestoreAdmission(
                    f.settingsFor(new Lifecycle()),
                    {
                        async withExclusive(
                            _intent,
                            destination,
                            _mode,
                            _signal,
                            task
                        ) {
                            selected = destination;
                            const result = await task({
                                isCurrent: request =>
                                    supported &&
                                    request.destinationReservation ===
                                        destination.key,
                                journal: f.journal,
                                retention,
                                verifyIsolation: isolate,
                            });
                            if (dropReply) throw new Error('reply lost');
                            return result;
                        },
                    },
                    physical
                );
            await assert.rejects(
                reopen().recover(intent, publication, 'start'),
                /unavailable/
            );
            supported = true;
            for (const change of [
                { workerId: 'different' },
                { ref: { ...publication.ref, lane: 'f'.repeat(64) } },
                { ref: { ...publication.ref, sequence: 2 } },
                { lease: { ...publication.lease, ownerScope: 'f'.repeat(64) } }
            ])
                await assert.rejects(
                    reopen().recover(
                        intent,
                        { ...publication, ...change },
                        'start'
                    )
                );
            assert.deepEqual(
                await reopen().recover(intent, publication, 'status'),
                { state: 'not_started' }
            );
            assert.deepEqual(await readdir(f.journal), []);
            assert.ok(selected);
            await guard(selected.name).assertAvailable();

            dropReply = !interrupted;
            await assert.rejects(
                reopen().recover(intent, publication, 'start'),
                interrupted ? /interrupted/ : /reply lost/
            );
            dropReply = false;
            assert.equal(calls, 1);
            assert.ok(selected);
            const { name, key } = selected;
            const state = await store(readRetentionStore);
            assert.equal(
                state.lanes.get(intent.sourceId)?.restore
                    ?.destinationReservation,
                key
            );
            assert.equal(
                state.lanes.get(intent.sourceId)?.restore?.head,
                f.data.head
            );
            const next = {
                ...publication,
                ref: { ...publication.ref, sequence: 2 }
            };
            const second = await stage(next);
            assert.ok(second.commitment);
            const newer = second.commitment;
            assert.equal(
                await store(root =>
                    publishRetentionCheckpoint(
                        root,
                        next,
                        newer,
                        publication.ref,
                        proof
                    )
                ),
                'conflict'
            );
            assert.equal(
                await store(root =>
                    withUnheldCheckpointHead(root, f.data.head, async () =>
                        assert.fail('HEAD unpinned')
                    )
                ),
                false
            );
            const terminal = { state: interrupted ? 'rejected' : 'settled' };
            await assert.rejects(reopen().recover(intent, { ...publication, epoch: '8' }, 'status'));
            await assert.rejects(reopen().recover({ ...intent, operation: 'other' }, publication, 'start'));
            assert.deepEqual(
                await reopen().recover(intent, publication, 'status'),
                terminal
            );
            assert.deepEqual(
                await reopen().recover(intent, publication, 'start'),
                terminal
            );
            assert.equal(calls, 1);
            assert.equal(
                (await readdir(join(f.checkout, '.worktrees'))).length,
                2
            );
            await assert.rejects(guard(name).assertAvailable());
            await assert.rejects(guard(intent.sourceName).assertAvailable());
            assert.deepEqual(await readFile(f.guard(f.lane)), before);
            if (interrupted) {
                await assert.rejects(
                    reopen().verifyTarget(intent, publication)
                );
            } else {
                const target = await reopen().verifyTarget(intent, publication);
                assert.equal(target.worktree, name);
                await writeFile(join(target.lane.path, 'base.txt'), 'drift');
                await assert.rejects(
                    reopen().verifyTarget(intent, publication)
                );
                await rm(f.guard(target.lane.path));
                await assert.rejects(
                    reopen().recover(intent, publication, 'status')
                );
                await assert.rejects(
                    reopen().recover(intent, publication, 'start')
                );
            }
        }
    );
}
