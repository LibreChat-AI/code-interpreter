import type { BucketItem, Client } from 'minio';
import type IORedis from 'ioredis';
import { canonicalObjectId, legacyObjectId } from './file-object-resolver';
import { sessionCacheKey } from './session-ownership';
import logger from './fileServerLogger';
import { isValidId } from './utils';

/**
 * Optional clean-up of stored files by age.
 *
 * An object is removed only when it has the file server's own key layout, is
 * older than the retention age, and belongs to a session that is no longer
 * live. Everything else in the bucket is left alone.
 */

export const FILE_RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;
const REMOVE_CONCURRENCY = 8;

/** Never shorter than the time a stored file stays readable. */
export function fileRetentionSeconds(days: number, sessionCacheTtl: number): number {
  if (!Number.isFinite(days) || days <= 0) {
    throw new Error('CODEAPI_FILE_RETENTION_DAYS must be a positive number of days');
  }
  return Math.max(Math.floor(days * 86_400), sessionCacheTtl);
}

/**
 * The session an object belongs to, or undefined when the file server did not
 * write it. Session checkpoints can share this bucket under a prefix that only
 * the worker knows, so they are recognised by what they are not: their keys do
 * not consist of a 21-character session id and a 21-character file id.
 */
export function storedFileSession(key: string): string | undefined {
  const session = key.split('/', 1)[0];
  if (!isValidId(session)) return undefined;
  const id = canonicalObjectId(key) ?? legacyObjectId(key, session);
  return isValidId(id) ? session : undefined;
}

export interface FileRetentionOptions {
  storage: Pick<Client, 'listObjects' | 'removeObject'>;
  redis: Pick<IORedis, 'exists' | 'set'>;
  bucket: string;
  retentionSeconds: number;
}

export interface FileRetentionResult {
  removed: number;
  failed: number;
}

export async function sweepStoredFiles(
  { storage, redis, bucket, retentionSeconds }: FileRetentionOptions,
  signal?: AbortSignal,
): Promise<FileRetentionResult> {
  const cutoff = Date.now() - retentionSeconds * 1000;
  const result: FileRetentionResult = { removed: 0, failed: 0 };

  const removeExpired = async (key: string, session: string): Promise<void> => {
    try {
      // A live session can still read its files and replace them under the same key.
      if (await redis.exists(sessionCacheKey(session)) !== 0) return;
      await storage.removeObject(bucket, key);
      result.removed += 1;
    } catch (error) {
      result.failed += 1;
      if (result.failed === 1) logger.warn('Could not remove an expired file', { error, key });
    }
  };

  // Keeps at most one batch in memory, however many files have expired.
  let batch: Promise<void>[] = [];
  const objects: AsyncIterable<BucketItem> = storage.listObjects(bucket, '', true);
  for await (const { name, lastModified } of objects) {
    if (signal?.aborted === true) break;
    if (name == null || lastModified == null || !(lastModified.getTime() < cutoff)) continue;
    const session = storedFileSession(name);
    if (session == null) continue;
    batch.push(removeExpired(name, session));
    if (batch.length === REMOVE_CONCURRENCY) {
      await Promise.all(batch);
      batch = [];
    }
  }
  await Promise.all(batch);
  return result;
}

/**
 * Sweep now and then periodically. The first file server to claim an interval
 * in Redis does the work and the others skip it. The claim only saves work:
 * removing an object twice is harmless, so overlapping sweeps are safe.
 */
export function startFileRetention(options: FileRetentionOptions): () => void {
  const controller = new AbortController();
  const run = async (): Promise<void> => {
    try {
      const claim = await options.redis.set(
        `codeapi:file-retention:${options.bucket}`,
        '1',
        'PX',
        // Expires before this server's next turn, so a single server never skips one.
        FILE_RETENTION_INTERVAL_MS * 0.9,
        'NX',
      );
      if (claim !== 'OK' || controller.signal.aborted) return;
      const result = await sweepStoredFiles(options, controller.signal);
      logger.info('Expired file clean-up finished', { ...result });
    } catch (error) {
      if (!controller.signal.aborted) logger.error('Expired file clean-up failed', { error });
    }
  };
  const timer = setInterval(() => void run(), FILE_RETENTION_INTERVAL_MS);
  timer.unref();
  void run();
  return () => {
    controller.abort();
    clearInterval(timer);
  };
}
