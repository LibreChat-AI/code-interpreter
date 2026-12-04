import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';

import { lstat, open, realpath, withWorkspaceRoot } from './root-access.js';
import { matchesWorkspaceRoot } from './root-identity.js';

import type { WorkspaceRootIdentity } from './root-identity.js';

/** A trusted record of explicit creation, not derived from the lane name or a tool request. */
export interface CheckpointOwner {
    ownerScope: string;
    checkout: WorkspaceRootIdentity;
    common: WorkspaceRootIdentity;
    registration: WorkspaceRootIdentity;
    lane: WorkspaceRootIdentity;
}

export type CheckpointGit = (
    args: readonly string[],
    limits: { maxBytes: number; signal: AbortSignal; input?: Buffer },
) => Promise<Buffer>;

type Mode = '100644' | '100755';
type Change =
    | { path: string; mode: Mode; bytes: Buffer }
    | { path: string; mode: null };
type Entry = { mode: string; oid: string };

export interface WorktreeCheckpoint {
    /** A publisher must keep the worker-owned retention ref alive for the artifact lifetime. */
    head: string;
    /** Ordered layers: HEAD → index → working copy. Untracked files appear only in the second layer. */
    staged: Change[];
    working: Change[];
}

const maxInventory = 512 * 1024;
const maxPaths = 4096;
const maxFile = 2 * 1024 * 1024;
const maxPayload = 8 * 1024 * 1024;
const maxScan = 64 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function unavailable(): never {
    throw new Error('Worktree checkpoint is unavailable');
}

function records(bytes: Buffer): string[] {
    if (bytes.length === 0) return [];
    if (bytes.at(-1) !== 0) unavailable();
    const entries = utf8.decode(bytes.subarray(0, -1)).split('\0');
    if (entries.length > maxPaths) unavailable();
    return entries;
}

function allowed(path: string): boolean {
    if (
        Buffer.byteLength(path) > 1024 ||
        path.includes('\\') ||
        path.includes(':')
    )
        unavailable();
    const parts = path.toLowerCase().split('/');
    if (parts.some(part => !part || part === '.' || part === '..'))
        unavailable();
    // Ignore rules are the primary exclusion. These names are excluded even if tracked or not ignored.
    return !parts.some(part =>
        /^(?:\.git|\.worktrees|\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.ssh|\.aws|\.gnupg|\.cache|\.npm-cache|node_modules|credentials(?:\.json)?|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx))$/.test(
            part,
        ),
    );
}

function mode(entry: Entry): Mode {
    if (entry.mode !== '100644' && entry.mode !== '100755') unavailable();
    return entry.mode;
}

function notFound(error: unknown): boolean {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/**
 * Capture only; never stores or publishes a checkpoint. The caller must hold the
 * lane reservation, supply its verified identities and durable creation record,
 * rule out concurrent detached writers/mounts, and use a read-only, confined Git
 * runner bound to the same lane and Git directories (no helpers, lazy fetch,
 * replacement objects or alternate write grants). None of these grants may come
 * from request data. The runner must settle on cancellation and treat
 * `check-ignore` exit 1 as a valid empty result. The caller must already hold a
 * worker-owned refs/librechat/checkpoints/<HEAD> retention ref and prevent its
 * release during capture; this function never creates or extends a pin.
 * Publication must separately verify settlement/cleanup and artifact retention.
 * Only regular-file changes are represented. Exclusions apply to the overlay,
 * not to the retained Git history. This is not a secret scanner: ordinary source
 * bytes can still be sensitive. Never send these buffers as results or log them.
 */
export async function captureWorktreeCheckpoint(
    owner: CheckpointOwner | undefined,
    current: CheckpointOwner,
    git: CheckpointGit,
    signal?: AbortSignal,
): Promise<WorktreeCheckpoint | undefined> {
    if (
        !owner ||
        !/^[a-f0-9]{64}$/.test(owner.ownerScope) ||
        owner.ownerScope !== current.ownerScope
    )
        return;
    const identities = [
        current.checkout,
        current.common,
        current.registration,
        current.lane,
    ];
    const same = (
        a: WorkspaceRootIdentity,
        b: WorkspaceRootIdentity,
    ): boolean => a.path === b.path && a.dev === b.dev && a.ino === b.ino;
    if (
        !same(owner.checkout, current.checkout) ||
        !same(owner.common, current.common) ||
        !same(owner.registration, current.registration) ||
        !same(owner.lane, current.lane)
    )
        return;

    const active = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
        : AbortSignal.timeout(5000);
    const verify = async (): Promise<void> => {
        for (const identity of identities) {
            if (!(await matchesWorkspaceRoot(identity.path, identity)))
                unavailable();
        }
        active.throwIfAborted();
    };
    const run = async (
        args: string[],
        maxBytes = maxInventory,
        input?: Buffer,
    ): Promise<Buffer> => {
        active.throwIfAborted();
        const bytes = await git(args, { maxBytes, signal: active, input });
        active.throwIfAborted();
        if (bytes.length > maxBytes) unavailable();
        return bytes;
    };

    try {
        await verify();
        const captured = await withWorkspaceRoot(
            current.lane.path,
            current.lane,
            async () => {
                const resolveHead = async (): Promise<string> =>
                    (await run(['rev-parse', '--verify', 'HEAD^{commit}'], 128))
                        .toString('utf8')
                        .trim();
                const head = await resolveHead();
                if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head))
                    unavailable();
                const ref = `refs/librechat/checkpoints/${head}`;
                const pinned = async (): Promise<boolean> =>
                    (
                        await run(
                            [
                                'for-each-ref',
                                '--count=1',
                                '--format=%(refname) %(objectname) %(symref)',
                                ref,
                            ],
                            512,
                        )
                    ).toString('utf8') === `${ref} ${head} \n`;
                if (!(await pinned())) unavailable();
                const algorithm = head.length === 40 ? 'sha1' : 'sha256';
                const oid = `[a-f0-9]{${head.length}}`;
                const treePattern = new RegExp(
                    `^([0-7]{6}) (?:blob|commit) (${oid})$`,
                );
                const indexPattern = new RegExp(`^H ([0-7]{6}) (${oid}) 0$`);
                const base = new Map<string, Entry>();
                const index = new Map<string, Entry>();
                const entries = (
                    data: Buffer,
                    pattern: RegExp,
                    target: Map<string, Entry>,
                ): void => {
                    for (const record of records(data)) {
                        const tab = record.indexOf('\t');
                        if (tab < 0) unavailable();
                        const path = record.slice(tab + 1);
                        if (!allowed(path)) continue;
                        const fields = pattern.exec(record.slice(0, tab));
                        if (!fields || target.has(path)) unavailable();
                        target.set(path, { mode: fields[1]!, oid: fields[2]! });
                    }
                };
                entries(
                    await run(['ls-tree', '-r', '-z', '--full-tree', head]),
                    treePattern,
                    base,
                );
                const indexArgs = ['ls-files', '-v', '--stage', '-z'];
                const stagedIndex = await run(indexArgs);
                // Intent-to-add entries look like staged empty blobs in ls-files --stage.
                const diff = (visibility: string): Promise<Buffer> =>
                    run([
                        'diff-index',
                        '--cached',
                        visibility,
                        '--name-only',
                        '-z',
                        '--no-renames',
                        '--no-ext-diff',
                        '--no-textconv',
                        '--ignore-submodules=none',
                        head,
                        '--',
                    ]);
                if (
                    !(await diff('--ita-invisible-in-index')).equals(
                        await diff('--ita-visible-in-index'),
                    )
                )
                    unavailable();
                entries(stagedIndex, indexPattern, index);
                const others = records(
                    await run([
                        'ls-files',
                        '-z',
                        '--others',
                        '--exclude-standard',
                    ]),
                ).filter(allowed);
                const paths = new Set([
                    ...base.keys(),
                    ...index.keys(),
                    ...others,
                ]);
                if (paths.size > maxPaths) unavailable();
                // Include paths deleted from the index; ls-files --cached --ignored misses those.
                if (paths.size) {
                    const input = Buffer.from(
                        [...paths].map(path => `./${path}\0`).join(''),
                    );
                    if (input.length > maxInventory) unavailable();
                    const ignored = records(
                        await run(
                            ['check-ignore', '--no-index', '-z', '--stdin'],
                            maxInventory,
                            input,
                        ),
                    );
                    for (const record of ignored) {
                        const path = record.slice(2);
                        if (!record.startsWith('./') || !paths.has(path))
                            unavailable();
                        base.delete(path);
                        index.delete(path);
                        paths.delete(path);
                    }
                }

                const staged: Change[] = [];
                const working: Change[] = [];
                let payload = maxPayload;
                let scan = maxScan;
                const keep = (
                    layer: Change[],
                    path: string,
                    fileMode: Mode,
                    bytes: Buffer,
                ): void => {
                    payload -= bytes.length;
                    if (payload < 0) unavailable();
                    layer.push({ path, mode: fileMode, bytes });
                };
                for (const [path, entry] of base) {
                    mode(entry);
                    if (!index.has(path)) staged.push({ path, mode: null });
                }
                for (const [path, entry] of index) {
                    const prior = base.get(path);
                    const fileMode = mode(entry);
                    if (prior?.oid !== entry.oid || prior.mode !== fileMode) {
                        const bytes = await run(
                            ['cat-file', 'blob', entry.oid],
                            Math.min(maxFile, payload) + 1,
                        );
                        if (
                            bytes.length > maxFile ||
                            createHash(algorithm)
                                .update(`blob ${bytes.length}\0`)
                                .update(bytes)
                                .digest('hex') !== entry.oid
                        )
                            unavailable();
                        keep(staged, path, fileMode, bytes);
                    }
                }

                const read = async (
                    path: string,
                    entry?: Entry,
                ): Promise<void> => {
                    active.throwIfAborted();
                    const absolute = join(current.lane.path, path);
                    const file = await (async () => {
                        try {
                            // Do not follow a symlink in place of a tracked directory or take bytes from its target.
                            const stat = await lstat(absolute);
                            if (
                                !stat.isFile() ||
                                (await realpath(absolute)) !== absolute
                            ) {
                                if (entry) unavailable();
                                return;
                            }
                            return await open(
                                absolute,
                                constants.O_RDONLY |
                                    constants.O_NOFOLLOW |
                                    constants.O_NONBLOCK,
                            );
                        } catch (error) {
                            if (notFound(error)) return;
                            if (
                                !entry &&
                                error instanceof Error &&
                                'code' in error &&
                                error.code === 'ELOOP'
                            )
                                return;
                            throw error;
                        }
                    })();
                    if (!file) {
                        if (entry) working.push({ path, mode: null });
                        return;
                    }
                    try {
                        const stat = await file.stat({ bigint: true });
                        if (
                            !stat.isFile() ||
                            stat.nlink !== 1n ||
                            stat.dev.toString() !== current.lane.dev
                        ) {
                            if (entry) unavailable();
                            return;
                        }
                        if (
                            stat.size >
                            BigInt(
                                entry ? scan : Math.min(scan, maxFile, payload),
                            )
                        )
                            unavailable();
                        const size = Number(stat.size);
                        const hash = createHash(algorithm).update(
                            `blob ${size}\0`,
                        );
                        // Hash large unchanged files without retaining them. Changed large files are unsupported.
                        const bytes =
                            size <= maxFile ? Buffer.alloc(size) : undefined;
                        const chunk = Buffer.alloc(Math.min(64 * 1024, size));
                        for (let offset = 0; offset < size; ) {
                            active.throwIfAborted();
                            const { bytesRead } = await file.read(
                                chunk,
                                0,
                                Math.min(chunk.length, size - offset),
                                offset,
                            );
                            if (!bytesRead) unavailable();
                            hash.update(chunk.subarray(0, bytesRead));
                            bytes?.set(chunk.subarray(0, bytesRead), offset);
                            offset += bytesRead;
                        }
                        scan -= size;
                        const after = await file.stat({ bigint: true });
                        if (
                            stat.size !== after.size ||
                            stat.ctimeNs !== after.ctimeNs ||
                            stat.mtimeNs !== after.mtimeNs
                        )
                            unavailable();
                        const fileMode =
                            stat.mode & 0o100n ? '100755' : '100644';
                        if (
                            entry?.oid === hash.digest('hex') &&
                            entry.mode === fileMode
                        )
                            return;
                        if (!bytes) unavailable();
                        keep(working, path, fileMode, bytes);
                    } finally {
                        await file.close();
                    }
                };
                for (const [path, entry] of index) await read(path, entry);
                for (const path of others)
                    if (!index.has(path) && paths.has(path)) await read(path);
                if (
                    !(await run(indexArgs)).equals(stagedIndex) ||
                    (await resolveHead()) !== head ||
                    !(await pinned())
                )
                    unavailable();
                return { head, staged, working };
            },
        );
        await verify();
        return captured;
    } catch {
        // A failed advisory capture must never alter execution, fencing or the last good checkpoint.
        return undefined;
    }
}
