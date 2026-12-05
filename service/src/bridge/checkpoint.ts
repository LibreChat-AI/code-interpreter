import type { BridgeSettlement } from '../../../packages/code/src/protocol';
import { credentialDigestKey, workerIdentityKey } from './pairing';

/** Private receipt data. Admission/negotiation must write this alongside the
 * exact ownership metadata and epoch; no production path enrolls it yet. */
export interface CheckpointAdmission {
  version: 1;
  epoch: string;
  ownerScope: string;
  tenantId: string;
  pairingGeneration: string;
}

export interface CheckpointCandidate {
  epoch: string;
  commitment: string;
}

export function isCheckpointDigest(value: string | undefined): value is string {
  return typeof value === 'string' && value.length === 64 && /^[a-f0-9]+$/.test(value);
}

/** Internal HTTP sidecar, not part of the shared BridgeSettlement protocol. */
function parseCheckpointCandidate(value: unknown): CheckpointCandidate | undefined {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return;
  let fields = 0;
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    if (key !== 'version' && key !== 'epoch' && key !== 'commitment') return;
    fields++;
  }
  if (fields !== 3) return;
  const { version, epoch, commitment } = value as Record<string, unknown>;
  if (
    version !== 1 ||
    typeof epoch !== 'string' ||
    epoch.length > 19 ||
    !/^[1-9][0-9]*$/.test(epoch) ||
    typeof commitment !== 'string' ||
    !isCheckpointDigest(commitment)
  ) return;
  return { epoch, commitment };
}

/** Keep ordinary settlement bytes (including key order) independent of the sidecar. */
export function splitCheckpointSettlement<TResult>(
  body: BridgeSettlement<TResult> & { checkpointCandidateV1?: unknown },
): {
  settlement: BridgeSettlement<TResult>;
  candidate?: CheckpointCandidate;
} {
  if (!Object.prototype.hasOwnProperty.call(body, 'checkpointCandidateV1')) return { settlement: body };
  const settlement = { ...body };
  delete settlement.checkpointCandidateV1;
  const candidate = parseCheckpointCandidate(body.checkpointCandidateV1);
  return candidate === undefined ? { settlement } : { settlement, candidate };
}

function decimal(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) && value.length <= 19;
}

export function readCheckpointAdmission(raw: string | undefined, epoch: string | undefined): CheckpointAdmission | undefined {
  if (raw == null || !decimal(epoch) || epoch === '0') return;
  try {
    const value = JSON.parse(raw) as Partial<CheckpointAdmission> | null;
    if (value?.version === 1 && value.epoch === epoch &&
      typeof value.ownerScope === 'string' && isCheckpointDigest(value.ownerScope) &&
      typeof value.tenantId === 'string' && value.tenantId.length > 0 &&
      decimal(value.pairingGeneration)) return value as CheckpointAdmission;
  } catch { /* Malformed optional metadata never blocks ordinary work. */ }
}

export interface CheckpointContext {
  keys: string[];
  args: string[];
  epoch: string;
  authority?: {
    workerId: string;
    activeCredentialId: string;
    // Only worker-originated votes have a signing credential.
    credentialId?: string;
  };
}

type CheckpointVote =
  | { kind: 'settlement'; candidate: CheckpointCandidate; digest: string; ackKey: string }
  | { kind: 'cleanup'; candidate: CheckpointCandidate }
  | { kind: 'finalization'; digest: string; key: string; outcome: string; assignment: string };

/** Append an advisory transition to an existing Redis CAS. The caller still
 * owns all normal commit, cleanup and release decisions. The shared receipt
 * context occupies keys 1..10 and args 1..9; authority and vote data follow. */
export function checkpointTransition(
  keys: string[], args: (string | number)[], context: CheckpointContext | undefined, vote: CheckpointVote,
): string[] {
  if (context?.authority == null || (vote.kind !== 'finalization' &&
    (vote.candidate.epoch !== context.epoch ||
      !isCheckpointDigest(vote.candidate.commitment)))) return [];
  const { workerId, activeCredentialId, credentialId } = context.authority;
  if (vote.kind !== 'finalization' && credentialId == null) return [];
  const keyOffset = keys.length;
  const argOffset = args.length;
  const k = (i: number) => `KEYS[${keyOffset + i}]`;
  const a = (i: number) => `ARGV[${argOffset + i}]`;
  const receipt = k(1);
  const field = (name: string) => `redis.pcall('HGET', ${receipt}, '${name}')`;
  const get = (i: number) => `redis.pcall('GET', ${k(i)})`;
  const put = (name: string, value: string) => `redis.call('HSET', ${receipt}, '${name}', ${value})`;
  const activeId = a(10);
  const worker = a(11);
  const value = a(12);
  keys.push(...context.keys, workerIdentityKey(workerId), credentialDigestKey(activeCredentialId));
  args.push(...context.args, activeCredentialId, workerId);
  if (vote.kind === 'finalization') {
    keys.push(vote.key);
    args.push(vote.digest, vote.outcome, vote.assignment);
  } else {
    // Even during rotation grace, the signing and active credentials can differ.
    keys.push(credentialDigestKey(credentialId ?? activeCredentialId));
    args.push(vote.candidate.commitment);
    if (vote.kind === 'settlement') {
      keys.push(vote.ackKey);
      args.push(vote.digest);
    }
  }
  // The optional reads use pcall and fail closed on wrong types. No proof
  // writes can create a receipt, and HSET leaves its original expiry intact.
  return [
    'do',
    '  local function credentialMatches(raw)',
    "    if type(raw) ~= 'string' or #raw > 8192 then return false end",
    '    local ok, credential = pcall(cjson.decode, raw)',
    "    return ok and type(credential) == 'table' and type(credential.binding) == 'table'",
    `      and credential.workerId == ${worker} and credential.identityId == ${a(6)} and credential.binding.tenantId == ${a(8)}`,
    '  end',
    '  local function eligible()',
    `    if ${field('metadata')} ~= ${a(1)} or ${field('checkpointAdmissionV1')} ~= ${a(2)} or ${field('epoch')} ~= ${a(3)} or redis.call('PTTL', ${receipt}) <= 0 then return false end`,
    `    if ${get(2)} ~= ${a(3)} or ${get(3)} ~= ${a(4)} or redis.call('EXISTS', ${k(4)}) ~= 0 then return false end`,
    `    if ${get(5)} ~= ${a(5)} or ${get(6)} ~= ${a(6)} then return false end`,
    `    if (${get(7)} or '0') ~= ${a(7)} or redis.call('EXISTS', ${k(8)}, ${k(9)}) ~= 0 then return false end`,
    `    if ${get(11)} ~= ${activeId} or not credentialMatches(${get(12)}) then return false end`,
    ...(vote.kind === 'settlement' ? [] : [
      `    if ${field('checkpointActiveCredentialId')} ~= ${activeId} then return false end`,
    ]),
    ...(vote.kind === 'finalization' || credentialId === activeCredentialId ? [] : [
      `    if not credentialMatches(${get(13)}) then return false end`,
    ]),
    `    local raw = ${get(10)}`,
    "    if type(raw) ~= 'string' then return false end",
    '    local ok, registration = pcall(cjson.decode, raw)',
    "    return ok and type(registration) == 'table' and type(registration.binding) == 'table'",
    `      and registration.workerId == ${worker} and registration.incarnationId == ${a(5)} and registration.identityId == ${a(6)} and registration.binding.tenantId == ${a(8)}`,
    '  end',
    `  if eligible() and ${field('checkpointCertificateV1')} == false then`,
    ...(vote.kind === 'settlement' ? [
      `    if ${get(14)} == ${a(4)} and ${field('checkpointCommitment')} == false and ${field('localCleanup')} == false then`,
      `      redis.call('HSET', ${receipt}, 'checkpointCommitment', ${value}, 'checkpointSettlementDigest', ${a(13)}, 'checkpointReceiptDigest', ${a(9)}, 'checkpointActiveCredentialId', ${activeId})`,
      '    end',
    ] : [
      `    local commitment = ${field('checkpointCommitment')}`,
      `    local digest = ${field('checkpointSettlementDigest')}`,
      "    if type(commitment) == 'string' and type(digest) == 'string' and",
      `      ${field('checkpointReceiptDigest')} == ${a(9)} and`,
      ...(vote.kind === 'cleanup' ? [
        `      commitment == ${value} and ${field('localCleanup')} == false then`,
        `      ${put('checkpointCleanupVote', 'digest')}`,
      ] : [
        `      digest == ${value} and ${field('resultCommitted')} == false and`,
        `      redis.pcall('HGET', ${k(13)}, 'state') == 'completed' and`,
        `      redis.pcall('HGET', ${k(13)}, 'outcome') == ${a(13)} and`,
        `      redis.pcall('HGET', ${k(13)}, 'assignment') == ${a(14)} then`,
        `      ${put('checkpointFinalizationVote', 'digest')}`,
      ]),
      `      if ${field('checkpointCleanupVote')} == digest and ${field('checkpointFinalizationVote')} == digest then`,
      "        local time = redis.call('TIME')",
      `        ${put('checkpointCertificateV1', `cjson.encode({version = 1, epoch = ${a(3)}, commitment = commitment, settlementDigest = digest, committedAtMs = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)})`)}`,
      '      end',
      '    end',
    ]),
    '  end',
    'end',
  ];
}
