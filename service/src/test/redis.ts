import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import IORedis from 'ioredis';

type StopSignal = 'SIGTERM' | 'SIGKILL';

async function launch(dir: string, socket: string, tcpPort: number, aof: boolean) {
  const server = spawn('redis-server', [
    '--port', String(tcpPort), '--bind', '127.0.0.1', '--unixsocket', socket, '--unixsocketperm', '700',
    '--save', '', '--appendonly', aof ? 'yes' : 'no', '--appendfsync', 'always', '--dir', dir,
  ], { stdio: 'ignore' });
  let failure: Error | undefined;
  const exited = new Promise<{ signal: NodeJS.Signals | null }>(resolve => {
    server.once('exit', (code, signal) => {
      failure = new Error(`Test Redis exited (${signal ?? code})`);
      resolve({ signal });
    });
    server.once('error', error => {
      failure = error;
      resolve({ signal: null });
    });
  });
  const client = new IORedis(socket, {
    lazyConnect: true, retryStrategy: () => null, maxRetriesPerRequest: 0,
  });
  client.on('error', () => {});
  const stop = async (signal: StopSignal) => {
    client.disconnect();
    server.kill(signal);
    const timer = setTimeout(() => server.kill('SIGKILL'), 2_000);
    try {
      return (await exited).signal;
    } finally {
      clearTimeout(timer);
    }
  };
  const connect = async () => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (failure) throw failure;
      try {
        await client.connect();
        await client.ping();
        return;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    throw new Error('Test Redis did not start; install redis-server');
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      connect(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Test Redis readiness timed out')), 3_000);
      }),
    ]);
    return { client, stop };
  } catch (error) {
    await stop('SIGKILL');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Real Lua semantics, isolated Unix socket, no durable data. No TCP listener
 * unless `tcpPort` asks for a loopback one, for a process that takes only
 * `REDIS_HOST`/`REDIS_PORT`.
 */
export async function startTestRedis(
  opts: { tcpPort?: number } = {},
): Promise<IORedis & { closeTestServer(): Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'codeapi-redis-'));
  try {
    const { client, stop } = await launch(dir, path.join(dir, 'redis.sock'), opts.tcpPort ?? 0, false);
    return Object.assign(client, { closeTestServer: async () => {
      await stop('SIGTERM');
      await rm(dir, { recursive: true, force: true });
    } });
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Allocate a private AOF directory under the caller's scratch directory. */
export async function createTestRedisAof(parent: string) {
  const socketDir = await mkdtemp(path.join(tmpdir(), 'codeapi-redis-'));
  const socket = path.join(socketDir, 'redis.sock');
  const dir = await mkdtemp(path.join(path.resolve(parent), 'aof-')).catch(async error => {
    await rm(socketDir, { recursive: true, force: true });
    throw error;
  });
  let current: Awaited<ReturnType<typeof launch>> | undefined;
  let busy = false;
  let disposed = false;

  async function transition<T>(run: () => Promise<T>): Promise<T> {
    if (busy) throw new Error('Test Redis lifecycle transition is already in progress');
    busy = true;
    try {
      return await run();
    } finally {
      busy = false;
    }
  }

  async function stop(signal: StopSignal) {
    if (!current) return;
    const received = await current.stop(signal);
    current = undefined;
    if (signal === 'SIGKILL' && received !== signal) {
      throw new Error(`Expected Test Redis to exit with SIGKILL; got ${received}`);
    }
  }

  return {
    dir,
    socket,
    reopen: () => transition(async () => {
      if (disposed || current) throw new Error('Test Redis must be stopped and not disposed to reopen');
      await rm(socket, { force: true });
      current = await launch(dir, socket, 0, true);
      return current.client;
    }),
    stop: (signal: StopSignal = 'SIGTERM') => transition(() => stop(signal)),
    dispose: () => transition(async () => {
      disposed = true;
      await stop('SIGTERM');
      await Promise.all([
        rm(socketDir, { recursive: true, force: true }),
        rm(dir, { recursive: true, force: true }),
      ]);
    }),
  };
}
