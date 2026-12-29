import { timingSafeEqual, createHash } from 'crypto';
import type { NextFunction, Request, Response } from 'express';

/** Makes a service refuse to start instead of warning. */
export const REFUSE_PUBLIC_SECRETS_ENV = 'CODEAPI_REFUSE_PUBLIC_SECRETS';
/** Checks the Redis server's certificate when `REDIS_TLS=true`. */
export const REDIS_TLS_VERIFY_ENV = 'CODEAPI_REDIS_TLS_VERIFY';
/** When set, `/metrics` on the API port answers only to this bearer token. */
export const METRICS_TOKEN_ENV = 'CODEAPI_METRICS_TOKEN';

export class PublicDefaultsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicDefaultsError';
  }
}

/* What the chart and the Compose file print as defaults: the `changeme-…` and
 * `localdev…` values, the MinIO login, and the sample manifest key pair. */
const PUBLISHED_PREFIXES = ['changeme', 'localdev'];
const PUBLISHED_VALUES = new Set([
  'minioadmin',
  'MC4CAQAwBQYDK2VwBCIEIBoxzSJjQ5jTVyuohHtlD+uDGqv/tZ6hQS2CmxuOg2Wn',
  'MCowBQYDK2VwAyEAeY3PRoTS3adfU6E3gQUB5hSZdrdMSw6OrKkH4UhYh0U=',
]);

/** Only variables that hold a credential are looked at: a host named `localdev-1` is not one. */
const CREDENTIAL_NAME = /TOKEN|SECRET|PASSWORD|KEY|CREDENTIAL/i;

export function isPublished(value: string | undefined): boolean {
  const trimmed = value?.trim() ?? '';
  if (trimmed === '') return false;
  if (PUBLISHED_VALUES.has(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  return PUBLISHED_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/** Names, never values, of the variables that hold a value published in this repository. */
export function publishedNames(environment: NodeJS.ProcessEnv): string[] {
  return Object.keys(environment)
    .filter((name) => CREDENTIAL_NAME.test(name) && isPublished(environment[name]))
    .sort();
}

function list(names: string[], one: string, many: string): string {
  return `${names.join(', ')} ${names.length === 1 ? one : many}`;
}

/** Names what a service starts with that everyone can know or that leaves it
 * open: one warning, or a refusal with `CODEAPI_REFUSE_PUBLIC_SECRETS=true`.
 *
 * `required` are variables without which this service accepts every caller. */
export function checkDefaults(options: {
  warn: (message: string) => void;
  required?: string[];
  environment?: NodeJS.ProcessEnv;
}): void {
  const { warn, required = [], environment = process.env } = options;
  const published = publishedNames(environment);
  const missing = required.filter((name) => (environment[name]?.trim() ?? '') === '');
  const found: string[] = [];
  if (published.length > 0) {
    found.push(list(published, 'holds a value', 'hold values') + ' published with this project');
  }
  if (missing.length > 0) {
    found.push(list(missing, 'is', 'are') + ' not set, so this service accepts every caller on its internal routes');
  }
  if (found.length > 0) {
    const message = found.join('; ');
    if (environment[REFUSE_PUBLIC_SECRETS_ENV] === 'true') {
      throw new PublicDefaultsError(`${message}. Set your own values, or unset ${REFUSE_PUBLIC_SECRETS_ENV}.`);
    }
    // A later release refuses these outside local mode only. A service that is not told the mode says so.
    const later = environment.LOCAL_MODE === 'true' ? '' : ': a later release refuses to start with these unless LOCAL_MODE=true';
    warn(`${message}. Set your own values${later}. ${REFUSE_PUBLIC_SECRETS_ENV}=true refuses now.`);
  }
  if (environment.REDIS_TLS === 'true' && environment[REDIS_TLS_VERIFY_ENV] !== 'true') {
    warn(`REDIS_TLS is on without checking the server's certificate. ${REDIS_TLS_VERIFY_ENV}=true checks it; a later release checks it unless told otherwise.`);
  }
}

/** TLS options for a Redis connection, or `undefined` without `REDIS_TLS=true`. */
export function redisTls(environment: NodeJS.ProcessEnv = process.env): { rejectUnauthorized: boolean } | undefined {
  if (environment.REDIS_TLS !== 'true') return undefined;
  return { rejectUnauthorized: environment[REDIS_TLS_VERIFY_ENV] === 'true' };
}

function sameText(left: string, right: string): boolean {
  return timingSafeEqual(createHash('sha256').update(left).digest(), createHash('sha256').update(right).digest());
}

/** Lets every caller through without `CODEAPI_METRICS_TOKEN`, and only its bearer with it. */
export function metricsAuth(environment: NodeJS.ProcessEnv = process.env) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const token = environment[METRICS_TOKEN_ENV]?.trim() ?? '';
    if (token === '') {
      next();
      return;
    }
    const given = req.header('Authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? '';
    if (given === '' || !sameText(given, token)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    next();
  };
}
