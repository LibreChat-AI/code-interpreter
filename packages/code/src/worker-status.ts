import { lstat, rm } from 'node:fs/promises';

import { tryWithProcessLock, withProcessLock } from './process-lock.js';
import { readPrivateJson, savePrivateJson } from './storage.js';

/** What a running worker last knew about its connection, for `lc-code status`. */
export interface WorkerStatus {
  version: 1;
  /** What this worker may do. The saved profile can already say something else. */
  access?: string;
  connectedAt?: string;
  problem?: { at: string; message: string };
}

export function workerStatusPath(profilePath: string): string {
  return `${profilePath}.status.json`;
}

function isStatus(value: unknown): value is WorkerStatus {
  return typeof value === 'object' && value !== null && 'version' in value && value.version === 1 &&
    (!('access' in value) || typeof value.access === 'string') &&
    (!('connectedAt' in value) || typeof value.connectedAt === 'string') &&
    (!('problem' in value) || (typeof value.problem === 'object' && value.problem !== null &&
      'at' in value.problem && typeof value.problem.at === 'string' &&
      'message' in value.problem && typeof value.problem.message === 'string'));
}

/** Held by a worker for as long as its process lives, from before it reads its key. */
export function workerLockPath(profilePath: string): string {
  return `${profilePath}.run.lock`;
}

/** Runs the worker of a profile, or fails when it already runs. */
export async function asOnlyWorker(profilePath: string, operation: () => Promise<void>): Promise<void> {
  // `lc-code status` holds the lock for a moment, and a stopping worker may still be closing.
  const waiting = new AbortController();
  const timer = setTimeout(() => waiting.abort(), 3_000);
  try {
    await withProcessLock(workerLockPath(profilePath), async () => {
      clearTimeout(timer);
      await removeWorkerStatus(profilePath);
      await operation();
    }, waiting.signal);
  } catch (error) {
    throw waiting.signal.aborted ? new Error('Another lc-code run already uses this profile') : error;
  } finally {
    clearTimeout(timer);
  }
}

/** Runs the operation while no worker can start, or returns false when one is running. */
export async function whileWorkerStopped(profilePath: string, operation: () => Promise<void>): Promise<boolean> {
  return (await tryWithProcessLock(workerLockPath(profilePath), operation)).acquired;
}

/** Undefined when no worker runs. A running one that has not connected yet has an empty status. */
export async function readWorkerStatus(profilePath: string): Promise<WorkerStatus | undefined> {
  const lock = await lstat(workerLockPath(profilePath)).catch(() => undefined);
  if (!lock || await whileWorkerStopped(profilePath, async () => undefined)) return undefined;
  const value = await readPrivateJson(workerStatusPath(profilePath), 16 * 1024).catch(() => undefined);
  return isStatus(value) ? value : { version: 1 };
}

export async function removeWorkerStatus(profilePath: string): Promise<void> {
  await rm(workerStatusPath(profilePath), { force: true });
}

/** Best effort and in order: a status that cannot be saved never affects the worker. */
export class WorkerStatusFile {
  private status: WorkerStatus;
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly profilePath: string, access: string) {
    this.status = { version: 1, access };
    this.save();
  }

  /** Every renewed registration reports this; only a change is written. */
  connected(): void {
    if (this.status.connectedAt && !this.status.problem) return;
    this.status = { version: 1, access: this.status.access, connectedAt: new Date().toISOString() };
    this.save();
  }

  problem(message: string): void {
    this.status = { ...this.status, problem: { at: new Date().toISOString(), message: message.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 300) } };
    this.save();
  }

  async close(): Promise<void> {
    await this.writes;
    await removeWorkerStatus(this.profilePath).catch(() => undefined);
  }

  private save(): void {
    const status = this.status;
    this.writes = this.writes.then(() => savePrivateJson(workerStatusPath(this.profilePath), status)).catch(() => undefined);
  }
}
