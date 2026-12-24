import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { startTestRedis } from '../test/redis';

let redis: Awaited<ReturnType<typeof startTestRedis>>;
let port: number;

beforeEach(async () => {
  port = await new Promise<number>((done, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address() as AddressInfo;
      probe.close(() => done(address.port));
    });
  });
  redis = await startTestRedis({ tcpPort: port });
});

afterEach(async () => {
  await redis.closeTestServer();
});

for (const [route, mode] of [['/exec', 'exec'], ['blocking /exec/programmatic', 'blocking']]) {
  test(`${route} cancels queued and running work when the client disconnects`, async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, REDIS_HOST: '127.0.0.1', REDIS_PORT: String(port), REDIS_TLS: 'false' };
    delete env.REDIS_PASSWORD;
    const probe = Bun.spawn([process.execPath, 'src/test/disconnect-probe.ts', mode], {
      cwd: resolve(__dirname, '../..'), env, stdout: 'pipe', stderr: 'pipe', timeout: 40_000,
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      probe.exited, new Response(probe.stdout).text(), new Response(probe.stderr).text(),
    ]);
    expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
    expect(stdout).toContain('DISCONNECT_OK');
  }, 45_000);
}
