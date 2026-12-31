import { expect, test } from 'bun:test';
import { resolve } from 'path';

/** The real `/exec` route with Redis faked and the queues replaced: every
 * submitted run waits until the script lets it end. */
async function probe(script: string, environment: Record<string, string>): Promise<void> {
  const child = Bun.spawn([process.execPath, '-e', `
    import { mock } from 'bun:test';
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';
    import RedisMock from 'ioredis-mock';
    const passthrough = (_req, _res, next) => next();
    mock.module('./src/middleware/auth', () => ({ sessionAuth: passthrough }));
    mock.module('./src/middleware/limits', () => ({
      executionLimiter: passthrough, uploadLimiter: passthrough,
      downloadLimiter: passthrough, fetchLimiter: passthrough, deleteLimiter: passthrough,
      cancellationLimiter: passthrough,
    }));
    mock.module('./src/lifecycle', () => ({
      checkServiceStartUp: () => false, checkServiceShutDown: () => false,
    }));
    const submitted = [];
    const queue = () => ({ add: async (_name, data) => {
      let end;
      const finished = new Promise((done) => { end = done; });
      const job = { data, state: 'active', end: () => end({ ok: true }) };
      const id = String(submitted.push(job));
      return { id, queueName: 'python', waitUntilFinished: () => finished,
        getState: async () => job.state, remove: async () => {} };
    }});
    const connection = new RedisMock();
    mock.module('./src/queue', () => ({
      pyQueue: queue(), otherQueue: queue(),
      pyQueueEvents: {}, otherQueueEvents: {}, queueNames: { python: 'python', other: 'other' },
      connection, jobCancellationRegistry: { register: async () => {}, unregister: async () => {} },
      getExecutionQueueBinding: () => ({ queue: queue(), events: {}, language: 'python' }),
      getExistingExecutionJob: async () => undefined,
    }));
    const { env } = await import('./src/config');
    env.RUNTIME_SESSION_MODE = 'stateless';
    env.SANDBOX_BACKEND = 'http';
    env.HARDENED_SANDBOX_MODE = false;
    env.EGRESS_GRANT_SECRET = '';
    env.EXECUTION_MANIFEST_SECRET = '';
    const { default: router } = await import('./src/service/router');
    const handler = router.stack.find(layer => layer.route?.path === '/exec').route.stack.at(-1).handle;
    async function programmatic() {
      const { default: routes } = await import('./src/service/programmatic-router');
      return routes.stack.find(layer => layer.route?.path === '/exec/programmatic').route.stack.at(-1).handle;
    }
    function request(body, userId = 'user', codeWorkerId, handle = handler) {
      const req = Object.assign(new EventEmitter(), {
        body, headers: {}, header: () => undefined, originalUrl: '/v1/exec',
        codeApiPrincipal: { userId, tenantId: 'tenant', principalSource: 'none', codeWorkerId },
        codeApiAuthContext: { userId, tenantId: 'tenant' },
      });
      const res = Object.assign(new EventEmitter(), {
        headers: {},
        setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
      });
      return { res, done: handle(req, res) };
    }
    async function queued(count) {
      for (let i = 0; i < 1000 && submitted.length < count; i++) await new Promise((done) => setTimeout(done, 5));
      await new Promise((done) => setTimeout(done, 50));
      assert.equal(submitted.length, count);
    }
    const run = { lang: 'py', code: 'print(1)' };
    ${script}
    console.log('SHARES_OK');
    process.exit(0);
  `], {
    cwd: resolve(__dirname, '../..'),
    env: { ...process.env, ...environment },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
  expect(stdout).toContain('SHARES_OK');
}

test('a user with their limit of runs waiting or running is told to retry, in the shape callers read', async () => {
  await probe(`
    const first = request(run);
    const second = request(run);
    await queued(2);

    const refused = request(run);
    await refused.done;
    assert.equal(refused.res.statusCode, 429);
    assert.equal(refused.res.body.error, 'rate_limited');
    assert.equal(refused.res.body.retry_after_seconds, 5);
    assert.equal(refused.res.headers['retry-after'], '5');
    assert.equal(submitted.length, 2, 'a refused run is not queued');
    assert.equal(await connection.exists('session-owner:refused'), 0);

    // Another user is not held back.
    const other = request(run, 'someone-else');
    await queued(3);

    submitted[0].end();
    await first.done;
    assert.equal(first.res.statusCode, 200);
    // A finished run frees its place.
    const next = request(run);
    await queued(4);

    for (const job of submitted) job.end();
    await Promise.all([second.done, other.done, next.done]);
    for (const key of await connection.keys('exec:active:*')) {
      assert.equal(await connection.zcard(key), 0, 'nothing stays counted');
    }
  `, { CODEAPI_EXEC_MAX_ACTIVE_PER_USER: '2', LOCAL_MODE: 'false' });
}, 20000);

test('a client that leaves gets its place back when its run no longer uses a sandbox', async () => {
  await probe(`
    env.RUNTIME_SESSION_MODE = 'affinity';
    // A run that owns a session workspace is not stopped once it has started.
    const kept = { ...run, runtime_session_hint: 'conversation' };
    const running = request(kept);
    await queued(1);
    const waiting = request(kept);
    await queued(2);
    submitted[1].state = 'waiting';

    running.res.emit('close');
    waiting.res.emit('close');
    await waiting.done;
    await new Promise((done) => setTimeout(done, 50));
    assert.equal(await connection.zcard('exec:active:tenant:user'), 1, 'only the queued run gave its place back');

    submitted[0].end();
    await running.done;
    assert.equal(await connection.zcard('exec:active:tenant:user'), 0);
  `, { CODEAPI_EXEC_MAX_ACTIVE_PER_USER: '2', LOCAL_MODE: 'false' });
}, 20000);

test('a tool-calling run is refused at the limit when it starts, and never at a later step', async () => {
  await probe(`
    const held = request(run);
    await queued(1);
    const handle = await programmatic();

    const start = request({ code: 'x = 1', tools: [] }, 'user', undefined, handle);
    await start.done;
    assert.equal(start.res.statusCode, 429, JSON.stringify(start.res.body));
    assert.equal(start.res.body.error, 'rate_limited');
    assert.equal(start.res.body.retry_after_seconds, 5);

    // A later step of a run answers from that run's state, whatever the count is.
    const continuation_token = Buffer.from(JSON.stringify({ execution_id: 'run-1', ts: Date.now() })).toString('base64');
    const step = request(
      { continuation_token, tool_results: [{ call_id: 'call-1', result: 1 }] }, 'user', undefined, handle,
    );
    await step.done;
    assert.notEqual(step.res.statusCode, 429, JSON.stringify(step.res.body));
    assert.equal(await connection.zcard('exec:active:tenant:user'), 1, 'the step is no longer counted');

    submitted[0].end();
    await held.done;
  `, { CODEAPI_EXEC_MAX_ACTIVE_PER_USER: '1', LOCAL_MODE: 'false' });
}, 20000);

test('a run on the person\'s own connected computer is not counted', async () => {
  await probe(`
    env.SANDBOX_BACKEND = 'remote-bridge';
    env.BRIDGE_DYNAMIC_WORKERS = true;
    const own = [request(run, 'user', 'my-laptop'), request(run, 'user', 'my-laptop')];
    await queued(2);
    assert.deepEqual(submitted.map(({ data }) => data.bridgeWorkerId), ['my-laptop', 'my-laptop']);
    assert.deepEqual(await connection.keys('exec:active:*'), []);
    for (const job of submitted) job.end();
    await Promise.all(own.map(({ done }) => done));
  `, { CODEAPI_EXEC_MAX_ACTIVE_PER_USER: '1', LOCAL_MODE: 'false' });
}, 20000);

test('LOCAL_MODE, where everybody is one user, has no limit per user', async () => {
  await probe(`
    const runs = [request(run), request(run), request(run)];
    await queued(3);
    for (const job of submitted) job.end();
    await Promise.all(runs.map(({ done }) => done));
    assert.deepEqual(await connection.keys('exec:active:*'), []);
  `, { CODEAPI_EXEC_MAX_ACTIVE_PER_USER: '1', LOCAL_MODE: 'true' });
}, 20000);

test('code above the limit is refused by its size in bytes, and a queued run holds its text once', async () => {
  await probe(`
    const large = request({ lang: 'py', code: 'é'.repeat(33) });
    await large.done;
    assert.equal(large.res.statusCode, 413);
    assert.equal(large.res.body.error, 'code is 66 bytes; the limit is 64 bytes');
    assert.equal(submitted.length, 0);

    const fits = request({ lang: 'py', code: 'é'.repeat(32) });
    await queued(1);
    const stored = JSON.stringify(submitted[0].data);
    assert.equal(stored.split('é'.repeat(32)).length - 1, 1, stored);
    submitted[0].end();
    await fits.done;
    assert.equal(fits.res.statusCode, 200);
  `, { CODEAPI_EXEC_MAX_CODE_BYTES: '64', LOCAL_MODE: 'false' });
}, 20000);

test('an upload request carries at most the configured number of files', async () => {
  await probe(`
    const { default: express } = await import('express');
    const stored = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(received) {
      await received.arrayBuffer();
      return Response.json({ fileId: 'file', filename: 'name' });
    } });
    env.FILE_SERVER_URL = 'http://127.0.0.1:' + stored.port;
    const app = express();
    app.use((req, _res, next) => {
      req.codeApiPrincipal = { userId: 'user', tenantId: 'tenant', principalSource: 'none' };
      req.codeApiAuthContext = { userId: 'user', tenantId: 'tenant' };
      next();
    });
    app.use(router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((done) => server.once('listening', done));
    async function upload(count) {
      const form = new FormData();
      form.set('kind', 'user');
      form.set('id', 'user');
      for (let i = 0; i < count; i++) form.append('file', new Blob(['data ' + i]), 'file-' + i + '.txt');
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/upload', { method: 'POST', body: form });
      return { status: response.status, body: await response.json() };
    }
    const fits = await upload(2);
    assert.equal(fits.status, 200, JSON.stringify(fits.body));
    assert.equal(fits.body.files.length, 2);
    const many = await upload(3);
    assert.equal(many.status, 413, JSON.stringify(many.body));
    assert.equal(many.body.maxFiles, 2);
    server.close();
    stored.stop(true);
  `, { CODEAPI_UPLOAD_MAX_FILES: '2', LOCAL_MODE: 'false' });
}, 20000);
