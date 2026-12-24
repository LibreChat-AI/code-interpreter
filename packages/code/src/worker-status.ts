import { rm } from 'node:fs/promises';

import { readPrivateJson, savePrivateJson } from './storage.js';

/** What a running worker last knew about its connection, for `lc-code status`. */
export interface WorkerStatus {
  version: 1;
  pid: number;
  connectedAt?: string;
  problem?: { at: string; message: string };
}

export function workerStatusPath(profilePath: string): string {
  return `${profilePath}.status.json`;
}

function isStatus(value: unknown): value is WorkerStatus {
  return typeof value === 'object' && value !== null && 'version' in value && value.version === 1 &&
    'pid' in value && typeof value.pid === 'number' && Number.isSafeInteger(value.pid) && value.pid > 0 &&
    (!('connectedAt' in value) || typeof value.connectedAt === 'string') &&
    (!('problem' in value) || (typeof value.problem === 'object' && value.problem !== null &&
      'at' in value.problem && typeof value.problem.at === 'string' &&
      'message' in value.problem && typeof value.problem.message === 'string'));
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Undefined when no worker runs, including after one was killed before it could clean up. */
export async function readWorkerStatus(profilePath: string): Promise<WorkerStatus | undefined> {
  const value = await readPrivateJson(workerStatusPath(profilePath), 16 * 1024).catch(() => undefined);
  return isStatus(value) && isRunning(value.pid) ? value : undefined;
}

export async function removeWorkerStatus(profilePath: string): Promise<void> {
  await rm(workerStatusPath(profilePath), { force: true });
}

/** Best effort and in order: a status that cannot be saved never affects the worker. */
export class WorkerStatusFile {
  private status: WorkerStatus = { version: 1, pid: process.pid };
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly profilePath: string) {}

  /** Every renewed registration reports this; only a change is written. */
  connected(): void {
    if (this.status.connectedAt && !this.status.problem) return;
    this.status = { version: 1, pid: process.pid, connectedAt: new Date().toISOString() };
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
