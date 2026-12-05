import { randomBytes } from 'crypto';

import type Redis from 'ioredis';
import type { CheckpointCandidate, CheckpointContext } from './checkpoint';
import { BRIDGE_PROTOCOL_VERSION } from '../../../packages/code/src/protocol';
import { isCheckpointDigest } from './checkpoint';

export interface CheckpointProofRequest extends CheckpointCandidate {
  protocolVersion: typeof BRIDGE_PROTOCOL_VERSION;
  version: 1;
  incarnationId: string;
  originalIncarnationId: string;
  generation: number;
  slot: number;
}

export type CheckpointProof = { state: 'pending' | 'unavailable' } | {
  state: 'proven';
  version: 1;
  assignmentId: string;
  originalIncarnationId: string;
  generation: number;
  slot: number;
  epoch: string;
  commitment: string;
  committedAtMs: number;
};

export function parseCheckpointProofRequest(value: unknown): CheckpointProofRequest | undefined {
  if (value == null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 8) return;
  const body = value as Partial<CheckpointProofRequest>;
  const incarnation = /^[A-Za-z0-9_-]{16,128}$/;
  if (body.protocolVersion !== BRIDGE_PROTOCOL_VERSION || body.version !== 1 ||
    typeof body.incarnationId !== 'string' || !incarnation.test(body.incarnationId) ||
    typeof body.originalIncarnationId !== 'string' || !incarnation.test(body.originalIncarnationId) ||
    typeof body.generation !== 'number' || !Number.isSafeInteger(body.generation) || body.generation < 1 ||
    typeof body.slot !== 'number' || !Number.isInteger(body.slot) || body.slot < 0 || body.slot > 7 ||
    typeof body.epoch !== 'string' || !/^[1-9][0-9]{0,18}$/.test(body.epoch) ||
    typeof body.commitment !== 'string' || !isCheckpointDigest(body.commitment)) return;
  return body as CheckpointProofRequest;
}

// KEYS[1..10] and ARGV[1..9] are the exact receipt context used by the vote CAS.
// INFO is checked in both Lua calls so a role change cannot race a separate role probe.
const lookup = `
local function get(i) return redis.pcall('GET', KEYS[i]) end
local function field(name) return redis.pcall('HGET', KEYS[1], name) end
if field('metadata') ~= ARGV[1] or field('checkpointAdmissionV1') ~= ARGV[2] or field('epoch') ~= ARGV[3]
  or get(2) ~= ARGV[3] or redis.call('PTTL', KEYS[1]) <= 0 then return end
if get(5) ~= ARGV[10] or get(6) ~= ARGV[6] or (get(7) or '0') ~= ARGV[7]
  or get(13) ~= ARGV[12] or redis.call('EXISTS', KEYS[14]) ~= 1
  or redis.call('EXISTS', KEYS[8], KEYS[9], KEYS[11], KEYS[12], KEYS[4]) ~= 0 then return end
local raw = get(10)
if type(raw) ~= 'string' then return end
local ok, registration = pcall(cjson.decode, raw)
if not ok or type(registration) ~= 'table' or type(registration.binding) ~= 'table'
  or registration.incarnationId ~= ARGV[10] or registration.identityId ~= ARGV[6]
  or registration.binding.tenantId ~= ARGV[8] or type(registration.capabilities) ~= 'table'
  or type(registration.capabilities.workspaceLeaseSlots) ~= 'number'
  or registration.capabilities.workspaceLeaseSlots <= 1 then return end
if field('checkpointCommitment') ~= ARGV[11] or field('checkpointReceiptDigest') ~= ARGV[9] then return end
local server = redis.call('INFO', 'server')
local replication = redis.call('INFO', 'replication')
local persistence = redis.call('INFO', 'persistence')
if not string.find(server, 'redis_mode:standalone\\r\\n', 1, true)
  or not string.find(replication, 'role:master\\r\\n', 1, true)
  or not string.find(persistence, 'aof_enabled:1\\r\\n', 1, true) then return end
local major, minor = string.match(server, 'redis_version:(%d+)%.(%d+)%.')
if not major or tonumber(major) < 7 or (tonumber(major) == 7 and tonumber(minor) < 2) then return end
local run = string.match(server, 'run_id:(%x+)\\r\\n')
local timeline = string.match(replication, 'master_replid:(%x+)\\r\\n')
if not run or not timeline then return end
local primary = run .. ':' .. timeline
local certificate = field('checkpointCertificateV1')
if certificate == false then
  if ARGV[13] ~= '' and ARGV[4] == get(3) and ARGV[5] == ARGV[10] then return 'pending' end
  return
end
if type(certificate) ~= 'string' or redis.call('EXISTS', KEYS[3]) ~= 0 then return end
local digest = field('checkpointSettlementDigest')
local decoded, proof = pcall(cjson.decode, certificate)
if not decoded or type(proof) ~= 'table' or proof.version ~= 1 or proof.epoch ~= ARGV[3]
  or proof.commitment ~= ARGV[11] or type(digest) ~= 'string' or #digest ~= 64 or not string.match(digest, '^[0-9a-f]+$')
  or proof.settlementDigest ~= digest or field('checkpointCleanupVote') ~= digest
  or field('checkpointFinalizationVote') ~= digest or type(proof.committedAtMs) ~= 'number'
  or proof.committedAtMs < 1 or proof.committedAtMs > 9007199254740991 or proof.committedAtMs % 1 ~= 0 then return end
if ARGV[13] == '' then
  if primary ~= ARGV[14] or certificate ~= ARGV[15] then return end
else
  -- A distinct value orders an actual replicated write on every attempt, even after a lost reply.
  redis.call('HSET', KEYS[1], 'proofBarrier', ARGV[13])
end
return { primary, certificate }
`;

export interface CheckpointProofDurability {
  /** Only for an authoritative standalone primary with a no-data-loss failover policy. */
  durableReplicas: number;
}

export async function readCheckpointProof(
  redis: Redis,
  receiptKey: string,
  request: CheckpointProofRequest,
  assignmentId: string,
  durability: CheckpointProofDurability,
  timeoutMs: number,
  context: (raw: Record<string, string>) => CheckpointContext | undefined,
  keys: string[],
  activeCredentialId: string,
): Promise<CheckpointProof> {
  const unavailable = { state: 'unavailable' } as const;
  const { durableReplicas } = durability;
  if (!Number.isSafeInteger(durableReplicas) || durableReplicas < 0 ||
    redis.options.sentinels != null || redis.options.Connector != null) return unavailable;

  const connection = redis.duplicate({
    lazyConnect: true,
    enableOfflineQueue: false,
    retryStrategy: () => null,
    reconnectOnError: null,
    autoResendUnfulfilledCommands: false,
    enableAutoPipelining: false,
    connectTimeout: timeoutMs,
    commandTimeout: timeoutMs,
  });
  connection.on('error', () => { /* This isolated attempt fails closed below. */ });
  // Also bound the Redis handshake and the total attempt, not just individual commands.
  const timer = setTimeout(() => connection.disconnect(), timeoutMs);
  timer.unref();
  try {
    await connection.connect();
    const receipt = context(await connection.hgetall(receiptKey));
    if (receipt == null) return unavailable;
    const lookupKeys = [...receipt.keys, ...keys];
    const args = [...receipt.args, request.incarnationId, request.commitment, activeCredentialId];
    const first = await connection.eval(lookup, lookupKeys.length, ...lookupKeys, ...args, randomBytes(16).toString('hex'), '', '');
    if (first === 'pending') return { state: 'pending' };
    if (!Array.isArray(first) || first.length !== 2) return unavailable;

    const aof = await connection.call('WAITAOF', '1', durableReplicas, Math.max(1, Math.floor(timeoutMs / 2)));
    if (!Array.isArray(aof) || aof[0] !== 1 || typeof aof[1] !== 'number' || aof[1] < durableReplicas) return unavailable;
    const checked = await connection.eval(lookup, lookupKeys.length, ...lookupKeys, ...args, '', first[0], first[1]);
    if (!Array.isArray(checked) || checked[0] !== first[0] || checked[1] !== first[1] || connection.status !== 'ready') return unavailable;

    const { originalIncarnationId, generation, slot, epoch, commitment } = request;
    const { committedAtMs } = JSON.parse(first[1]) as { committedAtMs: number };
    return { state: 'proven', version: 1, assignmentId, originalIncarnationId, generation, slot, epoch, commitment, committedAtMs };
  } catch {
    return unavailable;
  } finally {
    clearTimeout(timer);
    connection.disconnect();
  }
}
