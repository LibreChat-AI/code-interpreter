import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { canonicalObjectKey } from './file-object-resolver';
import { sessionCacheKey } from './session-ownership';
import { fileRetentionSeconds } from './file-retention';
import { startTestRedis } from './test/redis';

/** Real file servers and a real Redis. Only the object store is a stand-in: it lists in pages and deletes. */

const DAY_MS = 86_400_000;
const PAGE = 3;
const id = (name: string): string => name.padEnd(21, '0');
const checkpoint = `rt_${'a'.repeat(40)}`;
const digest = 'b'.repeat(64);

const objects = new Map<string, number>();
const servers: ChildProcess[] = [];
let log = '';
let redisPort: number;
let redis: Awaited<ReturnType<typeof startTestRedis>>;
let store: ReturnType<typeof Bun.serve>;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Condition not reached:\n${log}`);
}

async function startFileServer(settings: Record<string, string>): Promise<void> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: String(redisPort),
    REDIS_TLS: 'false',
    MINIO_ENDPOINT: '127.0.0.1',
    MINIO_PORT: String(store.port),
    MINIO_USE_SSL: 'false',
    MINIO_USE_IRSA: 'false',
    MINIO_NO_PORT: 'false',
    MINIO_ACCESS_KEY: 'test-access-key',
    MINIO_SECRET_KEY: 'test-secret-key',
    MINIO_BUCKET: 'test-bucket',
    MINIO_REGION: 'us-east-1',
    FILE_SERVER_HOST: '127.0.0.1',
    FILE_SERVER_PORT: String(port),
    OTEL_TRACING_ENABLED: 'false',
    ...settings,
  };
  delete env.REDIS_PASSWORD;
  delete env.AWS_WEB_IDENTITY_TOKEN_FILE;
  delete env.AWS_ROLE_ARN;
  const server = spawn(process.execPath, [path.join(__dirname, 'file-server.ts')], {
    cwd: path.join(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  servers.push(server);
  server.stdout?.on('data', (chunk: Buffer) => { log += chunk.toString(); });
  server.stderr?.on('data', (chunk: Buffer) => { log += chunk.toString(); });
  await until(() => fetch(`http://127.0.0.1:${port}/ready`).then(response => response.ok, () => false));
}

beforeAll(async () => {
  redisPort = await freePort();
  redis = await startTestRedis({ tcpPort: redisPort });
  store = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      const url = new URL(request.url);
      if (request.method === 'DELETE') {
        objects.delete(decodeURIComponent(url.pathname).replace('/test-bucket/', ''));
        return new Response(null, { status: 204 });
      }
      if (request.method === 'HEAD') return new Response(null, { status: 200 });
      const marker = url.searchParams.get('marker') ?? '';
      const remaining = [...objects].filter(([key]) => key > marker).sort(([a], [b]) => (a < b ? -1 : 1));
      const contents = remaining.slice(0, PAGE).map(([key, stored]) =>
        `<Contents><Key>${key}</Key><LastModified>${new Date(stored).toISOString()}</LastModified>` +
        '<ETag>"etag"</ETag><Size>1</Size><StorageClass>STANDARD</StorageClass></Contents>').join('');
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
        `<Name>test-bucket</Name><Prefix></Prefix><Marker>${marker}</Marker><MaxKeys>${PAGE}</MaxKeys>` +
        `<IsTruncated>${remaining.length > PAGE}</IsTruncated>${contents}</ListBucketResult>`,
        { headers: { 'Content-Type': 'application/xml' } },
      );
    },
  });
});

afterAll(async () => {
  await Promise.all(servers.map(server => new Promise(resolve => {
    if (server.exitCode != null) return resolve(undefined);
    server.once('exit', resolve);
    server.kill('SIGKILL');
  })));
  await store.stop(true);
  await redis.closeTestServer();
});

test('removes only expired files of ended sessions, once enabled, with several file servers', async () => {
  const expired = [
    canonicalObjectKey(id('ended'), id('replaced')),
    `${id('ended')}/${id('report')}.csv`,
    `${id('ended')}/${id('noextension')}`,
    ...Array.from({ length: 8 }, (_, index) => `${id(`more${index}`)}/${id('file')}.txt`),
  ];
  const kept = [
    canonicalObjectKey(id('live'), id('input')),
    // Checkpoints under the default prefix, and under prefixes the file server does not know.
    ...['rtsx-checkpoints/', '', 'other/', 'abcde'].flatMap(prefix => [
      `${prefix}${checkpoint}/00000000000000000001.tar.gz`,
      `${prefix}${checkpoint}/00000000000000000001.tar.gz.committed`,
      `${prefix}${checkpoint}/hosted/${digest}.tar.gz`,
      `${prefix}hosted-revisions/${digest}.json`,
    ]),
    'backups/readme.txt',
  ];
  const recent = canonicalObjectKey(id('recent'), id('input'));
  for (const key of [...expired, ...kept]) objects.set(key, Date.now() - 91 * DAY_MS);
  objects.set(recent, Date.now() - 89 * DAY_MS);
  const everything = [...objects.keys()].sort();
  await redis.set(sessionCacheKey(id('live')), 'owner', 'EX', 600);

  await startFileServer({});
  await new Promise(resolve => setTimeout(resolve, 300));
  expect([...objects.keys()].sort()).toEqual(everything);

  const enabled = { CODEAPI_FILE_RETENTION_ENABLED: 'true' };
  await Promise.all([startFileServer(enabled), startFileServer(enabled)]);
  await until(() => log.includes('Expired file clean-up finished'));

  expect([...objects.keys()].sort()).toEqual([...kept, recent].sort());
}, 30_000);

test('never uses an age below the session cache TTL and rejects an invalid one', () => {
  expect(fileRetentionSeconds(90, 86_400)).toBe(90 * 86_400);
  expect(fileRetentionSeconds(0.5, 86_400)).toBe(86_400);
  for (const days of [0, -1, NaN, Infinity]) {
    expect(() => fileRetentionSeconds(days, 86_400)).toThrow('CODEAPI_FILE_RETENTION_DAYS');
  }
});
