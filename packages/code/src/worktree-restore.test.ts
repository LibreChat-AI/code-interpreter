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
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { CheckpointCatalog } from './checkpoint-catalog.js';
import { awaitRestoreGitExit } from './restore-overlay.js';
import { workspaceIsolationKey } from './protocol.js';
import { captureWorkspaceRootIdentity } from './root-identity.js';
import {
    defaultWorkspaceQuarantinePath,
    saveWorkspaceMutationQuarantine,
} from './storage.js';
import { WorktreeLifecycle } from './worktree-lifecycle.js';
import { WorktreeRestore } from './worktree-restore.js';

import type { TestContext } from 'node:test';
import type {
    WorktreeRestoreBackend,
    WorktreeRestoreIntent,
} from './worktree-restore.js';
import type { WorkspaceCreateWorktreeRequest } from './protocol.js';
import type { WorktreeCheckpoint } from './worktree-checkpoint.js';

test('keeps the Git reservation pending after the error callback until close', async () => {
    const child = new EventEmitter();
    const error = new Error('cancelled');
    let released = false;
    const result = awaitRestoreGitExit((complete) => {
        complete(error);
        return child;
    }).finally(() => { released = true; });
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
            LC_ALL: 'C',
        },
    });
}

async function fixture(t: TestContext) {
    const home = await mkdtemp(join(tmpdir(), 'librechat-worktree-restore-'));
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
        homeDirectory: home,
    };
    const guard = (workspaceRoot: string) =>
        defaultWorkspaceQuarantinePath({ ...settings, workspaceRoot });
    const quarantine = {
        ownerId: 'old-incarnation:old-assignment',
        quarantinedAt: new Date().toISOString(),
    };
    const marker = {
        version: 1 as const,
        workerId: settings.workerId,
        workspaceId: workspaceIsolationKey('project', undefined, sourceName),
        ...quarantine,
        reason: 'interrupted',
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
            registration: await captureWorkspaceRootIdentity(registration),
        },
        selector: { sequence: 7, digest: 'a'.repeat(64) },
        quarantine,
    };
    const data: WorktreeCheckpoint = {
        head,
        staged: [
            {
                path: 'base.txt',
                mode: '100644',
                bytes: Buffer.from('staged\n'),
            },
            { path: 'remove.txt', mode: null },
        ],
        working: [
            {
                path: 'base.txt',
                mode: '100644',
                bytes: Buffer.from('working\n'),
            },
            {
                path: 'bin/run',
                mode: '100755',
                bytes: Buffer.from('literal bytes\n'),
            },
        ],
    };
    // Concurrency fixture only; not a durable cross-route fence.
    let reserved = false;
    let destination = '';
    let dropReply = false;
    const backend: WorktreeRestoreBackend = {
        async withReservation(_intent, name, _mode, _signal, task) {
            if (reserved) throw new Error('busy');
            reserved = true;
            destination = name;
            const handle = await open(journal, 'r');
            try {
                const result = await task(handle);
                if (dropReply) throw new Error('reply lost');
                return result;
            } finally {
                await handle.close();
                reserved = false;
            }
        },
        async readExact() {
            return { selector: intent.selector, checkpoint: data };
        },
    };
    const lifecycle = new WorktreeLifecycle();
    const restore = (override = lifecycle) =>
        new WorktreeRestore({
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
                        repositoryInstructions: false,
                    },
                ],
            ]),
            checkoutQuarantines: new Map([['project', guard(checkout)]]),
            lifecycle: override,
            backend,
        });
    return {
        home,
        checkout,
        journal,
        lane,
        registration,
        intent,
        backend,
        restore,
        data,
        guard,
        marker,
        name: () => destination,
        dropReply: (drop: boolean) => {
            dropReply = drop;
        },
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
                    f.guard(f.lane),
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
            state: 'not_started',
        });
        f.dropReply(true);
        await assert.rejects(
            f.restore().recover(f.intent, 'start'),
            /reply lost/
        );
        f.dropReply(false);
        const read = f.backend.readExact;
        let reads = 0;
        f.backend.readExact = async () => {
            reads++;
            return undefined;
        };
        const result = { state: 'settled' };
        assert.deepEqual(await f.restore().recover(f.intent, 'status'), result);
        assert.deepEqual(await f.restore().recover(f.intent, 'start'), result);
        assert.equal(reads, 0);
        await assert.rejects(f.restore().verifyTarget(f.intent));
        assert.equal(reads, 1);
        f.backend.readExact = read;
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
            code: 'ENOENT',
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
    'requires exact publication and original guard and rejects a checkout-wide quarantine',
    options,
    async t => {
        const f = await fixture(t);
        for (const change of [
            { selector: { ...f.intent.selector, sequence: 8 } },
            { selector: { ...f.intent.selector, digest: 'f'.repeat(64) } },
            { quarantine: { ...f.intent.quarantine, ownerId: 'other' } },
        ])
            await assert.rejects(
                f.restore().recover({ ...f.intent, ...change }, 'start')
            );
        await rm(f.guard(f.lane));
        await assert.rejects(f.restore().recover(f.intent, 'start'));
        await saveWorkspaceMutationQuarantine(f.guard(f.lane), f.marker);
        await saveWorkspaceMutationQuarantine(f.guard(f.checkout), {
            ...f.marker,
            workspaceId: 'project',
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
            recursive: true,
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
            bytes: Buffer.from('bad'),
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
            await CheckpointCatalog.initialize(handle, Buffer.from('{}'));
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
        const read = f.backend.readExact;
        f.backend.readExact = async (...args) => {
            enter();
            await release;
            return read(...args);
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
