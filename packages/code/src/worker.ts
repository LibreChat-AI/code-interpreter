import { randomBytes } from 'node:crypto';

import {
  BRIDGE_CANCELLED_WORKSPACE_SETTLEMENT_GRACE_MS,
  BRIDGE_PICTURE_HEADER,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_WORKSPACE_COMMAND_DEFAULT_TIMEOUT_MS,
  BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS,
  BRIDGE_WORKSPACE_COMMAND_SETTLEMENT_RESERVE_MS,
  BridgeProtocolError,
  bridgeWorkerPath,
  isBridgeWorkspaceProgrammaticRequest,
  isValidLinkedWorktreeName,
  isWorkspaceCommandResources,
  isWorkspaceMutationOperation,
  isWorkspaceReadImageRequest,
  isWorkspaceToolResult,
  readBridgeCommandFailure,
  workspaceDetachedCommandKey,
  workspaceIsolationKey,
  workspaceIsolationKeysConflict,
  workspaceIsolationParent,
  WORKSPACE_TOOL_ERROR_CODE_FALLBACKS,
} from './protocol.js';
import { EndpointRuntimeSupervisor } from './runtime.js';
import { signBridgeRequest } from './identity.js';
import { recoverWorkerCredential } from './credential-recovery.js';
import { isWorkspaceToolRequest, WorkspaceToolError } from './workspace.js';
import { commandFailureEvent } from './command-diagnostics.js';
import { pendingMutationReason } from './workspace-guards.js';
import type { CommandFailureEvent } from './command-diagnostics.js';

import type {
  WorkspaceCommandResources,
  WorkspaceCommandResultFeature,
  BridgeAssignment,
  BridgeCommandFailure,
  BridgeLeaseResponse,
  BridgeSandboxRequest,
  BridgeSettlement,
  BridgeSettlementResponse,
  BridgeWorkerCapabilities,
  BridgeWorkerCredentialResponse,
  BridgeWorkerRegistrationResponse,
  BridgeWorkspaceToolOperation,
  BridgeWorkspaceProgrammaticRequest,
  RepositoryInstructionDescriptor,
  WorkspaceToolErrorCode,
} from './protocol.js';
import type { RuntimeLease, RuntimeSupervisor } from './runtime.js';
import type { CommandSecretsKey } from './secrets.js';
import type { CommandSecret } from './secrets-protocol.js';
import type { WorkspaceToolExecutor } from './workspace.js';

export interface BridgeWorkerOptions {
  codeApiUrl: string;
  token?: string;
  identity?: BridgeWorkerIdentity;
  workerId: string;
  /** @deprecated Use runtimeSupervisor for new runtime adapters. */
  sandboxEndpoint?: string;
  runtimeSupervisor?: RuntimeSupervisor;
  capabilities: BridgeWorkerCapabilities;
  workspaceTools?: WorkspaceToolExecutor;
  /** Opens sealed command secrets. Required when `capabilities.workspaceTools.commandSecrets` announces its key. */
  commandSecrets?: CommandSecretsKey;
  instructionDescriptors?: () => Promise<ReadonlyMap<string, readonly RepositoryInstructionDescriptor[]> | undefined>;
  workspaceProgrammatic?: {
    /**
     * True when a WorkspaceToolError without mutation uncertainty proves the
     * selected workspace was not changed.
     */
    mutationFailuresAreAtomic?: true;
    executeProgrammatic(
      workspaceId: string,
      request: BridgeWorkspaceProgrammaticRequest,
      signal?: AbortSignal,
    ): Promise<object>;
  };
  workspaceMutationQuarantine?: WorkspaceMutationQuarantine;
  /** Required per-root durable guards when opting into concurrent workspace leases. */
  workspaceQuarantines?: ReadonlyMap<string, WorkspaceMutationQuarantine>;
  /** Resolve a durable guard for a worker-owned dynamic workspace instance. */
  workspaceQuarantineResolver?: (
    workspaceId: string,
    workspaceInstanceId: string,
  ) =>
    | WorkspaceMutationQuarantine
    | Promise<WorkspaceMutationQuarantine>;
  /** Resolve a durable guard for a linked-worktree lane beneath a registered root. */
  linkedWorktreeQuarantineResolver?: (
    workspaceId: string,
    worktree: string,
  ) =>
    | WorkspaceMutationQuarantine
    | Promise<WorkspaceMutationQuarantine>;
  /** Names of the linked worktrees currently beneath a registered root. */
  linkedWorktreeNames?: (workspaceId: string) => Promise<readonly string[]>;
  leaseWaitMs?: number;
  leaseTransportGraceMs?: number;
  registrationTransportTimeoutMs?: number;
  leaseAckTransportTimeoutMs?: number;
  workspaceCleanupTimeoutMs?: number;
  resetTransportTimeoutMs?: number;
  cancellationPollIntervalMs?: number;
  cancellationTransportTimeoutMs?: number;
  rejectionAckGraceMs?: number;
  reconnectDelayMs?: number;
  reconnectMaxDelayMs?: number;
  reconnectRandom?: () => number;
  credentialRefreshWindowMs?: number;
  credentialRefreshTransportTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  onError?: (error: unknown) => void;
  /** Local-only, allowlisted command failure metadata; never contains request data. */
  onCommandFailure?: (event: CommandFailureEvent) => void | Promise<void>;
  onIdentityChange?: (identity: BridgeWorkerIdentity) => void | Promise<void>;
  /** A lane left with an interrupted mutation and whether Code API reset it; `live` when no restart was needed. */
  onResume?: (event: InterruptedLane & { ageMs: number; reset: boolean; live?: boolean }) => void;
  /** A lane one of its assignments quarantined, before its receipt is delivered. */
  onQuarantine?: (event: {
    workspaceId?: string;
    worktree?: string;
    assignmentId: string;
    error: BridgeWorkspaceQuarantinedError;
  }) => void;
  /** A registration that started this long after the last one: Code API may have expired it in between. */
  onLapse?: (event: { gapMs: number }) => void;
  onRegistered?: (
    registration: BridgeWorkerRegistrationResponse,
  ) => void | Promise<void>;
  /** Called only after registration and required readiness confirmation succeed. */
  onReady?: () => void | Promise<void>;
  incarnationId?: string;
}

export type InterruptedLane = { workspaceId: string; worktree?: string; operation: string; quarantinedAt: string };

type ResumableLane = InterruptedLane & { clear(): Promise<void>; live?: boolean };

export interface WorkspaceMutationQuarantine {
  /**
   * The workspace's markers, when every one records a mutation an earlier incarnation, or an
   * assignment of this one that `released` names, left pending settlement; `clear` removes
   * exactly those. Any other marker returns undefined.
   */
  findInterrupted?(
    released?: (assignmentId: string) => boolean,
  ): Promise<{ operation: string; quarantinedAt: string; clear(): Promise<void> } | undefined>;
  /**
   * `isLive` names assignments still running in this worker. A marker one of them
   * owns is in flight, not left behind, and does not make the workspace unavailable.
   */
  assertAvailable(isLive?: (assignmentId: string) => boolean): Promise<void>;
  hasMarker?(assignmentId: string): Promise<boolean>;
  arm(reason: string, assignmentId?: string): Promise<void>;
  clear(assignmentId?: string): Promise<void>;
  quarantine(
    reason: string,
    cause?: unknown,
    assignmentId?: string,
  ): Promise<void>;
  /**
   * Markers of detached commands, one per assignment and apart from the workspace's
   * own, which an ordinary mutation may hold at the same time. `assertAvailable`
   * covers them too.
   */
  detached?: Pick<WorkspaceMutationQuarantine, 'arm' | 'clear' | 'quarantine'>;
}

export interface BridgeWorkerIdentity {
  privateKey: string;
  credential: string;
  expiresAt: string;
}

const DEFAULT_LEASE_WAIT_MS = 25_000;
const MAX_LEASE_WAIT_MS = 30_000;
const DEFAULT_LEASE_TRANSPORT_GRACE_MS = 5_000;
const DEFAULT_RECONNECT_DELAY_MS = 1_000;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;
const CREDENTIAL_REFRESH_WINDOW_MS = 60_000;
const MAX_PROOF_CLOCK_SKEW_MS = 60_000;
const DEFAULT_REGISTRATION_TTL_MS = 60_000;
const DEFAULT_REGISTRATION_TRANSPORT_TIMEOUT_MS = 10_000;
const DEFAULT_CONTROL_TRANSPORT_TIMEOUT_MS = 10_000;
const DEFAULT_CANCELLATION_POLL_INTERVAL_MS = 500;
const DEFAULT_CANCELLATION_TRANSPORT_TIMEOUT_MS = 2_000;
const CREDENTIAL_REFRESH_SETTLEMENT_GRACE_MS = 1_000;
const MIN_REGISTRATION_HEARTBEAT_MS = 25;
const REGISTRATION_RETRY_DELAY_MS = 100;
/** Consecutive transient heartbeat failures a concurrent run absorbs before stopping every slot. */
const CONCURRENT_HEARTBEAT_RETRIES = 1;
const CREDENTIAL_REFRESH_RETRY_DELAY_MS = 100;
const SETTLEMENT_RETRY_DELAY_MS = 100;
/** What an answer leaves of its read's time, so that the worker can still refuse it. */
const READ_REFUSAL_RESERVE_MS = 5_000;
/** Operations that change nothing. Every other one, also one added later, counts as a change. */
const READ_OPERATIONS: ReadonlySet<BridgeWorkspaceToolOperation> = new Set([
  'read_file',
  'search_text',
  'list_files',
  'preview_edit',
] as const);
const REJECTION_ACK_GRACE_MS = 30_000;
/**
 * Minimum drain wait: the command ceiling, its settlement reserve, and the retry window for an
 * acknowledged rejection. A drain extends past it to cover any leased assignment's own deadline.
 */
export const WORKER_DRAIN_GRACE_MS =
  BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS +
  BRIDGE_WORKSPACE_COMMAND_SETTLEMENT_RESERVE_MS +
  REJECTION_ACK_GRACE_MS;
const MAX_SETTLEMENT_ERROR_LENGTH = 4_096;

export function reconnectDelayMs(
  attempt: number,
  baseDelayMs = DEFAULT_RECONNECT_DELAY_MS,
  maxDelayMs = DEFAULT_RECONNECT_MAX_DELAY_MS,
  random: () => number = Math.random,
): number {
  const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt));
  return Math.floor(cap * (0.5 + Math.min(1, Math.max(0, random())) * 0.5));
}

function normalizedBaseUrl(value: string): string {
  return value.replace(/\/+$/, '');
}

function errorMessage(value: object): string | undefined {
  if ('error' in value && typeof value.error === 'string') return value.error;
  return undefined;
}

async function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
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

function errorCode(value: object): string | undefined {
  if ('code' in value && typeof value.code === 'string') return value.code;
  return undefined;
}

/** Whether Code API answered that it does not want this, rather than that it is away or time is up. */
function isRefusal(error: unknown): boolean {
  return error instanceof BridgeProtocolError && error.code !== 'ASSIGNMENT_EXPIRED' && error.status != null &&
    error.status < 500 && error.status !== 408 && error.status !== 429;
}

function carriesPicture(assignment: BridgeAssignment, settlement: BridgeSettlement): boolean {
  return settlement.status === 'fulfilled' &&
    isWorkspaceToolRequest(assignment.request) &&
    isWorkspaceReadImageRequest(assignment.request);
}

/**
 * Whether Code API may be told that nothing happened when this answer cannot be delivered. The
 * first request in a conversation worktree creates it, also when that is a read. Only an answer
 * proves that this is complete, so a failure there keeps its ordinary deadline.
 */
function mayRefuseLate(assignment: BridgeAssignment, settlement: BridgeSettlement): boolean {
  return assignment.executionKind === 'workspace_tool' &&
    assignment.runtimeSessionId == null &&
    isWorkspaceToolRequest(assignment.request) &&
    READ_OPERATIONS.has(assignment.request.operation) &&
    (settlement.status === 'fulfilled' || assignment.request.workspaceInstanceId == null);
}

/** Edit conflicts can include source excerpts, so disclosure needs read or full-preview access. */
function workspaceCanReadSource(
  capabilities: BridgeWorkerCapabilities['workspaceTools'],
  workspaceId: string,
): boolean {
  const workspace = capabilities?.workspaces.find((entry) => entry.id === workspaceId);
  if (!workspace || !capabilities) return false;
  return (['read_file', 'preview_edit'] as const).some(
    (operation) => capabilities.operations.includes(operation) &&
      (workspace.operations == null || workspace.operations.includes(operation)),
  );
}

function workspaceCapabilitiesMatch(
  advertised: NonNullable<BridgeWorkerCapabilities['workspaceTools']>,
  executor: NonNullable<BridgeWorkerCapabilities['workspaceTools']>,
): boolean {
  return (
    advertised.protocolVersion === executor.protocolVersion &&
    advertised.worktreeOwnerScope === executor.worktreeOwnerScope &&
    advertised.operations.length === executor.operations.length &&
    advertised.operations.every(
      (operation, index) => operation === executor.operations[index],
    ) &&
    advertised.writeFileModes?.length === executor.writeFileModes?.length &&
    (advertised.writeFileModes?.every(
      (mode, index) => mode === executor.writeFileModes?.[index],
    ) ??
      executor.writeFileModes == null) &&
    advertised.editFileModes?.length === executor.editFileModes?.length &&
    (advertised.editFileModes?.every(
      (mode, index) => mode === executor.editFileModes?.[index],
    ) ??
      executor.editFileModes == null) &&
    advertised.editFileFeatures?.length === executor.editFileFeatures?.length &&
    (advertised.editFileFeatures?.every(
      (feature, index) => feature === executor.editFileFeatures?.[index],
    ) ??
      executor.editFileFeatures == null) &&
    advertised.readFileFeatures?.length === executor.readFileFeatures?.length &&
    (advertised.readFileFeatures?.every(
      (feature, index) => feature === executor.readFileFeatures?.[index],
    ) ??
      executor.readFileFeatures == null) &&
    advertised.listFileFeatures?.length === executor.listFileFeatures?.length &&
    (advertised.listFileFeatures?.every(
      (feature, index) => feature === executor.listFileFeatures?.[index],
    ) ??
      executor.listFileFeatures == null) &&
    advertised.commandResultFeatures?.length === executor.commandResultFeatures?.length &&
    (advertised.commandResultFeatures?.every(
      (feature, index) => feature === executor.commandResultFeatures?.[index],
    ) ??
      executor.commandResultFeatures == null) &&
    advertised.commandFeatures?.length === executor.commandFeatures?.length &&
    (advertised.commandFeatures?.every(
      (feature, index) => feature === executor.commandFeatures?.[index],
    ) ??
      executor.commandFeatures == null) &&
    advertised.commandSecrets?.publicKey === executor.commandSecrets?.publicKey &&
    advertised.programmaticLanguages?.length ===
      executor.programmaticLanguages?.length &&
    (advertised.programmaticLanguages?.every(
      (language, index) => language === executor.programmaticLanguages?.[index],
    ) ??
      executor.programmaticLanguages == null) &&
    advertised.workspaces.length === executor.workspaces.length &&
    advertised.workspaces.every(
      (workspace, index) =>
        workspace.id === executor.workspaces[index]?.id &&
        workspace.name === executor.workspaces[index]?.name &&
        workspace.environment?.fingerprint === executor.workspaces[index]?.environment?.fingerprint &&
        workspace.environment?.repo === executor.workspaces[index]?.environment?.repo &&
        workspace.environment?.ref === executor.workspaces[index]?.environment?.ref &&
        workspace.environment?.actions.length === executor.workspaces[index]?.environment?.actions.length &&
        (workspace.environment?.actions.every(
          (action, actionIndex) => action === executor.workspaces[index]?.environment?.actions[actionIndex],
        ) ?? executor.workspaces[index]?.environment == null) &&
        workspace.operations?.length ===
          executor.workspaces[index]?.operations?.length &&
        (workspace.operations?.every(
          (operation, operationIndex) =>
            operation ===
            executor.workspaces[index]?.operations?.[operationIndex],
        ) ??
          executor.workspaces[index]?.operations == null) &&
        workspace.workspaceInstances?.length ===
          executor.workspaces[index]?.workspaceInstances?.length &&
        (workspace.workspaceInstances?.every(
          (instanceType, instanceIndex) =>
            instanceType ===
            executor.workspaces[index]?.workspaceInstances?.[instanceIndex],
        ) ?? executor.workspaces[index]?.workspaceInstances == null) &&
        workspace.workspaceScopes?.length ===
          executor.workspaces[index]?.workspaceScopes?.length &&
        (workspace.workspaceScopes?.every(
          (scope, scopeIndex) =>
            scope === executor.workspaces[index]?.workspaceScopes?.[scopeIndex],
        ) ?? executor.workspaces[index]?.workspaceScopes == null),
    )
  );
}

function registrationCompatibleCapabilities(
  capabilities: BridgeWorkerCapabilities,
): BridgeWorkerCapabilities {
  const workspaceTools = capabilities.workspaceTools;
  if (
    workspaceTools == null ||
    (workspaceTools.readFileFeatures == null &&
      workspaceTools.operations.every(
      (operation) => operation === 'read_file' || operation === 'search_text',
    ) &&
      workspaceTools.workspaces.every(
        (workspace) =>
          workspace.operations == null &&
          workspace.workspaceInstances == null &&
          workspace.workspaceScopes == null,
      ))
  ) {
    return capabilities;
  }
  const operations = workspaceTools.operations.filter(
    (operation) => operation === 'read_file' || operation === 'search_text',
  );
  if (operations.length === 0) {
    const { workspaceTools: _workspaceTools, ...compatible } = capabilities;
    return compatible;
  }
  const workspaces = workspaceTools.workspaces.flatMap((workspace) => {
    if (
      workspace.operations != null &&
      !operations.every((operation) =>
        workspace.operations?.includes(operation),
      )
    ) {
      return [];
    }
    const {
      operations: _operations,
      workspaceInstances: _workspaceInstances,
      workspaceScopes: _workspaceScopes,
      ...compatibleWorkspace
    } = workspace;
    return [{ ...compatibleWorkspace, ...(workspace.environment ? {
      environment: { ...workspace.environment, actions: [] },
    } : {}) }];
  });
  if (workspaces.length === 0) {
    const { workspaceTools: _workspaceTools, ...compatible } = capabilities;
    return compatible;
  }
  const {
    writeFileModes: _writeFileModes,
    editFileModes: _editFileModes,
    editFileFeatures: _editFileFeatures,
    readFileFeatures: _readFileFeatures,
    listFileFeatures: _listFileFeatures,
    commandResultFeatures: _commandResultFeatures,
    commandFeatures: _commandFeatures,
    commandSecrets: _commandSecrets,
    programmaticLanguages: _programmaticLanguages,
    worktreeOwnerScope: _worktreeOwnerScope,
    ...compatibleWorkspaceTools
  } = workspaceTools;
  return {
    ...capabilities,
    workspaceTools: {
      ...compatibleWorkspaceTools,
      operations,
      workspaces,
    },
  };
}

function supportedWorkspaceCapabilities(
  registration: BridgeWorkerRegistrationResponse,
  capabilities: BridgeWorkerCapabilities,
): BridgeWorkerCapabilities | undefined {
  const desired = capabilities.workspaceTools;
  const supported = registration.supportedWorkspaceToolOperations;
  if (desired == null || !Array.isArray(supported)) return undefined;
  let operations = desired.operations.filter((operation) =>
    supported.includes(operation),
  );
  if (operations.length === 0) return undefined;
  let writeFileModes: typeof desired.writeFileModes;
  if (operations.includes('write_file')) {
    const desiredModes = desired.writeFileModes ?? ['replace'];
    const serverModes = registration.supportedWorkspaceWriteFileModes ?? [
      'replace',
    ];
    const commonModes = desiredModes.filter((mode) =>
      serverModes.includes(mode),
    );
    if (commonModes.length === 0) {
      operations = operations.filter((operation) => operation !== 'write_file');
    } else if (registration.supportedWorkspaceWriteFileModes != null) {
      writeFileModes = commonModes;
    }
  }
  const editOperations = new Set<BridgeWorkspaceToolOperation>([
    'preview_edit',
    'edit_file',
  ]);
  let editFileModes: typeof desired.editFileModes;
  if (operations.some((operation) => editOperations.has(operation))) {
    const desiredModes = desired.editFileModes ?? ['single'];
    const serverModes = registration.supportedWorkspaceEditFileModes ?? [
      'single',
    ];
    const commonModes = desiredModes.filter((mode) =>
      serverModes.includes(mode),
    );
    if (commonModes.length === 0) {
      operations = operations.filter(
        (operation) => !editOperations.has(operation),
      );
    } else if (registration.supportedWorkspaceEditFileModes != null) {
      editFileModes = commonModes;
    }
  }
  if (operations.length === 0) return undefined;
  const supportsEditRequests = operations.some((operation) =>
    editOperations.has(operation),
  );
  const workspaces = desired.workspaces.flatMap((workspace) => {
    const workspaceOperations = (workspace.operations ?? operations).filter((operation) =>
      operations.includes(operation),
    );
    return workspaceOperations.length === 0
      ? []
      : [{ ...workspace,
          ...(workspace.workspaceInstances != null &&
          registration.supportedWorkspaceInstanceTypes?.includes(
            'git_worktree',
          )
            ? { workspaceInstances: workspace.workspaceInstances }
            : { workspaceInstances: undefined }),
          ...(workspace.workspaceScopes != null &&
          registration.supportedWorkspaceScopes?.includes('git_linked_worktree')
            ? { workspaceScopes: workspace.workspaceScopes }
            : { workspaceScopes: undefined }),
          ...(workspace.operations ? { operations: workspaceOperations } : {}),
          ...(workspace.environment && !workspaceOperations.includes('execute_command') ? {
            environment: { ...workspace.environment, actions: [] },
          } : {}),
        }];
  });
  if (workspaces.length === 0) return undefined;
  const editFileFeatures = desired.editFileFeatures?.filter((feature) =>
    registration.supportedWorkspaceEditFileFeatures?.includes(feature) &&
    (feature !== 'expected_base_sha256' || operations.includes('edit_file')),
  );
  const readFileFeatures = desired.readFileFeatures?.filter((feature) =>
    registration.supportedWorkspaceReadFileFeatures?.includes(feature),
  );
  const listFileFeatures = desired.listFileFeatures?.filter((feature) =>
    registration.supportedWorkspaceListFileFeatures?.includes(feature),
  );
  const commandResultFeatures = desired.commandResultFeatures?.filter((feature) =>
    registration.supportedWorkspaceCommandResultFeatures?.includes(feature),
  );
  const commandFeatures = desired.commandFeatures?.filter((feature) =>
    registration.supportedWorkspaceCommandFeatures?.includes(feature),
  );
  const commandSecrets = registration.supportedWorkspaceCommandSecrets === true && operations.includes('execute_command')
    ? desired.commandSecrets
    : undefined;
  const programmaticLanguages = desired.programmaticLanguages?.filter(
    (language) =>
      registration.supportedWorkspaceProgrammaticLanguages?.includes(language),
  );
  const supportsWorktreeOwnerScope = desired.worktreeOwnerScope === true &&
    registration.supportedWorktreeOwnerScope === true &&
    workspaces.some((workspace) => workspace.workspaceScopes?.includes('git_linked_worktree') &&
      workspace.operations?.includes('create_worktree'));
  const {
    writeFileModes: _writeFileModes,
    editFileModes: _editFileModes,
    editFileFeatures: _editFileFeatures,
    readFileFeatures: _readFileFeatures,
    listFileFeatures: _listFileFeatures,
    commandResultFeatures: _commandResultFeatures,
    commandFeatures: _commandFeatures,
    commandSecrets: _commandSecrets,
    programmaticLanguages: _programmaticLanguages,
    worktreeOwnerScope: _worktreeOwnerScope,
    ...compatibleDesired
  } = desired;
  return {
    ...capabilities,
    workspaceTools: {
      ...compatibleDesired,
      operations,
      workspaces,
      ...(supportsWorktreeOwnerScope ? { worktreeOwnerScope: true } : {}),
      ...(commandSecrets ? { commandSecrets } : {}),
      ...(operations.includes('write_file') && writeFileModes?.length
        ? { writeFileModes }
        : {}),
      ...(supportsEditRequests && editFileModes?.length
        ? { editFileModes }
        : {}),
      ...(supportsEditRequests && editFileFeatures?.length
        ? { editFileFeatures }
        : {}),
      ...(operations.includes('read_file') && readFileFeatures?.length
        ? { readFileFeatures }
        : {}),
      ...(operations.includes('list_files') && listFileFeatures?.length
        ? { listFileFeatures }
        : {}),
      ...(operations.includes('execute_command') && commandResultFeatures?.length
        ? { commandResultFeatures }
        : {}),
      ...(operations.includes('execute_command') && commandFeatures?.length
        ? { commandFeatures }
        : {}),
      ...(operations.includes('execute_command') &&
      programmaticLanguages?.length
        ? { programmaticLanguages }
        : {}),
    },
  };
}

export class BridgeWorkspaceQuarantinedError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown,
    /** Only an acknowledgement to Code API failed: the assignment left no durable marker behind. */
    public readonly acknowledgementOnly = false,
  ) {
    super(message);
    this.name = 'BridgeWorkspaceQuarantinedError';
  }
}

export class BridgeWorker {
  private readonly fetchImpl: typeof fetch;
  private readonly codeApiUrl: string;
  private readonly runtimeSupervisor: RuntimeSupervisor;
  private readonly incarnationId: string;
  private readonly compatibleCapabilities: BridgeWorkerCapabilities;
  private registrationCapabilities: BridgeWorkerCapabilities;
  private activeCapabilities: BridgeWorkerCapabilities;
  private instructionMetadataSupported = true;
  /** Added error codes the current Code API registration accepts in settlements. */
  private settlementErrorCodes: ReadonlySet<WorkspaceToolErrorCode> = new Set();
  /** Whether the registration that is actually active advertised this command result feature. */
  commandResultFeatureActive(feature: WorkspaceCommandResultFeature): boolean {
    return this.activeCapabilities.workspaceTools?.commandResultFeatures?.includes(feature) === true;
  }

  private registrationTtlMs = DEFAULT_REGISTRATION_TTL_MS;
  private lastRegisteredAtMs = 0;
  private maintenanceOnly = false;
  private mutationGuardArmed = false;
  private readonly quarantinedWorkspaces = new Set<string>();
  /** Lanes found at startup with only interrupted mutations, awaiting their Code API reset. */
  private found?: ResumableLane[];
  /** Reset lanes whose next call gets the notice; their markers stay until it is accepted. */
  private readonly interrupted = new Map<string, ResumableLane & { delivering?: Promise<void> }>();
  /** Lane quarantine receipts a stopped run could not deliver, by assignment ID. */
  private readonly undeliveredQuarantineReceipts = new Map<string, BridgeAssignment>();
  /** Armed assignments whose processes provably exited, until their markers clear. */
  private readonly exited = new Set<string>();
  /** Armed assignments whose settlement was not confirmed; Code API may offer them again. */
  private readonly unconfirmed = new Set<string>();
  /** Exited assignments Code API settled through an accepted quarantine receipt, with their lane key, until their markers clear. */
  private readonly released = new Map<string, string>();
  /** Lanes with an accepted quarantine receipt, resumed once no assignment runs. */
  private readonly resumable = new Map<string, { workspaceId: string; worktree?: string }>();
  private resuming?: Promise<void>;
  private readonly activeWorkspaceAssignments = new Map<
    string,
    { id: string; done: Promise<void> }
  >();
  private readonly activeAssignmentIds = new Set<string>();
  /** Local deadline of each executing assignment, by assignment ID. */
  private readonly leasedDeadlines = new Map<string, number>();
  private readonly isLiveAssignment = (assignmentId: string): boolean =>
    this.activeAssignmentIds.has(assignmentId);
  private readonly armedWorkspaces = new Set<string>();
  private negotiatedWorkspaceSlots = 1;
  private concurrentRunning = false;
  private registrationInFlight?: Promise<BridgeWorkerRegistrationResponse>;
  private credentialInFlight?: {
    promise: Promise<void>;
    controller: AbortController;
    waiters: number;
  };
  private serverClockOffsetMs = MAX_PROOF_CLOCK_SKEW_MS;

  constructor(private readonly options: BridgeWorkerOptions) {
    const requestedSlots = options.capabilities.workspaceLeaseSlots;
    if (
      requestedSlots !== undefined &&
      (!Number.isSafeInteger(requestedSlots) ||
        requestedSlots < 1 ||
        requestedSlots > 8)
    ) {
      throw new BridgeProtocolError(
        'Workspace lease slots must be an integer from 1 to 8',
      );
    }
    if (!options.token && !options.identity) {
      throw new BridgeProtocolError(
        'Bridge worker requires a static token or paired identity',
      );
    }
    if (options.runtimeSupervisor != null && options.sandboxEndpoint != null) {
      throw new BridgeProtocolError(
        'Bridge worker accepts either a runtime supervisor or sandbox endpoint, not both',
      );
    }
    if (options.runtimeSupervisor == null && !options.sandboxEndpoint?.trim()) {
      throw new BridgeProtocolError(
        'Bridge worker requires a runtime supervisor',
      );
    }
    if (
      (options.workspaceTools == null) !==
        (options.capabilities.workspaceTools == null) ||
      (options.workspaceTools != null &&
        options.capabilities.workspaceTools != null &&
        !workspaceCapabilitiesMatch(
          options.capabilities.workspaceTools,
          options.workspaceTools.capabilities,
        ))
    ) {
      throw new BridgeProtocolError(
        'Workspace tool capabilities require a matching executor',
      );
    }
    if (options.commandSecrets?.publicKey !== options.capabilities.workspaceTools?.commandSecrets?.publicKey) {
      throw new BridgeProtocolError(
        'Command secrets capability requires the matching key',
      );
    }
    if (
      (options.workspaceProgrammatic != null) !==
      (options.capabilities.workspaceTools?.programmaticLanguages?.includes(
        'bash',
      ) ===
        true)
    ) {
      throw new BridgeProtocolError(
        'Workspace programmatic capability requires a matching executor',
      );
    }
    if (
      options.capabilities.workspaceTools?.operations.some(
        isWorkspaceMutationOperation,
      ) === true &&
      options.workspaceMutationQuarantine == null &&
      options.workspaceQuarantines == null &&
      options.workspaceQuarantineResolver == null &&
      options.linkedWorktreeQuarantineResolver == null
    ) {
      throw new BridgeProtocolError(
        'Workspace mutation capabilities require durable quarantine storage',
      );
    }
    if (
      options.capabilities.workspaceTools?.workspaces.some(
        (root) => (root.workspaceInstances?.length ?? 0) > 0,
      ) &&
      options.workspaceQuarantineResolver == null
    ) {
      throw new BridgeProtocolError(
        'Workspace instance capabilities require a durable quarantine resolver',
      );
    }
    if (
      options.capabilities.workspaceTools?.workspaces.some(
        (root) => (root.workspaceScopes?.length ?? 0) > 0,
      ) &&
      (options.linkedWorktreeQuarantineResolver == null ||
        (options.capabilities.workspaceLeaseSlots ?? 1) < 2)
    ) {
      throw new BridgeProtocolError(
        'Linked worktree lanes require a durable quarantine resolver and at least two lease slots',
      );
    }
    if (
      options.capabilities.workspaceTools?.commandFeatures?.includes('detached') === true &&
      (options.capabilities.workspaceLeaseSlots ?? 1) < 2
    ) {
      throw new BridgeProtocolError(
        'Detached commands require at least two lease slots',
      );
    }
    if ((options.capabilities.workspaceLeaseSlots ?? 1) > 1) {
      if (
        options.capabilities.requiresReadyConfirmation !== true ||
        options.workspaceQuarantines == null ||
        options.capabilities.workspaceTools?.workspaces.some(
          (root) => !options.workspaceQuarantines!.has(root.id),
        ) !== false
      ) {
        throw new BridgeProtocolError(
          'Concurrent workspaces require per-root durable guards and readiness confirmation',
        );
      }
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.codeApiUrl = normalizedBaseUrl(options.codeApiUrl);
    this.runtimeSupervisor =
      options.runtimeSupervisor ??
      new EndpointRuntimeSupervisor({
        endpoint: options.sandboxEndpoint ?? '',
        statefulWorkspace: options.capabilities.statefulWorkspace,
      });
    this.incarnationId =
      options.incarnationId ?? randomBytes(18).toString('base64url');
    this.compatibleCapabilities = registrationCompatibleCapabilities(
      options.capabilities,
    );
    this.registrationCapabilities = this.compatibleCapabilities;
    this.activeCapabilities = options.capabilities;
  }

  async register(
    signal?: AbortSignal,
  ): Promise<BridgeWorkerRegistrationResponse> {
    return await this.registerWithPolicy(signal, false);
  }

  async registerForMaintenance(
    signal?: AbortSignal,
  ): Promise<BridgeWorkerRegistrationResponse> {
    if (
      this.lastRegisteredAtMs !== 0 ||
      this.registrationInFlight != null ||
      this.concurrentRunning
    ) {
      throw new BridgeProtocolError(
        'Maintenance registration requires a fresh worker',
      );
    }
    this.maintenanceOnly = true;
    return this.register(signal);
  }

  private async registerWithPolicy(
    signal: AbortSignal | undefined,
    allowActiveMutation: boolean,
  ): Promise<BridgeWorkerRegistrationResponse> {
    if (this.registrationInFlight) return await this.registrationInFlight;
    const pending = this.registerOwned(signal, allowActiveMutation);
    this.registrationInFlight = pending;
    try {
      return await pending;
    } finally {
      this.registrationInFlight = undefined;
    }
  }

  private async registerOwned(
    signal: AbortSignal | undefined,
    allowActiveMutation: boolean,
  ): Promise<BridgeWorkerRegistrationResponse> {
    if (!allowActiveMutation) {
      try {
        await this.options.workspaceMutationQuarantine?.assertAvailable();
        if (
          !this.maintenanceOnly &&
          (this.options.capabilities.workspaceLeaseSlots ?? 1) === 1
        ) {
          for (const [id, guard] of this.options.workspaceQuarantines ?? [])
            if (!this.interrupted.has(id) && this.found?.some((lane) => lane.worktree == null && lane.workspaceId === id) !== true)
              await guard.assertAvailable();
        }
      } catch (error) {
        if (
          error instanceof BridgeProtocolError &&
          error.code === 'WORKER_QUARANTINED'
        ) {
          throw error;
        }
        throw new BridgeProtocolError(
          'Workspace mutation quarantine state could not be verified' +
            (error instanceof BridgeProtocolError ? `: ${error.message}` : ''),
          undefined,
          'WORKER_QUARANTINED',
        );
      }
    }
    const registrationController = new AbortController();
    const abortRegistration = (): void => registrationController.abort();
    if (signal?.aborted) {
      abortRegistration();
    } else {
      signal?.addEventListener('abort', abortRegistration, {
        once: true,
      });
    }
    const timeoutMs = Math.min(
      Math.max(1, this.registrationTtlMs - 1),
      Math.max(
        1,
        this.options.registrationTransportTimeoutMs ??
          DEFAULT_REGISTRATION_TRANSPORT_TIMEOUT_MS,
      ),
    );
    const timeout = setTimeout(abortRegistration, timeoutMs);
    const registrationStartedAtMs = Date.now();
    let registration: BridgeWorkerRegistrationResponse;
    try {
      const instructions = this.instructionMetadataSupported ? await this.options.instructionDescriptors?.() : undefined;
      let includeInstructions = this.instructionMetadataSupported;
      const register = (capabilities: BridgeWorkerCapabilities) =>
        this.request<BridgeWorkerRegistrationResponse>(
          `${this.codeApiUrl}/bridge/workers/register`,
          {
            protocolVersion: BRIDGE_PROTOCOL_VERSION,
            workerId: this.options.workerId,
            incarnationId: this.incarnationId,
            capabilities: this.maintenanceOnly
              ? {
                  ...capabilities,
                  requiresReadyConfirmation: true,
                }
              : includeInstructions && instructions && capabilities.workspaceTools ? {
                  ...capabilities,
                  workspaceTools: { ...capabilities.workspaceTools,
                    workspaces: capabilities.workspaceTools.workspaces.map(workspace => ({ ...workspace,
                      ...((workspace.operations ?? capabilities.workspaceTools!.operations).includes('read_file')
                        ? { instructions: [...(instructions.get(workspace.id) ?? [])] } : {}),
                    })),
                  },
                } : capabilities,
          },
          registrationController.signal,
        );
      try {
        try {
          registration = await register(this.registrationCapabilities);
        } catch (error) {
          if (!(instructions && error instanceof BridgeProtocolError && error.status === 400)) {
            throw error;
          }
          includeInstructions = false;
          this.instructionMetadataSupported = false;
          registration = await register(this.registrationCapabilities);
        }
      } catch (error) {
        if (
          !(error instanceof BridgeProtocolError) ||
          error.status !== 400 ||
          this.registrationCapabilities === this.compatibleCapabilities
        ) {
          throw error;
        }
        this.registrationCapabilities = this.compatibleCapabilities;
        registration = await register(this.registrationCapabilities);
      }
      const supportedCapabilities = supportedWorkspaceCapabilities(
        registration,
        this.options.capabilities,
      );
      if (
        supportedCapabilities?.workspaceTools != null &&
        (this.registrationCapabilities.workspaceTools == null ||
          !workspaceCapabilitiesMatch(
            this.registrationCapabilities.workspaceTools,
            supportedCapabilities.workspaceTools,
          ))
      ) {
        this.registrationCapabilities = supportedCapabilities;
        try {
          registration = await register(this.registrationCapabilities);
        } catch (error) {
          this.registrationCapabilities = this.compatibleCapabilities;
          if (signal?.aborted) throw error;
        }
      }
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abortRegistration);
    }
    if (registration.incarnationId !== this.incarnationId) {
      throw new BridgeProtocolError(
        'Code API registered a different worker incarnation',
      );
    }
    const slots = registration.workspaceLeaseSlots ?? 1;
    if (
      !Number.isSafeInteger(slots) ||
      slots < 1 ||
      slots > (this.options.capabilities.workspaceLeaseSlots ?? 1) ||
      slots > 8 ||
      (this.concurrentRunning && slots !== this.negotiatedWorkspaceSlots)
    ) {
      throw new BridgeProtocolError(
        'Code API workspace slot negotiation changed or exceeded local policy',
        undefined,
        'WORKER_FENCED',
      );
    }
    this.negotiatedWorkspaceSlots = slots;
    if (
      !this.maintenanceOnly &&
      !allowActiveMutation &&
      slots === 1 &&
      (this.options.capabilities.workspaceLeaseSlots ?? 1) > 1
    ) {
      try {
        for (const guard of this.options.workspaceQuarantines?.values() ?? [])
          await guard.assertAvailable();
      } catch {
        throw new BridgeProtocolError(
          'Serial workspace quarantine state could not be verified',
          undefined,
          'WORKER_QUARANTINED',
        );
      }
    }
    const registeredAtMs = Date.parse(registration.registeredAt);
    if (Number.isFinite(registeredAtMs)) {
      this.serverClockOffsetMs = registeredAtMs - registrationStartedAtMs;
    }
    const previousTtlMs = this.registrationTtlMs;
    this.registrationTtlMs = registration.leaseTtlMs;
    this.activeCapabilities = this.registrationCapabilities;
    this.settlementErrorCodes = new Set(
      Array.isArray(registration.supportedWorkspaceToolErrorCodes)
        ? registration.supportedWorkspaceToolErrorCodes
        : [],
    );
    await this.options.onRegistered?.(registration);
    if (
      !this.maintenanceOnly &&
      this.options.capabilities.requiresReadyConfirmation === true
    ) {
      await this.confirmReady(registration, signal);
    }
    const gapMs = registrationStartedAtMs - this.lastRegisteredAtMs;
    if (this.lastRegisteredAtMs > 0 && gapMs >= previousTtlMs) this.options.onLapse?.({ gapMs });
    this.lastRegisteredAtMs = registrationStartedAtMs;
    if (!this.maintenanceOnly) await this.options.onReady?.();
    return registration;
  }

  private async confirmReady(
    registration: BridgeWorkerRegistrationResponse,
    signal?: AbortSignal,
  ): Promise<void> {
    const registrationGeneration = registration.registrationGeneration;
    if (
      !Number.isSafeInteger(registrationGeneration) ||
      (registrationGeneration ?? 0) < 1
    ) {
      throw new BridgeProtocolError(
        'Code API does not support explicit worker readiness confirmation',
      );
    }
    const ready = await this.timedRequest<{ ready?: boolean }>(
      `${this.codeApiUrl}${bridgeWorkerPath(this.options.workerId)}/ready`,
      {
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        incarnationId: this.incarnationId,
        registrationGeneration,
      },
      Math.max(
        1,
        this.options.registrationTransportTimeoutMs ??
          DEFAULT_REGISTRATION_TRANSPORT_TIMEOUT_MS,
      ),
      signal,
    );
    if (ready.ready !== true) {
      throw new BridgeProtocolError('Code API did not confirm worker readiness');
    }
  }

  async resetWorkspace(
    runtimeSessionId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (runtimeSessionId.trim().length === 0) {
      throw new BridgeProtocolError('Runtime session ID is required');
    }
    await this.runtimeSupervisor.reset(runtimeSessionId, signal);
    await this.timedRequest(
      `${this.codeApiUrl}${bridgeWorkerPath(
        this.options.workerId,
      )}/workspaces/reset`,
      {
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        incarnationId: this.incarnationId,
        runtimeSessionId,
        confirmDiscarded: true,
      },
      Math.max(
        1,
        this.options.resetTransportTimeoutMs ??
          DEFAULT_CONTROL_TRANSPORT_TIMEOUT_MS,
      ),
      signal,
    );
  }

  /** Once per worker, before registration: lanes whose only markers are interrupted mutations. */
  private async findInterrupted(): Promise<void> {
    if (this.found != null) return;
    this.found = [];
    for (const root of this.options.capabilities.workspaceTools?.workspaces ?? []) {
      const lanes = root.workspaceScopes?.includes('git_linked_worktree') === true
        ? ((await this.options.linkedWorktreeNames?.(root.id).catch(() => [])) ?? [])
        : [];
      for (const worktree of [undefined, ...lanes]) {
        try {
          const guard = worktree == null
            ? this.options.workspaceQuarantines?.get(root.id)
            : await this.options.linkedWorktreeQuarantineResolver?.(root.id, worktree);
          const found = await guard?.findInterrupted?.();
          if (found) this.found.push({ workspaceId: root.id, worktree, ...found });
        } catch (error) {
          this.options.onError?.(error);
        }
      }
    }
  }

  /** Removes each found lane's Code API fence before any lease, as the operator's reset does. */
  private async resetFound(signal?: AbortSignal): Promise<void> {
    for (const lane of this.found?.splice(0) ?? []) {
      let reset = false;
      for (let attempt = 0; attempt < 3 && !reset && !signal?.aborted; attempt++) {
        try {
          if (attempt > 0)
            await abortableDelay(this.options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS, signal);
          await this.resetNativeWorkspace(lane.workspaceId, signal, undefined, lane.worktree, true);
          reset = true;
        } catch (error) {
          this.options.onError?.(error);
        }
      }
      // Fail closed: without a reset the markers and the fence keep the lane quarantined.
      if (reset) this.interrupted.set(workspaceIsolationKey(lane.workspaceId, undefined, lane.worktree), lane);
      this.options.onResume?.({ ...lane, ageMs: Date.now() - Date.parse(lane.quarantinedAt), reset });
    }
  }

  /** A call conflicting with a resumed lane (itself, parent or child) takes its notice; one at a time. */
  private async claimInterruption(key: string): Promise<[string, () => void] | undefined> {
    for (;;) {
      const entry = [...this.interrupted].find(([lane]) => workspaceIsolationKeysConflict(lane, key));
      if (entry == null) return undefined;
      const [found, lane] = entry;
      if (lane.delivering != null) { await lane.delivering; continue; }
      let done!: () => void;
      lane.delivering = new Promise<void>((resolve) => { done = resolve; });
      return [found, () => { lane.delivering = undefined; done(); }];
    }
  }

  /** Rejects the call with the notice and, once Code API accepts it, clears the lane's markers. */
  private async deliverInterruption(assignment: BridgeAssignment, key: string): Promise<void> {
    const lane = this.interrupted.get(key)!;
    let accepted = true;
    try {
      await this.rejectUnexecutedAssignment(
        assignment,
        `${lane.operation} was interrupted at ${lane.quarantinedAt} ${lane.live ? 'before its result was confirmed' : 'when the worker restarted'}. The workspace may hold partial changes. Check it (for example git status) before continuing, and don't repeat the command blindly.`,
        'WORKSPACE_INTERRUPTED',
      );
    } catch (error) {
      // Only a failed cleanup receipt follows an accepted settlement; anything else re-sends it.
      accepted = error instanceof BridgeWorkspaceQuarantinedError;
      if (!accepted) return this.options.onError?.(error);
      throw error;
    } finally {
      if (accepted) {
        this.interrupted.delete(key);
        // A release proof lasts exactly as long as the marker it releases.
        await lane.clear().then(() => this.forgetReleased(key), (error) => this.options.onError?.(error));
      }
    }
  }

  /**
   * Resumes a lane quarantined during this run through the startup path: once no assignment
   * runs (the reset requires it) and only when every marker is one `findInterrupted` releases.
   */
  private resumeIdle(signal: AbortSignal): void {
    if (this.resuming != null || this.resumable.size === 0 || this.activeWorkspaceAssignments.size > 0) return;
    this.resuming = (async () => {
      for (const [key, lane] of this.resumable) {
        let found: Awaited<ReturnType<NonNullable<WorkspaceMutationQuarantine['findInterrupted']>>>;
        try {
          const guard = lane.worktree == null
            ? this.options.workspaceQuarantines?.get(lane.workspaceId)
            : await this.options.linkedWorktreeQuarantineResolver?.(lane.workspaceId, lane.worktree);
          found = await guard?.findInterrupted?.((id) => this.released.get(id) === key);
        } catch (error) {
          this.options.onError?.(error);
        }
        // Any other marker, none, or an unreadable one keeps the lane quarantined until a restart, an operator, or
        // another accepted receipt (a marker whose receipt is still pending) makes it resumable again.
        if (found == null) {
          // A receipt accepted during the scan queued a new entry for the lane: it stays for the next idle check.
          if (this.resumable.get(key) === lane) this.resumable.delete(key);
          continue;
        }
        let done!: () => void;
        // Closed until the reset settles: a call that conflicts with the lane waits for its notice.
        const entry: ResumableLane & { delivering?: Promise<void> } = {
          ...lane, ...found, live: true, delivering: new Promise<void>((resolve) => { done = resolve; }),
        };
        this.interrupted.set(key, entry);
        try {
          await this.resetNativeWorkspace(lane.workspaceId, signal, undefined, lane.worktree, true);
          if (this.resumable.get(key) === lane) this.resumable.delete(key);
          const ageMs = Date.now() - Date.parse(found.quarantinedAt);
          this.options.onResume?.({ ...lane, operation: found.operation, quarantinedAt: found.quarantinedAt, ageMs, reset: true, live: true });
        } catch (error) {
          // Busy or unreachable: markers and fence stay, and a later idle lease cycle retries.
          this.interrupted.delete(key);
          this.options.onError?.(error);
        } finally {
          entry.delivering = undefined;
          done();
        }
      }
    })().catch((error) => this.options.onError?.(error)).finally(() => {
      this.resuming = undefined;
    });
  }

  private forgetReleased(key: string): void {
    for (const [id, owner] of this.released) if (owner === key) this.released.delete(id);
  }

  /**
   * True after a refusal that a registration lapsed since the request was sent (a host stall
   * past its TTL) explains, once the worker is registered again: ask once more, and that answer
   * is final. An older Code API reads a lapsed registration as a replaced worker.
   */
  private async renewedAfterLapse(sentAtRegistrationMs: number, signal?: AbortSignal): Promise<boolean> {
    if (sentAtRegistrationMs === 0 || Date.now() - sentAtRegistrationMs < this.registrationTtlMs) return false;
    try {
      if (this.lastRegisteredAtMs <= sentAtRegistrationMs) await this.registerWithPolicy(signal, true);
      return true;
    } catch (error) {
      this.options.onError?.(error);
      return false;
    }
  }

  /** `verified`: the caller has classified every local marker as releasable and keeps them. */
  async resetNativeWorkspace(
    workspaceId: string,
    signal?: AbortSignal,
    workspaceInstanceId?: string,
    worktree?: string,
    verified = false,
  ): Promise<void> {
    const workspace = this.options.capabilities.workspaceTools?.workspaces.find(
      (root) => root.id === workspaceId,
    );
    if (
      worktree != null &&
      (workspaceInstanceId != null ||
        !isValidLinkedWorktreeName(worktree) ||
        workspace?.workspaceScopes?.includes('git_linked_worktree') !== true)
    ) {
      throw new BridgeProtocolError(
        'Linked worktree reset requires a registered checkout with worktree lanes',
      );
    }
    const key = workspaceIsolationKey(workspaceId, workspaceInstanceId, worktree);
    let guard: WorkspaceMutationQuarantine | undefined;
    if (worktree != null) {
      guard = await this.options.linkedWorktreeQuarantineResolver?.(workspaceId, worktree);
    } else if (workspaceInstanceId != null) {
      guard = await this.options.workspaceQuarantineResolver?.(
        workspaceId,
        workspaceInstanceId,
      );
    } else {
      guard = this.options.workspaceQuarantines?.get(workspaceId);
    }
    if (
      !guard ||
      this.activeWorkspaceAssignments.size > 0 ||
      workspace == null ||
      (workspaceInstanceId != null &&
        workspace.workspaceInstances?.includes('git_worktree') !== true)
    ) {
      throw new BridgeProtocolError(
        'Native workspace reset requires an idle registered root',
      );
    }
    // The operator must have inspected/restored the root and cleared its
    // machine-local guard before the remote fence can be removed.
    if (!verified) await guard.assertAvailable();
    await this.timedRequest(
      `${this.codeApiUrl}${bridgeWorkerPath(
        this.options.workerId,
      )}/workspaces/reset`,
      {
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        incarnationId: this.incarnationId,
        runtimeSessionId: `native-workspace:${key}`,
        confirmDiscarded: true,
      },
      this.options.resetTransportTimeoutMs ??
        DEFAULT_CONTROL_TRANSPORT_TIMEOUT_MS,
      signal,
    );
    this.quarantinedWorkspaces.delete(key);
  }

  /** `drain` ends only the long poll; an assignment it returned is still acknowledged. */
  async lease(
    signal?: AbortSignal,
    workspaceLeaseSlot?: number,
    drain?: AbortSignal,
  ): Promise<BridgeAssignment | undefined> {
    if (
      workspaceLeaseSlot !== undefined &&
      (!Number.isSafeInteger(workspaceLeaseSlot) ||
        workspaceLeaseSlot < 0 ||
        this.negotiatedWorkspaceSlots <= 1 ||
        workspaceLeaseSlot >= this.negotiatedWorkspaceSlots)
    ) {
      throw new BridgeProtocolError(
        'Workspace lease slot exceeds negotiated capacity',
      );
    }
    const waitMs = Math.min(
      MAX_LEASE_WAIT_MS,
      Math.max(0, this.options.leaseWaitMs ?? DEFAULT_LEASE_WAIT_MS),
    );
    const leaseController = new AbortController();
    const abortLease = (): void => leaseController.abort();
    if (signal?.aborted || drain?.aborted) {
      abortLease();
    } else {
      signal?.addEventListener('abort', abortLease, { once: true });
      drain?.addEventListener('abort', abortLease, { once: true });
    }
    const timeout = setTimeout(
      abortLease,
      waitMs +
        Math.max(
          0,
          this.options.leaseTransportGraceMs ??
            DEFAULT_LEASE_TRANSPORT_GRACE_MS,
        ),
    );
    let response: BridgeLeaseResponse;
    const requestStartedAtMs = Date.now();
    try {
      response = await this.request<BridgeLeaseResponse>(
        `${this.codeApiUrl}${bridgeWorkerPath(this.options.workerId)}/lease`,
        {
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          waitMs,
          incarnationId: this.incarnationId,
          ...(workspaceLeaseSlot === undefined ? {} : { workspaceLeaseSlot }),
        },
        leaseController.signal,
      );
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abortLease);
      drain?.removeEventListener('abort', abortLease);
    }
    if (
      response.assignment != null &&
      (response.assignment.incarnationId !== this.incarnationId ||
        response.assignment.workspaceLeaseSlot !== workspaceLeaseSlot)
    ) {
      throw new BridgeProtocolError(
        'Code API leased an assignment for a different worker incarnation',
      );
    }
    if (
      response.assignment != null &&
      (!Number.isSafeInteger(response.assignment.remainingMs) ||
        (response.assignment.remainingMs ?? -1) < 0)
    ) {
      throw new BridgeProtocolError(
        'Code API leased an assignment without a valid server-relative deadline',
      );
    }
    if (response.assignment == null) return undefined;
    if (
      !Number.isSafeInteger(response.serverElapsedMs) ||
      (response.serverElapsedMs ?? -1) < 0
    ) {
      throw new BridgeProtocolError(
        'Code API leased an assignment without valid server timing',
      );
    }
    const transportElapsedMs = Math.max(
      0,
      Date.now() - requestStartedAtMs - (response.serverElapsedMs ?? 0),
    );
    const adjustedAssignment = {
      ...response.assignment,
      remainingMs: Math.max(
        0,
        (response.assignment.remainingMs ?? 0) - transportElapsedMs,
      ),
    };
    const acknowledgementStartedAtMs = Date.now();
    try {
      await this.timedRequest(
        this.assignmentUrl(adjustedAssignment, 'ack'),
        {
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          incarnationId: this.incarnationId,
          generation: adjustedAssignment.generation,
          leaseToken: adjustedAssignment.leaseToken,
        },
        Math.max(
          1,
          this.options.leaseAckTransportTimeoutMs ??
            DEFAULT_CONTROL_TRANSPORT_TIMEOUT_MS,
        ),
        signal,
      );
    } catch (error) {
      const definiteRejection =
        error instanceof BridgeProtocolError &&
        error.status != null &&
        error.status < 500 &&
        error.status !== 408 &&
        error.status !== 429;
      if (!definiteRejection) {
        await this.rejectUnexecutedAssignment(
          adjustedAssignment,
          'Bridge lease acknowledgement delivery was ambiguous',
        );
      }
      throw error;
    }
    const remainingMs = Math.max(
      0,
      (adjustedAssignment.remainingMs ?? 0) -
        (Date.now() - acknowledgementStartedAtMs),
    );
    if (remainingMs <= 0) {
      await this.rejectUnexecutedAssignment(
        adjustedAssignment,
        'Bridge assignment expired during lease acknowledgement',
      );
      throw new BridgeProtocolError(
        'Bridge assignment expired during lease acknowledgement',
      );
    }
    return {
      ...adjustedAssignment,
      remainingMs,
    };
  }

  /**
   * `drain` stops leasing: work already leased still runs and settles under `signal`,
   * then the run returns. Aborting `signal` stops everything, as before.
   */
  async run(signal?: AbortSignal, drain?: AbortSignal): Promise<void> {
    if (this.maintenanceOnly)
      throw new BridgeProtocolError(
        'Maintenance workers cannot execute assignments',
      );
    let reconnectAttempt = 0;
    while (!signal?.aborted && !drain?.aborted) {
      try {
        await this.refreshCredential(signal);
        await this.findInterrupted();
        await this.register(signal);
        await this.resetFound(signal);
        if (this.negotiatedWorkspaceSlots > 1) {
          await this.runConcurrent(signal, drain);
          return;
        }
        const assignment = await this.lease(signal, undefined, drain);
        reconnectAttempt = 0;
        if (!assignment) continue;
        await this.executeAndSettle(assignment, signal);
      } catch (error) {
        if (error instanceof BridgeWorkspaceQuarantinedError) {
          throw error;
        }
        if (signal?.aborted) return;
        if (
          error instanceof BridgeProtocolError &&
          (error.status === 401 ||
            error.status === 403 ||
            error.code === 'WORKER_FENCED' ||
            error.code === 'WORKER_QUARANTINED')
        ) {
          throw error;
        }
        if (drain?.aborted) return;
        this.options.onError?.(error);
        const delay = reconnectDelayMs(
          reconnectAttempt,
          this.options.reconnectDelayMs,
          this.options.reconnectMaxDelayMs,
          this.options.reconnectRandom,
        );
        reconnectAttempt += 1;
        await abortableDelay(delay, signal);
      }
    }
  }

  private async runConcurrent(signal?: AbortSignal, drain?: AbortSignal): Promise<void> {
    const controller = new AbortController();
    const abort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    let failure: unknown;
    const fail = (error: unknown): void => {
      failure ??= error;
      controller.abort(error);
    };
    this.concurrentRunning = true;
    const heartbeat = this.maintainRegistration(
      controller.signal,
      CONCURRENT_HEARTBEAT_RETRIES,
    ).catch(fail);
    // Code API offers only unsettled work again, so nothing else re-sends these receipts.
    for (const pending of [...this.undeliveredQuarantineReceipts.values()]) {
      if (controller.signal.aborted) break;
      await this.deliverQuarantineReceipt(pending, controller.signal).catch(
        (error) => this.options.onError?.(error),
      );
    }
    const lane = async (slot?: number): Promise<void> => {
      let retries = 0;
      while (!controller.signal.aborted && !drain?.aborted) {
        let assignment: BridgeAssignment | undefined;
        this.resumeIdle(controller.signal);
        try {
          assignment = await this.lease(controller.signal, slot, drain);
          retries = 0;
          if (assignment == null) continue;
          await this.executeAndSettle(assignment, controller.signal);
        } catch (error) {
          if (
            error instanceof BridgeWorkspaceQuarantinedError &&
            assignment?.workspaceLeaseSlot !== undefined
          ) {
            // The durable local guard is retained. A distinct receipt tells
            // Code API to release this slot without declaring the root clean.
            // A stopping run still delivers it: the lane's fence outlives this run.
            this.options.onQuarantine?.({
              workspaceId: this.assignmentBaseWorkspaceId(assignment),
              worktree: this.assignmentWorktree(assignment),
              assignmentId: assignment.assignmentId,
              error,
            });
            try {
              await this.deliverQuarantineReceipt(assignment);
              this.options.onError?.(error);
              continue;
            } catch (quarantineError) {
              // The durable server fence remains until explicit cleanup/reset.
              // An unavailable control receipt must not cancel healthy roots.
              if (
                quarantineError instanceof BridgeProtocolError &&
                (quarantineError.status === 401 ||
                  quarantineError.status === 403 ||
                  quarantineError.code === 'WORKER_FENCED')
              ) {
                fail(quarantineError);
                return;
              }
              this.options.onError?.(quarantineError);
              // Keep every advertised slot polled. The root remains fenced,
              // but a committed receipt may already have released this slot.
              continue;
            }
          }
          if (controller.signal.aborted) return;
          // A slot's failed assignment stays in its slot; a revoked or fenced worker, or the legacy lane, stops them all.
          if (
            (assignment != null && slot === undefined) ||
            (error instanceof BridgeProtocolError &&
              (error.status === 401 ||
                error.status === 403 ||
                error.code === 'WORKER_FENCED' ||
                error.code === 'WORKER_QUARANTINED'))
          ) {
            fail(error);
            return;
          }
          if (drain?.aborted) return;
          this.options.onError?.(error);
          await abortableDelay(
            reconnectDelayMs(
              retries++,
              this.options.reconnectDelayMs,
              this.options.reconnectMaxDelayMs,
              this.options.reconnectRandom,
            ),
            controller.signal,
          );
        }
      }
    };
    try {
      // The legacy lane serves run-code requests only when the aggregate lock
      // excludes workspace slots. It never increases simultaneous executions.
      await Promise.all([
        lane(),
        ...Array.from({ length: this.negotiatedWorkspaceSlots }, (_, i) =>
          lane(i),
        ),
      ]);
    } finally {
      controller.abort();
      await heartbeat;
      this.concurrentRunning = false;
      signal?.removeEventListener('abort', abort);
    }
    if (failure != null) throw failure;
  }

  async refreshCredential(
    signal?: AbortSignal,
    validThroughMs = Date.now() +
      this.serverClockOffsetMs +
      (this.options.credentialRefreshWindowMs ?? CREDENTIAL_REFRESH_WINDOW_MS),
    transportTimeoutMs = Number.POSITIVE_INFINITY,
  ): Promise<void> {
    while (this.credentialInFlight) {
      await this.waitForCredentialRefresh(this.credentialInFlight, signal);
      // A longer-lived caller may still need another refresh after this one.
    }
    const controller = new AbortController();
    const pending = this.refreshCredentialOwned(
      controller.signal,
      validThroughMs,
      transportTimeoutMs,
    );
    const entry = { promise: pending, controller, waiters: 0 };
    this.credentialInFlight = entry;
    void pending.then(
      () => {
        if (this.credentialInFlight === entry)
          this.credentialInFlight = undefined;
      },
      () => {
        if (this.credentialInFlight === entry)
          this.credentialInFlight = undefined;
      },
    );
    await this.waitForCredentialRefresh(entry, signal);
  }

  private async waitForCredentialRefresh(
    entry: NonNullable<BridgeWorker['credentialInFlight']>,
    signal?: AbortSignal,
  ): Promise<void> {
    entry.waiters += 1;
    let removeAbortListener = (): void => {};
    const aborted = new Promise<never>((_, reject) => {
      if (signal == null) return;
      const abort = (): void =>
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new DOMException('aborted', 'AbortError'),
        );
      removeAbortListener = (): void =>
        signal.removeEventListener('abort', abort);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    try {
      await Promise.race([entry.promise, aborted]);
    } finally {
      removeAbortListener();
      entry.waiters -= 1;
      if (entry.waiters === 0 && this.credentialInFlight === entry) {
        this.credentialInFlight = undefined;
        entry.controller.abort();
      }
    }
  }

  private async refreshCredentialOwned(
    signal: AbortSignal | undefined,
    validThroughMs: number,
    transportTimeoutMs: number,
  ): Promise<void> {
    const identity = this.options.identity;
    if (identity == null) return;
    if (Date.parse(identity.expiresAt) > validThroughMs) {
      return;
    }
    const timeoutMs = Math.max(
      1,
      Math.min(
        transportTimeoutMs,
        this.options.credentialRefreshTransportTimeoutMs ??
          DEFAULT_CONTROL_TRANSPORT_TIMEOUT_MS,
      ),
    );
    const deadline = performance.now() + timeoutMs;
    let credential: BridgeWorkerCredentialResponse;
    try {
      credential = await this.timedRequest<BridgeWorkerCredentialResponse>(
        `${this.codeApiUrl}${bridgeWorkerPath(this.options.workerId)}/credentials/refresh`,
        { protocolVersion: BRIDGE_PROTOCOL_VERSION },
        timeoutMs,
        signal,
      );
    } catch (error) {
      // Only bootstrap recovery. Auth failures during active work retain existing fencing/settlement rules.
      if (
        this.lastRegisteredAtMs !== 0 ||
        !(error instanceof BridgeProtocolError) ||
        error.status !== 401 ||
        error.code !== 'CREDENTIAL_INVALID'
      ) throw error;
      signal?.throwIfAborted();
      const remainingMs = Math.floor(deadline - performance.now());
      if (remainingMs <= 0) {
        throw new DOMException('Credential recovery timed out', 'TimeoutError');
      }
      const recoverySignal = AbortSignal.timeout(remainingMs);
      credential = await recoverWorkerCredential({
        codeApiUrl: this.codeApiUrl,
        workerId: this.options.workerId,
        privateKey: identity.privateKey,
        validThroughMs,
        fetchImpl: this.fetchImpl,
        signal: signal == null
          ? recoverySignal
          : AbortSignal.any([signal, recoverySignal]),
      });
    }
    signal?.throwIfAborted();
    if (
      credential.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
      credential.workerId !== this.options.workerId ||
      typeof credential.credential !== 'string' ||
      credential.credential.length < 32 ||
      !Number.isFinite(Date.parse(credential.expiresAt)) ||
      Date.parse(credential.expiresAt) <= validThroughMs
    ) {
      throw new BridgeProtocolError(
        'Code API returned an invalid rotated worker credential',
      );
    }
    const rotatedIdentity: BridgeWorkerIdentity = {
      ...identity,
      credential: credential.credential,
      expiresAt: credential.expiresAt,
    };
    await this.options.onIdentityChange?.(rotatedIdentity);
    identity.credential = rotatedIdentity.credential;
    identity.expiresAt = rotatedIdentity.expiresAt;
  }

  private async maintainCredential(
    assignment: BridgeAssignment,
    stopSignal: AbortSignal,
    serverClockOffsetMs: number,
    maintenance: { refresh?: Promise<void> },
  ): Promise<void> {
    const identity = this.options.identity;
    if (identity == null) return;
    const refreshWindowMs =
      this.options.credentialRefreshWindowMs ?? CREDENTIAL_REFRESH_WINDOW_MS;
    const assignmentDeadlineMs =
      Date.parse(assignment.expiresAt) - serverClockOffsetMs;
    while (!stopSignal.aborted && Date.now() < assignmentDeadlineMs) {
      const refreshAtMs =
        Date.parse(identity.expiresAt) - serverClockOffsetMs - refreshWindowMs;
      const waitMs = Math.max(
        0,
        Math.min(refreshAtMs - Date.now(), assignmentDeadlineMs - Date.now()),
      );
      await abortableDelay(waitMs, stopSignal);
      if (stopSignal.aborted || Date.now() >= assignmentDeadlineMs) return;
      try {
        maintenance.refresh = this.refreshCredential(
          stopSignal,
          Date.now() + serverClockOffsetMs + refreshWindowMs,
        );
        await maintenance.refresh;
      } catch (error) {
        if (stopSignal.aborted) return;
        const terminal =
          error instanceof BridgeProtocolError &&
          (error.status === 401 || error.status === 403);
        const credentialRemainingMs =
          Date.parse(identity.expiresAt) - (Date.now() + serverClockOffsetMs);
        if (terminal || credentialRemainingMs <= 0) throw error;
        await abortableDelay(
          Math.min(
            CREDENTIAL_REFRESH_RETRY_DELAY_MS,
            Math.max(1, Math.floor(credentialRemainingMs / 2)),
          ),
          stopSignal,
        );
      } finally {
        maintenance.refresh = undefined;
      }
    }
  }

  async executeAndSettle(
    assignment: BridgeAssignment,
    signal?: AbortSignal,
  ): Promise<void> {
    const worktree = this.assignmentWorkspaceId(assignment);
    const detached = worktree != null && this.assignmentDetached(assignment);
    /** A detached command occupies only itself: it neither waits for its worktree nor holds it. */
    const root = detached
      ? workspaceDetachedCommandKey(assignment.assignmentId)
      : worktree;
    const waitingAt = Date.now();
    for (
      let active = root == null ? undefined : this.conflictingActiveAssignment(root);
      root != null && active != null;
      active = this.conflictingActiveAssignment(root)
    ) {
      if (active.id === assignment.assignmentId)
        throw new BridgeProtocolError(
          'Code API replayed an active workspace assignment',
          undefined,
          'WORKER_FENCED',
        );
      // A settlement can commit remotely before the local durable guard clears.
      // Keep the next lane out of the root until that cleanup has finished.
      const waitController = new AbortController();
      const onAbort = (): void => waitController.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) waitController.abort();
      let finished: boolean;
      try {
        finished = await Promise.race([
          active.done.then(() => true),
          abortableDelay(
            Math.max(
              0,
              this.assignmentRemainingMs(assignment) - (Date.now() - waitingAt),
            ),
            waitController.signal,
          ).then(() => false),
        ]);
      } finally {
        waitController.abort();
        signal?.removeEventListener('abort', onAbort);
      }
      if (!finished || signal?.aborted) {
        await this.rejectUnexecutedAssignment(
          assignment,
          'Workspace cleanup wait ended before execution',
        );
        return;
      }
    }
    let release!: () => void;
    if (root != null) {
      this.activeWorkspaceAssignments.set(root, {
        id: assignment.assignmentId,
        done: new Promise<void>((resolve) => {
          release = resolve;
        }),
      });
      this.activeAssignmentIds.add(assignment.assignmentId);
    }
    // Code API offers an assignment again until a settlement commits: never run it twice.
    const replayed = this.unconfirmed.delete(assignment.assignmentId);
    const noticed = worktree == null || replayed ? undefined : await this.claimInterruption(worktree);
    const adjusted =
      assignment.remainingMs === undefined
        ? assignment
        : {
            ...assignment,
            remainingMs: Math.max(
              0,
              assignment.remainingMs - (Date.now() - waitingAt),
            ),
          };
    this.leasedDeadlines.set(
      assignment.assignmentId,
      Date.now() + this.assignmentRemainingMs(adjusted),
    );
    try {
      if (replayed) throw new BridgeWorkspaceQuarantinedError('Workspace requires inspection: this call already ran without a confirmed result');
      if (noticed) await this.deliverInterruption(adjusted, noticed[0]).finally(noticed[1]);
      else await this.executeOwned(adjusted, signal);
    } catch (error) {
      if (
        worktree != null &&
        error instanceof BridgeWorkspaceQuarantinedError &&
        !(detached && error.acknowledgementOnly)
      ) {
        // A failed unlink/fsync may have removed the durable marker already.
        // Fence locally before releasing the handoff to the next root assignment.
        // A detached command fences the worktree it ran in, which it never occupied.
        this.quarantinedWorkspaces.add(worktree);
      }
      throw error;
    } finally {
      this.leasedDeadlines.delete(assignment.assignmentId);
      if (root != null) {
        this.activeWorkspaceAssignments.delete(root);
        this.activeAssignmentIds.delete(assignment.assignmentId);
        release();
      }
    }
  }

  /** Time until every leased assignment's own deadline and its settlement retry window have passed. */
  drainRemainingMs(): number {
    if (this.leasedDeadlines.size === 0) return 0;
    const latest = Math.max(...this.leasedDeadlines.values());
    const settle = Math.max(
      0,
      this.options.rejectionAckGraceMs ?? REJECTION_ACK_GRACE_MS,
    );
    return Math.max(0, latest + settle - Date.now());
  }

  /** An active assignment on the same key, the key's parent checkout, or a lane beneath it. */
  private conflictingActiveAssignment(
    key: string,
  ): { id: string; done: Promise<void> } | undefined {
    for (const [activeKey, active] of this.activeWorkspaceAssignments) {
      if (workspaceIsolationKeysConflict(activeKey, key)) return active;
    }
    return undefined;
  }

  /** A lane may not run while the checkout it belongs to is quarantined. */
  /**
   * A lane may not start while its checkout is quarantined, and a checkout may
   * not start while any linked worktree beneath it is: root commands can reach
   * `.worktrees/*`, including `git worktree remove`.
   */
  private async assertLaneFamilyAvailable(
    workspaceKey: string,
    assignment: BridgeAssignment,
  ): Promise<void> {
    const workspaceId = this.assignmentBaseWorkspaceId(assignment);
    const parent = workspaceIsolationParent(workspaceKey);
    if (parent != null) {
      if (this.quarantinedWorkspaces.has(parent)) {
        throw new Error('Parent workspace requires an explicit quarantine reset');
      }
      if (workspaceId != null && parent === workspaceId) {
        await this.options.workspaceQuarantines
          ?.get(workspaceId)
          ?.assertAvailable(this.isLiveAssignment);
      }
      return;
    }
    const resolveLaneGuard = this.options.linkedWorktreeQuarantineResolver;
    if (workspaceId == null || workspaceKey !== workspaceId || resolveLaneGuard == null) return;
    for (const key of this.quarantinedWorkspaces) {
      if (workspaceIsolationParent(key) === workspaceKey) {
        throw new Error('A linked worktree in this workspace requires an explicit quarantine reset');
      }
    }
    const names = (await this.options.linkedWorktreeNames?.(workspaceId)) ?? [];
    await Promise.all(
      names.map(async (name) =>
        (await resolveLaneGuard(workspaceId, name)).assertAvailable(this.isLiveAssignment),
      ),
    );
  }

  private workspaceGuard(
    assignment: BridgeAssignment,
  ):
    | WorkspaceMutationQuarantine
    | Promise<WorkspaceMutationQuarantine>
    | undefined {
    const workspaceId = this.assignmentBaseWorkspaceId(assignment);
    const instanceId = this.assignmentWorkspaceInstanceId(assignment);
    const worktree = this.assignmentWorktree(assignment);
    if (workspaceId != null && worktree != null) {
      return this.options.linkedWorktreeQuarantineResolver?.(workspaceId, worktree);
    }
    if (workspaceId != null && instanceId != null) {
      return this.options.workspaceQuarantineResolver?.(
        workspaceId,
        instanceId,
      );
    }
    return workspaceId != null
      ? (this.options.workspaceQuarantines?.get(workspaceId) ??
          this.options.workspaceMutationQuarantine)
      : this.options.workspaceMutationQuarantine;
  }

  private assignmentWorkspaceId(
    assignment: BridgeAssignment,
  ): string | undefined {
    const workspaceId = this.assignmentBaseWorkspaceId(assignment);
    if (workspaceId == null) return undefined;
    const instanceId = this.assignmentWorkspaceInstanceId(assignment);
    return workspaceIsolationKey(
      workspaceId,
      instanceId,
      this.assignmentWorktree(assignment),
    );
  }

  private assignmentDetached(assignment: BridgeAssignment): boolean {
    return (
      assignment.executionKind === 'workspace_tool' &&
      isWorkspaceToolRequest(assignment.request) &&
      assignment.request.operation === 'execute_command' &&
      assignment.request.detached === true
    );
  }

  private assignmentWorktree(assignment: BridgeAssignment): string | undefined {
    if (
      assignment.executionKind === 'workspace_tool' &&
      isWorkspaceToolRequest(assignment.request)
    ) {
      return assignment.request.worktree;
    }
    if (
      assignment.executionKind === 'workspace_programmatic' &&
      isBridgeWorkspaceProgrammaticRequest(assignment.request)
    ) {
      return assignment.request.body.workspace_worktree;
    }
    return undefined;
  }

  private assignmentBaseWorkspaceId(
    assignment: BridgeAssignment,
  ): string | undefined {
    if (
      assignment.executionKind === 'workspace_tool' &&
      isWorkspaceToolRequest(assignment.request)
    ) {
      return assignment.request.workspaceId;
    }
    if (
      assignment.executionKind === 'workspace_programmatic' &&
      typeof assignment.workspaceId === 'string'
    ) {
      return assignment.workspaceId;
    }
    return undefined;
  }

  private assignmentWorkspaceInstanceId(
    assignment: BridgeAssignment,
  ): string | undefined {
    if (
      assignment.executionKind === 'workspace_tool' &&
      isWorkspaceToolRequest(assignment.request)
    ) {
      return assignment.request.workspaceInstanceId;
    }
    if (
      assignment.executionKind === 'workspace_programmatic' &&
      isBridgeWorkspaceProgrammaticRequest(assignment.request)
    ) {
      return assignment.request.body.workspace_instance_id;
    }
    return undefined;
  }

  private async executeOwned(
    assignment: BridgeAssignment,
    signal?: AbortSignal,
  ): Promise<void> {
    const unresolvedGuard = this.workspaceGuard(assignment);
    const guard =
      unresolvedGuard instanceof Promise
        ? await unresolvedGuard
        : unresolvedGuard;
    const detached = this.assignmentDetached(assignment);
    /** A detached command arms its own marker, never the one its worktree's mutations use. */
    const mutationGuard = detached ? guard?.detached : guard;
    let armedWorkspace: string | undefined;
    if (signal?.aborted === true) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException('aborted', 'AbortError');
    }
    const serverClockOffsetMs =
      Number.isSafeInteger(assignment.remainingMs) &&
      (assignment.remainingMs ?? -1) >= 0
        ? Date.parse(assignment.expiresAt) -
          (Date.now() + (assignment.remainingMs ?? 0))
        : 0;
    this.serverClockOffsetMs = serverClockOffsetMs;
    const localDeadlineAtMs =
      Date.now() + this.assignmentRemainingMs(assignment);
    try {
      await this.refreshCredential(
        signal,
        Date.now() +
          serverClockOffsetMs +
          (this.options.credentialRefreshWindowMs ??
            CREDENTIAL_REFRESH_WINDOW_MS),
        Math.max(1, localDeadlineAtMs - Date.now()),
      );
    } catch (error) {
      if (!signal?.aborted) {
        await this.rejectUnexecutedAssignment(
          assignment,
          'Bridge credential refresh failed before sandbox execution',
        );
      }
      throw error;
    }
    const remainingAfterRefreshMs = localDeadlineAtMs - Date.now();
    if (remainingAfterRefreshMs <= 0) {
      await this.rejectUnexecutedAssignment(
        assignment,
        'Bridge assignment expired during credential refresh',
      );
      throw new BridgeProtocolError(
        'Bridge assignment expired during credential refresh',
      );
    }
    if (signal != null && Boolean(signal.aborted)) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException('aborted', 'AbortError');
    }
    const executionController = new AbortController();
    const credentialController = new AbortController();
    const abortExecution = (): void => {
      executionController.abort();
      credentialController.abort();
    };
    signal?.addEventListener('abort', abortExecution, { once: true });
    const deadlineDelay = remainingAfterRefreshMs;
    const deadlineTimer = setTimeout(
      () => executionController.abort(),
      deadlineDelay,
    );
    if (this.lastRegisteredAtMs === 0) {
      this.lastRegisteredAtMs = Date.now();
    }
    const heartbeatController = new AbortController();
    let heartbeatError: unknown;
    const heartbeat = (
      this.concurrentRunning
        ? Promise.resolve()
        : this.maintainRegistration(heartbeatController.signal)
    ).catch((error) => {
      heartbeatError = error;
      executionController.abort();
    });
    const cancellationController = new AbortController();
    const cancellationWatcher = this.watchCancellation(
      assignment,
      executionController,
      cancellationController.signal,
    );
    let credentialMaintenanceError: unknown;
    let credentialMaintenance: Promise<void> | undefined;
    const ownCredentialMaintenance: { refresh?: Promise<void> } = {};
    let settlement: BridgeSettlement;
    let ambiguousSandboxError: unknown;
    let ambiguousWorkspaceMutationError: unknown;
    let workspaceMutationGuardError:
      | BridgeWorkspaceQuarantinedError
      | undefined;
    let sandboxRejectedExecution = false;
    let sandboxStarted = false;
    let commandNotStarted = false;
    let workspaceMutationArmed = false;
    let workspaceMutationApplied = false;
    let runtimeLease: RuntimeLease | undefined;
    try {
      credentialMaintenance = this.maintainCredential(
        assignment,
        credentialController.signal,
        serverClockOffsetMs,
        ownCredentialMaintenance,
      ).catch((error) => {
        credentialMaintenanceError = error;
        executionController.abort();
      });
      let payload: object = {};
      /** Sent beside the result, where a Code API replica that predates the field ignores it. */
      let resources: WorkspaceCommandResources | undefined;
      if (assignment.executionKind === 'workspace_tool') {
        if (this.options.workspaceTools == null) {
          throw new BridgeProtocolError(
            'Worker does not provide local workspace tools',
          );
        }
        if (!isWorkspaceToolRequest(assignment.request)) {
          throw new BridgeProtocolError('Invalid workspace tool request');
        }
        const workspaceRequest = assignment.request;
        const workspaceKey = this.assignmentWorkspaceId(assignment)!;
        try {
          if (this.quarantinedWorkspaces.has(workspaceKey)) {
            throw new Error('Workspace requires an explicit quarantine reset');
          }
          if (
            this.options.workspaceQuarantines != null ||
            this.options.workspaceQuarantineResolver != null ||
            this.options.linkedWorktreeQuarantineResolver != null
          ) {
            await guard?.assertAvailable(this.isLiveAssignment);
            await this.assertLaneFamilyAvailable(workspaceKey, assignment);
          }
        } catch (error) {
          throw new BridgeWorkspaceQuarantinedError(
            'Workspace is quarantined',
            error,
          );
        }
        const advertised = this.activeCapabilities.workspaceTools;
        if (advertised == null) {
          throw new BridgeProtocolError(
            'Workspace tools are not advertised to this Code API',
          );
        }
        if (!advertised.operations.includes(workspaceRequest.operation)) {
          throw new BridgeProtocolError(
            'Workspace tool operation is not advertised',
          );
        }
        const workspace = advertised.workspaces.find(
          (candidate) => candidate.id === workspaceRequest.workspaceId,
        );
        if (workspace == null) {
          throw new BridgeProtocolError('Workspace is not advertised');
        }
        if (
          workspaceRequest.workspaceInstanceId != null &&
          workspace.workspaceInstances?.includes('git_worktree') !== true
        ) {
          throw new BridgeProtocolError(
            'Workspace instance type is not advertised',
          );
        }
        if (
          workspaceRequest.worktree != null &&
          workspace.workspaceScopes?.includes('git_linked_worktree') !== true
        ) {
          throw new BridgeProtocolError(
            'Linked worktree lanes are not advertised for workspace',
          );
        }
        if (
          workspace.operations != null &&
          !workspace.operations.includes(workspaceRequest.operation)
        ) {
          throw new BridgeProtocolError(
            'Workspace tool operation is not advertised for workspace',
          );
        }
        if (workspaceRequest.operation === 'write_file') {
          const mode =
            workspaceRequest.overwrite === false ? 'create' : 'replace';
          const modes = advertised.writeFileModes;
          if (
            (workspaceRequest.overwrite !== undefined && modes == null) ||
            (modes != null && !modes.includes(mode))
          ) {
            throw new BridgeProtocolError(
              'Workspace write mode is not advertised',
            );
          }
        }
        if (
          workspaceRequest.operation === 'preview_edit' ||
          workspaceRequest.operation === 'edit_file'
        ) {
          const mode =
            workspaceRequest.edits === undefined ? 'single' : 'batch';
          const modes = advertised.editFileModes;
          if (
            (modes == null && mode !== 'single') ||
            (modes != null && !modes.includes(mode))
          ) {
            throw new BridgeProtocolError(
              'Workspace edit mode is not advertised',
            );
          }
          if (
            (workspaceRequest.operation === 'edit_file' &&
              workspaceRequest.expectedBaseSha256 !== undefined &&
              !advertised.editFileFeatures?.includes('expected_base_sha256')) ||
            (workspaceRequest.matching !== undefined &&
              !advertised.editFileFeatures?.includes('tolerant_match')) ||
            (workspaceRequest.edits?.some((edit) => edit.replaceAll !== undefined) === true &&
              !advertised.editFileFeatures?.includes('replace_all'))
          ) {
            throw new BridgeProtocolError(
              'Workspace edit feature is not advertised',
            );
          }
        }
        if (
          isWorkspaceReadImageRequest(workspaceRequest) &&
          !advertised.readFileFeatures?.includes('image')
        ) {
          throw new BridgeProtocolError(
            'Workspace read feature is not advertised',
          );
        }
        if (
          workspaceRequest.operation === 'list_files' &&
          workspaceRequest.afterPath !== undefined &&
          !advertised.listFileFeatures?.includes('after_path')
        ) {
          throw new BridgeProtocolError(
            'Workspace listing feature is not advertised',
          );
        }
        if (detached && !advertised.commandFeatures?.includes('detached')) {
          throw new BridgeProtocolError(
            'Workspace command feature is not advertised',
          );
        }
        if (detached && mutationGuard == null) {
          throw new BridgeProtocolError(
            'Detached commands require a per-command durable guard',
          );
        }
        // Opened before the guard is armed: a refusal leaves the workspace untouched.
        let openedRequest = workspaceRequest;
        let secrets: CommandSecret[] | undefined;
        if (workspaceRequest.operation === 'execute_command' && workspaceRequest.secrets !== undefined) {
          if (advertised.commandSecrets == null || this.options.commandSecrets == null) {
            throw new WorkspaceToolError('Command secrets are not advertised', 'SECRETS_UNAVAILABLE');
          }
          secrets = this.options.commandSecrets.open(workspaceRequest, {
            workerId: this.options.workerId,
            assignmentId: assignment.assignmentId,
            now: Date.now() + serverClockOffsetMs,
          });
          const { secrets: _sealed, ...commandRequest } = workspaceRequest;
          openedRequest = commandRequest;
        }
        const isMutation = isWorkspaceMutationOperation(
          workspaceRequest.operation,
        );
        if (isMutation) {
          this.mutationGuardArmed = true;
          try {
            armedWorkspace = detached
              ? workspaceDetachedCommandKey(assignment.assignmentId)
              : workspaceKey;
            this.armedWorkspaces.add(armedWorkspace);
            await mutationGuard!.arm(
              pendingMutationReason(workspaceRequest.operation),
              assignment.assignmentId,
            );
            workspaceMutationArmed = true;
          } catch (error) {
            this.mutationGuardArmed = false;
            throw new BridgeWorkspaceQuarantinedError(
              'Workspace mutation quarantine could not be armed before execution',
              error,
            );
          }
        }
        // The native executor's timeout starts after worker-side setup. Never
        // give it the time already spent delivering or preparing the assignment.
        const commandBudgetMs = localDeadlineAtMs - Date.now() -
          (assignment.commandSettlementReserveMs ?? 0);
        if (workspaceRequest.operation === 'execute_command' && assignment.commandSettlementReserveMs != null && commandBudgetMs < 1) {
          commandNotStarted = true;
          throw new WorkspaceToolError('Insufficient time to start workspace command safely', 'COMMAND_TIMEOUT');
        }
        const executionRequest = openedRequest.operation === 'execute_command' && assignment.commandSettlementReserveMs != null
          ? { ...openedRequest, timeoutMs: Math.min(
              openedRequest.timeoutMs ?? BRIDGE_WORKSPACE_COMMAND_DEFAULT_TIMEOUT_MS,
              commandBudgetMs,
            ) }
          : openedRequest;
        payload = await this.options.workspaceTools.execute(
          executionRequest,
          executionController.signal,
          { deadlineAtMs: localDeadlineAtMs,
            ...(workspaceRequest.operation === 'create_worktree' && advertised.worktreeOwnerScope === true &&
              typeof assignment.worktreeOwnerScope === 'string' && /^[a-f0-9]{64}$/.test(assignment.worktreeOwnerScope)
              ? { worktreeOwnerScope: assignment.worktreeOwnerScope } : {}),
            ...(assignment.commandSettlementReserveMs == null ? {} : {
              commandDeadlineAtMs: localDeadlineAtMs - assignment.commandSettlementReserveMs,
            }),
            ...(secrets ? { secrets } : {}),
          },
        );
        if (
          workspaceRequest.operation === 'list_files' &&
          !advertised.listFileFeatures?.includes('after_path') &&
          'nextAfterPath' in payload
        ) {
          const { nextAfterPath: _nextAfterPath, ...compatiblePayload } =
            payload;
          payload = compatiblePayload;
        }
        if (
          workspaceRequest.operation === 'execute_command' &&
          !advertised.commandResultFeatures?.includes('lane_git') &&
          'laneGit' in payload
        ) {
          const { laneGit: _laneGit, ...compatiblePayload } = payload;
          payload = compatiblePayload;
        }
        if (workspaceRequest.operation === 'execute_command' && 'resources' in payload) {
          const { resources: measured, ...compatiblePayload } = payload;
          payload = compatiblePayload;
          if (
            advertised.commandResultFeatures?.includes('resources') &&
            isWorkspaceCommandResources(measured)
          ) {
            resources = measured;
          }
        }
        workspaceMutationApplied = isMutation;
        if (isMutation && !isWorkspaceToolResult(workspaceRequest, payload)) {
          throw new BridgeProtocolError(
            'Workspace mutation executor returned an invalid result',
          );
        }
        if (workspaceMutationArmed) this.exited.add(assignment.assignmentId);
        if (executionController.signal.aborted) {
          throw (
            executionController.signal.reason ??
            new DOMException('aborted', 'AbortError')
          );
        }
        if (Date.now() >= localDeadlineAtMs) {
          throw new BridgeProtocolError(
            'Bridge assignment expired during workspace execution',
          );
        }
      } else if (assignment.executionKind === 'workspace_programmatic') {
        const workspaceId = assignment.workspaceId;
        if (
          workspaceId == null ||
          this.options.workspaceProgrammatic == null ||
          !isBridgeWorkspaceProgrammaticRequest(assignment.request)
        ) {
          throw new BridgeProtocolError(
            'Worker does not provide valid selected-workspace programmatic execution',
          );
        }
        const workspaceKey = this.assignmentWorkspaceId(assignment)!;
        try {
          if (this.quarantinedWorkspaces.has(workspaceKey)) {
            throw new Error('Workspace requires an explicit quarantine reset');
          }
          if (
            this.options.workspaceQuarantines != null ||
            this.options.workspaceQuarantineResolver != null ||
            this.options.linkedWorktreeQuarantineResolver != null
          ) {
            await guard?.assertAvailable(this.isLiveAssignment);
            await this.assertLaneFamilyAvailable(workspaceKey, assignment);
          }
        } catch (error) {
          throw new BridgeWorkspaceQuarantinedError(
            'Workspace is quarantined',
            error,
          );
        }
        const advertised = this.activeCapabilities.workspaceTools;
        const workspace = advertised?.workspaces.find(
          (candidate) => candidate.id === workspaceId,
        );
        if (
          workspace == null ||
          !advertised?.operations.includes('execute_command') ||
          (workspace.operations != null &&
            !workspace.operations.includes('execute_command')) ||
          !advertised.programmaticLanguages?.includes('bash')
        ) {
          throw new BridgeProtocolError(
            'Selected-workspace programmatic execution is not advertised',
          );
        }
        if (
          assignment.request.body.workspace_instance_id != null &&
          workspace.workspaceInstances?.includes('git_worktree') !== true
        ) {
          throw new BridgeProtocolError(
            'Workspace instance type is not advertised',
          );
        }
        if (
          assignment.request.body.workspace_worktree != null &&
          workspace.workspaceScopes?.includes('git_linked_worktree') !== true
        ) {
          throw new BridgeProtocolError(
            'Linked worktree lanes are not advertised for workspace',
          );
        }
        this.mutationGuardArmed = true;
        try {
          armedWorkspace = workspaceKey;
          this.armedWorkspaces.add(armedWorkspace);
          await guard!.arm(
            'Workspace programmatic execution is pending settlement',
            assignment.assignmentId,
          );
          workspaceMutationArmed = true;
        } catch (error) {
          this.mutationGuardArmed = false;
          throw new BridgeWorkspaceQuarantinedError(
            'Workspace mutation quarantine could not be armed before execution',
            error,
          );
        }
        payload = await this.options.workspaceProgrammatic.executeProgrammatic(
          workspaceId,
          assignment.request,
          executionController.signal,
        );
        this.exited.add(assignment.assignmentId);
        workspaceMutationApplied = true;
        if (executionController.signal.aborted) {
          throw (
            executionController.signal.reason ??
            new DOMException('aborted', 'AbortError')
          );
        }
        if (Date.now() >= localDeadlineAtMs) {
          throw new BridgeProtocolError(
            'Bridge assignment expired during programmatic execution',
          );
        }
      } else {
        runtimeLease = await this.runtimeSupervisor.acquire(
          assignment,
          executionController.signal,
        );
        if (executionController.signal.aborted) {
          throw (
            executionController.signal.reason ??
            new DOMException('aborted', 'AbortError')
          );
        }
        const sandboxRequest = assignment.request as BridgeSandboxRequest;
        const headers = {
          ...sandboxRequest.headers,
          ...(runtimeLease.sessionId
            ? { 'X-Runtime-Session-Id': runtimeLease.sessionId }
            : {}),
        };
        const sandboxRequestBody = JSON.stringify(sandboxRequest.body);
        if (Date.now() >= localDeadlineAtMs) {
          throw new BridgeProtocolError(
            'Bridge assignment expired before sandbox execution',
          );
        }
        sandboxStarted = true;
        const response = await this.executeRuntime(
          runtimeLease,
          sandboxRequestBody,
          {
            ...headers,
            'Content-Type': 'application/json',
          },
          executionController.signal,
        );
        try {
          payload = JSON.parse(response.body) as object;
        } catch (error) {
          if (response.status >= 200 && response.status < 300) throw error;
        }
        if (response.status < 200 || response.status >= 300) {
          sandboxRejectedExecution =
            response.status >= 400 &&
            response.status < 500 &&
            response.status !== 408 &&
            response.status !== 429 &&
            errorMessage(payload) !== 'session_workspace_dirty';
          throw new BridgeProtocolError(
            errorMessage(payload) ??
              `Sandbox rejected execution with HTTP ${response.status}`,
            response.status,
          );
        }
      }
      cancellationController.abort();
      await cancellationWatcher;
      if (executionController.signal.aborted) {
        throw (
          executionController.signal.reason ??
          new DOMException('aborted', 'AbortError')
        );
      }
      if (Date.now() >= localDeadlineAtMs) {
        throw new BridgeProtocolError(
          'Bridge assignment expired while draining cancellation',
        );
      }
      if (credentialMaintenanceError != null) {
        throw credentialMaintenanceError;
      }
      if (heartbeatError != null) throw heartbeatError;
      settlement = {
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        generation: assignment.generation,
        leaseToken: assignment.leaseToken,
        incarnationId: this.incarnationId,
        status: 'fulfilled',
        result: payload,
        ...(resources === undefined ? {} : { resources }),
      };
    } catch (error) {
      let commandFailure: BridgeCommandFailure | undefined;
      if (
        error instanceof WorkspaceToolError &&
        error.code === 'COMMAND_UNAVAILABLE' &&
        (assignment.executionKind === 'workspace_programmatic' ||
          (assignment.executionKind === 'workspace_tool' &&
            isWorkspaceToolRequest(assignment.request) &&
            assignment.request.operation === 'execute_command'))
      ) {
        try {
          commandFailure = readBridgeCommandFailure(error.commandDiagnostic);
          const event = commandFailureEvent(error.commandDiagnostic, {
            assignmentId: assignment.assignmentId,
            workerId: this.options.workerId,
            incarnationId: this.incarnationId,
            workspaceId: assignment.executionKind === 'workspace_programmatic'
              ? assignment.workspaceId
              : (isWorkspaceToolRequest(assignment.request) ? assignment.request.workspaceId : undefined),
            operation: assignment.executionKind === 'workspace_programmatic'
              ? 'workspace_programmatic'
              : 'execute_command',
            mutationMayHaveCommitted: error.mutationMayHaveCommitted,
            requiresQuarantine: error.requiresQuarantine,
          });
          void Promise.resolve(this.options.onCommandFailure?.(event)).catch(() => {
            // A rejected asynchronous log sink must not interrupt settlement.
          });
        } catch {
          // Observability must never change settlement or quarantine decisions.
        }
      }
      if (
        error instanceof BridgeWorkspaceQuarantinedError &&
        !workspaceMutationArmed
      ) {
        workspaceMutationGuardError = error;
      }
      const knownAtomicWorkspaceToolFailure =
        assignment.executionKind === 'workspace_tool' &&
        error instanceof WorkspaceToolError &&
        this.options.workspaceTools?.mutationFailuresAreAtomic === true &&
        !error.requiresQuarantine;
      const knownAtomicProgrammaticFailure =
        assignment.executionKind === 'workspace_programmatic' &&
        error instanceof WorkspaceToolError &&
        this.options.workspaceProgrammatic?.mutationFailuresAreAtomic ===
          true &&
        !error.requiresQuarantine;
      // An atomic executor's failure without quarantine confirms that its process terminated.
      if (workspaceMutationArmed && (knownAtomicWorkspaceToolFailure || knownAtomicProgrammaticFailure))
        this.exited.add(assignment.assignmentId);
      if (
        workspaceMutationApplied ||
        (workspaceMutationArmed &&
          !commandNotStarted &&
          !knownAtomicWorkspaceToolFailure &&
          !knownAtomicProgrammaticFailure)
      ) {
        ambiguousWorkspaceMutationError = error;
      }
      if (
        assignment.runtimeSessionId != null &&
        sandboxStarted &&
        !sandboxRejectedExecution
      ) {
        ambiguousSandboxError = error;
      }
      settlement = {
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        generation: assignment.generation,
        leaseToken: assignment.leaseToken,
        incarnationId: this.incarnationId,
        status: 'rejected',
        ...((assignment.executionKind === 'workspace_tool' ||
          assignment.executionKind === 'workspace_programmatic') &&
        error instanceof WorkspaceToolError
          ? { errorCode: this.settlementErrorCode(error.code) }
          : {}),
        error: (assignment.executionKind === 'workspace_tool' &&
          isWorkspaceToolRequest(assignment.request) &&
          assignment.request.operation === 'edit_file' &&
          !workspaceCanReadSource(this.activeCapabilities.workspaceTools, assignment.request.workspaceId)
          ? 'Workspace edit failed; source diagnostics require read access'
          : error instanceof Error
            ? error.message
            : 'Sandbox execution failed'
        ).slice(0, MAX_SETTLEMENT_ERROR_LENGTH),
        ...(commandFailure != null ? { commandFailure } : {}),
      };
    }

    clearTimeout(deadlineTimer);
    cancellationController.abort();
    await cancellationWatcher;
    // Only drain renewal joined by this assignment, never an unrelated lane's
    // refresh. Leave settlement time inside the original assignment budget.
    const credentialInFlight = ownCredentialMaintenance.refresh;
    if (credentialInFlight != null && !credentialController.signal.aborted) {
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        credentialInFlight.catch(() => undefined),
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(
            resolve,
            Math.min(CREDENTIAL_REFRESH_SETTLEMENT_GRACE_MS,
              Math.max(0, Date.parse(assignment.expiresAt) - serverClockOffsetMs - Date.now() - 5_000)),
          );
        }),
      ]);
      if (drainTimer != null) clearTimeout(drainTimer);
    }
    credentialController.abort();
    await credentialMaintenance;
    try {
      if (workspaceMutationGuardError != null)
        throw workspaceMutationGuardError;
      if (ambiguousWorkspaceMutationError != null) {
        this.options.onError?.(ambiguousWorkspaceMutationError);
        throw await this.quarantineWorkspace(
          undefined,
          'Worker stopped after a workspace mutation completed without a fulfilled settlement',
          ambiguousWorkspaceMutationError,
          assignment,
        );
      }
      if (ambiguousSandboxError != null) {
        throw await this.quarantineWorkspace(
          assignment.runtimeSessionId,
          `Stateful workspace ${assignment.runtimeSessionId} was quarantined after an ambiguous sandbox execution`,
          ambiguousSandboxError,
          assignment,
        );
      }
      const knownCleanStatefulRejection =
        assignment.runtimeSessionId != null &&
        settlement.status === 'rejected' &&
        (!sandboxStarted || sandboxRejectedExecution);
      // An armed mutation reaches settlement as rejected only after an atomic
      // failure that does not require quarantine. Code API accepts that
      // rejection after expiry and drains it for its own grace after Stop, so a
      // Stop near the deadline must not cut off retries at the deadline.
      const knownCleanWorkspaceRejection =
        workspaceMutationArmed && settlement.status === 'rejected';
      if (knownCleanStatefulRejection || knownCleanWorkspaceRejection) {
        heartbeatController.abort();
        await heartbeat;
        const recoveryHeartbeatController = new AbortController();
        const recoveryHeartbeat = this.maintainRegistration(
          recoveryHeartbeatController.signal,
          Number.POSITIVE_INFINITY,
        ).catch(() => undefined);
        const rejectionAckGraceMs = Math.max(
          0,
          this.options.rejectionAckGraceMs ?? REJECTION_ACK_GRACE_MS,
        );
        try {
          await this.settleWithRetry(
            assignment,
            settlement,
            localDeadlineAtMs +
              (knownCleanStatefulRejection
                ? rejectionAckGraceMs
                : Math.max(
                    rejectionAckGraceMs,
                    BRIDGE_CANCELLED_WORKSPACE_SETTLEMENT_GRACE_MS,
                  )),
            // Stateful rejections outlive shutdown; workspace guards still
            // fail closed when the worker itself stops.
            knownCleanStatefulRejection ? undefined : signal,
          );
        } finally {
          recoveryHeartbeatController.abort();
          await recoveryHeartbeat;
        }
      } else if (mayRefuseLate(assignment, settlement)) {
        await this.settleRead(assignment, settlement, localDeadlineAtMs, signal);
      } else {
        await this.settleWithRetry(
          assignment,
          settlement,
          localDeadlineAtMs,
          signal,
          workspaceMutationApplied,
        );
      }
      if (workspaceMutationArmed) {
        try {
          if (assignment.workspaceLeaseSlot === undefined) {
            await mutationGuard!.clear(assignment.assignmentId);
          } else {
            let timer!: ReturnType<typeof setTimeout>;
            try {
              await Promise.race([
                mutationGuard!.clear(assignment.assignmentId),
                new Promise<never>((_resolve, reject) => {
                  timer = setTimeout(
                    () =>
                      reject(new Error('Workspace guard cleanup timed out')),
                    Math.min(
                      5000,
                      Math.max(
                        1,
                        this.options.workspaceCleanupTimeoutMs ?? 5000,
                      ),
                    ),
                  );
                }),
              ]);
            } finally {
              clearTimeout(timer);
            }
          }
          if (armedWorkspace != null) this.armedWorkspaces.delete(armedWorkspace);
          this.mutationGuardArmed = false;
          this.exited.delete(assignment.assignmentId);
        } catch (error) {
          throw new BridgeWorkspaceQuarantinedError(
            'Workspace mutation settled, but durable quarantine could not be cleared',
            error,
          );
        }
      }
      if (assignment.workspaceLeaseSlot !== undefined) {
        try {
          // The settlement has committed, so a stopping run must still release the lane's fence.
          await this.reportWorkspaceOwnership(assignment, 'workspace-cleanup');
        } catch (error) {
          throw new BridgeWorkspaceQuarantinedError(
            'Workspace cleanup acknowledgement could not be confirmed',
            error,
            true,
          );
        }
      }
    } catch (error) {
      // Its marker stays and Code API may offer it again: that lease quarantines instead.
      if (workspaceMutationArmed && !(error instanceof BridgeWorkspaceQuarantinedError))
        this.unconfirmed.add(assignment.assignmentId);
      throw error;
    } finally {
      heartbeatController.abort();
      try {
        await this.releaseRuntimeLease(runtimeLease, assignment);
      } finally {
        await heartbeat;
        signal?.removeEventListener('abort', abortExecution);
      }
    }
  }

  /** Deliver a lane quarantine receipt, keeping it for the next run while delivery is uncertain. */
  private async deliverQuarantineReceipt(
    assignment: BridgeAssignment,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      const durable = !this.assignmentDetached(assignment) && await (async () => {
        try { return await (await this.workspaceGuard(assignment))?.hasMarker?.(assignment.assignmentId) === true; }
        catch { return false; }
      })();
      await this.reportWorkspaceOwnership(assignment, 'quarantine', signal);
      this.undeliveredQuarantineReceipts.delete(assignment.assignmentId);
      const workspace = this.assignmentWorkspaceId(assignment);
      const workspaceId = this.assignmentBaseWorkspaceId(assignment);
      // Redis now owns scheduling exclusion for this exact fenced workspace.
      // Keep the on-disk integrity guard, but do not retain a second, unresettable
      // in-memory fence after an authenticated operator clears the remote one.
      // Detached receipts only fence the detached command, not its worktree.
      if (durable && workspace != null) this.quarantinedWorkspaces.delete(workspace);
      // Code API holds a terminal outcome for this exact assignment now, so an exited one's marker may be released.
      if (workspace != null && workspaceId != null && this.assignmentWorkspaceInstanceId(assignment) == null) {
        if (this.exited.delete(assignment.assignmentId)) this.released.set(assignment.assignmentId, workspace);
        this.resumable.set(workspace, { workspaceId, worktree: this.assignmentWorktree(assignment) });
      }
    } catch (error) {
      const refused =
        error instanceof BridgeProtocolError &&
        error.status != null &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408 &&
        error.status !== 429;
      if (refused) this.undeliveredQuarantineReceipts.delete(assignment.assignmentId);
      else this.undeliveredQuarantineReceipts.set(assignment.assignmentId, assignment);
      throw error;
    }
  }

  private async reportWorkspaceOwnership(
    assignment: BridgeAssignment,
    operation: 'quarantine' | 'workspace-cleanup',
    signal?: AbortSignal,
  ): Promise<void> {
    let failure: unknown;
    for (let attempt = 0; attempt < 3 && !signal?.aborted; attempt++) {
      const sentAtRegistrationMs = this.lastRegisteredAtMs;
      try {
        await this.timedRequest(
          this.assignmentUrl(assignment, operation),
          {
            protocolVersion: BRIDGE_PROTOCOL_VERSION,
            incarnationId: this.incarnationId,
            generation: assignment.generation,
            leaseToken: assignment.leaseToken,
            status: 'rejected',
            error:
              operation === 'quarantine'
                ? 'Workspace requires inspection before reset.'
                : 'Local workspace cleanup confirmed.',
          },
          this.options.leaseAckTransportTimeoutMs ??
            DEFAULT_CONTROL_TRANSPORT_TIMEOUT_MS,
          signal,
        );
        return;
      } catch (error) {
        failure = error;
        if (
          error instanceof BridgeProtocolError &&
          error.status != null &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408 &&
          error.status !== 429
        ) {
          if (error.code === 'ASSIGNMENT_FENCED' && await this.renewedAfterLapse(sentAtRegistrationMs, signal)) continue;
          throw error;
        }
        await abortableDelay(100 * (attempt + 1), signal);
      }
    }
    throw (
      failure ??
      signal?.reason ??
      new Error('Workspace ownership reporting aborted')
    );
  }

  private assignmentRemainingMs(assignment: BridgeAssignment): number {
    if (
      Number.isSafeInteger(assignment.remainingMs) &&
      (assignment.remainingMs ?? -1) >= 0
    ) {
      return assignment.remainingMs ?? 0;
    }
    return Math.max(0, Date.parse(assignment.expiresAt) - Date.now());
  }

  private async executeRuntime(
    lease: RuntimeLease,
    body: string,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<{ status: number; body: string }> {
    if (lease.execute != null) {
      return await lease.execute({ body, headers, signal });
    }
    if (lease.endpoint == null) {
      throw new BridgeProtocolError(
        'Runtime lease does not provide an execution transport',
      );
    }
    const endpoint = lease.endpoint.replace(/\/+$/, '');
    const response = await this.fetchImpl(`${endpoint}/execute`, {
      method: 'POST',
      headers,
      body,
      signal,
    });
    return { status: response.status, body: await response.text() };
  }

  private async releaseRuntimeLease(
    lease: RuntimeLease | undefined,
    assignment: BridgeAssignment,
  ): Promise<void> {
    if (lease?.release == null) return;
    try {
      await lease.release();
    } catch (error) {
      if (assignment.runtimeSessionId == null) throw error;
      throw await this.quarantineWorkspace(
        assignment.runtimeSessionId,
        `Stateful workspace ${assignment.runtimeSessionId} could not release its runtime lease`,
        error,
        assignment,
      );
    }
  }

  private async quarantineWorkspace(
    runtimeSessionId: string | undefined,
    message: string,
    cause?: unknown,
    assignment?: BridgeAssignment,
  ): Promise<BridgeWorkspaceQuarantinedError> {
    if (runtimeSessionId == null) {
      try {
        const unresolvedGuard =
          assignment == null
            ? this.options.workspaceMutationQuarantine
            : this.workspaceGuard(assignment);
        const guard =
          unresolvedGuard instanceof Promise
            ? await unresolvedGuard
            : unresolvedGuard;
        const mutationGuard =
          assignment != null && this.assignmentDetached(assignment)
            ? guard?.detached
            : guard;
        await mutationGuard?.quarantine(message, cause, assignment?.assignmentId);
        return new BridgeWorkspaceQuarantinedError(message, cause);
      } catch (error) {
        return new BridgeWorkspaceQuarantinedError(
          `${message}; durable workspace mutation quarantine could not be confirmed`,
          error,
        );
      }
    }
    try {
      await this.runtimeSupervisor.quarantine(runtimeSessionId, message, cause);
      return new BridgeWorkspaceQuarantinedError(message, cause);
    } catch (error) {
      return new BridgeWorkspaceQuarantinedError(
        `${message}; local runtime quarantine could not be confirmed`,
        error,
      );
    }
  }

  private async delay(ms: number, signal: AbortSignal): Promise<void> {
    await abortableDelay(ms, signal);
  }

  private async maintainRegistration(
    signal: AbortSignal,
    transientRetries = 0,
  ): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      const heartbeatIntervalMs = Math.max(
        MIN_REGISTRATION_HEARTBEAT_MS,
        Math.floor(this.registrationTtlMs / 2),
      );
      await this.delay(
        Math.max(0, this.lastRegisteredAtMs + heartbeatIntervalMs - Date.now()),
        signal,
      );
      if (signal.aborted) return;
      try {
        if (this.concurrentRunning) await this.refreshCredential(signal);
        await this.registerWithPolicy(
          signal,
          this.mutationGuardArmed || this.armedWorkspaces.size > 0,
        );
        failures = 0;
      } catch (error) {
        const terminal =
          error instanceof BridgeProtocolError &&
          (error.status === 401 ||
            error.status === 403 ||
            error.code === 'WORKER_FENCED' ||
            error.code === 'WORKER_QUARANTINED');
        if (failures >= transientRetries || terminal || signal.aborted)
          throw error;
        failures += 1;
        await this.delay(REGISTRATION_RETRY_DELAY_MS, signal);
      }
    }
  }

  private async rejectUnexecutedAssignment(
    assignment: BridgeAssignment,
    error: string,
    errorCode?: WorkspaceToolErrorCode,
  ): Promise<void> {
    const heartbeatController = new AbortController();
    const heartbeat = this.maintainRegistration(
      heartbeatController.signal,
      Number.POSITIVE_INFINITY,
    ).catch(() => undefined);
    try {
      await this.settleWithRetry(
        assignment,
        {
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          generation: assignment.generation,
          leaseToken: assignment.leaseToken,
          incarnationId: this.incarnationId,
          status: 'rejected',
          error,
          ...(errorCode == null ? {} : { errorCode: this.settlementErrorCode(errorCode) }),
        },
        Date.now() +
          Math.max(
            0,
            this.options.rejectionAckGraceMs ?? REJECTION_ACK_GRACE_MS,
          ),
      );
      if (assignment.workspaceLeaseSlot !== undefined) {
        try {
          await this.reportWorkspaceOwnership(assignment, 'workspace-cleanup');
        } catch (error) {
          throw new BridgeWorkspaceQuarantinedError(
            'Unexecuted workspace cleanup acknowledgement could not be confirmed',
            error,
            true,
          );
        }
      }
    } finally {
      heartbeatController.abort();
      await heartbeat;
    }
  }

  private assignmentUrl(assignment: BridgeAssignment, action: string): string {
    return (
      `${this.codeApiUrl}${bridgeWorkerPath(this.options.workerId)}` +
      `/assignments/${encodeURIComponent(assignment.assignmentId)}/${action}`
    );
  }

  /** An older Code API refuses a settlement carrying a code it does not know. */
  private settlementErrorCode(code: WorkspaceToolErrorCode): WorkspaceToolErrorCode {
    if (this.settlementErrorCodes.has(code)) return code;
    return WORKSPACE_TOOL_ERROR_CODE_FALLBACKS[code] ?? code;
  }

  /**
   * On a bad connection an answer can take longer than its read has left. The read changed nothing,
   * so the worker then refuses it: an answer that never arrives would block the workspace. Code API
   * still accepts a refusal for a while after the deadline.
   */
  private async settleRead(
    assignment: BridgeAssignment,
    settlement: BridgeSettlement,
    deadlineAtMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const answered = settlement.status === 'fulfilled';
    const reserveMs = answered
      ? Math.min(READ_REFUSAL_RESERVE_MS, Math.max(0, deadlineAtMs - Date.now()) / 4)
      : 0;
    try {
      return await this.settleWithRetry(assignment, settlement, deadlineAtMs - reserveMs, signal);
    } catch (error) {
      if (signal?.aborted === true || isRefusal(error)) throw error;
    }
    const { protocolVersion, generation, leaseToken, incarnationId } = settlement;
    const refusal: BridgeSettlement = answered
      ? {
          protocolVersion, generation, leaseToken, incarnationId,
          status: 'rejected',
          errorCode: 'EXECUTION_ABORTED',
          error: carriesPicture(assignment, settlement)
            ? 'The picture took too long to send. Read a smaller copy of it.'
            : 'The answer took too long to send. Try again, or ask for less at once.',
        }
      : settlement;
    try {
      await this.settleWithRetry(
        assignment,
        refusal,
        deadlineAtMs + (this.options.rejectionAckGraceMs ?? REJECTION_ACK_GRACE_MS),
        signal,
      );
    } catch (error) {
      // Refused because the answer did arrive and only its receipt was lost.
      if (!(answered && error instanceof BridgeProtocolError && error.code === 'ASSIGNMENT_FENCED')) throw error;
    }
  }

  private async settleWithRetry(
    assignment: BridgeAssignment,
    settlement: BridgeSettlement,
    deadlineAtMs: number,
    signal?: AbortSignal,
    workspaceMutationApplied = false,
  ): Promise<void> {
    const fulfilledWorkspaceMutation =
      workspaceMutationApplied &&
      settlement.status === 'fulfilled' &&
      (assignment.executionKind === 'workspace_programmatic' ||
        (assignment.executionKind === 'workspace_tool' &&
          isWorkspaceToolRequest(assignment.request) &&
          isWorkspaceMutationOperation(assignment.request.operation)));
    const picture = carriesPicture(assignment, settlement);
    if (signal?.aborted === true) {
      if (assignment.runtimeSessionId != null || fulfilledWorkspaceMutation) {
        throw await this.quarantineWorkspace(
          assignment.runtimeSessionId,
          assignment.runtimeSessionId != null
            ? `Stateful workspace ${assignment.runtimeSessionId} was quarantined before settlement during shutdown`
            : 'Worker stopped after a workspace mutation could not be settled during shutdown',
          signal.reason,
          assignment,
        );
      }
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException('aborted', 'AbortError');
    }
    const settlementController = new AbortController();
    const abortSettlement = (): void => settlementController.abort();
    signal?.addEventListener('abort', abortSettlement, { once: true });
    const deadlineTimer = setTimeout(
      () => settlementController.abort(),
      Math.max(0, deadlineAtMs - Date.now()),
    );
    let lastError: unknown;
    try {
      while (!settlementController.signal.aborted) {
        const sentAtRegistrationMs = this.lastRegisteredAtMs;
        try {
          await this.request<BridgeSettlementResponse>(
            this.assignmentUrl(assignment, 'settle'),
            settlement,
            settlementController.signal,
            undefined,
            picture ? { [BRIDGE_PICTURE_HEADER]: '1' } : undefined,
          );
          return;
        } catch (error) {
          lastError = error;
          if (signal?.aborted) break;
          const legacyErrorCode =
            settlement.status === 'rejected' && settlement.errorCode != null
              ? WORKSPACE_TOOL_ERROR_CODE_FALLBACKS[settlement.errorCode]
              : undefined;
          if (
            settlement.status === 'rejected' &&
            legacyErrorCode != null &&
            error instanceof BridgeProtocolError &&
            error.status === 400
          ) {
            /** A replica that predates the added code can still serve this settlement. */
            settlement = { ...settlement, errorCode: legacyErrorCode };
            continue;
          }
          if (
            error instanceof BridgeProtocolError &&
            error.status != null &&
            error.status < 500 &&
            error.status !== 408 &&
            error.status !== 429
          ) {
            if (
              error.code === 'ASSIGNMENT_FENCED' &&
              await this.renewedAfterLapse(sentAtRegistrationMs, settlementController.signal)
            )
              continue;
            if (
              (assignment.runtimeSessionId != null ||
                fulfilledWorkspaceMutation) &&
              settlement.status === 'fulfilled'
            ) {
              throw await this.quarantineWorkspace(
                assignment.runtimeSessionId,
                assignment.runtimeSessionId != null
                  ? `Stateful workspace ${assignment.runtimeSessionId} was quarantined after Code API rejected its fulfilled settlement`
                  : 'Worker stopped after Code API rejected a fulfilled workspace mutation settlement',
                error,
                assignment,
              );
            }
            throw error;
          }
          const remainingMs = deadlineAtMs - Date.now();
          if (remainingMs <= 0) break;
          await this.delay(
            Math.min(SETTLEMENT_RETRY_DELAY_MS, remainingMs),
            settlementController.signal,
          );
        }
      }
    } finally {
      clearTimeout(deadlineTimer);
      signal?.removeEventListener('abort', abortSettlement);
    }
    if (
      (assignment.runtimeSessionId != null || fulfilledWorkspaceMutation) &&
      settlement.status === 'fulfilled'
    ) {
      throw await this.quarantineWorkspace(
        assignment.runtimeSessionId,
        assignment.runtimeSessionId != null
          ? `Stateful workspace ${assignment.runtimeSessionId} was quarantined after ambiguous settlement delivery`
          : 'Worker stopped after ambiguous workspace mutation settlement delivery',
        lastError,
        assignment,
      );
    }
    if (lastError instanceof Error) throw lastError;
    throw new BridgeProtocolError('Bridge settlement deadline expired');
  }

  private async watchCancellation(
    assignment: BridgeAssignment,
    executionController: AbortController,
    signal: AbortSignal,
  ): Promise<void> {
    /** A cancellation a lapsed registration may explain stays pending through one more poll, even once the command finished. */
    let confirming = false;
    while (!executionController.signal.aborted && (confirming || !signal.aborted)) {
      if (!confirming) {
        try {
          await this.delay(
            Math.max(
              1,
              this.options.cancellationPollIntervalMs ??
                DEFAULT_CANCELLATION_POLL_INTERVAL_MS,
            ),
            signal,
          );
        } catch (error) {
          if (signal.aborted || executionController.signal.aborted) return;
          throw error;
        }
        if (signal.aborted || executionController.signal.aborted) return;
      }
      const pollController = new AbortController();
      const abortPoll = (): void => pollController.abort();
      if (!confirming) signal.addEventListener('abort', abortPoll, { once: true });
      executionController.signal.addEventListener('abort', abortPoll, {
        once: true,
      });
      const timeout = setTimeout(
        abortPoll,
        Math.max(
          1,
          this.options.cancellationTransportTimeoutMs ??
            DEFAULT_CANCELLATION_TRANSPORT_TIMEOUT_MS,
        ),
      );
      const sentAtRegistrationMs = this.lastRegisteredAtMs;
      try {
        const response = await this.request<{ cancelled: boolean }>(
          this.assignmentUrl(assignment, 'cancellation'),
          {
            protocolVersion: BRIDGE_PROTOCOL_VERSION,
            incarnationId: this.incarnationId,
          },
          pollController.signal,
          (response) => {
            // Once response headers arrive, drain the bounded body before a
            // successful execution can settle. Otherwise a cancellation=true
            // response racing command completion can be discarded. The
            // transport timer and execution signal still cap the drain.
            if (response.ok || response.status === 404) {
              signal.removeEventListener('abort', abortPoll);
            }
          },
        );
        if (response.cancelled) {
          if (!confirming && (await this.renewedAfterLapse(sentAtRegistrationMs, executionController.signal))) {
            confirming = true;
            continue;
          }
          executionController.abort();
          return;
        }
        confirming = false;
      } catch (error) {
        // A cancellation the confirmation poll could not overturn stands.
        if (confirming || (error instanceof BridgeProtocolError && error.status === 404)) {
          executionController.abort();
          return;
        }
        if (signal.aborted) return;
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', abortPoll);
        executionController.signal.removeEventListener('abort', abortPoll);
      }
    }
  }

  private async request<T>(
    url: string,
    body: object,
    signal?: AbortSignal,
    onResponseHeaders?: (response: Response) => void,
    headers?: Record<string, string>,
  ): Promise<T> {
    const requestBody = JSON.stringify(body);
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        ...headers,
        ...this.authorizationHeaders(url, requestBody),
        'Content-Type': 'application/json',
      },
      body: requestBody,
      signal,
    });
    onResponseHeaders?.(response);
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      if (response.ok) throw error;
      payload = {};
    }
    if (!response.ok) {
      const errorPayload =
        typeof payload === 'object' && payload !== null ? payload : {};
      throw new BridgeProtocolError(
        errorMessage(errorPayload) ??
          `Bridge request failed with HTTP ${response.status}`,
        response.status,
        errorCode(errorPayload),
      );
    }
    return payload as T;
  }

  private authorizationHeaders(
    url: string,
    body: string,
  ): Record<string, string> {
    const identity = this.options.identity;
    if (identity == null) {
      return { Authorization: `Bearer ${this.options.token}` };
    }
    const timestamp = new Date().toISOString();
    const nonce = randomBytes(18).toString('base64url');
    const proof = {
      credential: identity.credential,
      method: 'POST',
      path: new URL(url).pathname,
      timestamp,
      nonce,
      body,
    };
    return {
      Authorization: `Bridge ${identity.credential}`,
      'X-LibreChat-Code-Timestamp': timestamp,
      'X-LibreChat-Code-Nonce': nonce,
      'X-LibreChat-Code-Signature': signBridgeRequest(
        identity.privateKey,
        proof,
      ),
    };
  }

  private async timedRequest<T>(
    url: string,
    body: object,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController();
    const abortRequest = (): void => controller.abort();
    if (signal?.aborted) {
      abortRequest();
    } else {
      signal?.addEventListener('abort', abortRequest, { once: true });
    }
    const timeout = setTimeout(abortRequest, timeoutMs);
    try {
      return await this.request<T>(url, body, controller.signal);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abortRequest);
    }
  }
}
