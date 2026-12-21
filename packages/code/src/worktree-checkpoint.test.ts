import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
    mkdtemp,
    readFile,
    realpath,
    rm,
    writeFile,
    mkdir,
    symlink,
    link,
    rename,
    chmod,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { systemGitExecutable } from './linked-worktree-git-guard.js';
import { verifyLinkedWorktree } from './linked-worktrees.js';
import { captureWorkspaceRootIdentity } from './root-identity.js';
import { captureWorktreeCheckpoint } from './worktree-checkpoint.js';

import type { TestContext } from 'node:test';
import type { CheckpointGit } from './worktree-checkpoint.js';

const gitExecutable = await systemGitExecutable();
const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
};
const gitOptions = [
    '--no-optional-locks',
    '--no-replace-objects',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
];

async function fixture(t: TestContext) {
    const temporary = await mkdtemp(join(tmpdir(), 'worktree-checkpoint-'));
    t.after(() => rm(temporary, { force: true, recursive: true }));
    const checkout = await realpath(temporary);
    const root = join(checkout, '.worktrees', 'lane');
    const setup = (cwd: string, ...args: string[]) =>
        execFileSync(gitExecutable, [...gitOptions, ...args], { cwd, env })
            .toString()
            .trim();
    setup(checkout, 'init', '-q');
    await writeFile(join(checkout, 'file'), 'base');
    await writeFile(join(checkout, 'removed'), 'base');
    await writeFile(join(checkout, 'unstaged-delete'), 'base');
    await writeFile(join(checkout, 'mode'), '#!/bin/sh\n');
    await writeFile(join(checkout, 'tracked-secret'), 'placeholder');
    await writeFile(join(checkout, 'ignored-deletion'), 'placeholder');
    await writeFile(join(checkout, '.gitignore'), 'ignored/\n');
    setup(checkout, 'add', '.');
    setup(
        checkout,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        'base',
    );
    setup(checkout, 'worktree', 'add', '-q', '--detach', root);
    const pin = (head: string) => `refs/librechat/checkpoints/${head}`;
    const head = setup(root, 'rev-parse', 'HEAD');
    setup(checkout, 'update-ref', pin(head), head);
    await mkdir(join(root, 'ignored'));
    const checkoutIdentity = await captureWorkspaceRootIdentity(checkout);
    const lane = await verifyLinkedWorktree(checkout, 'lane', checkoutIdentity);
    const current = {
        ownerScope: 'a'.repeat(64),
        checkout: checkoutIdentity,
        common: await captureWorkspaceRootIdentity(lane.commonGitDir),
        registration: await captureWorkspaceRootIdentity(
            join(lane.commonGitDir, 'worktrees', 'lane'),
        ),
        lane: lane.identity,
    };
    const owner = { ...current };
    const git: CheckpointGit = (args, { maxBytes, signal, input }) =>
        new Promise((resolve, reject) => {
            const child = execFile(
                gitExecutable,
                [...gitOptions, ...args],
                {
                    cwd: root,
                    env,
                    encoding: 'buffer',
                    maxBuffer: maxBytes,
                    signal,
                },
                (error, stdout) => {
                    if (
                        !error ||
                        (args[0] === 'check-ignore' &&
                            error.code === 1 &&
                            stdout.length === 0)
                    )
                        resolve(stdout);
                    else reject(error);
                },
            );
            child.stdin?.on('error', reject);
            child.stdin?.end(input);
        });
    return { checkout, root, current, owner, git, setup, pin };
}

test('captures distinct staged and working layers without touching source or sibling', async t => {
    const { checkout, root, current, owner, git, setup } = await fixture(t);
    const sibling = join(checkout, '.worktrees', 'sibling');
    setup(checkout, 'worktree', 'add', '-q', '--detach', sibling);
    await writeFile(join(sibling, 'file'), 'sibling');
    await writeFile(join(root, 'file'), Buffer.from([0, 255, 1]));
    await writeFile(join(root, '.env.local'), 'excluded');
    await writeFile(join(root, 'tracked-secret'), 'excluded');
    await writeFile(
        join(root, '.gitignore'),
        'ignored/\ntracked-secret\nignored-deletion\n',
    );
    setup(root, 'add', '--', 'file', '.env.local', 'tracked-secret');
    setup(root, 'rm', '-q', 'removed', 'ignored-deletion');
    await writeFile(join(root, 'file'), 'working');
    await writeFile(join(root, 'new\tline\n'), 'untracked');
    await writeFile(join(root, 'ignored', 'token'), 'ignored');
    await rm(join(root, 'unstaged-delete'));
    await chmod(join(root, 'mode'), 0o755);
    await symlink(join(checkout, 'tracked-secret'), join(root, 'outside-link'));
    await symlink('missing', join(root, 'dangling-link'));
    await link(
        join(checkout, 'tracked-secret'),
        join(root, 'outside-hardlink'),
    );
    if (process.platform === 'linux')
        execFileSync('mkfifo', [join(root, 'pipe')]);

    const head = setup(root, 'rev-parse', 'HEAD');
    const index = join(current.registration.path, 'index');
    const before = await readFile(index);
    const captured = await captureWorktreeCheckpoint(owner, current, git);
    assert.deepEqual(captured, {
        head,
        staged: [
            { path: 'removed', mode: null },
            { path: 'file', mode: '100644', bytes: Buffer.from([0, 255, 1]) },
        ],
        working: [
            {
                path: '.gitignore',
                mode: '100644',
                bytes: Buffer.from(
                    'ignored/\ntracked-secret\nignored-deletion\n',
                ),
            },
            { path: 'file', mode: '100644', bytes: Buffer.from('working') },
            { path: 'mode', mode: '100755', bytes: Buffer.from('#!/bin/sh\n') },
            { path: 'unstaged-delete', mode: null },
            {
                path: 'new\tline\n',
                mode: '100644',
                bytes: Buffer.from('untracked'),
            },
        ],
    });
    assert.deepEqual(await readFile(index), before);
    assert.equal(setup(root, 'rev-parse', 'HEAD'), head);
    assert.equal(await readFile(join(root, 'file'), 'utf8'), 'working');
    assert.equal(await readFile(join(sibling, 'file'), 'utf8'), 'sibling');

    // Test-only materialization; this is not the worker restore path.
    const replay = join(checkout, '.worktrees', 'round-trip');
    assert.ok(captured);
    setup(checkout, 'worktree', 'add', '-q', '--detach', replay, captured.head);
    for (const layer of [captured.staged, captured.working]) {
        for (const change of layer) {
            const path = join(replay, change.path);
            if (change.mode === null) await rm(path);
            else {
                await writeFile(path, change.bytes);
                await chmod(path, change.mode === '100755' ? 0o755 : 0o644);
            }
        }
        if (layer === captured.staged) setup(replay, 'add', '-A');
    }
    assert.deepEqual(
        execFileSync(gitExecutable, ['show', ':file'], { cwd: replay, env }),
        Buffer.from([0, 255, 1]),
    );
    assert.equal(await readFile(join(replay, 'file'), 'utf8'), 'working');
    assert.equal(
        await readFile(join(replay, 'new\tline\n'), 'utf8'),
        'untracked',
    );
    assert.equal(
        setup(replay, 'diff', '--cached', '--name-only'),
        'file\nremoved',
    );
    assert.equal(
        setup(replay, 'diff', '--name-only'),
        '.gitignore\nfile\nmode\nunstaged-delete',
    );
});

test('refuses a manual worktree, wrong ownership record, or replaced incarnation before reading Git', async t => {
    const { current, owner, root } = await fixture(t);
    let calls = 0;
    const git: CheckpointGit = async () => {
        calls++;
        return Buffer.alloc(0);
    };
    assert.equal(
        await captureWorktreeCheckpoint(undefined, current, git),
        undefined,
    );
    assert.equal(
        await captureWorktreeCheckpoint(
            { ...owner, ownerScope: 'invalid' },
            current,
            git,
        ),
        undefined,
    );
    assert.equal(
        await captureWorktreeCheckpoint(
            { ...owner, ownerScope: 'b'.repeat(64) },
            current,
            git,
        ),
        undefined,
    );
    for (const field of [
        'checkout',
        'common',
        'registration',
        'lane',
    ] as const) {
        assert.equal(
            await captureWorktreeCheckpoint(
                { ...owner, [field]: { ...owner[field], ino: '-1' } },
                current,
                git,
            ),
            undefined,
        );
    }
    await rename(root, `${root}-old`);
    await mkdir(root);
    assert.equal(
        await captureWorktreeCheckpoint(owner, current, git),
        undefined,
    );
    assert.equal(calls, 0);
});

test('a cancelled, ambiguous, or oversized capture leaves the previous in-memory capture unchanged', async t => {
    const { root, current, owner, git, setup } = await fixture(t);
    const prior = await captureWorktreeCheckpoint(owner, current, git);
    assert.deepEqual(prior, {
        head: setup(root, 'rev-parse', 'HEAD'),
        staged: [],
        working: [],
    });
    let calls = 0;
    const cancelled: CheckpointGit = async () => {
        calls++;
        return Buffer.alloc(0);
    };
    assert.equal(
        await captureWorktreeCheckpoint(
            owner,
            current,
            cancelled,
            AbortSignal.abort(),
        ),
        undefined,
    );
    assert.equal(calls, 0);
    assert.equal(
        await captureWorktreeCheckpoint(
            owner,
            current,
            async (_args, { maxBytes }) => Buffer.alloc(maxBytes + 1),
        ),
        undefined,
    );
    const race: CheckpointGit = async (args, limits) => {
        if (args[1] === '-v' && ++calls === 2) {
            await writeFile(join(root, 'file'), 'new index during capture');
            setup(root, 'add', 'file');
        }
        return git(args, limits);
    };
    assert.equal(
        await captureWorktreeCheckpoint(owner, current, race),
        undefined,
    );
    await writeFile(join(root, 'large'), Buffer.alloc(2 * 1024 * 1024 + 1));
    assert.equal(
        await captureWorktreeCheckpoint(owner, current, git),
        undefined,
    );
    await rm(join(root, 'large'));
    for (let i = 0; i < 5; i++)
        await writeFile(
            join(root, `large-${i}`),
            Buffer.alloc(2 * 1024 * 1024),
        );
    assert.equal(
        await captureWorktreeCheckpoint(owner, current, git),
        undefined,
    );
    assert.deepEqual(prior, {
        head: setup(root, 'rev-parse', 'HEAD'),
        staged: [],
        working: [],
    });
});

test('refuses an unmerged index instead of recording a deceptively clean lane', async t => {
    const { root, current, owner, git, setup } = await fixture(t);
    const blob = setup(root, 'rev-parse', 'HEAD:file');
    execFileSync(
        gitExecutable,
        [...gitOptions, 'update-index', '--index-info'],
        {
            cwd: root,
            env,
            input: `0 ${'0'.repeat(blob.length)}\tfile\n100644 ${blob} 1\tfile\n100644 ${blob} 2\tfile\n`,
        },
    );
    assert.equal(
        await captureWorktreeCheckpoint(owner, current, git),
        undefined,
    );
});

test('refuses an intent-to-add entry rather than inventing a staged empty file', async t => {
    const { root, current, owner, git, setup } = await fixture(t);
    await writeFile(join(root, 'intent'), 'unstaged');
    setup(root, 'add', '-N', 'intent');
    assert.equal(
        await captureWorktreeCheckpoint(owner, current, git),
        undefined,
    );
});

test('refuses a HEAD path re-added with intent-to-add', async t => {
    const { root, current, owner, git, setup } = await fixture(t);
    setup(root, 'rm', '--cached', 'file');
    setup(root, 'add', '-N', 'file');
    assert.equal(
        await captureWorktreeCheckpoint(owner, current, git),
        undefined,
    );
});

test('requires a direct baseline retention ref and does not silently recreate one', async t => {
    const { root, current, owner, git, setup, pin } = await fixture(t);
    const head = setup(root, 'rev-parse', 'HEAD');
    const ref = pin(head);
    const captured = await captureWorktreeCheckpoint(owner, current, git);
    assert.equal(captured?.head, head);
    setup(root, 'update-ref', '-d', ref);
    assert.equal(
        await captureWorktreeCheckpoint(owner, current, git),
        undefined,
    );
    assert.equal(setup(root, 'for-each-ref', '--format=%(refname)', ref), '');
    setup(root, 'symbolic-ref', ref, 'HEAD');
    assert.equal(
        await captureWorktreeCheckpoint(owner, current, git),
        undefined,
    );
    setup(root, 'symbolic-ref', '--delete', ref);
    setup(root, 'update-ref', ref, head);
    let inspected = false;
    const lost: CheckpointGit = async (args, limits) => {
        if (args[0] === 'for-each-ref') {
            if (inspected) setup(root, 'update-ref', '-d', ref);
            inspected = true;
        }
        return git(args, limits);
    };
    assert.equal(
        await captureWorktreeCheckpoint(owner, current, lost),
        undefined,
    );
});

test('a retained detached commit survives lane removal and pruning', async t => {
    const { checkout, root, current, owner, git, setup, pin } =
        await fixture(t);
    setup(
        root,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--allow-empty',
        '-qm',
        'detached',
    );
    const head = setup(root, 'rev-parse', 'HEAD');
    assert.equal(
        await captureWorktreeCheckpoint(owner, current, git),
        undefined,
    );
    setup(root, 'update-ref', pin(head), head);
    assert.equal(
        (await captureWorktreeCheckpoint(owner, current, git))?.head,
        head,
    );
    setup(checkout, 'worktree', 'remove', root);
    setup(
        checkout,
        'reflog',
        'expire',
        '--expire=now',
        '--expire-unreachable=now',
        '--all',
    );
    setup(checkout, 'prune', '--expire=now');
    assert.equal(setup(checkout, 'cat-file', '-t', head), 'commit');
    setup(checkout, 'update-ref', '-d', pin(head));
    setup(checkout, 'prune', '--expire=now');
    assert.throws(() =>
        execFileSync(gitExecutable, ['cat-file', '-t', head], {
            cwd: checkout,
            env,
            stdio: 'pipe',
        }),
    );
});

test('rejects unsafe inventory paths before retrieving blobs and refuses tracked link replacements', async t => {
    const { checkout, root, current, owner, git } = await fixture(t);
    for (const path of [
        '../file',
        '/file',
        'dir/../file',
        'dir\\file',
        'dir//file',
        ':file',
    ]) {
        const unsafe: CheckpointGit = (args, limits) =>
            args[0] === 'ls-tree'
                ? Promise.resolve(
                      Buffer.from(`100644 blob ${'1'.repeat(40)}\t${path}\0`),
                  )
                : git(args, limits);
        assert.equal(
            await captureWorktreeCheckpoint(owner, current, unsafe),
            undefined,
        );
    }
    await rm(join(root, 'file'));
    await symlink(join(checkout, 'file'), join(root, 'file'));
    assert.equal(
        await captureWorktreeCheckpoint(owner, current, git),
        undefined,
    );
});

test('rejects oversized inventories and non-UTF-8 names', async t => {
    const { current, owner, git } = await fixture(t);
    const invalid = [
        Buffer.from(
            Array.from({ length: 4097 }, (_, i) => `file-${i}\0`).join(''),
        ),
        Buffer.from([0xff, 0]),
        Buffer.from('unterminated'),
        Buffer.from(`${'a'.repeat(1025)}\0`),
    ];
    for (const bytes of invalid) {
        const runner: CheckpointGit = (args, limits) =>
            args[0] === 'ls-files' && args.includes('--others')
                ? Promise.resolve(bytes)
                : git(args, limits);
        assert.equal(
            await captureWorktreeCheckpoint(owner, current, runner),
            undefined,
        );
    }
});
