import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bridgeArtifactMediaType,
  bridgeWorkerPath,
  comparePortableRelativePaths,
  isBridgeWorkspaceProgrammaticRequest,
  isSupportedBridgeArtifactName,
  isValidBridgeWorkerCapabilities,
  isValidBridgeWorkspaceToolCapabilities,
  isWorkspaceMutationOperation,
  isValidBridgeWorkerId,
  isWorkspaceToolErrorCode,
  isWorkspaceToolRequest,
  isWorkspaceToolResult,
  isWorkspaceDetachedCommandKey,
  readBridgeCommandFailure,
  WORKSPACE_TOOL_ERROR_CODE_FALLBACKS,
  workspaceDetachedCommandKey,
  workspaceIsolationKey,
  workspaceIsolationKeysConflict,
  workspaceIsolationParent,
} from './protocol.js';
import type {
  WorkspaceEditFileRequest,
  WorkspacePreviewEditRequest,
} from './protocol.js';

test('every added workspace error code falls back to a legacy code', () => {
  assert.equal(isWorkspaceToolErrorCode('NOT_FOUND'), true);
  assert.equal(isWorkspaceToolErrorCode('MISSING'), false);
  for (const [code, legacy] of Object.entries(WORKSPACE_TOOL_ERROR_CODE_FALLBACKS)) {
    assert.equal(isWorkspaceToolErrorCode(code), true);
    assert.equal(isWorkspaceToolErrorCode(legacy), true);
    assert.equal(legacy in WORKSPACE_TOOL_ERROR_CODE_FALLBACKS, false);
  }
  assert.equal(WORKSPACE_TOOL_ERROR_CODE_FALLBACKS.NOT_FOUND, 'INVALID_PATH');
});

test('settled command failures keep only allowlisted, bounded fields', () => {
  const complete = {
    stage: 'dispatch',
    reason: 'executor_rejected',
    osCode: 'EAGAIN',
    nodeCode: 'ERR_IPC_CHANNEL_CLOSED',
    errorName: 'TypeError',
  };
  assert.deepEqual(readBridgeCommandFailure(complete), complete);
  assert.deepEqual(
    readBridgeCommandFailure({ ...complete, message: 'secret', path: '/private', command: 'echo token' }),
    complete,
  );
  for (const [field, invalid] of [
    ['osCode', 'EPRIVATE'],
    ['osCode', 'eagain'],
    ['osCode', 11],
    ['nodeCode', 'ERR_'],
    ['nodeCode', 'ERR_PRIVATE_VALUE'],
    ['nodeCode', `ERR_${'A'.repeat(61)}`],
    ['nodeCode', 'ERR_/private/path'],
    ['nodeCode', 'ERR_A\nsecret'],
    ['errorName', 'PrivateProviderError'],
    ['errorName', { name: 'TypeError' }],
  ] as const) {
    const { [field]: _dropped, ...rest } = complete;
    assert.deepEqual(readBridgeCommandFailure({ ...complete, [field]: invalid }), rest, `${field}: ${String(invalid)}`);
  }
  for (const invalid of [
    undefined,
    null,
    'dispatch',
    [complete],
    {},
    { ...complete, stage: 'remote_stage' },
    { ...complete, reason: 'remote_reason' },
    { ...complete, stage: 1 },
  ]) {
    assert.equal(readBridgeCommandFailure(invalid), undefined, JSON.stringify(invalid));
  }
  let getterRead = false;
  const withGetter = Object.defineProperty({ ...complete }, 'osCode', {
    enumerable: true,
    get() {
      getterRead = true;
      return 'EAGAIN';
    },
  });
  const { osCode: _osCode, ...withoutOsCode } = complete;
  assert.deepEqual(readBridgeCommandFailure(withGetter), withoutOsCode);
  assert.equal(getterRead, false);
  assert.equal(readBridgeCommandFailure(new Proxy({}, {
    getOwnPropertyDescriptor() {
      throw new Error('private proxy');
    },
  })), undefined);
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.equal(readBridgeCommandFailure(revoked.proxy), undefined);
});

test('accepts gateway directory markers as artifacts', () => {
  assert.equal(isSupportedBridgeArtifactName('.dirkeep'), true);
  assert.equal(isSupportedBridgeArtifactName('nested/.dirkeep'), true);
  assert.equal(isSupportedBridgeArtifactName('nested/.dirkeep.exe'), false);
});

test('rejects caller-supplied programmatic control payloads', () => {
  for (const name of ['_ptc_pending_result.json', '_PTC_PENDING_RESULT.JSON', 'nested/_ptc_pending_result.json']) {
    assert.equal(isBridgeWorkspaceProgrammaticRequest({
      headers: {},
      body: { language: 'bash', version: '5.2.0', session_id: 'session', files: [
        { name: 'main.sh', content: 'true' }, { name, content: '{}' },
      ] },
    }), false);
  }
});

const validSingleEditRequest: WorkspaceEditFileRequest = {
  protocolVersion: 1,
  operation: 'edit_file',
  workspaceId: 'primary',
  path: 'notes.txt',
  oldText: 'before',
  newText: 'after',
};
const validBatchEditRequest: WorkspaceEditFileRequest = {
  protocolVersion: 1,
  operation: 'edit_file',
  workspaceId: 'primary',
  path: 'notes.txt',
  edits: [{ oldText: 'before', newText: 'after' }],
};
// @ts-expect-error An edit request must choose a complete single or batch form.
const invalidEmptyEditRequest: WorkspaceEditFileRequest = {
  protocolVersion: 1,
  operation: 'edit_file',
  workspaceId: 'primary',
  path: 'notes.txt',
};
// @ts-expect-error Single and batch edit forms are mutually exclusive.
const invalidMixedEditRequest: WorkspaceEditFileRequest = {
  ...validSingleEditRequest,
  edits: validBatchEditRequest.edits,
};
void invalidEmptyEditRequest;
void invalidMixedEditRequest;

// @ts-expect-error A preview request must choose a complete single or batch form.
const invalidEmptyPreviewRequest: WorkspacePreviewEditRequest = {
  protocolVersion: 1,
  operation: 'preview_edit',
  workspaceId: 'primary',
  path: 'notes.txt',
};
// @ts-expect-error Single and batch preview forms are mutually exclusive.
const invalidMixedPreviewRequest: WorkspacePreviewEditRequest = {
  protocolVersion: 1,
  operation: 'preview_edit',
  workspaceId: 'primary',
  path: 'notes.txt',
  oldText: 'before',
  newText: 'after',
  edits: [{ oldText: 'before', newText: 'after' }],
};
void invalidEmptyPreviewRequest;
void invalidMixedPreviewRequest;

test('bridgeWorkerPath encodes worker-controlled path segments', () => {
  assert.equal(
    bridgeWorkerPath('vm/example worker'),
    '/bridge/workers/vm%2Fexample%20worker',
  );
});

test('workspace isolation keys keep roots and instances in disjoint namespaces', () => {
  const instanceId = 'a'.repeat(64);
  assert.notEqual(
    workspaceIsolationKey(`foo:git-worktree:${instanceId}`),
    workspaceIsolationKey('foo', instanceId),
  );
  assert.equal(workspaceIsolationKey('foo'), 'foo');
  assert.notEqual(
    workspaceIsolationKey('foo'),
    workspaceIsolationKey('workspace:foo'),
  );
});

test('bridge worker IDs reject path, whitespace, and oversized values', () => {
  assert.equal(isValidBridgeWorkerId('engineering-vm:1'), true);
  assert.equal(isValidBridgeWorkerId('engineering/vm'), false);
  assert.equal(isValidBridgeWorkerId('engineering vm'), false);
  assert.equal(isValidBridgeWorkerId('a'.repeat(129)), false);
});

test('bridge worker capabilities enforce registration limits', () => {
  const valid = {
    statefulWorkspace: true,
    sandboxProfile: 'nsjail',
    runtimes: ['bash'],
    policyDigest: 'a'.repeat(64),
  };
  assert.equal(isValidBridgeWorkerCapabilities(valid), true);
  assert.equal(
    isValidBridgeWorkerCapabilities({ ...valid, sandboxProfile: '' }),
    false,
  );
  assert.equal(
    isValidBridgeWorkerCapabilities({
      ...valid,
      sandboxProfile: 'a'.repeat(129),
    }),
    false,
  );
  assert.equal(
    isValidBridgeWorkerCapabilities({
      ...valid,
      runtimes: Array.from({ length: 33 }, () => 'bash'),
    }),
    false,
  );
  assert.equal(
    isValidBridgeWorkerCapabilities({
      ...valid,
      runtimes: ['a'.repeat(65)],
    }),
    false,
  );
});

test('bridge worker capabilities accept only bounded public workspace descriptors', () => {
  const valid = {
    statefulWorkspace: true,
    sandboxProfile: 'nsjail',
    runtimes: ['bash'],
    workspaceTools: {
      protocolVersion: 1,
      operations: ['read_file', 'search_text'],
      workspaces: [{ id: 'primary', name: 'LibreChat' }],
    },
  };

  assert.equal(isValidBridgeWorkerCapabilities(valid), true);
  assert.equal(
    isValidBridgeWorkerCapabilities({
      ...valid,
      workspaceTools: {
        ...valid.workspaceTools,
        operations: ['read_file', 'write_file'],
        writeFileModes: ['replace', 'create'],
      },
    }),
    true,
  );
  assert.equal(
    isValidBridgeWorkerCapabilities({
      ...valid,
      workspaceTools: {
        ...valid.workspaceTools,
        operations: ['read_file', 'preview_edit'],
        editFileModes: ['single', 'batch'],
      },
    }),
    true,
  );
  assert.equal(
    isValidBridgeWorkerCapabilities({
      ...valid,
      workspaceTools: {
        ...valid.workspaceTools,
        operations: ['read_file', 'edit_file'],
        editFileModes: ['single', 'batch'],
        editFileFeatures: ['expected_base_sha256'],
      },
    }),
    true,
  );
  assert.equal(
    isValidBridgeWorkerCapabilities({
      ...valid,
      workspaceTools: {
        ...valid.workspaceTools,
        editFileFeatures: ['expected_base_sha256'],
      },
    }),
    false,
  );
  assert.equal(
    isValidBridgeWorkerCapabilities({
      ...valid,
      workspaceTools: {
        ...valid.workspaceTools,
        operations: ['read_file', 'list_files'],
        listFileFeatures: ['after_path'],
      },
    }),
    true,
  );
  assert.equal(
    isValidBridgeWorkerCapabilities({
      ...valid,
      workspaceTools: {
        ...valid.workspaceTools,
        listFileFeatures: ['after_path'],
      },
    }),
    false,
  );
  assert.equal(
    isValidBridgeWorkerCapabilities({
      ...valid,
      workspaceTools: {
        ...valid.workspaceTools,
        editFileModes: ['batch'],
      },
    }),
    false,
  );
  assert.equal(
    isValidBridgeWorkerCapabilities({
      ...valid,
      workspaceTools: {
        ...valid.workspaceTools,
        writeFileModes: ['create'],
      },
    }),
    false,
  );
  assert.equal(
    isValidBridgeWorkerCapabilities({
      ...valid,
      workspaceTools: {
        ...valid.workspaceTools,
        workspaces: [{ id: 'primary', root: '/Users/operator/private' }],
      },
    }),
    false,
  );
  assert.equal(
    isValidBridgeWorkerCapabilities({
      ...valid,
      workspaceTools: {
        ...valid.workspaceTools,
        workspaces: [{ id: '../escape' }],
      },
    }),
    false,
  );
});

test('workspace file listing accepts only bounded portable requests and results', () => {
  const request = {
    protocolVersion: 1 as const,
    operation: 'list_files' as const,
    workspaceId: 'primary',
    path: 'src',
    maxResults: 20,
    afterPath: 'src/app.ts',
  };
  assert.equal(isWorkspaceToolRequest(request), true);
  assert.equal(
    isWorkspaceToolRequest({
      ...request,
      workspaceInstanceId: 'a'.repeat(64),
    }),
    true,
  );
  assert.equal(
    isWorkspaceToolRequest({
      ...request,
      workspaceInstanceId: 'conversation-1',
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolRequest({ ...request, path: '../outside' }),
    false,
  );
  assert.equal(isWorkspaceToolRequest({ ...request, maxResults: 501 }), false);
  assert.equal(
    isWorkspaceToolRequest({ ...request, afterPath: 'outside/app.ts' }),
    false,
  );

  const result = {
    protocolVersion: 1 as const,
    operation: 'list_files' as const,
    workspaceId: 'primary',
    paths: ['src/worker.ts', 'src/z.ts'],
    truncated: true,
    nextAfterPath: 'src/z.ts',
  };
  assert.equal(isWorkspaceToolResult(request, result), true);
  assert.equal(
    isWorkspaceToolResult(
      { ...request, afterPath: undefined },
      {
        ...result,
        paths: ['src//z.ts', 'src/worker.ts'],
        nextAfterPath: undefined,
      },
      {},
    ),
    true,
  );
  assert.equal(
    isWorkspaceToolResult(
      { ...request, afterPath: undefined },
      {
        ...result,
        paths: ['src//z.ts', 'src/worker.ts'],
        nextAfterPath: undefined,
      },
      { listFileFeatures: ['after_path'] },
    ),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      paths: ['src/\uE000.ts', 'src/\u{10000}.ts'],
      truncated: false,
      nextAfterPath: undefined,
    }),
    true,
  );
  assert.equal(
    isWorkspaceToolResult(request, { ...result, nextAfterPath: 'src/worker.ts' }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      paths: ['src/z.ts', 'src/worker.ts'],
      nextAfterPath: 'src/worker.ts',
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      paths: ['/Users/operator/private'],
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(request, { ...result, paths: ['outside.txt'] }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      paths: ['src/app.ts', 'src/app.ts'],
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      paths: ['src/app.ts', 'src/./app.ts'],
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      paths: ['src//worker.ts'],
      nextAfterPath: 'src//worker.ts',
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      root: '/private/workspace',
    }),
    false,
  );
});

test('workspace path ordering matches sorted depth-first traversal', () => {
  assert.ok(comparePortableRelativePaths('src/app.ts', 'src.ts') < 0);
  assert.ok(comparePortableRelativePaths('src/app.ts', 'src/worker.ts') < 0);
  assert.ok(comparePortableRelativePaths('src.ts', 'src/app.ts') > 0);
});

test('workspace mutations accept bounded UTF-8 requests and exact result shapes', () => {
  const writeRequest = {
    protocolVersion: 1 as const,
    operation: 'write_file' as const,
    workspaceId: 'primary',
    path: 'notes.txt',
    content: 'hello',
    overwrite: false,
  };
  assert.equal(isWorkspaceToolRequest(writeRequest), true);
  assert.equal(
    isWorkspaceToolRequest({ ...writeRequest, overwrite: 'false' }),
    false,
  );
  assert.equal(
    isWorkspaceToolRequest({
      ...writeRequest,
      content: 'x'.repeat(1024 * 1024 + 1),
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(writeRequest, {
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path: 'notes.txt',
      created: true,
      bytesWritten: 5,
    }),
    true,
  );
  assert.equal(
    isWorkspaceToolResult(writeRequest, {
      protocolVersion: 1,
      operation: 'write_file',
      workspaceId: 'primary',
      path: 'notes.txt',
      created: false,
      bytesWritten: 5,
    }),
    false,
  );

  const editRequest = {
    protocolVersion: 1 as const,
    operation: 'edit_file' as const,
    workspaceId: 'primary',
    path: 'notes.txt',
    oldText: 'hello',
    newText: 'goodbye',
  };
  assert.equal(isWorkspaceToolRequest(editRequest), true);
  assert.equal(isWorkspaceToolRequest({ ...editRequest, oldText: '' }), false);
  assert.equal(
    isWorkspaceToolResult(editRequest, {
      protocolVersion: 1,
      operation: 'edit_file',
      workspaceId: 'primary',
      path: 'notes.txt',
      replacements: 1,
      bytesWritten: 7,
    }),
    true,
  );
  const batchEditRequest = {
    protocolVersion: 1 as const,
    operation: 'edit_file' as const,
    workspaceId: 'primary',
    path: 'notes.txt',
    edits: [
      { oldText: 'hello', newText: 'goodbye' },
      { oldText: 'world', newText: 'BYOM' },
    ],
  };
  assert.equal(isWorkspaceToolRequest(batchEditRequest), true);
  assert.equal(
    isWorkspaceToolRequest({ ...batchEditRequest, oldText: 'mixed' }),
    false,
  );
  assert.equal(isWorkspaceToolRequest({ ...batchEditRequest, edits: [] }), false);
  assert.equal(
    isWorkspaceToolRequest({
      ...batchEditRequest,
      edits: Array.from({ length: 101 }, () => ({ oldText: 'a', newText: 'b' })),
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolRequest({
      ...batchEditRequest,
      edits: [{ oldText: 'a'.repeat(600_000), newText: 'b'.repeat(600_000) }],
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(batchEditRequest, {
      protocolVersion: 1,
      operation: 'edit_file',
      workspaceId: 'primary',
      path: 'notes.txt',
      replacements: 2,
      bytesWritten: 12,
    }),
    true,
  );
  const previewRequest = {
    ...batchEditRequest,
    operation: 'preview_edit' as const,
  };
  assert.equal(isWorkspaceToolRequest(previewRequest), true);
  assert.equal(
    isWorkspaceToolResult(previewRequest, {
      protocolVersion: 1,
      operation: 'preview_edit',
      workspaceId: 'primary',
      path: 'notes.txt',
      content: 'goodbye BYOM',
      hasUtf8Bom: false,
      baseSha256: 'a'.repeat(64),
      replacements: 2,
      bytesWritten: 12,
    }),
    true,
  );
  assert.equal(
    isWorkspaceToolRequest({
      ...editRequest,
      expectedBaseSha256: 'b'.repeat(64),
    }),
    true,
  );
  assert.equal(
    isWorkspaceToolRequest({
      ...editRequest,
      expectedBaseSha256: 'not-a-sha',
    }),
    false,
  );
});

test('edit matching and replaceAll are opt-in and reported only when requested', () => {
  const tolerant = {
    protocolVersion: 1 as const,
    operation: 'edit_file' as const,
    workspaceId: 'primary',
    path: 'notes.txt',
    matching: 'tolerant' as const,
    edits: [
      { oldText: 'hello', newText: 'goodbye' },
      { oldText: 'world', newText: 'BYOM', replaceAll: true },
    ],
  };
  const result = {
    protocolVersion: 1,
    operation: 'edit_file',
    workspaceId: 'primary',
    path: 'notes.txt',
    replacements: 2,
    bytesWritten: 12,
  };
  const matches = [
    { strategy: 'line-trimmed', occurrences: 1 },
    { strategy: 'exact', occurrences: 3 },
  ];
  assert.equal(isWorkspaceToolRequest(tolerant), true);
  assert.equal(isWorkspaceToolRequest({ ...tolerant, operation: 'preview_edit' }), true);
  assert.equal(isWorkspaceToolRequest({ ...tolerant, matching: 'fuzzy' }), false);
  assert.equal(
    isWorkspaceToolRequest({
      ...tolerant,
      edits: [{ oldText: 'a', newText: 'b', replaceAll: 'yes' }],
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolRequest({
      protocolVersion: 1,
      operation: 'edit_file',
      workspaceId: 'primary',
      path: 'notes.txt',
      oldText: 'a',
      newText: 'b',
      replaceAll: true,
    }),
    false,
    'replaceAll is only accepted per batch edit',
  );

  assert.equal(isWorkspaceToolResult(tolerant, { ...result, matches }), true);
  assert.equal(isWorkspaceToolResult(tolerant, result), false, 'an opted-in request must report matches');
  assert.equal(
    isWorkspaceToolResult(tolerant, { ...result, matches: matches.slice(0, 1) }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(tolerant, {
      ...result,
      matches: [matches[0], { strategy: 'exact', occurrences: 0 }],
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(tolerant, {
      ...result,
      matches: [{ strategy: 'exact', occurrences: 2 }, matches[1]],
    }),
    false,
    'only replaceAll edits may replace more than one location',
  );

  const exactReplaceAll = {
    ...tolerant,
    matching: undefined,
    edits: [{ oldText: 'a', newText: 'b', replaceAll: true }],
  };
  delete exactReplaceAll.matching;
  assert.equal(
    isWorkspaceToolResult(exactReplaceAll, {
      ...result,
      replacements: 1,
      matches: [{ strategy: 'line-trimmed', occurrences: 2 }],
    }),
    false,
    'without tolerant matching every edit matches exactly',
  );

  const legacy = { ...tolerant, edits: [{ oldText: 'a', newText: 'b' }] };
  delete (legacy as { matching?: string }).matching;
  assert.equal(
    isWorkspaceToolResult(legacy, {
      ...result,
      replacements: 1,
      matches: [{ strategy: 'exact', occurrences: 1 }],
    }),
    false,
    'legacy requests never receive a matches field',
  );
});

test('edit features advertise any unique subset of the known features', () => {
  const valid = {
    statefulWorkspace: true,
    sandboxProfile: 'nsjail',
    runtimes: ['bash'],
    workspaceTools: {
      protocolVersion: 1,
      operations: ['read_file', 'edit_file'],
      workspaces: [{ id: 'primary' }],
      editFileModes: ['single', 'batch'],
    },
  };
  const withFeatures = (editFileFeatures: unknown) => ({
    ...valid,
    workspaceTools: { ...valid.workspaceTools, editFileFeatures },
  });
  for (const features of [
    ['expected_base_sha256'],
    ['tolerant_match'],
    ['expected_base_sha256', 'tolerant_match', 'replace_all'],
  ]) {
    assert.equal(isValidBridgeWorkerCapabilities(withFeatures(features)), true, features.join(','));
  }
  for (const features of [[], ['fuzzy'], ['replace_all', 'replace_all']]) {
    assert.equal(isValidBridgeWorkerCapabilities(withFeatures(features)), false, features.join(','));
  }
});

test('preview-only workers may advertise tolerant matching and replace-all, but not edit-only hashes', () => {
  const previewOnly = {
    statefulWorkspace: false,
    sandboxProfile: 'native-srt',
    runtimes: [],
    workspaceTools: {
      protocolVersion: 1,
      operations: ['read_file', 'preview_edit'],
      workspaces: [{ id: 'primary' }],
      editFileModes: ['single', 'batch'],
    },
  };
  for (const features of [
    ['tolerant_match'],
    ['replace_all'],
    ['tolerant_match', 'replace_all'],
  ]) {
    assert.equal(isValidBridgeWorkerCapabilities({
      ...previewOnly,
      workspaceTools: { ...previewOnly.workspaceTools, editFileFeatures: features },
    }), true, features.join(','));
  }
  assert.equal(isValidBridgeWorkerCapabilities({
    ...previewOnly,
    workspaceTools: {
      ...previewOnly.workspaceTools,
      editFileFeatures: ['expected_base_sha256', 'tolerant_match'],
    },
  }), false);
});

test('workspace commands require bounded sandbox inputs and outputs', () => {
  const request = {
    protocolVersion: 1 as const,
    operation: 'execute_command' as const,
    workspaceId: 'primary',
    command: 'npm test',
    cwd: 'packages/code',
    timeoutMs: 60_000,
    maxOutputBytes: 1024,
  };
  assert.equal(isWorkspaceToolRequest(request), true);
  assert.equal(isWorkspaceToolRequest({ ...request, command: '   ' }), false);
  assert.equal(
    isWorkspaceToolRequest({ ...request, command: `echo\0secret` }),
    false,
  );
  assert.equal(
    isWorkspaceToolRequest({ ...request, cwd: '../outside' }),
    false,
  );
  assert.equal(
    isWorkspaceToolRequest({ ...request, timeoutMs: 300_001 }),
    false,
  );
  assert.equal(
    isWorkspaceToolRequest({ ...request, maxOutputBytes: 1024 * 1024 + 1 }),
    false,
  );

  const result = {
    protocolVersion: 1 as const,
    operation: 'execute_command' as const,
    workspaceId: 'primary',
    exitCode: 0,
    stdout: 'ok\n',
    stderr: '',
    truncated: false,
    timedOut: false,
  };
  assert.equal(isWorkspaceToolResult(request, result), true);
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      stdout: 'x'.repeat(1025),
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      exitCode: null,
    }),
    false,
  );
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      exitCode: null,
      timedOut: true,
    }),
    true,
  );
  assert.equal(
    isWorkspaceToolResult(request, {
      ...result,
      hostCwd: '/Users/operator/project',
    }),
    false,
  );
});

test('workspace capabilities allow per-workspace operation restrictions', () => {
  const capabilities = {
    statefulWorkspace: true,
    sandboxProfile: 'nsjail',
    runtimes: ['bash'],
    workspaceTools: {
      protocolVersion: 1,
      operations: ['read_file', 'write_file'],
      workspaces: [
        { id: 'readonly', operations: ['read_file'] },
        {
          id: 'writable',
          operations: ['read_file', 'write_file'],
          workspaceInstances: ['git_worktree'],
        },
      ],
    },
  };
  assert.equal(isValidBridgeWorkerCapabilities(capabilities), true);
  assert.equal(
    isValidBridgeWorkerCapabilities({
      ...capabilities,
      workspaceTools: {
        ...capabilities.workspaceTools,
        workspaces: [{ id: 'invalid', operations: ['edit_file'] }],
      },
    }),
    false,
  );
});

test('workspace programmatic capability is closed to Bash command roots', () => {
  const workspaceTools = {
    protocolVersion: 1,
    operations: ['execute_command'],
    programmaticLanguages: ['bash'],
    workspaces: [{ id: 'project-a' }],
  };
  assert.equal(
    isValidBridgeWorkerCapabilities({
      statefulWorkspace: false,
      sandboxProfile: 'anthropic-srt',
      runtimes: [],
      workspaceTools,
    }),
    true,
  );
  assert.equal(
    isValidBridgeWorkerCapabilities({
      statefulWorkspace: false,
      sandboxProfile: 'anthropic-srt',
      runtimes: [],
      workspaceTools: { ...workspaceTools, operations: ['read_file'] },
    }),
    false,
  );
  assert.equal(
    isValidBridgeWorkerCapabilities({
      statefulWorkspace: false,
      sandboxProfile: 'anthropic-srt',
      runtimes: [],
      workspaceTools: { ...workspaceTools, programmaticLanguages: ['python'] },
    }),
    false,
  );
});

test('workspace programmatic requests accept only stable input cache identities', () => {
  const request = {
    headers: {},
    body: {
      language: 'bash',
      version: '5.2',
      execution_id: 'execution_1',
      replay_tool_count: 2,
      max_output_files: 50,
      max_output_file_bytes: 10_000_000,
      session_id: 'session-1',
      workspace_instance_id: 'a'.repeat(64),
      files: [
        { name: 'main.sh', content: 'echo ready' },
        {
          name: 'skills/example.txt',
          id: 'file-1',
          storage_session_id: 'storage-1',
          input_cache_key: 'a'.repeat(64),
        },
      ],
    },
  };
  assert.equal(isBridgeWorkspaceProgrammaticRequest(request), true);
  assert.equal(
    isBridgeWorkspaceProgrammaticRequest({
      ...request,
      body: { ...request.body, workspace_instance_id: '../escape' },
    }),
    false,
  );
  assert.equal(
    isBridgeWorkspaceProgrammaticRequest({
      ...request,
      body: {
        ...request.body,
        files: [request.body.files[0], { ...request.body.files[1], input_cache_key: '../cache' }],
      },
    }),
    false,
  );
  for (const body of [
    { ...request.body, execution_id: '../execution' },
    { ...request.body, replay_tool_count: -1 },
    { ...request.body, replay_tool_count: 257 },
    { ...request.body, max_output_files: -1 },
    { ...request.body, max_output_files: 101 },
    { ...request.body, max_output_file_bytes: 0 },
    { ...request.body, max_output_file_bytes: 10 * 1024 * 1024 + 1 },
  ]) {
    assert.equal(
      isBridgeWorkspaceProgrammaticRequest({ ...request, body }),
      false,
    );
  }
});

test('workspace programmatic history can use the bounded replay aggregate budget', () => {
  const history = 'h'.repeat(10 * 1024 * 1024 + 1);
  const body = {
    language: 'bash',
    version: '5.2',
    session_id: 'session-1',
    files: [
      { name: 'main.sh', content: 'echo ready' },
      { name: '_ptc_history.json', content: history },
    ],
  };
  assert.equal(isBridgeWorkspaceProgrammaticRequest({ headers: {}, body }), true);
  assert.equal(
    isBridgeWorkspaceProgrammaticRequest({
      headers: {},
      body: {
        ...body,
        files: [
          { name: 'main.sh', content: history },
          { name: '_ptc_history.json', content: '{}' },
        ],
      },
    }),
    false,
  );
});

test('workspace programmatic requests reject non-canonical file paths', () => {
  for (const name of ['./main.sh', 'scripts//main.sh', 'scripts/./main.sh', '.']) {
    assert.equal(
      isBridgeWorkspaceProgrammaticRequest({
        headers: {},
        body: {
          language: 'bash',
          version: '5.2',
          session_id: 'session-1',
          files: [
            { name: 'main.sh', content: 'echo ready' },
            { name, content: 'data' },
          ],
        },
      }),
      false,
      name,
    );
  }
});

test('workspace programmatic requests reject ancestor-descendant input conflicts', () => {
  for (const names of [
    ['main.sh', 'main.sh/data.txt'],
    ['main.sh', 'assets', 'assets/logo.png'],
    ['main.sh', 'deep/path/file.txt', 'deep'],
  ]) {
    assert.equal(
      isBridgeWorkspaceProgrammaticRequest({
        headers: {},
        body: {
          language: 'bash',
          version: '5.2',
          session_id: 'session-1',
          files: names.map(name => ({ name, content: 'data' })),
        },
      }),
      false,
      names.join(', '),
    );
  }
});

test('bridge artifact policy and media types match the hardened gateway contract', () => {
  assert.equal(isSupportedBridgeArtifactName('reports/result.json'), true);
  assert.equal(isSupportedBridgeArtifactName('preview.png'), true);
  assert.equal(isSupportedBridgeArtifactName('model.bin'), false);
  assert.equal(isSupportedBridgeArtifactName('figures/plot.typ'), true);
  assert.equal(bridgeArtifactMediaType('preview.png'), 'image/png');
  assert.equal(bridgeArtifactMediaType('reports/result.json'), 'application/json');
  assert.equal(bridgeArtifactMediaType('figures/plot.typ'), 'text/plain');
  assert.equal(bridgeArtifactMediaType('Dockerfile'), 'application/octet-stream');
  // XLSB (Excel Binary Workbook) — sandboxed code can produce these via
  // `pd.read_excel(path, engine='calamine')`-backed workflows; the egress
  // gateway must accept them with the correct Content-Type rather than
  // falling back to application/octet-stream.
  assert.equal(isSupportedBridgeArtifactName('report.xlsb'), true);
  assert.equal(
    bridgeArtifactMediaType('report.xlsb'),
    'application/vnd.ms-excel.sheet.binary.macroenabled.12',
  );
});

test('linked-worktree lanes nest beneath their checkout key and conflict only with it', () => {
  const instanceId = 'a'.repeat(64);
  const lane = workspaceIsolationKey('repo', undefined, 'task-a');
  const sibling = workspaceIsolationKey('repo', undefined, 'task-b');
  const nested = workspaceIsolationKey('repo', instanceId, 'task-a');
  assert.notEqual(lane, workspaceIsolationKey('repo'));
  assert.notEqual(lane, workspaceIsolationKey('repo\0task-a'));
  assert.notEqual(nested, lane);
  assert.equal(workspaceIsolationParent(lane), 'repo');
  assert.equal(workspaceIsolationParent(nested), workspaceIsolationKey('repo', instanceId));
  assert.equal(workspaceIsolationParent('repo'), undefined);
  assert.equal(workspaceIsolationParent(workspaceIsolationKey('repo', instanceId)), undefined);
  assert.equal(workspaceIsolationKeysConflict(lane, 'repo'), true);
  assert.equal(workspaceIsolationKeysConflict('repo', lane), true);
  assert.equal(workspaceIsolationKeysConflict(lane, lane), true);
  assert.equal(workspaceIsolationKeysConflict(lane, sibling), false);
  assert.equal(workspaceIsolationKeysConflict(nested, 'repo'), false);
  assert.equal(workspaceIsolationKeysConflict(nested, workspaceIsolationKey('repo', instanceId)), true);
});

test('workspace requests accept only a single safe worktree name', () => {
  const base = { protocolVersion: 1, operation: 'read_file', workspaceId: 'repo', path: 'README.md' };
  for (const worktree of ['task-a', 'fix_16464', 'v2.0']) {
    assert.equal(isWorkspaceToolRequest({ ...base, worktree }), true, worktree);
  }
  for (const worktree of ['', '.hidden', '..', 'a/b', 'a\\b', 'task.lock', 'x'.repeat(129), 7, null]) {
    assert.equal(isWorkspaceToolRequest({ ...base, worktree }), false, String(worktree));
  }
  const programmatic = (workspace_worktree: string) => ({
    headers: {},
    body: {
      language: 'bash',
      version: '5.2.0',
      session_id: 'session',
      files: [{ name: 'main.sh', content: 'true' }],
      workspace_worktree,
    },
  });
  assert.equal(isBridgeWorkspaceProgrammaticRequest(programmatic('task-a')), true);
  assert.equal(isBridgeWorkspaceProgrammaticRequest(programmatic('../x')), false);
});

test('workspace capabilities advertise linked-worktree scopes exactly', () => {
  const capabilities = (workspaceScopes: unknown) => ({
    statefulWorkspace: false,
    sandboxProfile: 'anthropic-srt',
    runtimes: [],
    workspaceTools: {
      protocolVersion: 1,
      operations: ['read_file'],
      workspaces: [{ id: 'repo', workspaceScopes }],
    },
  });
  assert.equal(isValidBridgeWorkerCapabilities(capabilities(['git_linked_worktree'])), true);
  assert.equal(isValidBridgeWorkerCapabilities(capabilities(['git_worktree'])), false);
  assert.equal(isValidBridgeWorkerCapabilities(capabilities([])), false);
  assert.equal(isValidBridgeWorkerCapabilities(capabilities('git_linked_worktree')), false);
});

test('command requests accept detached only as true and never with an environment action', () => {
  const base = { protocolVersion: 1, operation: 'execute_command', workspaceId: 'repo', command: 'npm test' };
  assert.equal(isWorkspaceToolRequest(base), true);
  assert.equal(isWorkspaceToolRequest({ ...base, detached: true }), true);
  assert.equal(isWorkspaceToolRequest({ ...base, detached: true, worktree: 'task-a', timeoutMs: 90_000 }), true);
  assert.equal(isWorkspaceToolRequest({ ...base, detached: true, workspaceInstanceId: 'a'.repeat(64) }), true);
  for (const detached of [false, 'true', 1, 0, null, {}, []]) {
    assert.equal(isWorkspaceToolRequest({ ...base, detached }), false, JSON.stringify(detached));
  }
  const environmentAction = { name: 'test', fingerprint: 'f'.repeat(64) };
  assert.equal(isWorkspaceToolRequest({ ...base, environmentAction }), true);
  assert.equal(isWorkspaceToolRequest({ ...base, environmentAction, detached: true }), false);
  assert.equal(
    isWorkspaceToolRequest({ protocolVersion: 1, operation: 'read_file', workspaceId: 'repo', path: 'README.md', detached: true }),
    false,
  );
});

test('workspace capabilities advertise the detached command feature exactly', () => {
  const capabilities = (operations: string[], commandFeatures: unknown) => ({
    statefulWorkspace: false,
    sandboxProfile: 'anthropic-srt',
    runtimes: [],
    workspaceTools: {
      protocolVersion: 1,
      operations,
      workspaces: [{ id: 'repo' }],
      commandFeatures,
    },
  });
  assert.equal(isValidBridgeWorkerCapabilities(capabilities(['execute_command'], ['detached'])), true);
  assert.equal(isValidBridgeWorkerCapabilities(capabilities(['read_file', 'execute_command'], undefined)), true);
  assert.equal(isValidBridgeWorkerCapabilities(capabilities(['read_file'], ['detached'])), false);
  for (const commandFeatures of [[], ['lane_git'], ['detached', 'detached'], 'detached', null, [true]]) {
    assert.equal(
      isValidBridgeWorkerCapabilities(capabilities(['execute_command'], commandFeatures)),
      false,
      JSON.stringify(commandFeatures),
    );
  }
});

test('a detached command key never equals or nests with a checkout or lane key', () => {
  const instanceId = 'a'.repeat(64);
  const detached = workspaceDetachedCommandKey('assignment-1');
  const others = [
    'repo',
    'assignment-1',
    workspaceIsolationKey('repo', instanceId),
    workspaceIsolationKey('repo', undefined, 'task-a'),
    workspaceIsolationKey('repo', instanceId, 'task-a'),
    workspaceIsolationKey('repo', undefined, 'assignment-1'),
    workspaceDetachedCommandKey('assignment-2'),
  ];
  assert.equal(isWorkspaceDetachedCommandKey(detached), true);
  assert.equal(workspaceIsolationParent(detached), undefined);
  assert.equal(workspaceIsolationKeysConflict(detached, detached), true);
  for (const other of others) {
    assert.notEqual(detached, other);
    assert.equal(workspaceIsolationKeysConflict(detached, other), false, JSON.stringify(other));
    assert.equal(workspaceIsolationKeysConflict(other, detached), false, JSON.stringify(other));
  }
  for (const other of others.slice(0, -1)) {
    assert.equal(isWorkspaceDetachedCommandKey(other), false, JSON.stringify(other));
  }
});

test('worktree lifecycle requests and results are bound to one named lane', () => {
  const target = { protocolVersion: 1, workspaceId: 'repo', worktree: 'review' } as const;
  const create = { ...target, operation: 'create_worktree', commit: 'a'.repeat(40) } as const;
  const remove = { ...target, operation: 'remove_worktree' } as const;

  for (const request of [create, remove]) {
    assert.equal(isWorkspaceToolRequest(request), true);
    assert.equal(isWorkspaceMutationOperation(request.operation), true);
    assert.equal(isWorkspaceToolResult(request, request), true);
    for (const worktree of [undefined, '', '../review', 'review/child']) {
      assert.equal(isWorkspaceToolRequest({ ...request, worktree }), false);
    }
    for (const extra of [{ workspaceInstanceId: 'a'.repeat(64) }, { command: 'git status' },
      { cwd: '.' }, { detached: true }, { force: true }, { path: '.worktrees/review' }]) {
      assert.equal(isWorkspaceToolRequest({ ...request, ...extra }), false);
      assert.equal(isWorkspaceToolResult(request, { ...request, ...extra }), false);
    }
    assert.equal(isWorkspaceToolResult(request, { ...request, worktree: 'another' }), false);
  }

  assert.equal(isWorkspaceToolRequest({ ...create, commit: 'b'.repeat(64) }), true);
  for (const commit of [undefined, 'HEAD', 'abc123', 'a'.repeat(41)]) {
    assert.equal(isWorkspaceToolRequest({ ...create, commit }), false);
  }
  assert.equal(isWorkspaceToolResult(create, { ...create, commit: 'b'.repeat(40) }), false);
  assert.equal(isWorkspaceToolRequest({ ...remove, commit: create.commit }), false);
});

test('a caller cannot include bridge owner scope in a create request', () => {
  assert.equal(isWorkspaceToolRequest({
    protocolVersion: 1, workspaceId: 'project', worktree: 'lane', operation: 'create_worktree',
    commit: 'a'.repeat(40), worktreeOwnerScope: 'b'.repeat(64),
  }), false);
});

test('worktree lifecycle can only be explicitly advertised on linked workspaces', () => {
  const capabilities = {
    protocolVersion: 1,
    operations: ['read_file', 'create_worktree', 'remove_worktree'],
    workspaces: [
      { id: 'linked', workspaceScopes: ['git_linked_worktree'], operations: ['read_file', 'create_worktree'] },
      { id: 'ordinary', operations: ['read_file'] },
    ],
  };
  assert.equal(isValidBridgeWorkspaceToolCapabilities(capabilities), true);
  assert.equal(isValidBridgeWorkspaceToolCapabilities({ ...capabilities, worktreeOwnerScope: true }), true);
  assert.equal(isValidBridgeWorkspaceToolCapabilities({ ...capabilities, worktreeOwnerScope: false }), false);
  assert.equal(isValidBridgeWorkspaceToolCapabilities({
    ...capabilities, worktreeOwnerScope: true, workspaces: [capabilities.workspaces[1]],
  }), false);
  assert.equal(isValidBridgeWorkspaceToolCapabilities({
    ...capabilities, workspaces: [{ id: 'ordinary', operations: ['remove_worktree'] }],
  }), false);
});
