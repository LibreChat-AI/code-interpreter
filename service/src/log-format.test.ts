import { Writable } from 'stream';

import axios, { AxiosError } from 'axios';
import { expect, test } from 'bun:test';
import { createLogger, transports } from 'winston';

import { lineFormat } from './log-format';

const TOKEN = 'made-up-internal-token';

async function failedRequest(): Promise<unknown> {
  try {
    await axios.post('http://internal.invalid/sessions/x?signature=made-up-signature', {}, {
      headers: { 'X-CodeAPI-Internal-Token': TOKEN },
      adapter: (config) => Promise.reject(new AxiosError('Request failed with status code 500', 'ERR_BAD_RESPONSE', config, {}, {
        status: 500,
        statusText: 'Internal Server Error',
        headers: { 'x-upstream-token': TOKEN },
        config,
        data: { error: 'upstream' },
      })),
    });
  } catch (error) {
    return error;
  }
  throw new Error('Expected the request to fail');
}

async function lines(write: (logger: ReturnType<typeof createLogger>, error: unknown) => void): Promise<string> {
  let out = '';
  const stream = new Writable({ write(chunk: Buffer, _encoding, done): void { out += chunk.toString(); done(); } });
  const logger = createLogger({ format: lineFormat, transports: [new transports.Stream({ stream })] });
  write(logger, await failedRequest());
  await new Promise<void>(resolve => logger.on('finish', resolve).end());
  return out;
}

test('a failed request is logged by what failed, without the request it sent', async () => {
  for (const write of [
    (logger: ReturnType<typeof createLogger>, error: unknown): unknown => logger.error('Error processing continuation:', error),
    (logger: ReturnType<typeof createLogger>, error: unknown): unknown => logger.error('Error deleting session:', { error }),
  ]) {
    const out = await lines(write);
    expect(out).not.toContain(TOKEN);
    expect(out).not.toContain('made-up-signature');
    expect(out).toContain('Request failed with status code 500');
    expect(out).toContain('ERR_BAD_RESPONSE');
    expect(out).toContain('"status":500');
    expect(out).toContain('http://internal.invalid/sessions/x');
  }
});

test('other entries keep their fields', async () => {
  const out = await lines(logger => logger.info('Session deleted', { config: { headers: { kept: 'yes' } }, cleaned: 3 }));
  expect(JSON.parse(out)).toMatchObject({ message: 'Session deleted', cleaned: 3, config: { headers: { kept: 'yes' } } });
});
