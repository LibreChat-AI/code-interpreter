import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { callWithErrno } from './native-errno.js';

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;
export class ProcessLockBusyError extends Error {}
let binding:
  | Promise<{
      flock: (fd: number, operation: number) => number;
      eagain: number;
      errno: () => number;
    }>
  | undefined;

async function lockBinding() {
  binding ??= import('koffi').then(({ default: koffi }) => ({
    flock: koffi.load(null).func('int flock(int fd, int operation)'),
    eagain: koffi.os.errno.EAGAIN,
    errno: () => koffi.errno(),
  }));
  return await binding;
}

function tryLock(native: Awaited<ReturnType<typeof lockBinding>>, fd: number): boolean {
  const { result, errno } = callWithErrno(
    () => native.flock(fd, LOCK_EX | LOCK_NB), value => value !== 0, native.errno);
  if (result === 0) return true;
  if (errno === native.eagain) return false;
  throw new Error(`Conversation worktree lock failed with errno ${errno}`);
}

/** The caller owns the descriptor and releases the lock by closing it. */
export async function tryLockDescriptor(fd: number): Promise<boolean> {
  return tryLock(await lockBinding(), fd);
}

/** Process-lifetime advisory lock; the kernel releases it on crash or restart. */
export async function withProcessLock<T>(
  path: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
  wait = true,
): Promise<T> {
  signal?.throwIfAborted();
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw new Error('Conversation worktree locking requires a POSIX host');
  }
  const native = await lockBinding();
  const handle = await open(
    path,
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
    0o600
  );
  try {
    for (;;) {
      signal?.throwIfAborted();
      if (tryLock(native, handle.fd)) break;
      if (!wait) throw new ProcessLockBusyError('Process lock is active');
      await delay(50, undefined, { signal });
    }
    signal?.throwIfAborted();
    return await operation();
  } finally {
    native.flock(handle.fd, LOCK_UN);
    await handle.close();
  }
}

/** Non-blocking maintenance admission. Never masks operation errors as lock contention. */
export async function tryWithProcessLock<T>(path: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<{ acquired: true; value: T } | { acquired: false }> {
  try { return { acquired: true, value: await withProcessLock(path, operation, signal, false) }; }
  catch (error) { if (error instanceof ProcessLockBusyError) return { acquired: false }; throw error; }
}
