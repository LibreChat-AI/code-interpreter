import { randomBytes } from 'node:crypto';
import {
    chmodSync, copyFileSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

interface Manifest {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
}

/** The nearest installed copy, found the way module resolution finds it. */
function installed(name: string, from: string): string | undefined {
    for (let directory = from; ; directory = dirname(directory)) {
        const candidate = join(directory, 'node_modules', name);
        if (lstatSync(candidate, { throwIfNoEntry: false })) return realpathSync(candidate);
        if (directory === dirname(directory)) return undefined;
    }
}

function detach(directory: string, uid: number): number {
    let count = 0;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        // Dependencies are visited as packages of their own.
        if (entry.isDirectory()) {
            if (entry.name !== 'node_modules') count += detach(path, uid);
            continue;
        }
        if (!entry.isFile()) continue;
        const metadata = lstatSync(path);
        // Commands run as this account, so they cannot change a file another account owns.
        if (metadata.nlink < 2 || metadata.uid !== uid) continue;
        const copy = join(directory, `.${randomBytes(8).toString('hex')}.private`);
        try {
            copyFileSync(path, copy);
            chmodSync(copy, metadata.mode & 0o777);
            renameSync(copy, path);
        } catch (error) {
            rmSync(copy, { force: true });
            throw new Error(
                `${path} is shared with a package cache, so a project could change the worker's own code, ` +
                'and it could not be replaced with a private copy. ' +
                'Reinstall with: bun add -g --backend=copyfile @librechat/code',
                { cause: error },
            );
        }
        count += 1;
    }
    return count;
}

/**
 * Give the worker its own copy of every installed file. Bun on Linux, and pnpm, hard link
 * packages to a shared cache, so a project that installs the same version holds the same
 * file: a sandboxed command that writes in that project would change code the worker runs
 * outside the sandbox. Returns the number of files replaced. Synchronous, because every
 * start waits for it and one stat at a time is several times faster that way.
 */
export function detachInstalledFiles(packageRoot: string): number {
    const uid = process.getuid?.();
    if (uid === undefined) return 0;
    const pending = [realpathSync(packageRoot)];
    const visited = new Set<string>();
    let count = 0;
    for (let root = pending.pop(); root !== undefined; root = pending.pop()) {
        if (visited.has(root)) continue;
        visited.add(root);
        count += detach(root, uid);
        const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Manifest;
        for (const name of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
            const dependency = installed(name, root);
            if (dependency) pending.push(dependency);
        }
    }
    return count;
}
