import { expect, test } from 'bun:test';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTestRedisAof } from './redis';

test('reopens the same AOF after SIGKILL and a graceful stop', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'codeapi-redis-test-'));
  try {
    const fixture = await createTestRedisAof(parent);
    try {
      const first = await fixture.reopen();
      const { dev, ino } = await stat(fixture.dir);
      expect(await first.config('GET', 'appendfsync')).toEqual(['appendfsync', 'always']);
      expect(await first.config('GET', 'save')).toEqual(['save', '']);
      expect(await first.config('GET', 'port')).toEqual(['port', '0']);
      await expect(fixture.reopen()).rejects.toThrow('must be stopped');
      // The write reply follows fsync; stop resolves only after the child exits.
      expect(await first.set('checkpoint', 'before-crash')).toBe('OK');
      await fixture.stop('SIGKILL');
      await expect(first.ping()).rejects.toThrow();
      expect(await stat(fixture.dir)).toMatchObject({ dev, ino });

      const second = await fixture.reopen();
      expect(second).not.toBe(first);
      expect(await second.get('checkpoint')).toBe('before-crash');
      expect(await second.set('checkpoint', 'after-crash')).toBe('OK');
      await fixture.stop();
      expect(await stat(fixture.dir)).toMatchObject({ dev, ino });
      expect(await (await fixture.reopen()).get('checkpoint')).toBe('after-crash');
    } finally {
      await fixture.dispose();
    }
    expect(await stat(parent)).toBeDefined();
    await expect(stat(fixture.dir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(path.dirname(fixture.socket))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fixture.reopen()).rejects.toThrow('not disposed');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
