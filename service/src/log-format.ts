import { format } from 'winston';
import type { Logform } from 'winston';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** An HTTP client error as axios shapes it, or the copy of its fields a log call makes. */
function isRequestFailure(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && (value.name === 'AxiosError' || value.isAxiosError === true);
}

function summary(failure: Record<string, unknown>): Record<string, unknown> {
  const config = isRecord(failure.config) ? failure.config : {};
  const response = isRecord(failure.response) ? failure.response : {};
  return {
    code: failure.code,
    status: response.status ?? failure.status,
    method: config.method,
    url: typeof config.url === 'string' ? config.url.split('?')[0] : undefined,
  };
}

/**
 * A failed HTTP request is logged by what failed: message, code, status,
 * method and address. The request and response objects stay out of the line,
 * because their headers carry credentials.
 */
export const requestFailures = format((info) => {
  if (isRequestFailure(info)) {
    const fields = summary(info);
    delete info.config;
    delete info.request;
    delete info.response;
    Object.assign(info, fields);
  }
  for (const [key, value] of Object.entries(info)) {
    if (isRequestFailure(value)) {
      info[key] = { name: 'AxiosError', message: value.message, stack: value.stack, ...summary(value) };
    }
  }
  return info;
});

/** One JSON line per entry, shared by every service logger. */
export const lineFormat: Logform.Format = format.combine(
  format.timestamp(),
  format.errors({ stack: true }),
  requestFailures(),
  format.json(),
);
