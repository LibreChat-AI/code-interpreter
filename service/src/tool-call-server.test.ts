import { createServer } from 'net';
import { resolve } from 'path';

import { expect, test } from 'bun:test';

/** A port nothing listens on right now, for the server this test starts. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>(done => probe.listen(0, '127.0.0.1', done));
  const address = probe.address();
  await new Promise<void>(done => probe.close(() => done()));
  if (address == null || typeof address === 'string') throw new Error('Expected a TCP listener');
  return address.port;
}

test('a session is addressed by its exact id, and its token is checked whole', async () => {
  // The real server and handlers, with Redis replaced by an in-memory one.
  const probe = Bun.spawn([process.execPath, '-e', `
    import { mock } from 'bun:test';
    import assert from 'node:assert/strict';
    import RedisMock from 'ioredis-mock';
    const redis = new RedisMock();
    mock.module('ioredis', () => ({ default: class { constructor() { return redis; } } }));
    const { server } = await import('./src/tool-call-server');
    const internal = { 'X-CodeAPI-Internal-Token': process.env.CODEAPI_INTERNAL_SERVICE_TOKEN, 'Content-Type': 'application/json' };
    const call = async (method, path, { body, headers = internal } = {}) => {
      const response = await server.fetch(new Request('http://tool-call-server' + path, {
        method, headers, body: body == null ? undefined : JSON.stringify(body),
      }));
      return { status: response.status, body: await response.json() };
    };
    const tokens = {};
    for (const id of ['exec-one', 'exec-two']) {
      const created = await call('POST', '/sessions', { body: { execution_id: id, session_id: 's-' + id, tools: [{ name: 'lookup' }] } });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      tokens[id] = created.body.callback_token;
      await redis.rpush('tool_call:pending:' + id, '{}');
    }
    await redis.set('tool_call:result:exec-two:call-1', '{}', 'EX', 600);
    await redis.set('unrelated:exec-one', 'kept');
    const before = (await redis.keys('*')).sort();

    for (const id of ['*', 'exec-*', 'exec-one*', '%2A', 'exec-one:x', '[e]xec-one']) {
      const refused = await call('DELETE', '/sessions/' + id);
      assert.equal(refused.status, 400, id + ' ' + JSON.stringify(refused.body));
    }
    assert.deepEqual((await redis.keys('*')).sort(), before, 'a refused delete removes nothing');
    assert.equal((await call('POST', '/sessions', { body: { execution_id: 'exec-*', session_id: 's' } })).status, 400);

    const removed = await call('DELETE', '/sessions/exec-one');
    assert.deepEqual([removed.status, removed.body], [200, { success: true, cleaned_keys: 2 }]);
    assert.deepEqual((await redis.keys('*')).sort(), [
      'tool_call:pending:exec-two', 'tool_call:result:exec-two:call-1', 'tool_call:session:exec-two', 'unrelated:exec-one',
    ]);

    const toolCall = token => call('POST', '/tool-call', {
      body: { tool_name: 'not-registered', input: {} },
      headers: { 'X-Execution-ID': 'exec-two', 'X-Callback-Token': token, 'X-Tool-Call-ID': 'call-2', 'Content-Type': 'application/json' },
    });
    for (const wrong of ['x', tokens['exec-two'].slice(0, -1), tokens['exec-two'] + 'x', tokens['exec-two'].replace(/.$/, c => c === 'a' ? 'b' : 'a')]) {
      assert.equal((await toolCall(wrong)).status, 401);
    }
    // The right token gets past the check and is then refused for the tool it names.
    assert.equal((await toolCall(tokens['exec-two'])).status, 403);
    console.log('TOOL_CALL_SERVER_OK');
    process.exit(0);
  `], {
    cwd: resolve(__dirname, '..'),
    env: { ...process.env, TOOL_CALL_SERVER_PORT: String(await freePort()), CODEAPI_INTERNAL_SERVICE_TOKEN: 'made-up-internal-token', LOG_LEVEL: 'error' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    probe.exited, new Response(probe.stdout).text(), new Response(probe.stderr).text(),
  ]);
  expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
  expect(stdout).toContain('TOOL_CALL_SERVER_OK');
}, 20000);
