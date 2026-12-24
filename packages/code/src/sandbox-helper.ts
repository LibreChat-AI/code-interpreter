import { lstat, realpath } from 'node:fs/promises';

import { getApplySeccompBinaryPath } from '@anthropic-ai/sandbox-runtime/dist/sandbox/generate-seccomp-filter.js';

import { WorkspaceToolError } from './workspace.js';

/**
 * The program that blocks Unix sockets on Linux. It starts inside the sandbox, so an
 * installation under the hidden home directory has to reveal this one file. Refuses a file
 * that something other than this account's own unsandboxed processes could have changed:
 * whoever replaces it chooses whether the next command is filtered.
 */
export async function sandboxHelperPath(): Promise<string | undefined> {
    const located = getApplySeccompBinaryPath();
    if (!located) return undefined;
    const path = await realpath(located);
    const metadata = await lstat(path);
    const uid = process.getuid?.();
    if (
        !metadata.isFile() ||
        metadata.nlink !== 1 ||
        (metadata.mode & 0o002) !== 0 ||
        (metadata.uid !== 0 && metadata.uid !== uid)
    ) {
        throw new WorkspaceToolError(
            `The sandbox helper ${path} is shared with a package cache or writable by other accounts. ` +
                'Start the worker with lc-code, or reinstall @librechat/code',
            'COMMAND_UNAVAILABLE',
        );
    }
    return path;
}
