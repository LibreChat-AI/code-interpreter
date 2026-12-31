import { timingSafeEqual } from 'crypto';

import { json, Router } from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { BridgeWorkerRegistration } from '../../../packages/code/src/protocol';
import type { BridgePrincipalType, BridgeWorkerBinding } from './pairing';
import type { CodeBridgeAssignment, CodeBridgeSettlement } from './store';

import {
  BROWSER_ENROLLMENT_PROTOCOL_VERSION,
  isBrowserEnrollmentApproval,
  isBrowserEnrollmentRedemption,
  isBrowserEnrollmentStatusRequest,
} from '../../../packages/code/src/browser-enrollment-protocol';
import {
  BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS,
  BRIDGE_PROTOCOL_VERSION,
  isValidBridgeWorkerCapabilities,
  isValidBridgeWorkerId,
  isWorkspaceToolErrorCode,
  WORKSPACE_EDIT_FILE_FEATURES,
} from '../../../packages/code/src/protocol';
import { BridgePairingError, RedisBridgePairingStore } from './pairing';
import { BridgeStoreError, RedisBridgeStore, carriesPicture } from './store';
import { pictureIntake } from './picture-intake';
import { aboveLimit, knownFields, tooLarge } from './settlement';
import { splitCheckpointSettlement } from './checkpoint';
import { parseCheckpointProofRequest } from './checkpoint-proof';

const INCARNATION_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const MAX_LEASE_WAIT_MS = 30_000;
/** Pairing, enrollment, recovery and operator requests are a few fields; so is most of what a worker sends. */
const CONTROL_BODY_BYTES = 64 * 1024;
const DEFAULT_WORK_BODY_LIMIT = '50mb';
/** Bodies with pictures one process holds at a time: four of the largest, or many ordinary screenshots. */
const PICTURE_INTAKE_BYTES = 64 * 1024 * 1024;
/** A read has 30 seconds in all, so a picture that takes longer to arrive comes too late anyway. */
const PICTURE_ARRIVAL_MS = 30_000;
/** A registration names at most 32 workspaces and a few lists of features. */
const REGISTRATION_BODY_BYTES = 1024 * 1024;
const BRIDGE_BINDING_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PRINCIPAL_TYPES = new Set<BridgePrincipalType>([
  'deployment',
  'tenant',
  'user',
  'role',
  'group',
]);

export type BridgeAuthMode = 'static' | 'paired';

export interface BridgeRouterOptions {
  enabled?: boolean;
  store: RedisBridgeStore;
  pairings: RedisBridgePairingStore;
  authMode: BridgeAuthMode;
  adminToken: string;
  configuredWorkerId?: string;
  allowDynamicWorkers?: boolean;
  maxCommandTimeoutMs?: number;
  /** Offer `import_file`; true only when this Code API can mint its egress grant. */
  workspaceImportFile?: boolean;
  /** Largest body a worker may send, as Express reads it. */
  bodyLimit?: string | number;
  /** Largest answer kept for a run, in bytes as it is stored. 0 or absent is no limit. */
  resultMaxBytes?: number;
}

function sameToken(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return (
    leftBuffer.length === rightBuffer.length &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
}

/** Whether the headers bound the body to the control size as sent: a stated length, no chunks, no compression. */
function controlSized(req: Request): boolean {
  if (req.header('Transfer-Encoding') != null) return false;
  if ((req.header('Content-Encoding') ?? 'identity').toLowerCase() !== 'identity') return false;
  return Number(req.header('Content-Length')) <= CONTROL_BODY_BYTES;
}

function validWorkerId(value: string): boolean {
  return isValidBridgeWorkerId(value);
}

function validIncarnationId(value: unknown): value is string {
  return typeof value === 'string' && INCARNATION_ID_PATTERN.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseBinding(value: unknown): BridgeWorkerBinding | undefined {
  if (!isRecord(value) || !isRecord(value.principal)) return undefined;
  const { tenantId, principal } = value;
  if (
    typeof tenantId !== 'string' ||
    !BRIDGE_BINDING_ID_PATTERN.test(tenantId) ||
    typeof principal.type !== 'string' ||
    !PRINCIPAL_TYPES.has(principal.type as BridgePrincipalType) ||
    typeof principal.id !== 'string' ||
    !BRIDGE_BINDING_ID_PATTERN.test(principal.id)
  ) {
    return undefined;
  }
  return {
    tenantId,
    principal: {
      type: principal.type as BridgePrincipalType,
      id: principal.id,
    },
  };
}

function asyncRoute(
  handler: (req: Request, res: Response) => Promise<void>,
): RequestHandler {
  return (req, res, next) => {
    void handler(req, res).catch(next);
  };
}

function sendStoreError(error: BridgeStoreError, res: Response): void {
  const status =
    error.code === 'ASSIGNMENT_NOT_FOUND'
      ? 404
      : error.code === 'WORKER_UNAUTHORIZED'
        ? 403
      : error.code === 'WORKER_BUSY'
        ? 503
        : 409;
  res.status(status).json({ error: error.message, code: error.code });
}

function isSettlement(value: unknown): value is CodeBridgeSettlement {
  if (!isRecord(value)) return false;
  if (
    value.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
    typeof value.generation !== 'number' ||
    !Number.isSafeInteger(value.generation) ||
    value.generation < 1 ||
    typeof value.leaseToken !== 'string' ||
    value.leaseToken.length < 32 ||
    !validIncarnationId(value.incarnationId)
  ) {
    return false;
  }
  if (value.status === 'rejected') {
    return (
      typeof value.error === 'string' &&
      value.error.length <= 4096 &&
      (value.errorCode === undefined ||
        isWorkspaceToolErrorCode(value.errorCode))
    );
  }
  return (
    value.status === 'fulfilled' &&
    typeof value.result === 'object' &&
    value.result !== null
  );
}

export function createBridgeRouter(options: BridgeRouterOptions): Router {
  const router = Router();
  if (options.enabled === false) return router;
  if (
    options.maxCommandTimeoutMs !== undefined &&
    (!Number.isSafeInteger(options.maxCommandTimeoutMs) || options.maxCommandTimeoutMs < 1)
  ) {
    throw new RangeError('Workspace command timeout must be a positive safe integer');
  }
  const maxCommandTimeoutMs =
    options.maxCommandTimeoutMs == null
      ? undefined
      : Math.min(options.maxCommandTimeoutMs, BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS);

  const configuredWorker = (workerId: string): boolean =>
    options.allowDynamicWorkers === true ||
    (options.configuredWorkerId != null &&
      options.configuredWorkerId !== '' &&
      workerId === options.configuredWorkerId);

  const control = json({ limit: CONTROL_BODY_BYTES });
  const work = json({ limit: options.bodyLimit ?? DEFAULT_WORK_BODY_LIMIT });
  const registration = json({ limit: REGISTRATION_BODY_BYTES });
  const resultMaxBytes = options.resultMaxBytes ?? 0;
  const pictures = pictureIntake(PICTURE_INTAKE_BYTES, PICTURE_ARRIVAL_MS);

  const bearerToken = (req: Request): string =>
    req
      .header('Authorization')
      ?.match(/^Bearer\s+(.+)$/i)?.[1]
      ?.trim() ?? '';

  const bridgeCredential = (req: Request): string =>
    req
      .header('Authorization')
      ?.match(/^Bridge\s+(.+)$/i)?.[1]
      ?.trim() ?? '';

  const adminAuth = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    if (!options.adminToken) {
      res.status(503).json({ error: 'Code bridge is not configured' });
      return;
    }
    const token = bearerToken(req);
    if (!token || !sameToken(token, options.adminToken)) {
      res.status(401).json({ error: 'Invalid code bridge administrator token' });
      return;
    }
    next();
  };

  const staticWorkerAuth = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    const token = bearerToken(req);
    if (!token || !sameToken(token, options.adminToken)) {
      res.status(401).json({ error: 'Invalid code bridge worker token' });
      return;
    }
    next();
  };

  const pairedWorkerAuth = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    const workerId =
      req.params.workerId ||
      (isRecord(req.body) && typeof req.body.workerId === 'string'
        ? req.body.workerId
        : '');
    const credential = bridgeCredential(req);
    const timestamp = req.header('X-LibreChat-Code-Timestamp') ?? '';
    const nonce = req.header('X-LibreChat-Code-Nonce') ?? '';
    const signature = req.header('X-LibreChat-Code-Signature') ?? '';
    if (
      !validWorkerId(workerId) ||
      !credential ||
      !timestamp ||
      !nonce ||
      !signature
    ) {
      res.status(401).json({ error: 'Invalid paired worker authorization' });
      return;
    }
    void options.pairings
      .authorize({
        workerId,
        credential,
        method: req.method,
        path: req.originalUrl.split('?')[0],
        timestamp,
        nonce,
        body: JSON.stringify(req.body ?? {}),
        signature,
      })
      .then((authorization) => {
        res.locals.bridgeWorkerAuthorization = authorization;
        next();
      })
      .catch((error: unknown) => {
        if (error instanceof BridgePairingError) {
          res.status(401).json({ error: error.message, code: error.code });
          return;
        }
        next(error);
      });
  };

  /**
   * A paired worker signs its body, so the body is read before the proof is
   * checked. A body above the control size is read only for a credential this
   * server holds; smaller ones cost one read either way.
   */
  const heldCredential: RequestHandler = (req, res, next) => {
    if (controlSized(req)) {
      next();
      return;
    }
    const credential = bridgeCredential(req);
    if (!credential) {
      res.status(401).json({ error: 'Invalid paired worker authorization' });
      return;
    }
    void options.pairings.holds(credential).then((held) => {
      if (held) {
        next();
        return;
      }
      res.status(401).json({
        error: 'Worker credential is invalid or expired',
        code: 'CREDENTIAL_INVALID',
      });
    }, next);
  };

  const worker = (body: RequestHandler): RequestHandler[] =>
    options.authMode === 'paired'
      ? [heldCredential, pictures, body, pairedWorkerAuth]
      : [staticWorkerAuth, pictures, body];
  const workerAuth = worker(work);

  const browserEnrollmentEnabled = options.authMode === 'paired' &&
    options.pairings.recoveryEnabled && options.allowDynamicWorkers === true &&
    options.adminToken.length > 0;

  const browserEnrollmentAvailable: RequestHandler = (_req, res, next) => {
    if (!browserEnrollmentEnabled) {
      res.status(404).json({ error: 'Browser enrollment is disabled' });
      return;
    }
    next();
  };

  const sendEnrollmentError = (error: unknown, res: Response): void => {
    if (!(error instanceof BridgePairingError)) throw error;
    if (error.code === 'RECOVERY_RATE_LIMITED') {
      res.set('Retry-After', '60').status(429).json({ error: error.message, code: error.code });
      return;
    }
    res.status(error.code === 'PROOF_INVALID' ? 401 : 409)
      .json({ error: error.message, code: error.code });
  };

  router.get('/enrollments/capabilities', adminAuth, browserEnrollmentAvailable, (_req, res) => {
    res.json({
      browserEnrollmentVersion: BROWSER_ENROLLMENT_PROTOCOL_VERSION,
      serverId: options.pairings.recoveryServerId,
    });
  });

  router.post('/enrollments', adminAuth, browserEnrollmentAvailable, control, asyncRoute(async (req, res) => {
    if (!isBrowserEnrollmentApproval(req.body)) {
      res.status(400).json({ error: 'Invalid browser enrollment approval' });
      return;
    }
    try {
      res.json(await options.pairings.issueBrowserEnrollment(req.body));
    } catch (error) {
      sendEnrollmentError(error, res);
    }
  }));

  router.post('/enrollments/status', adminAuth, browserEnrollmentAvailable, control, asyncRoute(async (req, res) => {
    if (!isBrowserEnrollmentStatusRequest(req.body)) {
      res.status(400).json({ error: 'Invalid browser enrollment status request' });
      return;
    }
    try {
      res.json(await options.pairings.browserEnrollmentStatus(req.body));
    } catch (error) {
      sendEnrollmentError(error, res);
    }
  }));

  router.post('/enrollments/redeem', adminAuth, browserEnrollmentAvailable, control, asyncRoute(async (req, res) => {
    try {
      await options.pairings.limitBrowserEnrollmentPeer(req.socket.remoteAddress ?? '');
      if (!isBrowserEnrollmentRedemption(req.body)) {
        res.status(400).json({ error: 'Invalid browser enrollment redemption' });
        return;
      }
      const credential = await options.pairings.redeemBrowserEnrollment(req.body, options.adminToken);
      res.json({ protocolVersion: BROWSER_ENROLLMENT_PROTOCOL_VERSION, ...credential });
    } catch (error) {
      sendEnrollmentError(error, res);
    }
  }));

  router.post('/pairings', adminAuth, control, asyncRoute(async (req, res) => {
    if (options.authMode !== 'paired') {
      res.status(409).json({ error: 'Paired worker authentication is disabled' });
      return;
    }
    const workerId = isRecord(req.body) ? req.body.workerId : undefined;
    if (
      typeof workerId !== 'string' ||
      !validWorkerId(workerId) ||
      !configuredWorker(workerId)
    ) {
      res.status(400).json({ error: 'Invalid bridge worker ID' });
      return;
    }
    const hasBinding = isRecord(req.body) &&
      Object.prototype.hasOwnProperty.call(req.body, 'binding');
    const binding = isRecord(req.body) ? parseBinding(req.body.binding) : undefined;
    if (hasBinding && binding == null) {
      res.status(400).json({ error: 'Invalid bridge worker principal binding' });
      return;
    }
    if (options.allowDynamicWorkers === true && binding == null) {
      res.status(400).json({
        error: 'Dynamic bridge workers require a valid principal binding',
      });
      return;
    }
    const pairing = await options.pairings.issue(workerId, binding);
    res.json({ protocolVersion: BRIDGE_PROTOCOL_VERSION, ...pairing });
  }));

  router.post('/pairings/redeem', control, asyncRoute(async (req, res) => {
    if (options.authMode !== 'paired') {
      res.status(409).json({ error: 'Paired worker authentication is disabled' });
      return;
    }
    const redemption = req.body as unknown;
    if (
      !isRecord(redemption) ||
      redemption.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
      typeof redemption.workerId !== 'string' ||
      !validWorkerId(redemption.workerId) ||
      !configuredWorker(redemption.workerId) ||
      typeof redemption.code !== 'string' ||
      redemption.code.length < 16 ||
      typeof redemption.publicKey !== 'string' ||
      redemption.publicKey.length > 4096
    ) {
      res.status(400).json({ error: 'Invalid bridge pairing redemption' });
      return;
    }
    try {
      const credential = await options.pairings.redeem({
        workerId: redemption.workerId,
        code: redemption.code,
        publicKey: redemption.publicKey,
      });
      res.json({ protocolVersion: BRIDGE_PROTOCOL_VERSION, ...credential });
    } catch (error) {
      if (error instanceof BridgePairingError) {
        const status = error.code === 'PUBLIC_KEY_INVALID' ? 400 : 401;
        res.status(status).json({ error: error.message, code: error.code });
        return;
      }
      throw error;
    }
  }));

  const untrustedRecoveryLimit = (operation: 'challenge' | 'recover'): RequestHandler =>
    (req, res, next) => {
      if (options.authMode !== 'paired' || !options.pairings.recoveryEnabled) {
        next();
        return;
      }
      // req.ip trusts X-Forwarded-For in our server. Use the connection peer so
      // untrusted headers and arbitrary worker IDs cannot create new buckets.
      void options.pairings.limitUntrustedRecovery(req.socket.remoteAddress ?? '', operation)
        .then(() => next(), (error: unknown) => {
          if (error instanceof BridgePairingError && error.code === 'RECOVERY_RATE_LIMITED') {
            res.set('Retry-After', '60').status(429).json({ error: error.message, code: error.code });
            return;
          }
          next(error);
        });
    };

  router.post('/workers/:workerId/credentials/challenge', untrustedRecoveryLimit('challenge'), control, asyncRoute(async (req, res) => {
    if (options.authMode !== 'paired' || !options.pairings.recoveryEnabled) {
      res.status(404).json({ error: 'Machine recovery is disabled' });
      return;
    }
    const workerId = req.params.workerId;
    const body = isRecord(req.body) ? req.body : {};
    if (
      !validWorkerId(workerId) || !configuredWorker(workerId) ||
      body.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
      body.operation !== 'credential.challenge' ||
      typeof body.serverId !== 'string' || body.serverId.length > 256 ||
      body.workerId !== workerId ||
      typeof body.timestamp !== 'string' || body.timestamp.length > 64 ||
      typeof body.nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.nonce) ||
      typeof body.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(body.signature)
    ) {
      res.status(400).json({ error: 'Invalid machine recovery challenge request' });
      return;
    }
    try {
      const challenge = await options.pairings.createRecoveryChallenge(
        workerId,
        {
          operation: 'credential.challenge',
          serverId: body.serverId,
          workerId,
          timestamp: body.timestamp,
          nonce: body.nonce,
        },
        body.signature,
      );
      res.json({ protocolVersion: BRIDGE_PROTOCOL_VERSION, ...challenge });
    } catch (error) {
      if (error instanceof BridgePairingError) {
        res.status(error.code === 'RECOVERY_RATE_LIMITED' ? 429 : 401)
          .json({ error: error.message, code: error.code });
        return;
      }
      throw error;
    }
  }));

  router.post('/workers/:workerId/credentials/recover', untrustedRecoveryLimit('recover'), control, asyncRoute(async (req, res) => {
    if (options.authMode !== 'paired' || !options.pairings.recoveryEnabled) {
      res.status(404).json({ error: 'Machine recovery is disabled' });
      return;
    }
    const workerId = req.params.workerId;
    const body = isRecord(req.body) ? req.body : {};
    if (
      !validWorkerId(workerId) || !configuredWorker(workerId) ||
      body.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
      body.operation !== 'credential.recover' ||
      typeof body.serverId !== 'string' || body.serverId.length > 256 ||
      typeof body.enrollmentGeneration !== 'string' ||
      !/^[A-Za-z0-9_-]{24}$/.test(body.enrollmentGeneration) ||
      typeof body.challenge !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(body.challenge) ||
      typeof body.expiresAt !== 'string' || body.expiresAt.length > 64 ||
      typeof body.signature !== 'string' ||
      !/^[A-Za-z0-9_-]{86}$/.test(body.signature)
    ) {
      res.status(400).json({ error: 'Invalid machine recovery proof' });
      return;
    }
    try {
      const credential = await options.pairings.recoverCredential(
        workerId,
        {
          operation: 'credential.recover',
          serverId: body.serverId,
          workerId,
          enrollmentGeneration: body.enrollmentGeneration,
          challenge: body.challenge,
          expiresAt: body.expiresAt,
        },
        body.signature,
      );
      res.json({ protocolVersion: BRIDGE_PROTOCOL_VERSION, ...credential });
    } catch (error) {
      if (error instanceof BridgePairingError) {
        res.status(error.code === 'RECOVERY_RATE_LIMITED' ? 429 : 401)
          .json({ error: error.message, code: error.code });
        return;
      }
      throw error;
    }
  }));

  router.post(
    '/workers/:workerId/revoke',
    adminAuth,
    asyncRoute(async (req, res) => {
      if (
        !validWorkerId(req.params.workerId) ||
        !configuredWorker(req.params.workerId)
      ) {
        res.status(400).json({ error: 'Invalid bridge worker ID' });
        return;
      }
      await options.pairings.revoke(req.params.workerId);
      res.json({ protocolVersion: BRIDGE_PROTOCOL_VERSION, revoked: true });
    }),
  );

  router.post('/workers/:workerId/recover-stopped', adminAuth, control, asyncRoute(async (req, res) => {
    const workerId = req.params.workerId;
    const body = req.body;
    if (!validWorkerId(workerId) || !configuredWorker(workerId) || !isRecord(body) ||
      !validIncarnationId(body.incarnationId) || body.confirmStopped !== true) {
      res.status(400).json({ error: 'Restart recovery requires the previous incarnation and explicit confirmation it stopped' });
      return;
    }
    try {
      await options.store.recoverStoppedWorker(workerId, body.incarnationId);
      res.json({ protocolVersion: BRIDGE_PROTOCOL_VERSION, recovered: true });
    } catch (error) {
      if (!(error instanceof BridgeStoreError)) throw error;
      res.status(409).json({ error: error.message, code: error.code });
    }
  }));

  router.get(
    '/workers/:workerId/status',
    adminAuth,
    asyncRoute(async (req, res) => {
      const workerId = req.params.workerId;
      if (!validWorkerId(workerId) || !configuredWorker(workerId)) {
        res.status(400).json({ error: 'Invalid bridge worker ID' });
        return;
      }
      const status = await options.store.workerStatus(workerId);
      const supportsCommands =
        status.capabilities?.workspaceTools?.operations.includes('execute_command') === true;
      res.json({
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        workerId,
        ...status,
        ...(supportsCommands && maxCommandTimeoutMs != null ? { maxCommandTimeoutMs } : {}),
      });
    }),
  );

router.post(
  '/workers/register',
  worker(registration),
  asyncRoute(async (req, res) => {
    const registration = req.body as unknown;
    if (
      !isRecord(registration) ||
      registration.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
      typeof registration.workerId !== 'string' ||
      !validWorkerId(registration.workerId) ||
      !validIncarnationId(registration.incarnationId) ||
      !isValidBridgeWorkerCapabilities(registration.capabilities)
    ) {
      res.status(400).json({ error: 'Invalid bridge worker registration' });
      return;
    }
    if (
      !configuredWorker(registration.workerId)
    ) {
      res.status(403).json({
        error: 'Worker is not authorized for this Code API deployment',
      });
      return;
    }
    const authorization = options.authMode === 'paired'
      ? res.locals.bridgeWorkerAuthorization as Awaited<ReturnType<RedisBridgePairingStore['authorize']>>
      : undefined;
    const trustedRegistration: BridgeWorkerRegistration & {
      binding?: BridgeWorkerBinding;
      credentialId?: string;
      identityId?: string;
    } = {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      workerId: registration.workerId,
      incarnationId: registration.incarnationId,
      capabilities: registration.capabilities,
      ...(authorization?.credentialId != null
        ? { credentialId: authorization.credentialId }
        : {}),
      ...(authorization?.identityId != null
        ? { identityId: authorization.identityId }
        : {}),
      ...(authorization?.binding != null
        ? { binding: authorization.binding }
        : {}),
    };
    try {
      const registrationGeneration = await options.store.register(
        trustedRegistration,
        authorization,
      );
      res.json({
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        workerId: registration.workerId,
        incarnationId: registration.incarnationId,
        registrationGeneration,
        registeredAt: new Date().toISOString(),
        leaseTtlMs: 60_000,
      workspaceLeaseSlots: options.store.workspaceLeaseCapacity(
        registration.capabilities.workspaceLeaseSlots,
      ),
        supportedWorkspaceToolOperations: [
          'read_file',
          'search_text',
          'list_files',
          'write_file',
          'preview_edit',
          'edit_file',
          'execute_command',
          'create_worktree',
          'remove_worktree',
          ...(options.workspaceImportFile === true ? ['import_file' as const] : []),
        ],
        supportedWorktreeOwnerScope: true,
        ...(options.store.offersCheckpointLeaseTicket(trustedRegistration, authorization)
          ? { supportedCheckpointLeaseTicketV1: true } : {}),
        supportedWorkspaceWriteFileModes: ['replace', 'create'],
        supportedWorkspaceEditFileModes: ['single', 'batch'],
        supportedWorkspaceEditFileFeatures: [...WORKSPACE_EDIT_FILE_FEATURES],
        supportedWorkspaceReadFileFeatures: ['image'],
        supportedWorkspaceListFileFeatures: ['after_path'],
        ...(options.store.laneGitEnabled || options.store.commandResourcesEnabled
          ? {
            supportedWorkspaceCommandResultFeatures: [
              ...(options.store.laneGitEnabled ? ['lane_git' as const] : []),
              ...(options.store.commandResourcesEnabled ? ['resources' as const] : []),
            ],
          }
          : {}),
        ...(options.store.detachedCommandsOffered
          ? { supportedWorkspaceCommandFeatures: ['detached'] }
          : {}),
        ...(options.store.commandSecretsEnabled ? { supportedWorkspaceCommandSecrets: true } : {}),
        supportedWorkspaceProgrammaticLanguages: ['bash'],
        supportedWorkspaceInstanceTypes: ['git_worktree'],
        supportedWorkspaceScopes: ['git_linked_worktree'],
        supportedWorkspaceToolErrorCodes: ['NOT_FOUND', 'WORKSPACE_INTERRUPTED', 'SECRETS_UNAVAILABLE', 'NOT_AN_IMAGE'],
      });
    } catch (error) {
      if (error instanceof BridgeStoreError) {
        sendStoreError(error, res);
        return;
      }
      throw error;
    }
  }),
);

router.post(
  '/workers/:workerId/ready',
  workerAuth,
  asyncRoute(async (req, res) => {
    const workerId = req.params.workerId;
    const body = isRecord(req.body) ? req.body : {};
    if (
      !validWorkerId(workerId) ||
      body.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
      !validIncarnationId(body.incarnationId) ||
      !Number.isSafeInteger(body.registrationGeneration) ||
      Number(body.registrationGeneration) < 1
    ) {
      res.status(400).json({
        error: 'Invalid bridge worker readiness confirmation',
      });
      return;
    }
    if (!configuredWorker(workerId)) {
      res.status(403).json({
        error: 'Worker is not authorized for this Code API deployment',
      });
      return;
    }
    try {
      await options.store.confirmReady(
        workerId,
        body.incarnationId,
        Number(body.registrationGeneration),
      );
      res.json({ protocolVersion: BRIDGE_PROTOCOL_VERSION, ready: true });
    } catch (error) {
      if (error instanceof BridgeStoreError) {
        sendStoreError(error, res);
        return;
      }
      throw error;
    }
  }),
);

router.post(
  '/workers/:workerId/workspaces/reset',
  workerAuth,
  asyncRoute(async (req, res) => {
    const workerId = req.params.workerId;
    const body = isRecord(req.body) ? req.body : {};
    if (
      !validWorkerId(workerId) ||
      body.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
      !validIncarnationId(body.incarnationId) ||
      typeof body.runtimeSessionId !== 'string' ||
      body.runtimeSessionId.trim().length === 0 ||
      body.runtimeSessionId.length > 512 ||
      body.confirmDiscarded !== true
    ) {
      res.status(400).json({
        error: 'Workspace reset requires confirmation of local discard',
      });
      return;
    }
    if (!configuredWorker(workerId)) {
      res.status(403).json({
        error: 'Worker is not authorized for this Code API deployment',
      });
      return;
    }
    try {
      const resetController = new AbortController();
      const abortReset = (): void => resetController.abort();
      req.once('aborted', abortReset);
      res.once('close', abortReset);
      try {
        await options.store.resetWorkspace(
          workerId,
          body.incarnationId,
          body.runtimeSessionId,
          resetController.signal,
        );
        if (!resetController.signal.aborted) {
          res.json({ protocolVersion: BRIDGE_PROTOCOL_VERSION, reset: true });
        }
      } finally {
        req.off('aborted', abortReset);
        res.off('close', abortReset);
      }
    } catch (error) {
      if (error instanceof BridgeStoreError) {
        sendStoreError(error, res);
        return;
      }
      throw error;
    }
  }),
);

router.post(
  '/workers/:workerId/lease',
  workerAuth,
  asyncRoute(async (req, res) => {
    const requestStartedAtMs = Date.now();
    const workerId = req.params.workerId;
    const body = isRecord(req.body) ? req.body : {};
    const requestedWait = Number(body.waitMs ?? 25_000);
    if (
      !validWorkerId(workerId) ||
      body.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
      !validIncarnationId(body.incarnationId) ||
      !Number.isFinite(requestedWait) ||
      requestedWait < 0 ||
      (body.checkpointLeaseTicketV1 !== undefined && body.checkpointLeaseTicketV1 !== true) ||
      (body.workspaceLeaseSlot !== undefined &&
        (!Number.isSafeInteger(body.workspaceLeaseSlot) ||
          Number(body.workspaceLeaseSlot) < 0 ||
          Number(body.workspaceLeaseSlot) >= 8))
    ) {
      res.status(400).json({ error: 'Invalid bridge lease request' });
      return;
    }
    if (!configuredWorker(workerId)) {
      res.status(403).json({
        error: 'Worker is not authorized for this Code API deployment',
      });
      return;
    }
    try {
      const leaseController = new AbortController();
      const abortLease = (): void => leaseController.abort();
      req.once('aborted', abortLease);
      res.once('close', abortLease);
      let assignment: CodeBridgeAssignment | undefined;
      try {
        const authorization = options.authMode === 'paired'
          ? res.locals.bridgeWorkerAuthorization as Awaited<ReturnType<RedisBridgePairingStore['authorize']>>
          : undefined;
        assignment = await options.store.lease(
          workerId,
          body.incarnationId,
          Math.min(requestedWait, MAX_LEASE_WAIT_MS),
          leaseController.signal,
          authorization?.identityId,
          body.workspaceLeaseSlot === undefined ? undefined : Number(body.workspaceLeaseSlot),
          body.checkpointLeaseTicketV1 === true ? authorization : undefined,
        );
        if (leaseController.signal.aborted) {
          if (assignment != null) await options.store.returnLease(assignment);
          return;
        }
        res.json({
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          serverElapsedMs: Math.max(0, Date.now() - requestStartedAtMs),
          assignment,
        });
      } finally {
        req.off('aborted', abortLease);
        res.off('close', abortLease);
      }
    } catch (error) {
      if (error instanceof BridgeStoreError) {
        sendStoreError(error, res);
        return;
      }
      throw error;
    }
  }),
);

// Not mounted by the production store. This route cannot settle, release or replay an assignment.
if (options.authMode === 'paired' && options.store.checkpointProofRetrievalEnabled) router.post(
  '/workers/:workerId/assignments/:assignmentId/checkpoint-proof',
  (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); },
  control,
  pairedWorkerAuth,
  asyncRoute(async (req, res) => {
    const { workerId, assignmentId } = req.params;
    const body = parseCheckpointProofRequest(req.body);
    if (body == null || !configuredWorker(workerId)) {
      res.json({ state: 'unavailable' });
      return;
    }
    const authorization = res.locals.bridgeWorkerAuthorization as Awaited<ReturnType<RedisBridgePairingStore['authorize']>>;
    res.json(await options.store.checkpointProof(workerId, assignmentId, body, authorization));
  }),
);

router.post(
  '/workers/:workerId/assignments/:assignmentId/ack',
  workerAuth,
  asyncRoute(async (req, res) => {
    const body = isRecord(req.body) ? req.body : {};
    if (
      body.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
      !validIncarnationId(body.incarnationId) ||
      !Number.isSafeInteger(body.generation) ||
      Number(body.generation) < 1 ||
      typeof body.leaseToken !== 'string' ||
      body.leaseToken.length < 32
    ) {
      res.status(400).json({ error: 'Invalid bridge lease acknowledgement' });
      return;
    }
    try {
      const acknowledgementController = new AbortController();
      const abortAcknowledgement = (): void =>
        acknowledgementController.abort();
      req.once('aborted', abortAcknowledgement);
      res.once('close', abortAcknowledgement);
      try {
        await options.store.acknowledgeLease(
          req.params.workerId,
          body.incarnationId,
          req.params.assignmentId,
          Number(body.generation),
          body.leaseToken,
          acknowledgementController.signal,
        );
        if (!acknowledgementController.signal.aborted) {
          res.json({ protocolVersion: BRIDGE_PROTOCOL_VERSION, accepted: true });
        }
      } finally {
        req.off('aborted', abortAcknowledgement);
        res.off('close', abortAcknowledgement);
      }
    } catch (error) {
      if (error instanceof BridgeStoreError) {
        sendStoreError(error, res);
        return;
      }
      throw error;
    }
  }),
);

router.post(
  [
    '/workers/:workerId/assignments/:assignmentId/settle',
    '/workers/:workerId/assignments/:assignmentId/quarantine',
    '/workers/:workerId/assignments/:assignmentId/workspace-cleanup',
  ],
  workerAuth,
  asyncRoute(async (req, res) => {
    const body = req.body as unknown;
    if (!isSettlement(body)) {
      res.status(400).json({ error: 'Invalid bridge settlement' });
      return;
    }
    // Do not forward candidates until the vote CAS can revalidate the paired credential.
    const answer = knownFields(splitCheckpointSettlement(body).settlement);
    // An answer above the limit is not kept: the run fails for its caller, and
    // the worker is answered as for any other outcome this API now holds, so
    // it neither repeats the answer nor treats its workspace as unconfirmed.
    const settlement = aboveLimit(answer, resultMaxBytes) ? tooLarge(answer) : answer;
    try {
      const settlementController = new AbortController();
      const abortSettlement = (): void => settlementController.abort();
      req.once('aborted', abortSettlement);
      res.once('close', abortSettlement);
      try {
        if (req.path.endsWith('/workspace-cleanup')) {
          await options.store.confirmWorkspaceCleanup(req.params.workerId, req.params.assignmentId,
            settlement, settlementController.signal,
            (res.locals.bridgeWorkerAuthorization as {identityId: string} | undefined)?.identityId,
            undefined, res.locals.bridgeWorkerAuthorization);
        } else {
          const settle = (): Promise<void> => options.store.settle(
            req.params.workerId,
            req.params.assignmentId,
            settlement,
            settlementController.signal,
            (
              res.locals.bridgeWorkerAuthorization as
                | { identityId: string }
                | undefined
            )?.identityId,
            req.path.endsWith('/quarantine'),
            undefined, res.locals.bridgeWorkerAuthorization,
          );
          await (carriesPicture(settlement) ? options.store.transferPicture(settle) : settle());
        }
        if (!settlementController.signal.aborted) {
          res.json({
            protocolVersion: BRIDGE_PROTOCOL_VERSION,
            accepted: true,
          });
        }
      } finally {
        req.off('aborted', abortSettlement);
        res.off('close', abortSettlement);
      }
    } catch (error) {
      if (error instanceof BridgeStoreError) {
        sendStoreError(error, res);
        return;
      }
      throw error;
    }
  }),
);

router.post(
  '/workers/:workerId/assignments/:assignmentId/cancellation',
  workerAuth,
  asyncRoute(async (req, res) => {
    const body = isRecord(req.body) ? req.body : {};
    if (
      body.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
      !validIncarnationId(body.incarnationId)
    ) {
      res.status(400).json({ error: 'Invalid bridge cancellation request' });
      return;
    }
    const cancellationController = new AbortController();
    const abortCancellation = (): void => cancellationController.abort();
    req.once('aborted', abortCancellation);
    res.once('close', abortCancellation);
    try {
      const cancelled = await options.store.cancelled(
        req.params.workerId,
        body.incarnationId,
        req.params.assignmentId,
        cancellationController.signal,
      );
      if (!cancellationController.signal.aborted) {
        res.json({ protocolVersion: BRIDGE_PROTOCOL_VERSION, cancelled });
      }
    } finally {
      req.off('aborted', abortCancellation);
      res.off('close', abortCancellation);
    }
  }),
);

  router.post(
    '/workers/:workerId/credentials/refresh',
    workerAuth,
    asyncRoute(async (req, res) => {
      try {
        const credential = await options.pairings.rotate(
          req.params.workerId,
          (
            res.locals.bridgeWorkerAuthorization as
              | { credentialId: string }
              | undefined
          )?.credentialId,
        );
        res.json({ protocolVersion: BRIDGE_PROTOCOL_VERSION, ...credential });
      } catch (error) {
        if (error instanceof BridgePairingError) {
          res.status(401).json({ error: error.message, code: error.code });
          return;
        }
        throw error;
      }
    }),
  );

  return router;
}
