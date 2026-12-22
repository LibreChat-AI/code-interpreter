import { expect, test } from 'bun:test';
import { resolve } from 'path';

test('/exec answers a request without a usable language or code, and starts nothing', async () => {
  // The real router and payload builder, with Redis and the queues replaced.
  const probe = Bun.spawn([process.execPath, '-e', `
    import { mock } from 'bun:test';
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';
    const passthrough = (_req, _res, next) => next();
    mock.module('./src/middleware/auth', () => ({ sessionAuth: passthrough }));
    mock.module('./src/middleware/limits', () => ({
      executionLimiter: passthrough, uploadLimiter: passthrough,
      downloadLimiter: passthrough, fetchLimiter: passthrough, deleteLimiter: passthrough,
    }));
    mock.module('./src/lifecycle', () => ({
      checkServiceStartUp: () => false, checkServiceShutDown: () => false,
    }));
    let writes = 0;
    let submitted = 0;
    const queue = () => ({ add: async () => {
      submitted++;
      return { waitUntilFinished: async () => ({ ok: true }), remove: async () => {} };
    }});
    mock.module('./src/queue', () => ({
      pyQueue: queue(), otherQueue: queue(),
      pyQueueEvents: {}, otherQueueEvents: {}, queueNames: { python: 'python', other: 'other' },
      connection: { set: async () => { writes++; return 'OK'; }, eval: async () => 1, zrem: async () => 1 },
      jobCancellationRegistry: { register: async () => {}, unregister: async () => {} },
    }));
    const { env } = await import('./src/config');
    env.RUNTIME_SESSION_MODE = 'stateless';
    env.SANDBOX_BACKEND = 'http';
    env.HARDENED_SANDBOX_MODE = false;
    env.EGRESS_GRANT_SECRET = '';
    env.EXECUTION_MANIFEST_SECRET = '';
    const { default: router } = await import('./src/service/router');
    const handler = router.stack.find(layer => layer.route?.path === '/exec').route.stack.at(-1).handle;
    async function request(body) {
      const req = Object.assign(new EventEmitter(), {
        body, headers: {}, header: () => undefined,
        codeApiPrincipal: { userId: 'user', tenantId: 'tenant', principalSource: 'none' },
        codeApiAuthContext: { userId: 'user', tenantId: 'tenant' },
      });
      const res = Object.assign(new EventEmitter(), {
        status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; },
      });
      await handler(req, res);
      return res;
    }
    const cases = [
      [{}, /^Missing required field: lang$/],
      [{ code: 'print(1)' }, /^Missing required field: lang$/],
      [{ code: 'print(1)', lang: null }, /^Missing required field: lang$/],
      [{ code: 'print(1)', lang: 7 }, /^Unsupported language: 7$/],
      [{ code: 'print(1)', lang: ['py'] }, /^Unsupported language: py$/],
      [{ code: 'print(1)', lang: 'cobol' }, /^Unsupported language: cobol$/],
      [{ code: 'print(1)', lang: 'constructor' }, /^Unsupported language: constructor$/],
      [{ code: 'print(1)', lang: '__proto__' }, /^Unsupported language: __proto__$/],
      [{ lang: 'py' }, /^Missing required field: code$/],
      [{ lang: 'py', code: 7 }, /^Missing required field: code$/],
    ];
    for (const [body, error] of cases) {
      const res = await request(body);
      assert.equal(res.statusCode, 400, JSON.stringify([body, res.body]));
      assert.match(res.body.error, error);
    }
    assert.equal(submitted, 0);
    assert.equal(writes, 0, 'a refused request must not register a session');
    const ran = await request({ lang: 'PY', code: 'print(1)' });
    assert.equal(ran.statusCode, 200, JSON.stringify(ran.body));
    assert.equal(submitted, 1);
    console.log('EXEC_REQUEST_OK');
  `], { cwd: resolve(__dirname, '../..'), stdout: 'pipe', stderr: 'pipe' });
  const [exitCode, stdout, stderr] = await Promise.all([
    probe.exited, new Response(probe.stdout).text(), new Response(probe.stderr).text(),
  ]);
  expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
  expect(stdout).toContain('EXEC_REQUEST_OK');
}, 15000);
