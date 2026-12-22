import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { NextFunction, Request, Response as ExpressResponse } from 'express';
import type { AuthenticatedRequest } from '../types';

/**
 * Drives one execution route over real HTTP with the real queue and worker.
 * Runs in its own process (`disconnect.test.ts` starts it) because the queue
 * module connects to Redis on import. Only the sandbox, the egress gateway and
 * the tool call server are stand-ins. One Python slot keeps the second job queued.
 */
const blocking = process.argv[2] === 'blocking';

const running = new Map<string, () => void>();
const started: string[] = [];
const aborted: string[] = [];
const revocations: string[] = [];
const closedToolSessions: string[] = [];
let toolCallPending = false;
let grants = 0;

/** The programmatic preamble wraps the submitted code, so match on a marker. */
function runName(body: string): string {
  return /probejob[a-z]+/.exec(body)?.[0] ?? 'unknown';
}

const upstream = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  idleTimeout: 60,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    const body = await request.text();
    if (pathname === '/api/v2/execute') {
      const name = runName(body);
      started.push(name);
      await new Promise<void>(resolve => {
        running.set(name, resolve);
        request.signal.addEventListener('abort', () => {
          aborted.push(name);
          resolve();
        });
      });
      return Response.json({ session_id: 'sandbox', files: [], run: { stdout: name, stderr: '', code: 0 } });
    }
    if (pathname === '/internal/egress-grants') {
      const { payload, claims } = JSON.parse(body);
      grants += 1;
      return Response.json({
        grant_id: `grant-${grants}`, payload, egressGrantToken: 'token', executionManifestClaims: claims,
      });
    }
    if (pathname.endsWith('/revoke')) {
      revocations.push(JSON.parse(body).reason);
      return Response.json({});
    }
    if (pathname.endsWith('/restore-result')) return Response.json({ result: JSON.parse(body).result });
    if (pathname === '/internal/ptc-callback-token') return Response.json({ callbackToken: 'sealed' });
    if (pathname === '/sessions') return Response.json({ success: true, callback_token: 'callback' });
    if (request.method === 'DELETE') {
      closedToolSessions.push(pathname);
      return Response.json({});
    }
    return Response.json(toolCallPending
      ? { status: 'waiting', pending_calls: [{ call_id: 'call_001', tool_name: 'lookup', tool_input: {} }] }
      : { status: 'running' });
  },
});

const origin = `http://127.0.0.1:${upstream.port}`;
Object.assign(process.env, {
  SANDBOX_ENDPOINT: `${origin}/api/v2`,
  EGRESS_GATEWAY_URL: origin,
  TOOL_CALL_SERVER_URL: origin,
  CODEAPI_EGRESS_GRANT_SECRET: 'disconnect-probe-egress-grant-secret',
  JOB_TIMEOUT: '20000',
  JOB_WINDOW: '50',
  PYTHON_CONCURRENCY: '1',
  PTC_MODE: 'blocking',
});

async function main(): Promise<void> {
  const { default: express } = await import('express');
  const { default: router } = await import('../service/router');
  const { default: programmaticRouter } = await import('../service/programmatic-router');
  const { applyPrincipal } = await import('../auth/principal');
  const { setStartupComplete } = await import('../lifecycle');
  const { connection, pyQueue } = await import('../queue');
  const { jobCancellationInternals } = await import('../job-cancellation');
  await import('../workers');
  setStartupComplete();

  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: ExpressResponse, next: NextFunction) => {
    applyPrincipal(req as AuthenticatedRequest, { userId: 'user', tenantId: 'tenant', principalSource: 'none' });
    next();
  });
  app.use(blocking ? programmaticRouter : router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/exec${blocking ? '/programmatic' : ''}`;

  function execute(name: string, signal?: AbortSignal): Promise<Response> {
    return fetch(url, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json', Connection: 'close' },
      body: JSON.stringify({
        lang: blocking ? 'python' : 'py',
        code: `print("${name}")`,
        ...(blocking ? { tools: [{ name: 'lookup', description: 'Look up', parameters: { type: 'object', properties: {} } }] } : {}),
      }),
    });
  }

  async function until(label: string, check: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (!(await check())) {
      assert(Date.now() < deadline, `timed out waiting until ${label}`);
      await Bun.sleep(20);
    }
  }

  const finish = (name: string): void => running.get(name)?.();
  const executionStates = (): Promise<string[]> => connection.keys('exec_state:*');
  const countedRuns = (): Promise<number> => connection.zcard('exec:active:tenant:user');

  // A client leaves while its first job runs and its second one is still queued.
  const leaving = new AbortController();
  const first = execute('probejobfirst', leaving.signal).catch(() => undefined);
  await until('the first job runs', () => started.includes('probejobfirst'));
  const second = execute('probejobsecond', leaving.signal).catch(() => undefined);
  await until('the second job is queued', async () => (await pyQueue.getWaitingCount()) === 1);
  assert.equal(await countedRuns(), 2);
  leaving.abort();
  await Promise.all([first, second]);
  await until('both runs give their place back', async () => (await countedRuns()) === 0);

  await until('the running job is stopped', () => aborted.includes('probejobfirst'));
  await until('its grant is revoked', () => revocations.length === 1);
  assert.deepEqual(revocations, ['cancelled']);
  await until('the queue is empty', async () => (await pyQueue.getWaitingCount()) === 0);
  if (blocking) {
    await until('both tool call sessions are closed', () => closedToolSessions.length === 2);
    await until('no execution state is left', async () => (await executionStates()).length === 0);
  }

  // The slot is free again, and a normal request is unaffected.
  const third = execute('probejobthird');
  await until('the next job runs', () => started.includes('probejobthird'));
  finish('probejobthird');
  const response = await third;
  assert.equal(response.status, 200);
  assert.equal((await response.json()).stdout.trim(), 'probejobthird');
  assert.deepEqual(started, ['probejobfirst', 'probejobthird']);
  assert.deepEqual(revocations, ['cancelled', 'completed']);

  // A client that leaves just after the result was committed does not undo it.
  const late = new AbortController();
  const evaluate = connection.eval.bind(connection) as (...args: unknown[]) => Promise<unknown>;
  let committedJobId: string | undefined;
  Object.assign(connection, {
    eval: async (...args: unknown[]) => {
      const reply = await evaluate(...args);
      const [active] = committedJobId == null ? await pyQueue.getActive() : [];
      if (active?.id != null) {
        const key = jobCancellationInternals.cancellationKey({ queueName: pyQueue.name, jobId: active.id });
        if ((await connection.get(key)) === 'completed') {
          committedJobId = active.id;
          late.abort();
        }
      }
      return reply;
    },
  });
  const fourth = execute('probejobfourth', late.signal).catch(() => undefined);
  await until('the job of the late client runs', () => started.includes('probejobfourth'));
  finish('probejobfourth');
  await fourth;
  await until('the late client has left', () => late.signal.aborted);
  const committed = await pyQueue.getJob(committedJobId ?? '');
  await until('the finished job settles', async () => (await committed?.getState()) === 'completed');
  assert.deepEqual(revocations, ['cancelled', 'completed', 'completed']);

  if (blocking) {
    // Handing a tool call to the client ends the response, not the execution.
    toolCallPending = true;
    const handoff = await execute('probejobtool');
    assert.equal((await handoff.json()).status, 'tool_call_required');
    await until('the job behind the tool call runs', () => started.includes('probejobtool'));
    finish('probejobtool');
    await until('its grant is revoked', () => revocations.length === 4);
    assert.equal(revocations[3], 'completed');
    assert(!aborted.includes('probejobtool'));
  }

  console.log('DISCONNECT_OK');
  process.exit(0);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
