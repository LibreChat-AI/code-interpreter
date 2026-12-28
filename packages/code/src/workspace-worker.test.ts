import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BridgeProtocolError } from './protocol.js';
import type { BridgeWorkspaceToolCapabilities, WorkspaceExecuteCommandRequest, WorkspaceToolRequest } from './protocol.js';
import { NativeProcessWorkspaceCommandSandbox } from './native-process.js';
import { BridgeWorker, BridgeWorkspaceQuarantinedError } from './worker.js';
import { SandboxWorkspaceTools, WorkspaceToolError } from './workspace.js';

const incarnationId = 'incarnation-00000001';

test('worker logs command failures locally and settles only their sanitized cause', async () => {
  for (const sink of ['sync', 'async', 'pending'] as const) {
  for (const operation of ['execute_command', 'list_files'] as const) {
    const events: unknown[] = [];
    let settlement: Record<string, unknown> | undefined;
    const capabilities = {
      protocolVersion: 1 as const,
      operations: ['execute_command' as const, 'list_files' as const],
      workspaces: [{ id: 'primary' }],
    };
    const worker = new BridgeWorker({
      codeApiUrl: 'https://code.example/v1', token: 'worker-secret', workerId: 'vm-1', incarnationId,
      sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
      capabilities: { statefulWorkspace: false, sandboxProfile: 'anthropic-srt', runtimes: [], workspaceTools: capabilities },
      workspaceTools: {
        capabilities, mutationFailuresAreAtomic: true,
        async execute() {
          throw new WorkspaceToolError('private error', 'COMMAND_UNAVAILABLE', false, false,
            { stage: 'credential_resolution', reason: 'credential_failed' });
        },
      },
      workspaceQuarantines: new Map([['primary', mutationQuarantine()]]),
      onCommandFailure(event) {
        events.push(event);
        if (sink === 'sync') throw new Error('private log sink error');
        if (sink === 'async') return Promise.reject(new Error('private log sink error'));
        return new Promise<void>(() => {});
      },
      fetchImpl: async (_input, init) => {
        settlement = JSON.parse(String(init?.body));
        return Response.json({ protocolVersion: 1, accepted: true });
      },
    });
    await worker.executeAndSettle({
      protocolVersion: 1, assignmentId: 'assignment-1', workerId: 'vm-1', incarnationId, generation: 4,
      leaseToken: 'lease-token-that-is-long-enough-for-testing', expiresAt: new Date(Date.now() + 5000).toISOString(),
      executionKind: 'workspace_tool',
      request: operation === 'execute_command'
        ? { protocolVersion: 1, operation, workspaceId: 'primary', command: 'echo secret' }
        : { protocolVersion: 1, operation, workspaceId: 'primary', path: '.' },
    });
    assert.equal(events.length, operation === 'execute_command' ? 1 : 0);
    if (events.length) assert.deepEqual(events[0], {
      event: 'workspace_command_unavailable', stage: 'credential_resolution', reason: 'credential_failed',
      assignmentId: 'assignment-1', workerId: 'vm-1', incarnationId, workspaceId: 'primary',
      operation: 'execute_command', mutationMayHaveCommitted: false, requiresQuarantine: false,
    });
    assert.equal(settlement?.status, 'rejected');
    assert.equal(settlement?.errorCode, 'COMMAND_UNAVAILABLE');
    assert.equal('diagnostic' in settlement!, false);
    if (operation === 'execute_command') {
      assert.deepEqual(settlement?.commandFailure, { stage: 'credential_resolution', reason: 'credential_failed' });
    } else assert.equal('commandFailure' in settlement!, false);
    assert.equal(JSON.stringify(events).includes('secret'), false);
  }
  }
});

test('worker settles a native executor failure with its cause but without its path or message', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'command-failure-settlement-'));
  const workspaceRoot = join(directory, 'missing-private-root');
  const sandbox = new NativeProcessWorkspaceCommandSandbox({ workspaceRoot });
  t.after(async () => {
    await sandbox.close();
    await rm(directory, { recursive: true, force: true });
  });
  const capabilities = {
    protocolVersion: 1 as const,
    operations: ['execute_command' as const],
    workspaces: [{ id: 'primary' }],
  };
  const events: unknown[] = [];
  let settlement: Record<string, unknown> | undefined;
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1', token: 'worker-secret', workerId: 'vm-1', incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: { statefulWorkspace: false, sandboxProfile: 'anthropic-srt', runtimes: [], workspaceTools: capabilities },
    workspaceTools: {
      capabilities, mutationFailuresAreAtomic: true,
      execute: request => sandbox.execute(request as WorkspaceExecuteCommandRequest),
    },
    workspaceQuarantines: new Map([['primary', mutationQuarantine()]]),
    onCommandFailure(event) {
      events.push(event);
    },
    fetchImpl: async (_input, init) => {
      settlement = JSON.parse(String(init?.body));
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });
  await worker.executeAndSettle({
    protocolVersion: 1, assignmentId: 'assignment-1', workerId: 'vm-1', incarnationId, generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing', expiresAt: new Date(Date.now() + 5000).toISOString(),
    executionKind: 'workspace_tool',
    request: { protocolVersion: 1, operation: 'execute_command', workspaceId: 'primary', command: 'echo token=secret' },
  });
  assert.deepEqual(settlement, {
    protocolVersion: 1,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    incarnationId,
    status: 'rejected',
    errorCode: 'COMMAND_UNAVAILABLE',
    error: 'Native executor request failed',
    commandFailure: { stage: 'sandbox_startup', reason: 'startup_failed', osCode: 'ENOENT', errorName: 'Error' },
  });
  assert.deepEqual(events, [{
    event: 'workspace_command_unavailable', stage: 'sandbox_startup', reason: 'startup_failed',
    osCode: 'ENOENT', errorName: 'Error', assignmentId: 'assignment-1', workerId: 'vm-1', incarnationId,
    workspaceId: 'primary', operation: 'execute_command', mutationMayHaveCommitted: false, requiresQuarantine: false,
  }]);
  const serialized = JSON.stringify(settlement);
  for (const leaked of [directory, 'missing-private-root', 'secret', 'echo']) {
    assert.equal(serialized.includes(leaked), false, leaked);
  }
});

test('instance advertisement requires a guard resolver even for reads and with base guards', () => {
  for (const operation of ['read_file', 'write_file'] as const) {
    const workspaceTools = { protocolVersion: 1 as const, operations: [operation], workspaces: [{ id: 'primary', workspaceInstances: ['git_worktree'] as ['git_worktree'] }] };
    assert.throws(() => new BridgeWorker({
      codeApiUrl: 'https://code.example/v1', token: 'worker-secret', workerId: 'vm-1', incarnationId,
      sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
      capabilities: { statefulWorkspace: false, sandboxProfile: 'anthropic-srt', runtimes: [], workspaceTools },
      workspaceQuarantines: new Map([['primary', mutationQuarantine()]]),
      workspaceTools: { capabilities: workspaceTools, async execute() { throw new Error('must not execute'); } },
    }), /instance capabilities require a durable quarantine resolver/);
  }
});

test('worker clears named actions when command execution is not negotiated', async () => {
  const workspaceTools = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const, 'execute_command' as const],
    workspaces: [{ id: 'primary', environment: { fingerprint: 'a'.repeat(64), actions: ['test'] } }],
  };
  const registrations: Array<typeof workspaceTools> = [];
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1', token: 'worker-secret', workerId: 'vm-1', incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: { statefulWorkspace: true, sandboxProfile: 'nsjail', runtimes: ['bash'], workspaceTools },
    workspaceMutationQuarantine: mutationQuarantine(),
    workspaceTools: { capabilities: workspaceTools, async execute() { throw new Error('not executed'); } },
    fetchImpl: async (_input, init) => {
      registrations.push(JSON.parse(String(init?.body)).capabilities.workspaceTools);
      return Response.json({ protocolVersion: 1, workerId: 'vm-1', incarnationId,
        registeredAt: new Date().toISOString(), leaseTtlMs: 60000, supportedWorkspaceToolOperations: ['read_file'] });
    },
  });
  await worker.register();
  assert.ok(registrations.length > 0);
  for (const registration of registrations) assert.deepEqual(registration.workspaces[0].environment.actions, []);
});

const listWorkspaceCapabilities = {
  protocolVersion: 1 as const,
  operations: [
    'read_file' as const,
    'search_text' as const,
    'list_files' as const,
  ],
  workspaces: [{ id: 'primary' }],
  listFileFeatures: ['after_path' as const],
};

function registrationResponse(
  supportsList: boolean,
  supportsPagination = false,
): Response {
  return Response.json({
    protocolVersion: 1,
    workerId: 'vm-1',
    incarnationId,
    registeredAt: new Date().toISOString(),
    leaseTtlMs: 60_000,
    ...(supportsList
      ? {
          supportedWorkspaceToolOperations: [
            'read_file',
            'search_text',
            'list_files',
          ],
          ...(supportsPagination
            ? { supportedWorkspaceListFileFeatures: ['after_path'] }
            : {}),
        }
      : {}),
  });
}

function listWorkspaceExecutor() {
  return {
    capabilities: listWorkspaceCapabilities,
    async execute() {
      return {
        protocolVersion: 1 as const,
        operation: 'list_files' as const,
        workspaceId: 'primary',
        paths: [],
        truncated: false,
      };
    },
  };
}

function mutationQuarantine(
  onQuarantine?: (reason: string) => void,
  onArm?: (reason: string) => void,
  onClear?: () => void,
) {
  return {
    async assertAvailable() {},
    async arm(reason: string) {
      onArm?.(reason);
    },
    async clear() {
      onClear?.();
    },
    async quarantine(reason: string) {
      onQuarantine?.(reason);
    },
  };
}

test('worker keeps v1 registration compatible until list_files support is advertised', async () => {
  const registrations: string[][] = [];
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: listWorkspaceCapabilities,
    },
    workspaceTools: listWorkspaceExecutor(),
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        capabilities: { workspaceTools?: { operations: string[] } };
      };
      registrations.push(body.capabilities.workspaceTools?.operations ?? []);
      return registrationResponse(false);
    },
  });

  await worker.register();

  assert.deepEqual(registrations, [['read_file', 'search_text']]);
});

test('worker re-registers list_files after the Code API advertises support', async () => {
  const registrations: string[][] = [];
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: listWorkspaceCapabilities,
    },
    workspaceTools: listWorkspaceExecutor(),
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        capabilities: { workspaceTools?: { operations: string[] } };
      };
      registrations.push(body.capabilities.workspaceTools?.operations ?? []);
      return registrationResponse(true);
    },
  });

  await worker.register();

  assert.deepEqual(registrations, [
    ['read_file', 'search_text'],
    ['read_file', 'search_text', 'list_files'],
  ]);
});

test('worker omits pagination fields until Code API negotiates them', async () => {
  let settlement: Record<string, unknown> | undefined;
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: listWorkspaceCapabilities,
    },
    workspaceTools: {
      capabilities: listWorkspaceCapabilities,
      async execute() {
        return {
          protocolVersion: 1 as const,
          operation: 'list_files' as const,
          workspaceId: 'primary',
          paths: ['first.txt'],
          truncated: true,
          nextAfterPath: 'first.txt',
        };
      },
    },
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/register')) return registrationResponse(true);
      settlement = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await worker.register();
  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-list-legacy-consumer',
    workerId: 'vm-1',
    incarnationId,
    generation: 1,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'list_files',
      workspaceId: 'primary',
      maxResults: 1,
    },
  });

  assert.deepEqual(settlement?.result, {
    protocolVersion: 1,
    operation: 'list_files',
    workspaceId: 'primary',
    paths: ['first.txt'],
    truncated: true,
  });
});

async function settleMissingFile(
  registeredCodes: string[] | undefined,
  rejectSettlement: (body: Record<string, unknown>) => boolean = () => false,
): Promise<{ settlements: Array<Record<string, unknown>>; failure?: unknown }> {
  const settlements: Array<Record<string, unknown>> = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const],
    workspaces: [{ id: 'primary' }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: false,
      sandboxProfile: 'nsjail',
      runtimes: [],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() {
        throw new WorkspaceToolError('Workspace path does not exist', 'NOT_FOUND');
      },
    },
    fetchImpl: async (input, init) => {
      if (!String(input).endsWith('/settle')) {
        return Response.json({
          protocolVersion: 1,
          workerId: 'vm-1',
          incarnationId,
          registeredAt: new Date().toISOString(),
          leaseTtlMs: 60_000,
          supportedWorkspaceToolOperations: ['read_file'],
          ...(registeredCodes ? { supportedWorkspaceToolErrorCodes: registeredCodes } : {}),
        });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      settlements.push(body);
      if (rejectSettlement(body)) {
        return Response.json({ error: 'Invalid bridge settlement' }, { status: 400 });
      }
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await worker.register();
  const failure = await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-missing-file',
    workerId: 'vm-1',
    incarnationId,
    generation: 1,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'logs/pending.log',
    },
  }).then(() => undefined, (error: unknown) => error);
  return { settlements, failure };
}

test('worker reports NOT_FOUND only to a Code API that advertised it', async () => {
  const { settlements: supported } = await settleMissingFile(['NOT_FOUND']);
  assert.deepEqual(
    supported.map(({ status, errorCode, error }) => ({ status, errorCode, error })),
    [{ status: 'rejected', errorCode: 'NOT_FOUND', error: 'Workspace path does not exist' }],
  );

  for (const registeredCodes of [undefined, [], ['SOMETHING_ELSE']]) {
    const { settlements: legacy } = await settleMissingFile(registeredCodes);
    assert.deepEqual(
      legacy.map(({ status, errorCode, error }) => ({ status, errorCode, error })),
      [{ status: 'rejected', errorCode: 'INVALID_PATH', error: 'Workspace path does not exist' }],
    );
  }
});

test('worker resends a refused NOT_FOUND settlement with its legacy code', async () => {
  const { settlements, failure } = await settleMissingFile(
    ['NOT_FOUND'],
    (body) => body.errorCode === 'NOT_FOUND',
  );

  assert.equal(failure, undefined);
  assert.deepEqual(
    settlements.map(({ errorCode }) => errorCode),
    ['NOT_FOUND', 'INVALID_PATH'],
  );
});

test('worker does not resend a refused legacy settlement', async () => {
  const { settlements, failure } = await settleMissingFile(undefined, () => true);

  assert.deepEqual(settlements.map(({ errorCode }) => errorCode), ['INVALID_PATH']);
  assert.ok(failure instanceof BridgeProtocolError);
  assert.equal(failure.status, 400);
});

test('worker omits restricted workspaces that legacy registration would widen', async () => {
  const registrations: Array<{
    operations: string[];
    workspaces: Array<Record<string, unknown>>;
  }> = [];
  let executed = false;
  let settlement: Record<string, unknown> | undefined;
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const, 'search_text' as const],
    workspaces: [
      { id: 'read-only', operations: ['read_file' as const] },
      {
        id: 'searchable',
        operations: ['read_file' as const, 'search_text' as const],
      },
    ],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() {
        executed = true;
        throw new Error('must not execute an omitted workspace');
      },
    },
    fetchImpl: async (_input, init) => {
      if (String(_input).endsWith('/settle')) {
        settlement = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({ protocolVersion: 1, accepted: true });
      }
      const body = JSON.parse(String(init?.body)) as {
        capabilities: {
          workspaceTools: {
            operations: string[];
            workspaces: Array<Record<string, unknown>>;
          };
        };
      };
      registrations.push(body.capabilities.workspaceTools);
      return registrationResponse(false);
    },
  });

  await worker.register();

  assert.deepEqual(registrations, [
    {
      protocolVersion: 1,
      operations: ['read_file', 'search_text'],
      workspaces: [{ id: 'searchable' }],
    },
  ]);
  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-legacy-omitted-workspace',
    workerId: 'vm-1',
    incarnationId,
    generation: 1,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'search_text',
      workspaceId: 'read-only',
      query: 'needle',
    },
  });
  assert.equal(executed, false);
  assert.equal(settlement?.status, 'rejected');
  assert.match(String(settlement?.error), /workspace is not advertised/i);
});

test('worker promotes only operations understood by an older Code API', async () => {
  const registrations: Array<{
    operations: string[];
    workspaces: Array<Record<string, unknown>>;
    writeFileModes?: string[];
  }> = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: [
      'read_file' as const,
      'search_text' as const,
      'list_files' as const,
      'write_file' as const,
      'edit_file' as const,
    ],
    writeFileModes: ['replace' as const, 'create' as const],
    workspaces: [
      {
        id: 'primary',
        operations: [
          'read_file' as const,
          'search_text' as const,
          'list_files' as const,
          'write_file' as const,
          'edit_file' as const,
        ],
      },
    ],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() {
        throw new Error('not executed');
      },
    },
    workspaceMutationQuarantine: mutationQuarantine(),
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        capabilities: {
          workspaceTools: {
            operations: string[];
            workspaces: Array<Record<string, unknown>>;
            writeFileModes?: string[];
          };
        };
      };
      registrations.push(body.capabilities.workspaceTools);
      return Response.json({
        protocolVersion: 1,
        workerId: 'vm-1',
        incarnationId,
        registeredAt: new Date().toISOString(),
        leaseTtlMs: 60_000,
        supportedWorkspaceToolOperations: [
          'read_file',
          'search_text',
          'list_files',
        ],
      });
    },
  });

  await worker.register();

  assert.deepEqual(registrations, [
    {
      protocolVersion: 1,
      operations: ['read_file', 'search_text'],
      workspaces: [{ id: 'primary' }],
    },
    {
      protocolVersion: 1,
      operations: ['read_file', 'search_text', 'list_files'],
      workspaces: [
        {
          id: 'primary',
          operations: ['read_file', 'search_text', 'list_files'],
        },
      ],
    },
  ]);
});

test('worker retains per-workspace restrictions during partial mutation promotion', async () => {
  const registrations: Array<{
    operations: string[];
    workspaces: Array<Record<string, unknown>>;
    writeFileModes?: string[];
  }> = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: [
      'read_file' as const,
      'search_text' as const,
      'list_files' as const,
      'write_file' as const,
      'edit_file' as const,
    ],
    writeFileModes: ['replace' as const, 'create' as const],
    workspaces: [
      {
        id: 'readonly',
        operations: [
          'read_file' as const,
          'search_text' as const,
          'list_files' as const,
        ],
      },
      {
        id: 'writable',
        operations: [
          'read_file' as const,
          'search_text' as const,
          'list_files' as const,
          'write_file' as const,
          'edit_file' as const,
        ],
      },
    ],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() {
        throw new Error('not executed');
      },
    },
    workspaceMutationQuarantine: mutationQuarantine(),
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        capabilities: {
          workspaceTools: {
            operations: string[];
            workspaces: Array<Record<string, unknown>>;
            writeFileModes?: string[];
          };
        };
      };
      registrations.push(body.capabilities.workspaceTools);
      return Response.json({
        protocolVersion: 1,
        workerId: 'vm-1',
        incarnationId,
        registeredAt: new Date().toISOString(),
        leaseTtlMs: 60_000,
        supportedWorkspaceToolOperations: [
          'read_file',
          'search_text',
          'list_files',
          'write_file',
        ],
        supportedWorkspaceWriteFileModes: ['replace', 'create'],
      });
    },
  });

  await worker.register();

  assert.deepEqual(registrations[1], {
    protocolVersion: 1,
    operations: ['read_file', 'search_text', 'list_files', 'write_file'],
    writeFileModes: ['replace', 'create'],
    workspaces: [
      {
        id: 'readonly',
        operations: ['read_file', 'search_text', 'list_files'],
      },
      {
        id: 'writable',
        operations: [
          'read_file',
          'search_text',
          'list_files',
          'write_file',
        ],
      },
    ],
  });
});

test('worker omits write modes not negotiated by an older Code API', async () => {
  const registrations: Array<Record<string, unknown>> = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const, 'write_file' as const],
    writeFileModes: ['replace' as const, 'create' as const],
    workspaces: [
      {
        id: 'primary',
        operations: ['read_file' as const, 'write_file' as const],
      },
    ],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() {
        throw new Error('not executed');
      },
    },
    workspaceMutationQuarantine: mutationQuarantine(),
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        capabilities: { workspaceTools?: Record<string, unknown> };
      };
      registrations.push(body.capabilities.workspaceTools ?? {});
      return Response.json({
        protocolVersion: 1,
        workerId: 'vm-1',
        incarnationId,
        registeredAt: new Date().toISOString(),
        leaseTtlMs: 60_000,
        supportedWorkspaceToolOperations: ['read_file', 'write_file'],
      });
    },
  });

  await worker.register();

  assert.deepEqual(registrations, [
    {
      protocolVersion: 1,
      operations: ['read_file'],
      workspaces: [{ id: 'primary' }],
    },
    {
      protocolVersion: 1,
      operations: ['read_file', 'write_file'],
      workspaces: [
        { id: 'primary', operations: ['read_file', 'write_file'] },
      ],
    },
  ]);
});

test('worker advertises only edit modes and features negotiated by Code API', async () => {
  const registrations: Array<Record<string, unknown>> = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const, 'edit_file' as const],
    editFileModes: ['single' as const, 'batch' as const],
    editFileFeatures: ['expected_base_sha256' as const],
    workspaces: [
      {
        id: 'primary',
        operations: ['read_file' as const, 'edit_file' as const],
      },
    ],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() {
        throw new Error('not executed');
      },
    },
    workspaceMutationQuarantine: mutationQuarantine(),
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        capabilities: { workspaceTools?: Record<string, unknown> };
      };
      registrations.push(body.capabilities.workspaceTools ?? {});
      return Response.json({
        protocolVersion: 1,
        workerId: 'vm-1',
        incarnationId,
        registeredAt: new Date().toISOString(),
        leaseTtlMs: 60_000,
        supportedWorkspaceToolOperations: ['read_file', 'edit_file'],
        supportedWorkspaceEditFileModes: ['single', 'batch'],
      });
    },
  });

  await worker.register();

  assert.deepEqual(registrations, [
    {
      protocolVersion: 1,
      operations: ['read_file'],
      workspaces: [{ id: 'primary' }],
    },
    {
      protocolVersion: 1,
      operations: ['read_file', 'edit_file'],
      editFileModes: ['single', 'batch'],
      workspaces: [
        { id: 'primary', operations: ['read_file', 'edit_file'] },
      ],
    },
  ]);
});

test('worker negotiates preview-only tolerant features and drops edit-only hashes', async () => {
  const registrations: Array<Record<string, unknown>> = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const, 'preview_edit' as const, 'edit_file' as const],
    workspaces: [{ id: 'primary' }],
    editFileModes: ['single' as const, 'batch' as const],
    editFileFeatures: ['expected_base_sha256' as const, 'tolerant_match' as const, 'replace_all' as const],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'native-srt',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() { throw new Error('must not execute'); },
    },
    workspaceMutationQuarantine: mutationQuarantine(),
    fetchImpl: async (_input, init) => {
      const capabilities = JSON.parse(String(init?.body)).capabilities.workspaceTools;
      registrations.push(capabilities);
      return Response.json({
        protocolVersion: 1, workerId: 'vm-1', incarnationId,
        registeredAt: new Date().toISOString(), leaseTtlMs: 60_000,
        supportedWorkspaceToolOperations: ['read_file', 'preview_edit'],
        supportedWorkspaceEditFileModes: ['single', 'batch'],
        supportedWorkspaceEditFileFeatures: ['tolerant_match', 'replace_all', 'expected_base_sha256'],
      });
    },
  });
  await worker.register();
  assert.deepEqual(registrations.at(-1)?.operations, ['read_file', 'preview_edit']);
  assert.deepEqual(registrations.at(-1)?.editFileFeatures, ['tolerant_match', 'replace_all']);
});

test('worker drops file operations when no request mode is compatible', async () => {
  const registrations: Array<Record<string, unknown>> = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: [
      'read_file' as const,
      'write_file' as const,
      'preview_edit' as const,
    ],
    writeFileModes: ['create' as const],
    editFileModes: ['batch' as const],
    workspaces: [
      {
        id: 'primary',
        operations: [
          'read_file' as const,
          'write_file' as const,
          'preview_edit' as const,
        ],
      },
    ],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() {
        throw new Error('not executed');
      },
    },
    workspaceMutationQuarantine: mutationQuarantine(),
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        capabilities: { workspaceTools?: Record<string, unknown> };
      };
      registrations.push(body.capabilities.workspaceTools ?? {});
      return Response.json({
        protocolVersion: 1,
        workerId: 'vm-1',
        incarnationId,
        registeredAt: new Date().toISOString(),
        leaseTtlMs: 60_000,
        supportedWorkspaceToolOperations: [
          'read_file',
          'write_file',
          'preview_edit',
        ],
        supportedWorkspaceWriteFileModes: ['replace'],
        supportedWorkspaceEditFileModes: ['single'],
      });
    },
  });

  await worker.register();

  assert.deepEqual(registrations, [
    {
      protocolVersion: 1,
      operations: ['read_file'],
      workspaces: [{ id: 'primary' }],
    },
    {
      protocolVersion: 1,
      operations: ['read_file'],
      workspaces: [{ id: 'primary', operations: ['read_file'] }],
    },
  ]);
});

test('worker retains per-workspace restrictions during read-only promotion', async () => {
  const registrations: Array<{
    operations: string[];
    workspaces: Array<Record<string, unknown>>;
  }> = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const, 'list_files' as const],
    workspaces: [
      { id: 'read-only', operations: ['read_file' as const] },
      {
        id: 'listable',
        operations: ['read_file' as const, 'list_files' as const],
      },
    ],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() {
        throw new Error('not executed');
      },
    },
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        capabilities: {
          workspaceTools: {
            operations: string[];
            workspaces: Array<Record<string, unknown>>;
          };
        };
      };
      registrations.push(body.capabilities.workspaceTools);
      return Response.json({
        protocolVersion: 1,
        workerId: 'vm-1',
        incarnationId,
        registeredAt: new Date().toISOString(),
        leaseTtlMs: 60_000,
        supportedWorkspaceToolOperations: ['read_file', 'list_files'],
      });
    },
  });

  await worker.register();

  assert.deepEqual(registrations[1]?.workspaces, [
    { id: 'read-only', operations: ['read_file'] },
    { id: 'listable', operations: ['read_file', 'list_files'] },
  ]);
});

test('worker retains a compatible registration when list_files promotion times out', async () => {
  let registrationRequests = 0;
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    registrationTransportTimeoutMs: 20,
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: listWorkspaceCapabilities,
    },
    workspaceTools: listWorkspaceExecutor(),
    fetchImpl: async (_input, init) => {
      registrationRequests += 1;
      if (registrationRequests === 1) return registrationResponse(true);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(init.signal?.reason ?? new Error('aborted')),
          { once: true },
        );
      });
    },
  });

  const registration = await worker.register();

  assert.equal(registration.workerId, 'vm-1');
  assert.equal(registrationRequests, 2);
});

test('worker preserves bounded workspace rejection codes', async () => {
  let settlement: Record<string, unknown> | undefined;
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['search_text' as const],
    workspaces: [{ id: 'primary' }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() {
        throw new WorkspaceToolError(
          'Workspace search timed out',
          'SEARCH_TIMEOUT',
        );
      },
    },
    fetchImpl: async (_input, init) => {
      settlement = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-workspace-timeout',
    workerId: 'vm-1',
    incarnationId,
    generation: 1,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'search_text',
      workspaceId: 'primary',
      query: 'needle',
    },
  });

  assert.equal(settlement?.status, 'rejected');
  assert.equal(settlement?.errorCode, 'SEARCH_TIMEOUT');
});

test('worker executes a workspace tool assignment locally without acquiring a sandbox', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const workspaceRequests: object[] = [];
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    runtimeSupervisor: {
      async acquire() {
        throw new Error('workspace tools must not acquire a sandbox');
      },
      async reset() {},
      async quarantine() {},
    },
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: {
        protocolVersion: 1,
        operations: ['read_file', 'search_text'],
        workspaces: [{ id: 'primary', name: 'LibreChat' }],
      },
    },
    workspaceTools: {
      capabilities: {
        protocolVersion: 1,
        operations: ['read_file', 'search_text'],
        workspaces: [{ id: 'primary', name: 'LibreChat' }],
      },
      async execute(request) {
        workspaceRequests.push(request);
        return {
          protocolVersion: 1,
          operation: 'read_file',
          workspaceId: 'primary',
          path: 'README.md',
          content: '# LibreChat',
          startLine: 1,
          endLine: 1,
          truncated: false,
        };
      },
    },
    fetchImpl: async (input, init) => {
      requests.push({ url: String(input), init });
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-workspace-1',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'README.md',
    },
  });

  assert.deepEqual(workspaceRequests, [
    {
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'README.md',
    },
  ]);
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(String(requests[0].init?.body)), {
    protocolVersion: 1,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    incarnationId,
    status: 'fulfilled',
    result: {
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'README.md',
      content: '# LibreChat',
      startLine: 1,
      endLine: 1,
      truncated: false,
    },
  });
});

test('worker isolates dynamic worktree guards from collision-shaped root IDs', async () => {
  const instanceId = 'a'.repeat(64);
  const collisionRoot = `foo:git-worktree:${instanceId}`;
  const lifecycle: string[] = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['write_file' as const],
    workspaces: [
      { id: 'foo', workspaceInstances: ['git_worktree'] as ['git_worktree'] },
      { id: collisionRoot },
    ],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: false,
      sandboxProfile: 'anthropic-srt',
      runtimes: [],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      mutationFailuresAreAtomic: true,
      async execute(request) {
        return {
          protocolVersion: 1,
          operation: 'write_file',
          workspaceId: request.workspaceId,
          path: 'result.txt',
          created: true,
          bytesWritten: 2,
        };
      },
    },
    workspaceQuarantines: new Map([
      [
        collisionRoot,
        mutationQuarantine(
          undefined,
          () => lifecycle.push('root:arm'),
          () => lifecycle.push('root:clear'),
        ),
      ],
    ]),
    workspaceQuarantineResolver: async () =>
      mutationQuarantine(
        undefined,
        () => lifecycle.push('instance:arm'),
        () => lifecycle.push('instance:clear'),
      ),
    fetchImpl: async () =>
      Response.json({ protocolVersion: 1, accepted: true }),
  });
  const assignment = (workspaceId: string, suffix: string) => ({
    protocolVersion: 1 as const,
    assignmentId: `assignment-${suffix}`,
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: `lease-token-that-is-long-enough-${suffix}`,
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    executionKind: 'workspace_tool' as const,
    request: {
      protocolVersion: 1 as const,
      operation: 'write_file' as const,
      workspaceId,
      path: 'result.txt',
      content: 'ok',
      ...(workspaceId === 'foo' ? { workspaceInstanceId: instanceId } : {}),
    },
  });

  await worker.executeAndSettle(assignment('foo', 'instance'));
  await worker.executeAndSettle(assignment(collisionRoot, 'root'));

  assert.deepEqual(lifecycle, [
    'instance:arm',
    'instance:clear',
    'root:arm',
    'root:clear',
  ]);
});

test('worker executes programmatic Bash in the selected workspace and preserves its fence', async () => {
  const programmaticRequests: object[] = [];
  const quarantineEvents: string[] = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['execute_command' as const],
    programmaticLanguages: ['bash' as const],
    workspaces: [{ id: 'primary' }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: false,
      sandboxProfile: 'anthropic-srt',
      runtimes: [],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      mutationFailuresAreAtomic: true,
      async execute() {
        throw new Error('workspace tool executor must not run');
      },
    },
    workspaceProgrammatic: {
      async executeProgrammatic(workspaceId, request) {
        programmaticRequests.push({ workspaceId, request });
        return {
          session_id: 'session-1',
          language: 'bash',
          version: '5.2',
          files: [],
          run: { stdout: 'ready\n', stderr: '', code: 0, signal: null },
        };
      },
    },
    workspaceQuarantines: new Map([
      [
        'primary',
        mutationQuarantine(
          (reason) => quarantineEvents.push(`quarantine:${reason}`),
          (reason) => quarantineEvents.push(`arm:${reason}`),
          () => quarantineEvents.push('clear'),
        ),
      ],
    ]),
    fetchImpl: async () => Response.json({ protocolVersion: 1, accepted: true }),
  });
  const request = {
    body: {
      language: 'bash' as const,
      version: '5.2',
      session_id: 'session-1',
      files: [{ name: 'main.sh', content: 'echo ready' }],
    },
    headers: {},
  };

  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-programmatic-1',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    executionKind: 'workspace_programmatic',
    workspaceId: 'primary',
    request,
  });

  assert.deepEqual(programmaticRequests, [{ workspaceId: 'primary', request }]);
  assert.deepEqual(quarantineEvents, [
    'arm:Workspace programmatic execution is pending settlement',
    'clear',
  ]);
});

test('worker keeps a selected workspace usable after an atomic programmatic setup failure', async () => {
  const lifecycle: string[] = [];
  const diagnostics: unknown[] = [];
  let settlement: Record<string, unknown> | undefined;
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['execute_command' as const],
    programmaticLanguages: ['bash' as const],
    workspaces: [{ id: 'primary' }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: false,
      sandboxProfile: 'anthropic-srt',
      runtimes: [],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      mutationFailuresAreAtomic: true,
      async execute() {
        throw new Error('workspace tool executor must not run');
      },
    },
    workspaceProgrammatic: {
      mutationFailuresAreAtomic: true,
      async executeProgrammatic() {
        throw new WorkspaceToolError(
          'Programmatic input download failed',
          'COMMAND_UNAVAILABLE',
        );
      },
    },
    onCommandFailure(event) {
      diagnostics.push(event);
      throw new Error('logging sink failed');
    },
    workspaceQuarantines: new Map([
      [
        'primary',
        mutationQuarantine(
          () => lifecycle.push('quarantine'),
          () => lifecycle.push('arm'),
          () => lifecycle.push('clear'),
        ),
      ],
    ]),
    fetchImpl: async (_input, init) => {
      settlement = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-programmatic-setup-failure',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    executionKind: 'workspace_programmatic',
    workspaceId: 'primary',
    request: {
      body: {
        language: 'bash',
        version: '5.2',
        session_id: 'session-1',
        files: [{ name: 'main.sh', content: 'echo ready' }],
      },
      headers: {},
    },
  });

  assert.deepEqual(lifecycle, ['arm', 'clear']);
  assert.equal(settlement?.status, 'rejected');
  assert.equal(settlement?.errorCode, 'COMMAND_UNAVAILABLE');
  assert.deepEqual(diagnostics, [{
    event: 'workspace_command_unavailable', stage: 'dispatch', reason: 'executor_rejected',
    assignmentId: 'assignment-programmatic-setup-failure', workerId: 'vm-1', incarnationId,
    workspaceId: 'primary', operation: 'workspace_programmatic',
    mutationMayHaveCommitted: false, requiresQuarantine: false,
  }]);
  assert.equal('commandDiagnostic' in settlement!, false);
  assert.equal('diagnostic' in settlement!, false);
  assert.equal('commandFailure' in settlement!, false);
});

test('worker keeps a selected workspace usable after confirmed programmatic cancellation cleanup', async () => {
  const lifecycle: string[] = [];
  let settlement: Record<string, unknown> | undefined;
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['execute_command' as const],
    programmaticLanguages: ['bash' as const],
    workspaces: [{ id: 'primary' }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: false,
      sandboxProfile: 'anthropic-srt',
      runtimes: [],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      mutationFailuresAreAtomic: true,
      async execute() {
        throw new Error('workspace tool executor must not run');
      },
    },
    workspaceProgrammatic: {
      mutationFailuresAreAtomic: true,
      async executeProgrammatic() {
        throw new WorkspaceToolError(
          'Workspace command execution aborted',
          'EXECUTION_ABORTED',
          true,
          false,
        );
      },
    },
    workspaceQuarantines: new Map([
      [
        'primary',
        mutationQuarantine(
          () => lifecycle.push('quarantine'),
          () => lifecycle.push('arm'),
          () => lifecycle.push('clear'),
        ),
      ],
    ]),
    fetchImpl: async (_input, init) => {
      settlement = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-programmatic-cancelled-cleanly',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    executionKind: 'workspace_programmatic',
    workspaceId: 'primary',
    request: {
      body: {
        language: 'bash',
        version: '5.2',
        session_id: 'session-1',
        files: [{ name: 'main.sh', content: 'sleep 30' }],
      },
      headers: {},
    },
  });

  assert.deepEqual(lifecycle, ['arm', 'clear']);
  assert.equal(settlement?.status, 'rejected');
  assert.equal(settlement?.errorCode, 'EXECUTION_ABORTED');
});

test('worker reports the underlying cause before quarantining an uncertain programmatic mutation', async () => {
  const rootCause = new WorkspaceToolError(
    'Programmatic output upload failed',
    'COMMAND_UNAVAILABLE',
    true,
    true,
  );
  let reported: unknown;
  let quarantined = false;
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['execute_command' as const],
    programmaticLanguages: ['bash' as const],
    workspaces: [{ id: 'primary' }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: false,
      sandboxProfile: 'anthropic-srt',
      runtimes: [],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      mutationFailuresAreAtomic: true,
      async execute() {
        throw new Error('workspace tool executor must not run');
      },
    },
    workspaceProgrammatic: {
      mutationFailuresAreAtomic: true,
      async executeProgrammatic() {
        throw rootCause;
      },
    },
    workspaceQuarantines: new Map([
      [
        'primary',
        mutationQuarantine(() => {
          quarantined = true;
        }),
      ],
    ]),
    onError(error) {
      reported = error;
    },
    fetchImpl: async () => {
      throw new Error('settlement must not run');
    },
  });

  await assert.rejects(
    worker.executeAndSettle({
      protocolVersion: 1,
      assignmentId: 'assignment-programmatic-uncertain-failure',
      workerId: 'vm-1',
      incarnationId,
      generation: 4,
      leaseToken: 'lease-token-that-is-long-enough-for-testing',
      expiresAt: new Date(Date.now() + 5_000).toISOString(),
      executionKind: 'workspace_programmatic',
      workspaceId: 'primary',
      request: {
        body: {
          language: 'bash',
          version: '5.2',
          session_id: 'session-1',
          files: [{ name: 'main.sh', content: 'echo ready' }],
        },
        headers: {},
      },
    }),
    BridgeWorkspaceQuarantinedError,
  );

  assert.equal(reported, rootCause);
  assert.equal(quarantined, true);
});

test('worker stops after Code API rejects a fulfilled workspace mutation', async () => {
  let quarantinedReason: string | undefined;
  let armed = 0;
  let cleared = 0;
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['write_file' as const],
    workspaces: [{ id: 'primary', operations: ['write_file' as const] }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute(request) {
        return {
          protocolVersion: 1,
          operation: 'write_file',
          workspaceId: request.workspaceId,
          path: 'notes.txt',
          bytesWritten: 7,
          created: true,
        };
      },
    },
    workspaceMutationQuarantine: mutationQuarantine(
      (reason) => {
        quarantinedReason = reason;
      },
      () => {
        armed += 1;
      },
      () => {
        cleared += 1;
      },
    ),
    fetchImpl: async () =>
      Response.json({ error: 'assignment was fenced' }, { status: 409 }),
  });

  await assert.rejects(
    worker.executeAndSettle({
      protocolVersion: 1,
      assignmentId: 'assignment-workspace-write-rejected',
      workerId: 'vm-1',
      incarnationId,
      generation: 4,
      leaseToken: 'lease-token-that-is-long-enough-for-testing',
      expiresAt: new Date(Date.now() + 5_000).toISOString(),
      executionKind: 'workspace_tool',
      request: {
        protocolVersion: 1,
        operation: 'write_file',
        workspaceId: 'primary',
        path: 'notes.txt',
        content: 'written',
      },
    }),
    BridgeWorkspaceQuarantinedError,
  );
  assert.match(
    quarantinedReason ?? '',
    /rejected a fulfilled workspace mutation/i,
  );
  assert.equal(armed, 1);
  assert.equal(cleared, 0);
});

test('worker stops after a fulfilled workspace mutation settlement remains ambiguous', async () => {
  let quarantinedReason: string | undefined;
  let cleared = 0;
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['edit_file' as const],
    workspaces: [{ id: 'primary', operations: ['edit_file' as const] }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute(request) {
        return {
          protocolVersion: 1,
          operation: 'edit_file',
          workspaceId: request.workspaceId,
          path: 'notes.txt',
          bytesWritten: 6,
          replacements: 1,
        };
      },
    },
    workspaceMutationQuarantine: mutationQuarantine(
      (reason) => {
        quarantinedReason = reason;
      },
      undefined,
      () => {
        cleared += 1;
      },
    ),
    fetchImpl: async () => {
      throw new TypeError('connection reset');
    },
  });

  await assert.rejects(
    worker.executeAndSettle({
      protocolVersion: 1,
      assignmentId: 'assignment-workspace-edit-ambiguous',
      workerId: 'vm-1',
      incarnationId,
      generation: 4,
      leaseToken: 'lease-token-that-is-long-enough-for-testing',
      expiresAt: new Date(Date.now() + 50).toISOString(),
      executionKind: 'workspace_tool',
      request: {
        protocolVersion: 1,
        operation: 'edit_file',
        workspaceId: 'primary',
        path: 'notes.txt',
        oldText: 'before',
        newText: 'after',
      },
    }),
    BridgeWorkspaceQuarantinedError,
  );
  assert.match(quarantinedReason ?? '', /ambiguous workspace mutation/i);
  assert.equal(cleared, 0);
});

test('worker clears its pre-armed quarantine only after mutation settlement is accepted', async () => {
  const lifecycle: string[] = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['write_file' as const],
    workspaces: [{ id: 'primary', operations: ['write_file' as const] }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute(request) {
        lifecycle.push('execute');
        return {
          protocolVersion: 1,
          operation: 'write_file',
          workspaceId: request.workspaceId,
          path: 'notes.txt',
          bytesWritten: 7,
          created: true,
        };
      },
    },
    workspaceMutationQuarantine: mutationQuarantine(
      undefined,
      () => lifecycle.push('arm'),
      () => lifecycle.push('clear'),
    ),
    fetchImpl: async () => {
      lifecycle.push('settle');
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-workspace-write-success',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path: 'notes.txt',
      content: 'written',
    },
  });

  assert.deepEqual(lifecycle, ['arm', 'execute', 'settle', 'clear']);
});

test('worker retains quarantine when a mutation executor fails ambiguously', async () => {
  const lifecycle: string[] = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['write_file' as const],
    workspaces: [{ id: 'primary', operations: ['write_file' as const] }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() {
        lifecycle.push('execute');
        throw new Error('unknown executor state');
      },
    },
    workspaceMutationQuarantine: mutationQuarantine(
      () => lifecycle.push('quarantine'),
      () => lifecycle.push('arm'),
      () => lifecycle.push('clear'),
    ),
    fetchImpl: async () => {
      lifecycle.push('settle');
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await assert.rejects(
    worker.executeAndSettle({
      protocolVersion: 1,
      assignmentId: 'assignment-workspace-write-unknown',
      workerId: 'vm-1',
      incarnationId,
      generation: 4,
      leaseToken: 'lease-token-that-is-long-enough-for-testing',
      expiresAt: new Date(Date.now() + 5_000).toISOString(),
      executionKind: 'workspace_tool',
      request: {
        protocolVersion: 1,
        operation: 'write_file',
        workspaceId: 'primary',
        path: 'notes.txt',
        content: 'written',
      },
    }),
    BridgeWorkspaceQuarantinedError,
  );
  assert.deepEqual(lifecycle, ['arm', 'execute', 'quarantine']);
});

test('worker retains quarantine for typed errors from untrusted mutation executors', async () => {
  const lifecycle: string[] = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['write_file' as const],
    workspaces: [{ id: 'primary', operations: ['write_file' as const] }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() {
        lifecycle.push('execute');
        throw new WorkspaceToolError(
          'post-commit durability failed',
          'WRITE_UNAVAILABLE',
        );
      },
    },
    workspaceMutationQuarantine: mutationQuarantine(
      () => lifecycle.push('quarantine'),
      () => lifecycle.push('arm'),
      () => lifecycle.push('clear'),
    ),
    fetchImpl: async () => {
      lifecycle.push('settle');
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await assert.rejects(
    worker.executeAndSettle({
      protocolVersion: 1,
      assignmentId: 'assignment-workspace-write-typed-error',
      workerId: 'vm-1',
      incarnationId,
      generation: 4,
      leaseToken: 'lease-token-that-is-long-enough-for-testing',
      expiresAt: new Date(Date.now() + 5_000).toISOString(),
      executionKind: 'workspace_tool',
      request: {
        protocolVersion: 1,
        operation: 'write_file',
        workspaceId: 'primary',
        path: 'notes.txt',
        content: 'written',
      },
    }),
    BridgeWorkspaceQuarantinedError,
  );
  assert.deepEqual(lifecycle, ['arm', 'execute', 'quarantine']);
});

test('worker clears quarantine after an atomic executor rejection is settled', async () => {
  const lifecycle: string[] = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['write_file' as const],
    workspaces: [{ id: 'primary', operations: ['write_file' as const] }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      mutationFailuresAreAtomic: true,
      async execute() {
        lifecycle.push('execute');
        throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
      },
    },
    workspaceMutationQuarantine: mutationQuarantine(
      () => lifecycle.push('quarantine'),
      () => lifecycle.push('arm'),
      () => lifecycle.push('clear'),
    ),
    fetchImpl: async () => {
      lifecycle.push('settle');
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-workspace-write-clean-rejection',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path: 'missing/outside.txt',
      content: 'blocked',
    },
  });
  assert.deepEqual(lifecycle, ['arm', 'execute', 'settle', 'clear']);
});

test('worker clears quarantine after a composed command is cleanly rejected', async () => {
  const lifecycle: string[] = [];
  const baseCapabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const],
    workspaces: [{ id: 'primary', operations: ['read_file' as const] }],
  };
  const workspaceTools = new SandboxWorkspaceTools({
    workspaceTools: {
      capabilities: baseCapabilities,
      mutationFailuresAreAtomic: true,
      async execute() { throw new Error('base executor must not run'); },
    },
    commandWorkspaces: ['primary'],
    commandSandbox: {
      mutationFailuresAreAtomic: true,
      async execute() {
        lifecycle.push('execute');
        throw new WorkspaceToolError('Sandboxed command request was rejected', 'INVALID_REQUEST');
      },
    },
  });
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceTools.capabilities,
    },
    workspaceTools,
    workspaceMutationQuarantine: mutationQuarantine(
      () => lifecycle.push('quarantine'),
      () => lifecycle.push('arm'),
      () => lifecycle.push('clear'),
    ),
    fetchImpl: async () => {
      lifecycle.push('settle');
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-command-clean-rejection',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'execute_command',
      workspaceId: 'primary',
      command: 'pwd',
    },
  });
  assert.deepEqual(lifecycle, ['arm', 'execute', 'settle', 'clear']);
});

test('worker clears quarantine after a command cancellation confirms process termination', async () => {
  const lifecycle: string[] = [];
  const baseCapabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const],
    workspaces: [{ id: 'primary', operations: ['read_file' as const] }],
  };
  const workspaceTools = new SandboxWorkspaceTools({
    workspaceTools: {
      capabilities: baseCapabilities,
      mutationFailuresAreAtomic: true,
      async execute() { throw new Error('base executor must not run'); },
    },
    commandWorkspaces: ['primary'],
    commandSandbox: {
      mutationFailuresAreAtomic: true,
      async execute() {
        lifecycle.push('execute');
        throw new WorkspaceToolError(
          'Workspace command execution aborted',
          'EXECUTION_ABORTED',
          true,
          false,
        );
      },
    },
  });
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceTools.capabilities,
    },
    workspaceTools,
    workspaceMutationQuarantine: mutationQuarantine(
      () => lifecycle.push('quarantine'),
      () => lifecycle.push('arm'),
      () => lifecycle.push('clear'),
    ),
    fetchImpl: async () => {
      lifecycle.push('settle');
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-command-cancelled-cleanly',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'execute_command',
      workspaceId: 'primary',
      command: 'sleep 30',
    },
  });
  assert.deepEqual(lifecycle, ['arm', 'execute', 'settle', 'clear']);
});

test('worker retries a clean Stop rejection near its deadline through the cancellation grace', async () => {
  const lifecycle: string[] = [];
  const settlements: Array<Record<string, unknown>> = [];
  const remainingMs = 100;
  const startedAt = Date.now();
  const baseCapabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const],
    workspaces: [{ id: 'primary', operations: ['read_file' as const] }],
  };
  const workspaceTools = new SandboxWorkspaceTools({
    workspaceTools: {
      capabilities: baseCapabilities,
      mutationFailuresAreAtomic: true,
      async execute() { throw new Error('base executor must not run'); },
    },
    commandWorkspaces: ['primary'],
    commandSandbox: {
      mutationFailuresAreAtomic: true,
      async execute(_request, signal) {
        lifecycle.push('execute');
        await new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve();
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        lifecycle.push('stop');
        // Process-group termination is confirmed after the original deadline.
        await new Promise((resolve) => setTimeout(resolve, remainingMs));
        throw new WorkspaceToolError(
          'Workspace command execution aborted',
          'EXECUTION_ABORTED',
          true,
          false,
        );
      },
    },
  });
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceTools.capabilities,
    },
    workspaceTools,
    workspaceMutationQuarantine: mutationQuarantine(
      () => lifecycle.push('quarantine'),
      () => lifecycle.push('arm'),
      () => lifecycle.push('clear'),
    ),
    cancellationPollIntervalMs: 5,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/cancellation')) {
        return Response.json({
          protocolVersion: 1,
          cancelled: Date.now() >= startedAt + remainingMs / 2,
        });
      }
      if (!String(input).endsWith('/settle')) {
        return Response.json({ protocolVersion: 1, accepted: true });
      }
      lifecycle.push('settle');
      settlements.push({
        ...(JSON.parse(String(init?.body)) as Record<string, unknown>),
        attemptedAt: Date.now(),
      });
      // Settlement delivery takes a real transport turn and honors its deadline.
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 10);
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new DOMException('aborted', 'AbortError'));
          },
          { once: true },
        );
      });
      if (settlements.length === 1) {
        return Response.json(
          { error: 'Bridge settlement temporarily unavailable' },
          { status: 503 },
        );
      }
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-command-stopped-near-deadline',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(startedAt + remainingMs).toISOString(),
    remainingMs,
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'execute_command',
      workspaceId: 'primary',
      command: 'sleep 30; touch delayed.txt',
    },
  });

  assert.deepEqual(lifecycle, [
    'arm',
    'execute',
    'stop',
    'settle',
    'settle',
    'clear',
  ]);
  assert.ok(Number(settlements[0]?.attemptedAt) > startedAt + remainingMs);
  assert.equal(settlements[1]?.status, 'rejected');
  assert.equal(settlements[1]?.errorCode, 'EXECUTION_ABORTED');
});

test('worker keeps quarantine armed when shutdown interrupts a clean command rejection', async () => {
  const lifecycle: string[] = [];
  const controller = new AbortController();
  const baseCapabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const],
    workspaces: [{ id: 'primary', operations: ['read_file' as const] }],
  };
  const workspaceTools = new SandboxWorkspaceTools({
    workspaceTools: {
      capabilities: baseCapabilities,
      mutationFailuresAreAtomic: true,
      async execute() { throw new Error('base executor must not run'); },
    },
    commandWorkspaces: ['primary'],
    commandSandbox: {
      mutationFailuresAreAtomic: true,
      async execute() {
        lifecycle.push('execute');
        controller.abort(new Error('shutdown'));
        throw new WorkspaceToolError(
          'Workspace command execution aborted',
          'EXECUTION_ABORTED',
          true,
          false,
        );
      },
    },
  });
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceTools.capabilities,
    },
    workspaceTools,
    workspaceMutationQuarantine: mutationQuarantine(
      () => lifecycle.push('quarantine'),
      () => lifecycle.push('arm'),
      () => lifecycle.push('clear'),
    ),
    fetchImpl: async () => {
      lifecycle.push('settle');
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await assert.rejects(
    worker.executeAndSettle(
      {
        protocolVersion: 1,
        assignmentId: 'assignment-command-shutdown-cleanly',
        workerId: 'vm-1',
        incarnationId,
        generation: 4,
        leaseToken: 'lease-token-that-is-long-enough-for-testing',
        expiresAt: new Date(Date.now() + 5_000).toISOString(),
        executionKind: 'workspace_tool',
        request: {
          protocolVersion: 1,
          operation: 'execute_command',
          workspaceId: 'primary',
          command: 'sleep 30',
        },
      },
      controller.signal,
    ),
    /shutdown/,
  );
  assert.deepEqual(lifecycle, ['arm', 'execute']);
});

test('worker retains quarantine when an atomic executor cannot confirm durability', async () => {
  const lifecycle: string[] = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['write_file' as const],
    workspaces: [{ id: 'primary', operations: ['write_file' as const] }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      mutationFailuresAreAtomic: true,
      async execute() {
        lifecycle.push('execute');
        throw new WorkspaceToolError(
          'Workspace mutation durability could not be confirmed',
          'WRITE_UNAVAILABLE',
          true,
        );
      },
    },
    workspaceMutationQuarantine: mutationQuarantine(
      () => lifecycle.push('quarantine'),
      () => lifecycle.push('arm'),
      () => lifecycle.push('clear'),
    ),
    fetchImpl: async () => {
      lifecycle.push('settle');
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await assert.rejects(
    worker.executeAndSettle({
      protocolVersion: 1,
      assignmentId: 'assignment-workspace-write-uncertain-durability',
      workerId: 'vm-1',
      incarnationId,
      generation: 4,
      leaseToken: 'lease-token-that-is-long-enough-for-testing',
      expiresAt: new Date(Date.now() + 5_000).toISOString(),
      executionKind: 'workspace_tool',
      request: {
        protocolVersion: 1,
        operation: 'write_file',
        workspaceId: 'primary',
        path: 'notes.txt',
        content: 'written',
      },
    }),
    BridgeWorkspaceQuarantinedError,
  );
  assert.deepEqual(lifecycle, ['arm', 'execute', 'quarantine']);
});

test('worker retains quarantine when a mutation executor returns an invalid result', async () => {
  const lifecycle: string[] = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['write_file' as const],
    workspaces: [{ id: 'primary', operations: ['write_file' as const] }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() {
        lifecycle.push('execute');
        return { malformed: true } as never;
      },
    },
    workspaceMutationQuarantine: mutationQuarantine(
      () => lifecycle.push('quarantine'),
      () => lifecycle.push('arm'),
      () => lifecycle.push('clear'),
    ),
    fetchImpl: async () => {
      lifecycle.push('settle');
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await assert.rejects(
    worker.executeAndSettle({
      protocolVersion: 1,
      assignmentId: 'assignment-workspace-write-invalid-result',
      workerId: 'vm-1',
      incarnationId,
      generation: 4,
      leaseToken: 'lease-token-that-is-long-enough-for-testing',
      expiresAt: new Date(Date.now() + 5_000).toISOString(),
      executionKind: 'workspace_tool',
      request: {
        protocolVersion: 1,
        operation: 'write_file',
        workspaceId: 'primary',
        path: 'notes.txt',
        content: 'written',
      },
    }),
    BridgeWorkspaceQuarantinedError,
  );
  assert.deepEqual(lifecycle, ['arm', 'execute', 'quarantine']);
});

test('worker heartbeats through the marker armed by its active mutation', async () => {
  let availabilityChecks = 0;
  let registrations = 0;
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['write_file' as const],
    workspaces: [{ id: 'primary', operations: ['write_file' as const] }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute(request) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          protocolVersion: 1,
          operation: 'write_file',
          workspaceId: request.workspaceId,
          path: 'notes.txt',
          bytesWritten: 7,
          created: true,
        };
      },
    },
    workspaceMutationQuarantine: {
      async assertAvailable() {
        availabilityChecks += 1;
      },
      async arm() {
        await new Promise((resolve) => setTimeout(resolve, 30));
      },
      async clear() {},
      async quarantine() {},
    },
    fetchImpl: async (input) => {
      if (String(input).endsWith('/register')) {
        registrations += 1;
        return Response.json({
          protocolVersion: 1,
          workerId: 'vm-1',
          incarnationId,
          registeredAt: new Date().toISOString(),
          leaseTtlMs: 50,
          supportedWorkspaceToolOperations: ['write_file'],
        });
      }
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await worker.register();
  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-workspace-write-heartbeat',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path: 'notes.txt',
      content: 'written',
    },
  });

  assert.ok(registrations >= 2);
  assert.equal(availabilityChecks, 1);
});

test('worker stops when cancellation races a completed workspace mutation', async () => {
  const controller = new AbortController();
  let settlementAttempts = 0;
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['write_file' as const],
    workspaces: [{ id: 'primary', operations: ['write_file' as const] }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute(request) {
        controller.abort(new Error('shutdown'));
        return {
          protocolVersion: 1,
          operation: 'write_file',
          workspaceId: request.workspaceId,
          path: 'notes.txt',
          bytesWritten: 7,
          created: true,
        };
      },
    },
    workspaceMutationQuarantine: mutationQuarantine(),
    fetchImpl: async () => {
      settlementAttempts += 1;
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await assert.rejects(
    worker.executeAndSettle(
      {
        protocolVersion: 1,
        assignmentId: 'assignment-workspace-write-cancelled',
        workerId: 'vm-1',
        incarnationId,
        generation: 4,
        leaseToken: 'lease-token-that-is-long-enough-for-testing',
        expiresAt: new Date(Date.now() + 5_000).toISOString(),
        executionKind: 'workspace_tool',
        request: {
          protocolVersion: 1,
          operation: 'write_file',
          workspaceId: 'primary',
          path: 'notes.txt',
          content: 'written',
        },
      },
      controller.signal,
    ),
    BridgeWorkspaceQuarantinedError,
  );
  assert.equal(settlementAttempts, 0);
});

test('worker refuses registration while durable mutation quarantine is active', async () => {
  let registrations = 0;
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['write_file' as const],
    workspaces: [{ id: 'primary', operations: ['write_file' as const] }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() {
        throw new Error('not executed');
      },
    },
    workspaceMutationQuarantine: {
      async assertAvailable() {
        throw new BridgeProtocolError(
          'workspace quarantined',
          undefined,
          'WORKER_QUARANTINED',
        );
      },
      async arm() {},
      async clear() {},
      async quarantine() {},
    },
    fetchImpl: async () => {
      registrations += 1;
      return registrationResponse(true);
    },
  });

  await assert.rejects(worker.register(), (error: unknown) => {
    assert.equal((error as BridgeProtocolError).code, 'WORKER_QUARANTINED');
    return true;
  });
  assert.equal(registrations, 0);
});

test('worker never executes a mutation when durable quarantine cannot be armed', async () => {
  let executions = 0;
  let requests = 0;
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['write_file' as const],
    workspaces: [{ id: 'primary', operations: ['write_file' as const] }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() {
        executions += 1;
        throw new Error('not executed');
      },
    },
    workspaceMutationQuarantine: {
      async assertAvailable() {},
      async arm() {
        throw new Error('disk unavailable');
      },
      async clear() {},
      async quarantine() {},
    },
    fetchImpl: async () => {
      requests += 1;
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await assert.rejects(
    worker.executeAndSettle({
      protocolVersion: 1,
      assignmentId: 'assignment-workspace-write-unarmed',
      workerId: 'vm-1',
      incarnationId,
      generation: 4,
      leaseToken: 'lease-token-that-is-long-enough-for-testing',
      expiresAt: new Date(Date.now() + 5_000).toISOString(),
      executionKind: 'workspace_tool',
      request: {
        protocolVersion: 1,
        operation: 'write_file',
        workspaceId: 'primary',
        path: 'notes.txt',
        content: 'written',
      },
    }),
    BridgeWorkspaceQuarantinedError,
  );
  assert.equal(executions, 0);
  assert.equal(requests, 0);
});

test('worker refuses to advertise workspace tools without a matching executor', () => {
  assert.throws(
    () =>
      new BridgeWorker({
        codeApiUrl: 'https://code.example/v1',
        token: 'worker-secret',
        workerId: 'vm-1',
        incarnationId,
        sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
        capabilities: {
          statefulWorkspace: true,
          sandboxProfile: 'nsjail',
          runtimes: ['bash'],
          workspaceTools: {
            protocolVersion: 1,
            operations: ['read_file'],
            workspaces: [{ id: 'primary' }],
          },
        },
      }),
    /workspace tool capabilities require a matching executor/i,
  );
});

test('worker refuses environment metadata that differs from its executor', () => {
  const environment = { fingerprint: 'a'.repeat(64), repo: 'owner/repo', ref: 'main', actions: [] as string[] };
  const workspaceTools = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const],
    workspaces: [{ id: 'primary', environment }],
  };
  for (const changed of [
    undefined,
    { ...environment, fingerprint: 'b'.repeat(64) },
    { ...environment, repo: 'other/repo' },
    { ...environment, ref: 'other' },
    { ...environment, actions: ['test'] },
  ]) {
    assert.throws(() => new BridgeWorker({
      codeApiUrl: 'https://code.example/v1', token: 'worker-secret', workerId: 'vm-1', incarnationId,
      sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
      capabilities: { statefulWorkspace: true, sandboxProfile: 'nsjail', runtimes: ['bash'], workspaceTools },
      workspaceTools: {
        capabilities: { ...workspaceTools, workspaces: [{ id: 'primary', ...(changed ? { environment: changed } : {}) }] },
        async execute() { throw new Error('not executed'); },
      },
    }), /workspace tool capabilities require a matching executor/i);
  }
});

test('worker requires durable quarantine before advertising command execution', () => {
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['execute_command' as const],
    workspaces: [
      { id: 'primary', operations: ['execute_command' as const] },
    ],
  };
  assert.throws(
    () =>
      new BridgeWorker({
        codeApiUrl: 'https://code.example/v1',
        token: 'worker-secret',
        workerId: 'vm-1',
        incarnationId,
        sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
        capabilities: {
          statefulWorkspace: true,
          sandboxProfile: 'nsjail',
          runtimes: ['bash'],
          workspaceTools: workspaceCapabilities,
        },
        workspaceTools: {
          capabilities: workspaceCapabilities,
          async execute() {
            throw new Error('not executed');
          },
        },
      }),
    /durable quarantine storage/i,
  );
});

test('worker compares workspace capabilities structurally', () => {
  assert.doesNotThrow(
    () =>
      new BridgeWorker({
        codeApiUrl: 'https://code.example/v1',
        token: 'worker-secret',
        workerId: 'vm-1',
        incarnationId,
        sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
        capabilities: {
          statefulWorkspace: true,
          sandboxProfile: 'nsjail',
          runtimes: ['bash'],
          workspaceTools: {
            protocolVersion: 1,
            operations: ['read_file'],
            workspaces: [{ id: 'primary', name: 'LibreChat' }],
          },
        },
        workspaceTools: {
          capabilities: {
            operations: ['read_file'],
            workspaces: [{ name: 'LibreChat', id: 'primary' }],
            protocolVersion: 1,
          },
          async execute() {
            throw new Error('not executed');
          },
        },
      }),
  );
});

test('worker rejects a workspace result returned after its deadline', async () => {
  const settlements: Array<Record<string, unknown>> = [];
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const],
    workspaces: [{ id: 'primary' }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: false,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute(request, signal) {
        await new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve();
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return {
          protocolVersion: 1,
          operation: 'read_file',
          workspaceId: request.workspaceId,
          path: 'README.md',
          content: '# late',
          startLine: 1,
          endLine: 1,
          truncated: false,
        };
      },
    },
    fetchImpl: async (_input, init) => {
      if (init?.body != null) {
        settlements.push(
          JSON.parse(String(init.body)) as Record<string, unknown>,
        );
      }
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-workspace-deadline',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 20).toISOString(),
    remainingMs: 20,
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'README.md',
    },
  });

  assert.equal(settlements.length, 1);
  assert.equal(settlements[0]?.status, 'rejected');
  assert.match(String(settlements[0]?.error), /aborted|expired/i);
});

test('worker drains a completed cancellation poll before fulfilling workspace work', async () => {
  const settlements: Array<Record<string, unknown>> = [];
  let finishExecution: (() => void) | undefined;
  let finishCancellation: (() => void) | undefined;
  let markPollStarted: (() => void) | undefined;
  const pollStarted = new Promise<void>((resolve) => {
    markPollStarted = resolve;
  });
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const],
    workspaces: [{ id: 'primary' }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: false,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute(request) {
        await new Promise<void>((resolve) => {
          finishExecution = resolve;
        });
        return {
          protocolVersion: 1,
          operation: 'read_file',
          workspaceId: request.workspaceId,
          path: 'README.md',
          content: '# cancelled',
          startLine: 1,
          endLine: 1,
          truncated: false,
        };
      },
    },
    cancellationPollIntervalMs: 1,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/cancellation')) {
        markPollStarted?.();
        return await new Promise<Response>((resolve) => {
          finishCancellation = () =>
            resolve(Response.json({ protocolVersion: 1, cancelled: true }));
        });
      }
      if (String(input).endsWith('/settle') && init?.body != null) {
        settlements.push(
          JSON.parse(String(init.body)) as Record<string, unknown>,
        );
      }
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  const completion = worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-workspace-cancelled',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    remainingMs: 5_000,
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'README.md',
    },
  });

  await pollStarted;
  finishExecution?.();
  finishCancellation?.();
  await completion;

  assert.equal(settlements.length, 1);
  assert.equal(settlements[0]?.status, 'rejected');
  assert.match(String(settlements[0]?.error), /aborted/i);
});

test('worker drains a cancellation response body before fulfilling workspace work', async () => {
  const settlements: Array<Record<string, unknown>> = [];
  let finishExecution: (() => void) | undefined;
  let markHeadersReceived: (() => void) | undefined;
  const headersReceived = new Promise<void>((resolve) => {
    markHeadersReceived = resolve;
  });
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const],
    workspaces: [{ id: 'primary' }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: false,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute(request) {
        await new Promise<void>((resolve) => {
          finishExecution = resolve;
        });
        return {
          protocolVersion: 1,
          operation: 'read_file',
          workspaceId: request.workspaceId,
          path: 'README.md',
          content: '# cancelled',
          startLine: 1,
          endLine: 1,
          truncated: false,
        };
      },
    },
    cancellationPollIntervalMs: 1,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/cancellation')) {
        const response = new Response(
          new ReadableStream({
            start(controller) {
              let finished = false;
              init?.signal?.addEventListener(
                'abort',
                () => {
                  if (finished) return;
                  finished = true;
                  controller.error(new DOMException('aborted', 'AbortError'));
                },
                { once: true },
              );
              setTimeout(() => {
                if (!init?.signal?.aborted && !finished) {
                  finished = true;
                  controller.enqueue(
                    new TextEncoder().encode(
                      JSON.stringify({ protocolVersion: 1, cancelled: true }),
                    ),
                  );
                  controller.close();
                }
              }, 0);
            },
          }),
          { headers: { 'Content-Type': 'application/json' } },
        );
        markHeadersReceived?.();
        return response;
      }
      if (String(input).endsWith('/settle') && init?.body != null) {
        settlements.push(
          JSON.parse(String(init.body)) as Record<string, unknown>,
        );
      }
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  const completion = worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-workspace-cancelled-body',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    remainingMs: 5_000,
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'README.md',
    },
  });

  await headersReceived;
  finishExecution?.();
  await completion;

  assert.equal(settlements.length, 1);
  assert.equal(settlements[0]?.status, 'rejected');
  assert.match(String(settlements[0]?.error), /aborted/i);
});

test('worker rechecks its deadline after draining cancellation', async () => {
  const settlements: Array<Record<string, unknown>> = [];
  let finishExecution: (() => void) | undefined;
  let releaseBody: (() => void) | undefined;
  let markHeadersReceived: (() => void) | undefined;
  const headersReceived = new Promise<void>((resolve) => {
    markHeadersReceived = resolve;
  });
  const bodyReleased = new Promise<void>((resolve) => {
    releaseBody = resolve;
  });
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const],
    workspaces: [{ id: 'primary' }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: false,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute(request) {
        await new Promise<void>((resolve) => {
          finishExecution = resolve;
        });
        return {
          protocolVersion: 1,
          operation: 'read_file',
          workspaceId: request.workspaceId,
          path: 'README.md',
          content: '# late',
          startLine: 1,
          endLine: 1,
          truncated: false,
        };
      },
    },
    cancellationPollIntervalMs: 1,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/cancellation')) {
        markHeadersReceived?.();
        return {
          ok: true,
          status: 200,
          async json() {
            await bodyReleased;
            const blockedUntil = Date.now() + 60;
            while (Date.now() < blockedUntil) {
              // Model synchronous body parsing that crosses the deadline.
            }
            return { protocolVersion: 1, cancelled: false };
          },
        } as Response;
      }
      if (String(input).endsWith('/settle') && init?.body != null) {
        settlements.push(
          JSON.parse(String(init.body)) as Record<string, unknown>,
        );
      }
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  const completion = worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-workspace-drain-deadline',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 50).toISOString(),
    remainingMs: 50,
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'README.md',
    },
  });

  await headersReceived;
  finishExecution?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  releaseBody?.();
  await completion;

  assert.equal(settlements.length, 1);
  assert.equal(settlements[0]?.status, 'rejected');
  assert.match(String(settlements[0]?.error), /expired/i);
});

test('worker preserves a drained 404 cancellation response', async () => {
  const settlements: Array<Record<string, unknown>> = [];
  let finishExecution: (() => void) | undefined;
  let releaseBody: (() => void) | undefined;
  let markHeadersReceived: (() => void) | undefined;
  const headersReceived = new Promise<void>((resolve) => {
    markHeadersReceived = resolve;
  });
  const bodyReleased = new Promise<void>((resolve) => {
    releaseBody = resolve;
  });
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const],
    workspaces: [{ id: 'primary' }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: false,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute(request) {
        await new Promise<void>((resolve) => {
          finishExecution = resolve;
        });
        return {
          protocolVersion: 1,
          operation: 'read_file',
          workspaceId: request.workspaceId,
          path: 'README.md',
          content: '# cancelled',
          startLine: 1,
          endLine: 1,
          truncated: false,
        };
      },
    },
    cancellationPollIntervalMs: 1,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/cancellation')) {
        markHeadersReceived?.();
        return {
          ok: false,
          status: 404,
          async json() {
            await bodyReleased;
            return {};
          },
        } as Response;
      }
      if (String(input).endsWith('/settle') && init?.body != null) {
        settlements.push(
          JSON.parse(String(init.body)) as Record<string, unknown>,
        );
      }
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  const completion = worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-workspace-cancelled-404',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    remainingMs: 5_000,
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'read_file',
      workspaceId: 'primary',
      path: 'README.md',
    },
  });

  await headersReceived;
  finishExecution?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  releaseBody?.();
  await completion;

  assert.equal(settlements.length, 1);
  assert.equal(settlements[0]?.status, 'rejected');
  assert.match(String(settlements[0]?.error), /aborted/i);
});

test('worker rejects workspace operations outside its advertised capability', async () => {
  let executions = 0;
  let settlement: Record<string, unknown> | undefined;
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['read_file' as const, 'search_text' as const],
    workspaces: [
      { id: 'primary', operations: ['read_file' as const] },
    ],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() {
        executions += 1;
        throw new Error('must not execute');
      },
    },
    fetchImpl: async (_input, init) => {
      settlement = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-workspace-1',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'search_text',
      workspaceId: 'primary',
      query: 'needle',
    },
  });

  assert.equal(executions, 0);
  assert.equal(settlement?.status, 'rejected');
  assert.match(String(settlement?.error), /operation is not advertised/i);
});

for (const [operation, extras] of [
  ['preview_edit', { matching: 'tolerant', oldText: 'a', newText: 'b' }],
  ['preview_edit', { matching: 'exact', oldText: 'a', newText: 'b' }],
  ['preview_edit', { edits: [{ oldText: 'a', newText: 'b', replaceAll: false }] }],
  ['edit_file', { edits: [{ oldText: 'a', newText: 'b', replaceAll: true }] }],
] as const) {
  test(`worker refuses unnegotiated ${operation} feature before dispatch`, async () => {
    let executions = 0;
    let armed = 0;
    let settlement: Record<string, unknown> | undefined;
    const workspaceCapabilities = {
      protocolVersion: 1 as const,
      operations: ['preview_edit' as const, 'edit_file' as const],
      editFileModes: ['single' as const, 'batch' as const],
      workspaces: [{ id: 'primary' }],
    };
    const worker = new BridgeWorker({
      codeApiUrl: 'https://code.example/v1', token: 'worker-secret', workerId: 'vm-1',
      incarnationId, sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
      capabilities: { statefulWorkspace: true, sandboxProfile: 'native-srt', runtimes: ['bash'],
        workspaceTools: workspaceCapabilities },
      workspaceTools: { capabilities: workspaceCapabilities, async execute() {
        executions++;
        throw new Error('must not execute');
      } },
      workspaceMutationQuarantine: mutationQuarantine(undefined, () => armed++),
      fetchImpl: async (_input, init) => {
        settlement = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({ protocolVersion: 1, accepted: true });
      },
    });
    await worker.executeAndSettle({
      protocolVersion: 1,
      assignmentId: `assignment-${operation}-${String('matching' in extras ? extras.matching : 'replace')}`,
      workerId: 'vm-1', incarnationId, generation: 4,
      leaseToken: 'lease-token-that-is-long-enough-for-testing',
      expiresAt: new Date(Date.now() + 5_000).toISOString(),
      executionKind: 'workspace_tool',
      request: { protocolVersion: 1, operation, workspaceId: 'primary', path: 'notes.txt', ...extras } as WorkspaceToolRequest,
    });
    assert.equal(executions, 0);
    assert.equal(armed, 0);
    assert.equal(settlement?.status, 'rejected');
    assert.match(String(settlement?.error), /edit feature is not advertised/i);
  });
}

for (const [label, operations, allowed, mayRead] of [
  ['edit-only worker', ['edit_file'], ['edit_file'], false],
  ['read denied by workspace', ['read_file', 'edit_file'], ['edit_file'], false],
  ['read permitted by workspace', ['read_file', 'edit_file'], ['read_file', 'edit_file'], true],
  ['preview permits full file reads', ['preview_edit', 'edit_file'], ['preview_edit', 'edit_file'], true],
] as const) {
  test(`edit diagnostics respect ${label} authorization`, async () => {
    const source = 'confidential-source-line';
    let settlement: Record<string, unknown> | undefined;
    const capabilities = {
      protocolVersion: 1 as const,
      operations: [...operations],
      editFileModes: ['single' as const],
      workspaces: [{ id: 'primary', operations: [...allowed] }],
    };
    const worker = new BridgeWorker({
      codeApiUrl: 'https://code.example/v1', token: 'worker-secret', workerId: 'vm-1',
      incarnationId, sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
      capabilities: { statefulWorkspace: true, sandboxProfile: 'nsjail', runtimes: ['bash'],
        workspaceTools: capabilities },
      workspaceTools: { capabilities, mutationFailuresAreAtomic: true, async execute() {
        throw new WorkspaceToolError(`old_text was not found; closest line: "${source}"`, 'EDIT_CONFLICT');
      } },
      workspaceMutationQuarantine: mutationQuarantine(),
      fetchImpl: async (_url, init) => {
        settlement = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({ protocolVersion: 1, accepted: true });
      },
    });
    await worker.executeAndSettle({
      protocolVersion: 1,
      assignmentId: 'edit-source-authorization',
      workerId: 'vm-1', incarnationId, generation: 4,
      leaseToken: 'lease-token-that-is-long-enough-for-testing',
      expiresAt: new Date(Date.now() + 5_000).toISOString(),
      executionKind: 'workspace_tool',
      request: { protocolVersion: 1, operation: 'edit_file', workspaceId: 'primary',
        path: 'notes.txt', oldText: 'missing', newText: 'replacement' },
    });
    assert.equal(settlement?.status, 'rejected');
    assert.equal(settlement?.errorCode, 'EDIT_CONFLICT');
    assert.equal(String(settlement?.error).includes(source), mayRead);
  });
}

test('worker rejects legacy replacement writes outside its advertised mode', async () => {
  let executions = 0;
  let settlement: Record<string, unknown> | undefined;
  const workspaceCapabilities = {
    protocolVersion: 1 as const,
    operations: ['write_file' as const],
    writeFileModes: ['create' as const],
    workspaces: [{ id: 'primary' }],
  };
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1',
    token: 'worker-secret',
    workerId: 'vm-1',
    incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: {
      statefulWorkspace: true,
      sandboxProfile: 'nsjail',
      runtimes: ['bash'],
      workspaceTools: workspaceCapabilities,
    },
    workspaceTools: {
      capabilities: workspaceCapabilities,
      async execute() {
        executions += 1;
        throw new Error('must not execute');
      },
    },
    workspaceMutationQuarantine: mutationQuarantine(),
    fetchImpl: async (_input, init) => {
      settlement = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });

  await worker.executeAndSettle({
    protocolVersion: 1,
    assignmentId: 'assignment-workspace-replace-mode',
    workerId: 'vm-1',
    incarnationId,
    generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    executionKind: 'workspace_tool',
    request: {
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path: 'notes.txt',
      content: 'blocked',
    },
  });

  assert.equal(executions, 0);
  assert.equal(settlement?.status, 'rejected');
  assert.match(String(settlement?.error), /write mode is not advertised/i);
});

test('native command timeout preserves leased settlement headroom', async () => {
  const capabilities = {
    protocolVersion: 1 as const,
    operations: ['execute_command' as const],
    workspaces: [{ id: 'primary' }],
  };
  let actualTimeout: number | undefined;
  let status: string | undefined;
  const worker = new BridgeWorker({
    codeApiUrl: 'https://code.example/v1', token: 'worker-secret', workerId: 'vm-1', incarnationId,
    sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
    capabilities: { statefulWorkspace: false, sandboxProfile: 'anthropic-srt', runtimes: [], workspaceTools: capabilities },
    workspaceTools: {
      capabilities,
      async execute(request) {
        if (request.operation === 'execute_command') actualTimeout = request.timeoutMs;
        return { protocolVersion: 1, operation: 'execute_command', workspaceId: 'primary', stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false };
      },
    },
    workspaceQuarantines: new Map([['primary', mutationQuarantine()]]),
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/settle')) status = JSON.parse(String(init?.body)).status;
      return Response.json({ protocolVersion: 1, accepted: true });
    },
  });
  await worker.executeAndSettle({
    protocolVersion: 1, assignmentId: 'assignment-1', workerId: 'vm-1', incarnationId, generation: 4,
    leaseToken: 'lease-token-that-is-long-enough-for-testing', expiresAt: new Date(Date.now() + 6000).toISOString(),
    remainingMs: 6000, commandSettlementReserveMs: 5000, executionKind: 'workspace_tool',
    request: { protocolVersion: 1, operation: 'execute_command', workspaceId: 'primary', command: 'echo ok', timeoutMs: 5000 },
  });
  assert.ok(actualTimeout != null && actualTimeout > 0 && actualTimeout <= 1000);
  assert.equal(status, 'fulfilled');
});

for (const [workerOffered, bridgeOffered, operation, scope, expected] of [
  [true, true, 'create_worktree', 'b'.repeat(64), true],
  [true, true, 'create_worktree', 'malformed', false],
  [true, true, 'create_worktree', undefined, false],
  [true, true, 'remove_worktree', 'b'.repeat(64), false],
  [false, true, 'create_worktree', 'b'.repeat(64), false],
  [true, false, 'create_worktree', 'b'.repeat(64), false],
] as const) {
  test(`worker passes owner scope only on negotiated explicit creation (${workerOffered}/${bridgeOffered}/${operation}/${scope?.length})`, async () => {
    const workspaceTools: BridgeWorkspaceToolCapabilities = {
      protocolVersion: 1,
      operations: ['read_file', 'create_worktree', 'remove_worktree'],
      workspaces: [{ id: 'primary', workspaceScopes: ['git_linked_worktree'],
        operations: ['read_file', 'create_worktree', 'remove_worktree'] }],
      ...(workerOffered ? { worktreeOwnerScope: true } : {}),
    };
    const calls: string[] = [];
    const registrations: BridgeWorkspaceToolCapabilities[] = [];
    const guard = mutationQuarantine(undefined, () => calls.push('arm'), () => calls.push('clear'));
    const worker = new BridgeWorker({
      codeApiUrl: 'https://code.example/v1', token: 'worker-secret', workerId: 'vm-1', incarnationId,
      sandboxEndpoint: 'http://127.0.0.1:2000/api/v2',
      capabilities: { sandboxProfile: 'native-srt', statefulWorkspace: false, runtimes: [],
        workspaceTools, workspaceLeaseSlots: 2, requiresReadyConfirmation: true },
      workspaceQuarantines: new Map([['primary', guard]]),
      linkedWorktreeQuarantineResolver: () => guard,
      linkedWorktreeNames: async () => [],
      workspaceTools: { capabilities: workspaceTools, mutationFailuresAreAtomic: true,
        async execute(request, _signal, context) {
          assert.equal(context?.worktreeOwnerScope, expected ? scope : undefined);
          assert.ok(!Object.hasOwn(request, 'worktreeOwnerScope'));
          assert.ok(request.operation === 'create_worktree' || request.operation === 'remove_worktree');
          calls.push('execute');
          return request;
        },
      },
      fetchImpl: async (input, init) => {
        const action = new URL(String(input)).pathname.split('/').at(-1);
        if (action === 'register') {
          registrations.push(JSON.parse(String(init?.body)).capabilities.workspaceTools);
          return Response.json({ protocolVersion: 1, workerId: 'vm-1', incarnationId,
            registrationGeneration: 1, registeredAt: new Date().toISOString(), leaseTtlMs: 60_000,
            workspaceLeaseSlots: 2, supportedWorkspaceToolOperations: workspaceTools.operations,
            supportedWorkspaceScopes: ['git_linked_worktree'], ...(bridgeOffered ? { supportedWorktreeOwnerScope: true } : {}),
          });
        }
        if (action === 'settle') {
          const settlement = JSON.parse(String(init?.body));
          assert.equal(settlement.status, 'fulfilled');
          assert.ok(!JSON.stringify(settlement).includes('worktreeOwnerScope'));
          calls.push('settle');
        }
        if (action === 'workspace-cleanup') calls.push('cleanup');
        return Response.json({ protocolVersion: 1, accepted: true, ready: true, cancelled: false });
      },
    });
    await worker.register();
    assert.equal(registrations[0]?.worktreeOwnerScope, undefined);
    assert.equal(registrations.at(-1)?.worktreeOwnerScope, workerOffered && bridgeOffered ? true : undefined);
    const target = { protocolVersion: 1, workspaceId: 'primary', worktree: 'lane' } as const;
    await worker.executeAndSettle({
      protocolVersion: 1, assignmentId: 'assignment-1', workerId: 'vm-1', incarnationId,
      generation: 4, leaseToken: 'lease-token-that-is-long-enough-for-testing',
      expiresAt: new Date(Date.now() + 5_000).toISOString(), executionKind: 'workspace_tool',
      workspaceLeaseSlot: 0, worktreeOwnerScope: scope,
      request: operation === 'create_worktree' ? { ...target, operation, commit: 'a'.repeat(40) } : { ...target, operation },
    });
    assert.deepEqual(calls, ['arm', 'execute', 'settle', 'clear', 'cleanup']);
  });
}
