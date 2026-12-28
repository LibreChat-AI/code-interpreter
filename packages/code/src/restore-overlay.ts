import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';

import { systemGitExecutable } from './linked-worktree-git-guard.js';
import { mkdir, open, readdir, withWorkspaceRoot } from './root-access.js';

import type { WorkspaceRootIdentity } from './root-identity.js';
import type {
    CheckpointGit,
    WorktreeCheckpoint,
} from './worktree-checkpoint.js';

const inventory = 512 * 1024;
const maxPaths = 4096;
const maxTree = 64 * 1024 * 1024;
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const excluded =
    /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.ssh|\.aws|\.gnupg|\.cache|\.npm-cache|node_modules|credentials(?:\.json)?|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx))$/i;

type Change = WorktreeCheckpoint['staged'][number];
type Mode = Exclude<Change['mode'], null>;
type Blob = { mode: Mode; oid: string; size: number };
type File = Blob | { mode: Mode; bytes: Buffer };
type Plan = {
    index: ReadonlyMap<string, File>;
    files: ReadonlyMap<string, File>;
};

async function statIfPresent(path: string) {
    try {
        return await lstat(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
}

function invalid(): never {
    throw new Error('Unsupported worktree restore data or Git state');
}

function pathParts(path: string, overlay = false): string[] {
    if (
        typeof path !== 'string' ||
        path.length > 1024 ||
        Buffer.byteLength(path) > 1024 ||
        /[\0\\:]/.test(path) ||
        Buffer.from(path).toString() !== path
    )
        invalid();
    const parts = path.split('/');
    if (
        parts.length > 32 ||
        parts.some(
            part =>
                !part ||
                Buffer.byteLength(part) > 255 ||
                /^(?:\.{1,2}|\.git|\.worktrees)$/i.test(part) ||
                (overlay && excluded.test(part))
        )
    )
        invalid();
    return parts;
}

/** Validate and snapshot the decoded private artifact before the first await or target write. */
export function restoreData(data: WorktreeCheckpoint): WorktreeCheckpoint {
    if (
        !data ||
        typeof data.head !== 'string' ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(data.head)
    )
        invalid();
    let bytes = 8 * 1024 * 1024;
    let index = 0;
    const layer = (changes: Change[]): Change[] => {
        if (!Array.isArray(changes) || changes.length > maxPaths) invalid();
        const seen = new Set<string>();
        return changes.map(change => {
            if (!change) invalid();
            const { path, mode } = change;
            pathParts(path, true);
            if (seen.has(path)) invalid();
            seen.add(path);
            index += Buffer.byteLength(path) + data.head.length + 9;
            if (index > inventory) invalid();
            if (mode === null) return { path, mode };
            if (
                (mode !== '100644' && mode !== '100755') ||
                !Buffer.isBuffer(change.bytes) ||
                change.bytes.length > 2 * 1024 * 1024 ||
                (bytes -= change.bytes.length) < 0
            )
                invalid();
            return { path, mode, bytes: Buffer.from(change.bytes) };
        });
    };
    return {
        head: data.head,
        staged: layer(data.staged),
        working: layer(data.working),
    };
}

export function restoreGit(root: string): CheckpointGit {
    return async (args, limits) => {
        limits.signal.throwIfAborted();
        const executable = await systemGitExecutable();
        limits.signal.throwIfAborted();
        return awaitRestoreGitExit((complete) => {
            const child = execFile(
                executable,
                [
                    '--no-optional-locks',
                    '--no-replace-objects',
                    '-c',
                    'core.hooksPath=/dev/null',
                    '-c',
                    'core.fsmonitor=false',
                    '-c',
                    'core.untrackedCache=false',
                    '-c',
                    'core.splitIndex=false',
                    '-c',
                    'core.fsync=loose-object,index',
                    '-c',
                    'core.fsyncMethod=fsync',
                    '-c',
                    'maintenance.auto=false',
                    '-c',
                    'gc.auto=0',
                    ...args,
                ],
                {
                    cwd: root,
                    encoding: 'buffer',
                    maxBuffer: limits.maxBytes,
                    signal: limits.signal,
                    timeout: 5000,
                    killSignal: 'SIGKILL',
                    env: {
                        PATH: '/usr/bin:/bin',
                        LC_ALL: 'C',
                        GIT_CONFIG_NOSYSTEM: '1',
                        GIT_CONFIG_GLOBAL: '/dev/null',
                        GIT_TERMINAL_PROMPT: '0',
                        GIT_NO_LAZY_FETCH: '1',
                        GIT_ALLOW_PROTOCOL: '',
                    },
                },
                (error, stdout) => {
                    if (
                        !error ||
                        (args[0] === 'check-ignore' &&
                            error.code === 1 &&
                            !stdout.length)
                    )
                        complete(undefined, stdout);
                    else
                        complete(new Error('Worktree restore Git operation failed'));
                }
            );
            child.stdin?.on('error', () => {});
            child.stdin?.end(limits.input);
            return child;
        });
    };
}

/** The execFile callback may report cancellation before the Git writer exits. */
export function awaitRestoreGitExit(
    start: (complete: (error?: Error, stdout?: Buffer) => void) => { once(event: 'close', listener: () => void): void }
): Promise<Buffer> {
    let closed: Promise<void> = Promise.resolve();
    const result = new Promise<Buffer>((resolve, reject) => {
        const child = start((error, stdout) => {
            if (error) reject(error);
            else resolve(stdout ?? Buffer.alloc(0));
        });
        // A child error is not close. Keep the reservation until all child I/O closes.
        closed = new Promise<void>((resolve) => {
            child.once('close', () => resolve());
        });
    });
    return result.finally(() => closed);
}

export async function assertRestorePin(
    git: CheckpointGit,
    head: string,
    signal: AbortSignal
): Promise<void> {
    const ref = `refs/librechat/checkpoints/${head}`;
    if (
        (
            await git(
                [
                    'for-each-ref',
                    '--count=1',
                    '--format=%(refname) %(objectname) %(symref)',
                    ref,
                ],
                { maxBytes: 512, signal }
            )
        ).toString() !== `${ref} ${head} \n`
    )
        invalid();
}

function blobId(head: string, bytes: Buffer): string {
    return createHash(head.length === 40 ? 'sha1' : 'sha256')
        .update(`blob ${bytes.length}\0`)
        .update(bytes)
        .digest('hex');
}

function validateTree(files: ReadonlyMap<string, File>): void {
    if (files.size > maxPaths) invalid();
    const paths = new Map<string, string>();
    for (const path of files.keys()) {
        let prefix = '';
        for (const part of pathParts(path)) {
            if (files.has(prefix)) invalid();
            prefix += prefix ? `/${part}` : part;
            const folded = prefix.toLowerCase();
            const prior = paths.get(folded);
            if (prior !== undefined && prior !== prefix) invalid();
            paths.set(folded, prefix);
            if (paths.size > maxPaths * 2) invalid();
        }
    }
}

export async function assertRestoreConfig(
    git: CheckpointGit,
    configPath: string,
    signal: AbortSignal
): Promise<void> {
    // Read the repository config as data, with includes disabled. Refuse modes which can
    // redirect Git away from the admitted checkout or change index representation.
    const config = decode.decode(
        await git(
            [
                'config',
                '--file',
                configPath,
                '--no-includes',
                '--null',
                '--list',
            ],
            { maxBytes: inventory, signal }
        )
    );
    for (const entry of config.split('\0')) {
        const key = entry.split('\n', 1)[0].toLowerCase();
        if (
            /^(?:include(?:if)?\.|core\.(?:worktree|attributesfile|excludesfile|sparsecheckout(?:cone)?)$|extensions\.(?:worktreeconfig|partialclone)$|index\.sparse$|remote\..*\.promisor$)/.test(
                key
            )
        )
            invalid();
    }
}

export async function planRestore(
    git: CheckpointGit,
    data: WorktreeCheckpoint,
    signal: AbortSignal
): Promise<Plan> {
    await assertRestorePin(git, data.head, signal);
    const raw = decode.decode(
        await git(['ls-tree', '-r', '-l', '-z', '--full-tree', data.head], {
            maxBytes: inventory,
            signal,
        })
    );
    if (raw && !raw.endsWith('\0')) invalid();
    const base = new Map<string, File>();
    const record = new RegExp(
        `^(100644|100755) blob ([a-f0-9]{${data.head.length}}) +([0-9]+)$`
    );
    let size = 0;
    for (const line of raw.split('\0').slice(0, -1)) {
        const tab = line.indexOf('\t');
        const match = tab < 0 ? null : record.exec(line.slice(0, tab));
        if (!match) invalid();
        const path = line.slice(tab + 1);
        if (base.has(path)) invalid();
        const length = Number(match[3]);
        if ((size += length) > maxTree) invalid();
        base.set(path, { mode: match[1] as Mode, oid: match[2], size: length });
    }
    validateTree(base);
    const apply = (tree: Map<string, File>, changes: Change[]) => {
        for (const change of changes) {
            if (change.mode === null) {
                if (!tree.delete(change.path)) invalid();
            } else tree.set(change.path, change);
        }
        validateTree(tree);
    };
    apply(base, data.staged);
    const files = new Map(base);
    apply(files, data.working);
    return { index: base, files };
}

export async function materializeRestore(
    git: CheckpointGit,
    root: WorkspaceRootIdentity,
    objectRoot: string,
    data: WorktreeCheckpoint,
    files: ReadonlyMap<string, File>,
    signal: AbortSignal
): Promise<Set<string>> {
    const run = (args: string[], maxBytes: number, input?: Buffer) =>
        git(args, { maxBytes, signal, input });
    const objects = new Set<string>();
    const changes: string[] = [];
    // read-tree without -u never checks out files. hash-object --stdin writes the
    // literal blob, not the result of a repository clean/smudge/process filter.
    await run(['read-tree', '--reset', data.head], 128);
    for (const change of data.staged) {
        if (change.mode === null) {
            changes.push(`0 ${'0'.repeat(data.head.length)}\t${change.path}\0`);
            continue;
        }
        const expected = blobId(data.head, change.bytes);
        const prefix = expected.slice(0, 2);
        const directory = join(objectRoot, prefix);
        const info = await statIfPresent(directory);
        if (info && !info.isDirectory()) invalid();
        const existing = await statIfPresent(
            join(directory, expected.slice(2))
        );
        if (existing && (!existing.isFile() || existing.nlink !== 1)) invalid();
        const oid = (
            await run(['hash-object', '-w', '--stdin'], 128, change.bytes)
        )
            .toString()
            .trim();
        if (oid !== expected) invalid();
        objects.add(prefix);
        changes.push(`${change.mode} ${oid}\t${change.path}\0`);
    }
    if (changes.length) {
        const index = Buffer.from(changes.join(''));
        await run(['update-index', '-z', '--index-info'], 128, index);
    }
    const blobs = [...files.values()].filter(
        (file): file is Blob => 'oid' in file
    );
    const batch = blobs.length
        ? await run(
              ['cat-file', '--batch'],
              maxTree + inventory,
              Buffer.from(blobs.map(blob => `${blob.oid}\n`).join(''))
          )
        : Buffer.alloc(0);
    let offset = 0;
    const directories = new Set([root.path]);
    await withWorkspaceRoot(root.path, root, async () => {
        for (const [path, file] of files) {
            signal.throwIfAborted();
            const parts = pathParts(path);
            let parent = root.path;
            for (const part of parts.slice(0, -1)) {
                parent = join(parent, part);
                if (directories.has(parent)) continue;
                await mkdir(parent, 0o755);
                directories.add(parent);
            }
            let bytes: Buffer;
            if ('oid' in file) {
                const header = Buffer.from(`${file.oid} blob ${file.size}\n`);
                if (
                    !batch
                        .subarray(offset, offset + header.length)
                        .equals(header)
                )
                    invalid();
                offset += header.length;
                bytes = batch.subarray(offset, offset + file.size);
                offset += file.size;
                if (
                    batch[offset++] !== 10 ||
                    blobId(data.head, bytes) !== file.oid
                )
                    invalid();
            } else bytes = file.bytes;
            const mode = file.mode === '100755' ? 0o755 : 0o644;
            const handle = await open(
                join(root.path, path),
                constants.O_WRONLY |
                    constants.O_CREAT |
                    constants.O_EXCL |
                    constants.O_NOFOLLOW,
                mode
            );
            try {
                await handle.writeFile(bytes);
                await handle.chmod(mode);
                await handle.sync();
            } finally {
                await handle.close();
            }
        }
        if (offset !== batch.length) invalid();
        for (const directory of [...directories].reverse()) {
            const handle = await open(
                directory,
                constants.O_RDONLY |
                    constants.O_DIRECTORY |
                    constants.O_NOFOLLOW
            );
            try {
                await handle.sync();
            } finally {
                await handle.close();
            }
        }
    });
    return objects;
}

export function sameRestoreData(
    expected: WorktreeCheckpoint,
    actual: WorktreeCheckpoint
): boolean {
    const equal = (a: Change[], b: Change[]) => {
        if (a.length !== b.length) return false;
        const index = new Map(b.map(change => [change.path, change]));
        return a.every(change => {
            const other = index.get(change.path);
            return (
                other?.mode === change.mode &&
                (change.mode === null ||
                    ('bytes' in other && change.bytes.equals(other.bytes)))
            );
        });
    };
    return (
        expected.head === actual.head &&
        equal(expected.staged, actual.staged) &&
        equal(expected.working, actual.working)
    );
}

/** Reject extraneous entries as well as drift hidden by Git ignore or checkpoint exclusions. */
export async function verifyRestoreFiles(
    root: WorkspaceRootIdentity,
    head: string,
    files: ReadonlyMap<string, File>,
    signal: AbortSignal
): Promise<void> {
    const directories = new Map<string, Set<string>>([['', new Set(['.git'])]]);
    for (const path of files.keys()) {
        let parent = '';
        for (const part of pathParts(path)) {
            const entries = directories.get(parent) ?? new Set();
            entries.add(part);
            directories.set(parent, entries);
            parent = parent ? `${parent}/${part}` : part;
        }
    }
    await withWorkspaceRoot(root.path, root, async () => {
        for (const [path, expected] of directories) {
            signal.throwIfAborted();
            const entries = await readdir(join(root.path, path), expected.size);
            if (
                entries.length !== expected.size ||
                entries.some(entry => !expected.has(entry))
            )
                invalid();
        }
        const chunk = Buffer.alloc(64 * 1024);
        for (const [path, entry] of files) {
            signal.throwIfAborted();
            const handle = await open(
                join(root.path, path),
                constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
            );
            try {
                const info = await handle.stat({ bigint: true });
                const { size, mode, nlink, dev } = info;
                const length = 'oid' in entry ? entry.size : entry.bytes.length;
                if (
                    !info.isFile() ||
                    nlink !== 1n ||
                    dev.toString() !== root.dev ||
                    size !== BigInt(length) ||
                    (mode & 0o7777n) !==
                        (entry.mode === '100755' ? 0o755n : 0o644n)
                )
                    invalid();
                const hash =
                    'oid' in entry
                        ? createHash(
                              head.length === 40 ? 'sha1' : 'sha256'
                          ).update(`blob ${length}\0`)
                        : undefined;
                for (let offset = 0; offset < length; ) {
                    signal.throwIfAborted();
                    const { bytesRead } = await handle.read(
                        chunk,
                        0,
                        Math.min(chunk.length, length - offset),
                        offset
                    );
                    if (!bytesRead) invalid();
                    const bytes = chunk.subarray(0, bytesRead);
                    if (hash) hash.update(bytes);
                    else if (
                        'bytes' in entry &&
                        !bytes.equals(
                            entry.bytes.subarray(offset, offset + bytesRead)
                        )
                    )
                        invalid();
                    offset += bytesRead;
                }
                if ('oid' in entry && hash?.digest('hex') !== entry.oid)
                    invalid();
            } finally {
                await handle.close();
            }
        }
    });
}

export async function verifyRestoreIndex(
    git: CheckpointGit,
    head: string,
    index: ReadonlyMap<string, File>,
    signal: AbortSignal
): Promise<void> {
    const raw = decode.decode(
        await git(['ls-files', '-v', '--stage', '-z'], {
            maxBytes: inventory,
            signal,
        })
    );
    if (raw && !raw.endsWith('\0')) invalid();
    const entries = raw.split('\0').slice(0, -1);
    if (entries.length !== index.size) invalid();
    const seen = new Set<string>();
    for (const entry of entries) {
        const tab = entry.indexOf('\t');
        if (tab < 0) invalid();
        const path = entry.slice(tab + 1);
        const file = index.get(path);
        if (!file || seen.has(path)) invalid();
        seen.add(path);
        const oid = 'oid' in file ? file.oid : blobId(head, file.bytes);
        if (entry.slice(0, tab) !== `H ${file.mode} ${oid} 0`) invalid();
    }
}
