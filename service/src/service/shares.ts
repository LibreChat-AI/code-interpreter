import type { Response } from 'express';
import type { Leave } from '../active';
import type * as t from '../types';
import { env, jobCompletionWaitTimeoutMs } from '../config';
import { getExecutionIdentity } from '../execution-identity';
import { createActiveLimit } from '../active';
import { connection } from '../queue';
import logger from '../logger';

/** What a refused caller is told to wait. A run ends within seconds far more
 * often than within minutes, so a short wait is usually enough. */
const RETRY_SECONDS = 5;

/* LOCAL_MODE has one user for everybody, so a count per user would be a count
 * for the whole installation. */
const active = createActiveLimit({
  commands: connection,
  max: env.LOCAL_MODE ? 0 : env.EXEC_MAX_ACTIVE_PER_USER,
  ttlMs: jobCompletionWaitTimeoutMs(
    env.JOB_TIMEOUT,
    env.LAMBDA_MICROVM_LAUNCH_TIMEOUT_MS,
    env.EGRESS_GATEWAY_REVOKE_TIMEOUT_MS,
  ) + 30_000,
});

function user(req: t.AuthenticatedRequest, userId: string): string {
  const identity = getExecutionIdentity(req, userId);
  return `${identity.storageNamespace}:${identity.canonicalUserId}`;
}

/** Counts this request as one of the user's runs on the shared sandboxes, or
 * answers it. False means the response has been sent.
 *
 * The answer has the shape callers already read from the rate limit: the
 * agents SDK turns it into "Retry after N seconds" for the model. */
export async function admit(
  req: t.AuthenticatedRequest,
  res: Response,
  userId: string,
  entered: (leave: Leave) => void,
  always = false,
): Promise<boolean> {
  let leave: Leave | undefined;
  try {
    leave = await active.enter(user(req, userId), always);
  } catch (error) {
    logger.error('Could not count a run for its user', { error: (error as Error).message });
    res.status(500).json({ error: 'Internal server error' });
    return false;
  }
  if (leave != null) {
    entered(leave);
    return true;
  }
  logger.warn('Active run limit reached', {
    path: req.originalUrl,
    limit: env.EXEC_MAX_ACTIVE_PER_USER,
  });
  res.setHeader('Retry-After', RETRY_SECONDS.toString());
  res.status(429).json({
    error: 'rate_limited',
    message: `${env.EXEC_MAX_ACTIVE_PER_USER} runs of this user are waiting or running. Please retry in ${RETRY_SECONDS} seconds.`,
    retry_after_seconds: RETRY_SECONDS,
  });
  return false;
}

/** Logs a count that could not be ended; it ends by itself when its time is up. */
export function leaveFailed(error: unknown): void {
  logger.warn('Could not end the count of a run', { error: (error as Error).message });
}

/** Answers 413 when `code` is above the limit. True means the response has been sent. */
export function refuseLargeCode(code: string, res: Response): boolean {
  const max = env.EXEC_MAX_CODE_BYTES;
  if (max <= 0 || code.length * 3 <= max) return false;
  const bytes = Buffer.byteLength(code, 'utf8');
  if (bytes <= max) return false;
  res.status(413).json({ error: `code is ${bytes} bytes; the limit is ${max} bytes` });
  return true;
}
