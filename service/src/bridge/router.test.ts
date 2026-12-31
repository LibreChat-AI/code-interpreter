import { createServer, type Server } from 'http';

import { afterEach, describe, expect, test } from 'bun:test';
import express, { json } from 'express';
import RedisMock from 'ioredis-mock';

import type Redis from 'ioredis';

import {
  createBridgeIdentity,
  signBridgeRequest,
} from '../../../packages/code/src/identity';
import {
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS,
} from '../../../packages/code/src/protocol';
import { RedisBridgePairingStore } from './pairing';
import { createBridgeRouter } from './router';
import { RedisBridgeStore } from './store';

const redis = new RedisMock() as unknown as Redis;
let server: Server | undefined;

afterEach(async () => {
  server?.close();
  server = undefined;
  await redis.flushall();
});

describe('paired bridge HTTP API', () => {
  test('disabled bridges expose no HTTP routes', async () => {
    const app = express();
    app.use('/v1/bridge', createBridgeRouter({
      enabled: false,
      store: new RedisBridgeStore(redis),
      pairings: new RedisBridgePairingStore(redis),
      authMode: 'static',
      adminToken: '',
    }));
    server = createServer(app);
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address == null || typeof address === 'string') throw new Error('Expected TCP listener');
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/bridge/workers/test/status`);
    expect(response.status).toBe(404);
  });

  test('reports authenticated worker readiness without exposing identity or binding data', async () => {
    const store = new RedisBridgeStore(redis);
    const app = express();
    app.use(json());
    app.use(
      '/v1/bridge',
      createBridgeRouter({
        store,
        pairings: new RedisBridgePairingStore(redis),
        authMode: 'paired',
        adminToken: 'strong-administrator-bootstrap-token',
        allowDynamicWorkers: true,
      }),
    );
    server = createServer(app);
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address == null || typeof address === 'string') {
      throw new Error('Expected TCP listener');
    }
    const baseUrl = `http://127.0.0.1:${address.port}/v1/bridge`;
    const headers = { Authorization: 'Bearer strong-administrator-bootstrap-token' };

    const offline = await fetch(`${baseUrl}/workers/user-vm/status`, { headers });
    expect(offline.status).toBe(200);
    await expect(offline.json()).resolves.toEqual({
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      workerId: 'user-vm',
      online: false,
      ready: false,
    });

    const capabilities = {
      statefulWorkspace: true,
      sandboxProfile: 'native-srt',
      runtimes: ['bash'],
      requiresReadyConfirmation: true,
    };
    const registrationGeneration = await store.register({
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      workerId: 'user-vm',
      incarnationId: 'incarnation-00000001',
      capabilities,
      binding: {
        tenantId: 'tenant-1',
        principal: { type: 'user', id: 'user-1' },
      },
      credentialId: 'secret-credential-id',
      identityId: 'secret-identity-id',
    });

    const starting = await fetch(`${baseUrl}/workers/user-vm/status`, { headers });
    expect(starting.status).toBe(200);
    await expect(starting.json()).resolves.toMatchObject({
      workerId: 'user-vm',
      online: true,
      ready: false,
      capabilities,
    });
    expect(
      JSON.stringify(await (await fetch(`${baseUrl}/workers/user-vm/status`, { headers })).json()),
    ).not.toMatch(/tenant-1|user-1|secret-credential-id|secret-identity-id/);

    await store.confirmReady('user-vm', 'incarnation-00000001', registrationGeneration);
    const ready = await fetch(`${baseUrl}/workers/user-vm/status`, { headers });
    const status = (await ready.json()) as Record<string, unknown>;
    expect(status).toMatchObject({ workerId: 'user-vm', online: true, ready: true, capabilities });
    expect(status.leaseExpiresInMs).toBeNumber();

    const unauthorized = await fetch(`${baseUrl}/workers/user-vm/status`);
    expect(unauthorized.status).toBe(401);
  });

  test('advertises the effective server command timeout for command-capable workers', async () => {
    const store = new RedisBridgeStore(redis);
    const app = express();
    app.use(json());
    app.use(
      '/v1/bridge',
      createBridgeRouter({
        store,
        pairings: new RedisBridgePairingStore(redis),
        authMode: 'static',
        adminToken: 'strong-administrator-bootstrap-token',
        configuredWorkerId: 'command-worker',
        maxCommandTimeoutMs: 900_000,
      }),
    );
    server = createServer(app);
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address == null || typeof address === 'string') {
      throw new Error('Expected TCP listener');
    }
    await store.register({
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      workerId: 'command-worker',
      incarnationId: 'incarnation-00000001',
      capabilities: {
        statefulWorkspace: false,
        sandboxProfile: 'native-srt',
        runtimes: [],
        workspaceTools: {
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          operations: ['execute_command'],
          workspaces: [{ id: 'primary' }],
        },
      },
    });

    const response = await fetch(
      `http://127.0.0.1:${address.port}/v1/bridge/workers/command-worker/status`,
      { headers: { Authorization: 'Bearer strong-administrator-bootstrap-token' } },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      workerId: 'command-worker',
      maxCommandTimeoutMs: BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS,
    });
  });

  for (const [laneGit, resources] of [[false, true], [true, true], [false, false], [true, false]] as const) {
    const offered = [...(laneGit ? ['lane_git'] : []), ...(resources ? ['resources'] : [])];
    test(`registration offers ${offered.join(' and ') || 'no command result features'} with lane Git ${laneGit ? 'on' : 'off'} and resources ${resources ? 'on' : 'off'}`, async () => {
      const app = express();
      app.use(json());
      app.use(
        '/v1/bridge',
        createBridgeRouter({
          store: new RedisBridgeStore(
            redis, undefined, undefined, 1, laneGit,
            undefined, undefined, undefined, undefined, undefined, resources,
          ),
          pairings: new RedisBridgePairingStore(redis),
          authMode: 'static',
          adminToken: 'strong-administrator-bootstrap-token',
          configuredWorkerId: 'vm-1',
        }),
      );
      server = createServer(app);
      await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (address == null || typeof address === 'string') throw new Error('Expected TCP listener');
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/bridge/workers/register`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer strong-administrator-bootstrap-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          workerId: 'vm-1',
          incarnationId: 'incarnation-00000001',
          capabilities: {
            statefulWorkspace: false,
            sandboxProfile: 'nsjail',
            runtimes: [],
            workspaceTools: {
              protocolVersion: BRIDGE_PROTOCOL_VERSION,
              operations: ['read_file', 'execute_command'],
              workspaces: [{ id: 'primary' }],
              ...(offered.length > 0 ? { commandResultFeatures: offered } : {}),
            },
          },
        }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.supportedWorkspaceListFileFeatures).toEqual(['after_path']);
      if (offered.length > 0) expect(body.supportedWorkspaceCommandResultFeatures).toEqual(offered);
      else expect('supportedWorkspaceCommandResultFeatures' in body).toBe(false);
    });
  }

  for (const [ceiling, enabled] of [[1, true], [2, true], [2, false]] as const) {
    const offered = ceiling > 1 && enabled;
    test(`registration ${offered ? 'offers' : 'omits'} detached commands with a ceiling of ${ceiling} and the setting ${enabled ? 'on' : 'off'}`, async () => {
      const app = express();
      app.use(json());
      app.use(
        '/v1/bridge',
        createBridgeRouter({
          store: new RedisBridgeStore(redis, undefined, undefined, ceiling, false, enabled),
          pairings: new RedisBridgePairingStore(redis),
          authMode: 'static',
          adminToken: 'strong-administrator-bootstrap-token',
          configuredWorkerId: 'vm-1',
        }),
      );
      server = createServer(app);
      await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (address == null || typeof address === 'string') throw new Error('Expected TCP listener');
      const headers = {
        Authorization: 'Bearer strong-administrator-bootstrap-token',
        'Content-Type': 'application/json',
      };
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/bridge/workers/register`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          workerId: 'vm-1',
          incarnationId: 'incarnation-00000001',
          capabilities: {
            statefulWorkspace: false,
            sandboxProfile: 'native-srt',
            runtimes: [],
            requiresReadyConfirmation: true,
            workspaceLeaseSlots: 2,
            workspaceTools: {
              protocolVersion: BRIDGE_PROTOCOL_VERSION,
              operations: ['read_file', 'execute_command'],
              workspaces: [{ id: 'primary' }],
              commandFeatures: ['detached'],
            },
          },
        }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.workspaceLeaseSlots).toBe(ceiling);
      if (offered) expect(body.supportedWorkspaceCommandFeatures).toEqual(['detached']);
      else expect('supportedWorkspaceCommandFeatures' in body).toBe(false);

      const status = await fetch(`http://127.0.0.1:${address.port}/v1/bridge/workers/vm-1/status`, { headers });
      expect(status.status).toBe(200);
      await expect(status.json()).resolves.toMatchObject({
        workerId: 'vm-1',
        online: true,
        capabilities: {
          workspaceLeaseSlots: ceiling,
          workspaceTools: { commandFeatures: ['detached'] },
        },
      });
    });
  }

  for (const workspaceImportFile of [false, true]) {
    test(`registration ${workspaceImportFile ? 'offers' : 'omits'} import_file when grants ${workspaceImportFile ? 'can' : 'cannot'} be minted`, async () => {
      const app = express();
      app.use(json());
      app.use(
        '/v1/bridge',
        createBridgeRouter({
          store: new RedisBridgeStore(redis),
          pairings: new RedisBridgePairingStore(redis),
          authMode: 'static',
          adminToken: 'strong-administrator-bootstrap-token',
          configuredWorkerId: 'vm-1',
          workspaceImportFile,
        }),
      );
      server = createServer(app);
      await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (address == null || typeof address === 'string') throw new Error('Expected TCP listener');
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/bridge/workers/register`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer strong-administrator-bootstrap-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          workerId: 'vm-1',
          incarnationId: 'incarnation-00000001',
          capabilities: {
            statefulWorkspace: false,
            sandboxProfile: 'anthropic-srt',
            runtimes: [],
            workspaceTools: {
              protocolVersion: BRIDGE_PROTOCOL_VERSION,
              operations: ['read_file', 'write_file', 'import_file'],
              workspaces: [{ id: 'primary' }],
            },
          },
        }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { supportedWorkspaceToolOperations: string[] };
      expect(body.supportedWorkspaceToolOperations.includes('import_file')).toBe(workspaceImportFile);
    });
  }

  test('rejects a malformed optional binding for a configured worker', async () => {
    const app = express();
    app.use(json());
    app.use(
      '/v1/bridge',
      createBridgeRouter({
        store: new RedisBridgeStore(redis),
        pairings: new RedisBridgePairingStore(redis),
        authMode: 'paired',
        adminToken: 'strong-administrator-bootstrap-token',
        configuredWorkerId: 'vm-1',
      }),
    );
    server = createServer(app);
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address == null || typeof address === 'string') {
      throw new Error('Expected TCP listener');
    }

    const response = await fetch(
      `http://127.0.0.1:${address.port}/v1/bridge/pairings`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer strong-administrator-bootstrap-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'vm-1',
          binding: { tenantId: 'tenant-1', principal: { type: 'user' } },
        }),
      },
    );

    expect(response.status).toBe(400);
  });

  test('requires and persists a trusted principal binding for dynamic workers', async () => {
    const store = new RedisBridgeStore(redis);
    const app = express();
    app.use(json());
    app.use(
      '/v1/bridge',
      createBridgeRouter({
        store,
        pairings: new RedisBridgePairingStore(redis),
        authMode: 'paired',
        adminToken: 'strong-administrator-bootstrap-token',
        allowDynamicWorkers: true,
      }),
    );
    server = createServer(app);
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address == null || typeof address === 'string') {
      throw new Error('Expected TCP listener');
    }
    const baseUrl = `http://127.0.0.1:${address.port}/v1/bridge`;
    const unboundResponse = await fetch(`${baseUrl}/pairings`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer strong-administrator-bootstrap-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ workerId: 'user-vm' }),
    });
    expect(unboundResponse.status).toBe(400);

    const binding = {
      tenantId: 'tenant-1',
      principal: { type: 'user' as const, id: 'user-1' },
    };
    const pairingResponse = await fetch(`${baseUrl}/pairings`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer strong-administrator-bootstrap-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ workerId: 'user-vm', binding }),
    });
    const pairing = (await pairingResponse.json()) as { code: string };
    expect(pairingResponse.status).toBe(200);

    const identity = createBridgeIdentity();
    const redemptionResponse = await fetch(`${baseUrl}/pairings/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        workerId: 'user-vm',
        code: pairing.code,
        publicKey: identity.publicKey,
      }),
    });
    const issued = (await redemptionResponse.json()) as { credential: string };
    expect(redemptionResponse.status).toBe(200);

    const path = '/v1/bridge/workers/register';
    const body = JSON.stringify({
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      workerId: 'user-vm',
      incarnationId: 'incarnation-00000001',
      capabilities: {
        statefulWorkspace: false,
        sandboxProfile: 'nsjail',
        runtimes: ['bash'],
      },
      binding: {
        tenantId: 'tenant-2',
        principal: { type: 'user', id: 'attacker-selected-user' },
      },
    });
    const proof = {
      credential: issued.credential,
      method: 'POST',
      path,
      timestamp: new Date().toISOString(),
      nonce: 'dynamic-registration-nonce',
      body,
    };
    const registrationResponse = await fetch(
      `http://127.0.0.1:${address.port}${path}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bridge ${issued.credential}`,
          'Content-Type': 'application/json',
          'X-LibreChat-Code-Timestamp': proof.timestamp,
          'X-LibreChat-Code-Nonce': proof.nonce,
          'X-LibreChat-Code-Signature': signBridgeRequest(
            identity.privateKey,
            proof,
          ),
        },
        body,
      },
    );
    expect(registrationResponse.status).toBe(200);
    await expect(
      store.dispatch({
        workerId: 'user-vm',
        tenantId: binding.tenantId,
        requireTenantBinding: true,
        body: { language: 'bash' } as never,
        headers: {},
        runtimeSessionId: 'stateful-session',
        deadlineAtMs: Date.now() + 1_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'WORKER_MISMATCH' });

    await expect(
      store.dispatch({
        workerId: 'user-vm',
        tenantId: 'tenant-2',
        requireTenantBinding: true,
        body: { language: 'bash' } as never,
        headers: {},
        deadlineAtMs: Date.now() + 1_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'WORKER_UNAUTHORIZED' });
  });

  test('pairs a worker and accepts its proof-of-possession registration', async () => {
    const app = express();
    const store = new RedisBridgeStore(redis);
    app.use(json());
    app.use(
      '/v1/bridge',
      createBridgeRouter({
        store,
        pairings: new RedisBridgePairingStore(redis),
        authMode: 'paired',
        adminToken: 'strong-administrator-bootstrap-token',
        configuredWorkerId: 'vm-1',
      }),
    );
    server = createServer(app);
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address == null || typeof address === 'string') {
      throw new Error('Expected TCP listener');
    }
    const baseUrl = `http://127.0.0.1:${address.port}/v1/bridge`;
    const pairingResponse = await fetch(`${baseUrl}/pairings`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer strong-administrator-bootstrap-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ workerId: 'vm-1' }),
    });
    const pairing = (await pairingResponse.json()) as { code: string };
    expect(pairingResponse.status).toBe(200);

    const identity = createBridgeIdentity();
    const redemptionResponse = await fetch(`${baseUrl}/pairings/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        workerId: 'vm-1',
        code: pairing.code,
        publicKey: identity.publicKey,
      }),
    });
    const issued = (await redemptionResponse.json()) as {
      credential: string;
    };
    expect(redemptionResponse.status).toBe(200);

    const path = '/v1/bridge/workers/register';
    const body = JSON.stringify({
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      workerId: 'vm-1',
      incarnationId: 'incarnation-00000001',
      capabilities: {
        statefulWorkspace: true,
        sandboxProfile: 'nsjail',
        runtimes: ['bash'],
      },
    });
    const proof = {
      credential: issued.credential,
      method: 'POST',
      path,
      timestamp: new Date().toISOString(),
      nonce: 'http-registration-nonce',
      body,
    };
    const headers = {
      Authorization: `Bridge ${issued.credential}`,
      'Content-Type': 'application/json',
      'X-LibreChat-Code-Timestamp': proof.timestamp,
      'X-LibreChat-Code-Nonce': proof.nonce,
      'X-LibreChat-Code-Signature': signBridgeRequest(
        identity.privateKey,
        proof,
      ),
    };
    const registrationUrl = `http://127.0.0.1:${address.port}${path}`;
    const registrationResponse = await fetch(registrationUrl, {
      method: 'POST',
      headers,
      body,
    });

    expect(registrationResponse.status).toBe(200);
    await expect(registrationResponse.json()).resolves.toMatchObject({
      workerId: 'vm-1',
      incarnationId: 'incarnation-00000001',
      registrationGeneration: 1,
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
      ],
      supportedWorktreeOwnerScope: true,
      supportedWorkspaceWriteFileModes: ['replace', 'create'],
      supportedWorkspaceEditFileModes: ['single', 'batch'],
      supportedWorkspaceEditFileFeatures: [
        'expected_base_sha256',
        'tolerant_match',
        'replace_all',
      ],
      supportedWorkspaceReadFileFeatures: ['image'],
      supportedWorkspaceListFileFeatures: ['after_path'],
      supportedWorkspaceCommandSecrets: true,
      supportedWorkspaceToolErrorCodes: ['NOT_FOUND', 'WORKSPACE_INTERRUPTED', 'SECRETS_UNAVAILABLE', 'NOT_AN_IMAGE'],
    });

    const crossDeploymentRevoke = await fetch(
      `${baseUrl}/workers/another-deployments-worker/revoke`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer strong-administrator-bootstrap-token',
          'Content-Type': 'application/json',
        },
        body: '{}',
      },
    );
    expect(crossDeploymentRevoke.status).toBe(400);

    const replayResponse = await fetch(registrationUrl, {
      method: 'POST',
      headers,
      body,
    });
    expect(replayResponse.status).toBe(401);
    await expect(replayResponse.json()).resolves.toMatchObject({
      code: 'PROOF_REPLAYED',
    });

    const revokeResponse = await fetch(`${baseUrl}/workers/vm-1/revoke`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer strong-administrator-bootstrap-token',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    expect(revokeResponse.status).toBe(200);
    await expect(
      store.register({
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        workerId: 'vm-1',
        incarnationId: 'incarnation-00000001',
        capabilities: {
          statefulWorkspace: true,
          sandboxProfile: 'nsjail',
          runtimes: ['bash'],
        },
      }),
    ).rejects.toMatchObject({ code: 'WORKER_FENCED' });
  });

  test('forwards pairing store failures to Express error middleware', async () => {
    const app = express();
    const pairings = new RedisBridgePairingStore(redis);
    pairings.issue = async () => {
      throw new Error('pairing store unavailable');
    };
    app.use(json());
    app.use(
      '/v1/bridge',
      createBridgeRouter({
        store: new RedisBridgeStore(redis),
        pairings,
        authMode: 'paired',
        adminToken: 'strong-administrator-bootstrap-token',
        configuredWorkerId: 'vm-1',
      }),
    );
    app.use(
      (
        error: Error,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        res.status(503).json({ error: error.message });
      },
    );
    server = createServer(app);
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address == null || typeof address === 'string') {
      throw new Error('Expected TCP listener');
    }

    const response = await fetch(
      `http://127.0.0.1:${address.port}/v1/bridge/pairings`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer strong-administrator-bootstrap-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ workerId: 'vm-1' }),
      },
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: 'pairing store unavailable',
    });
  });

  test('does not treat a missing configured worker ID as a wildcard', async () => {
    const app = express();
    app.use(json());
    app.use(
      '/v1/bridge',
      createBridgeRouter({
        store: new RedisBridgeStore(redis),
        pairings: new RedisBridgePairingStore(redis),
        authMode: 'paired',
        adminToken: 'strong-administrator-bootstrap-token',
      }),
    );
    server = createServer(app);
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address == null || typeof address === 'string') {
      throw new Error('Expected TCP listener');
    }

    const response = await fetch(
      `http://127.0.0.1:${address.port}/v1/bridge/pairings`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer strong-administrator-bootstrap-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ workerId: 'vm-1' }),
      },
    );

    expect(response.status).toBe(400);
  });
});
