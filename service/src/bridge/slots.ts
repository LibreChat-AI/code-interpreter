import type Redis from 'ioredis';
import { durableAdmissionFence, durableQueuedClaimFence } from './admission';
import type { DurableWorkspaceGuard } from './admission';

/** Hard bound keeps every atomic scheduling scan constant-sized. */
export const MAX_WORKSPACE_LEASE_SLOTS = 8;

/** Reservations share the legacy admission queue and aggregate worker lock.
 * Thus a serial dispatcher or replacement incarnation cannot race active slots.
 * Workspace mutation uncertainty is fenced separately by the assignment store.
 *
 * Keys are hierarchical: a linked-worktree lane (`\0linked-worktree\0<parent>\0<name>`)
 * conflicts with itself and with its parent checkout, and a checkout conflicts
 * with every lane beneath it. Sibling lanes run concurrently. A waiting checkout
 * request also holds back newer lanes beneath it, so root operations such as
 * `git worktree add` cannot be starved by a steady stream of lane work.
 *
 * A detached command key (`\0detached-command\0<assignment>`) conflicts with
 * nothing and is held back by nothing but capacity. Detached commands may hold
 * at most `capacity - 1` slots, so one slot always remains for other work.
 */
export class BridgeWorkspaceSlots {
  constructor(private readonly redis: Redis) {}

  private keys(workerId: string): string[] {
    const prefix = `codeapi:bridge:v1:worker:${encodeURIComponent(workerId)}`;
    return [
      `${prefix}:workspace-slots`,
      `${prefix}:lock`,
      `${prefix}:lock:incarnation`,
      `${prefix}:incarnation`,
      `${prefix}:admission`,
      `${prefix}:admission:deadlines`,
      `${prefix}:admission:workspaces`,
      `${prefix}:workspace-slot-capacity`,
    ];
  }

  async reserve(args: {
    workerId: string;
    incarnationId: string;
    assignmentId: string;
    workspaceId: string;
    capacity: number;
    expiresAtMs: number;
    refreshOwned?: boolean;
    guard?: { key: string; claimKey: string; token: string };
  }): Promise<number | undefined> {
    if (
      !Number.isSafeInteger(args.capacity) ||
      args.capacity < 1 ||
      args.capacity > MAX_WORKSPACE_LEASE_SLOTS ||
      !args.workspaceId ||
      !Number.isSafeInteger(args.expiresAtMs) ||
      args.expiresAtMs <= Date.now()
    ) {
      throw new Error('Invalid workspace slot reservation');
    }
    const keys = this.keys(args.workerId);
    if (args.guard != null) keys.push(args.guard.key, args.guard.claimKey);
    const result = Number(
      await this.redis.eval(
        [
          ...(args.guard == null ? [] : durableAdmissionFence('KEYS[9]', 'KEYS[10]', 'ARGV[8]', -3)),
          "if redis.call('GET', KEYS[4]) ~= ARGV[1] then return -2 end",
          "if (redis.call('GET', KEYS[8]) or '1') ~= ARGV[4] then return -2 end",
          // Parent of a linked-worktree lane key; nil for a checkout key.
          'local lanePrefix = "\\0linked-worktree\\0"',
          'local function parentOf(key)',
          '  if string.sub(key, 1, #lanePrefix) ~= lanePrefix then return nil end',
          '  local last = nil',
          '  local cursor = #lanePrefix + 1',
          '  while true do',
          '    local found = string.find(key, "\\0", cursor, true)',
          '    if not found then break end',
          '    last = found',
          '    cursor = found + 1',
          '  end',
          '  if last == nil or last <= #lanePrefix + 1 then return nil end',
          '  return string.sub(key, #lanePrefix + 1, last - 1)',
          'end',
          'local detachedPrefix = "\\0detached-command\\0"',
          'local function isDetached(key)',
          '  return string.sub(key, 1, #detachedPrefix) == detachedPrefix',
          'end',
          "local lock = redis.call('GET', KEYS[2])",
          "local owner = 'workspace-slots:' .. ARGV[1]",
          'if lock and lock ~= owner then return -1 end',
          'local busy = {}',
          'local busyChildren = {}',
          'local detachedHeld = 0',
          'local free = nil',
          'local latest = tonumber(ARGV[5])',
          `for slot = 0, ${MAX_WORKSPACE_LEASE_SLOTS - 1} do`,
          "  local entry = redis.call('HMGET', KEYS[1], 'a:' .. slot, 'i:' .. slot, 'w:' .. slot, 'e:' .. slot)",
          '  local occupied = entry[1]',
          '  if occupied then',
          '    if entry[2] ~= ARGV[1] or tonumber(entry[4]) <= tonumber(ARGV[6]) then',
          "      redis.call('HDEL', KEYS[1], 'a:' .. slot, 'i:' .. slot, 'w:' .. slot, 'e:' .. slot)",
          '      occupied = false',
          '    else',
          '      if entry[1] == ARGV[2] then',
          '        if ARGV[7] == \'1\' then',
          '          redis.call(\'HSET\', KEYS[1], \'e:\' .. slot, ARGV[5])',
          '          for _, key in ipairs({KEYS[1], KEYS[2], KEYS[3]}) do',
          '            if redis.call(\'PTTL\', key) < tonumber(ARGV[5]) - tonumber(ARGV[6]) then redis.call(\'PEXPIREAT\', key, ARGV[5]) end',
          '          end',
          '        end',
          '        return slot',
          '      end',
          '      busy[entry[3]] = true',
          '      local busyParent = parentOf(entry[3])',
          '      if busyParent then busyChildren[busyParent] = true end',
          '      if isDetached(entry[3]) then detachedHeld = detachedHeld + 1 end',
          '      latest = math.max(latest, tonumber(entry[4]))',
          '    end',
          '  end',
          '  if not occupied and free == nil and slot < tonumber(ARGV[4]) then free = slot end',
          'end',
          'local function conflicts(key)',
          '  if busy[key] then return true end',
          // Beyond its own reservation, only the cap on detached holders holds a detached command back.
          '  if isDetached(key) then return detachedHeld >= tonumber(ARGV[4]) - 1 end',
          '  local parent = parentOf(key)',
          '  if parent then return busy[parent] == true end',
          '  return busyChildren[key] == true',
          'end',
          'if free == nil or conflicts(ARGV[3]) then return -1 end',
          // Expiry removes queue metadata, never a workspace uncertainty fence.
          "local expired = redis.call('ZRANGEBYSCORE', KEYS[6], '-inf', ARGV[6])",
          'for _, id in ipairs(expired) do',
          "  redis.call('ZREM', KEYS[5], id)",
          "  redis.call('ZREM', KEYS[6], id)",
          "  redis.call('HDEL', KEYS[7], id)",
          'end',
          "local pending = redis.call('ZRANGE', KEYS[5], 0, 31)",
          'local selected = nil',
          'local waitingCheckouts = {}',
          'for _, id in ipairs(pending) do',
          "  local workspace = redis.call('HGET', KEYS[7], id)",
          // An older serial request remains a barrier until its dispatcher finishes.
          '  if not workspace then return -1 end',
          '  local parent = parentOf(workspace)',
          '  local held = conflicts(workspace) or (parent ~= nil and waitingCheckouts[parent] == true)',
          '  if not held then selected = id; break end',
          '  if parent == nil and not isDetached(workspace) then waitingCheckouts[workspace] = true end',
          'end',
          'if selected ~= ARGV[2] then return -1 end',
          "redis.call('HSET', KEYS[1], 'a:' .. free, ARGV[2], 'i:' .. free, ARGV[1], 'w:' .. free, ARGV[3], 'e:' .. free, ARGV[5])",
          "redis.call('PEXPIREAT', KEYS[1], latest)",
          "redis.call('SET', KEYS[2], owner, 'PXAT', latest)",
          "redis.call('SET', KEYS[3], ARGV[1], 'PXAT', latest)",
          'return free',
        ].join('\n'),
        keys.length,
        ...keys,
        args.incarnationId,
        args.assignmentId,
        args.workspaceId,
        args.capacity,
        args.expiresAtMs,
        Date.now(),
        args.refreshOwned === true ? '1' : '0',
        args.guard?.token ?? '',
      ),
    );
    if (result === -2)
      throw new Error('Workspace slot incarnation was replaced');
    return result < 0 ? undefined : result;
  }

  async release(
    workerId: string,
    incarnationId: string,
    assignmentId: string,
    guard?: DurableWorkspaceGuard,
  ): Promise<void> {
    const keys = this.keys(workerId).slice(0, 3);
    if (guard != null) keys.push(guard.key, guard.claimKey);
    await this.redis.eval(
      [
        ...(guard == null ? [] : durableQueuedClaimFence('KEYS[4]', 'KEYS[5]', 'ARGV[3]', 0)),
        'local latest = 0',
        `for slot = 0, ${MAX_WORKSPACE_LEASE_SLOTS - 1} do`,
        "  local entry = redis.call('HMGET', KEYS[1], 'a:' .. slot, 'i:' .. slot, 'e:' .. slot)",
        '  if entry[2] == ARGV[1] and entry[1] == ARGV[2] then',
        "    redis.call('HDEL', KEYS[1], 'a:' .. slot, 'i:' .. slot, 'w:' .. slot, 'e:' .. slot)",
        '  elseif type(entry[1]) == "string" then latest = math.max(latest, tonumber(entry[3]))',
        '  end',
        'end',
        "if redis.call('HLEN', KEYS[1]) == 0 and redis.call('GET', KEYS[2]) == 'workspace-slots:' .. ARGV[1] then",
        "  redis.call('DEL', KEYS[1], KEYS[2], KEYS[3])",
        "elseif latest > 0 and redis.call('GET', KEYS[2]) == 'workspace-slots:' .. ARGV[1] then",
        '  for i = 1, 3 do',
        "    redis.call('PEXPIREAT', KEYS[i], latest)",
        '  end',
        'end',
        'return 1',
      ].join('\n'),
      keys.length,
      ...keys,
      incarnationId,
      assignmentId,
      guard?.token ?? '',
    );
  }
}
