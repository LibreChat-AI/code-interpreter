import { createHash, randomBytes } from 'crypto';
import { isDeepStrictEqual } from 'node:util';

import type Redis from 'ioredis';
import type * as t from '../types';
import type {
  BridgeAssignment,
  BridgeCommandFailure,
  BridgeSettlement,
  BridgeWorkerRegistration,
  WorkspaceToolRequest,
  WorkspaceToolResult,
} from '../../../packages/code/src/protocol';

import {
  BRIDGE_CANCELLED_WORKSPACE_SETTLEMENT_GRACE_MS,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_WORKSPACE_COMMAND_SETTLEMENT_RESERVE_MS,
  isValidBridgeWorkerCapabilities,
  isValidBridgeWorkerId,
    isWorkspaceDetachedCommandKey,
    isWorkspaceMutationOperation,
    isWorkspaceLifecycleOperation,
    isWorkspaceToolRequest,
    isWorkspaceToolResult,
    readBridgeCommandFailure,
    workspaceDetachedCommandKey,
    workspaceIsolationKey,
    workspaceIsolationParent,
} from '../../../packages/code/src/protocol';
import type { BridgeWorkerBinding, RedisBridgePairingStore } from './pairing';
import { credentialDigestKey, workerIdentityKey } from './pairing';
import logger from '../logger';
import { hasLaneGit, laneGitPolicy } from './lane-git';
import { BridgeAdmissionQueue, durableAdmissionFence, durableQueuedClaimFence } from './admission';
import type { DurableWorkspaceGuard } from './admission';
import { BridgeWorkspaceSlots } from './slots';
import type { CheckpointAdmission, CheckpointCandidate, CheckpointContext } from './checkpoint';
import type { CheckpointProof, CheckpointProofDurability, CheckpointProofRequest } from './checkpoint-proof';
import { readCheckpointProof } from './checkpoint-proof';
import { checkpointTransition, isCheckpointDigest, readCheckpointAdmission } from './checkpoint';
import { restoreDispatchWriter, restoreRunAssignment } from './restore-reservation';
import type { ManagedCheckoutAdmission, RestoredReadFence } from '../../../packages/code/src/managed-checkout';
import type { RestoreDispatchEnrollment, VerifiedRestoreRunPermit } from './restore-reservation';
import type { WorkspaceRootIdentity } from '../../../packages/code/src/root-identity';
import type { StoredWorkspaceRequest } from '../workspace-tools/requests';

const PREFIX = 'codeapi:bridge:v1';
type PairedAuthorization = Awaited<ReturnType<RedisBridgePairingStore['authorize']>>;

export const BRIDGE_DRAIN_KEY = `${PREFIX}:maintenance:drain`;
const POLL_INTERVAL_MS = 100;
const DEFAULT_WORKER_TTL_SECONDS = 60;
const DEFAULT_REDIS_COMMAND_TIMEOUT_MS = 1_000;

export type CodeBridgeAssignment = BridgeAssignment<t.PayloadBody>;
export type CodeBridgeSettlement = BridgeSettlement<
  t.ExecuteResponse & {
    session_id: string;
    files?: t.FileRefs;
    run?: t.ExecuteResponse['run'];
  }
>;
export type CodeBridgeWorkspaceSettlement = BridgeSettlement<WorkspaceToolResult>;

type AnyCodeBridgeSettlement =
  | CodeBridgeSettlement
  | CodeBridgeWorkspaceSettlement;

export class BridgeStoreError extends Error {
  constructor(
    public readonly code:
      | 'WORKER_OFFLINE'
      | 'WORKER_UNAUTHORIZED'
      | 'WORKER_BUSY'
      | 'WORKER_QUEUE_FULL'
      | 'WORKSPACE_QUEUE_TIMEOUT'
      | 'ASSIGNMENT_EXPIRED'
      | 'ASSIGNMENT_FENCED'
      | 'ASSIGNMENT_NOT_FOUND'
      | 'WORKER_FENCED'
      | 'WORKER_QUARANTINED'
      | 'WORKSPACE_QUARANTINED'
      | 'WORKER_MISMATCH'
      | 'ASSIGNMENT_INVALID'
      | 'RESULT_INVALID',
    message: string,
  ) {
    super(message);
    this.name = 'BridgeStoreError';
  }
}

/** The admission fence rejected this dispatch before any work was assigned. */
class BridgeDrainError extends BridgeStoreError {
  constructor() {
    // Existing clients already retry this exact pre-admission 503.
    super('WORKSPACE_QUEUE_TIMEOUT', 'Code environment admission is paused for maintenance. The operation was not started.');
  }
}

function classifyPreEnqueueExpiry(
  error: unknown,
  args: { workspaceRequest?: WorkspaceToolRequest; workspaceId?: string; signal: AbortSignal },
): unknown {
  // A queue deadline reached before the assignment enqueue attempt is a
  // definite non-execution, including expiry during the initial Redis reads.
  if (
    (args.workspaceRequest != null || args.workspaceId != null) &&
    !args.signal.aborted &&
    error instanceof BridgeStoreError &&
    error.code === 'ASSIGNMENT_EXPIRED'
  ) {
    return new BridgeStoreError(
      'WORKSPACE_QUEUE_TIMEOUT',
      'Workspace capacity was unavailable before the queue deadline. The operation was not started. Wait for active work to finish or select an independent workspace on a machine with available capacity.',
    );
  }
  return error;
}

interface BridgeDispatchArgs {
  workerId: string;
  tenantId?: string;
  requireTenantBinding?: boolean;
  body: t.PayloadBody;
  headers: Record<string, string>;
  workspaceRequest?: WorkspaceToolRequest;
  workspaceId?: string;
  runtimeSessionId?: string;
  deadlineAtMs: number;
  executionTimeoutMs?: number;
  signal: AbortSignal;
  finalize?: (
    settlement: CodeBridgeSettlement,
    registration: RegisteredBridgeWorker,
  ) => Promise<CodeBridgeSettlement>;
}

interface StoredAssignment extends CodeBridgeAssignment {
  restoredRun?: true;
  leaseTokenHash: string;
  workerIdentityId?: string;
  workspaceFence?: string;
  durableRequestKey?: string;
  workspaceValidationOnly?: true;
}

export type DurableWorkspaceAssignment = StoredAssignment;

export type { DurableWorkspaceGuard } from './admission';

export interface DurableWorkspaceError {
  code: string;
  message: string;
  /** Why a worker could not run the command, when it reported a valid cause. */
  commandFailure?: BridgeCommandFailure;
}

export interface DurableWorkspaceOutcome {
  state: 'completed' | 'failed' | 'cancelled';
  result?: WorkspaceToolResult;
  error?: DurableWorkspaceError;
  settlement?: CodeBridgeWorkspaceSettlement;
  checkpointSettlementDigest?: string;
}

type AssignmentOwnership = Pick<
  StoredAssignment,
  | 'assignmentId'
  | 'workerId'
  | 'incarnationId'
  | 'workspaceFence'
  | 'workspaceLeaseSlot'
  | 'generation'
  | 'leaseTokenHash'
  | 'workerIdentityId'
  | 'expiresAt'
  | 'runtimeSessionId'
  | 'durableRequestKey'
>;

function ownership(assignment: AssignmentOwnership): AssignmentOwnership {
  const { assignmentId, workerId, incarnationId, workspaceFence, workspaceLeaseSlot,
    generation, leaseTokenHash, workerIdentityId, expiresAt, durableRequestKey } = assignment;
  return { assignmentId, workerId, incarnationId, workspaceFence, workspaceLeaseSlot,
    generation, leaseTokenHash, workerIdentityId, expiresAt, durableRequestKey };
}
const NATIVE_WORKSPACE_FENCE_PREFIX = 'native-workspace:';

/** Fence keys of the linked-worktree lanes enqueued beneath a checkout fence. */
function workspaceLaneFenceIndexKey(checkoutFenceKey: string): string {
  return `${checkoutFenceKey}:lanes`;
}

/** The fence of the checkout a linked-worktree lane nests beneath. While that
 * checkout is quarantined, its lanes may not start either. */
function workspaceFenceParent(fence: string): string | undefined {
  if (!fence.startsWith(NATIVE_WORKSPACE_FENCE_PREFIX)) return undefined;
  const parent = workspaceIsolationParent(
    fence.slice(NATIVE_WORKSPACE_FENCE_PREFIX.length),
  );
  return parent === undefined
    ? undefined
    : `${NATIVE_WORKSPACE_FENCE_PREFIX}${parent}`;
}

/** A detached command's fence belongs to its assignment alone and is never reset by an operator. */
function isDetachedCommandFence(fence: string | undefined): boolean {
  return (
    fence?.startsWith(NATIVE_WORKSPACE_FENCE_PREFIX) === true &&
    isWorkspaceDetachedCommandKey(fence.slice(NATIVE_WORKSPACE_FENCE_PREFIX.length))
  );
}

/** Fences of the worktree a detached command runs in and of the checkout that worktree nests beneath. */
function detachedCommandWorktreeFences(assignment: StoredAssignment): string[] {
  const request = assignment.request as WorkspaceToolRequest;
  const worktree = `${NATIVE_WORKSPACE_FENCE_PREFIX}${workspaceAdmissionId(
    request.workspaceId,
    request.workspaceInstanceId,
    request.worktree,
  )}`;
  const parent = workspaceFenceParent(worktree);
  return parent === undefined ? [worktree] : [worktree, parent];
}

function workspaceFenceReceiptKey(assignmentId: string): string {
  return `${assignmentKey(assignmentId)}:workspace-fence-owner`;
}

function assignmentWorkspace(
  assignment: AssignmentOwnership,
): string | undefined {
  return assignment.workspaceFence ?? assignment.runtimeSessionId;
}

export interface RegisteredBridgeWorker extends BridgeWorkerRegistration {
  binding?: BridgeWorkerBinding;
  credentialId?: string;
  identityId?: string;
  checkpointTicketPairingGeneration?: string;
}

export interface BridgeWorkerStatus {
  online: boolean;
  ready: boolean;
  leaseExpiresInMs?: number;
  capabilities?: BridgeWorkerRegistration['capabilities'];
}

function isWorkspaceMutation(request: WorkspaceToolRequest): boolean {
  return isWorkspaceMutationOperation(request.operation);
}

function isDetachedCommand(request: WorkspaceToolRequest): boolean {
  return request.operation === 'execute_command' && request.detached === true;
}

function supportsWorkspaceTool(
  registration: RegisteredBridgeWorker,
  request: WorkspaceToolRequest,
  detachedCommands: boolean,
): boolean {
  const capabilities = registration.capabilities.workspaceTools;
  const workspace = capabilities?.workspaces.find(
    (candidate) => candidate.id === request.workspaceId,
  );
  const supportsOperation =
    capabilities != null &&
    capabilities.operations.includes(request.operation) &&
    workspace != null &&
    (workspace.operations == null ||
      workspace.operations.includes(request.operation));
  if (!supportsOperation) {
    return supportsOperation;
  }
  if (
    request.workspaceInstanceId !== undefined &&
    workspace.workspaceInstances?.includes('git_worktree') !== true
  ) {
    return false;
  }
  if (
    request.worktree !== undefined &&
    workspace.workspaceScopes?.includes('git_linked_worktree') !== true
  ) {
    return false;
  }
  if (isWorkspaceLifecycleOperation(request.operation)) {
    // A worker-level operation must never implicitly grant lifecycle access to
    // every checkout. Require explicit opt-in from the selected workspace.
    return request.worktree !== undefined &&
      request.workspaceInstanceId === undefined &&
      workspace.operations?.includes(request.operation) === true;
  }
  if (request.operation === 'list_files' && request.afterPath !== undefined) {
    return capabilities?.listFileFeatures?.includes('after_path') === true;
  }
  if (isDetachedCommand(request)) {
    return (
      detachedCommands &&
      (registration.capabilities.workspaceLeaseSlots ?? 1) > 1 &&
      capabilities.commandFeatures?.includes('detached') === true
    );
  }
  if (request.operation === 'write_file') {
    const mode = request.overwrite === false ? 'create' : 'replace';
    const modes = capabilities?.writeFileModes;
    return request.overwrite === undefined && modes == null
      ? true
      : modes?.includes(mode) === true;
  }
  if (
    request.operation === 'preview_edit' ||
    request.operation === 'edit_file'
  ) {
    const mode = request.edits === undefined ? 'single' : 'batch';
    const modes = capabilities?.editFileModes;
    const supportsMode = modes == null ? mode === 'single' : modes.includes(mode);
    const features = capabilities?.editFileFeatures ?? [];
    const supportsMatching =
      request.matching === undefined || features.includes('tolerant_match');
    const supportsReplaceAll =
      request.edits?.some((edit) => edit.replaceAll !== undefined) !== true ||
      features.includes('replace_all');
    if (request.operation === 'preview_edit') {
      return supportsMode && supportsMatching && supportsReplaceAll;
    }
    return (
      supportsMode &&
      supportsMatching &&
      supportsReplaceAll &&
      (request.expectedBaseSha256 === undefined ||
        features.includes('expected_base_sha256'))
    );
  }
  return true;
}

function supportsWorkspaceProgrammatic(
  registration: RegisteredBridgeWorker,
  workspaceId: string,
  language: string,
  workspaceInstanceId?: string,
  worktree?: string,
): boolean {
  const capabilities = registration.capabilities.workspaceTools;
  const workspace = capabilities?.workspaces.find(
    (candidate) => candidate.id === workspaceId,
  );
  return (
    workspace != null &&
    (workspaceInstanceId === undefined ||
      workspace.workspaceInstances?.includes('git_worktree') === true) &&
    (worktree === undefined ||
      workspace.workspaceScopes?.includes('git_linked_worktree') === true) &&
    capabilities?.operations.includes('execute_command') === true &&
    (workspace.operations == null ||
      workspace.operations.includes('execute_command')) &&
    capabilities.programmaticLanguages?.includes(
      language as 'bash',
    ) === true
  );
}

function workspaceInstanceId(body: t.PayloadBody): string | undefined {
  if (
    typeof body === 'object' &&
    body != null &&
    'workspace_instance_id' in body &&
    typeof body.workspace_instance_id === 'string'
  ) {
    return body.workspace_instance_id;
  }
  return undefined;
}

function workspaceWorktree(body: t.PayloadBody): string | undefined {
  if (
    typeof body === 'object' &&
    body != null &&
    'workspace_worktree' in body &&
    typeof body.workspace_worktree === 'string'
  ) {
    return body.workspace_worktree;
  }
  return undefined;
}

export function workspaceAdmissionId(
  workspaceId: string,
  instanceId?: string,
  worktree?: string,
): string {
  return workspaceIsolationKey(workspaceId, instanceId, worktree);
}

/** The key a workspace tool request is admitted and fenced under. A detached command is
 * keyed by its own assignment, so it neither waits for nor holds its worktree. */
export function workspaceToolAdmissionId(
  request: WorkspaceToolRequest,
  assignmentId: string,
): string {
  return isDetachedCommand(request)
    ? workspaceDetachedCommandKey(assignmentId)
    : workspaceAdmissionId(request.workspaceId, request.workspaceInstanceId, request.worktree);
}

function workerKey(workerId: string): string {
  return `${PREFIX}:worker:${encodeURIComponent(workerId)}`;
}

function workerStableIdentityKey(workerId: string): string {
  return `${PREFIX}:stable-identity:${workerId}`;
}

function workerIncarnationKey(workerId: string): string {
  return `${PREFIX}:worker:${encodeURIComponent(workerId)}:incarnation`;
}

function workerRegistrationGenerationKey(workerId: string): string {
  return `${PREFIX}:worker:${encodeURIComponent(workerId)}:registration-generation`;
}

function workerRegistrationGenerationIncarnationKey(workerId: string): string {
  return `${PREFIX}:worker:${encodeURIComponent(workerId)}:registration-generation-incarnation`;
}

function workerReadyKey(workerId: string): string {
  return `${PREFIX}:worker:${encodeURIComponent(workerId)}:ready`;
}

function workerReadyToken(
  incarnationId: string,
  registrationGeneration: number,
): string {
  return `${incarnationId}:${registrationGeneration}`;
}

function incarnationFenceKey(workerId: string, incarnationId: string): string {
  return `${PREFIX}:worker:${encodeURIComponent(workerId)}:incarnation:${incarnationId}:fenced`;
}

function quarantineKey(workerId: string, incarnationId: string): string {
  return `${PREFIX}:worker:${encodeURIComponent(workerId)}:incarnation:${incarnationId}:quarantined`;
}

function workspaceQuarantineKey(
  workerId: string,
  runtimeSessionId: string,
): string {
  const sessionHash = createHash('sha256')
    .update(runtimeSessionId)
    .digest('hex');
  return `${PREFIX}:worker:${encodeURIComponent(workerId)}:workspace:${sessionHash}:quarantined`;
}

function queueKey(
  workerId: string,
  incarnationId: string,
  slot?: number,
): string {
  return `${PREFIX}:worker:${encodeURIComponent(workerId)}:incarnation:${incarnationId}:assignments${slot === undefined ? '' : `:slot:${slot}`}`;
}

function leaseClaimKey(
  workerId: string,
  incarnationId: string,
  slot?: number,
): string {
  return `${PREFIX}:worker:${encodeURIComponent(workerId)}:incarnation:${incarnationId}:lease-claim${slot === undefined ? '' : `:slot:${slot}`}`;
}

function leaseAckKey(
  workerId: string,
  incarnationId: string,
  slot?: number,
): string {
  return `${PREFIX}:worker:${encodeURIComponent(workerId)}:incarnation:${incarnationId}:lease-ack${slot === undefined ? '' : `:slot:${slot}`}`;
}

function generationKey(workerId: string): string {
  return `${PREFIX}:worker:${encodeURIComponent(workerId)}:generation`;
}

function lockKey(workerId: string): string {
  return `${PREFIX}:worker:${encodeURIComponent(workerId)}:lock`;
}

function lockIncarnationKey(workerId: string): string {
  return `${PREFIX}:worker:${encodeURIComponent(workerId)}:lock:incarnation`;
}

function assignmentKey(assignmentId: string): string {
  return `${PREFIX}:assignment:${assignmentId}`;
}

function withoutLaneGit(settlement: AnyCodeBridgeSettlement): AnyCodeBridgeSettlement {
  if (settlement.status !== 'fulfilled') return settlement;
  const { laneGit: _laneGit, ...result } = settlement.result as unknown as Record<string, unknown>;
  return { ...settlement, result } as AnyCodeBridgeSettlement;
}

type SettlementWithCommandFailure = AnyCodeBridgeSettlement & { commandFailure?: unknown };

function withoutCommandFailure(settlement: AnyCodeBridgeSettlement): AnyCodeBridgeSettlement {
  const { commandFailure: _commandFailure, ...rest }: SettlementWithCommandFailure = settlement;
  return rest as AnyCodeBridgeSettlement;
}

/**
 * Keep a rejected settlement's `commandFailure` only as `readBridgeCommandFailure` rebuilds it.
 * An invalid or unknown value is dropped, never an error: it must not refuse the rejection it
 * explains. A valid value stays exactly as sent, so a retry still matches byte for byte.
 */
function withValidCommandFailure(settlement: AnyCodeBridgeSettlement): AnyCodeBridgeSettlement {
  const { commandFailure }: SettlementWithCommandFailure = settlement;
  if (commandFailure === undefined) return settlement;
  const valid = settlement.status === 'rejected' ? readBridgeCommandFailure(commandFailure) : undefined;
  if (valid === undefined) return withoutCommandFailure(settlement);
  if (JSON.stringify(valid) === JSON.stringify(commandFailure)) return settlement;
  return { ...withoutCommandFailure(settlement), commandFailure: valid } as AnyCodeBridgeSettlement;
}

/** Whether a stored rejection and its retry differ only in a cause one replica kept and another dropped. */
function sameRejectionApartFromCommandFailure(existing: string, settlement: AnyCodeBridgeSettlement): boolean {
  if (settlement.status !== 'rejected') return false;
  const stored = JSON.parse(existing) as AnyCodeBridgeSettlement;
  return stored.status === 'rejected' &&
    JSON.stringify(withoutCommandFailure(stored)) === JSON.stringify(withoutCommandFailure(settlement));
}

function settlementKey(assignmentId: string): string {
  return `${PREFIX}:assignment:${assignmentId}:settlement`;
}

function assignmentDeadlineKey(assignmentId: string): string {
  return `${PREFIX}:assignment:${assignmentId}:deadline`;
}

function cancellationKey(assignmentId: string): string {
  return `${PREFIX}:assignment:${assignmentId}:cancelled`;
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function assignmentTtlSeconds(deadlineAtMs: number): number {
  return Math.max(1, Math.ceil((deadlineAtMs - Date.now()) / 1000) + 30);
}

function assignmentOutcomeTtlSeconds(assignment: AssignmentOwnership): number {
  return assignment.durableRequestKey == null
    ? assignmentTtlSeconds(Date.parse(assignment.expiresAt))
    : 24 * 60 * 60;
}

async function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return;
  await new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function signalAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

async function boundedCommand<T>(
  command: Promise<T>,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  void command.catch(() => undefined);
  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = (): void =>
      finish(() =>
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new Error(`${label} aborted`),
        ),
      );
    const timer = setTimeout(
      () => finish(() => reject(new Error(`${label} timed out`))),
      timeoutMs,
    );
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    command.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

export class RedisBridgeStore {
  private readonly restoreDispatch?: RestoreDispatchEnrollment;

  constructor(
    private readonly redis: Redis,
    private readonly workerTtlSeconds = DEFAULT_WORKER_TTL_SECONDS,
    private readonly redisCommandTimeoutMs = DEFAULT_REDIS_COMMAND_TIMEOUT_MS,
    private readonly maxWorkspaceLeaseSlots = 1,
    /** Accept `laneGit` on command results and offer `lane_git` at registration. Off by default. */
    public readonly laneGitEnabled = false,
    /** Schedule `detached` commands apart from their worktree. On by default; needs more than one slot. */
    private readonly detachedCommandsEnabled = true,
    /** Internal proof transitions only; not wired to deployment configuration or negotiation. */
    private readonly checkpointProofEnabled = false,
    private readonly checkpointProofDurability?: CheckpointProofDurability,
    /** Test-only until ticket consumption and publication are ready. */
    private readonly checkpointLeaseTicketsEnabled = false,
    /** Dark, process-local injection only; not wired to deployment configuration. */
    restoreDispatch?: RestoreDispatchEnrollment,
  ) {
    this.restoreDispatch = restoreDispatch == null ? undefined
      : { workspaceId: restoreDispatch.workspaceId, checkout: { ...restoreDispatch.checkout } };
    if (
      !Number.isSafeInteger(maxWorkspaceLeaseSlots) ||
      maxWorkspaceLeaseSlots < 1 ||
      maxWorkspaceLeaseSlots > 8
    ) {
      throw new Error(
        'Workspace lease slot ceiling must be an integer from 1 to 8',
      );
    }
  }

  offersCheckpointLeaseTicket(registration: RegisteredBridgeWorker, auth: PairedAuthorization | undefined): boolean {
    return this.checkpointLeaseTicketsEnabled && auth != null && auth.workerId === registration.workerId &&
      auth.identityId != null && auth.identityId === registration.identityId &&
      auth.binding != null && auth.binding.tenantId === registration.binding?.tenantId &&
      auth.credentialId === auth.activeCredentialId && auth.credentialId === registration.credentialId &&
      Number.isSafeInteger(auth.pairingGeneration) && auth.pairingGeneration >= 0 &&
      registration.capabilities.checkpointLeaseTicketV1 === true &&
      registration.capabilities.workspaceTools?.worktreeOwnerScope === true &&
      registration.capabilities.workspaceTools.operations.includes('create_worktree') &&
      registration.capabilities.requiresReadyConfirmation === true &&
      this.workspaceLeaseCapacity(registration.capabilities.workspaceLeaseSlots) > 1;
  }

  workspaceLeaseCapacity(requested = 1): number {
    return Math.min(this.maxWorkspaceLeaseSlots, requested);
  }

  /** Whether registration offers `detached`: one slot always stays free of detached commands. */
  get detachedCommandsOffered(): boolean {
    return this.detachedCommandsEnabled && this.maxWorkspaceLeaseSlots > 1;
  }

  private async dispatchCommand<T>(
    command: () => Promise<T>,
    args: { deadlineAtMs: number; signal: AbortSignal },
    label: string,
  ): Promise<T> {
    this.assertDispatchActive(args.signal, args.deadlineAtMs);
    try {
      return await boundedCommand(
        command(),
        Math.max(
          1,
          Math.min(this.redisCommandTimeoutMs, args.deadlineAtMs - Date.now()),
        ),
        label,
        args.signal,
      );
    } catch (error) {
      this.assertDispatchActive(args.signal, args.deadlineAtMs);
      throw error;
    }
  }

  private async leaseCommand<T>(
    command: Promise<T>,
    signal: AbortSignal | undefined,
    label: string,
  ): Promise<T> {
    return await boundedCommand(
      command,
      this.redisCommandTimeoutMs,
      label,
      signal,
    );
  }

  /** Returns only the worker's ephemeral registration state. The registration
   * is the heartbeat: when its TTL expires the worker is offline. */
  async workerStatus(workerId: string): Promise<BridgeWorkerStatus> {
    const snapshot = (await boundedCommand(
      this.redis.eval(
        [
          "local registration = redis.call('GET', KEYS[1])",
          "if not registration then return { false, false, false, -2 } end",
          'return {',
          '  registration,',
          "  redis.call('GET', KEYS[2]) or false,",
          "  redis.call('GET', KEYS[3]) or false,",
          "  redis.call('PTTL', KEYS[1])",
          '}',
        ].join('\n'),
        3,
        workerKey(workerId),
        workerReadyKey(workerId),
        workerRegistrationGenerationKey(workerId),
      ),
      this.redisCommandTimeoutMs,
      'Bridge worker status',
    )) as [string | null, string | null, string | null, number];
    const [rawRegistration, readyToken, registrationGeneration, leaseExpiresInMs] = snapshot;
    if (rawRegistration == null || rawRegistration === '' || leaseExpiresInMs <= 0) {
      return { online: false, ready: false };
    }

    let registration: RegisteredBridgeWorker;
    try {
      registration = JSON.parse(rawRegistration) as RegisteredBridgeWorker;
    } catch {
      return { online: false, ready: false };
    }
    if (
      registration.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
      !isValidBridgeWorkerId(registration.workerId) ||
      registration.workerId !== workerId ||
      typeof registration.incarnationId !== 'string' ||
      !isValidBridgeWorkerCapabilities(registration.capabilities)
    ) {
      return { online: false, ready: false };
    }

    const requiresConfirmation = registration.capabilities.requiresReadyConfirmation === true;
    const ready =
      !requiresConfirmation ||
      (registrationGeneration != null &&
        readyToken === workerReadyToken(registration.incarnationId, Number(registrationGeneration)));
    return {
      online: true,
      ready,
      leaseExpiresInMs,
      capabilities: registration.capabilities,
    };
  }

  /** Requires an operator-confirmed stop of the old worker and its executor tree. */
  async recoverStoppedWorker(workerId: string, incarnationId: string): Promise<void> {
    const lock = lockKey(workerId);
    const slots = `${workerKey(workerId)}:workspace-slots`;
    const lockOwner = await boundedCommand(this.redis.get(lock), this.redisCommandTimeoutMs, 'Restart recovery lock read');
    const concurrent = lockOwner === `workspace-slots:${incarnationId}`;
    const ids = concurrent
      ? Object.entries(await boundedCommand(this.redis.hgetall(slots), this.redisCommandTimeoutMs, 'Restart recovery slots read'))
          .filter(([field]) => /^a:[0-7]$/.test(field)).map(([, id]) => id)
      : lockOwner == null ? [] : [lockOwner];
    const keys = [workerIncarnationKey(workerId), lock, lockIncarnationKey(workerId), slots,
      incarnationFenceKey(workerId, incarnationId), workerKey(workerId), workerReadyKey(workerId)];
    const args = [incarnationId, lockOwner ?? '', concurrent ? '1' : '0', String(ids.length)];
    for (const id of ids) {
      const raw = await boundedCommand(this.redis.get(assignmentKey(id)), this.redisCommandTimeoutMs, 'Restart recovery assignment read');
      const assignment = raw == null ? undefined : JSON.parse(raw) as StoredAssignment;
      if (assignment != null && (assignment.workerId !== workerId || assignment.incarnationId !== incarnationId)) {
        throw new BridgeStoreError('WORKER_FENCED', 'Restart recovery assignment owner changed');
      }
      // A detached command is not indexed under the checkout fence. Do not
      // bypass its worker-side recovery until the affected root can be proven.
      if (assignment != null && isDetachedCommandFence(assignment.workspaceFence)) {
        throw new BridgeStoreError('WORKER_BUSY', 'Detached work requires normal recovery');
      }
      const workspace = assignment == null ? undefined : assignmentWorkspace(assignment);
      keys.push(assignmentKey(id), settlementKey(id), assignmentDeadlineKey(id), cancellationKey(id),
        workspace == null ? `${assignmentKey(id)}:no-workspace` : workspaceQuarantineKey(workerId, workspace), `${assignmentKey(id)}:stopped-recovery`);
      args.push(id, raw ?? '', workspace == null ? '0' : '1', JSON.stringify({
        protocolVersion: BRIDGE_PROTOCOL_VERSION, incarnationId,
        generation: assignment?.generation, leaseToken: assignment?.leaseToken,
        status: 'rejected', error: 'Worker was stopped before a result could be confirmed. Do not replay automatically.',
      }));
    }
    const accepted = await boundedCommand(this.redis.eval([
      "local current = redis.call('GET', KEYS[1])",
      "if current and current ~= ARGV[1] then return 0 end",
      "if not current and (ARGV[2] == '' or redis.call('EXISTS', KEYS[6]) == 1 or redis.call('GET', KEYS[3]) ~= ARGV[1]) then return 0 end",
      "if (redis.call('GET', KEYS[2]) or '') ~= ARGV[2] then return 0 end",
      "if ARGV[2] ~= '' and redis.call('GET', KEYS[3]) ~= ARGV[1] then return 0 end",
      'local n = tonumber(ARGV[4])',
      "if ARGV[3] == '1' then",
      '  local count = 0',
      '  for slot = 0, 7 do',
      "    local id = redis.call('HGET', KEYS[4], 'a:' .. slot)",
      '    if id then',
      "      if redis.call('HGET', KEYS[4], 'i:' .. slot) ~= ARGV[1] then return 0 end",
      '      local found = false',
      '      for i = 0, n-1 do if ARGV[5+i*4] == id then found = true end end',
      '      if not found then return 0 end',
      '      count = count + 1',
      '    end',
      '  end',
      '  if count ~= n then return 0 end',
      "elseif redis.call('EXISTS', KEYS[4]) == 1 then return 0 end",
      'for i = 0, n-1 do',
      "  if (redis.call('GET', KEYS[8+i*6]) or '') ~= ARGV[6+i*4] then return 0 end",
      'end',
      "redis.call('SET', KEYS[5], '1')",
      'for i = 0, n-1 do',
      '  local k = 8+i*6',
      '  local a = 5+i*4',
      // No confirmed local cleanup: preserve the root fence even if the result won.
      "  if ARGV[a+2] == '1' and redis.call('GET', KEYS[k+4]) == ARGV[a] then",
      "    redis.call('SET', KEYS[k+4], 'quarantined:' .. ARGV[a])",
      '  end',
      "  if redis.call('EXISTS', KEYS[k+1]) == 1 then redis.call('SET', KEYS[k+5], '1', 'EX', 86400) end",
      "  if ARGV[a+1] ~= '' then redis.call('SET', KEYS[k+1], ARGV[a+3], 'EX', 86400, 'NX') end",
      "  redis.call('SET', KEYS[k+3], '1', 'EX', 86400)",
      "  redis.call('DEL', KEYS[k+2])",
      'end',
      "redis.call('DEL', KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[6], KEYS[7])",
      'return 1',
    ].join('\n'), keys.length, ...keys, ...args), this.redisCommandTimeoutMs, 'Restart recovery commit');
    if (Number(accepted) !== 1) throw new BridgeStoreError('WORKER_FENCED', 'Restart recovery ownership changed');
  }

  async register(
    registration: RegisteredBridgeWorker,
    authorization?:
      | string
      | {
          identityId?: string;
          pairingGeneration?: number;
          activeCredentialId?: string;
        }
      | PairedAuthorization,
  ): Promise<number> {
    registration = { ...registration };
    delete registration.checkpointTicketPairingGeneration;
    if (typeof authorization === 'object' && 'workerId' in authorization &&
      this.offersCheckpointLeaseTicket(registration, authorization)) {
      registration.checkpointTicketPairingGeneration = String(authorization.pairingGeneration);
    }
    if (registration.capabilities.workspaceLeaseSlots !== undefined) {
      if (
        !isValidBridgeWorkerCapabilities(registration.capabilities) ||
        registration.capabilities.requiresReadyConfirmation !== true
      ) {
        throw new BridgeStoreError(
          'WORKER_MISMATCH',
          'Concurrent workspaces require readiness negotiation',
        );
      }
      registration = {
        ...registration,
        capabilities: {
          ...registration.capabilities,
          workspaceLeaseSlots: this.workspaceLeaseCapacity(
            registration.capabilities.workspaceLeaseSlots,
          ),
        },
      };
    }
    const authorizationObject =
      typeof authorization === 'object' ? authorization : undefined;
    const expectedActiveCredentialId =
      typeof authorization === 'string'
        ? authorization
        : authorizationObject?.activeCredentialId;
    const script = [
      'if ARGV[5] ~= "" then',
      '  local pairingGeneration = redis.call(\'GET\', KEYS[7]) or "0"',
      '  if pairingGeneration ~= ARGV[5] then return -5 end',
      '  if ARGV[6] ~= "" then',
      "    if redis.call('GET', KEYS[8]) ~= ARGV[6] then return -5 end",
      '  elseif ARGV[7] ~= "" and redis.call(\'GET\', KEYS[9]) ~= ARGV[7] then return -5',
      '  end',
      'end',
      'if ARGV[8] ~= "" then',
      "  local stableIdentity = redis.call('GET', KEYS[8])",
      '  if stableIdentity and stableIdentity ~= ARGV[8] then return -4 end',
      '  if not stableIdentity then',
      '    if ARGV[7] ~= "" and redis.call(\'GET\', KEYS[9]) ~= ARGV[7] then return -4 end',
      '    redis.call(\'SET\', KEYS[8], ARGV[8], "EX", ARGV[3])',
      '  end',
      'elseif ARGV[7] ~= "" and redis.call(\'GET\', KEYS[9]) ~= ARGV[7] then return -4',
      'end',
      "if redis.call('EXISTS', KEYS[3]) == 1 then return -2 end",
      "if redis.call('EXISTS', KEYS[2]) == 1 then return -1 end",
      "local current = redis.call('GET', KEYS[4])",
      "if current == ARGV[1] and redis.call('EXISTS', KEYS[5]) == 1 and (redis.call('GET', KEYS[13]) or \"1\") ~= ARGV[10] then return -3 end",
      "if not current and redis.call('EXISTS', KEYS[5]) == 1 then",
      "  local owner = redis.call('GET', KEYS[6])",
      '  if owner ~= ARGV[1] then return -3 end',
      'end',
      'if current then',
      '  if current ~= ARGV[1] then',
      "    if redis.call('EXISTS', KEYS[5]) == 1 then return -3 end",
      "    redis.call('SET', ARGV[4] .. current .. ':fenced', \"1\")",
      '  end',
      'end',
      'local registrationGeneration = tonumber(redis.call(\'GET\', KEYS[10]) or \"0\")',
      "local registrationGenerationIncarnation = redis.call('GET', KEYS[11])",
      'local registrationGenerationChanged = false',
      'if registrationGeneration < 1 or registrationGenerationIncarnation ~= ARGV[1] then',
      "  registrationGeneration = redis.call('INCR', KEYS[10])",
      "  redis.call('SET', KEYS[11], ARGV[1])",
      '  registrationGenerationChanged = true',
      'end',
      'redis.call(\'SET\', KEYS[1], ARGV[2], \"EX\", ARGV[3])',
      'redis.call(\'SET\', KEYS[4], ARGV[1], \"EX\", ARGV[3])',
      'redis.call(\'SET\', KEYS[13], ARGV[10], \"EX\", ARGV[3])',
      'if ARGV[9] == "1" and registrationGenerationChanged then redis.call(\'DEL\', KEYS[12]) end',
      'return registrationGeneration',
    ].join('\n');
    const result = Number(
      await boundedCommand(
        this.redis.eval(
          script,
          13,
          workerKey(registration.workerId),
          incarnationFenceKey(
            registration.workerId,
            registration.incarnationId,
          ),
          quarantineKey(registration.workerId, registration.incarnationId),
          workerIncarnationKey(registration.workerId),
          lockKey(registration.workerId),
          lockIncarnationKey(registration.workerId),
          `${PREFIX}:pairing-generation:${registration.workerId}`,
          `${PREFIX}:stable-identity:${registration.workerId}`,
          `${PREFIX}:identity:${registration.workerId}`,
          workerRegistrationGenerationKey(registration.workerId),
          workerRegistrationGenerationIncarnationKey(registration.workerId),
          workerReadyKey(registration.workerId),
          `${PREFIX}:worker:${encodeURIComponent(registration.workerId)}:workspace-slot-capacity`,
          registration.incarnationId,
          JSON.stringify(registration),
          String(this.workerTtlSeconds),
          `${PREFIX}:worker:${encodeURIComponent(registration.workerId)}:incarnation:`,
          authorizationObject?.pairingGeneration == null
            ? ''
            : String(authorizationObject.pairingGeneration),
          authorizationObject?.identityId ?? '',
          expectedActiveCredentialId ?? '',
          registration.identityId ?? '',
          registration.capabilities.requiresReadyConfirmation === true
            ? '1'
            : '0',
          String(registration.capabilities.workspaceLeaseSlots ?? 1),
        ),
        this.redisCommandTimeoutMs,
        'Bridge worker registration',
      ),
    );
    if (result === -2) {
      throw new BridgeStoreError(
        'WORKER_QUARANTINED',
        'Bridge worker incarnation is quarantined',
      );
    }
    if (result === -1) {
      throw new BridgeStoreError(
        'WORKER_FENCED',
        'Bridge worker incarnation was replaced',
      );
    }
    if (result === -3) {
      throw new BridgeStoreError(
        'WORKER_BUSY',
        'Bridge worker cannot be replaced during an active assignment',
      );
    }
    if (result === -4) {
      throw new BridgeStoreError(
        'WORKER_UNAUTHORIZED',
        'Bridge worker authorization was revoked before registration completed',
      );
    }
    if (result === -5) {
      throw new BridgeStoreError(
        'WORKER_FENCED',
        'Bridge worker authorization was revoked before registration completed',
      );
    }
    if (!Number.isSafeInteger(result) || result < 1) {
      throw new Error(
        'Bridge worker registration returned an invalid generation',
      );
    }
    return result;
  }

  async confirmReady(
    workerId: string,
    incarnationId: string,
    registrationGeneration: number,
  ): Promise<void> {
    const result = Number(
      await boundedCommand(
        this.redis.eval(
          [
            'if redis.call(\'EXISTS\', KEYS[1]) == 0 then return -1 end',
            'if redis.call(\'GET\', KEYS[2]) ~= ARGV[1] then return -2 end',
            'if redis.call(\'GET\', KEYS[3]) ~= ARGV[2] then return -2 end',
            'if redis.call(\'GET\', KEYS[4]) ~= ARGV[1] then return -2 end',
            'if redis.call(\'EXISTS\', KEYS[5]) == 1 then return -2 end',
            'if redis.call(\'EXISTS\', KEYS[6]) == 1 then return -3 end',
            'redis.call(\'SET\', KEYS[7], ARGV[3], "EX", ARGV[4])',
            'return 1',
          ].join('\n'),
          7,
          workerKey(workerId),
          workerIncarnationKey(workerId),
          workerRegistrationGenerationKey(workerId),
          workerRegistrationGenerationIncarnationKey(workerId),
          incarnationFenceKey(workerId, incarnationId),
          quarantineKey(workerId, incarnationId),
          workerReadyKey(workerId),
          incarnationId,
          String(registrationGeneration),
          workerReadyToken(incarnationId, registrationGeneration),
          String(
            Math.min(
              this.workerTtlSeconds,
              Math.ceil(this.workerTtlSeconds / 2) + 5,
            ),
          ),
        ),
        this.redisCommandTimeoutMs,
        'Bridge worker readiness confirmation',
      ),
    );
    if (result === -1) {
      throw new BridgeStoreError(
        'WORKER_OFFLINE',
        'Bridge worker registration expired before readiness confirmation',
      );
    }
    if (result === -2) {
      throw new BridgeStoreError(
        'WORKER_FENCED',
        'Bridge worker readiness confirmation is stale',
      );
    }
    if (result === -3) {
      throw new BridgeStoreError(
        'WORKER_QUARANTINED',
        'Bridge worker incarnation is quarantined',
      );
    }
    if (result !== 1) {
      throw new Error('Bridge worker readiness confirmation failed');
    }
  }

  async prepareDurableWorkspaceTool(args: {
    workerId: string; tenantId: string; requireTenantBinding: boolean;
    request: WorkspaceToolRequest; executionTimeoutMs: number; queueWaitMs: number;
  }): Promise<RegisteredBridgeWorker> {
    if (!isWorkspaceToolRequest(args.request) ||
      !Number.isSafeInteger(args.executionTimeoutMs) || args.executionTimeoutMs < 1 || args.executionTimeoutMs > 305_000 ||
      !Number.isSafeInteger(args.queueWaitMs) || args.queueWaitMs < 1 || args.queueWaitMs > 300_000) {
      throw new BridgeStoreError('ASSIGNMENT_INVALID', 'Invalid durable workspace request');
    }
    const current = await boundedCommand(this.dispatchableRegistration(args.workerId), this.redisCommandTimeoutMs, 'Durable worker registration');
    if (current == null) throw new BridgeStoreError('WORKER_OFFLINE', 'Code environment is offline');
    const registration = current.registration;
    if ((args.requireTenantBinding && registration.binding == null) ||
      (registration.binding != null && registration.binding.tenantId !== args.tenantId)) {
      throw new BridgeStoreError('WORKER_UNAUTHORIZED', 'Code environment is not authorized for this tenant');
    }
    if ((registration.capabilities.workspaceLeaseSlots ?? 1) > this.maxWorkspaceLeaseSlots ||
      !supportsWorkspaceTool(registration, args.request, this.detachedCommandsOffered)) {
      throw new BridgeStoreError('WORKER_MISMATCH', 'Code environment does not support the requested workspace operation');
    }
    return registration;
  }

  async advanceDurableWorkspaceTool(
    record: StoredWorkspaceRequest,
    guard: DurableWorkspaceGuard,
  ): Promise<DurableWorkspaceOutcome | undefined> {
    if (record.state === 'queued') {
      if (record.cancelRequested === true) return { state: 'cancelled' };
      if (Date.now() >= record.queueDeadlineAtMs) return {
        state: 'failed', error: { code: 'WORKSPACE_QUEUE_TIMEOUT', message: 'Workspace admission deadline expired. The operation was not started.' },
      };
      // Keep existing durable submissions queued; admitted work still settles.
      if (await this.isDraining()) return;
      const registration = await this.prepareDurableWorkspaceTool({
        ...record, queueWaitMs: Math.max(1, record.queueDeadlineAtMs - Date.now()),
      });
      if (registration.incarnationId !== record.registration.incarnationId ||
        registration.identityId !== record.registration.identityId ||
        registration.binding?.tenantId !== record.registration.binding?.tenantId) {
        throw new BridgeStoreError('WORKER_FENCED', 'Code environment changed while the request was waiting');
      }
      const admission = new BridgeAdmissionQueue(this.redis);
      const workspace = workspaceToolAdmissionId(record.request, record.id);
      const capacity = registration.capabilities.workspaceLeaseSlots ?? 1;
      if (capacity === 1 && !await admission.isHead(record.workerId, record.id)) return;
      const expiresAtMs = Date.now() + record.executionTimeoutMs;
      const ttlSeconds = assignmentTtlSeconds(expiresAtMs);
      let slot: number | undefined;
      if (capacity > 1) {
        slot = await new BridgeWorkspaceSlots(this.redis).reserve({
          workerId: record.workerId, incarnationId: registration.incarnationId,
          assignmentId: record.id, workspaceId: workspace, capacity,
          expiresAtMs: Date.now() + ttlSeconds * 1000, refreshOwned: true, guard,
        });
        if (slot === undefined) return;
      } else if (!await this.acquireLock(record.workerId, record.id, registration.incarnationId, ttlSeconds, true, guard)) return;
      if (Date.now() >= record.queueDeadlineAtMs) return {
        state: 'failed', error: { code: 'WORKSPACE_QUEUE_TIMEOUT', message: 'Workspace admission deadline expired. The operation was not started.' },
      };
      const leaseToken = randomBytes(32).toString('base64url');
      const assignment: StoredAssignment = {
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        assignmentId: record.id, workerId: record.workerId,
        incarnationId: registration.incarnationId,
        generation: await this.redis.incr(generationKey(record.workerId)),
        leaseToken, leaseTokenHash: tokenHash(leaseToken),
        workerIdentityId: registration.identityId,
        workspaceFence: `${NATIVE_WORKSPACE_FENCE_PREFIX}${workspace}`,
        workspaceLeaseSlot: slot, executionKind: 'workspace_tool', durableRequestKey: record.key,
        expiresAt: new Date(Date.now() + record.executionTimeoutMs).toISOString(),
        request: record.request,
        ...(record.request.operation === 'create_worktree' && record.worktreeOwnerScope != null &&
          registration.capabilities.workspaceTools?.worktreeOwnerScope === true
          ? { worktreeOwnerScope: record.worktreeOwnerScope } : {}),
        ...(record.request.operation === 'execute_command' && record.executionTimeoutMs ===
          (record.request.timeoutMs ?? 0) + BRIDGE_WORKSPACE_COMMAND_SETTLEMENT_RESERVE_MS
          ? { commandSettlementReserveMs: BRIDGE_WORKSPACE_COMMAND_SETTLEMENT_RESERVE_MS }
          : {}),
      };
      const ready = await this.dispatchableRegistration(record.workerId);
      if (ready == null) throw new BridgeStoreError('WORKER_OFFLINE', 'Code environment is temporarily unavailable');
      if (ready.registration.incarnationId !== registration.incarnationId ||
        ready.registration.identityId !== registration.identityId ||
        ready.registration.binding?.tenantId !== registration.binding?.tenantId ||
        !supportsWorkspaceTool(ready.registration, record.request, this.detachedCommandsOffered)) {
        throw new BridgeStoreError('WORKER_FENCED', 'Code environment changed before admission');
      }
      try {
        const ticketRegistration = this.checkpointLeaseTicketsEnabled && record.requireTenantBinding &&
          ready.registration.binding?.tenantId === record.tenantId && ready.readyToken != null &&
          slot !== undefined && isCheckpointDigest(assignment.worktreeOwnerScope) &&
          ready.registration.checkpointTicketPairingGeneration != null ? ready.registration : undefined;
        await this.enqueueForActiveIncarnation(assignment, assignmentTtlSeconds(Date.parse(assignment.expiresAt)),
          ready.readyToken, guard, ticketRegistration, ready.registration);
      } catch (error) {
        // The atomic drain check rejected enqueue; release only our reservation.
        if (!(error instanceof BridgeDrainError)) throw error;
        if (slot === undefined) await this.releaseLock(record.workerId, record.id, guard);
        else await new BridgeWorkspaceSlots(this.redis).release(record.workerId, registration.incarnationId, record.id, guard);
      }
      return;
    }
    const assignment = record.assignment;
    if (assignment == null) throw new Error('Durable admitted request has no assignment');
    let raw: string | null;
    let settlement: CodeBridgeWorkspaceSettlement;
    try {
      raw = await boundedCommand(this.redis.get(settlementKey(record.id)), this.redisCommandTimeoutMs, 'Durable settlement lookup');
      if (raw == null && record.cancelRequested !== true && Date.now() < Date.parse(assignment.expiresAt)) return;
      if (raw == null) {
        const controller = new AbortController();
        if (record.cancelRequested === true) controller.abort();
        raw = await this.waitForSettlementBytes(assignment, Date.parse(assignment.expiresAt), controller.signal);
      }
      settlement = JSON.parse(raw) as CodeBridgeWorkspaceSettlement;
    } catch (error) {
      if (!(error instanceof BridgeStoreError) || error.code !== 'ASSIGNMENT_EXPIRED') throw error;
      if (record.cancelRequested === true && !isWorkspaceMutation(record.request)) return { state: 'cancelled' };
      return { state: 'failed', error: { code: error.code, message: 'Assignment ended without a confirmed result. Do not replay this operation.' } };
    }
    if (settlement.status === 'fulfilled') {
      if (!isWorkspaceToolResult(record.request, settlement.result, record.registration.capabilities.workspaceTools)) {
        return { state: 'failed', error: { code: 'RESULT_INVALID', message: 'Code environment returned an invalid workspace result. Do not replay this operation.' } };
      }
      return {
        state: 'completed', result: settlement.result, settlement,
        ...(this.checkpointProofEnabled && assignment.worktreeOwnerScope != null &&
          assignment.workspaceLeaseSlot !== undefined && record.request.operation === 'create_worktree'
          ? { checkpointSettlementDigest: tokenHash(raw) } : {}),
      };
    }
    const commandFailure = readBridgeCommandFailure(settlement.commandFailure);
    return {
      state: record.cancelRequested === true ? 'cancelled' : 'failed',
      error: {
        code: settlement.errorCode ?? 'WORKSPACE_TOOL_REJECTED', message: settlement.error,
        ...(commandFailure !== undefined ? { commandFailure } : {}),
      },
      settlement,
    };
  }

  async finishDurableWorkspaceTool(record: StoredWorkspaceRequest): Promise<void> {
    if (record.assignment != null) {
      if (record.settlement != null) {
        await this.commitPendingWorkspace(record.assignment, record.settlement, record.key, record);
      }
      await this.cleanupDispatch(record.workerId, record.id, record.assignment);
      await this.releaseManagedWriter(record.assignment);
    } else {
      await this.cleanupUnassignedSlot(record.workerId, record.registration.incarnationId, record.id);
    }
    await new BridgeAdmissionQueue(this.redis).leave(record.workerId, record.id);
  }

  private async isDraining(): Promise<boolean> {
    return (await boundedCommand(this.redis.exists(BRIDGE_DRAIN_KEY), this.redisCommandTimeoutMs, 'Bridge drain read')) === 1;
  }

  async dispatchWorkspaceTool(args: {
    workerId: string;
    tenantId?: string;
    requireTenantBinding?: boolean;
    request: WorkspaceToolRequest;
    deadlineAtMs: number;
    executionTimeoutMs?: number;
    signal: AbortSignal;
  }): Promise<CodeBridgeWorkspaceSettlement> {
    if (!isWorkspaceToolRequest(args.request)) {
      throw new BridgeStoreError(
        'ASSIGNMENT_INVALID',
        'Invalid workspace tool request',
      );
    }
    return (await this.dispatchAssignment({
      ...args,
      body: {} as t.PayloadBody,
      headers: {},
      workspaceRequest: args.request,
      finalize: async (settlement, registration) => {
        if (
          settlement.status === 'fulfilled' &&
          !isWorkspaceToolResult(
            args.request,
            settlement.result,
            registration.capabilities.workspaceTools,
          )
        ) {
          throw new BridgeStoreError(
            'RESULT_INVALID',
            'Bridge worker returned an invalid workspace tool result',
          );
        }
        return settlement;
      },
    }, true)) as unknown as CodeBridgeWorkspaceSettlement;
  }

  async dispatch(args: BridgeDispatchArgs): Promise<CodeBridgeSettlement> {
    return this.dispatchAssignment(args);
  }

  private async dispatchAssignment(
    args: BridgeDispatchArgs,
    workspaceValidationOnly = false,
  ): Promise<CodeBridgeSettlement> {
    if (args.workspaceRequest != null && args.workspaceId != null) {
      throw new BridgeStoreError(
        'ASSIGNMENT_INVALID',
        'A bridge assignment cannot be both a workspace tool and programmatic execution',
      );
    }
    if (
      args.executionTimeoutMs !== undefined &&
      (args.workspaceRequest == null ||
        !Number.isSafeInteger(args.executionTimeoutMs) ||
        args.executionTimeoutMs < 1 ||
        args.executionTimeoutMs > 305_000)
    ) {
      throw new BridgeStoreError(
        'ASSIGNMENT_INVALID',
        'Invalid workspace execution budget',
      );
    }
    let dispatchable: Awaited<ReturnType<typeof this.dispatchableRegistration>>;
    try {
      this.assertDispatchActive(args.signal, args.deadlineAtMs);
      if (await this.dispatchCommand(() => this.isDraining(), args, 'Bridge admission drain check')) {
        throw new BridgeDrainError();
      }
      dispatchable = await this.dispatchCommand(
        () => this.dispatchableRegistration(args.workerId),
        args,
        'Bridge worker registration read',
      );
    } catch (error) {
      throw classifyPreEnqueueExpiry(error, args);
    }
    if (dispatchable == null) {
      throw new BridgeStoreError(
        'WORKER_OFFLINE',
        `Bridge worker ${args.workerId} is offline`,
      );
    }
    let { registration, readyToken } = dispatchable;
    if (
      (registration.capabilities.workspaceLeaseSlots ?? 1) >
      this.maxWorkspaceLeaseSlots
    ) {
      throw new BridgeStoreError(
        'WORKER_MISMATCH',
        'Worker slot negotiation exceeds this Code API replica ceiling; use consistent replica configuration',
      );
    }
    if (
      (args.requireTenantBinding === true && registration.binding == null) ||
      (registration.binding != null &&
        (args.tenantId == null ||
          args.tenantId.length === 0 ||
          registration.binding.tenantId !== args.tenantId))
    ) {
      throw new BridgeStoreError(
        'WORKER_UNAUTHORIZED',
        `Bridge worker ${args.workerId} is not authorized for this tenant`,
      );
    }
    if (
      args.runtimeSessionId !== undefined &&
      registration.capabilities.statefulWorkspace !== true
    ) {
      throw new BridgeStoreError(
        'WORKER_MISMATCH',
        `Bridge worker ${args.workerId} does not provide a stateful workspace`,
      );
    }
    if (
      args.workspaceRequest != null &&
      !supportsWorkspaceTool(registration, args.workspaceRequest, this.detachedCommandsOffered)
    ) {
      throw new BridgeStoreError(
        'WORKER_MISMATCH',
        `Bridge worker ${args.workerId} does not advertise the requested workspace tool`,
      );
    }
    if (
      args.workspaceId != null &&
      !supportsWorkspaceProgrammatic(
        registration,
        args.workspaceId,
        args.body.language,
        workspaceInstanceId(args.body),
        workspaceWorktree(args.body),
      )
    ) {
      throw new BridgeStoreError(
        'WORKER_MISMATCH',
        `Bridge worker ${args.workerId} does not advertise programmatic execution for the selected workspace`,
      );
    }
    let quarantined = false;
    const runtimeSessionId = args.runtimeSessionId;
    if (runtimeSessionId !== undefined) {
      try {
        quarantined = (await this.dispatchCommand(
          () => this.redis.exists(workspaceQuarantineKey(args.workerId, runtimeSessionId)),
          args,
          'Bridge workspace fence read',
        )) === 1;
      } catch (error) {
        throw classifyPreEnqueueExpiry(error, args);
      }
    }
    if (quarantined) {
      throw new BridgeStoreError(
        'WORKSPACE_QUARANTINED',
        'Bridge workspace is quarantined after an incomplete result commit',
      );
    }

    const assignmentId = randomBytes(18).toString('base64url');
    const leaseToken = randomBytes(32).toString('base64url');
    const lockIncarnationId = registration.incarnationId;
    let assignment: StoredAssignment | undefined;
    let enqueueAttempted = false;
    let workspaceLeaseSlot: number | undefined;
    const selectedWorkspaceId =
      args.workspaceRequest?.workspaceId ?? args.workspaceId;
    const selectedWorkspaceInstanceId =
      args.workspaceRequest?.workspaceInstanceId ?? workspaceInstanceId(args.body);
    const selectedWorktree =
      args.workspaceRequest?.worktree ?? workspaceWorktree(args.body);
    let selectedWorkspaceAdmissionId: string | undefined;
    if (args.workspaceRequest != null) {
      selectedWorkspaceAdmissionId = workspaceToolAdmissionId(args.workspaceRequest, assignmentId);
    } else if (selectedWorkspaceId != null) {
      selectedWorkspaceAdmissionId = workspaceAdmissionId(
        selectedWorkspaceId,
        selectedWorkspaceInstanceId,
        selectedWorktree,
      );
    }
    const workspaceSlots =
      selectedWorkspaceId != null &&
      (registration.capabilities.workspaceLeaseSlots ?? 1) > 1
        ? new BridgeWorkspaceSlots(this.redis)
        : undefined;
    let resultCommitted = false;
    const admission =
      selectedWorkspaceId == null
        ? undefined
        : new BridgeAdmissionQueue(this.redis);
    try {
      if (
        admission != null &&
        !(await this.dispatchCommand(
          () =>
            admission.enter(
              args.workerId,
              assignmentId,
              args.deadlineAtMs,
              workspaceSlots == null
                ? undefined
                : selectedWorkspaceAdmissionId,
            ),
          args,
          'Bridge admission enqueue',
        ))
      ) {
        throw new BridgeStoreError(
          'WORKER_QUEUE_FULL',
          'Bridge worker pending request limit reached',
        );
      }
      let locked = false;
      do {
        if (
          admission != null &&
          workspaceSlots == null &&
          !(await this.dispatchCommand(
            () => admission.isHead(args.workerId, assignmentId),
            args,
            'Bridge admission position',
          ))
        ) {
          await delay(
            Math.min(POLL_INTERVAL_MS, args.deadlineAtMs - Date.now()),
            args.signal,
          );
          continue;
        }
        // A queued request may have waited nearly its full admission budget.
        // Reserve for the *remaining* absolute deadline or a fresh execution
        // budget, not the original queue window plus execution again.
        const ttlSeconds = assignmentTtlSeconds(
          args.executionTimeoutMs === undefined
            ? args.deadlineAtMs
            : Date.now() + args.executionTimeoutMs,
        );
        if (workspaceSlots != null) {
          workspaceLeaseSlot = await this.dispatchCommand(
            () =>
              workspaceSlots.reserve({
                workerId: args.workerId,
                incarnationId: lockIncarnationId,
                assignmentId,
                workspaceId: selectedWorkspaceAdmissionId!,
                capacity: registration.capabilities.workspaceLeaseSlots!,
                expiresAtMs: Date.now() + ttlSeconds * 1000,
              }),
            args,
            'Bridge workspace slot acquisition',
          );
          locked = workspaceLeaseSlot !== undefined;
        } else {
          locked = await this.dispatchCommand(
            () =>
              this.acquireLock(
                args.workerId,
                assignmentId,
                lockIncarnationId,
                ttlSeconds,
              ),
            args,
            'Bridge assignment lock acquisition',
          );
        }
        if (!locked && admission != null) {
          await delay(
            Math.min(POLL_INTERVAL_MS, args.deadlineAtMs - Date.now()),
            args.signal,
          );
        }
      } while (!locked && admission != null);
      if (!locked) {
        throw new BridgeStoreError(
          'WORKER_BUSY',
          `Bridge worker ${args.workerId} is busy`,
        );
      }
      this.assertDispatchActive(args.signal, args.deadlineAtMs);
      if (admission != null) {
        // Waiting must not transfer accepted work to a replacement machine or identity.
        const current = await this.dispatchCommand(
          () => this.dispatchableRegistration(args.workerId),
          args,
          'Bridge admitted worker validation',
        );
        if (
          current == null ||
          current.registration.incarnationId !== registration.incarnationId ||
          current.registration.identityId !== registration.identityId ||
          current.registration.binding?.tenantId !==
            registration.binding?.tenantId
        ) {
          throw new BridgeStoreError(
            'WORKER_OFFLINE',
            'Bridge worker changed while the request was waiting',
          );
        }
        if (
          (args.workspaceRequest != null &&
            !supportsWorkspaceTool(
              current.registration,
              args.workspaceRequest,
              this.detachedCommandsOffered,
            )) ||
          (args.workspaceId != null &&
            !supportsWorkspaceProgrammatic(
              current.registration,
              args.workspaceId,
              args.body.language,
              workspaceInstanceId(args.body),
              workspaceWorktree(args.body),
            ))
        ) {
          throw new BridgeStoreError(
            'WORKER_MISMATCH',
            'Bridge worker capabilities changed while the request was waiting',
          );
        }
      }
      this.assertDispatchActive(args.signal, args.deadlineAtMs);
      if (args.executionTimeoutMs !== undefined) {
        args = { ...args, deadlineAtMs: Date.now() + args.executionTimeoutMs };
      }
      const generation = await this.dispatchCommand(
        () => this.redis.incr(generationKey(args.workerId)),
        args,
        'Bridge assignment generation allocation',
      );
      assignment = {
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        assignmentId,
        workerId: args.workerId,
        incarnationId: registration.incarnationId,
        generation,
        leaseToken,
        leaseTokenHash: tokenHash(leaseToken),
        ...(selectedWorkspaceAdmissionId == null ? {} : {
          workspaceFence: `${NATIVE_WORKSPACE_FENCE_PREFIX}${selectedWorkspaceAdmissionId}`,
        }),
        ...(workspaceLeaseSlot === undefined
          ? {}
          : {
              workspaceLeaseSlot,
              workspaceFence: `${NATIVE_WORKSPACE_FENCE_PREFIX}${selectedWorkspaceAdmissionId!}`,
            }),
        ...(registration.identityId != null
          ? { workerIdentityId: registration.identityId }
          : {}),
        expiresAt: new Date(args.deadlineAtMs).toISOString(),
        runtimeSessionId: args.runtimeSessionId,
        ...(args.workspaceRequest != null
          ? {
              executionKind: 'workspace_tool' as const,
              ...(workspaceValidationOnly ? { workspaceValidationOnly: true as const } : {}),
              request: args.workspaceRequest,
              ...(args.workspaceRequest.operation === 'execute_command' && args.executionTimeoutMs ===
                (args.workspaceRequest.timeoutMs ?? 0) + BRIDGE_WORKSPACE_COMMAND_SETTLEMENT_RESERVE_MS
                ? { commandSettlementReserveMs: BRIDGE_WORKSPACE_COMMAND_SETTLEMENT_RESERVE_MS }
                : {}),
            }
          : args.workspaceId != null
            ? {
                executionKind: 'workspace_programmatic' as const,
                workspaceId: args.workspaceId,
                request: {
                  body: args.body,
                  headers: args.headers,
                },
              }
          : {
              request: {
                body: args.body,
                headers: args.headers,
              },
            }),
      };
      let queued = false;
      for (let attempt = 0; attempt < 8 && !queued; attempt += 1) {
        this.assertDispatchActive(args.signal, args.deadlineAtMs);
        assignment.incarnationId = registration.incarnationId;
        queued = await this.dispatchCommand(
          () => {
            enqueueAttempted = true;
            return this.enqueueForActiveIncarnation(
              assignment!,
              assignmentTtlSeconds(Date.parse(assignment!.expiresAt)),
              readyToken, undefined, undefined, registration,
            );
          },
          args,
          'Bridge assignment enqueue',
        );
        if (queued) break;
        if (admission != null) {
          throw new BridgeStoreError(
            'WORKER_FENCED',
            'Bridge worker changed before the waiting request could be dispatched',
          );
        }
        const replacement = await this.dispatchCommand(
          () => this.dispatchableRegistration(args.workerId),
          args,
          'Bridge replacement registration read',
        );
        if (replacement == null) {
          throw new BridgeStoreError(
            'WORKER_OFFLINE',
            `Bridge worker ${args.workerId} went offline during dispatch`,
          );
        }
        if (
          args.runtimeSessionId !== undefined &&
          replacement.registration.capabilities.statefulWorkspace !== true
        ) {
          throw new BridgeStoreError(
            'WORKER_MISMATCH',
            `Bridge worker ${args.workerId} does not provide a stateful workspace`,
          );
        }
        if (
          args.workspaceRequest != null &&
          !supportsWorkspaceTool(
            replacement.registration,
            args.workspaceRequest,
            this.detachedCommandsOffered,
          )
        ) {
          throw new BridgeStoreError(
            'WORKER_MISMATCH',
            `Bridge worker ${args.workerId} no longer advertises the requested workspace tool`,
          );
        }
        if (
          args.workspaceId != null &&
          !supportsWorkspaceProgrammatic(
            replacement.registration,
            args.workspaceId,
            args.body.language,
            workspaceInstanceId(args.body),
            workspaceWorktree(args.body),
          )
        ) {
          throw new BridgeStoreError(
            'WORKER_MISMATCH',
            `Bridge worker ${args.workerId} no longer advertises programmatic execution for the selected workspace`,
          );
        }
        registration = replacement.registration;
        readyToken = replacement.readyToken;
      }
      if (!queued) {
        throw new BridgeStoreError(
          'WORKER_OFFLINE',
          `Bridge worker ${args.workerId} changed incarnation repeatedly during dispatch`,
        );
      }
      const settlement = await this.waitForSettlement(
        assignment,
        args.deadlineAtMs,
        args.signal,
      );
      try {
        const result =
          args.finalize == null
            ? settlement
            : await args.finalize(settlement, registration);
        await this.commitPendingWorkspace(assignment, settlement);
        resultCommitted = true;
        return result;
      } catch (error) {
        if (assignment.workspaceFence != null) {
          // Native roots retain their own fence through result restoration.
          // Do not quarantine unrelated roots or invalidate the worker lease.
          await boundedCommand(this.redis.eval(
            [
              "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end",
              "if ARGV[2] ~= '' then",
              "  redis.call('SET', KEYS[1], 'quarantined:' .. ARGV[1], 'EX', ARGV[2])",
              'else',
              "  redis.call('SET', KEYS[1], 'quarantined:' .. ARGV[1])",
              'end',
              'return 1',
            ].join('\n'),
            1,
            workspaceQuarantineKey(args.workerId, assignment.workspaceFence),
            assignment.assignmentId,
            this.detachedFenceTtlSeconds(assignment),
          ), this.redisCommandTimeoutMs, 'Bridge native workspace finalization quarantine');
        } else if (assignmentWorkspace(assignment) !== undefined) {
          await this.quarantine(
            args.workerId,
            assignment.incarnationId,
            assignmentWorkspace(assignment)!,
          );
        }
        throw error;
      }
    } catch (error) {
      // Once enqueue starts, even a lost Redis response may hide execution.
      if (!enqueueAttempted) throw classifyPreEnqueueExpiry(error, args);
      throw error;
    } finally {
      if (admission != null) {
        // Expiry remains the fallback if Redis is unavailable during cancellation.
        await boundedCommand(
          admission.leave(args.workerId, assignmentId),
          this.redisCommandTimeoutMs,
          'Bridge admission cleanup',
        ).catch(() => undefined);
      }
      if (resultCommitted) {
        try {
          await this.cleanupWithRetry(args.workerId, assignmentId, assignment);
          if (assignment != null) await this.releaseManagedWriter(assignment);
        } catch {
          // The lock and assignment have deadline-derived TTLs. Preserve the
          // already committed result rather than turning cleanup availability
          // into a client-visible failure that could prompt duplicate work.
        }
      } else if (workspaceSlots != null && assignment == null) {
        await this.cleanupUnassignedSlot(
          args.workerId,
          lockIncarnationId,
          assignmentId,
        );
      } else {
        await this.cleanupDispatch(args.workerId, assignmentId, assignment);
      }
    }
  }

  async lease(
    workerId: string,
    incarnationId: string,
    waitMs: number,
    signal?: AbortSignal,
    identityId?: string,
    slot?: number,
    ticketAuth?: PairedAuthorization,
  ): Promise<CodeBridgeAssignment | undefined> {
    if (slot !== undefined) {
      const registration = await this.registration(workerId);
      if (
        !Number.isSafeInteger(slot) ||
        slot < 0 ||
        slot >= this.maxWorkspaceLeaseSlots ||
        slot >= (registration?.capabilities.workspaceLeaseSlots ?? 1) ||
        (registration?.capabilities.workspaceLeaseSlots ?? 1) <= 1 ||
        registration?.incarnationId !== incarnationId
      ) {
        throw new BridgeStoreError(
          'WORKER_MISMATCH',
          'Workspace lease slot was not negotiated',
        );
      }
    }
    const deadline = Date.now() + waitMs;
    let firstPoll = true;
    while (!signalAborted(signal) && (firstPoll || Date.now() < deadline)) {
      firstPoll = false;
      let assignmentId: string | null;
      try {
        assignmentId = await this.leaseCommand(
          this.claimOrPopLease(workerId, incarnationId, identityId, slot),
          signal,
          'Bridge lease claim',
        );
      } catch (error) {
        if (signalAborted(signal)) return undefined;
        throw error;
      }
      if (assignmentId == null) {
        await delay(
          Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())),
          signal,
        );
        continue;
      }
      try {
        const assignment = await this.leaseCommand(
          this.readAssignment(assignmentId),
          signal,
          'Bridge lease assignment read',
        );
        if (
          assignment == null ||
          assignment.workerId !== workerId ||
          assignment.incarnationId !== incarnationId ||
          assignment.workspaceLeaseSlot !== slot
        ) {
          await this.leaseCommand(
            this.discardLeaseClaim(workerId, incarnationId, assignmentId, slot),
            signal,
            'Bridge lease claim discard',
          );
          continue;
        }
        if (signalAborted(signal)) {
          await this.returnLease(assignment);
          return undefined;
        }
        const registration = await this.leaseCommand(
          this.registration(workerId),
          signal,
          'Bridge lease registration read',
        );
        if (registration?.incarnationId !== incarnationId) {
          throw new BridgeStoreError(
            'WORKER_FENCED',
            'Bridge worker incarnation was replaced',
          );
        }
        if (assignment.workerIdentityId !== identityId) {
          await this.leaseCommand(
            this.discardLeaseClaim(workerId, incarnationId, assignmentId, slot),
            signal,
            'Bridge unauthorized lease discard',
          );
          continue;
        }
        if (Date.parse(assignment.expiresAt) <= Date.now()) {
          if (await this.closeUnstartedManagedWriter(assignment, signal)) continue;
          const acknowledged = this.managedWriter(assignment) != null ||
            (await this.leaseCommand(
              this.redis.get(leaseAckKey(workerId, incarnationId, slot)),
              signal,
              'Bridge lease acknowledgement read',
            )) === assignmentId;
          if (!acknowledged) {
            await this.leaseCommand(
              this.clearUndeliveredWorkspaceFence(assignment),
              signal,
              'Bridge undelivered workspace recovery',
            );
          }
          await this.leaseCommand(
            this.discardLeaseClaim(workerId, incarnationId, assignmentId, slot),
            signal,
            'Bridge expired lease discard',
          );
          continue;
        }
        if (signalAborted(signal)) {
          await this.returnLease(assignment);
          return undefined;
        }
        const {
          leaseTokenHash: _leaseTokenHash,
          workerIdentityId: _workerIdentityId,
          workspaceFence: _workspaceFence,
          durableRequestKey: _durableRequestKey,
          worktreeOwnerScope,
          checkpointLeaseTicket: _checkpointLeaseTicket,
          restoredRun: _restoredRun,
          ...wireAssignment
        } = assignment;
        const ticket = this.checkpointLeaseTicketsEnabled && ticketAuth != null
          ? await this.leaseCommand(this.checkpointLeaseTicket(assignment, registration, ticketAuth),
              signal, 'Bridge checkpoint lease ticket')
          : undefined;
        if (signalAborted(signal)) {
          await this.returnLease(assignment);
          return undefined;
        }
        return {
          ...wireAssignment,
          ...(ticket != null ? { checkpointLeaseTicket: ticket } : {}),
          ...(worktreeOwnerScope != null && registration.capabilities.workspaceTools?.worktreeOwnerScope === true
            ? { worktreeOwnerScope } : {}),
          remainingMs: Math.max(
            0,
            Date.parse(assignment.expiresAt) - Date.now(),
          ),
        };
      } catch (error) {
        await this.returnLeaseByIdWithRetry(
          workerId,
          incarnationId,
          assignmentId,
          slot,
        );
        if (signalAborted(signal)) return undefined;
        throw error;
      }
    }
    return undefined;
  }

  private async checkpointLeaseTicket(
    assignment: StoredAssignment,
    registration: RegisteredBridgeWorker,
    auth: PairedAuthorization,
  ): Promise<CodeBridgeAssignment['checkpointLeaseTicket']> {
    const { workerId, incarnationId, assignmentId, workspaceLeaseSlot: slot, workspaceFence,
      durableRequestKey } = assignment;
    const pairingGeneration = registration.checkpointTicketPairingGeneration;
    if (!this.offersCheckpointLeaseTicket(registration, auth) ||
      pairingGeneration !== String(auth.pairingGeneration) ||
      assignment.workerIdentityId !== auth.identityId || slot === undefined || workspaceFence == null ||
      durableRequestKey == null || assignment.executionKind !== 'workspace_tool' ||
      (assignment.request as WorkspaceToolRequest).operation !== 'create_worktree' ||
      !isCheckpointDigest(assignment.worktreeOwnerScope) || auth.binding == null || auth.identityId == null) return;
    const parent = workspaceFenceParent(workspaceFence);
    if (parent == null) return;
    const fence = workspaceQuarantineKey(workerId, workspaceFence);
    const keys = [
      workspaceFenceReceiptKey(assignmentId), `${fence}:epoch`, fence, workspaceQuarantineKey(workerId, parent),
      workerKey(workerId), workerReadyKey(workerId), workerIncarnationKey(workerId),
      workerStableIdentityKey(workerId), `${PREFIX}:pairing-generation:${workerId}`,
      workerIdentityKey(workerId), credentialDigestKey(auth.credentialId),
      leaseClaimKey(workerId, incarnationId, slot), `${workerKey(workerId)}:workspace-slots`,
      assignmentKey(assignmentId), assignmentDeadlineKey(assignmentId), durableRequestKey,
      incarnationFenceKey(workerId, incarnationId), quarantineKey(workerId, incarnationId),
      cancellationKey(assignmentId), settlementKey(assignmentId),
    ];
    const epoch = await this.redis.eval([
      "local function get(key) return redis.pcall('GET', KEYS[key]) end",
      "local function field(key, name) return redis.pcall('HGET', KEYS[key], name) end",
      "local raw = field(1, 'checkpointLeaseTicketV1')",
      "if type(raw) ~= 'string' then return nil end",
      'local ok, ticket = pcall(cjson.decode, raw)',
      "if not ok or type(ticket) ~= 'table' or type(ticket.epoch) ~= 'string' or type(ticket.ready) ~= 'string' then return nil end",
      "if field(1, 'metadata') ~= ARGV[1] or field(1, 'epoch') ~= ticket.epoch or get(2) ~= ticket.epoch or get(3) ~= ARGV[2] then return nil end",
      "if get(5) ~= ARGV[3] or get(6) ~= ticket.ready or get(7) ~= ARGV[4] or get(8) ~= ARGV[5] then return nil end",
      "if ticket.pairingGeneration ~= ARGV[6] or (get(9) or '0') ~= ARGV[6] or get(10) ~= ARGV[7] or type(get(11)) ~= 'string' then return nil end",
      'if ticket.ownerScope ~= ARGV[10] or ticket.tenantId ~= ARGV[11] or ticket.credentialId ~= ARGV[7] then return nil end',
      "if get(12) ~= ARGV[2] or field(13, 'a:' .. ARGV[8]) ~= ARGV[2] or field(13, 'i:' .. ARGV[8]) ~= ARGV[4] then return nil end",
      "if get(14) ~= ARGV[9] or get(15) ~= '1' or field(16, 'state') ~= 'admitted' or field(16, 'assignment') ~= ARGV[9] then return nil end",
      "if redis.call('EXISTS', KEYS[4], KEYS[17], KEYS[18], KEYS[19], KEYS[20]) ~= 0 then return nil end",
      'return ticket.epoch',
    ].join('\n'), keys.length, ...keys, JSON.stringify(ownership(assignment)), assignmentId,
    JSON.stringify(registration), incarnationId, auth.identityId, pairingGeneration, auth.credentialId,
    String(slot), JSON.stringify(assignment), assignment.worktreeOwnerScope, auth.binding.tenantId);
    if (typeof epoch === 'string' && /^[1-9][0-9]{0,18}$/.test(epoch)) return { version: 1, epoch };
  }

  async acknowledgeLease(
    workerId: string,
    incarnationId: string,
    assignmentId: string,
    generation: number,
    leaseToken: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const assignment = await this.leaseCommand(
      this.readAssignment(assignmentId),
      signal,
      'Bridge acknowledgement assignment read',
    );
    const registration = await this.leaseCommand(
      this.registration(workerId),
      signal,
      'Bridge acknowledgement registration read',
    );
    if (
      assignment == null ||
      assignment.workerId !== workerId ||
      assignment.incarnationId !== incarnationId ||
      registration?.incarnationId !== incarnationId ||
      assignment.generation !== generation ||
      tokenHash(leaseToken) !== assignment.leaseTokenHash
    ) {
      throw new BridgeStoreError(
        'ASSIGNMENT_FENCED',
        'Bridge assignment lease acknowledgement is stale',
      );
    }
    const ttlSeconds = assignmentTtlSeconds(Date.parse(assignment.expiresAt));
    const managed = this.managedWriter(assignment);
    const keys = [leaseClaimKey(workerId, incarnationId, assignment.workspaceLeaseSlot),
      leaseAckKey(workerId, incarnationId, assignment.workspaceLeaseSlot), workerIncarnationKey(workerId)];
    if (managed != null) keys.push(managed.receipt);
    const acknowledged = Number(
      await this.leaseCommand(
        this.redis.eval(
          [
            "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end",
            "if redis.call('GET', KEYS[3]) ~= ARGV[3] then return 0 end",
            ...(managed == null ? [] : [
              // The ordinary ACK key can expire or be deleted by a lease return.
              // Preserve positive evidence for the lifetime of the exact receipt.
              "if redis.call('HGET', KEYS[4], 'restoreWriter') == '1' then",
              "  if redis.call('HGET', KEYS[4], 'metadata') ~= ARGV[4] then return 0 end",
              "  redis.call('HSETNX', KEYS[4], 'restoreWriterAcked', '1')",
              'end',
            ]),
            "redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[2])",
            'return 1',
          ].join('\n'),
          keys.length,
          ...keys,
          assignmentId,
          String(ttlSeconds),
          incarnationId,
          ...(managed == null ? [] : [managed.exact]),
        ),
        signal,
        'Bridge lease acknowledgement',
      ),
    );
    if (acknowledged !== 1) {
      throw new BridgeStoreError(
        'ASSIGNMENT_FENCED',
        'Bridge assignment is not the active lease claim',
      );
    }
  }

  /** Internal disposable-worker port. Reads use the same legacy writer CAS and receipt. */
  async beginManagedWorkspaceWrite(
    identity: Readonly<WorkspaceRootIdentity>,
    lease: Readonly<BridgeAssignment>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.startManagedWorkspaceOperation(identity, lease, signal);
  }

  /** Disposable in-process composition. The caller never supplies a closure proof. */
  private restoredReadDrain(admission: ManagedCheckoutAdmission, permit: VerifiedRestoreRunPermit) {
    let used = false;
    let observed = false;
    let close: ((signal?: AbortSignal) => Promise<boolean>) | undefined;
    const fence = this.restoredReadFence(permit, transition => { close = transition; });
    return {
      read: (lease: BridgeAssignment, signal?: AbortSignal) => {
        if (used) return Promise.reject(new BridgeStoreError('ASSIGNMENT_FENCED', 'Restored read already attempted'));
        used = true;
        return admission.readRestored(lease, fence, signal, () => { observed = true; });
      },
      drain: async (signal?: AbortSignal) => observed && close != null && close(signal),
    };
  }

  /** Disposable composition only. No production permit producer or worker caller. */
  private restoredReadFence(
    input: VerifiedRestoreRunPermit,
    started?: (close: (signal?: AbortSignal) => Promise<boolean>) => void,
  ): RestoredReadFence {
    const permit = structuredClone(input);
    return {
      evidence: structuredClone(permit.pin.evidence),
      start: async (identity, lease, evidence, signal) =>
        isDeepStrictEqual(evidence, permit.pin.evidence) &&
        this.startManagedWorkspaceOperation(identity, lease, signal, permit, started),
    };
  }

  // A restored caller must consume the exact ordinary claim and ACK. A lost
  // start reply is not a grant, and a successful read never settles this fence.
  private async startManagedWorkspaceOperation(
    identity: Readonly<WorkspaceRootIdentity>,
    lease: Readonly<BridgeAssignment>,
    signal?: AbortSignal,
    permit?: VerifiedRestoreRunPermit,
    started?: (close: (signal?: AbortSignal) => Promise<boolean>) => void,
  ): Promise<boolean> {
    const selected = this.restoreDispatch;
    const request = lease.request;
    if (selected == null || lease.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
        selected.checkout.device !== identity.dev || selected.checkout.inode !== identity.ino ||
        lease.workerId !== selected.checkout.workerId || lease.executionKind !== 'workspace_tool' ||
        !isWorkspaceToolRequest(request) ||
        (permit != null && !this.isRestoredRead(request)) ||
        request.workspaceId !== selected.workspaceId || request.worktree == null || request.workspaceInstanceId != null ||
        lease.runtimeSessionId != null || lease.workspaceLeaseSlot == null) return false;
    const { workerId, incarnationId, assignmentId, workspaceLeaseSlot: slot } = lease;
    const [assignment, ready] = await this.leaseCommand(Promise.all([
      this.readAssignment(assignmentId), this.dispatchableRegistration(workerId),
    ]), signal, 'Managed writer ownership read');
    const registration = ready?.registration;
    if (ready?.readyToken == null || assignment == null || registration?.binding?.tenantId !== selected.checkout.tenantId ||
        registration.incarnationId !== incarnationId || registration.identityId !== selected.checkout.workerIdentityId ||
        registration.credentialId == null || assignment.workerId !== workerId || assignment.assignmentId !== assignmentId ||
        assignment.incarnationId !== incarnationId || assignment.generation !== lease.generation ||
        assignment.workspaceLeaseSlot !== slot || assignment.expiresAt !== lease.expiresAt ||
        assignment.leaseTokenHash !== tokenHash(lease.leaseToken) || assignment.leaseToken !== lease.leaseToken ||
        assignment.executionKind !== lease.executionKind || assignment.runtimeSessionId != null ||
        !isDeepStrictEqual(assignment.request, request) || assignment.workspaceFence !==
          `${NATIVE_WORKSPACE_FENCE_PREFIX}${workspaceIsolationKey(request.workspaceId, undefined, request.worktree)}`) return false;
    if ((assignment.restoredRun === true) !== (permit != null)) return false;
    const managed = this.managedWriter(assignment);
    if (managed == null) return false;
    const { checkout, writer, exact, receipt, fence } = managed;
    const credential = registration.credentialId;
    const raw = JSON.stringify(assignment);
    const durable = assignment.durableRequestKey;
    const restored = permit == null ? undefined : this.restoreRunPublication(assignment, ready.readyToken, registration, permit);
    if (permit != null && restored == null) return false;
    const keys = [writer.key, receipt, assignmentKey(assignmentId), assignmentDeadlineKey(assignmentId),
      leaseClaimKey(workerId, incarnationId, slot), leaseAckKey(workerId, incarnationId, slot),
      fence, `${fence}:epoch`, workerKey(workerId), workerIncarnationKey(workerId), workerReadyKey(workerId),
      `${PREFIX}:pairing-generation:${workerId}`, workerStableIdentityKey(workerId), workerIdentityKey(workerId),
      credentialDigestKey(credential), cancellationKey(assignmentId), settlementKey(assignmentId),
      incarnationFenceKey(workerId, incarnationId), quarantineKey(workerId, incarnationId),
      `${workerKey(workerId)}:workspace-slots`,
      workspaceQuarantineKey(workerId, `${NATIVE_WORKSPACE_FENCE_PREFIX}${request.workspaceId}`),
      ...(durable == null ? [] : [durable])];
    const start = restored == null || permit == null ? undefined : restoreRunAssignment(permit, restored);
    if (permit != null && start == null) return false;
    const args = [...writer.args, exact, raw, assignmentId, incarnationId, JSON.stringify(registration), ready.readyToken,
      String(checkout.pairingGeneration), checkout.workerIdentityId, credential, String(slot)];
    const restoredStart = start?.start(keys.length + 1, args.length + 1);
    if (start != null) {
      keys.push(...start.keys);
      args.push(...start.args);
    }
    const result = await this.leaseCommand(this.redis.eval([
      ...(restoredStart == null ? [writer.requireDispatch('KEYS[1]', 'ARGV[1]', 'ARGV[2]', 'ARGV[3]', 'ARGV[4]')] : []),
      "if redis.call('HGET', KEYS[2], 'metadata') ~= ARGV[4] or redis.call('GET', KEYS[3]) ~= ARGV[5] then return 0 end",
      "if redis.call('HGET', KEYS[2], 'restoreWriter') ~= '1' or redis.call('HGET', KEYS[2], 'restoreWriterAssignment') ~= redis.sha1hex(ARGV[5]) or redis.call('HGET', KEYS[2], 'restoreWriterAcked') ~= '1' then return 0 end",
      "local epoch = redis.call('GET', KEYS[8])",
      "if not epoch or redis.call('HGET', KEYS[2], 'epoch') ~= epoch or redis.call('EXISTS', KEYS[4]) ~= 1 then return 0 end",
      "if redis.call('GET', KEYS[5]) ~= ARGV[6] or redis.call('GET', KEYS[6]) ~= ARGV[6] or redis.call('GET', KEYS[7]) ~= ARGV[6] then return 0 end",
      "if redis.call('GET', KEYS[9]) ~= ARGV[8] or redis.call('GET', KEYS[10]) ~= ARGV[7] or redis.call('GET', KEYS[11]) ~= ARGV[9] then return 0 end",
      "if (redis.call('GET', KEYS[12]) or '0') ~= ARGV[10] or redis.call('GET', KEYS[13]) ~= ARGV[11] or redis.call('GET', KEYS[14]) ~= ARGV[12] or redis.call('EXISTS', KEYS[15]) ~= 1 then return 0 end",
      "if redis.call('EXISTS', KEYS[16], KEYS[17], KEYS[18], KEYS[19], KEYS[21]) ~= 0 then return 0 end",
      "if redis.call('HGET', KEYS[20], 'a:' .. ARGV[13]) ~= ARGV[6] or redis.call('HGET', KEYS[20], 'i:' .. ARGV[13]) ~= ARGV[7] then return 0 end",
      ...(durable == null ? [] : ["if redis.call('HGET', KEYS[22], 'state') ~= 'admitted' or redis.call('HGET', KEYS[22], 'assignment') ~= ARGV[5] then return 0 end"]),
      // Record the restored start in the non-expiring slot before consuming the
      // ordinary ACK phase. A partial failure stays fenced, never retryable.
      ...(restoredStart == null ? [] : [restoredStart]),
      "redis.call('HSET', KEYS[2], 'restoreWriterAcked', 'started')",
      'return 1',
    ].join('\n'), keys.length, ...keys, ...args), signal, 'Managed writer start');
    if (result === 1 && started != null && start != null && permit != null && request.operation === 'read_file') {
      started(async signal => {
        const proofKeys = [receipt, `${fence}:epoch`, assignmentKey(assignmentId), settlementKey(assignmentId), fence];
        const proof = [exact, raw, permit.credential];
        const closed = await this.leaseCommand(this.redis.eval([
          "local epoch = redis.call('HGET', KEYS[1], 'epoch')",
          "if not epoch or redis.call('GET', KEYS[2]) ~= epoch or redis.call('HGET', KEYS[1], 'metadata') ~= ARGV[1] then return 0 end",
          "if redis.call('HGET', KEYS[1], 'restoreWriter') ~= '1' or redis.call('HGET', KEYS[1], 'restoreWriterAssignment') ~= redis.sha1hex(ARGV[2]) or redis.call('HGET', KEYS[1], 'restoreWriterAcked') ~= 'started' then return 0 end",
          "if redis.call('HGET', KEYS[1], 'restoreWriterSettled') ~= '1' or redis.call('HGET', KEYS[1], 'resultCommitted') ~= '1' or redis.call('HGET', KEYS[1], 'restoreWriterClosed') ~= '1' then return 0 end",
          "if redis.call('HGET', KEYS[1], 'restoreCleanupCredential') ~= ARGV[3] or redis.call('HGET', KEYS[1], 'localCleanup') ~= '1' then return 0 end",
          "if redis.call('EXISTS', KEYS[3], KEYS[5]) ~= 0 or redis.call('EXISTS', KEYS[4]) ~= 1 then return 0 end",
          start.closeObserved(proofKeys.length + 1, proof.length + 1),
        ].join('\n'), proofKeys.length + start.keys.length, ...proofKeys, ...start.keys, ...proof, ...start.args),
        signal, 'Restored read observed closure');
        return closed === 1;
      });
    }
    return result === 1;
  }

  private async claimOrPopLease(
    workerId: string,
    incarnationId: string,
    identityId?: string,
    slot?: number,
  ): Promise<string | null> {
    const result = await this.redis.eval(
      [
        "if ARGV[1] ~= '' then",
        "  if redis.call('GET', KEYS[3]) ~= ARGV[1] then return nil end",
        "elseif redis.call('EXISTS', KEYS[3]) == 1 then",
        '  return nil',
        'end',
        "local claimed = redis.call('GET', KEYS[2])",
        'if claimed then return claimed end',
        "local ttl = redis.call('TTL', KEYS[1])",
        "local assignment = redis.call('LPOP', KEYS[1])",
        'if not assignment then return nil end',
        "redis.call('SET', KEYS[2], assignment, 'EX', math.max(1, ttl))",
        'return assignment',
      ].join('\n'),
      3,
      queueKey(workerId, incarnationId, slot),
      leaseClaimKey(workerId, incarnationId, slot),
      workerStableIdentityKey(workerId),
      identityId ?? '',
    );
    return result == null ? null : String(result);
  }

  private async discardLeaseClaim(
    workerId: string,
    incarnationId: string,
    assignmentId: string,
    slot?: number,
  ): Promise<void> {
    await this.redis.eval(
      [
        "if redis.call('GET', KEYS[1]) == ARGV[1] then",
        "  return redis.call('DEL', KEYS[1], KEYS[2])",
        'end',
        'return 0',
      ].join('\n'),
      2,
      leaseClaimKey(workerId, incarnationId, slot),
      leaseAckKey(workerId, incarnationId, slot),
      assignmentId,
    );
  }

  async returnLease(assignment: CodeBridgeAssignment): Promise<void> {
    await this.returnLeaseById(
      assignment.workerId,
      assignment.incarnationId,
      assignment.assignmentId,
      assignment.workspaceLeaseSlot,
    );
  }

  private async returnLeaseById(
    workerId: string,
    incarnationId: string,
    assignmentId: string,
    slot?: number,
  ): Promise<void> {
    await boundedCommand(
      this.redis.eval(
        [
          "if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end",
          "if redis.call('GET', KEYS[3]) ~= ARGV[1] then return 0 end",
          "local ttl = redis.call('TTL', KEYS[1])",
          "redis.call('DEL', KEYS[3], KEYS[4])",
          "redis.call('LREM', KEYS[2], 0, ARGV[1])",
          "redis.call('LPUSH', KEYS[2], ARGV[1])",
          "if ttl > 0 then redis.call('EXPIRE', KEYS[2], ttl) end",
          'return 1',
        ].join('\n'),
        4,
        assignmentKey(assignmentId),
        queueKey(workerId, incarnationId, slot),
        leaseClaimKey(workerId, incarnationId, slot),
        leaseAckKey(workerId, incarnationId, slot),
        assignmentId,
      ),
      this.redisCommandTimeoutMs,
      'Bridge lease return',
    );
  }

  private async returnLeaseByIdWithRetry(
    workerId: string,
    incarnationId: string,
    assignmentId: string,
    slot?: number,
  ): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.returnLeaseById(workerId, incarnationId, assignmentId, slot);
        return;
      } catch (error) {
        lastError = error;
        await delay(25);
      }
    }
    throw lastError;
  }

  private async clearUndeliveredWorkspaceFence(
    assignment: StoredAssignment,
  ): Promise<void> {
    if (assignmentWorkspace(assignment) === undefined) return;
    await this.redis.eval(
      [
        "if redis.call('GET', KEYS[1]) == ARGV[1] then",
        "  return redis.call('DEL', KEYS[1])",
        'end',
        'return 0',
      ].join('\n'),
      1,
      workspaceQuarantineKey(
        assignment.workerId,
        assignmentWorkspace(assignment)!,
      ),
      assignment.assignmentId,
    );
  }

  async settle(
    workerId: string,
    assignmentId: string,
    settlement: AnyCodeBridgeSettlement,
    signal?: AbortSignal,
    identityId?: string,
    quarantineWorkspace = false,
    checkpointCandidate?: CheckpointCandidate,
    authorization?: PairedAuthorization,
  ): Promise<void> {
    settlement = withValidCommandFailure(settlement);
    if (quarantineWorkspace) {
      await this.quarantineSettledWorkspace(
        workerId,
        assignmentId,
        settlement,
        signal,
        identityId,
      );
      return;
    }
    let serializedSettlement = JSON.stringify(settlement);
    const existingSettlement = await this.leaseCommand(
      this.redis.get(settlementKey(assignmentId)),
      signal,
      'Bridge settlement existing read',
    );
    if (
      existingSettlement != null &&
      existingSettlement !== serializedSettlement &&
      hasLaneGit(settlement.status === 'fulfilled' ? settlement.result : undefined)
    ) {
      // A retry of a committed settlement must stay recognizable whichever way this replica's
      // lane Git setting differs from the replica that committed it.
      const stripped = withoutLaneGit(settlement);
      if (existingSettlement === JSON.stringify(stripped)) {
        settlement = stripped;
        serializedSettlement = existingSettlement;
      }
    }
    if (
      existingSettlement != null &&
      existingSettlement !== serializedSettlement &&
      sameRejectionApartFromCommandFailure(existingSettlement, settlement)
    ) {
      // A replica that predates the field stores the cause unvalidated; the outcome is the same.
      settlement = JSON.parse(existingSettlement) as AnyCodeBridgeSettlement;
      serializedSettlement = existingSettlement;
    }
    if (
      existingSettlement != null &&
      existingSettlement !== serializedSettlement
    ) {
      throw new BridgeStoreError(
        'ASSIGNMENT_FENCED',
        'Bridge assignment was already settled with a different result',
      );
    }
    const assignment = await this.leaseCommand(
      this.readAssignment(assignmentId),
      signal,
      'Bridge settlement assignment read',
    );
    if (
      existingSettlement === serializedSettlement &&
      (assignment?.workspaceLeaseSlot === undefined ||
        settlement.status !== 'rejected')
    )
      return;
    if (assignment == null) {
      if (existingSettlement === serializedSettlement) return;
      throw new BridgeStoreError(
        'ASSIGNMENT_NOT_FOUND',
        'Bridge assignment was not found',
      );
    }
    if (assignment.workerId !== workerId) {
      throw new BridgeStoreError(
        'WORKER_MISMATCH',
        'Bridge assignment belongs to another worker',
      );
    }
    const registration = await this.leaseCommand(
      this.registration(workerId),
      signal,
      'Bridge settlement registration read',
    );
    if (
      settlement.incarnationId !== assignment.incarnationId ||
      registration?.incarnationId !== settlement.incarnationId ||
      settlement.generation !== assignment.generation ||
      tokenHash(settlement.leaseToken) !== assignment.leaseTokenHash ||
      assignment.workerIdentityId !== identityId
    ) {
      throw new BridgeStoreError(
        'ASSIGNMENT_FENCED',
        'Bridge assignment lease is stale',
      );
    }
    if (
      settlement.status !== 'rejected' &&
      Date.parse(assignment.expiresAt) <= Date.now()
    ) {
      throw new BridgeStoreError(
        'ASSIGNMENT_EXPIRED',
        'Bridge assignment has expired',
      );
    }
    // Uses the assignment and registration already read above: no extra round trips on the
    // settlement path, which has only a short grace after the command ran.
    const sanitized = this.sanitizeLaneGit(assignmentId, settlement, assignment, registration);
    if (sanitized !== settlement) {
      settlement = sanitized;
      serializedSettlement = JSON.stringify(settlement);
    }
    const ttlSeconds = assignmentOutcomeTtlSeconds(assignment);
    // This synchronous tool path has no external finalizer. A worker cleanup
    // acknowledgement can finish its commit even after the dispatch waiter dies.
    const validatedWorkspaceTool =
      assignment.workspaceValidationOnly === true &&
      assignment.workspaceLeaseSlot !== undefined &&
      assignment.durableRequestKey == null &&
      settlement.status === 'fulfilled' &&
      isWorkspaceToolRequest(assignment.request) &&
      isWorkspaceToolResult(
        assignment.request,
        settlement.result,
        registration.capabilities.workspaceTools,
      );
    const paired = this.restoreDispatchAuthorization(workerId, identityId, authorization);
    const managedOutcome = paired != null && this.managedWriter(assignment) != null &&
      isWorkspaceToolRequest(assignment.request) &&
      (settlement.status === 'rejected' || isWorkspaceToolResult(assignment.request, settlement.result, registration.capabilities.workspaceTools));
    const settlementKeys = [
      assignmentKey(assignmentId),
      settlementKey(assignmentId),
      leaseClaimKey(
        workerId,
        assignment.incarnationId,
        assignment.workspaceLeaseSlot,
      ),
      leaseAckKey(
        workerId,
        assignment.incarnationId,
        assignment.workspaceLeaseSlot,
      ),
      assignmentDeadlineKey(assignmentId),
    ];
    if (assignmentWorkspace(assignment) !== undefined) {
      settlementKeys.push(
        workspaceQuarantineKey(workerId, assignmentWorkspace(assignment)!),
      );
    }
    const hasWorkspace = assignmentWorkspace(assignment) !== undefined;
    settlementKeys.push(
      `${PREFIX}:stable-identity:${workerId}`,
      workerIncarnationKey(workerId),
    );
    if (validatedWorkspaceTool || managedOutcome) {
      settlementKeys.push(workspaceFenceReceiptKey(assignmentId));
    }
    const settlementArgs = [
      serializedSettlement, String(ttlSeconds), assignmentId, settlement.status,
      identityId ?? '', hasWorkspace ? '1' : '0', settlement.incarnationId,
      assignment.workspaceLeaseSlot === undefined ? '0' : '1', validatedWorkspaceTool ? '1' : '0',
      String(settlementKeys.length - Number(validatedWorkspaceTool || managedOutcome)),
      ...(managedOutcome ? [JSON.stringify(ownership(assignment)), String(paired.pairingGeneration), paired.credentialId] : []),
    ];
    if (managedOutcome) settlementKeys.push(`${PREFIX}:pairing-generation:${workerId}`,
      workerIdentityKey(workerId), credentialDigestKey(paired.credentialId));
    const checkpoint = this.checkpointProofEnabled && settlement.status === 'fulfilled' &&
      checkpointCandidate != null && isCheckpointDigest(checkpointCandidate.commitment) &&
      authorization != null && assignment.worktreeOwnerScope != null
      ? checkpointTransition(settlementKeys, settlementArgs,
        await this.readCheckpointContext(assignment, { authorization, signal }),
        { kind: 'settlement', candidate: checkpointCandidate, digest: tokenHash(serializedSettlement), ackKey: settlementKeys[3] })
      : [];
    const script = [
      "local existing = redis.call('GET', KEYS[2])",
      'if existing then',
      '  if existing == ARGV[1] then return 2 end',
      '  return -1',
      'end',
      "if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end",
      'if ARGV[6] == "1" and redis.call(\'GET\', KEYS[6]) ~= ARGV[3] then return -2 end',
      'if ARGV[4] ~= "rejected" and redis.call(\'EXISTS\', KEYS[5]) == 0 then return -3 end',
      'local last = tonumber(ARGV[10])',
      'local stableIdentityKey = KEYS[last - 1]',
      'if ARGV[5] ~= "" then',
      "  if redis.call('GET', stableIdentityKey) ~= ARGV[5] then return -4 end",
      "elseif redis.call('EXISTS', stableIdentityKey) == 1 then return -4",
      'end',
      "if redis.call('GET', KEYS[last]) ~= ARGV[7] then return -4 end",
      'redis.call(\'SET\', KEYS[2], ARGV[1], \"EX\", ARGV[2])',
      ...checkpoint,
      ...(managedOutcome ? [
        "if redis.call('GET', KEYS[3]) == ARGV[3] and redis.call('GET', KEYS[4]) == ARGV[3] and redis.call('HGET', KEYS[last + 1], 'metadata') == ARGV[11] and redis.call('HGET', KEYS[last + 1], 'restoreWriter') == '1' and",
        "  (redis.call('GET', KEYS[last + 2]) or '0') == ARGV[12] and redis.call('GET', KEYS[last + 3]) == ARGV[13] and redis.call('EXISTS', KEYS[last + 4]) == 1 then",
        "  redis.call('HSET', KEYS[last + 1], 'restoreWriterSettled', '1')",
        'end',
      ] : []),
      "if redis.call('GET', KEYS[3]) == ARGV[3] then redis.call('DEL', KEYS[3], KEYS[4]) end",
      'if ARGV[6] == "1" and ARGV[4] == "rejected" and ARGV[8] ~= "1" then',
      "  redis.call('DEL', KEYS[6])",
      'end',
      "if ARGV[9] == '1' and redis.call('EXISTS', KEYS[last + 1]) == 1 then",
      "  redis.call('HSET', KEYS[last + 1], 'validatedWorkspaceTool', '1')",
      'end',
      'return 1',
    ].join('\n');
    let accepted = Number(
      await this.leaseCommand(
        this.redis.eval(
          script,
          settlementKeys.length,
          ...settlementKeys,
          ...settlementArgs,
        ),
        signal,
        'Bridge settlement commit',
      ),
    );
    if (accepted === -1 && settlement.status === 'rejected') {
      // Another replica may have committed the rejection after our initial read.
      const committed = await this.leaseCommand(
        this.redis.get(settlementKey(assignmentId)),
        signal,
        'Bridge settlement concurrent read',
      );
      if (committed != null && sameRejectionApartFromCommandFailure(committed, settlement)) {
        settlement = JSON.parse(committed) as AnyCodeBridgeSettlement;
        accepted = 2;
      }
    }
    if (accepted === -1) {
      throw new BridgeStoreError(
        'ASSIGNMENT_FENCED',
        'Bridge assignment was already settled with a different result',
      );
    }
    if (accepted === -2) {
      throw new BridgeStoreError(
        'WORKSPACE_QUARANTINED',
        'Bridge workspace in-flight marker was lost before settlement',
      );
    }
    if (accepted === -3) {
      throw new BridgeStoreError(
        'ASSIGNMENT_EXPIRED',
        'Bridge assignment expired before settlement was committed',
      );
    }
    if (accepted === -4) {
      throw new BridgeStoreError(
        'ASSIGNMENT_FENCED',
        'Bridge assignment owner changed before settlement was committed',
      );
    }
    if (accepted !== 1 && accepted !== 2) {
      throw new BridgeStoreError(
        'ASSIGNMENT_EXPIRED',
        'Bridge assignment closed before settlement was committed',
      );
    }
    if (
      assignment.workspaceLeaseSlot !== undefined &&
      settlement.status === 'rejected'
    ) {
      // The dispatcher may already have timed out and finished its cleanup.
      // Release this settled reservation and its fence; a quarantine marker stays.
      await this.commitPendingWorkspace(assignment, settlement);
      await this.cleanupWithRetry(workerId, assignmentId, assignment);
    }
  }

  /**
   * Validate the optional `laneGit` of a fulfilled execute_command settlement before it is
   * stored or forwarded. An invalid, unexpected or unadvertised value is dropped, never an
   * error: the command's own result must still reach the caller. Pure over records the caller
   * already read, so it adds no Redis round trips.
   */
  private sanitizeLaneGit(
    assignmentId: string,
    settlement: AnyCodeBridgeSettlement,
    assignment: StoredAssignment,
    registration: RegisteredBridgeWorker | undefined,
  ): AnyCodeBridgeSettlement {
    if (
      settlement.status !== 'fulfilled' ||
      !hasLaneGit(settlement.result) ||
      assignment.executionKind !== 'workspace_tool' ||
      (assignment.request as WorkspaceToolRequest).operation !== 'execute_command'
    ) {
      return settlement;
    }
    const { dropped } = laneGitPolicy({
      result: settlement.result as unknown as Record<string, unknown>,
      enabled: this.laneGitEnabled,
      advertised:
        registration?.capabilities.workspaceTools?.commandResultFeatures?.includes('lane_git') === true,
    });
    if (dropped === undefined) return settlement;
    // Reason only: never the branch, the head or anything else from the result.
    logger.debug('Dropped lane Git from a command settlement', { reason: dropped, assignmentId });
    return withoutLaneGit(settlement);
  }

  async cancelled(
    workerId: string,
    incarnationId: string,
    assignmentId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const assignment = await this.leaseCommand(
      this.readAssignment(assignmentId),
      signal,
      'Bridge cancellation assignment read',
    );
    const registration = await this.leaseCommand(
      this.registration(workerId),
      signal,
      'Bridge cancellation registration read',
    );
    if (
      assignment == null ||
      assignment.workerId !== workerId ||
      assignment.incarnationId !== incarnationId ||
      registration?.incarnationId !== incarnationId
    ) {
      return true;
    }
    return (
      (await this.leaseCommand(
        this.redis.exists(cancellationKey(assignmentId)),
        signal,
        'Bridge cancellation marker read',
      )) === 1
    );
  }

  async quarantine(
    workerId: string,
    incarnationId: string,
    runtimeSessionId?: string,
  ): Promise<void> {
    const script = [
      'redis.call(\'SET\', KEYS[2], \"1\")',
      'if #KEYS == 4 then redis.call(\'SET\', KEYS[4], \"1\") end',
      'local current = redis.call(\'GET\', KEYS[3])',
      'if current == ARGV[1] then',
      '  return redis.call(\'DEL\', KEYS[1], KEYS[3])',
      'end',
      'return 0',
    ].join('\n');
    const keys = [
      workerKey(workerId),
      quarantineKey(workerId, incarnationId),
      workerIncarnationKey(workerId),
    ];
    if (runtimeSessionId !== undefined) {
      keys.push(workspaceQuarantineKey(workerId, runtimeSessionId));
    }
    await boundedCommand(
      this.redis.eval(
        script,
        keys.length,
        ...keys,
        incarnationId,
      ),
      this.redisCommandTimeoutMs,
      'Bridge worker quarantine',
    );
  }

  async confirmWorkspaceCleanup(
    workerId: string,
    assignmentId: string,
    intent: AnyCodeBridgeSettlement,
    signal?: AbortSignal,
    identityId?: string,
    checkpointCandidate?: CheckpointCandidate,
    authorization?: PairedAuthorization,
  ): Promise<void> {
    await this.quarantineSettledWorkspace(
      workerId,
      assignmentId,
      intent,
      signal,
      identityId,
      false,
      checkpointCandidate,
      authorization,
    );
  }

  get checkpointProofRetrievalEnabled(): boolean {
    return this.checkpointProofEnabled && this.checkpointProofDurability != null;
  }

  async checkpointProof(
    workerId: string,
    assignmentId: string,
    request: CheckpointProofRequest,
    authorization: PairedAuthorization,
  ): Promise<CheckpointProof> {
    const durability = this.checkpointProofDurability;
    if (!this.checkpointProofEnabled || durability == null || authorization.workerId !== workerId ||
      authorization.identityId == null || authorization.binding == null || !/^durable-[A-Za-z0-9_-]{24}$/.test(assignmentId)) {
      return { state: 'unavailable' };
    }
    return readCheckpointProof(this.redis, workspaceFenceReceiptKey(assignmentId), request, assignmentId,
      durability, this.redisCommandTimeoutMs, raw => {
        if (raw.metadata == null || raw.epoch !== request.epoch) return;
        const receipt = JSON.parse(raw.metadata) as AssignmentOwnership | null;
        if (receipt == null || receipt.workerId !== workerId || receipt.assignmentId !== assignmentId ||
          receipt.incarnationId !== request.originalIncarnationId || receipt.generation !== request.generation ||
          receipt.workspaceLeaseSlot !== request.slot || receipt.workerIdentityId !== authorization.identityId) return;
        const admission = readCheckpointAdmission(raw.checkpointAdmissionV1, raw.epoch);
        if (admission == null || admission.pairingGeneration !== String(authorization.pairingGeneration) ||
          admission.tenantId !== authorization.binding?.tenantId) return;
        return this.checkpointContext(receipt, raw);
      }, [incarnationFenceKey(workerId, request.incarnationId), quarantineKey(workerId, request.incarnationId),
        workerIdentityKey(workerId), credentialDigestKey(authorization.credentialId)], authorization.activeCredentialId);
  }

  private checkpointContext(
    receipt: AssignmentOwnership,
    raw: Partial<Record<string, string>>,
  ): CheckpointContext | undefined {
    if (receipt.durableRequestKey == null || receipt.workerIdentityId == null ||
      receipt.workspaceLeaseSlot === undefined || receipt.workspaceFence == null) return;
    const parent = workspaceFenceParent(receipt.workspaceFence);
    const admission = readCheckpointAdmission(raw.checkpointAdmissionV1, raw.epoch);
    if (parent == null || admission == null || raw.metadata == null || raw.checkpointAdmissionV1 == null) return;
    const { workerId, incarnationId, assignmentId } = receipt;
    const fence = workspaceQuarantineKey(workerId, receipt.workspaceFence);
    return {
      keys: [workspaceFenceReceiptKey(assignmentId), `${fence}:epoch`, fence,
        workspaceQuarantineKey(workerId, parent), workerIncarnationKey(workerId),
        workerStableIdentityKey(workerId), `${PREFIX}:pairing-generation:${workerId}`,
        incarnationFenceKey(workerId, incarnationId), quarantineKey(workerId, incarnationId), workerKey(workerId)],
      epoch: admission.epoch,
      args: [raw.metadata, raw.checkpointAdmissionV1, admission.epoch, assignmentId, incarnationId,
        receipt.workerIdentityId, admission.pairingGeneration, admission.tenantId,
        tokenHash(JSON.stringify([raw.metadata, raw.checkpointAdmissionV1]))],
    };
  }

  private checkpointVoteAuthority(
    receipt: AssignmentOwnership,
    admission: CheckpointAdmission,
    authorization: PairedAuthorization,
  ): CheckpointContext['authority'] {
    if (authorization.workerId !== receipt.workerId || authorization.identityId == null ||
      authorization.identityId !== receipt.workerIdentityId || authorization.binding?.tenantId !== admission.tenantId ||
      !Number.isSafeInteger(authorization.pairingGeneration) ||
      String(authorization.pairingGeneration) !== admission.pairingGeneration ||
      !isCheckpointDigest(authorization.activeCredentialId) || !isCheckpointDigest(authorization.credentialId)) return;
    return { workerId: receipt.workerId, activeCredentialId: authorization.activeCredentialId,
      credentialId: authorization.credentialId };
  }

  private async readCheckpointContext(
    assignment: StoredAssignment,
    source: { authorization: PairedAuthorization; signal?: AbortSignal } | { tenantId: string },
  ): Promise<CheckpointContext | undefined> {
    if (assignment.executionKind !== 'workspace_tool' || assignment.durableRequestKey == null ||
      assignment.workspaceLeaseSlot === undefined || assignment.worktreeOwnerScope == null ||
      !isWorkspaceToolRequest(assignment.request) || assignment.request.operation !== 'create_worktree') return;
    try {
      const [metadata, checkpointAdmissionV1, epoch, activeCredentialId] = await this.leaseCommand(
        this.redis.hmget(workspaceFenceReceiptKey(assignment.assignmentId),
          'metadata', 'checkpointAdmissionV1', 'epoch', 'checkpointActiveCredentialId'),
        'authorization' in source ? source.signal : undefined, 'Checkpoint receipt read');
      if (metadata == null || checkpointAdmissionV1 == null || epoch == null) return;
      const receipt = JSON.parse(metadata) as AssignmentOwnership | null;
      const admission = readCheckpointAdmission(checkpointAdmissionV1, epoch);
      if (receipt == null || admission == null || admission.ownerScope !== assignment.worktreeOwnerScope ||
        ('tenantId' in source && admission.tenantId !== source.tenantId) ||
        receipt.assignmentId !== assignment.assignmentId || receipt.workerId !== assignment.workerId ||
        receipt.incarnationId !== assignment.incarnationId || receipt.generation !== assignment.generation ||
        receipt.workspaceLeaseSlot !== assignment.workspaceLeaseSlot || receipt.workspaceFence !== assignment.workspaceFence ||
        receipt.workerIdentityId !== assignment.workerIdentityId || receipt.leaseTokenHash !== assignment.leaseTokenHash ||
        receipt.durableRequestKey !== assignment.durableRequestKey || receipt.expiresAt !== assignment.expiresAt) return;
      const context = this.checkpointContext(receipt, { metadata, checkpointAdmissionV1, epoch });
      if (context == null) return;
      // The reconciler has no signed request. It can only extend the authority
      // accepted by settlement, not acquire a new one after rotation/re-pairing.
      const authority = 'authorization' in source
        ? this.checkpointVoteAuthority(receipt, admission, source.authorization)
        : activeCredentialId != null && isCheckpointDigest(activeCredentialId)
          ? { workerId: receipt.workerId, activeCredentialId } : undefined;
      if (authority != null) return { ...context, authority };
    } catch { /* An unavailable receipt must not decide ordinary settlement or cleanup. */ }
  }

  private restoreDispatchAuthorization(workerId: string, identityId?: string, auth?: PairedAuthorization) {
    const checkout = this.restoreDispatch?.checkout;
    return checkout != null && checkout.workerId === workerId && checkout.workerIdentityId === identityId &&
      auth?.workerId === workerId && auth.identityId === identityId && auth.binding?.tenantId === checkout.tenantId &&
      auth.pairingGeneration === checkout.pairingGeneration && auth.credentialId === auth.activeCredentialId
      ? auth : undefined;
  }

  private async quarantineSettledWorkspace(
    workerId: string,
    assignmentId: string,
    settlement: AnyCodeBridgeSettlement,
    signal?: AbortSignal,
    identityId?: string,
    quarantine = true,
    checkpointCandidate?: CheckpointCandidate,
    authorization?: PairedAuthorization,
  ): Promise<void> {
    // Keep a small, expiring ownership receipt separate from assignment cleanup.
    // A local guard can fail to clear after the result has already committed.
    const receiptKey = workspaceFenceReceiptKey(assignmentId);
    const raw = await this.leaseCommand(
      this.redis.hgetall(receiptKey),
      signal,
      'Workspace fence ownership read',
    );
    const receipt =
      raw.metadata == null
        ? undefined
        : (JSON.parse(raw.metadata) as AssignmentOwnership);
    if (
      receipt == null ||
      receipt.workerId !== workerId ||
      receipt.assignmentId !== assignmentId ||
      receipt.workspaceFence == null ||
      receipt.workspaceLeaseSlot === undefined ||
      settlement.status !== 'rejected' ||
      receipt.incarnationId !== settlement.incarnationId ||
      receipt.generation !== settlement.generation ||
      receipt.leaseTokenHash !== tokenHash(settlement.leaseToken) ||
      receipt.workerIdentityId !== identityId
    ) {
      throw new BridgeStoreError(
        'ASSIGNMENT_FENCED',
        'Workspace quarantine ownership is stale',
      );
    }
    const fence = workspaceQuarantineKey(workerId, receipt.workspaceFence);
    const keys = [
    receiptKey,
    workerIncarnationKey(workerId),
    workerStableIdentityKey(workerId),
    `${fence}:epoch`,
    fence,
    settlementKey(assignmentId),
    leaseClaimKey(
      workerId,
      receipt.incarnationId,
      receipt.workspaceLeaseSlot,
    ),
    leaseAckKey(
      workerId,
      receipt.incarnationId,
      receipt.workspaceLeaseSlot,
    ),
    ];
    const args = [
    raw.metadata,
    receipt.incarnationId,
    identityId ?? '',
    raw.epoch,
    assignmentId,
    JSON.stringify(settlement),
    assignmentOutcomeTtlSeconds(receipt),
    quarantine ? '1' : '0',
    this.detachedFenceTtlSeconds(receipt),
    ];
    const paired = !quarantine && raw.restoreWriterSettled === '1'
      ? this.restoreDispatchAuthorization(workerId, identityId, authorization) : undefined;
    if (paired != null) {
      keys.push(`${PREFIX}:pairing-generation:${workerId}`, workerIdentityKey(workerId), credentialDigestKey(paired.credentialId));
      args.push(String(paired.pairingGeneration), paired.credentialId);
    }
    let checkpoint: string[] = [];
    if (this.checkpointProofEnabled && !quarantine && checkpointCandidate != null && authorization != null) {
      const admission = readCheckpointAdmission(raw.checkpointAdmissionV1, raw.epoch);
      if (admission != null) {
        const authority = this.checkpointVoteAuthority(receipt, admission, authorization);
        const context = authority == null ? undefined : this.checkpointContext(receipt, raw);
        if (context != null) checkpoint = checkpointTransition(keys, args, { ...context, authority },
          { kind: 'cleanup', candidate: checkpointCandidate });
      }
    }
    const accepted = Number(
      await this.leaseCommand(
        this.redis.eval(
          [
            "if redis.call('HGET', KEYS[1], 'metadata') ~= ARGV[1] then return 0 end",
            "if redis.call('HGET', KEYS[1], 'epoch') ~= ARGV[4] then return 0 end",
            "if redis.call('GET', KEYS[2]) ~= ARGV[2] then return 0 end",
            "if (redis.call('GET', KEYS[3]) or '') ~= ARGV[3] then return 0 end",
            "if (redis.call('GET', KEYS[4]) or '0') ~= ARGV[4] then return 0 end",
            'if ARGV[8] == "1" then',
            // A completed cleanup receipt is terminal: a lost response must
            // not let a late quarantine overwrite a newer root owner.
            "  if redis.call('HGET', KEYS[1], 'localCleanup') == '1' and redis.call('HGET', KEYS[1], 'resultCommitted') == '1' then return 1 end",
            "  if ARGV[9] ~= '' then",
            "    redis.call('SET', KEYS[5], 'quarantined:' .. ARGV[5], 'EX', ARGV[9])",
            '  else',
            "    redis.call('SET', KEYS[5], 'quarantined:' .. ARGV[5])",
            '  end',
            // Never replace a committed result. Before settlement, terminate the waiter.
            "  redis.call('SET', KEYS[6], ARGV[6], 'EX', ARGV[7], 'NX')",
            'else',
            "  local fence = redis.call('GET', KEYS[5])",
            "  if fence and string.sub(fence, 1, 12) == 'quarantined:' then return 0 end",
            ...checkpoint,
            "  redis.call('HSET', KEYS[1], 'localCleanup', '1')",
            ...(paired == null ? [] : [
              "  if redis.call('HGET', KEYS[1], 'restoreWriterSettled') == '1' and redis.call('EXISTS', KEYS[6]) == 1 and (redis.call('GET', KEYS[9]) or '0') == ARGV[10] and redis.call('GET', KEYS[10]) == ARGV[11] and redis.call('EXISTS', KEYS[11]) == 1 then",
              "    redis.call('HSET', KEYS[1], 'restoreCleanupCredential', ARGV[11])",
              '  end',
            ]),
            "  if fence == ARGV[5] and redis.call('HGET', KEYS[1], 'validatedWorkspaceTool') == '1' and redis.call('EXISTS', KEYS[6]) == 1 then",
            "    redis.call('HSET', KEYS[1], 'resultCommitted', '1')",
            '  end',
            "  if redis.call('HGET', KEYS[1], 'resultCommitted') == '1' and fence == ARGV[5] then redis.call('DEL', KEYS[5]) end",
            'end',
            "if redis.call('GET', KEYS[7]) == ARGV[5] then redis.call('DEL', KEYS[7]) end",
            "if redis.call('GET', KEYS[8]) == ARGV[5] then redis.call('DEL', KEYS[8]) end",
            'return 1',
          ].join('\n'),
          keys.length,
          ...keys,
          ...args,
        ),
        signal,
        'Workspace quarantine fence commit',
      ),
    );
    if (accepted !== 1) {
      throw new BridgeStoreError(
        'ASSIGNMENT_FENCED',
        'Workspace quarantine ownership changed or was reset',
      );
    }
    await this.cleanupWithRetry(workerId, assignmentId, receipt);
    if (paired != null) await this.releaseManagedWriter(receipt, signal);
  }

  private managedWriter(assignment: AssignmentOwnership) {
    const enrollment = this.restoreDispatch;
    if (enrollment == null) return;
    // Stored assignments can distinguish tool ingress; cleanup receipts are
    // ownership-only and prove their claim in the Redis transition itself.
    if ('executionKind' in assignment && assignment.executionKind !== 'workspace_tool') return;
    const { checkout } = enrollment;
    const { assignmentId, workerId, workspaceFence, workspaceLeaseSlot, workerIdentityId } = assignment;
    if (checkout.workerId !== workerId || checkout.workerIdentityId !== workerIdentityId ||
      workspaceFence == null || workspaceLeaseSlot === undefined ||
      workspaceFenceParent(workspaceFence) !== `${NATIVE_WORKSPACE_FENCE_PREFIX}${enrollment.workspaceId}`) return;
    return {
      checkout, writer: restoreDispatchWriter(checkout), exact: JSON.stringify(ownership(assignment)),
      receipt: workspaceFenceReceiptKey(assignmentId), fence: workspaceQuarantineKey(workerId, workspaceFence),
    };
  }

  private unstartedManagedWriter(assignment: AssignmentOwnership, keys: string[], args: string[]) {
    const managed = this.managedWriter(assignment);
    if (managed == null) return [];
    const { assignmentId, workerId, incarnationId, workspaceLeaseSlot: slot } = assignment;
    const { writer, exact, receipt, fence } = managed;
    const keyOffset = keys.length;
    const argOffset = args.length;
    const k = (i: number) => `KEYS[${keyOffset + i}]`;
    const a = (i: number) => `ARGV[${argOffset + i}]`;
    const script = [
      'local function closeUnstartedWriter()',
      `  local id = ${a(1)}`,
      `  if redis.call('HGET', ${k(1)}, 'metadata') ~= ${a(2)} or redis.call('HGET', ${k(1)}, 'restoreWriter') ~= '1' then return false end`,
      `  if redis.call('HEXISTS', ${k(1)}, 'restoreWriterAcked') ~= 0 or redis.call('GET', ${k(8)}) == id then return false end`,
      `  local epoch = redis.call('HGET', ${k(1)}, 'epoch')`,
      `  if not epoch or redis.call('GET', ${k(2)}) ~= epoch or redis.call('GET', ${k(3)}) ~= id then return false end`,
      `  local assignment = redis.call('GET', ${k(5)})`,
      `  if redis.call('EXISTS', ${k(4)}) ~= 0 or not assignment or redis.sha1hex(assignment) ~= redis.call('HGET', ${k(1)}, 'restoreWriterAssignment') then return false end`,
      `  local claimed = redis.call('GET', ${k(7)}) == id`,
      `  local queued = redis.call('LREM', ${k(6)}, 0, id)`,
      '  if queued == 0 and not claimed then return false end',
      // A lease handed out but not acknowledged can no longer pass the ACK
      // gate. Positive queue/claim evidence is required; elapsed TTLs prove nothing.
      `  if claimed then redis.call('DEL', ${k(7)}) end`,
      `  redis.call('DEL', ${k(5)}, ${k(9)}, ${k(3)})`,
      writer.finish(k(10), a(3), a(4), a(5), a(2)),
      '  return true',
      'end',
      'if closeUnstartedWriter() then return 1 end',
    ];
    keys.push(receipt, `${fence}:epoch`, fence, settlementKey(assignmentId), assignmentKey(assignmentId),
      queueKey(workerId, incarnationId, slot), leaseClaimKey(workerId, incarnationId, slot),
      leaseAckKey(workerId, incarnationId, slot), assignmentDeadlineKey(assignmentId), writer.key);
    args.push(assignmentId, exact, ...writer.args);
    return script;
  }

  private async closeUnstartedManagedWriter(assignment: AssignmentOwnership, signal?: AbortSignal): Promise<boolean> {
    const keys: string[] = [];
    const args: string[] = [];
    const script = this.unstartedManagedWriter(assignment, keys, args);
    if (script.length === 0) return false;
    return Number(await this.leaseCommand(this.redis.eval([...script, 'return 0'].join('\n'),
      keys.length, ...keys, ...args), signal, 'Managed unstarted writer closure')) === 1;
  }

  private async releaseManagedWriter(assignment: AssignmentOwnership, signal?: AbortSignal): Promise<void> {
    const managed = this.managedWriter(assignment);
    if (managed == null) return;
    const { checkout, writer, exact, receipt, fence } = managed;
    const { assignmentId, workerId, incarnationId, workerIdentityId, durableRequestKey } = assignment;
    // Either cleanup or durable finalization can be last. A rejected result can
    // set resultCommitted and remove the assignment before the terminal outcome exists.
    const [credential, epoch] = await this.leaseCommand(
      this.redis.hmget(receipt, 'restoreCleanupCredential', 'epoch'), signal, 'Managed workspace cleanup proof');
    if (credential == null || epoch == null) return;
    await this.leaseCommand(this.redis.eval([
      "if redis.call('HGET', KEYS[1], 'metadata') ~= ARGV[1] or redis.call('HGET', KEYS[1], 'epoch') ~= ARGV[2] or redis.call('GET', KEYS[2]) ~= ARGV[2] then return 0 end",
      "if redis.call('HGET', KEYS[1], 'restoreCleanupCredential') ~= ARGV[6] or redis.call('HGET', KEYS[1], 'restoreWriterSettled') ~= '1' or redis.call('HGET', KEYS[1], 'resultCommitted') ~= '1' or redis.call('HGET', KEYS[1], 'restoreWriterClosed') ~= '1' then return 0 end",
      "if redis.call('EXISTS', KEYS[3]) ~= 0 or redis.call('EXISTS', KEYS[8]) ~= 1 or redis.call('EXISTS', KEYS[9]) ~= 0 then return 0 end",
      ...(durableRequestKey == null ? [] : ["if redis.call('HGET', KEYS[1], 'restoreWriterDurable') ~= '1' then return 0 end"]),
      "if redis.call('GET', KEYS[4]) ~= ARGV[3] or redis.call('GET', KEYS[5]) ~= ARGV[4] or (redis.call('GET', KEYS[6]) or '0') ~= ARGV[5] or redis.call('GET', KEYS[7]) ~= ARGV[6] or redis.call('EXISTS', KEYS[10]) ~= 1 then return 0 end",
      writer.finish('KEYS[11]', 'ARGV[7]', 'ARGV[8]', 'ARGV[9]', 'ARGV[1]'),
      'return 1',
    ].join('\n'), 11,
    receipt, `${fence}:epoch`, assignmentKey(assignmentId), workerIncarnationKey(workerId),
    workerStableIdentityKey(workerId), `${PREFIX}:pairing-generation:${workerId}`, workerIdentityKey(workerId),
    settlementKey(assignmentId), fence, credentialDigestKey(credential), writer.key,
    exact, epoch, incarnationId, workerIdentityId!, String(checkout.pairingGeneration), credential, ...writer.args),
    signal, 'Managed workspace writer release');
  }

  async resetWorkspace(
    workerId: string,
    incarnationId: string,
    runtimeSessionId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const managed = this.restoreDispatch;
    if (managed?.checkout.workerId === workerId) {
      const checkout = `${NATIVE_WORKSPACE_FENCE_PREFIX}${managed.workspaceId}`;
      if (runtimeSessionId === checkout || workspaceFenceParent(runtimeSessionId) === checkout)
        throw new BridgeStoreError('ASSIGNMENT_FENCED', 'Managed workspace reset is unavailable');
    }
    const result = Number(
      await this.leaseCommand(
        this.redis.eval(
          [
            "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return -1 end",
            "if redis.call('EXISTS', KEYS[2]) == 1 then return -2 end",
            "redis.call('DEL', KEYS[3])",
            "if redis.call('EXISTS', KEYS[4]) == 1 then redis.call('INCR', KEYS[4]) end",
            'return 1',
          ].join('\n'),
          4,
          workerIncarnationKey(workerId),
          lockKey(workerId),
          workspaceQuarantineKey(workerId, runtimeSessionId),
          `${workspaceQuarantineKey(workerId, runtimeSessionId)}:epoch`,
          incarnationId,
        ),
        signal,
        'Bridge workspace reset',
      ),
    );
    if (result === -1) {
      throw new BridgeStoreError(
        'WORKER_FENCED',
        'Only the active bridge worker incarnation can reset a workspace',
      );
    }
    if (result === -2) {
      throw new BridgeStoreError(
        'WORKER_BUSY',
        'Bridge workspace cannot be reset while worker execution is active',
      );
    }
  }

  private async registration(
    workerId: string,
  ): Promise<RegisteredBridgeWorker | undefined> {
    const raw = await this.redis.get(workerKey(workerId));
    return raw == null ? undefined : (JSON.parse(raw) as RegisteredBridgeWorker);
  }

  private async dispatchableRegistration(
    workerId: string,
  ): Promise<
    | { registration: RegisteredBridgeWorker; readyToken?: string }
    | undefined
  > {
    const [raw, ready, generation, generationIncarnation] = await this.redis.mget(
      workerKey(workerId),
      workerReadyKey(workerId),
      workerRegistrationGenerationKey(workerId),
      workerRegistrationGenerationIncarnationKey(workerId),
    );
    if (raw == null) return undefined;
    const registration = JSON.parse(raw) as RegisteredBridgeWorker;
    if (registration.capabilities.requiresReadyConfirmation !== true) {
      return { registration };
    }
    const registrationGeneration = Number(generation);
    if (
      !Number.isSafeInteger(registrationGeneration) ||
      registrationGeneration < 1 ||
      generationIncarnation !== registration.incarnationId ||
      ready !== workerReadyToken(registration.incarnationId, registrationGeneration)
    ) {
      return undefined;
    }
    return { registration, readyToken: ready };
  }

  private assertDispatchActive(
    signal: AbortSignal,
    deadlineAtMs: number,
  ): void {
    if (signal.aborted || Date.now() >= deadlineAtMs) {
      throw new BridgeStoreError(
        'ASSIGNMENT_EXPIRED',
        'Bridge assignment ended before it could be delivered',
      );
    }
  }

  private async readAssignment(
    assignmentId: string,
  ): Promise<StoredAssignment | undefined> {
    const raw = await this.redis.get(assignmentKey(assignmentId));
    return raw == null ? undefined : (JSON.parse(raw) as StoredAssignment);
  }

  private async waitForSettlement(
    assignment: StoredAssignment,
    deadlineAtMs: number,
    signal: AbortSignal,
  ): Promise<CodeBridgeSettlement> {
    return JSON.parse(await this.waitForSettlementBytes(assignment, deadlineAtMs, signal)) as CodeBridgeSettlement;
  }

  private async waitForSettlementBytes(
    assignment: StoredAssignment,
    deadlineAtMs: number,
    signal: AbortSignal,
  ): Promise<string> {
    let pollError: unknown;
    try {
      while (!signal.aborted && Date.now() < deadlineAtMs) {
        const raw = await boundedCommand(
          this.redis.get(settlementKey(assignment.assignmentId)),
          Math.max(
            1,
            Math.min(this.redisCommandTimeoutMs, deadlineAtMs - Date.now()),
          ),
          'Bridge settlement poll',
          signal,
        );
        if (raw != null) return raw;
        await delay(POLL_INTERVAL_MS, signal);
      }
    } catch (error) {
      // A failed/aborted poll does not cancel Redis work. Arbitrate with
      // settlement before returning an error, even when the caller is gone.
      pollError = error;
    }
    const workspaceRequest =
      assignment.executionKind === 'workspace_tool' &&
      isWorkspaceToolRequest(assignment.request)
        ? assignment.request
        : undefined;
    const cancelledMutation =
      signal.aborted &&
      (assignment.executionKind === 'workspace_programmatic' ||
        (workspaceRequest != null && isWorkspaceMutation(workspaceRequest)));
    const cancelledDurableWorkspace = signal.aborted && assignment.durableRequestKey != null && workspaceRequest != null;
    if (await this.closeUnstartedManagedWriter(assignment)) {
      throw new BridgeStoreError('ASSIGNMENT_EXPIRED', 'Bridge assignment closed before execution');
    }
    if (cancelledMutation || cancelledDurableWorkspace) {
      try {
        // Keep the acknowledged assignment available long enough for the
        // worker to stop its operation and commit a clean rejection.
        // Closing it first makes that rejection impossible to acknowledge and
        // leaves the worker's durable mutation guard armed.
        await this.cancel(assignment.assignmentId, assignment);
        // Rejected settlements remain valid after the execution deadline.
        // Give Stop its own grace so a near-timeout cancellation is not
        // misclassified as an ambiguous timeout.
        const cancellationDeadlineAtMs =
          Date.now() + BRIDGE_CANCELLED_WORKSPACE_SETTLEMENT_GRACE_MS;
        let cancellationPollMs = POLL_INTERVAL_MS;
        while (Date.now() < cancellationDeadlineAtMs) {
          const raw = await boundedCommand(
            this.redis.get(settlementKey(assignment.assignmentId)),
            Math.max(
              1,
              Math.min(
                this.redisCommandTimeoutMs,
                cancellationDeadlineAtMs - Date.now(),
              ),
            ),
            'Bridge cancelled workspace settlement poll',
          );
          if (raw != null) return raw;
          await delay(
            Math.min(
              cancellationPollMs,
              Math.max(0, cancellationDeadlineAtMs - Date.now()),
            ),
          );
          cancellationPollMs = Math.min(cancellationPollMs * 2, 500);
        }
      } catch (error) {
        pollError ??= error;
      }
    }
    const closeKeys = [
      assignmentKey(assignment.assignmentId),
      settlementKey(assignment.assignmentId),
      assignmentDeadlineKey(assignment.assignmentId),
    ];
    if (assignmentWorkspace(assignment) !== undefined) {
      closeKeys.push(
        workspaceQuarantineKey(
          assignment.workerId,
          assignmentWorkspace(assignment)!,
        ),
      );
    }
    // The deadline key is also the fulfillment gate checked by settle().
    // Keep acknowledged assignment metadata for late clean rejection recovery,
    // but atomically revoke fulfillment when no settlement has won yet.
    const closeScript = [
      "local settlement = redis.call('GET', KEYS[2])",
      'if settlement then return settlement end',
      "redis.call('DEL', KEYS[3])",
      "if #KEYS == 4 and redis.call('GET', KEYS[4]) == ARGV[1] then return nil end",
      "redis.call('DEL', KEYS[1])",
      'return nil',
    ].join('\n');
    const finalSettlement = await boundedCommand(
      this.redis.eval(
        closeScript,
        closeKeys.length,
        ...closeKeys,
        assignment.assignmentId,
      ),
      this.redisCommandTimeoutMs,
      'Bridge settlement close',
    );
    if (finalSettlement != null) {
      return String(finalSettlement);
    }
    if (pollError != null && !signal.aborted && Date.now() < deadlineAtMs) {
      throw pollError;
    }
    throw new BridgeStoreError(
      'ASSIGNMENT_EXPIRED',
      'Bridge assignment exceeded its deadline',
    );
  }

  /** Expiry of a detached command's fence or quarantine receipt; empty for a worktree fence, which never expires. */
  private detachedFenceTtlSeconds(assignment: AssignmentOwnership): string {
    return isDetachedCommandFence(assignment.workspaceFence)
      ? String(assignmentOutcomeTtlSeconds(assignment))
      : '';
  }

  private async cancel(
    assignmentId: string,
    assignment?: AssignmentOwnership,
  ): Promise<void> {
    const ttlSeconds =
      assignment == null
        ? 30
        : assignmentTtlSeconds(Date.parse(assignment.expiresAt));
    await boundedCommand(
      this.redis.set(cancellationKey(assignmentId), '1', 'EX', ttlSeconds),
      this.redisCommandTimeoutMs,
      'Bridge assignment cancellation',
    );
  }

  private isRestoredRead(request: WorkspaceToolRequest): boolean {
    return request.operation === 'read_file' && request.instructionSha256 === undefined;
  }

  private restoreRunPublication(
    assignment: StoredAssignment,
    readyToken: string | undefined,
    registration: RegisteredBridgeWorker | undefined,
    permit: VerifiedRestoreRunPermit,
  ) {
    const selected = this.restoreDispatch;
    const checkout = selected?.checkout;
    const request = assignment.executionKind === 'workspace_tool' && isWorkspaceToolRequest(assignment.request)
      ? assignment.request : undefined;
    const { pin } = permit;
    if (checkout == null || request == null || request.workspaceId !== selected?.workspaceId ||
      assignment.workerId !== checkout.workerId || !isDeepStrictEqual(checkout, pin.reservation.checkout) ||
      request.worktree !== pin.evidence.target.worktree ||
      assignment.workspaceFence !== `${NATIVE_WORKSPACE_FENCE_PREFIX}${workspaceIsolationKey(request.workspaceId, undefined, request.worktree)}` ||
      request.workspaceInstanceId !== undefined ||
      !this.isRestoredRead(request) ||
      assignment.workerIdentityId !== checkout.workerIdentityId ||
      assignment.worktreeOwnerScope !== pin.reservation.ownerScope ||
      assignment.assignmentId !== permit.assignmentId || tokenHash(JSON.stringify(request)) !== permit.requestDigest ||
      registration?.identityId !== checkout.workerIdentityId || registration.credentialId !== permit.credential ||
      registration.binding?.tenantId !== checkout.tenantId || registration.workerId !== assignment.workerId ||
      registration.incarnationId !== assignment.incarnationId || registration.capabilities.requiresReadyConfirmation !== true ||
      assignment.workspaceLeaseSlot === undefined || assignment.runtimeSessionId != null ||
      assignment.durableRequestKey != null || assignment.workspaceValidationOnly === true ||
      readyToken == null || !readyToken.startsWith(`${assignment.incarnationId}:`)) return;
    return {
      ref: tokenHash(JSON.stringify(assignment)),
      incarnation: assignment.incarnationId,
      ready: readyToken,
      registration: JSON.stringify(registration),
      keys: [BRIDGE_DRAIN_KEY, incarnationFenceKey(assignment.workerId, assignment.incarnationId),
        workerIncarnationKey(assignment.workerId), workerReadyKey(assignment.workerId), workerKey(assignment.workerId)] as const,
    };
  }

  private async enqueueForActiveIncarnation(
    assignment: StoredAssignment,
    ttlSeconds: number,
    readyToken?: string,
    guard?: DurableWorkspaceGuard,
    ticketRegistration?: RegisteredBridgeWorker,
    registration?: RegisteredBridgeWorker,
    permit?: VerifiedRestoreRunPermit,
  ): Promise<boolean> {
    const selected = this.restoreDispatch;
    const request = selected != null && assignment.executionKind === 'workspace_tool' && isWorkspaceToolRequest(assignment.request)
      ? assignment.request : undefined;
    const checkout = selected?.checkout.workerId === assignment.workerId &&
      request?.workspaceId === selected.workspaceId ? selected.checkout : undefined;
    if (assignment.restoredRun != null) return false;
    if (permit != null) assignment = { ...assignment, restoredRun: true };
    const publication = permit == null || guard != null ? undefined
      : this.restoreRunPublication(assignment, readyToken, registration, permit);
    const restored = publication == null || permit == null ? undefined : restoreRunAssignment(permit, publication);
    if (permit != null && restored == null) return false;
    const credential = registration?.credentialId;
    // Disposable composition only. Choose the checkout before applying its
    // temporary allowlist; an unsupported tool must not fall through unclaimed.
    if (checkout != null && (request?.worktree === undefined || request.workspaceInstanceId !== undefined ||
      (restored == null && request.operation !== 'write_file' && !this.isRestoredRead(request)) ||
      assignment.workspaceLeaseSlot === undefined ||
      registration?.identityId !== checkout.workerIdentityId || registration.binding?.tenantId !== checkout.tenantId ||
      credential == null || readyToken == null)) {
      throw new BridgeStoreError('ASSIGNMENT_FENCED', 'Managed workspace writer is unavailable');
    }
    const writer = checkout == null || restored != null ? undefined : restoreDispatchWriter(checkout);
    const ticketGeneration = ticketRegistration?.checkpointTicketPairingGeneration;
    const ticketCredential = ticketRegistration?.credentialId;
    const ticketTenant = ticketRegistration?.binding?.tenantId;
    const ticketOwner = assignment.worktreeOwnerScope;
    const bindTicket = guard != null && ticketTenant != null && ticketGeneration != null && ticketCredential != null &&
      ticketRegistration?.identityId === assignment.workerIdentityId && assignment.workerIdentityId != null &&
      ticketOwner != null && readyToken != null;
    const keys = [
      workerIncarnationKey(assignment.workerId),
      assignmentKey(assignment.assignmentId),
      queueKey(
        assignment.workerId,
        assignment.incarnationId,
        assignment.workspaceLeaseSlot,
      ),
      lockIncarnationKey(assignment.workerId),
      assignmentDeadlineKey(assignment.assignmentId),
      workerReadyKey(assignment.workerId),
    ];
    if (assignmentWorkspace(assignment) !== undefined) {
      keys.push(
        workspaceQuarantineKey(
          assignment.workerId,
          assignmentWorkspace(assignment)!,
        ),
      );
    }
    let fenceScope: '' | 'lane' | 'checkout' | 'detached' = '';
    if (assignment.workspaceLeaseSlot !== undefined) {
      keys.push(
        workspaceFenceReceiptKey(assignment.assignmentId),
        `${workspaceQuarantineKey(assignment.workerId, assignment.workspaceFence!)}:epoch`,
      );
      const parent = workspaceFenceParent(assignment.workspaceFence!);
      if (isDetachedCommandFence(assignment.workspaceFence)) {
        keys.push(
          ...detachedCommandWorktreeFences(assignment).map((fence) =>
            workspaceQuarantineKey(assignment.workerId, fence),
          ),
        );
        fenceScope = 'detached';
      } else if (parent !== undefined) {
        const parentFence = workspaceQuarantineKey(assignment.workerId, parent);
        keys.push(parentFence, workspaceLaneFenceIndexKey(parentFence));
        fenceScope = 'lane';
      } else {
        const index = workspaceLaneFenceIndexKey(
          workspaceQuarantineKey(assignment.workerId, assignment.workspaceFence!),
        );
        const laneFences = await boundedCommand(
          this.redis.smembers(index),
          this.redisCommandTimeoutMs,
          'Bridge linked worktree fence index read',
        );
        keys.push(index, ...laneFences);
        fenceScope = 'checkout';
      }
    }
    const keyCount = keys.length;
    if (guard != null) keys.push(guard.key, guard.claimKey);
    const lock = keys.push(assignment.workspaceLeaseSlot === undefined ? lockKey(assignment.workerId)
      : `${workerKey(assignment.workerId)}:workspace-slots`);
    const appendWorkerKeys = (credential: string) => ({
      registration: keys.push(workerKey(assignment.workerId)),
      pairing: keys.push(`${PREFIX}:pairing-generation:${assignment.workerId}`),
      stable: keys.push(workerStableIdentityKey(assignment.workerId)),
      identity: keys.push(workerIdentityKey(assignment.workerId)),
      credential: keys.push(credentialDigestKey(credential)),
    });
    // Writer and create-worktree ticket are mutually exclusive.
    const ticketKeys = bindTicket ? appendWorkerKeys(ticketCredential) : undefined;
    const writerKeys = writer == null ? undefined : {
      ...appendWorkerKeys(credential!),
      claim: keys.push(writer.key),
    };
    const drain = keys.push(BRIDGE_DRAIN_KEY);
    const args = [
      assignment.incarnationId,
      JSON.stringify(assignment),
      String(ttlSeconds),
      assignment.assignmentId,
      String(ttlSeconds * 1000),
      String(Date.parse(assignment.expiresAt)),
      readyToken ?? '',
      JSON.stringify(ownership(assignment)),
      fenceScope,
      keyCount,
      guard?.token ?? '',
      guard == null ? ttlSeconds : assignmentOutcomeTtlSeconds(assignment),
      this.detachedFenceTtlSeconds(assignment),
      ...(writer == null ? [] : [...writer.args, checkout!.pairingGeneration, JSON.stringify(registration),
        checkout!.workerIdentityId, credential!]),
      ...(bindTicket ? [JSON.stringify(ticketRegistration), ticketGeneration, assignment.workerIdentityId!, ticketCredential, ticketOwner, ticketTenant] : []),
    ];
    const restoredPublication = restored == null ? [] : [
      "if redis.call('EXISTS', KEYS[2], KEYS[8]) ~= 0 then return 0 end",
      "local now = redis.call('TIME')",
      "if tonumber(ARGV[6]) <= tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000) then return 0 end",
      restored.publish(keys.length + 1, args.length + 1),
    ];
    const script = [
      `if redis.call('EXISTS', KEYS[${drain}]) == 1 then return -3 end`,
      'local keyCount = tonumber(ARGV[10])',
      ...(guard != null ? [] : assignment.workspaceLeaseSlot === undefined
        ? [`if redis.call('GET', KEYS[${lock}]) ~= ARGV[4] then return -4 end`]
        : [`if redis.call('HGET', KEYS[${lock}], 'a:${assignment.workspaceLeaseSlot}') ~= ARGV[4] or redis.call('HGET', KEYS[${lock}], 'i:${assignment.workspaceLeaseSlot}') ~= ARGV[1] then return -4 end`]),
      ...(guard == null ? [] : [
        ...durableAdmissionFence('KEYS[keyCount + 1]', 'KEYS[keyCount + 2]', 'ARGV[11]', -2),
        ...(assignment.workspaceLeaseSlot === undefined
          ? ['if redis.call(\'GET\', KEYS[keyCount + 3]) ~= ARGV[4] or redis.call(\'GET\', KEYS[4]) ~= ARGV[1] then return -2 end']
          : [
            `if redis.call('HGET', KEYS[keyCount + 3], 'a:${assignment.workspaceLeaseSlot}') ~= ARGV[4] then return -2 end`,
            `if redis.call('HGET', KEYS[keyCount + 3], 'i:${assignment.workspaceLeaseSlot}') ~= ARGV[1] then return -2 end`,
          ]),
      ]),
      "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end",
      'if ARGV[7] ~= "" and redis.call(\'GET\', KEYS[6]) ~= ARGV[7] then return 0 end',
      'if keyCount >= 7 and redis.call(\'EXISTS\', KEYS[7]) == 1 then return -1 end',
      // A detached command holds no worktree, but still refuses a quarantined one.
      "if ARGV[9] == 'detached' then",
      '  for i = 10, keyCount do',
      "    local held = redis.call('GET', KEYS[i])",
      "    if held and string.sub(held, 1, 12) == 'quarantined:' then return -1 end",
      '  end',
      'end',
      // A lane refuses a quarantined checkout. A checkout reaches enqueue only once no
      // lane beneath it holds a slot, so any lane fence still indexed here is stuck.
      "if ARGV[9] == 'lane' and redis.call('EXISTS', KEYS[10]) == 1 then return -1 end",
      "if ARGV[9] == 'checkout' then",
      '  for i = 11, keyCount do if redis.call(\'EXISTS\', KEYS[i]) == 1 then return -1 end end',
      '  for i = 11, keyCount do redis.call(\'SREM\', KEYS[10], KEYS[i]) end',
      'end',
      ...(writer == null || writerKeys == null ? [] : [
        "if redis.call('EXISTS', KEYS[2], KEYS[8]) ~= 0 then return -5 end",
        `if redis.call('GET', KEYS[${writerKeys.registration}]) ~= ARGV[18] or (redis.call('GET', KEYS[${writerKeys.pairing}]) or '0') ~= ARGV[17] or redis.call('GET', KEYS[${writerKeys.stable}]) ~= ARGV[19] or redis.call('GET', KEYS[${writerKeys.identity}]) ~= ARGV[20] or redis.call('EXISTS', KEYS[${writerKeys.credential}]) ~= 1 then return -5 end`,
        writer.claim(`KEYS[${writerKeys.claim}]`, 'ARGV[14]', 'ARGV[15]', 'ARGV[16]', 'ARGV[8]'),
      ]),
      ...restoredPublication,
      'redis.call(\'SET\', KEYS[2], ARGV[2], \"EX\", ARGV[3])',
      "redis.call('RPUSH', KEYS[3], ARGV[4])",
      "redis.call('EXPIRE', KEYS[3], ARGV[3])",
      ...(assignment.workspaceLeaseSlot === undefined
        ? ['redis.call(\'SET\', KEYS[4], ARGV[1], \"PX\", ARGV[5])']
        : []),
      'redis.call(\'SET\', KEYS[5], "1", \"PXAT\", ARGV[6])',
      'if keyCount >= 7 then',
      // Nobody resets a detached command's fence, so it expires with the assignment outcome.
      "  if ARGV[13] ~= '' then",
      "    redis.call('SET', KEYS[7], ARGV[4], 'EX', ARGV[13])",
      '  else',
      "    redis.call('SET', KEYS[7], ARGV[4])",
      '  end',
      'end',
      "if ARGV[9] == 'lane' then redis.call('SADD', KEYS[11], KEYS[7]) end",
      'if keyCount >= 9 then',
      // A successor invalidates every older receipt, even if its predecessor
      // rejected before cleanup and the successor later releases its fence.
      "  redis.call('INCR', KEYS[9])",
      "  local epoch = redis.call('GET', KEYS[9])",
      '  if redis.call(\'PTTL\', KEYS[9]) < tonumber(ARGV[12]) * 1000 then redis.call(\'EXPIRE\', KEYS[9], ARGV[12]) end',
      "  redis.call('HSET', KEYS[8], 'metadata', ARGV[8], 'epoch', epoch)",
      ...(writer == null && restored == null ? [] : [
        "  redis.call('HSET', KEYS[8], 'restoreWriter', '1', 'restoreWriterAssignment', redis.sha1hex(ARGV[2]))",
      ]),
      ...(ticketKeys == null ? [] : [
        `  if ARGV[9] == 'lane' and redis.pcall('GET', KEYS[${ticketKeys.registration}]) == ARGV[14] and`,
        `    (redis.pcall('GET', KEYS[${ticketKeys.pairing}]) or '0') == ARGV[15] and`,
        `    redis.pcall('GET', KEYS[${ticketKeys.stable}]) == ARGV[16] and`,
        `    redis.pcall('GET', KEYS[${ticketKeys.identity}]) == ARGV[17] and type(redis.pcall('GET', KEYS[${ticketKeys.credential}])) == 'string' then`,
        // Deliberately not checkpointAdmissionV1: a ticket cannot opt this lease into proof votes.
        "    redis.call('HSET', KEYS[8], 'checkpointLeaseTicketV1', cjson.encode({epoch = epoch, pairingGeneration = ARGV[15], ready = ARGV[7], ownerScope = ARGV[18], tenantId = ARGV[19], credentialId = ARGV[17]}))",
        '  end',
      ]),
      '  redis.call(\'EXPIRE\', KEYS[8], ARGV[12])',
      'end',
      ...(guard == null ? [] : [
        'redis.call(\'HSET\', KEYS[keyCount + 1], \'state\', \'admitted\', \'assignment\', ARGV[2], \'admittedAtMs\', admissionNowMs)',
      ]),
      'return 1',
    ].join('\n');
    if (restored != null) {
      keys.push(...restored.keys);
      args.push(...restored.args);
    }
    const result = await this.redis.eval(script, keys.length, ...keys, ...args);
    if (restored != null && Number(result) < 0) return false;
    if (Number(result) === -5) throw new BridgeStoreError('ASSIGNMENT_FENCED', 'Managed workspace writer is unavailable');
    if (Number(result) === -4) throw new BridgeStoreError('ASSIGNMENT_FENCED', 'Bridge assignment reservation was revoked before enqueue');
    if (Number(result) === -3) throw new BridgeDrainError();
    if (Number(result) === -1) {
      throw new BridgeStoreError(
        'WORKSPACE_QUARANTINED',
        'Bridge workspace already has incomplete stateful work',
      );
    }
    return Number(result) === 1;
  }

  private async acquireLock(
    workerId: string,
    assignmentId: string,
    incarnationId: string,
    ttlSeconds: number,
    reuseOwned = false,
    guard?: DurableWorkspaceGuard,
  ): Promise<boolean> {
    const script = [
      ...(guard == null ? [] : [
        ...durableAdmissionFence('KEYS[3]', 'KEYS[4]', 'ARGV[5]', 0),
        'if redis.call(\'GET\', KEYS[5]) ~= ARGV[2] then return 0 end',
      ]),
      'if ARGV[4] == \'1\' and redis.call(\'GET\', KEYS[1]) == ARGV[1] and redis.call(\'GET\', KEYS[2]) == ARGV[2] then redis.call(\'PEXPIRE\', KEYS[1], ARGV[3]); redis.call(\'PEXPIRE\', KEYS[2], ARGV[3]); return 1 end',
      'if redis.call(\'EXISTS\', KEYS[1]) == 1 then return 0 end',
      'redis.call(\'SET\', KEYS[1], ARGV[1], \"PX\", ARGV[3])',
      'redis.call(\'SET\', KEYS[2], ARGV[2], \"PX\", ARGV[3])',
      'return 1',
    ].join('\n');
    const keys = [lockKey(workerId), lockIncarnationKey(workerId)];
    if (guard != null) keys.push(guard.key, guard.claimKey, workerIncarnationKey(workerId));
    const result = await this.redis.eval(
      script,
      keys.length,
      ...keys,
      assignmentId,
      incarnationId,
      String(ttlSeconds * 1000),
      reuseOwned ? '1' : '0',
      guard?.token ?? '',
    );
    return Number(result) === 1;
  }

  private async cleanupDispatch(
    workerId: string,
    assignmentId: string,
    assignment: AssignmentOwnership | undefined,
  ): Promise<void> {
    await Promise.all([
      this.cancel(assignmentId, assignment),
      assignment == null
        ? boundedCommand(
            this.releaseLock(workerId, assignmentId),
            this.redisCommandTimeoutMs,
            'Bridge assignment lock release',
          )
        : this.cleanup(assignment),
    ]);
  }

  private async cleanupUnassignedSlot(
    workerId: string,
    incarnationId: string,
    assignmentId: string,
  ): Promise<void> {
    // No stored assignment owns this reservation, so a cancellation outage
    // must not leave the slot and its root busy until TTL expiry.
    const [cleanup, release] = await Promise.allSettled([
      this.cleanupDispatch(workerId, assignmentId, undefined),
      boundedCommand(
        new BridgeWorkspaceSlots(this.redis).release(
          workerId,
          incarnationId,
          assignmentId,
        ),
        this.redisCommandTimeoutMs,
        'Bridge unassigned slot cleanup',
      ),
    ]);
    if (cleanup.status === 'rejected') throw cleanup.reason;
    if (release.status === 'rejected') throw release.reason;
  }

  private async commitPendingWorkspace(
    assignment: StoredAssignment,
    settlement: AnyCodeBridgeSettlement,
    durableKey?: string,
    record?: StoredWorkspaceRequest,
  ): Promise<void> {
    if (assignment.workspaceLeaseSlot !== undefined) {
      const keys = [
        workspaceQuarantineKey(assignment.workerId, assignment.workspaceFence!),
        workspaceFenceReceiptKey(assignment.assignmentId),
      ];
      const args = [assignment.assignmentId, settlement.status];
      const managed = this.managedWriter(assignment);
      const terminal = managed != null && record != null && durableKey != null &&
        durableKey === assignment.durableRequestKey && record.id === assignment.assignmentId &&
        record.workerId === assignment.workerId && record.rawAssignment != null && record.rawOutcome != null &&
        (record.state === 'completed' || record.state === 'failed' || record.state === 'cancelled');
      if (terminal) {
        keys.push(durableKey, settlementKey(assignment.assignmentId));
        args.push(managed.exact, record.state, record.rawAssignment!, record.rawOutcome!, JSON.stringify(settlement));
      }
      const checkpoint = this.checkpointProofEnabled && record?.state === 'completed' &&
        settlement.status === 'fulfilled' && durableKey === assignment.durableRequestKey &&
        durableKey != null && record.rawOutcome != null && record.rawAssignment != null &&
        isCheckpointDigest(record.checkpointSettlementDigest) &&
        record.id === assignment.assignmentId && record.workerId === assignment.workerId &&
        record.request.operation === 'create_worktree' && assignment.worktreeOwnerScope != null &&
        isWorkspaceToolResult(record.request, settlement.result, record.registration.capabilities.workspaceTools)
        ? checkpointTransition(keys, args, await this.readCheckpointContext(assignment, { tenantId: record.tenantId }), {
          kind: 'finalization', key: durableKey, digest: record.checkpointSettlementDigest,
          outcome: record.rawOutcome, assignment: record.rawAssignment,
        })
        : [];
      const committed = Number(
        await boundedCommand(
          this.redis.eval(
            [
              "if redis.call('EXISTS', KEYS[2]) == 0 then return 0 end",
              ...checkpoint,
              ...(terminal ? [
                "if redis.call('HGET', KEYS[2], 'metadata') == ARGV[3] and redis.call('HGET', KEYS[2], 'restoreWriterSettled') == '1' and",
                "  redis.call('HGET', KEYS[3], 'state') == ARGV[4] and redis.call('HGET', KEYS[3], 'assignment') == ARGV[5] and",
                "  redis.call('HGET', KEYS[3], 'outcome') == ARGV[6] and redis.call('GET', KEYS[4]) == ARGV[7] then",
                "  redis.call('HSET', KEYS[2], 'restoreWriterDurable', '1')",
                'end',
              ] : []),
              "redis.call('HSET', KEYS[2], 'resultCommitted', '1')",
              // A worker rejects only work that left the root unchanged, so its fence need not
              // wait for a cleanup acknowledgement that a stopping worker may never deliver.
              // A quarantine receipt has already replaced the fence and is never released here.
              "if (ARGV[2] == 'rejected' or redis.call('HGET', KEYS[2], 'localCleanup') == '1') and redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end",
              'return 1',
            ].join('\n'),
            keys.length,
            ...keys,
            ...args,
          ),
          this.redisCommandTimeoutMs,
          'Bridge native workspace result commit',
        ),
      );
      if (committed !== 1)
        throw new BridgeStoreError(
          'WORKSPACE_QUARANTINED',
          'Native workspace cleanup ownership expired',
        );
      return;
    }
    if (
      assignmentWorkspace(assignment) === undefined ||
      settlement.status !== 'fulfilled'
    ) {
      return;
    }
    const runtimeSessionId = assignmentWorkspace(assignment)!;
    const script = [
      ...(durableKey == null ? [] : [
        'if redis.call(\'EXISTS\', KEYS[2]) == 1 then return 1 end',
      ]),
      "if redis.call('GET', KEYS[1]) == 'quarantined:' .. ARGV[1] and redis.call('EXISTS', KEYS[#KEYS]) == 1 then",
      ...(durableKey == null ? [] : ["  redis.call('SET', KEYS[2], '1', 'PX', 86400000)"]),
      '  return 1',
      'end',
      "if redis.call('GET', KEYS[1]) == ARGV[1] then",
      ...(durableKey == null
        ? ['  return redis.call(\'DEL\', KEYS[1])']
        : [
          '  redis.call(\'DEL\', KEYS[1])',
          '  redis.call(\'SET\', KEYS[2], \'1\', \'PX\', 86400000)',
          '  return 1',
        ]),
      'end',
      'return 0',
    ].join('\n');
    const committed = Number(
      await boundedCommand(
        this.redis.eval(
          script,
          durableKey == null ? 2 : 3,
          workspaceQuarantineKey(assignment.workerId, runtimeSessionId),
          ...(durableKey == null ? [] : [`${durableKey}:committed:${assignment.assignmentId}`]),
          `${assignmentKey(assignment.assignmentId)}:stopped-recovery`,
          assignment.assignmentId,
        ),
        // Once settlement wins, caller cancellation must not prevent its
        // workspace commit. Redis availability still has a bounded budget.
        this.redisCommandTimeoutMs,
        'Bridge workspace commit',
      ),
    );
    if (committed !== 1) {
      throw new BridgeStoreError(
        'WORKSPACE_QUARANTINED',
        'Bridge workspace commit marker was lost before finalization completed',
      );
    }
  }

  private async cleanupWithRetry(
    workerId: string,
    assignmentId: string,
    assignment: AssignmentOwnership | undefined,
  ): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.cleanupDispatch(workerId, assignmentId, assignment);
        return;
      } catch (error) {
        lastError = error;
        await delay(25);
      }
    }
    throw lastError;
  }

  private async cleanup(assignment: AssignmentOwnership): Promise<void> {
    const keys = [
      assignmentKey(assignment.assignmentId),
      queueKey(
        assignment.workerId,
        assignment.incarnationId,
        assignment.workspaceLeaseSlot,
      ),
      leaseClaimKey(
        assignment.workerId,
        assignment.incarnationId,
        assignment.workspaceLeaseSlot,
      ),
      leaseAckKey(
        assignment.workerId,
        assignment.incarnationId,
        assignment.workspaceLeaseSlot,
      ),
      assignmentWorkspace(assignment) === undefined
        ? `${assignmentKey(assignment.assignmentId)}:no-workspace`
        : workspaceQuarantineKey(
            assignment.workerId,
            assignmentWorkspace(assignment)!,
          ),
    ];
    const args = [assignment.assignmentId, assignmentWorkspace(assignment) === undefined ? '0' : '1',
      assignment.workspaceLeaseSlot === undefined ? '0' : '1'];
    const managed = this.managedWriter(assignment);
    if (managed != null) {
      keys.push(managed.receipt);
      args.push(managed.exact);
    }
    const cleanupScript = [
      ...this.unstartedManagedWriter(assignment, keys, args),
      "local queued = redis.call('LREM', KEYS[2], 0, ARGV[1])",
      "local claimed = redis.call('GET', KEYS[3]) == ARGV[1]",
      "local acknowledged = redis.call('GET', KEYS[4]) == ARGV[1]",
      ...(managed == null ? ['local managed = false'] : ["local managed = redis.call('HGET', KEYS[6], 'restoreWriter') == '1'"]),
      'if not managed and ARGV[2] == "1" and (queued > 0 or (claimed and not acknowledged)) and redis.call(\'GET\', KEYS[5]) == ARGV[1] then',
      "  redis.call('DEL', KEYS[5])",
      'end',
      'if claimed and not acknowledged then',
      "  redis.call('DEL', KEYS[3], KEYS[4])",
      'end',
      'if ARGV[3] == "1" and redis.call(\'GET\', KEYS[5]) == ARGV[1] then return -1 end',
      'if queued == 0 and acknowledged and ARGV[2] == "1" and redis.call(\'GET\', KEYS[5]) == ARGV[1] then',
      '  return -1',
      'end',
      // A delayed cleanup can outlive its lock. Never erase the next
      // assignment's claim or acknowledgement when that happens.
      "if claimed then redis.call('DEL', KEYS[3]) end",
      "if acknowledged then redis.call('DEL', KEYS[4]) end",
      ...(managed == null ? [] : [
        "local stored = redis.call('GET', KEYS[1])",
        "if managed and stored and (redis.call('HGET', KEYS[6], 'metadata') ~= ARGV[4] or redis.sha1hex(stored) ~= redis.call('HGET', KEYS[6], 'restoreWriterAssignment')) then return -1 end",
        "local closed = redis.call('DEL', KEYS[1])",
        "if managed and closed == 1 and redis.call('HGET', KEYS[6], 'restoreWriterSettled') == '1' then",
        "  redis.call('HSET', KEYS[6], 'restoreWriterClosed', '1')",
        'end',
        'return closed',
      ]),
      ...(managed == null ? ["return redis.call('DEL', KEYS[1])"] : []),
    ].join('\n');
    const cleanupResult = Number(
      await boundedCommand(
        this.redis.eval(
          cleanupScript,
          keys.length,
          ...keys,
          ...args,
        ),
        this.redisCommandTimeoutMs,
        'Bridge assignment cleanup',
      ),
    );
    if (cleanupResult !== -1) {
      await boundedCommand(
        assignment.workspaceLeaseSlot === undefined
          ? this.releaseLock(assignment.workerId, assignment.assignmentId)
          : new BridgeWorkspaceSlots(this.redis).release(
              assignment.workerId,
              assignment.incarnationId,
              assignment.assignmentId,
            ),
        this.redisCommandTimeoutMs,
        'Bridge assignment lock release',
      );
    }
  }

  private async releaseLock(
    workerId: string,
    assignmentId: string,
    guard?: DurableWorkspaceGuard,
  ): Promise<void> {
    const keys = [lockKey(workerId), lockIncarnationKey(workerId)];
    if (guard != null) keys.push(guard.key, guard.claimKey);
    const script = [
      ...(guard == null ? [] : durableQueuedClaimFence('KEYS[3]', 'KEYS[4]', 'ARGV[2]', 0)),
      'if redis.call(\'GET\', KEYS[1]) == ARGV[1] then',
      '  return redis.call(\'DEL\', KEYS[1], KEYS[2])',
      'end',
      'return 0',
    ].join('\n');
    await this.redis.eval(
      script,
      keys.length,
      ...keys,
      assignmentId,
      guard?.token ?? '',
    );
  }
}
