import { nanoid } from 'nanoid';

/** The two Redis commands a limit needs; an ioredis client has both. */
export interface ActiveCommands {
  eval(script: string, keys: number, ...args: (string | number)[]): Promise<unknown>;
  zrem(key: string, member: string): Promise<unknown>;
}

/** Ends the count of one run. Safe to call more than once. */
export type Leave = () => Promise<void>;

export interface ActiveLimit {
  /** Counts one run for `user` until the returned function is called.
   * Answers `undefined` when the user is at the limit. A run that must not be
   * refused, such as the next step of a run already admitted, passes `always`. */
  enter(user: string, always?: boolean): Promise<Leave | undefined>;
}

/* One sorted set per user: member = run, score = the time the run is given up
 * on. A process that dies without leaving frees its runs at that time. */
const ENTER = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
if ARGV[5] ~= '1' and redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then
  return 0
end
redis.call('ZADD', KEYS[1], ARGV[2], ARGV[4])
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]) - tonumber(ARGV[1]))
return 1`;

const unlimited: ActiveLimit = { enter: () => Promise.resolve(() => Promise.resolve()) };

/** A limit on the runs one user has waiting or running at once, shared by every
 * process that uses the same Redis. `max` 0 means no limit and no Redis call. */
export function createActiveLimit(options: {
  commands: ActiveCommands;
  max: number;
  /** Longer than any run is waited for. */
  ttlMs: number;
  now?: () => number;
}): ActiveLimit {
  const { commands, max, ttlMs, now = Date.now } = options;
  if (max <= 0) return unlimited;
  return {
    async enter(user, always = false): Promise<Leave | undefined> {
      const key = `exec:active:${user}`;
      const id = nanoid();
      const at = now();
      const entered = await commands.eval(ENTER, 1, key, at, at + ttlMs, max, id, always ? '1' : '0');
      if (Number(entered) !== 1) return undefined;
      let left = false;
      return async (): Promise<void> => {
        if (left) return;
        left = true;
        await commands.zrem(key, id);
      };
    },
  };
}

/** Runs `handler` and, when it ends, leaves every run it reported through
 * `entered`: when the work ends, not when the client stops listening. */
export async function leaving<T>(
  handler: (entered: (leave: Leave) => void) => Promise<T>,
  failed: (error: unknown) => void = () => undefined,
): Promise<T> {
  const leaves: Leave[] = [];
  try {
    return await handler((leave) => { leaves.push(leave); });
  } finally {
    for (const leave of leaves) {
      try {
        await leave();
      } catch (error) {
        failed(error);
      }
    }
  }
}
