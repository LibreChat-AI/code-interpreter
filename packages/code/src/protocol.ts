import { createHash } from 'node:crypto';
import { isCommandSecretsPublicKey, isSealedCommandSecrets } from './secrets-protocol.js';
import type { SealedCommandSecrets } from './secrets-protocol.js';

export const BRIDGE_PROTOCOL_VERSION = 1 as const;
export const BRIDGE_WORKER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const BRIDGE_SANDBOX_PROFILE_MAX_LENGTH = 128;
export const BRIDGE_RUNTIME_MAX_COUNT = 32;
export const BRIDGE_RUNTIME_MAX_LENGTH = 64;
export const BRIDGE_WORKSPACE_MAX_COUNT = 32;
export const BRIDGE_WORKSPACE_NAME_MAX_LENGTH = 128;
export const BRIDGE_WORKSPACE_PATH_MAX_LENGTH = 4096;
export const BRIDGE_WORKSPACE_QUERY_MAX_LENGTH = 4096;
export const BRIDGE_WORKSPACE_READ_MAX_BYTES = 1024 * 1024;
/** Largest original an `encoding: 'base64'` picture read returns. */
export const BRIDGE_WORKSPACE_READ_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** Marks a settlement that carries a picture, so Code API can pace such bodies before it reads them. */
export const BRIDGE_PICTURE_HEADER = 'X-LibreChat-Code-Picture';
export const BRIDGE_WORKSPACE_WRITE_MAX_BYTES = 1024 * 1024;
export const BRIDGE_WORKSPACE_EDIT_MAX_EDITS = 100;
export const BRIDGE_WORKSPACE_READ_MAX_LINES = 500;
export const BRIDGE_WORKSPACE_SEARCH_MAX_RESULTS = 200;
export const BRIDGE_WORKSPACE_SEARCH_TEXT_MAX_LENGTH = 2000;
export const BRIDGE_WORKSPACE_LIST_MAX_RESULTS = 500;
export const BRIDGE_WORKSPACE_COMMAND_MAX_BYTES = 32 * 1024;
export const BRIDGE_WORKSPACE_COMMAND_DEFAULT_TIMEOUT_MS = 30_000;
export const BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS = 5 * 60_000;
/** Reserve within the assignment budget for native process cleanup and result settlement. */
export const BRIDGE_WORKSPACE_COMMAND_SETTLEMENT_RESERVE_MS = 5_000;
export const BRIDGE_WORKSPACE_COMMAND_DEFAULT_OUTPUT_BYTES = 256 * 1024;
export const BRIDGE_WORKSPACE_COMMAND_MAX_OUTPUT_BYTES = 1024 * 1024;
export const BRIDGE_WORKSPACE_COMMAND_SIGNAL_MAX_LENGTH = 32;
export const BRIDGE_WORKSPACE_PROGRAMMATIC_MAX_FILES = 100;
export const BRIDGE_WORKSPACE_PROGRAMMATIC_MAX_INPUT_FILES =
    BRIDGE_WORKSPACE_PROGRAMMATIC_MAX_FILES - 2;
export const BRIDGE_WORKSPACE_PROGRAMMATIC_TRANSFER_CONCURRENCY = 4;
export const BRIDGE_WORKSPACE_PROGRAMMATIC_TRANSFER_TIMEOUT_MS = 30_000;

/** Reserve a bounded share for all input/output batches, not per-file grants. */
export function programmaticTransferReserveMs(jobTimeoutMs: number): number {
  return Math.max(1, Math.floor(jobTimeoutMs / 3));
}
export const BRIDGE_WORKSPACE_PROGRAMMATIC_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const BRIDGE_WORKSPACE_PROGRAMMATIC_MAX_HISTORY_BYTES = 40_000_000;
export const BRIDGE_WORKSPACE_PROGRAMMATIC_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
/** Default per-file `import_file` ceiling; Code API and each worker may configure their own. */
export const BRIDGE_WORKSPACE_IMPORT_FILE_DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
/** Longest execution budget Code API grants one `import_file` transfer. */
export const BRIDGE_WORKSPACE_IMPORT_FILE_TIMEOUT_MS = 5 * 60_000;
const BRIDGE_WORKSPACE_IMPORT_FILE_HANDLE_MAX_LENGTH = 32_768;
const BRIDGE_WORKSPACE_IMPORT_FILE_GRANT_MAX_LENGTH = 256 * 1024;
/** How long Code API drains a clean rejection after Stop cancels a workspace mutation. */
export const BRIDGE_CANCELLED_WORKSPACE_SETTLEMENT_GRACE_MS = 5_000;

/**
 * Artifact names accepted by the hardened egress gateway. Keep this policy in
 * the bridge protocol package so a remote worker can reject unsupported output
 * locally instead of discovering the mismatch only after mutating a workspace.
 */
const BRIDGE_ARTIFACT_EXTENSIONS = new Set([
    '.c',
    '.cs',
    '.cpp',
    '.go',
    '.java',
    '.js',
    '.kt',
    '.kts',
    '.lua',
    '.php',
    '.pl',
    '.ps1',
    '.py',
    '.r',
    '.rb',
    '.rs',
    '.scala',
    '.sh',
    '.sql',
    '.swift',
    '.ts',
    '.jsx',
    '.tsx',
    '.groovy',
    '.css',
    '.htm',
    '.html',
    '.less',
    '.sass',
    '.scss',
    '.svg',
    '.svelte',
    '.vue',
    '.adoc',
    '.asciidoc',
    '.md',
    '.rst',
    '.tex',
    '.typ',
    '.txt',
    '.wiki',
    '.csv',
    '.json',
    '.bson',
    '.json5',
    '.jsonl',
    '.parquet',
    '.tsv',
    '.xml',
    '.yaml',
    '.yml',
    '.bpmn',
    '.dmn',
    '.drawio',
    '.dot',
    '.gv',
    '.mmd',
    '.puml',
    '.ics',
    '.ical',
    '.ifb',
    '.icalendar',
    '.conf',
    '.env',
    '.gitignore',
    '.ini',
    '.properties',
    '.toml',
    '.doc',
    '.docx',
    '.pdf',
    '.ppt',
    '.pptx',
    '.xls',
    '.xlsx',
    '.odt',
    '.ods',
    '.odp',
    '.rtf',
    '.avif',
    '.bmp',
    '.gif',
    '.ico',
    '.jpeg',
    '.jpg',
    '.png',
    '.tif',
    '.tiff',
    '.webp',
    '.eot',
    '.ttf',
    '.woff',
    '.woff2',
    '.7z',
    '.bz2',
    '.gz',
    '.gzip',
    '.rar',
    '.tar',
    '.zip',
    '.tf',
    '.tfvars',
    '.tfstate',
    '.hcl',
    '.dockerfile',
    '.Dockerfile',
    '.dockerignore',
    '.helmignore',
    '.helmfile',
    '.jenkinsfile',
    '.vagrantfile',
    '.eslintrc',
    '.prettierrc',
    '.editorconfig',
    '.nomad',
    '.bat',
    '.cmd',
    '.deb',
    '.log',
    '.rpm',
    '.vbs',
]);

function portableBasename(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1);
}

/** Apply the gateway's extension allowlist without importing service code. */
export function isSupportedBridgeArtifactName(name: string): boolean {
  const basename = portableBasename(name);
  if (basename === '.dirkeep') return true;
  const dot = basename.lastIndexOf('.');
  const extension = dot > 0 ? basename.slice(dot).toLowerCase() : '';
  const dottedBasename = `.${basename}`;
  return (
    (extension !== '' && BRIDGE_ARTIFACT_EXTENSIONS.has(extension)) ||
    BRIDGE_ARTIFACT_EXTENSIONS.has(basename) ||
    BRIDGE_ARTIFACT_EXTENSIONS.has(basename.toLowerCase()) ||
    (extension === '' &&
      (BRIDGE_ARTIFACT_EXTENSIONS.has(dottedBasename) ||
        BRIDGE_ARTIFACT_EXTENSIONS.has(dottedBasename.toLowerCase())))
  );
}

const BRIDGE_ARTIFACT_MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.bpmn': 'application/xml',
  '.bz2': 'application/x-bzip2',
  '.c': 'text/x-c',
  '.conf': 'text/plain',
  '.cpp': 'text/x-c++src',
  '.css': 'text/css',
  '.csv': 'text/csv',
  '.dmn': 'application/xml',
  '.doc': 'application/msword',
    '.docx':
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.dot': 'text/vnd.graphviz',
  '.drawio': 'application/xml',
  '.gif': 'image/gif',
  '.gv': 'text/vnd.graphviz',
  '.gz': 'application/gzip',
  '.gzip': 'application/gzip',
  '.htm': 'text/html',
  '.html': 'text/html',
  '.ico': 'image/x-icon',
  '.ics': 'text/calendar',
  '.ifb': 'text/calendar',
  '.ical': 'text/calendar',
  '.icalendar': 'text/calendar',
  '.ini': 'text/plain',
  '.java': 'text/x-java-source',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.json5': 'application/json5',
  '.jsonl': 'application/x-ndjson',
  '.jsx': 'text/jsx',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.mmd': 'text/plain',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.parquet': 'application/vnd.apache.parquet',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx':
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.puml': 'text/plain',
  '.py': 'text/x-python',
  '.rst': 'text/x-rst',
  '.rtf': 'application/rtf',
  '.sh': 'application/x-sh',
  '.sql': 'application/sql',
  '.svg': 'image/svg+xml',
  '.tar': 'application/x-tar',
  '.tex': 'application/x-tex',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.toml': 'application/toml',
  '.ts': 'text/typescript',
  '.tsx': 'text/tsx',
  '.tsv': 'text/tab-separated-values',
  '.txt': 'text/plain',
  '.typ': 'text/plain',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.xls': 'application/vnd.ms-excel',
    '.xlsx':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.zip': 'application/zip',
};

/** Infer a safe response media type from an already-validated artifact name. */
export function bridgeArtifactMediaType(name: string): string {
  const basename = portableBasename(name).toLowerCase();
  const dot = basename.lastIndexOf('.');
  const extension = dot > 0 ? basename.slice(dot) : basename;
  return BRIDGE_ARTIFACT_MEDIA_TYPES[extension] ?? 'application/octet-stream';
}

export type BridgeProtocolVersion = typeof BRIDGE_PROTOCOL_VERSION;

/** One path segment naming a linked worktree at `<root>/.worktrees/<name>`. */
export const BRIDGE_LINKED_WORKTREE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidLinkedWorktreeName(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        BRIDGE_LINKED_WORKTREE_NAME_PATTERN.test(value) &&
        !value.endsWith('.lock')
    );
}

const LINKED_WORKTREE_KEY_PREFIX = '\0linked-worktree\0';

/** Collision-free identity shared by scheduling and worker quarantine state.
 * A linked worktree lane nests beneath the key of the checkout that owns it. */
export function workspaceIsolationKey(
    workspaceId: string,
    instanceId?: string,
    worktree?: string,
): string {
    const base = instanceId === undefined
        ? workspaceId
        : `\0git-worktree\0${workspaceId}\0${instanceId}`;
    return worktree === undefined
        ? base
        : `${LINKED_WORKTREE_KEY_PREFIX}${base}\0${worktree}`;
}

/** The checkout key a linked-worktree lane nests beneath, or undefined for a root key.
 * Scheduling treats a lane and its parent as conflicting; sibling lanes do not. */
export function workspaceIsolationParent(key: string): string | undefined {
    if (!key.startsWith(LINKED_WORKTREE_KEY_PREFIX)) return undefined;
    const separator = key.lastIndexOf('\0');
    return separator <= LINKED_WORKTREE_KEY_PREFIX.length
        ? undefined
        : key.slice(LINKED_WORKTREE_KEY_PREFIX.length, separator);
}

/** Two isolation keys may not execute concurrently when either nests the other. */
export function workspaceIsolationKeysConflict(left: string, right: string): boolean {
    return (
        left === right ||
        workspaceIsolationParent(left) === right ||
        workspaceIsolationParent(right) === left
    );
}

const DETACHED_COMMAND_KEY_PREFIX = '\0detached-command\0';

/** Scheduling identity of one detached command. Unique per assignment, it never equals
 * or nests with a checkout or lane key, so it neither waits for nor holds a worktree. */
export function workspaceDetachedCommandKey(assignmentId: string): string {
    return `${DETACHED_COMMAND_KEY_PREFIX}${assignmentId}`;
}

export function isWorkspaceDetachedCommandKey(key: string): boolean {
    return key.startsWith(DETACHED_COMMAND_KEY_PREFIX);
}

export type BridgeWorkspaceToolOperation =
  | 'read_file'
  | 'search_text'
  | 'list_files'
  | 'write_file'
  | 'preview_edit'
  | 'edit_file'
  | 'execute_command'
  | 'import_file'
  | WorkspaceLifecycleOperation;

export type WorkspaceLifecycleOperation = 'create_worktree' | 'remove_worktree';

export function isWorkspaceLifecycleOperation(
  operation: unknown,
): operation is WorkspaceLifecycleOperation {
  return operation === 'create_worktree' || operation === 'remove_worktree';
}

/** Operations that may change workspace contents and therefore arm the durable mutation guard. */
export function isWorkspaceMutationOperation(
  operation: BridgeWorkspaceToolOperation,
): boolean {
  return (
    operation === 'write_file' ||
    operation === 'edit_file' ||
    operation === 'execute_command' ||
    operation === 'import_file' ||
    isWorkspaceLifecycleOperation(operation)
  );
}

export type WorkspaceWriteFileMode = 'replace' | 'create';
export type WorkspaceEditFileMode = 'single' | 'batch';
export type WorkspaceEditFileFeature =
  | 'expected_base_sha256'
  | 'tolerant_match'
  | 'replace_all';
/** Every edit feature this protocol version defines, for capability validation. */
export const WORKSPACE_EDIT_FILE_FEATURES: readonly WorkspaceEditFileFeature[] = [
  'expected_base_sha256',
  'tolerant_match',
  'replace_all',
];
/** `tolerant` falls back from exact matching to whitespace-tolerant strategies. */
export type WorkspaceEditMatching = 'exact' | 'tolerant';
export type WorkspaceEditMatchStrategy =
  | 'exact'
  | 'line-trimmed'
  | 'whitespace-normalized'
  | 'indentation-flexible';
const WORKSPACE_EDIT_MATCH_STRATEGIES = new Set<WorkspaceEditMatchStrategy>([
  'exact',
  'line-trimmed',
  'whitespace-normalized',
  'indentation-flexible',
]);

/** A branch name reportable to LibreChat: 1 to 256 chars, no control characters. */
export function boundedBranch(value: unknown): string | null {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    // Git forbids only ASCII controls in ref names; the header must also never show Unicode
    // controls, format characters (bidi overrides, zero-width) or line and paragraph separators.
    !/[\x00-\x1f\x7f\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
    ? value
    : null;
}

/** A commit id reportable to LibreChat: 40 (SHA-1) or 64 (SHA-256) lowercase hex chars. */
export function boundedHead(value: unknown): string | null {
  return typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value)
    ? value
    : null;
}

/** `image`: `read_file` may ask for a picture's bytes with `encoding: 'base64'`. */
export type WorkspaceReadFileFeature = 'image';
export type WorkspaceImageMimeType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
/** Leading bytes `workspaceImageMimeType` needs to name a picture's type. */
export const WORKSPACE_IMAGE_HEADER_BYTES = 12;

/** A picture's type by its leading bytes, never by its file name; undefined for anything else. */
export function workspaceImageMimeType(header: Uint8Array): WorkspaceImageMimeType | undefined {
  const bytes = Buffer.from(header.buffer, header.byteOffset, header.byteLength);
  const starts = (signature: string, offset = 0): boolean =>
    bytes.toString('latin1', offset, offset + signature.length) === signature;
  if (starts('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (starts('\xff\xd8\xff')) return 'image/jpeg';
  if (starts('GIF87a') || starts('GIF89a')) return 'image/gif';
  if (starts('RIFF') && starts('WEBP', 8)) return 'image/webp';
  return undefined;
}

export type WorkspaceListFileFeature = 'after_path';
const WORKSPACE_COMMAND_RESULT_FEATURES = ['lane_git', 'resources'] as const;
/**
 * `lane_git`: `execute_command` results may carry `laneGit`. `resources`: they may carry
 * `resources`. Each is sent only when Code API echoes it.
 */
export type WorkspaceCommandResultFeature = (typeof WORKSPACE_COMMAND_RESULT_FEATURES)[number];
const commandResultFeatures = new Set<unknown>(WORKSPACE_COMMAND_RESULT_FEATURES);

/** A non-empty list of known command result features, each at most once. */
function areWorkspaceCommandResultFeatures(value: unknown): value is WorkspaceCommandResultFeature[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((feature) => commandResultFeatures.has(feature)) &&
    new Set(value).size === value.length
  );
}
/** `detached`: `execute_command` requests may carry `detached`. Sent only when Code API offers it. */
export type WorkspaceCommandFeature = 'detached';

/** Git state of the lane a command ran in. Never carries paths, remotes or repository content. */
export interface WorkspaceLaneGit {
  /** Checked-out branch, or null when HEAD is detached or the name is not reportable. */
  branch: string | null;
  /** HEAD commit (40 or 64 lowercase hex), or null before the first commit or when unreportable. */
  head: string | null;
}

export function isWorkspaceLaneGit(value: unknown): value is WorkspaceLaneGit {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  const keys = Object.keys(state);
  return (
    keys.length === 2 &&
    keys.includes('branch') &&
    keys.includes('head') &&
    (state.branch === null || (state.branch !== undefined && boundedBranch(state.branch) === state.branch)) &&
    (state.head === null || (state.head !== undefined && boundedHead(state.head) === state.head))
  );
}

/**
 * What one command used on the worker. Every field is optional and is omitted when the host
 * cannot measure it; nothing here is estimated. Numbers only: no paths, names or command text.
 */
export interface WorkspaceCommandResources {
  /** Wall-clock milliseconds from spawn to exit. */
  durationMs?: number;
  /**
   * User plus system CPU milliseconds of the command's process tree at its last sample: a lower
   * bound. Linux only.
   */
  cpuMs?: number;
  /**
   * Highest sampled sum of resident memory across the command's process tree, in bytes. Shared
   * pages count once per process, and a spike between samples is missed. Linux only.
   */
  peakMemoryBytes?: number;
  /**
   * True when the kernel's OOM killer ran while the command did and the command ended by a
   * SIGKILL the worker did not send. False when the kernel killed nothing in that time. Omitted
   * when the host has no OOM counter or the kill cannot be attributed to this command.
   */
  oomKilled?: boolean;
}

const WORKSPACE_COMMAND_RESOURCE_KEYS = new Set(['durationMs', 'cpuMs', 'peakMemoryBytes', 'oomKilled']);

function isResourceCount(value: unknown): boolean {
  return value === undefined || (Number.isSafeInteger(value) && Number(value) >= 0);
}

export function isWorkspaceCommandResources(value: unknown): value is WorkspaceCommandResources {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const resources = value as Record<string, unknown>;
  return (
    Object.keys(resources).every((key) => WORKSPACE_COMMAND_RESOURCE_KEYS.has(key) && resources[key] !== undefined) &&
    isResourceCount(resources.durationMs) &&
    isResourceCount(resources.cpuMs) &&
    isResourceCount(resources.peakMemoryBytes) &&
    (resources.oomKilled === undefined || typeof resources.oomKilled === 'boolean')
  );
}
export type WorkspaceProgrammaticLanguage = 'bash';

export interface BridgeWorkspaceDescriptor {
  id: string;
  name?: string;
  instructions?: RepositoryInstructionDescriptor[];
  /** Optional per-workspace restriction. Omitted by protocol-v1 readers. */
  operations?: BridgeWorkspaceToolOperation[];
  /** Worker-owned isolation schemes available beneath this selected root. */
  workspaceInstances?: ['git_worktree'];
  /** Scheduling scopes available beneath this root. `git_linked_worktree` gives each
   * verified `.worktrees/<name>` linked worktree its own lane. */
  workspaceScopes?: ['git_linked_worktree'];
    environment?: {
        fingerprint: string;
        repo?: string;
        ref?: string;
        actions: string[];
    };
}

export interface BridgeWorkspaceToolCapabilities {
  protocolVersion: BridgeProtocolVersion;
  operations: BridgeWorkspaceToolOperation[];
  workspaces: BridgeWorkspaceDescriptor[];
  /** Opt in to receiving authenticated owner scope on explicit creation leases. */
  worktreeOwnerScope?: true;
  /** Omitted by legacy workers, which only accept replacement writes. */
  writeFileModes?: WorkspaceWriteFileMode[];
  /** Omitted by legacy workers, which only accept single exact replacements. */
  editFileModes?: WorkspaceEditFileMode[];
  /** Omitted by workers that cannot fence edits against a preview revision. */
  editFileFeatures?: WorkspaceEditFileFeature[];
  /** Omitted by workers that can only read text. */
  readFileFeatures?: WorkspaceReadFileFeature[];
  /** Omitted by workers that cannot continue a bounded file listing. */
  listFileFeatures?: WorkspaceListFileFeature[];
  /** Omitted by workers that add nothing to command results, such as lane Git state or resources. */
  commandResultFeatures?: WorkspaceCommandResultFeature[];
  /** Omitted by workers that cannot run a command without holding its worktree. */
  commandFeatures?: WorkspaceCommandFeature[];
  /**
   * Present when `execute_command` requests may carry `secrets`: the public key to seal them for.
   * The worker makes a new key at each start. Announced only when Code API offers it.
   */
  commandSecrets?: { version: 1; publicKey: string };
  /** Languages that can execute PTC replay inside a selected workspace. */
  programmaticLanguages?: WorkspaceProgrammaticLanguage[];
}

export interface WorkspaceReadFileRequest {
  protocolVersion: BridgeProtocolVersion;
  operation: 'read_file';
  workspaceId: string;
  workspaceInstanceId?: string;
  /** Linked worktree lane at `.worktrees/<name>`; paths and cwd are relative to it. */
  worktree?: string;
  path: string;
  startLine?: number;
  maxLines?: number;
  /** Requests an exact bounded instruction snapshot, not a line-oriented file read. */
  instructionSha256?: string;
  /** Requests a whole picture instead of text lines. Needs the negotiated `image` read feature. */
  encoding?: 'base64';
  /** With `encoding`: refuse a larger picture. Defaults to BRIDGE_WORKSPACE_READ_IMAGE_MAX_BYTES. */
  maxBytes?: number;
}

export const REPOSITORY_INSTRUCTION_MAX_BYTES = 32 * 1024;
export interface RepositoryInstructionDescriptor {
  path: 'AGENTS.md' | 'CLAUDE.md';
  /** Bytes in the bounded UTF-8 snapshot, whose digest is sha256. */
  bytes: number;
  sha256: string;
  truncated: boolean;
}

export function isRepositoryInstructionDescriptor(value: unknown): value is RepositoryInstructionDescriptor {
  if (value == null || typeof value !== 'object') return false;
  const descriptor = value as Record<string, unknown>;
  return Object.keys(descriptor).every(key => ['path', 'bytes', 'sha256', 'truncated'].includes(key)) &&
    (descriptor.path === 'AGENTS.md' || descriptor.path === 'CLAUDE.md') &&
    Number.isSafeInteger(descriptor.bytes) && Number(descriptor.bytes) >= 0 && Number(descriptor.bytes) <= REPOSITORY_INSTRUCTION_MAX_BYTES &&
    typeof descriptor.sha256 === 'string' && /^[a-f0-9]{64}$/.test(descriptor.sha256) &&
    typeof descriptor.truncated === 'boolean';
}

export interface WorkspaceReadFileResult {
  protocolVersion: BridgeProtocolVersion;
  operation: 'read_file';
  workspaceId: string;
  path: string;
  content: string;
  startLine: number;
  endLine: number;
  truncated: boolean;
  nextStartLine?: number;
}

/** The answer to a `read_file` request with `encoding: 'base64'`: the file's exact bytes. */
export interface WorkspaceReadImageResult {
  protocolVersion: BridgeProtocolVersion;
  operation: 'read_file';
  workspaceId: string;
  path: string;
  encoding: 'base64';
  mimeType: WorkspaceImageMimeType;
  content: string;
  bytes: number;
  sha256: string;
}

export interface WorkspaceSearchTextRequest {
  protocolVersion: BridgeProtocolVersion;
  operation: 'search_text';
  workspaceId: string;
  workspaceInstanceId?: string;
  /** Linked worktree lane at `.worktrees/<name>`; paths and cwd are relative to it. */
  worktree?: string;
  query: string;
  path?: string;
  maxResults?: number;
}

export interface WorkspaceSearchMatch {
  path: string;
  line: number;
  column: number;
  text: string;
}

export interface WorkspaceSearchTextResult {
  protocolVersion: BridgeProtocolVersion;
  operation: 'search_text';
  workspaceId: string;
  matches: WorkspaceSearchMatch[];
  truncated: boolean;
}

export interface WorkspaceListFilesRequest {
  protocolVersion: BridgeProtocolVersion;
  operation: 'list_files';
  workspaceId: string;
  workspaceInstanceId?: string;
  /** Linked worktree lane at `.worktrees/<name>`; paths and cwd are relative to it. */
  worktree?: string;
  path?: string;
  maxResults?: number;
  /** Continue strictly after this canonical path from a previous page. */
  afterPath?: string;
}

export interface WorkspaceListFilesResult {
  protocolVersion: BridgeProtocolVersion;
  operation: 'list_files';
  workspaceId: string;
  paths: string[];
  truncated: boolean;
  /** Last returned path; pass as afterPath to fetch the next page. */
  nextAfterPath?: string;
}

export interface WorkspaceWriteFileRequest {
  protocolVersion: BridgeProtocolVersion;
  operation: 'write_file';
  workspaceId: string;
  workspaceInstanceId?: string;
  /** Linked worktree lane at `.worktrees/<name>`; paths and cwd are relative to it. */
  worktree?: string;
  path: string;
  content: string;
  /** False requires an atomic create and refuses to replace an existing file. */
  overwrite?: boolean;
}

export interface WorkspaceWriteFileResult {
  protocolVersion: BridgeProtocolVersion;
  operation: 'write_file';
  workspaceId: string;
  path: string;
  created: boolean;
  bytesWritten: number;
}

interface WorkspaceEditFileRequestBase {
  protocolVersion: BridgeProtocolVersion;
  operation: 'edit_file';
  workspaceId: string;
  workspaceInstanceId?: string;
  /** Linked worktree lane at `.worktrees/<name>`; paths and cwd are relative to it. */
  worktree?: string;
  path: string;
  /** Refuses the mutation unless current file bytes match this preview revision. */
  expectedBaseSha256?: string;
  /** Requires the `tolerant_match` edit feature. Omitted means `exact`. */
  matching?: WorkspaceEditMatching;
}

export interface WorkspaceSingleEditFileRequest
    extends WorkspaceEditFileRequestBase {
  /** Legacy single-edit form. */
  oldText: string;
  /** Legacy single-edit form. */
  newText: string;
  edits?: never;
}

export interface WorkspaceBatchEditFileRequest
    extends WorkspaceEditFileRequestBase {
  /** Ordered exact replacements applied atomically as one file mutation. */
  edits: WorkspaceTextEdit[];
  oldText?: never;
  newText?: never;
}

export type WorkspaceEditFileRequest =
    | WorkspaceSingleEditFileRequest
    | WorkspaceBatchEditFileRequest;

export interface WorkspaceTextEdit {
  oldText: string;
  newText: string;
  /** Replaces every match instead of requiring exactly one. Requires `replace_all`. */
  replaceAll?: boolean;
}

/** How one edit matched. Present only when the request set `matching` or `replaceAll`. */
export interface WorkspaceEditMatch {
  strategy: WorkspaceEditMatchStrategy;
  /** Locations replaced; always 1 unless the edit set `replaceAll`. */
  occurrences: number;
}

export interface WorkspaceEditFileResult {
  protocolVersion: BridgeProtocolVersion;
  operation: 'edit_file';
  workspaceId: string;
  path: string;
  /** Number of edits applied, which is always the number requested. */
  replacements: number;
  bytesWritten: number;
  matches?: WorkspaceEditMatch[];
}

interface WorkspacePreviewEditRequestBase {
  protocolVersion: BridgeProtocolVersion;
  operation: 'preview_edit';
  workspaceId: string;
  workspaceInstanceId?: string;
  /** Linked worktree lane at `.worktrees/<name>`; paths and cwd are relative to it. */
  worktree?: string;
  path: string;
  /** Requires the `tolerant_match` edit feature. Omitted means `exact`. */
  matching?: WorkspaceEditMatching;
}

export interface WorkspaceSinglePreviewEditRequest
    extends WorkspacePreviewEditRequestBase {
  oldText: string;
  newText: string;
  edits?: never;
}

export interface WorkspaceBatchPreviewEditRequest
    extends WorkspacePreviewEditRequestBase {
  edits: WorkspaceTextEdit[];
  oldText?: never;
  newText?: never;
}

export type WorkspacePreviewEditRequest =
    | WorkspaceSinglePreviewEditRequest
    | WorkspaceBatchPreviewEditRequest;

export interface WorkspacePreviewEditResult {
  protocolVersion: BridgeProtocolVersion;
  operation: 'preview_edit';
  workspaceId: string;
  path: string;
  content: string;
  hasUtf8Bom: boolean;
  baseSha256: string;
  replacements: number;
  bytesWritten: number;
  matches?: WorkspaceEditMatch[];
}

export interface WorkspaceExecuteCommandRequest {
  protocolVersion: BridgeProtocolVersion;
  operation: 'execute_command';
  workspaceId: string;
  workspaceInstanceId?: string;
  /** Linked worktree lane at `.worktrees/<name>`; paths and cwd are relative to it. */
  worktree?: string;
  /** Shell source evaluated only inside the selected sandbox runtime. */
  command: string;
  /** Portable path relative to the workspace root; defaults to '.'. */
  cwd?: string;
  timeoutMs?: number;
  /** Aggregate UTF-8 stdout and stderr budget. */
  maxOutputBytes?: number;
    environmentAction?: { name: string; fingerprint: string };
  /** Occupies a worker slot without holding its worktree: other operations there are
   * admitted while it runs. Sent only to workers advertising the `detached` command feature. */
  detached?: true;
  /** Values the command may use. Sent only to workers advertising `commandSecrets`. */
  secrets?: SealedCommandSecrets;
}

export interface WorkspaceExecuteCommandResult {
  protocolVersion: BridgeProtocolVersion;
  operation: 'execute_command';
  workspaceId: string;
  exitCode: number | null;
  signal?: string;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  /** Present only when `commandResultFeatures` negotiated `lane_git` and Git was readable. */
  laneGit?: WorkspaceLaneGit;
  /**
   * What the command sandbox measured. The worker moves it onto the settlement before it
   * settles, so a result sent to Code API never carries it and `isWorkspaceToolResult` refuses it.
   */
  resources?: WorkspaceCommandResources;
}

/** A stored object the caller owns, named exactly as Code API file storage names it. */
export interface WorkspaceImportFileSource {
  storage_session_id: string;
  id: string;
}

/**
 * Copies one stored object into the workspace as a binary-safe file. The
 * worker streams it through its file relay upstream, refuses `.git` paths and
 * symlinked parents, verifies `bytes` and `sha256`, and installs it atomically
 * with mode 0644.
 */
export interface WorkspaceImportFileRequest {
  protocolVersion: BridgeProtocolVersion;
  operation: 'import_file';
  workspaceId: string;
  workspaceInstanceId?: string;
  /** Linked worktree lane at `.worktrees/<name>`; paths and cwd are relative to it. */
  worktree?: string;
  path: string;
  source: WorkspaceImportFileSource;
  /** Exact object size, enforced as a hard cap while streaming. */
  bytes: number;
  /** Lowercase hex SHA-256 of the object's bytes. */
  sha256: string;
  /** False or omitted refuses to replace a file whose content differs. */
  overwrite?: boolean;
  /**
   * Set only by Code API when it relays the request to a worker: a short-lived
   * read grant scoped to `source`, whose ids are then opaque grant handles.
   * Callers never send it.
   */
  egressGrant?: string;
}

export interface WorkspaceImportFileResult {
  protocolVersion: BridgeProtocolVersion;
  operation: 'import_file';
  workspaceId: string;
  path: string;
  created: boolean;
  /** True when the target already held these exact bytes; nothing was written. */
  unchanged?: boolean;
  /** Bytes installed, or 0 when `unchanged`. */
  bytesWritten: number;
  sha256: string;
}

interface WorkspaceLifecycleTarget {
  protocolVersion: BridgeProtocolVersion;
  workspaceId: string;
  worktree: string;
  workspaceInstanceId?: never;
}

export interface WorkspaceCreateWorktreeRequest extends WorkspaceLifecycleTarget {
  operation: 'create_worktree';
  /** Full Git object ID. Resolve named refs before submitting the operation. */
  commit: string;
}

export interface WorkspaceRemoveWorktreeRequest extends WorkspaceLifecycleTarget {
  operation: 'remove_worktree';
}

export type WorkspaceLifecycleResult =
  | (WorkspaceLifecycleTarget & { operation: 'create_worktree'; commit: string })
  | (WorkspaceLifecycleTarget & { operation: 'remove_worktree' });

const WORKSPACE_REMOVE_WORKTREE_KEYS = new Set(['protocolVersion', 'operation', 'workspaceId', 'worktree']);
const WORKSPACE_CREATE_WORKTREE_KEYS = new Set([...WORKSPACE_REMOVE_WORKTREE_KEYS, 'commit']);
const GIT_FULL_OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export type WorkspaceToolRequest =
  | WorkspaceReadFileRequest
  | WorkspaceSearchTextRequest
  | WorkspaceListFilesRequest
  | WorkspaceWriteFileRequest
  | WorkspacePreviewEditRequest
  | WorkspaceEditFileRequest
  | WorkspaceExecuteCommandRequest
  | WorkspaceImportFileRequest
  | WorkspaceCreateWorktreeRequest
  | WorkspaceRemoveWorktreeRequest;
export type WorkspaceToolResult =
  | WorkspaceReadFileResult
  | WorkspaceReadImageResult
  | WorkspaceSearchTextResult
  | WorkspaceListFilesResult
  | WorkspaceWriteFileResult
  | WorkspacePreviewEditResult
  | WorkspaceEditFileResult
  | WorkspaceExecuteCommandResult
  | WorkspaceImportFileResult
  | WorkspaceLifecycleResult;

const WORKSPACE_READ_REQUEST_KEYS = new Set([
  'instructionSha256',
  'protocolVersion',
  'operation',
  'workspaceId',
  'workspaceInstanceId',
  'worktree',
  'path',
  'startLine',
  'maxLines',
  'encoding',
  'maxBytes',
]);
const WORKSPACE_SEARCH_REQUEST_KEYS = new Set([
  'protocolVersion',
  'operation',
  'workspaceId',
  'workspaceInstanceId',
  'worktree',
  'query',
  'path',
  'maxResults',
]);
const WORKSPACE_LIST_REQUEST_KEYS = new Set([
  'protocolVersion',
  'operation',
  'workspaceId',
  'workspaceInstanceId',
  'worktree',
  'path',
  'maxResults',
  'afterPath',
]);
const WORKSPACE_WRITE_REQUEST_KEYS = new Set([
  'protocolVersion',
  'operation',
  'workspaceId',
  'workspaceInstanceId',
  'worktree',
  'path',
  'content',
  'overwrite',
]);
const WORKSPACE_EDIT_REQUEST_KEYS = new Set([
  'protocolVersion',
  'operation',
  'workspaceId',
  'workspaceInstanceId',
  'worktree',
  'path',
  'oldText',
  'newText',
  'edits',
  'expectedBaseSha256',
  'matching',
]);
const WORKSPACE_PREVIEW_EDIT_REQUEST_KEYS = new Set([
  'protocolVersion',
  'operation',
  'workspaceId',
  'workspaceInstanceId',
  'worktree',
  'path',
  'oldText',
  'newText',
  'edits',
  'matching',
]);
const WORKSPACE_TEXT_EDIT_KEYS = new Set(['oldText', 'newText', 'replaceAll']);
const WORKSPACE_EDIT_MATCH_KEYS = new Set(['strategy', 'occurrences']);
const WORKSPACE_COMMAND_REQUEST_KEYS = new Set([
    'environmentAction',
  'protocolVersion',
  'operation',
  'workspaceId',
  'workspaceInstanceId',
  'worktree',
  'command',
  'cwd',
  'timeoutMs',
  'maxOutputBytes',
  'detached',
  'secrets',
]);
const WORKSPACE_IMPORT_REQUEST_KEYS = new Set([
  'protocolVersion',
  'operation',
  'workspaceId',
  'workspaceInstanceId',
  'worktree',
  'path',
  'source',
  'bytes',
  'sha256',
  'overwrite',
  'egressGrant',
]);
const WORKSPACE_IMPORT_SOURCE_KEYS = new Set(['storage_session_id', 'id']);
const WORKSPACE_IMPORT_RESULT_KEYS = new Set([
  'protocolVersion',
  'operation',
  'workspaceId',
  'path',
  'created',
  'unchanged',
  'bytesWritten',
  'sha256',
]);
const WORKSPACE_READ_RESULT_KEYS = new Set([
  'protocolVersion',
  'operation',
  'workspaceId',
  'path',
  'content',
  'startLine',
  'endLine',
  'truncated',
  'nextStartLine',
]);
const WORKSPACE_READ_IMAGE_RESULT_KEYS = new Set([
  'protocolVersion',
  'operation',
  'workspaceId',
  'path',
  'encoding',
  'mimeType',
  'content',
  'bytes',
  'sha256',
]);
const WORKSPACE_SEARCH_RESULT_KEYS = new Set([
  'protocolVersion',
  'operation',
  'workspaceId',
  'matches',
  'truncated',
]);
const WORKSPACE_LIST_RESULT_KEYS = new Set([
  'protocolVersion',
  'operation',
  'workspaceId',
  'paths',
  'truncated',
  'nextAfterPath',
]);
const WORKSPACE_WRITE_RESULT_KEYS = new Set([
  'protocolVersion',
  'operation',
  'workspaceId',
  'path',
  'created',
  'bytesWritten',
]);
const WORKSPACE_EDIT_RESULT_KEYS = new Set([
  'protocolVersion',
  'operation',
  'workspaceId',
  'path',
  'replacements',
  'bytesWritten',
  'matches',
]);
const WORKSPACE_PREVIEW_EDIT_RESULT_KEYS = new Set([
  'protocolVersion',
  'operation',
  'workspaceId',
  'path',
  'content',
  'hasUtf8Bom',
  'baseSha256',
  'replacements',
  'bytesWritten',
  'matches',
]);
const WORKSPACE_COMMAND_RESULT_KEYS = new Set([
  'protocolVersion',
  'operation',
  'workspaceId',
  'exitCode',
  'signal',
  'stdout',
  'stderr',
  'truncated',
  'timedOut',
  'laneGit',
]);
const WORKSPACE_SEARCH_MATCH_KEYS = new Set(['path', 'line', 'column', 'text']);

export interface BridgeWorkerCapabilities {
  /** Opt in to negotiating the dark checkpoint lease ticket, not worktree ownership. */
  checkpointLeaseTicketV1?: true;
  /** Opt-in protocol: maximum concurrently leased independent workspace roots. */
  workspaceLeaseSlots?: number;
  statefulWorkspace: boolean;
  sandboxProfile: string;
  runtimes: string[];
  policyDigest?: string;
  requiresReadyConfirmation?: boolean;
  workspaceTools?: BridgeWorkspaceToolCapabilities;
}

export interface BridgeWorkerRegistration {
  protocolVersion: BridgeProtocolVersion;
  workerId: string;
  incarnationId: string;
  capabilities: BridgeWorkerCapabilities;
}

export interface BridgeWorkerRegistrationResponse {
  /** Absent on legacy servers. Workers must not parallelize without this receipt. */
  workspaceLeaseSlots?: number;
  protocolVersion: BridgeProtocolVersion;
  workerId: string;
  incarnationId: string;
  /** Monotonic per-worker generation allocated when the active incarnation changes. */
  registrationGeneration?: number;
  registeredAt: string;
  leaseTtlMs: number;
  /** Operations this Code API can dispatch after the worker advertises them. */
  supportedWorkspaceToolOperations?: BridgeWorkspaceToolOperation[];
  /** This bridge can bind a durable creation lease to its authenticated caller. */
  supportedWorktreeOwnerScope?: true;
  supportedCheckpointLeaseTicketV1?: true;
  /** Write modes this Code API can safely route to a capability-aware worker. */
  supportedWorkspaceWriteFileModes?: WorkspaceWriteFileMode[];
  /** Edit modes this Code API can safely route to a capability-aware worker. */
  supportedWorkspaceEditFileModes?: WorkspaceEditFileMode[];
  /** Edit features this Code API can safely route to a capability-aware worker. */
  supportedWorkspaceEditFileFeatures?: WorkspaceEditFileFeature[];
  /** Read features this Code API can safely route to a capability-aware worker. */
  supportedWorkspaceReadFileFeatures?: WorkspaceReadFileFeature[];
  /** Listing features this Code API can safely route to a capability-aware worker. */
  supportedWorkspaceListFileFeatures?: WorkspaceListFileFeature[];
  /** PTC languages this Code API can safely route into a selected workspace. */
  supportedWorkspaceProgrammaticLanguages?: WorkspaceProgrammaticLanguage[];
  /** Workspace isolation schemes this Code API understands and can route. */
  supportedWorkspaceInstanceTypes?: ['git_worktree'];
  /** Scheduling scopes this Code API can admit as independent lanes. */
  supportedWorkspaceScopes?: ['git_linked_worktree'];
  /** Command result fields this Code API accepts in settlements. */
  supportedWorkspaceCommandResultFeatures?: WorkspaceCommandResultFeature[];
  /** Command request features this Code API can schedule for a capability-aware worker. */
  supportedWorkspaceCommandFeatures?: WorkspaceCommandFeature[];
  /** This Code API forwards sealed `secrets` on command requests. */
  supportedWorkspaceCommandSecrets?: true;
  /** Added workspace tool error codes this Code API accepts in settlements. */
  supportedWorkspaceToolErrorCodes?: WorkspaceToolErrorCode[];
}

/** Administrator-visible liveness for a configured worker. Credentials,
 * bindings, host paths, and worker identity material are deliberately omitted. */
export interface BridgeWorkerStatusResponse {
  protocolVersion: BridgeProtocolVersion;
  workerId: string;
  online: boolean;
  ready: boolean;
  leaseExpiresInMs?: number;
  /** Server-owned execution ceiling for workspace commands. Omitted by legacy servers. */
  maxCommandTimeoutMs?: number;
  capabilities?: BridgeWorkerCapabilities;
}

export interface BridgePairingRedemption {
  protocolVersion: BridgeProtocolVersion;
  workerId: string;
  code: string;
  publicKey: string;
}

export interface BridgeWorkerCredentialResponse {
  protocolVersion: BridgeProtocolVersion;
  workerId: string;
  credential: string;
  expiresAt: string;
}

/** The enrolled machine signs this request before Code API issues a challenge. */
export interface BridgeRecoveryChallengeRequest {
  protocolVersion: BridgeProtocolVersion;
  operation: 'credential.challenge';
  serverId: string;
  workerId: string;
  timestamp: string;
  nonce: string;
  signature: string;
}

/** A short-lived, single-use challenge for an already enrolled machine key. */
export interface BridgeRecoveryChallengeResponse {
  protocolVersion: BridgeProtocolVersion;
  operation: 'credential.recover';
  serverId: string;
  workerId: string;
  enrollmentGeneration: string;
  challenge: string;
  expiresAt: string;
}

export interface BridgeRecoveryRequest extends BridgeRecoveryChallengeResponse {
  signature: string;
}

export interface BridgeSandboxRequest<TBody = object> {
  body: TBody;
  headers: Record<string, string>;
}

export type BridgeProgrammaticPayloadFile =
  | { name: string; content: string }
  | {
      name: string;
      id: string;
      storage_session_id: string;
      input_cache_key?: string;
    };

export interface BridgeWorkspaceProgrammaticBody {
  language: 'bash';
  version: string;
  workspace_instance_id?: string;
  /** Linked worktree lane at `.worktrees/<name>` beneath the selected checkout. */
  workspace_worktree?: string;
    /** Stable identity shared by every replay iteration of one execution. */
    execution_id?: string;
    /** Declared replay tools; zero allows the worker to skip the probe pass. */
    replay_tool_count?: number;
  run_timeout?: number;
  transfer_timeout_ms?: number;
    /** Manifest-bound upload ceiling negotiated by Code API. */
    max_output_files?: number;
    /** Effective per-file upload ceiling negotiated by Code API. */
    max_output_file_bytes?: number;
  files: BridgeProgrammaticPayloadFile[];
  session_id: string;
  output_session_id?: string;
  egress_grant?: string;
}

export type BridgeWorkspaceProgrammaticRequest =
  BridgeSandboxRequest<BridgeWorkspaceProgrammaticBody>;

export interface BridgeAssignment<TBody = object> {
  workspaceLeaseSlot?: number;
  protocolVersion: BridgeProtocolVersion;
  assignmentId: string;
  workerId: string;
  incarnationId: string;
  generation: number;
  leaseToken: string;
  expiresAt: string;
  /** Server-calculated execution budget at lease time; avoids VM clock skew. */
  remainingMs?: number;
  /** Reserved time before lease expiry for command cleanup and settlement. */
  commandSettlementReserveMs?: number;
  runtimeSessionId?: string;
  executionKind?: 'sandbox' | 'workspace_tool' | 'workspace_programmatic';
  /** Selected workspace for workspace-scoped programmatic execution. */
  workspaceId?: string;
  request: BridgeSandboxRequest<TBody> | WorkspaceToolRequest;
  /** Bridge-derived principal scope for explicit creation, never caller request data. */
  worktreeOwnerScope?: string;
  /** Advisory only. The surrounding lease supplies the assignment, generation, incarnation and slot. */
  checkpointLeaseTicket?: { version: 1; epoch: string };
}

export interface BridgeLeaseResponse<TBody = object> {
  protocolVersion: BridgeProtocolVersion;
  /** Time spent handling the lease request on Code API, excluding transit. */
  serverElapsedMs?: number;
  assignment?: BridgeAssignment<TBody>;
}

export interface BridgeFulfilledSettlement<TResult = object> {
  protocolVersion: BridgeProtocolVersion;
  generation: number;
  leaseToken: string;
  incarnationId: string;
  status: 'fulfilled';
  result: TResult;
  /**
   * What an `execute_command` used, when `commandResultFeatures` negotiated `resources`. It
   * travels beside the result, not inside it: a Code API replica that predates the field keeps
   * validating the result against its closed key set and ignores this.
   */
  resources?: WorkspaceCommandResources;
}

export interface BridgeRejectedSettlement {
  protocolVersion: BridgeProtocolVersion;
  generation: number;
  leaseToken: string;
  incarnationId: string;
  status: 'rejected';
  error: string;
  errorCode?: WorkspaceToolErrorCode;
  /**
   * Why a `COMMAND_UNAVAILABLE` command could not run. Older workers omit it, and a Code API
   * drops a value `readBridgeCommandFailure` does not accept rather than refusing the settlement.
   */
  commandFailure?: BridgeCommandFailure;
}

export type WorkspaceToolErrorCode =
  | 'INVALID_PATH'
  | 'NOT_FOUND'
  | 'INVALID_REQUEST'
  | 'READ_LIMIT_EXCEEDED'
  | 'NOT_AN_IMAGE'
  | 'WRITE_LIMIT_EXCEEDED'
  | 'WRITE_DISABLED'
  | 'WRITE_UNAVAILABLE'
  | 'EDIT_CONFLICT'
  | 'REGISTRATION_INVALID'
  | 'EXECUTION_ABORTED'
  | 'LIST_TIMEOUT'
  | 'LIST_UNAVAILABLE'
  | 'SEARCH_TIMEOUT'
  | 'SEARCH_UNAVAILABLE'
  | 'COMMAND_TIMEOUT'
  | 'COMMAND_UNAVAILABLE'
  | 'COMMAND_DISABLED'
  | 'WORKSPACE_INTERRUPTED'
  | 'SECRETS_UNAVAILABLE';

const WORKSPACE_TOOL_ERROR_CODES = new Set<WorkspaceToolErrorCode>([
  'INVALID_PATH',
  'NOT_FOUND',
  'INVALID_REQUEST',
  'READ_LIMIT_EXCEEDED',
  'NOT_AN_IMAGE',
  'WRITE_LIMIT_EXCEEDED',
  'WRITE_DISABLED',
  'WRITE_UNAVAILABLE',
  'EDIT_CONFLICT',
  'REGISTRATION_INVALID',
  'EXECUTION_ABORTED',
  'LIST_TIMEOUT',
  'LIST_UNAVAILABLE',
  'SEARCH_TIMEOUT',
  'SEARCH_UNAVAILABLE',
  'COMMAND_TIMEOUT',
  'COMMAND_UNAVAILABLE',
  'COMMAND_DISABLED',
  'WORKSPACE_INTERRUPTED',
  'SECRETS_UNAVAILABLE',
]);

/**
 * Codes added after the original settlement contract, each with the legacy code
 * an older Code API accepts in its place. A worker reports an added code only
 * after registration advertises it, and falls back if a settlement is refused.
 */
export const WORKSPACE_TOOL_ERROR_CODE_FALLBACKS: Readonly<
  Partial<Record<WorkspaceToolErrorCode, WorkspaceToolErrorCode>>
> = { NOT_FOUND: 'INVALID_PATH', WORKSPACE_INTERRUPTED: 'EXECUTION_ABORTED', SECRETS_UNAVAILABLE: 'INVALID_REQUEST', NOT_AN_IMAGE: 'INVALID_REQUEST' };

export function isWorkspaceToolErrorCode(
  value: unknown,
): value is WorkspaceToolErrorCode {
  return (
    typeof value === 'string' &&
    WORKSPACE_TOOL_ERROR_CODES.has(value as WorkspaceToolErrorCode)
  );
}

const BRIDGE_COMMAND_FAILURE_STAGES = [
  'allocation',
  'sandbox_startup',
  'programmatic_preflight',
  'credential_resolution',
  'command_wrapping',
  'dispatch',
  'executor_transport',
  'cleanup',
] as const;
export type BridgeCommandFailureStage = (typeof BRIDGE_COMMAND_FAILURE_STAGES)[number];

const BRIDGE_COMMAND_FAILURE_REASONS = [
  'workspace_busy',
  'capacity_exhausted',
  'allocation_failed',
  'startup_failed',
  'prerequisite_failed',
  'credential_failed',
  'wrapping_failed',
  'executor_rejected',
  'executor_unavailable',
  'executor_lost',
  'send_failed',
  'rpc_timeout',
  'cleanup_failed',
] as const;
export type BridgeCommandFailureReason = (typeof BRIDGE_COMMAND_FAILURE_REASONS)[number];

const commandFailureStages = new Set<string>(BRIDGE_COMMAND_FAILURE_STAGES);
const commandFailureReasons = new Set<string>(BRIDGE_COMMAND_FAILURE_REASONS);
const commandFailureOsCodes = new Set([
  'E2BIG',
  'EACCES',
  'EAGAIN',
  'EBADF',
  'EBUSY',
  'ECHILD',
  'ECONNREFUSED',
  'ECONNRESET',
  'EDQUOT',
  'EIO',
  'EMFILE',
  'ENFILE',
  'ENOBUFS',
  'ENOENT',
  'ENOEXEC',
  'ENOMEM',
  'ENOSPC',
  'EPERM',
  'EPIPE',
  'EROFS',
  'ESRCH',
  'ETIMEDOUT',
]);
const commandFailureNodeCodes = new Set([
  'ERR_CHILD_PROCESS_IPC_REQUIRED',
  'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
  'ERR_IPC_CHANNEL_CLOSED',
  'ERR_IPC_DISCONNECTED',
  'ERR_MISSING_ARGS',
  'ERR_INVALID_ARG_TYPE',
  'ERR_INVALID_ARG_VALUE',
  'ERR_OUT_OF_RANGE',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_SYSTEM_ERROR',
]);
const commandFailureErrorNames = new Set([
  'Error',
  'AggregateError',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'SystemError',
  'AbortError',
  'TimeoutError',
]);

/**
 * Why a worker could not run a command. Every field is a fixed classification or an allowlisted
 * identifier, so it never carries a path, command text, environment value, credential or
 * free-form error message.
 */
export interface BridgeCommandFailure {
  stage: BridgeCommandFailureStage;
  reason: BridgeCommandFailureReason;
  /** The underlying errno code, such as `EAGAIN` or `ENOSPC`. */
  osCode?: string;
  /** The underlying Node.js error code, such as `ERR_IPC_CHANNEL_CLOSED`. */
  nodeCode?: string;
  /** The underlying error's class name, such as `TypeError`. */
  errorName?: string;
}

function ownDataValue(value: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

/**
 * Rebuild a command failure from untrusted input, keeping only allowlisted values. Unknown
 * optional fields are dropped one by one; an unknown stage or reason drops the whole value.
 * Never throws and never invokes getters, so a bad diagnostic cannot replace the failure it
 * describes.
 */
export function readBridgeCommandFailure(
  value: unknown,
): BridgeCommandFailure | undefined {
  if (value == null || typeof value !== 'object') return undefined;
  try {
    if (Array.isArray(value)) return undefined;
    const stage = ownDataValue(value, 'stage');
    const reason = ownDataValue(value, 'reason');
    if (
      typeof stage !== 'string' ||
      typeof reason !== 'string' ||
      !commandFailureStages.has(stage) ||
      !commandFailureReasons.has(reason)
    ) {
      return undefined;
    }
    const osCode = ownDataValue(value, 'osCode');
    const nodeCode = ownDataValue(value, 'nodeCode');
    const errorName = ownDataValue(value, 'errorName');
    return {
      stage: stage as BridgeCommandFailureStage,
      reason: reason as BridgeCommandFailureReason,
      ...(typeof osCode === 'string' && commandFailureOsCodes.has(osCode) ? { osCode } : {}),
      ...(typeof nodeCode === 'string' && commandFailureNodeCodes.has(nodeCode) ? { nodeCode } : {}),
      ...(typeof errorName === 'string' && commandFailureErrorNames.has(errorName) ? { errorName } : {}),
    };
  } catch {
    return undefined;
  }
}

export type BridgeSettlement<TResult = object> =
    | BridgeFulfilledSettlement<TResult>
    | BridgeRejectedSettlement;

export interface BridgeSettlementResponse {
  protocolVersion: BridgeProtocolVersion;
  accepted: true;
}

export interface BridgeCancellationResponse {
  protocolVersion: BridgeProtocolVersion;
  cancelled: boolean;
}

export class BridgeProtocolError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'BridgeProtocolError';
  }
}

export function bridgeWorkerPath(workerId: string): string {
  return `/bridge/workers/${encodeURIComponent(workerId)}`;
}

export function isValidBridgeWorkerId(workerId: string): boolean {
  return BRIDGE_WORKER_ID_PATTERN.test(workerId);
}

export function isBridgeWorkspaceProgrammaticRequest(
  value: unknown,
): value is BridgeWorkspaceProgrammaticRequest {
  if (typeof value !== 'object' || value === null) return false;
  const request = value as Record<string, unknown>;
  if (
    typeof request.headers !== 'object' ||
    request.headers === null ||
        !Object.values(request.headers).every(
            entry => typeof entry === 'string',
        ) ||
    typeof request.body !== 'object' ||
    request.body === null
  ) {
    return false;
  }
  const body = request.body as Record<string, unknown>;
  if (
    body.language !== 'bash' ||
    typeof body.version !== 'string' ||
    body.version.length === 0 ||
    body.version.length > BRIDGE_RUNTIME_MAX_LENGTH ||
    (body.workspace_instance_id !== undefined &&
      (typeof body.workspace_instance_id !== 'string' ||
        !/^[a-f0-9]{64}$/.test(body.workspace_instance_id))) ||
    (body.workspace_worktree !== undefined &&
      !isValidLinkedWorktreeName(body.workspace_worktree)) ||
        (body.execution_id !== undefined &&
            (typeof body.execution_id !== 'string' ||
                !/^[A-Za-z0-9_-]{1,128}$/.test(body.execution_id))) ||
        (body.replay_tool_count !== undefined &&
            (!Number.isSafeInteger(body.replay_tool_count) ||
                Number(body.replay_tool_count) < 0 ||
                Number(body.replay_tool_count) > 256)) ||
        (body.max_output_files !== undefined &&
            (!Number.isSafeInteger(body.max_output_files) ||
                Number(body.max_output_files) < 0 ||
                Number(body.max_output_files) >
                    BRIDGE_WORKSPACE_PROGRAMMATIC_MAX_FILES)) ||
        (body.max_output_file_bytes !== undefined &&
            (!Number.isSafeInteger(body.max_output_file_bytes) ||
                Number(body.max_output_file_bytes) < 1 ||
                Number(body.max_output_file_bytes) >
                    BRIDGE_WORKSPACE_PROGRAMMATIC_MAX_FILE_BYTES)) ||
    typeof body.session_id !== 'string' ||
    body.session_id.length === 0 ||
    body.session_id.length > 32_768 ||
    /[\0\r\n]/.test(body.session_id) ||
    (body.output_session_id !== undefined &&
      (typeof body.output_session_id !== 'string' ||
        body.output_session_id.length === 0 ||
        body.output_session_id.length > 32_768 ||
        /[\0\r\n]/.test(body.output_session_id))) ||
    (body.egress_grant !== undefined &&
      (typeof body.egress_grant !== 'string' ||
        body.egress_grant.length === 0 ||
        body.egress_grant.length > 256 * 1024)) ||
    (body.transfer_timeout_ms !== undefined &&
      (!Number.isSafeInteger(body.transfer_timeout_ms) ||
        Number(body.transfer_timeout_ms) < 1 ||
                Number(body.transfer_timeout_ms) >
                    BRIDGE_WORKSPACE_PROGRAMMATIC_TRANSFER_TIMEOUT_MS)) ||
    (body.run_timeout !== undefined &&
      (!Number.isSafeInteger(body.run_timeout) ||
        Number(body.run_timeout) < 1 ||
                Number(body.run_timeout) >
                    BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS)) ||
    !Array.isArray(body.files) ||
    body.files.length < 1 ||
    body.files.length > BRIDGE_WORKSPACE_PROGRAMMATIC_MAX_FILES
  ) {
    return false;
  }
  let inlineBytes = 0;
  const names = new Set<string>();
  for (const rawFile of body.files) {
    if (typeof rawFile !== 'object' || rawFile === null) return false;
    const file = rawFile as Record<string, unknown>;
    if (
      !isSafePortableRelativePath(file.name) ||
      file.name === '.' ||
            portableBasename(file.name).toLowerCase() ===
                '_ptc_pending_result.json' ||
      normalizePortableRelativePath(file.name) !== file.name ||
      names.has(file.name)
    ) {
      return false;
    }
    names.add(file.name);
    if (typeof file.content === 'string') {
      inlineBytes += Buffer.byteLength(file.content);
      if (
                Object.keys(file).some(
                    key => key !== 'name' && key !== 'content',
                ) ||
                Buffer.byteLength(file.content) >
                    (file.name === '_ptc_history.json'
                        ? BRIDGE_WORKSPACE_PROGRAMMATIC_MAX_HISTORY_BYTES
                        : BRIDGE_WORKSPACE_PROGRAMMATIC_MAX_FILE_BYTES)
      ) {
        return false;
      }
      continue;
    }
    if (
      typeof file.id !== 'string' ||
      file.id.length === 0 ||
      file.id.length > 32_768 ||
      /[\0\r\n]/.test(file.id) ||
      typeof file.storage_session_id !== 'string' ||
      file.storage_session_id.length === 0 ||
      file.storage_session_id.length > 32_768 ||
      /[\0\r\n]/.test(file.storage_session_id) ||
      Object.keys(file).some(
                key =>
          key !== 'name' &&
          key !== 'id' &&
          key !== 'storage_session_id' &&
          key !== 'input_cache_key',
      ) ||
      (file.input_cache_key !== undefined &&
        (typeof file.input_cache_key !== 'string' ||
          !/^[a-f0-9]{64}$/.test(file.input_cache_key)))
    ) {
      return false;
    }
  }
  for (const name of names) {
    const segments = name.split('/');
    let ancestor = '';
    for (let index = 0; index < segments.length - 1; index += 1) {
            ancestor = ancestor
                ? `${ancestor}/${segments[index]}`
                : segments[index]!;
      if (names.has(ancestor)) return false;
    }
  }
  return (
    names.has('main.sh') &&
    inlineBytes <= BRIDGE_WORKSPACE_PROGRAMMATIC_MAX_TOTAL_BYTES
  );
}

export function isSafePortableRelativePath(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > BRIDGE_WORKSPACE_PATH_MAX_LENGTH ||
    Buffer.from(value).toString('utf8') !== value ||
    value.includes('\0') ||
    value.includes('\\') ||
    value.startsWith('/') ||
    /^[A-Za-z]:/.test(value)
  ) {
    return false;
  }
    return value.split('/').every(segment => segment !== '..');
}

/**
 * Whether a path segment names Git metadata on any host filesystem: case
 * folding (macOS, Windows), ignorable code points (HFS+), trailing dots and
 * spaces (Windows), NTFS stream syntax such as `.git::$INDEX_ALLOCATION`, and
 * the NTFS short name all alias `.git`.
 */
export function isDotGitPathSegment(segment: string): boolean {
  const folded = segment
    .split(':', 1)[0]!
    .toLowerCase()
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .replace(/[. ]+$/, '');
  return folded === '.git' || folded === 'git~1';
}

/** `write_file` path rules, plus no `.git` segment and a file-like final segment. */
export function isWorkspaceImportFilePath(value: unknown): value is string {
  if (!isSafePortableRelativePath(value)) return false;
  const segments = value.split('/');
  const last = segments[segments.length - 1];
  return (
    last !== undefined &&
    last !== '' &&
    last !== '.' &&
    !segments.some(isDotGitPathSegment)
  );
}

function isWorkspaceImportFileHandle(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= BRIDGE_WORKSPACE_IMPORT_FILE_HANDLE_MAX_LENGTH &&
    !/[\0\r\n]/.test(value)
  );
}

function isWorkspaceImportFileRequestShape(
  request: Record<string, unknown>,
): boolean {
  const source = request.source;
  return (
    hasOnlyKeys(request, WORKSPACE_IMPORT_REQUEST_KEYS) &&
    isWorkspaceImportFilePath(request.path) &&
    typeof source === 'object' &&
    source !== null &&
    !Array.isArray(source) &&
    hasOnlyKeys(source as Record<string, unknown>, WORKSPACE_IMPORT_SOURCE_KEYS) &&
    isWorkspaceImportFileHandle((source as Record<string, unknown>).storage_session_id) &&
    isWorkspaceImportFileHandle((source as Record<string, unknown>).id) &&
    Number.isSafeInteger(request.bytes) &&
    Number(request.bytes) >= 0 &&
    typeof request.sha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(request.sha256) &&
    (request.overwrite === undefined || typeof request.overwrite === 'boolean') &&
    (request.egressGrant === undefined ||
      (typeof request.egressGrant === 'string' &&
        request.egressGrant.length > 0 &&
        request.egressGrant.length <= BRIDGE_WORKSPACE_IMPORT_FILE_GRANT_MAX_LENGTH &&
        !/[\0\r\n]/.test(request.egressGrant)))
  );
}

/**
 * The caller-facing `import_file` request LibreChat sends to Code API. A
 * caller may never supply `egressGrant`; Code API mints it when relaying.
 */
export function isBridgeWorkspaceImportFileRequest(
  value: unknown,
): value is WorkspaceImportFileRequest & { egressGrant?: never } {
  return (
    isWorkspaceToolRequest(value) &&
    value.operation === 'import_file' &&
    value.egressGrant === undefined
  );
}

/** The relayed `import_file` request a worker executes: it must carry Code API's grant. */
export function isRelayedWorkspaceImportFileRequest(
  value: unknown,
): value is WorkspaceImportFileRequest & { egressGrant: string } {
  return (
    isWorkspaceToolRequest(value) &&
    value.operation === 'import_file' &&
    value.egressGrant !== undefined
  );
}

function normalizePortableRelativePath(value: string): string {
  return (
    value
      .split('/')
            .filter(segment => segment.length > 0 && segment !== '.')
      .join('/') || '.'
  );
}

/** Compare path segments in ripgrep's sorted, depth-first traversal order. */
export function comparePortableRelativePaths(
    left: string,
    right: string,
): number {
  const encoder = new TextEncoder();
  const leftSegments = left.split('/');
  const rightSegments = right.split('/');
  const segmentCount = Math.min(leftSegments.length, rightSegments.length);
  for (let segmentIndex = 0; segmentIndex < segmentCount; segmentIndex += 1) {
    const leftBytes = encoder.encode(leftSegments[segmentIndex]);
    const rightBytes = encoder.encode(rightSegments[segmentIndex]);
    const byteCount = Math.min(leftBytes.length, rightBytes.length);
    for (let byteIndex = 0; byteIndex < byteCount; byteIndex += 1) {
      const difference = leftBytes[byteIndex] - rightBytes[byteIndex];
      if (difference !== 0) return difference;
    }
    const lengthDifference = leftBytes.length - rightBytes.length;
    if (lengthDifference !== 0) return lengthDifference;
  }
  return leftSegments.length - rightSegments.length;
}

function isWithinRequestedPath(candidate: string, requested?: string): boolean {
  if (requested == null) return true;
  const normalizedCandidate = normalizePortableRelativePath(candidate);
  const normalizedRequested = normalizePortableRelativePath(requested);
  return (
    normalizedRequested === '.' ||
    normalizedCandidate === normalizedRequested ||
    normalizedCandidate.startsWith(`${normalizedRequested}/`)
  );
}

/** Whether a request asked for per-edit match reporting (and so must receive it). */
export function workspaceEditRequestReportsMatches(
  request: WorkspaceEditFileRequest | WorkspacePreviewEditRequest,
): boolean {
  return (
    request.matching !== undefined ||
    (request.edits?.some((edit) => edit.replaceAll !== undefined) ?? false)
  );
}

function isValidWorkspaceEditMatches(
  request: WorkspaceEditFileRequest | WorkspacePreviewEditRequest,
  matches: unknown,
): boolean {
  if (!workspaceEditRequestReportsMatches(request)) return matches === undefined;
  const edits: WorkspaceTextEdit[] = request.edits ?? [
    { oldText: request.oldText ?? '', newText: request.newText ?? '' },
  ];
  return (
    Array.isArray(matches) &&
    matches.length === edits.length &&
    matches.every((match: unknown, index) => {
      if (typeof match !== 'object' || match === null) return false;
      const candidate = match as Record<string, unknown>;
      return (
        hasOnlyKeys(candidate, WORKSPACE_EDIT_MATCH_KEYS) &&
        WORKSPACE_EDIT_MATCH_STRATEGIES.has(
          candidate.strategy as WorkspaceEditMatchStrategy,
        ) &&
        (request.matching === 'tolerant' || candidate.strategy === 'exact') &&
        Number.isSafeInteger(candidate.occurrences) &&
        Number(candidate.occurrences) >= 1 &&
        (edits[index]?.replaceAll === true || candidate.occurrences === 1)
      );
    })
  );
}

function isValidWorkspaceEditRequest(
    request: Record<string, unknown>,
): boolean {
  const hasBatch = request.edits !== undefined;
    if (
        hasBatch &&
        (request.oldText !== undefined || request.newText !== undefined)
    ) {
    return false;
  }
  if (
    request.matching !== undefined &&
    request.matching !== 'exact' &&
    request.matching !== 'tolerant'
  ) {
    return false;
  }
  const edits = hasBatch
    ? request.edits
    : [{ oldText: request.oldText, newText: request.newText }];
  if (
    !Array.isArray(edits) ||
    edits.length < 1 ||
    edits.length > BRIDGE_WORKSPACE_EDIT_MAX_EDITS
  ) {
    return false;
  }
  let totalBytes = 0;
  for (const edit of edits) {
    if (
      typeof edit !== 'object' ||
      edit === null ||
            !hasOnlyKeys(
                edit as Record<string, unknown>,
                WORKSPACE_TEXT_EDIT_KEYS,
            )
    ) {
      return false;
    }
    const candidate = edit as Record<string, unknown>;
    if (
      typeof candidate.oldText !== 'string' ||
      candidate.oldText.length === 0 ||
            Buffer.from(candidate.oldText).toString('utf8') !==
                candidate.oldText ||
      typeof candidate.newText !== 'string' ||
            Buffer.from(candidate.newText).toString('utf8') !==
                candidate.newText ||
      (candidate.replaceAll !== undefined &&
        typeof candidate.replaceAll !== 'boolean')
    ) {
      return false;
    }
    const oldBytes = new TextEncoder().encode(candidate.oldText).byteLength;
    const newBytes = new TextEncoder().encode(candidate.newText).byteLength;
    totalBytes += oldBytes + newBytes;
    if (
      (hasBatch && totalBytes > BRIDGE_WORKSPACE_WRITE_MAX_BYTES) ||
      (!hasBatch &&
        (oldBytes > BRIDGE_WORKSPACE_WRITE_MAX_BYTES ||
          newBytes > BRIDGE_WORKSPACE_WRITE_MAX_BYTES))
    ) {
      return false;
    }
  }
  return true;
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
    return Object.keys(value).every(key => allowed.has(key));
}

export function isWorkspaceToolRequest(
  value: unknown,
): value is WorkspaceToolRequest {
  if (typeof value !== 'object' || value === null) return false;
  const request = value as Record<string, unknown>;
  if (
    request.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
    typeof request.workspaceId !== 'string' ||
    !isValidBridgeWorkerId(request.workspaceId) ||
    (request.workspaceInstanceId !== undefined &&
      (typeof request.workspaceInstanceId !== 'string' ||
        !/^[a-f0-9]{64}$/.test(request.workspaceInstanceId))) ||
    (request.worktree !== undefined && !isValidLinkedWorktreeName(request.worktree))
  ) {
    return false;
  }
  if (request.operation === 'create_worktree') {
    return hasOnlyKeys(request, WORKSPACE_CREATE_WORKTREE_KEYS) &&
      isValidLinkedWorktreeName(request.worktree) &&
      typeof request.commit === 'string' &&
      GIT_FULL_OBJECT_ID.test(request.commit);
  }
  if (request.operation === 'remove_worktree') {
    return hasOnlyKeys(request, WORKSPACE_REMOVE_WORKTREE_KEYS) &&
      isValidLinkedWorktreeName(request.worktree);
  }
  if (request.operation === 'read_file') {
    if (request.instructionSha256 !== undefined) {
      return hasOnlyKeys(request, WORKSPACE_READ_REQUEST_KEYS) &&
        typeof request.instructionSha256 === 'string' && /^[a-f0-9]{64}$/.test(request.instructionSha256) &&
        (request.path === 'AGENTS.md' || request.path === 'CLAUDE.md') &&
        request.startLine === undefined && request.maxLines === undefined &&
        request.encoding === undefined && request.maxBytes === undefined;
    }
    if (request.encoding !== undefined) {
      return hasOnlyKeys(request, WORKSPACE_READ_REQUEST_KEYS) &&
        request.encoding === 'base64' &&
        isSafePortableRelativePath(request.path) &&
        request.startLine === undefined && request.maxLines === undefined &&
        (request.maxBytes === undefined ||
          (Number.isSafeInteger(request.maxBytes) &&
            Number(request.maxBytes) >= 1 &&
            Number(request.maxBytes) <= BRIDGE_WORKSPACE_READ_IMAGE_MAX_BYTES));
    }
    if (request.maxBytes !== undefined) return false;
    return (
      hasOnlyKeys(request, WORKSPACE_READ_REQUEST_KEYS) &&
      isSafePortableRelativePath(request.path) &&
      (request.startLine === undefined ||
        (Number.isSafeInteger(request.startLine) &&
          Number(request.startLine) >= 1)) &&
      (request.maxLines === undefined ||
        (Number.isSafeInteger(request.maxLines) &&
          Number(request.maxLines) >= 1 &&
                    Number(request.maxLines) <=
                        BRIDGE_WORKSPACE_READ_MAX_LINES))
    );
  }
  if (request.operation === 'search_text') {
    return (
      hasOnlyKeys(request, WORKSPACE_SEARCH_REQUEST_KEYS) &&
      typeof request.query === 'string' &&
      request.query.length > 0 &&
      request.query.length <= BRIDGE_WORKSPACE_QUERY_MAX_LENGTH &&
      Buffer.from(request.query).toString('utf8') === request.query &&
      new TextEncoder().encode(request.query).byteLength <=
        BRIDGE_WORKSPACE_SEARCH_TEXT_MAX_LENGTH &&
      !request.query.includes('\0') &&
      !request.query.includes('\n') &&
      !request.query.includes('\r') &&
      (request.path === undefined ||
        isSafePortableRelativePath(request.path)) &&
      (request.maxResults === undefined ||
        (Number.isSafeInteger(request.maxResults) &&
          Number(request.maxResults) >= 1 &&
                    Number(request.maxResults) <=
                        BRIDGE_WORKSPACE_SEARCH_MAX_RESULTS))
    );
  }
  if (request.operation === 'list_files') {
    return (
      hasOnlyKeys(request, WORKSPACE_LIST_REQUEST_KEYS) &&
      (request.path === undefined ||
        isSafePortableRelativePath(request.path)) &&
      (request.afterPath === undefined ||
        (isSafePortableRelativePath(request.afterPath) &&
                    normalizePortableRelativePath(request.afterPath) ===
                        request.afterPath &&
          isWithinRequestedPath(request.afterPath, request.path))) &&
      (request.maxResults === undefined ||
        (Number.isSafeInteger(request.maxResults) &&
          Number(request.maxResults) >= 1 &&
                    Number(request.maxResults) <=
                        BRIDGE_WORKSPACE_LIST_MAX_RESULTS))
    );
  }
  if (request.operation === 'write_file') {
    return (
      hasOnlyKeys(request, WORKSPACE_WRITE_REQUEST_KEYS) &&
      isSafePortableRelativePath(request.path) &&
      typeof request.content === 'string' &&
      Buffer.from(request.content).toString('utf8') === request.content &&
      new TextEncoder().encode(request.content).byteLength <=
        BRIDGE_WORKSPACE_WRITE_MAX_BYTES &&
      (request.overwrite === undefined ||
        typeof request.overwrite === 'boolean')
    );
  }
  if (request.operation === 'preview_edit') {
    return (
      hasOnlyKeys(request, WORKSPACE_PREVIEW_EDIT_REQUEST_KEYS) &&
      isSafePortableRelativePath(request.path) &&
      isValidWorkspaceEditRequest(request)
    );
  }
  if (request.operation === 'edit_file') {
    return (
      hasOnlyKeys(request, WORKSPACE_EDIT_REQUEST_KEYS) &&
      isSafePortableRelativePath(request.path) &&
      (request.expectedBaseSha256 === undefined ||
        (typeof request.expectedBaseSha256 === 'string' &&
          /^[a-f0-9]{64}$/.test(request.expectedBaseSha256))) &&
      isValidWorkspaceEditRequest(request)
    );
  }
  if (request.operation === 'execute_command') {
    return (
            (request.environmentAction === undefined ||
                (typeof request.environmentAction === 'object' &&
                    request.environmentAction !== null &&
                    Object.keys(request.environmentAction).length === 2 &&
                    typeof (request.environmentAction as { name?: unknown })
                        .name === 'string' &&
                    /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(
                        (request.environmentAction as { name: string }).name,
                    ) &&
                    typeof (
                        request.environmentAction as { fingerprint?: unknown }
                    ).fingerprint === 'string' &&
                    /^[a-f0-9]{64}$/.test(
                        (request.environmentAction as { fingerprint: string })
                            .fingerprint,
                    ))) &&
      hasOnlyKeys(request, WORKSPACE_COMMAND_REQUEST_KEYS) &&
      (request.detached === undefined ||
        (request.detached === true && request.environmentAction === undefined)) &&
      (request.secrets === undefined || isSealedCommandSecrets(request.secrets)) &&
      typeof request.command === 'string' &&
      request.command.trim().length > 0 &&
      Buffer.from(request.command).toString('utf8') === request.command &&
      !request.command.includes('\0') &&
      new TextEncoder().encode(request.command).byteLength <=
        BRIDGE_WORKSPACE_COMMAND_MAX_BYTES &&
            (request.cwd === undefined ||
                isSafePortableRelativePath(request.cwd)) &&
      (request.timeoutMs === undefined ||
        (Number.isSafeInteger(request.timeoutMs) &&
          Number(request.timeoutMs) >= 1 &&
          Number(request.timeoutMs) <=
            BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS)) &&
      (request.maxOutputBytes === undefined ||
        (Number.isSafeInteger(request.maxOutputBytes) &&
          Number(request.maxOutputBytes) >= 1 &&
          Number(request.maxOutputBytes) <=
            BRIDGE_WORKSPACE_COMMAND_MAX_OUTPUT_BYTES))
    );
  }
  if (request.operation === 'import_file') {
    return isWorkspaceImportFileRequestShape(request);
  }
  return false;
}

/**
 * Whether a command sandbox handed the worker a valid result: a wire result that may also carry
 * the `resources` the sandbox measured, which the worker moves onto the settlement.
 */
export function isMeasuredWorkspaceToolResult(
  request: WorkspaceToolRequest,
  value: unknown,
): value is WorkspaceToolResult {
  if (
    request.operation !== 'execute_command' ||
    typeof value !== 'object' ||
    value === null ||
    !('resources' in value)
  ) {
    return isWorkspaceToolResult(request, value);
  }
  const { resources, ...result } = value;
  return isWorkspaceCommandResources(resources) && isWorkspaceToolResult(request, result);
}

export function isWorkspaceReadImageRequest(
  request: WorkspaceToolRequest,
): request is WorkspaceReadFileRequest & { encoding: 'base64' } {
  return request.operation === 'read_file' && request.encoding === 'base64';
}

/** Checks size, hash and type of the bytes themselves, so a truncated or altered answer never passes. */
function isWorkspaceReadImageResult(
  request: WorkspaceReadFileRequest,
  result: Record<string, unknown>,
): boolean {
  if (
    !hasOnlyKeys(result, WORKSPACE_READ_IMAGE_RESULT_KEYS) ||
    result.path !== request.path ||
    result.encoding !== 'base64' ||
    typeof result.content !== 'string' ||
    !Number.isSafeInteger(result.bytes) ||
    Number(result.bytes) < 1 ||
    Number(result.bytes) > (request.maxBytes ?? BRIDGE_WORKSPACE_READ_IMAGE_MAX_BYTES) ||
    result.content.length !== Math.ceil(Number(result.bytes) / 3) * 4
  ) {
    return false;
  }
  const content = Buffer.from(result.content, 'base64');
  const mimeType = workspaceImageMimeType(content.subarray(0, WORKSPACE_IMAGE_HEADER_BYTES));
  return content.byteLength === result.bytes &&
    mimeType !== undefined &&
    mimeType === result.mimeType &&
    createHash('sha256').update(content).digest('hex') === result.sha256;
}

export function isWorkspaceToolResult(
  request: WorkspaceToolRequest,
  value: unknown,
  capabilities?: Pick<BridgeWorkspaceToolCapabilities, 'listFileFeatures'>,
): value is WorkspaceToolResult {
  if (typeof value !== 'object' || value === null) return false;
  const result = value as Record<string, unknown>;
  if (
    result.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
    result.operation !== request.operation ||
    result.workspaceId !== request.workspaceId ||
    ((request.operation === 'read_file' && request.encoding === undefined) ||
    request.operation === 'search_text' ||
    request.operation === 'list_files'
      ? typeof result.truncated !== 'boolean'
      : false)
  ) {
    return false;
  }

  if (request.operation === 'create_worktree') {
    return hasOnlyKeys(result, WORKSPACE_CREATE_WORKTREE_KEYS) &&
      result.worktree === request.worktree && result.commit === request.commit;
  }
  if (request.operation === 'remove_worktree') {
    return hasOnlyKeys(result, WORKSPACE_REMOVE_WORKTREE_KEYS) &&
      result.worktree === request.worktree;
  }
  if (request.operation === 'read_file') {
    if (request.instructionSha256 !== undefined) {
      return hasOnlyKeys(result, WORKSPACE_READ_RESULT_KEYS) && result.path === request.path &&
        typeof result.content === 'string' && new TextEncoder().encode(result.content).byteLength <= REPOSITORY_INSTRUCTION_MAX_BYTES &&
        createHash('sha256').update(result.content).digest('hex') === request.instructionSha256 &&
        result.startLine === 1 && result.endLine === result.content.split('\n').length &&
        result.nextStartLine === undefined;
    }
    if (request.encoding !== undefined) return isWorkspaceReadImageResult(request, result);
    const startLine = request.startLine ?? 1;
    const maxLines = request.maxLines ?? 200;
        const content =
            typeof result.content === 'string' ? result.content : null;
    const reportedLineCount =
            Number.isSafeInteger(result.endLine) &&
            Number(result.endLine) >= startLine - 1
        ? Number(result.endLine) - startLine + 1
        : -1;
    const actualLineCount =
            content === null
                ? -1
                : content.length === 0
                  ? reportedLineCount
                  : content.split('\n').length;
    return (
      hasOnlyKeys(result, WORKSPACE_READ_RESULT_KEYS) &&
      result.path === request.path &&
      isSafePortableRelativePath(result.path) &&
      content !== null &&
      new TextEncoder().encode(content).byteLength <=
        BRIDGE_WORKSPACE_READ_MAX_BYTES &&
      result.startLine === startLine &&
      Number.isSafeInteger(result.endLine) &&
      Number(result.endLine) >= startLine - 1 &&
      Number(result.endLine) < startLine + maxLines &&
      reportedLineCount >= 0 &&
      reportedLineCount <= maxLines &&
      (content.length !== 0 || reportedLineCount <= 1) &&
      actualLineCount === reportedLineCount &&
      (result.truncated === true
        ? Number.isSafeInteger(result.nextStartLine) &&
          Number(result.nextStartLine) === Number(result.endLine) + 1 &&
          Number(result.nextStartLine) > startLine
        : result.nextStartLine === undefined)
    );
  }

  if (request.operation === 'list_files') {
    const maxResults = request.maxResults ?? 100;
    if (
      !hasOnlyKeys(result, WORKSPACE_LIST_RESULT_KEYS) ||
      !Array.isArray(result.paths) ||
      result.paths.length > maxResults
    ) {
      return false;
    }
    const normalizedPaths = new Set<string>();
    const normalizedAfterPath =
      request.afterPath === undefined
        ? undefined
        : normalizePortableRelativePath(request.afterPath);
    const enforcesPaginationContract =
      capabilities === undefined ||
      capabilities.listFileFeatures?.includes('after_path') === true;
    let previousPath = normalizedAfterPath;
    for (const path of result.paths) {
      if (
        !isSafePortableRelativePath(path) ||
        !isWithinRequestedPath(path, request.path)
      ) {
        return false;
      }
      const normalizedPath = normalizePortableRelativePath(path);
      if (
        normalizedPaths.has(normalizedPath) ||
        (enforcesPaginationContract &&
          (normalizedPath !== path ||
            (previousPath !== undefined &&
                            comparePortableRelativePaths(
                                normalizedPath,
                                previousPath,
                            ) <= 0)))
      ) {
        return false;
      }
      normalizedPaths.add(normalizedPath);
      previousPath = normalizedPath;
    }
    if (!enforcesPaginationContract) {
      return result.nextAfterPath === undefined;
    }
        if (result.truncated !== true)
            return result.nextAfterPath === undefined;
    return (
      result.paths.length > 0 &&
      result.nextAfterPath === result.paths[result.paths.length - 1]
    );
  }

  if (request.operation === 'write_file') {
    return (
      hasOnlyKeys(result, WORKSPACE_WRITE_RESULT_KEYS) &&
      result.path === request.path &&
      typeof result.created === 'boolean' &&
      (request.overwrite !== false || result.created === true) &&
      Number.isSafeInteger(result.bytesWritten) &&
      Number(result.bytesWritten) ===
        new TextEncoder().encode(request.content).byteLength
    );
  }

  if (request.operation === 'import_file') {
    if (
      !hasOnlyKeys(result, WORKSPACE_IMPORT_RESULT_KEYS) ||
      result.path !== request.path ||
      result.sha256 !== request.sha256 ||
      typeof result.created !== 'boolean' ||
      (result.unchanged !== undefined && typeof result.unchanged !== 'boolean') ||
      !Number.isSafeInteger(result.bytesWritten)
    ) {
      return false;
    }
    if (result.unchanged === true) {
      return result.created === false && result.bytesWritten === 0;
    }
    return (
      result.bytesWritten === request.bytes &&
      (request.overwrite === true || result.created === true)
    );
  }

  if (request.operation === 'edit_file') {
    const replacements = request.edits?.length ?? 1;
    return (
      hasOnlyKeys(result, WORKSPACE_EDIT_RESULT_KEYS) &&
      result.path === request.path &&
      result.replacements === replacements &&
      Number.isSafeInteger(result.bytesWritten) &&
      Number(result.bytesWritten) >= 0 &&
      Number(result.bytesWritten) <= BRIDGE_WORKSPACE_WRITE_MAX_BYTES &&
      isValidWorkspaceEditMatches(request, result.matches)
    );
  }

  if (request.operation === 'preview_edit') {
    const replacements = request.edits?.length ?? 1;
        const content =
            typeof result.content === 'string' ? result.content : null;
    return (
      hasOnlyKeys(result, WORKSPACE_PREVIEW_EDIT_RESULT_KEYS) &&
      result.path === request.path &&
      content !== null &&
      Buffer.from(content).toString('utf8') === content &&
      typeof result.hasUtf8Bom === 'boolean' &&
      typeof result.baseSha256 === 'string' &&
      /^[a-f0-9]{64}$/.test(result.baseSha256) &&
      result.replacements === replacements &&
      Number.isSafeInteger(result.bytesWritten) &&
      Number(result.bytesWritten) ===
        new TextEncoder().encode(content).byteLength +
          (result.hasUtf8Bom ? 3 : 0) &&
      Number(result.bytesWritten) <= BRIDGE_WORKSPACE_WRITE_MAX_BYTES &&
      isValidWorkspaceEditMatches(request, result.matches)
    );
  }

  if (request.operation === 'execute_command') {
    const stdout = typeof result.stdout === 'string' ? result.stdout : null;
    const stderr = typeof result.stderr === 'string' ? result.stderr : null;
    const outputLimit =
            request.maxOutputBytes ??
            BRIDGE_WORKSPACE_COMMAND_DEFAULT_OUTPUT_BYTES;
    return (
      hasOnlyKeys(result, WORKSPACE_COMMAND_RESULT_KEYS) &&
      stdout !== null &&
      stderr !== null &&
      Buffer.from(stdout).toString('utf8') === stdout &&
      Buffer.from(stderr).toString('utf8') === stderr &&
      new TextEncoder().encode(stdout).byteLength +
        new TextEncoder().encode(stderr).byteLength <=
        outputLimit &&
      (result.exitCode === null ||
        (Number.isSafeInteger(result.exitCode) &&
          Number(result.exitCode) >= 0 &&
          Number(result.exitCode) <= 255)) &&
      (result.signal === undefined ||
        (typeof result.signal === 'string' &&
                    result.signal.length <=
                        BRIDGE_WORKSPACE_COMMAND_SIGNAL_MAX_LENGTH &&
          /^SIG[A-Z0-9]+$/.test(result.signal))) &&
      typeof result.truncated === 'boolean' &&
      typeof result.timedOut === 'boolean' &&
      (result.laneGit === undefined || isWorkspaceLaneGit(result.laneGit)) &&
      (result.exitCode === null
        ? result.timedOut === true || result.signal !== undefined
        : result.timedOut === false && result.signal === undefined)
    );
  }

  if (!Array.isArray(result.matches)) return false;
  const maxResults = request.maxResults ?? 50;
  return (
    hasOnlyKeys(result, WORKSPACE_SEARCH_RESULT_KEYS) &&
    result.matches.length <= maxResults &&
        result.matches.every(match => {
      if (typeof match !== 'object' || match === null) return false;
      const candidate = match as Record<string, unknown>;
      return (
        hasOnlyKeys(candidate, WORKSPACE_SEARCH_MATCH_KEYS) &&
        isSafePortableRelativePath(candidate.path) &&
        isWithinRequestedPath(candidate.path, request.path) &&
        Number.isSafeInteger(candidate.line) &&
        Number(candidate.line) >= 1 &&
        Number.isSafeInteger(candidate.column) &&
        Number(candidate.column) >= 1 &&
        typeof candidate.text === 'string' &&
                candidate.text.length <=
                    BRIDGE_WORKSPACE_SEARCH_TEXT_MAX_LENGTH &&
        candidate.text.includes(request.query)
      );
    })
  );
}

export function isValidBridgeWorkspaceToolCapabilities(
  value: unknown,
): value is BridgeWorkspaceToolCapabilities {
  if (typeof value !== 'object' || value === null) return false;
  const capabilities = value as Record<string, unknown>;
  if (
    capabilities.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
    !Array.isArray(capabilities.operations) ||
    capabilities.operations.length < 1 ||
    capabilities.operations.length > 10 ||
    !capabilities.operations.every(
            operation =>
        operation === 'read_file' ||
        operation === 'search_text' ||
        operation === 'list_files' ||
        operation === 'write_file' ||
        operation === 'preview_edit' ||
        operation === 'edit_file' ||
        operation === 'execute_command' ||
        operation === 'import_file' ||
        isWorkspaceLifecycleOperation(operation),
    ) ||
        new Set(capabilities.operations).size !==
            capabilities.operations.length ||
    !Array.isArray(capabilities.workspaces) ||
    capabilities.workspaces.length < 1 ||
    capabilities.workspaces.length > BRIDGE_WORKSPACE_MAX_COUNT
  ) {
    return false;
  }

  if (
    capabilities.writeFileModes !== undefined &&
    (!Array.isArray(capabilities.writeFileModes) ||
      capabilities.writeFileModes.length < 1 ||
      capabilities.writeFileModes.length > 2 ||
      !capabilities.operations.includes('write_file') ||
      !capabilities.writeFileModes.every(
                mode => mode === 'replace' || mode === 'create',
      ) ||
      new Set(capabilities.writeFileModes).size !==
        capabilities.writeFileModes.length)
  ) {
    return false;
  }

  if (
    capabilities.editFileModes !== undefined &&
    (!Array.isArray(capabilities.editFileModes) ||
      capabilities.editFileModes.length < 1 ||
      capabilities.editFileModes.length > 2 ||
      (!capabilities.operations.includes('edit_file') &&
        !capabilities.operations.includes('preview_edit')) ||
      !capabilities.editFileModes.every(
                mode => mode === 'single' || mode === 'batch',
      ) ||
      new Set(capabilities.editFileModes).size !==
        capabilities.editFileModes.length)
  ) {
    return false;
  }

  if (
    capabilities.editFileFeatures !== undefined &&
    (!Array.isArray(capabilities.editFileFeatures) ||
      capabilities.editFileFeatures.length < 1 ||
      capabilities.editFileFeatures.length >
        WORKSPACE_EDIT_FILE_FEATURES.length ||
      (!capabilities.operations.includes('edit_file') &&
        !capabilities.operations.includes('preview_edit')) ||
      !capabilities.editFileFeatures.every((feature: unknown) =>
        WORKSPACE_EDIT_FILE_FEATURES.includes(
          feature as WorkspaceEditFileFeature,
        ) &&
        (feature !== 'expected_base_sha256' ||
          (capabilities.operations as string[]).includes('edit_file')),
      ) ||
      new Set(capabilities.editFileFeatures).size !==
        capabilities.editFileFeatures.length)
  ) {
    return false;
  }

  if (
    capabilities.readFileFeatures !== undefined &&
    (!Array.isArray(capabilities.readFileFeatures) ||
      capabilities.readFileFeatures.length !== 1 ||
      !capabilities.operations.includes('read_file') ||
      capabilities.readFileFeatures[0] !== 'image')
  ) {
    return false;
  }

  if (
    capabilities.listFileFeatures !== undefined &&
    (!Array.isArray(capabilities.listFileFeatures) ||
      capabilities.listFileFeatures.length !== 1 ||
      !capabilities.operations.includes('list_files') ||
      capabilities.listFileFeatures[0] !== 'after_path')
  ) {
    return false;
  }

  if (
    capabilities.commandResultFeatures !== undefined &&
    (!areWorkspaceCommandResultFeatures(capabilities.commandResultFeatures) ||
      !capabilities.operations.includes('execute_command'))
  ) {
    return false;
  }

  if (
    capabilities.commandFeatures !== undefined &&
    (!Array.isArray(capabilities.commandFeatures) ||
      capabilities.commandFeatures.length !== 1 ||
      !capabilities.operations.includes('execute_command') ||
      capabilities.commandFeatures[0] !== 'detached')
  ) {
    return false;
  }

  if (capabilities.commandSecrets !== undefined) {
    const secrets = capabilities.commandSecrets;
    if (
      typeof secrets !== 'object' ||
      secrets === null ||
      !('version' in secrets && secrets.version === 1) ||
      !('publicKey' in secrets && isCommandSecretsPublicKey(secrets.publicKey)) ||
      !capabilities.operations.includes('execute_command')
    ) {
      return false;
    }
  }

  if (
    capabilities.programmaticLanguages !== undefined &&
    (!Array.isArray(capabilities.programmaticLanguages) ||
      capabilities.programmaticLanguages.length !== 1 ||
      !capabilities.operations.includes('execute_command') ||
      capabilities.programmaticLanguages[0] !== 'bash')
  ) {
    return false;
  }

  if (capabilities.worktreeOwnerScope !== undefined && (
    capabilities.worktreeOwnerScope !== true ||
    !capabilities.operations.includes('create_worktree') ||
    !capabilities.workspaces.some((workspace) =>
      Array.isArray(workspace?.operations) && workspace.operations.includes('create_worktree') &&
      Array.isArray(workspace.workspaceScopes) && workspace.workspaceScopes.includes('git_linked_worktree'))
  )) return false;

  const workspaceIds = new Set<string>();
    return capabilities.workspaces.every(workspace => {
    if (typeof workspace !== 'object' || workspace === null) return false;
    const descriptor = workspace as Record<string, unknown>;
    if (
      Object.keys(descriptor).some(
                key =>
                    key !== 'id' &&
                    key !== 'name' &&
                    key !== 'operations' &&
                    key !== 'workspaceInstances' &&
                    key !== 'workspaceScopes' &&
                    key !== 'instructions' &&
                    key !== 'environment',
      ) ||
      typeof descriptor.id !== 'string' ||
      !isValidBridgeWorkerId(descriptor.id) ||
      workspaceIds.has(descriptor.id) ||
      (descriptor.workspaceInstances !== undefined &&
        (!Array.isArray(descriptor.workspaceInstances) ||
          descriptor.workspaceInstances.length !== 1 ||
          descriptor.workspaceInstances[0] !== 'git_worktree')) ||
      (descriptor.workspaceScopes !== undefined &&
        (!Array.isArray(descriptor.workspaceScopes) ||
          descriptor.workspaceScopes.length !== 1 ||
          descriptor.workspaceScopes[0] !== 'git_linked_worktree')) ||
      (descriptor.instructions !== undefined && (!Array.isArray(descriptor.instructions) || descriptor.instructions.length > 1 || !descriptor.instructions.every(isRepositoryInstructionDescriptor))) ||
            (descriptor.environment !== undefined &&
                !isValidCodeEnvironmentDescriptor(descriptor.environment)) ||
      (descriptor.name !== undefined &&
        (typeof descriptor.name !== 'string' ||
          descriptor.name.trim().length === 0 ||
                    descriptor.name.length >
                        BRIDGE_WORKSPACE_NAME_MAX_LENGTH)) ||
      (descriptor.operations !== undefined &&
        (!Array.isArray(descriptor.operations) ||
          descriptor.operations.length < 1 ||
          descriptor.operations.length >
            (capabilities.operations as unknown[]).length ||
          descriptor.operations.some(
                        operation =>
                            !(capabilities.operations as unknown[]).includes(
                                operation,
                            ),
          ) ||
                    new Set(descriptor.operations).size !==
                        descriptor.operations.length))
    ) {
      return false;
    }
    if (
      Array.isArray(descriptor.operations) &&
      descriptor.operations.some(isWorkspaceLifecycleOperation) &&
      descriptor.workspaceScopes === undefined
    ) return false;
    workspaceIds.add(descriptor.id);
    return true;
  });
}

export function isValidCodeEnvironmentDescriptor(
    value: unknown,
): value is NonNullable<BridgeWorkspaceDescriptor['environment']> {
    if (typeof value !== 'object' || value === null) return false;
    const environment = value as Record<string, unknown>;
    return (
        Object.keys(environment).every(key =>
            ['fingerprint', 'repo', 'ref', 'actions'].includes(key),
        ) &&
        typeof environment.fingerprint === 'string' &&
        /^[a-f0-9]{64}$/.test(environment.fingerprint) &&
        (environment.repo === undefined ||
            (typeof environment.repo === 'string' &&
                environment.repo.length <= 256 &&
                /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(environment.repo))) &&
        (environment.ref === undefined ||
            (typeof environment.ref === 'string' &&
                environment.ref.trim().length > 0 &&
                environment.ref.length <= 256 &&
                !/[\0\r\n]/.test(environment.ref))) &&
        Array.isArray(environment.actions) &&
        environment.actions.length <= 32 &&
        environment.actions.every(
            name =>
                typeof name === 'string' &&
                /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name),
        ) &&
        new Set(environment.actions).size === environment.actions.length
    );
}

export function isValidBridgeWorkerCapabilities(
  value: unknown,
): value is BridgeWorkerCapabilities {
  if (typeof value !== 'object' || value === null) return false;
  const capabilities = value as Record<string, unknown>;
  return (
    (capabilities.checkpointLeaseTicketV1 === undefined || capabilities.checkpointLeaseTicketV1 === true) &&
    (capabilities.workspaceLeaseSlots === undefined ||
      (Number.isSafeInteger(capabilities.workspaceLeaseSlots) &&
        Number(capabilities.workspaceLeaseSlots) >= 1 &&
        Number(capabilities.workspaceLeaseSlots) <= 8)) &&
    typeof capabilities.statefulWorkspace === 'boolean' &&
    typeof capabilities.sandboxProfile === 'string' &&
    capabilities.sandboxProfile.trim().length > 0 &&
        capabilities.sandboxProfile.length <=
            BRIDGE_SANDBOX_PROFILE_MAX_LENGTH &&
    Array.isArray(capabilities.runtimes) &&
    capabilities.runtimes.length <= BRIDGE_RUNTIME_MAX_COUNT &&
    capabilities.runtimes.every(
            runtime =>
        typeof runtime === 'string' &&
        runtime.length > 0 &&
        runtime.length <= BRIDGE_RUNTIME_MAX_LENGTH,
    ) &&
    (capabilities.policyDigest === undefined ||
      (typeof capabilities.policyDigest === 'string' &&
        /^[a-f0-9]{64}$/.test(capabilities.policyDigest))) &&
    (capabilities.requiresReadyConfirmation === undefined ||
      typeof capabilities.requiresReadyConfirmation === 'boolean') &&
    (capabilities.workspaceTools === undefined ||
      isValidBridgeWorkspaceToolCapabilities(capabilities.workspaceTools))
  );
}
