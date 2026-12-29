import { expect, test } from 'bun:test';
import express from 'express';
import type { AddressInfo } from 'net';
import { resolve } from 'path';
import { checkDefaults, metricsAuth, publishedNames, PublicDefaultsError, redisTls } from './defaults';

const published = {
  CODEAPI_INTERNAL_SERVICE_TOKEN: 'localdev-internal-service-token',
  CODEAPI_EGRESS_GRANT_SECRET: 'changeme-egress-grant-secret-32-bytes-minimum',
  REDIS_PASSWORD: 'localdev',
  MINIO_SECRET_KEY: 'minioadmin',
  CODEAPI_EXECUTION_MANIFEST_PRIVATE_KEY: 'MC4CAQAwBQYDK2VwBCIEIBoxzSJjQ5jTVyuohHtlD+uDGqv/tZ6hQS2CmxuOg2Wn',
  SANDBOX_EXECUTION_MANIFEST_PUBLIC_KEY: 'MCowBQYDK2VwAyEAeY3PRoTS3adfU6E3gQUB5hSZdrdMSw6OrKkH4UhYh0U=',
};
const own = {
  CODEAPI_INTERNAL_SERVICE_TOKEN: 'k3J9-own-token-own-token-own-token-own',
  REDIS_PASSWORD: 'correct horse battery staple',
  NOTE: 'please changeme later',
  HOSTNAME: 'localdev-1',
  SECRET_NOTE: 'my changeme is gone',
  EMPTY: '',
};

function notices(environment: NodeJS.ProcessEnv, required?: string[]): string[] {
  const warned: string[] = [];
  checkDefaults({ warn: (message) => warned.push(message), required, environment });
  return warned;
}

test('every published value is named by its variable, and no value is printed', () => {
  expect(publishedNames({ ...own, ...published })).toEqual(Object.keys(published).sort());
  expect(publishedNames(own)).toEqual([]);
  const [warning, ...rest] = notices({ ...published });
  expect(rest).toEqual([]);
  for (const [name, value] of Object.entries(published)) {
    expect(warning).toContain(name);
    expect(warning).not.toContain(value);
  }
  expect(warning).toContain('a later release refuses to start with these unless LOCAL_MODE=true');

  // Local mode is not part of that later default, so the line does not announce it there.
  const [local, ...others] = notices({ ...published, LOCAL_MODE: 'true' });
  expect(others).toEqual([]);
  expect(local).toContain(Object.keys(published)[0]);
  expect(local).not.toContain('later release');
  expect(local).toContain('CODEAPI_REFUSE_PUBLIC_SECRETS=true refuses now');
});

test('a service with its own values starts without a notice', () => {
  expect(notices(own, ['CODEAPI_INTERNAL_SERVICE_TOKEN'])).toEqual([]);
});

test('a missing token that leaves internal routes open is named', () => {
  const [warning] = notices({ CODEAPI_INTERNAL_SERVICE_TOKEN: ' ' }, ['CODEAPI_INTERNAL_SERVICE_TOKEN']);
  expect(warning).toContain('CODEAPI_INTERNAL_SERVICE_TOKEN is not set');
  expect(notices({}, [])).toEqual([]);
});

test('CODEAPI_REFUSE_PUBLIC_SECRETS=true refuses instead of warning', () => {
  const refuse = { CODEAPI_REFUSE_PUBLIC_SECRETS: 'true' };
  expect(() => notices({ ...refuse, REDIS_PASSWORD: 'localdev' })).toThrow(PublicDefaultsError);
  expect(() => notices({ ...refuse }, ['CODEAPI_INTERNAL_SERVICE_TOKEN'])).toThrow(/CODEAPI_INTERNAL_SERVICE_TOKEN is not set/);
  expect(notices({ ...refuse, ...own }, ['CODEAPI_INTERNAL_SERVICE_TOKEN'])).toEqual([]);
  expect(notices({ CODEAPI_REFUSE_PUBLIC_SECRETS: 'false', REDIS_PASSWORD: 'localdev' })).toHaveLength(1);
});

test('Redis TLS checks the certificate only when asked, and says so when it does not', () => {
  expect(redisTls({})).toBeUndefined();
  expect(redisTls({ REDIS_TLS: 'true' })).toEqual({ rejectUnauthorized: false });
  expect(redisTls({ REDIS_TLS: 'true', CODEAPI_REDIS_TLS_VERIFY: 'true' })).toEqual({ rejectUnauthorized: true });
  expect(notices({ REDIS_TLS: 'true' })).toHaveLength(1);
  expect(notices({ REDIS_TLS: 'true' })[0]).toContain('CODEAPI_REDIS_TLS_VERIFY=true');
  expect(notices({ REDIS_TLS: 'true', CODEAPI_REDIS_TLS_VERIFY: 'true' })).toEqual([]);
  expect(notices({})).toEqual([]);
});

test('/metrics is open without a token and answers only its bearer with one', async () => {
  async function statuses(environment: NodeJS.ProcessEnv, headers: Record<string, string>[]): Promise<number[]> {
    const app = express();
    app.get('/metrics', metricsAuth(environment), (_req, res) => { res.send('metrics'); });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((done) => server.once('listening', done));
    const { port } = server.address() as AddressInfo;
    try {
      const seen: number[] = [];
      for (const header of headers) {
        seen.push((await fetch(`http://127.0.0.1:${port}/metrics`, { headers: header })).status);
      }
      return seen;
    } finally {
      server.close();
    }
  }
  expect(await statuses({}, [{}])).toEqual([200]);
  expect(await statuses({ CODEAPI_METRICS_TOKEN: 'scrape-token' }, [
    {},
    { Authorization: 'Bearer wrong' },
    { Authorization: 'Basic scrape-token' },
    { Authorization: 'Bearer scrape-token' },
  ])).toEqual([401, 401, 401, 200]);
});

async function freePort(): Promise<number> {
  const server = express().listen(0, '127.0.0.1');
  await new Promise((done) => server.once('listening', done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

test('a service started without its internal token refuses to start when told to refuse', async () => {
  async function start(refuse: string): Promise<{ exitCode: number; output: string }> {
    const child = Bun.spawn([process.execPath, '-e', `
      import { mock } from 'bun:test';
      import RedisMock from 'ioredis-mock';
      mock.module('ioredis', () => ({ default: RedisMock, Redis: RedisMock }));
      await import('./src/tool-call-server');
      console.log('STARTED');
      process.exit(0);
    `], {
      cwd: resolve(__dirname, '..'),
      env: {
        ...process.env,
        CODEAPI_REFUSE_PUBLIC_SECRETS: refuse,
        CODEAPI_INTERNAL_SERVICE_TOKEN: '',
        TOOL_CALL_SERVER_PORT: String(await freePort()),
        REDIS_PASSWORD: '',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { exitCode, output: `${stdout}\n${stderr}` };
  }
  const warned = await start('false');
  expect(warned.exitCode, warned.output).toBe(0);
  expect(warned.output).toContain('STARTED');
  expect(warned.output).toContain('CODEAPI_INTERNAL_SERVICE_TOKEN is not set');

  const refused = await start('true');
  expect(refused.exitCode).not.toBe(0);
  expect(refused.output).not.toContain('STARTED');
  expect(refused.output).toContain('CODEAPI_INTERNAL_SERVICE_TOKEN is not set');
}, 30000);
