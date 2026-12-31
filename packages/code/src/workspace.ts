import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { currentPath, deferWorkspaceRootCleanup, guardGitMetadata, holdsWorkspaceRoot, link, lstat, mkdir, open, realpath, rename, rmdir, stat, unlink, spawn, withWorkspaceRoot, WorkspaceGitMetadataError, WorkspaceRootAccessError, WorkspaceRootEscapeError } from './root-access.js';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';

import type { FileHandle } from 'node:fs/promises';
import type { CommandFailureDiagnostic } from './command-diagnostics.js';
import type { CommandSecret } from './secrets-protocol.js';
import { captureWorkspaceRootIdentity, matchesWorkspaceRoot } from './root-identity.js';
import type { WorkspaceRootIdentity } from './root-identity.js';

import {
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_WORKSPACE_READ_IMAGE_MAX_BYTES,
  BRIDGE_WORKSPACE_READ_MAX_BYTES,
  BRIDGE_WORKSPACE_READ_MAX_LINES,
  BRIDGE_WORKSPACE_WRITE_MAX_BYTES,
  BRIDGE_WORKSPACE_LIST_MAX_RESULTS,
  BRIDGE_WORKSPACE_SEARCH_MAX_RESULTS,
  BRIDGE_WORKSPACE_SEARCH_TEXT_MAX_LENGTH,
  comparePortableRelativePaths,
  isDotGitPathSegment,
  isSafePortableRelativePath,
  isWorkspaceImportFilePath,
  isValidBridgeWorkspaceToolCapabilities,
  isWorkspaceReadImageRequest,
  isWorkspaceToolRequest,
  isMeasuredWorkspaceToolResult,
  isWorkspaceToolResult,
  WORKSPACE_EDIT_FILE_FEATURES,
  WORKSPACE_IMAGE_HEADER_BYTES,
  workspaceImageMimeType,
  workspaceEditRequestReportsMatches,
} from './protocol.js';
import {
  applyTextEdits,
  WorkspaceEditMatchError,
  WorkspaceEditOutputLimitError,
} from './edits.js';
import type { AppliedEdits } from './edits.js';

import type {
  BridgeWorkspaceDescriptor,
  WorkspaceEditMatch,
  BridgeWorkspaceToolCapabilities,
  WorkspaceReadFileRequest,
  WorkspaceReadFileResult,
  WorkspaceReadImageResult,
  WorkspaceEditFileRequest,
  WorkspaceEditFileResult,
  WorkspacePreviewEditRequest,
  WorkspacePreviewEditResult,
  WorkspaceExecuteCommandRequest,
  WorkspaceExecuteCommandResult,
  WorkspaceImportFileRequest,
  WorkspaceImportFileResult,
  WorkspaceListFilesRequest,
  WorkspaceListFilesResult,
  WorkspaceSearchMatch,
  WorkspaceSearchTextRequest,
  WorkspaceSearchTextResult,
  WorkspaceWriteFileRequest,
  WorkspaceWriteFileResult,
  WorkspaceToolRequest,
  WorkspaceToolErrorCode,
  WorkspaceToolResult,
} from './protocol.js';

export { isWorkspaceToolRequest, isWorkspaceToolResult };
import { readRepositoryInstructions } from './instructions.js';
export type {
  WorkspaceReadFileRequest,
  WorkspaceReadFileResult,
  WorkspaceEditFileRequest,
  WorkspaceEditFileResult,
  WorkspacePreviewEditRequest,
  WorkspacePreviewEditResult,
  WorkspaceExecuteCommandRequest,
  WorkspaceExecuteCommandResult,
  WorkspaceImportFileRequest,
  WorkspaceImportFileResult,
  WorkspaceListFilesRequest,
  WorkspaceListFilesResult,
  WorkspaceSearchMatch,
  WorkspaceSearchTextRequest,
  WorkspaceSearchTextResult,
  WorkspaceWriteFileRequest,
  WorkspaceWriteFileResult,
  WorkspaceToolRequest,
  WorkspaceToolResult,
};

export interface LocalWorkspaceConfig {
  identity?: WorkspaceRootIdentity;
  id: string;
  name?: string;
  root: string;
  /** Mutating operations are never advertised unless explicitly enabled. */
  writable?: boolean;
}

/**
 * Fetches a stored object for `import_file`. Only a worker with a configured
 * file relay upstream has one, and `import_file` is advertised only then.
 */
export interface WorkspaceFileImporter {
  /** Largest file this worker imports; larger requests fail before any transfer. */
  readonly maxBytes: number;
  /** Streams the granted object. Failures are WorkspaceToolErrors. */
  open(
    request: WorkspaceImportFileRequest & { egressGrant: string },
    signal?: AbortSignal,
  ): Promise<AsyncIterable<Uint8Array>>;
  /** Bytes a new file in `directory` may still use on its filesystem. */
  availableBytes(directory: string): Promise<number>;
}

/**
 * Trusted, registration-time check of a verified canonical root. Only `true`
 * admits it. This does not pin mount topology or recheck it during requests.
 */
export type WorkspaceRootAdmissionPolicy = (
  identity: Readonly<WorkspaceRootIdentity>,
) => boolean | Promise<boolean>;

export interface LocalWorkspaceToolsOptions {
  workspaces: LocalWorkspaceConfig[];
  repositoryInstructions?: boolean;
  /** Requires a supplied identity on every root; not a protocol or CLI option. */
  admitRoot?: WorkspaceRootAdmissionPolicy;
  /** Enables `import_file` on writable workspaces. */
  importer?: WorkspaceFileImporter;
}

export interface WorkspaceToolExecutor {
  capabilities: BridgeWorkspaceToolCapabilities;
  /**
   * True only when every thrown mutation error proves no mutation committed,
   * unless the error explicitly reports mutationMayHaveCommitted.
   */
  mutationFailuresAreAtomic?: true;
  execute(
    request: WorkspaceToolRequest,
    signal?: AbortSignal,
    context?: {
      /** Local epoch ms after which the worker aborts this execution. Advisory work must finish well before it. */
      deadlineAtMs?: number;
      commandDeadlineAtMs?: number;
      /** Values the worker opened for this command. */
      secrets?: readonly CommandSecret[];
      /** Trusted lease context only; absent for unscoped or non-create requests. */
      worktreeOwnerScope?: string;
    },
  ): Promise<WorkspaceToolResult>;
}

/**
 * Sandboxed command boundary used by {@link SandboxWorkspaceTools}. The
 * implementation is responsible for process, filesystem, and network
 * confinement; this package deliberately never falls back to a host shell.
 */
export interface WorkspaceCommandSandbox {
  /**
   * True only when every thrown WorkspaceToolError proves no command-side
   * mutation committed unless mutationMayHaveCommitted is explicitly set.
   */
  mutationFailuresAreAtomic?: true;
  execute(
    request: WorkspaceExecuteCommandRequest,
    signal?: AbortSignal,
    context?: WorkspaceCommandContext,
  ): Promise<unknown>;
}

/** What the worker decided for one command, beside the request itself. */
export interface WorkspaceCommandContext {
  commandDeadlineAtMs?: number;
  /** Values the command may use through placeholders. Never part of a request, result or log. */
  secrets?: readonly CommandSecret[];
}

export interface SandboxWorkspaceToolsOptions {
  workspaceTools: WorkspaceToolExecutor;
  commandSandbox: WorkspaceCommandSandbox;
  /** Workspace IDs whose sandbox is configured and may run commands. */
  commandWorkspaces: string[];
  /** Optional execution-scoped languages supplied by the same command sandbox. */
  programmaticLanguages?: BridgeWorkspaceToolCapabilities['programmaticLanguages'];
  /** Command request features the command sandbox itself can honor. */
  commandFeatures?: BridgeWorkspaceToolCapabilities['commandFeatures'];
  /** Set when the command sandbox can give commands the use of sealed values. */
  commandSecrets?: BridgeWorkspaceToolCapabilities['commandSecrets'];
  /** Command result fields the command sandbox itself produces. */
  commandResultFeatures?: BridgeWorkspaceToolCapabilities['commandResultFeatures'];
}

const MAX_SEARCH_CANDIDATE_BYTES = 1024 * 1024;
const MAX_SEARCH_CANDIDATES = 20_000;
const SEARCH_TIMEOUT_MS = 10_000;
const LIST_TIMEOUT_MS = 10_000;
const READ_TIMEOUT_MS = 10_000;
const READ_CHUNK_BYTES = 64 * 1024;
const IMAGE_READ_CHUNK_BYTES = 1024 * 1024;

const READ_OPERATIONS = [
  'read_file',
  'search_text',
  'list_files',
] as const;
const WRITE_OPERATIONS = ['write_file', 'preview_edit', 'edit_file'] as const;
const IMPORT_OPERATIONS = ['import_file'] as const;
const IMPORT_DIRECTORY_MODE = 0o755;
const IMPORT_FILE_MODE = 0o644;
const IMPORT_HASH_CHUNK_BYTES = 1024 * 1024;
/** Headroom left on the target filesystem after an import lands. */
export const WORKSPACE_IMPORT_FREE_SPACE_RESERVE_BYTES = 64 * 1024 * 1024;

function isUtf8ScalarString(value: string): boolean {
  return Buffer.from(value).toString('utf8') === value;
}

function decodeWorkspaceText(content: Buffer): string {
  if (content[0] === 0xff && content[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(content.subarray(2));
  }
  if (content[0] === 0xfe && content[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(content.subarray(2));
  }
  const utf8Start =
    content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf ? 3 : 0;
  return content.subarray(utf8Start).toString('utf8');
}

function sliceWithoutSplittingSurrogates(
  value: string,
  start: number,
  maxLength: number,
): string {
  let safeStart = start;
  if (
    safeStart > 0 &&
    safeStart < value.length &&
    value.charCodeAt(safeStart) >= 0xdc00 &&
    value.charCodeAt(safeStart) <= 0xdfff &&
    value.charCodeAt(safeStart - 1) >= 0xd800 &&
    value.charCodeAt(safeStart - 1) <= 0xdbff
  ) {
    safeStart += 1;
  }
  let safeEnd = Math.min(value.length, safeStart + maxLength);
  if (
    safeEnd < value.length &&
    value.charCodeAt(safeEnd - 1) >= 0xd800 &&
    value.charCodeAt(safeEnd - 1) <= 0xdbff &&
    value.charCodeAt(safeEnd) >= 0xdc00 &&
    value.charCodeAt(safeEnd) <= 0xdfff
  ) {
    safeEnd -= 1;
  }
  return value.slice(safeStart, safeEnd);
}

export class WorkspaceToolError extends Error {
  constructor(
    message: string,
    public readonly code: WorkspaceToolErrorCode,
    public readonly mutationMayHaveCommitted = false,
    /** Retain the durable mutation guard when process or write settlement is uncertain. */
    public readonly requiresQuarantine = mutationMayHaveCommitted,
    /** Settled to the bridge only for `COMMAND_UNAVAILABLE`, rebuilt from its allowlisted fields. */
    public readonly commandDiagnostic?: CommandFailureDiagnostic,
  ) {
    super(message);
    this.name = 'WorkspaceToolError';
  }
}

async function syncWorkspaceDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  const directory = await open(path, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function confirmInstalledMutation(
  root: string,
  installTarget: string,
  expected: { dev: bigint | number; ino: bigint | number; content: Buffer },
): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    await syncWorkspaceDirectory(dirname(installTarget));
    handle = await open(
      installTarget,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const [openedStat, canonicalPath] = await Promise.all([
      handle.stat(),
      realpath(installTarget),
    ]);
    const canonicalStat = await stat(canonicalPath);
    if (
      !openedStat.isFile() ||
      !isWithinRoot(root, canonicalPath) ||
      openedStat.dev !== canonicalStat.dev ||
      openedStat.ino !== canonicalStat.ino ||
      openedStat.dev !== expected.dev ||
      openedStat.ino !== expected.ino ||
      !(await readBoundedEditFile(handle)).equals(expected.content)
    ) {
      throw new Error('installed workspace mutation changed');
    }
  } catch {
    throw new WorkspaceToolError(
      'Workspace mutation durability could not be confirmed',
      'WRITE_UNAVAILABLE',
      true,
    );
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relativePath = relative(root, candidate);
  return !(
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  );
}

function resolveWorkspacePath(root: string, requestedPath: string): string {
  if (
    !requestedPath ||
    requestedPath.includes('\0') ||
    !isUtf8ScalarString(requestedPath) ||
    isAbsolute(requestedPath)
  ) {
    throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
  }
  const candidate = resolve(root, requestedPath);
  if (!isWithinRoot(root, candidate)) {
    throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
  }
  return candidate;
}

interface WorkspaceReadControl {
  signal?: AbortSignal;
  /** What a read that ran out of time tells the caller. */
  timeoutMessage?: string;
  deadline: number;
  interrupted: boolean;
}

async function withConfinedFile<T>(
  root: string,
  requestedPath: string,
  read: (handle: FileHandle, size: number) => Promise<T>,
  control?: WorkspaceReadControl,
): Promise<T> {
  const candidate = resolveWorkspacePath(root, requestedPath);
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      candidate,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const [openedFile, canonicalPath] = await Promise.all([
      handle.stat(),
      realpath(candidate),
    ]);
    const canonicalFile = await stat(canonicalPath);
    if (
      !openedFile.isFile() ||
      !isWithinRoot(root, canonicalPath) ||
      openedFile.dev !== canonicalFile.dev ||
      openedFile.ino !== canonicalFile.ino
    ) {
      throw new Error('Invalid workspace path');
    }
    return await read(handle, openedFile.size);
  } catch (error) {
    if (error instanceof WorkspaceToolError) throw error;
    if (isMissingEntry(error)) {
      throw await classifyMissingWorkspacePath(root, candidate);
    }
    throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
  } finally {
    if (handle) {
      const closing = handle.close();
      if (control?.interrupted) {
        // Node retains the descriptor and buffer until outstanding I/O drains.
        deferWorkspaceRootCleanup();
        void closing.catch(() => {});
      } else await closing;
    }
  }
}

async function readConfinedFileBuffer(
  root: string,
  requestedPath: string,
): Promise<Buffer> {
  return withConfinedFile(root, requestedPath, async (handle, size) => {
    if (size > BRIDGE_WORKSPACE_READ_MAX_BYTES) {
      throw new WorkspaceToolError(
        'Workspace file exceeds read limit',
        'READ_LIMIT_EXCEEDED',
      );
    }
    const buffer = Buffer.allocUnsafe(BRIDGE_WORKSPACE_READ_MAX_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead <= BRIDGE_WORKSPACE_READ_MAX_BYTES) {
      const result = await handle.read(
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        bytesRead,
      );
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
    if (bytesRead > BRIDGE_WORKSPACE_READ_MAX_BYTES) {
      throw new WorkspaceToolError(
        'Workspace file exceeds read limit',
        'READ_LIMIT_EXCEEDED',
      );
    }
    return buffer.subarray(0, bytesRead);
  });
}

function interruptRead(
  control: WorkspaceReadControl,
  message: string,
  code: 'EXECUTION_ABORTED' | 'READ_LIMIT_EXCEEDED',
): WorkspaceToolError {
  control.interrupted = true;
  return new WorkspaceToolError(message, code);
}

function checkReadDeadline(control: WorkspaceReadControl): void {
  if (control.signal?.aborted) {
    throw interruptRead(
      control,
      'Workspace tool execution aborted',
      'EXECUTION_ABORTED',
    );
  }
  if (performance.now() >= control.deadline) {
    throw interruptRead(
      control,
      control.timeoutMessage ??
        'Workspace read exceeded its scan time limit; request an earlier startLine or use search_text to locate content',
      'READ_LIMIT_EXCEEDED',
    );
  }
}

async function readWorkspaceChunk(
  handle: FileHandle,
  buffer: Buffer,
  length: number,
  position: number,
  control: WorkspaceReadControl,
): Promise<number> {
  checkReadDeadline(control);
  const { signal, deadline } = control;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      handle
        .read(buffer, 0, length, position)
        .then((result) => result.bytesRead),
      new Promise<never>((_, reject) => {
        abort = () =>
          reject(
            interruptRead(
              control,
              'Workspace tool execution aborted',
              'EXECUTION_ABORTED',
            ),
          );
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        timer = setTimeout(
          () =>
            reject(
              interruptRead(
                control,
                control.timeoutMessage ??
                  'Workspace read exceeded its scan time limit; retry with an earlier startLine',
                'READ_LIMIT_EXCEEDED',
              ),
            ),
          Math.max(0, deadline - performance.now()),
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}

async function readConfinedFile(
  root: string,
  request: WorkspaceReadFileRequest,
  signal?: AbortSignal,
): Promise<WorkspaceReadFileResult> {
  const startLine = request.startLine ?? 1;
  const maxLines = request.maxLines ?? 200;
  const control: WorkspaceReadControl = {
    signal,
    deadline: performance.now() + READ_TIMEOUT_MS,
    interrupted: false,
  };
  const read = async (
    handle: FileHandle,
    size: number,
  ): Promise<WorkspaceReadFileResult> => {
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    // Fix the read extent at admission so an appending writer cannot extend the scan.
    let position = 0;
    const header = Buffer.alloc(3);
    let headerBytes = 0;
    while (headerBytes < header.length && position < size) {
      const bytes = await readWorkspaceChunk(
        handle,
        buffer,
        Math.min(header.length - headerBytes, size - position),
        position,
        control,
      );
      checkReadDeadline(control);
      if (bytes === 0) break;
      buffer.copy(header, headerBytes, 0, bytes);
      headerBytes += bytes;
      position += bytes;
    }
    const utf16le =
      headerBytes >= 2 && header[0] === 0xff && header[1] === 0xfe;
    const utf16be =
      headerBytes >= 2 && header[0] === 0xfe && header[1] === 0xff;
    const bomBytes =
      utf16le || utf16be
        ? 2
        : headerBytes === 3 &&
          header[0] === 0xef &&
          header[1] === 0xbb &&
          header[2] === 0xbf
        ? 3
        : 0;
    // Preserve ordinary reads' replacement decoding and BOM-marked UTF-16 support.
    const decoder = new TextDecoder(
      utf16le ? 'utf-16le' : utf16be ? 'utf-16be' : 'utf-8',
      { ignoreBOM: true },
    );
    const lines: string[] = [];
    let fragments: string[] = [];
    let line = 1;
    let lineBytes = 0;
    let returnedBytes = 0;
    let hasText = false;
    let truncated = false;
    const consume = (text: string): void => {
      let offset = 0;
      while (offset < text.length) {
        checkReadDeadline(control);
        const newline = text.indexOf('\n', offset);
        const end = newline < 0 ? text.length : newline;
        if (line >= startLine) {
          if (lines.length === maxLines) {
            truncated = true;
            return;
          }
          const fragment = text.slice(offset, end);
          const bytes = Buffer.byteLength(fragment, 'utf8');
          if (
            returnedBytes + (lines.length > 0 ? 1 : 0) + lineBytes + bytes >
            BRIDGE_WORKSPACE_READ_MAX_BYTES
          ) {
            if (lines.length === 0) {
              throw new WorkspaceToolError(
                `Workspace file exceeds read limit: line ${line} cannot fit within ${BRIDGE_WORKSPACE_READ_MAX_BYTES} UTF-8 bytes; request a later startLine or use search_text`,
                'READ_LIMIT_EXCEEDED',
              );
            }
            truncated = true;
            return;
          }
          if (fragment.length > 0) fragments.push(fragment);
          lineBytes += bytes;
        }
        hasText ||= end > offset;
        if (newline < 0) return;
        if (line >= startLine) {
          lines.push(fragments.join(''));
          returnedBytes += (lines.length > 1 ? 1 : 0) + lineBytes;
          fragments = [];
          lineBytes = 0;
        }
        line += 1;
        hasText = false;
        offset = newline + 1;
      }
    };
    consume(
      decoder.decode(header.subarray(bomBytes, headerBytes), {
        stream: true,
      }),
    );
    while (!truncated && position < size) {
      const bytes = await readWorkspaceChunk(
        handle,
        buffer,
        Math.min(buffer.length, size - position),
        position,
        control,
      );
      checkReadDeadline(control);
      if (bytes === 0) break;
      position += bytes;
      consume(decoder.decode(buffer.subarray(0, bytes), { stream: true }));
    }
    if (!truncated) {
      consume(decoder.decode());
      if (!truncated && line >= startLine && (hasText || line === 1)) {
        lines.push(fragments.join(''));
      }
    }
    checkReadDeadline(control);
    const endLine = startLine + lines.length - 1;
    return {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      operation: 'read_file',
      workspaceId: request.workspaceId,
      path: request.path,
      content: lines.join('\n'),
      startLine,
      endLine,
      truncated,
      ...(truncated ? { nextStartLine: endLine + 1 } : {}),
    };
  };
  return withConfinedFile(root, request.path, read, control);
}

/** Reads a whole picture under the same path rules as text. Its type comes from its bytes. */
async function readConfinedImage(
  root: string,
  request: WorkspaceReadFileRequest,
  signal?: AbortSignal,
): Promise<WorkspaceReadImageResult> {
  const maxBytes = request.maxBytes ?? BRIDGE_WORKSPACE_READ_IMAGE_MAX_BYTES;
  const control: WorkspaceReadControl = {
    signal,
    timeoutMessage: 'Workspace picture could not be read in time',
    deadline: performance.now() + READ_TIMEOUT_MS,
    interrupted: false,
  };
  return withConfinedFile(
    root,
    request.path,
    async (handle, size) => {
      const fill = async (target: Buffer, position: number): Promise<number> => {
        let filled = 0;
        while (filled < target.length) {
          const bytes = await readWorkspaceChunk(
            handle,
            target.subarray(filled),
            Math.min(IMAGE_READ_CHUNK_BYTES, target.length - filled),
            position + filled,
            control,
          );
          if (bytes === 0) break;
          filled += bytes;
        }
        return filled;
      };
      const header = Buffer.alloc(Math.min(size, WORKSPACE_IMAGE_HEADER_BYTES));
      const headerBytes = await fill(header, 0);
      const mimeType = workspaceImageMimeType(header);
      if (mimeType === undefined) {
        throw new WorkspaceToolError(
          'Workspace file is not a PNG, JPEG, GIF or WebP picture',
          'NOT_AN_IMAGE',
        );
      }
      if (size > maxBytes) {
        throw new WorkspaceToolError(
          `Workspace picture has ${size} bytes; the limit is ${maxBytes} bytes`,
          'READ_LIMIT_EXCEEDED',
        );
      }
      // The size at admission is the extent: a file still being written is read up to it.
      const buffer = Buffer.allocUnsafe(size);
      header.copy(buffer);
      const rest = await fill(buffer.subarray(headerBytes), headerBytes);
      const content = buffer.subarray(0, headerBytes + rest);
      checkReadDeadline(control);
      return {
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        operation: 'read_file',
        workspaceId: request.workspaceId,
        path: request.path,
        encoding: 'base64',
        mimeType,
        content: content.toString('base64'),
        bytes: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
      };
    },
    control,
  );
}

interface WorkspaceRoot {
  identity?: WorkspaceRootIdentity;
  /** Registered by path alone and held by descriptor for each request. */
  anchored: boolean;
  root: string;
  writable: boolean;
  /** Writable, an importer is configured, and this host can create the parents an import needs. */
  imports: boolean;
}

async function verifyDirectoryPathHasNoSymlinks(
  root: string,
  directory: string,
): Promise<Awaited<ReturnType<typeof lstat>>> {
  const relativeDirectory = relative(root, directory);
  let current = root;
  let currentIdentity = await lstat(root);
  for (const segment of relativeDirectory.split(sep).filter(Boolean)) {
    current = resolve(current, segment);
    currentIdentity = await lstat(current);
    if (currentIdentity.isSymbolicLink() || !currentIdentity.isDirectory()) {
      throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
    }
  }
  return currentIdentity;
}

function isMissingEntry(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

interface DirectoryIdentity {
  path: string;
  dev: bigint | number;
  ino: bigint | number;
}

/** Whether each ancestor observed before a miss is still the same real directory. */
async function ancestorsUnchanged(ancestors: readonly DirectoryIdentity[]): Promise<boolean> {
  for (const ancestor of ancestors) {
    try {
      const current = await lstat(ancestor.path);
      if (
        current.isSymbolicLink() ||
        !current.isDirectory() ||
        current.dev !== ancestor.dev ||
        current.ino !== ancestor.ino
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Reports an absent target as `NOT_FOUND` only when the walk from the root
 * reaches the missing entry through real directories, the root included, that
 * are unchanged after the miss. A symlink, a file used as a directory, or an ancestor replaced
 * during the walk stays a path-safety rejection, so the distinction never
 * describes a path beyond the root.
 */
async function classifyMissingWorkspacePath(
  root: string,
  candidate: string,
): Promise<WorkspaceToolError> {
  const invalid = new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
  const segments = relative(root, candidate).split(sep).filter(Boolean);
  const ancestors: DirectoryIdentity[] = [];
  try {
    const rootEntry = await lstat(root);
    if (rootEntry.isSymbolicLink() || !rootEntry.isDirectory()) return invalid;
    ancestors.push({ path: root, dev: rootEntry.dev, ino: rootEntry.ino });
  } catch {
    return invalid;
  }
  let current = root;
  for (const [index, segment] of segments.entries()) {
    current = resolve(current, segment);
    let entry: Awaited<ReturnType<typeof lstat>>;
    try {
      entry = await lstat(current);
    } catch (error) {
      return isMissingEntry(error) && (await ancestorsUnchanged(ancestors))
        ? new WorkspaceToolError('Workspace path does not exist', 'NOT_FOUND')
        : invalid;
    }
    if (index === segments.length - 1) return invalid;
    if (entry.isSymbolicLink() || !entry.isDirectory()) return invalid;
    ancestors.push({ path: current, dev: entry.dev, ino: entry.ino });
  }
  return invalid;
}

/**
 * Creates each missing ancestor of a write target as a real directory beneath
 * the root, one verified level at a time, and syncs each new entry into its
 * parent. Creation needs a held root descriptor, so `mkdirat` is anchored to
 * the root; a pathname-only root borrows one through
 * {@link withAnchoredParentCreation}, and where none can be held creates
 * nothing and its write reports the missing parent. An existing symlink or
 * file stops the walk.
 *
 * Created directories are a committed side effect, never rolled back: once one
 * exists, a later failure of this write is reported as a possible mutation, so
 * the worker quarantines rather than claiming an atomic rejection.
 */
async function createMissingParentDirectories(
  root: string,
  candidate: string,
  mode = 0o777,
): Promise<string[]> {
  const created: string[] = [];
  if (!holdsWorkspaceRoot()) return created;
  const segments = relative(root, dirname(candidate)).split(sep).filter(Boolean);
  let current = root;
  try {
    for (const segment of segments) {
      current = resolve(current, segment);
      let entry: Awaited<ReturnType<typeof lstat>> | undefined;
      try {
        entry = await lstat(current);
      } catch (error) {
        if (!isMissingEntry(error)) throw error;
      }
      let createdHere = false;
      if (entry == null) {
        try {
          await mkdir(current, mode);
          created.push(current);
          createdHere = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        entry = await lstat(current);
        /** Also after a raced `EEXIST`: the write relies on that entry too. */
        await syncWorkspaceDirectory(dirname(current));
      }
      if (
        entry.isSymbolicLink() ||
        !entry.isDirectory() ||
        (createdHere && !isWithinRoot(root, await realpath(current)))
      ) {
        throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
      }
    }
    return created;
  } catch (error) {
    throw afterCreatedDirectories(created, classifyWritePathValidationError(error));
  }
}

/** The identity to hold `root` by, while it is still a real directory at that exact path. */
async function anchorableRootIdentity(root: string): Promise<WorkspaceRootIdentity | undefined> {
  try {
    const identity = await captureWorkspaceRootIdentity(root);
    return identity.path === root ? identity : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether this host can hold `root` by descriptor, which creating a missing
 * parent needs. Exercises the native `openat` path, not only the open.
 */
async function canAnchorWorkspaceRoot(
  root: string,
  identity?: WorkspaceRootIdentity,
): Promise<boolean> {
  const held = identity ?? (await anchorableRootIdentity(root));
  if (held == null) return false;
  try {
    return (await withWorkspaceRoot(root, held, () => realpath(root))) === root;
  } catch {
    return false;
  }
}

/** Whether `path` names a file whose parent directory is missing beneath `root`. */
async function hasMissingParent(root: string, path: string): Promise<boolean> {
  let parent: string;
  try {
    parent = dirname(resolveWorkspacePath(root, path));
  } catch {
    return false;
  }
  if (parent === root) return false;
  try {
    await lstat(parent);
    return false;
  } catch (error) {
    return isMissingEntry(error);
  }
}

/**
 * Runs a request on a pathname-only root (`--worker-dir`, `--workspace` or
 * `--environment`) under a descriptor held for that request, so every file
 * call resolves from the held root the way it does on a selected project.
 * The root is captured anew for each request, so it follows a folder the
 * operator replaces between requests. A root that is not a real directory at
 * its path, or that changes between its capture and its open, is refused as
 * `INVALID_PATH`.
 */
async function withAnchoredRoot<T>(
  root: string,
  action: () => Promise<T>,
  identity?: WorkspaceRootIdentity,
): Promise<T> {
  const held = identity ?? (await anchorableRootIdentity(root));
  if (held == null) {
    throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
  }
  try {
    return await withWorkspaceRoot(root, held, action);
  } catch (error) {
    /**
     * Raised only while opening the root, before `action` ran: the root could not be
     * held as captured. The request is refused, not run against whatever stands there.
     */
    if (error instanceof WorkspaceRootAccessError) {
      throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
    }
    throw error;
  }
}

/**
 * A write or import whose parent is missing on a root that was not held at
 * registration: parent creation needs the descriptor, so holding is tried
 * again for just this request. A held root or an existing parent runs the
 * mutation as before; a root that is no longer a real directory at its path
 * runs it unanchored and is refused there, creating nothing.
 */
async function withAnchoredParentCreation<T>(
  root: string,
  path: string,
  action: () => Promise<T>,
): Promise<T> {
  if (holdsWorkspaceRoot() || !(await hasMissingParent(root, path))) return action();
  const identity = await anchorableRootIdentity(root);
  if (identity == null) return action();
  return withAnchoredRoot(root, action, identity);
}

function gitMetadataError(): WorkspaceToolError {
  return new WorkspaceToolError(
    'Files under .git cannot be changed with file tools; use git commands instead',
    'INVALID_PATH',
  );
}

/** `resolved` is a canonical path inside `root`; `below` are names that follow it. */
function assertNoGitSegment(root: string, resolved: string, ...below: string[]): void {
  if ([...relative(root, resolved).split(sep), ...below].some(isDotGitPathSegment)) {
    throw gitMetadataError();
  }
}

/**
 * Git metadata changes through git commands only, the rule `import_file` has:
 * a write or edit names no `.git` segment, neither as requested nor where the
 * path resolves to. Reading stays allowed. This first answer is for a clear
 * message; the write applies the rule again to the directory it uses.
 */
async function assertOutsideGitMetadata(root: string, path: string): Promise<void> {
  if (path.split('/').some(isDotGitPathSegment)) throw gitMetadataError();
  let existing: string;
  try {
    existing = resolveWorkspacePath(root, path);
  } catch {
    /** The operation reports a path it cannot use. */
    return;
  }
  const missing: string[] = [];
  for (;;) {
    let resolved: string;
    try {
      resolved = await realpath(existing);
    } catch (error) {
      if (!isMissingEntry(error) || existing === root) return;
      missing.unshift(basename(existing));
      existing = dirname(existing);
      continue;
    }
    assertNoGitSegment(root, resolved, ...missing);
    return;
  }
}

function afterCreatedDirectories(
  created: readonly string[],
  error: WorkspaceToolError,
): WorkspaceToolError {
  if (created.length === 0 || error.mutationMayHaveCommitted) return error;
  return new WorkspaceToolError(error.message, error.code, true);
}

function assertWithinWriteLimit(content: Buffer): void {
  if (content.byteLength > BRIDGE_WORKSPACE_WRITE_MAX_BYTES) {
    throw new WorkspaceToolError(
      'Workspace file exceeds write limit',
      'WRITE_LIMIT_EXCEEDED',
    );
  }
}

/** A refusal that reads the same in every step of a write; `undefined` leaves the failure to that step. */
function pathRefusal(error: unknown): WorkspaceToolError | undefined {
  if (error instanceof WorkspaceToolError) return error;
  if (error instanceof WorkspaceGitMetadataError) return gitMetadataError();
  if (error instanceof WorkspaceRootEscapeError) {
    return new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
  }
  return undefined;
}

function classifyWritePathValidationError(error: unknown): WorkspaceToolError {
  const refusal = pathRefusal(error);
  if (refusal) return refusal;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') {
    return new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
  }
  return new WorkspaceToolError(
    'Workspace storage is unavailable',
    'WRITE_UNAVAILABLE',
  );
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw new WorkspaceToolError(
    'Workspace tool execution aborted',
    'EXECUTION_ABORTED',
  );
}

async function readBoundedEditFile(handle: FileHandle): Promise<Buffer> {
  const content = Buffer.allocUnsafe(BRIDGE_WORKSPACE_WRITE_MAX_BYTES + 1);
  let bytesRead = 0;
  while (bytesRead < content.byteLength) {
    const result = await handle.read(
      content,
      bytesRead,
      content.byteLength - bytesRead,
      bytesRead,
    );
    if (result.bytesRead === 0) break;
    bytesRead += result.bytesRead;
  }
  if (bytesRead > BRIDGE_WORKSPACE_WRITE_MAX_BYTES) {
    throw new WorkspaceToolError(
      'Workspace file exceeds write limit',
      'WRITE_LIMIT_EXCEEDED',
    );
  }
  return content.subarray(0, bytesRead);
}

async function commitVerifiedEdit(
  root: string,
  candidate: string,
  expected: { dev: bigint | number; ino: bigint | number; content: Buffer },
  temporary: string,
  installTarget: string,
  staged: { dev: bigint | number; ino: bigint | number; content: Buffer },
  signal?: AbortSignal,
): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      candidate,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const [openedStat, canonicalPath] = await Promise.all([
      handle.stat(),
      realpath(candidate),
    ]);
    const canonicalStat = await stat(canonicalPath);
    if (
      !openedStat.isFile() ||
      !isWithinRoot(root, canonicalPath) ||
      openedStat.dev !== canonicalStat.dev ||
      openedStat.ino !== canonicalStat.ino ||
      openedStat.dev !== expected.dev ||
      openedStat.ino !== expected.ino
    ) {
      throw new WorkspaceToolError(
        'Workspace file changed before edit could be committed',
        'EDIT_CONFLICT',
      );
    }
    assertNoGitSegment(root, canonicalPath);
    const current = await readBoundedEditFile(handle);
    if (!current.equals(expected.content)) {
      throw new WorkspaceToolError(
        'Workspace file changed before edit could be committed',
        'EDIT_CONFLICT',
      );
    }
    throwIfAborted(signal);
    await rename(temporary, installTarget);
    await confirmInstalledMutation(root, installTarget, staged);
  } catch (error) {
    const refusal = pathRefusal(error);
    if (refusal) throw refusal;
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') {
      throw new WorkspaceToolError(
        'Workspace storage is unavailable',
        'WRITE_UNAVAILABLE',
      );
    }
    throw new WorkspaceToolError(
      'Workspace file changed before edit could be committed',
      'EDIT_CONFLICT',
    );
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function atomicWriteConfinedFile(
  root: string,
  requestedPath: string,
  content: Buffer,
  signal?: AbortSignal,
  expected?: { dev: bigint | number; ino: bigint | number; content: Buffer },
  allowOverwrite = true,
): Promise<{ created: boolean }> {
  throwIfAborted(signal);
  assertWithinWriteLimit(content);
  const candidate = resolveWorkspacePath(root, requestedPath);
  const parent = dirname(candidate);
  let canonicalParent: string;
  let parentIdentity: Awaited<ReturnType<typeof lstat>>;
  try {
    canonicalParent = await realpath(parent);
    parentIdentity = await verifyDirectoryPathHasNoSymlinks(root, parent);
    if (!isWithinRoot(root, canonicalParent) || !parentIdentity.isDirectory()) {
      throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
    }
    assertNoGitSegment(root, canonicalParent, basename(candidate));
  } catch (error) {
    if (isMissingEntry(error)) {
      throw await classifyMissingWorkspacePath(root, parent);
    }
    throw classifyWritePathValidationError(error);
  }

  let existing: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    existing = await lstat(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw classifyWritePathValidationError(error);
    }
  }
  if (existing?.isSymbolicLink() || (existing != null && !existing.isFile())) {
    throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
  }
  if (!allowOverwrite && existing != null) {
    throw new WorkspaceToolError(
      'Workspace file already exists',
      'EDIT_CONFLICT',
    );
  }
  if (
    expected != null &&
    (existing == null ||
      existing.dev !== expected.dev ||
      existing.ino !== expected.ino)
  ) {
    throw new WorkspaceToolError(
      'Workspace file changed before edit could be committed',
      'EDIT_CONFLICT',
    );
  }

  const temporary = resolve(
    canonicalParent,
    `.librechat-code-${randomBytes(18).toString('hex')}.tmp`,
  );
  const installTarget = resolve(canonicalParent, basename(candidate));
  let handle: FileHandle | undefined;
  let temporaryNeedsCleanup = true;
  let staged: { dev: bigint | number; ino: bigint | number; content: Buffer };
  try {
    handle = await open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    let offset = 0;
    while (offset < content.byteLength) {
      const { bytesWritten } = await handle.write(
        content,
        offset,
        content.byteLength - offset,
        offset,
      );
      if (bytesWritten < 1) throw new Error('short workspace write');
      offset += bytesWritten;
    }
    await handle.sync();
    if (existing != null) {
      if (process.platform !== 'win32') {
        await handle.chown(Number(existing.uid), Number(existing.gid));
      }
      await handle.chmod(Number(existing.mode) & 0o777);
      await handle.sync();
    }
    const stagedStat = await handle.stat();
    staged = { dev: stagedStat.dev, ino: stagedStat.ino, content };
    if (process.platform === 'win32') {
      await handle.close();
      handle = undefined;
    }

    let current: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
      current = await lstat(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (
      current?.isSymbolicLink() ||
      (expected == null
        ? existing == null
          ? current != null
          : current == null ||
            current.dev !== existing.dev ||
            current.ino !== existing.ino
        : current == null ||
          current.dev !== expected.dev ||
          current.ino !== expected.ino)
    ) {
      throw new WorkspaceToolError(
        'Workspace file changed before write could be committed',
        'EDIT_CONFLICT',
      );
    }
    const [currentParent, currentParentIdentity] = await Promise.all([
      realpath(parent),
      verifyDirectoryPathHasNoSymlinks(root, parent),
    ]);
    if (
      currentParent !== canonicalParent ||
      currentParentIdentity.isSymbolicLink() ||
      !currentParentIdentity.isDirectory() ||
      currentParentIdentity.dev !== parentIdentity.dev ||
      currentParentIdentity.ino !== parentIdentity.ino
    ) {
      throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
    }
    if (expected != null) {
      await commitVerifiedEdit(
        root,
        candidate,
        expected,
        temporary,
        installTarget,
        staged,
        signal,
      );
      temporaryNeedsCleanup = false;
      return { created: false };
    }
    throwIfAborted(signal);
    if (allowOverwrite) {
      await rename(temporary, installTarget);
      temporaryNeedsCleanup = false;
    } else {
      try {
        await link(temporary, installTarget);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new WorkspaceToolError(
            'Workspace file already exists',
            'EDIT_CONFLICT',
          );
        }
        throw error;
      }
      try {
        await unlink(temporary);
        temporaryNeedsCleanup = false;
      } catch {
        throw new WorkspaceToolError(
          'Workspace create cleanup could not be confirmed',
          'WRITE_UNAVAILABLE',
          true,
        );
      }
    }
    await confirmInstalledMutation(root, installTarget, staged);
    return { created: existing == null };
  } catch (error) {
    const refusal = pathRefusal(error);
    if (refusal) throw refusal;
    throw new WorkspaceToolError(
      'Workspace storage is unavailable',
      'WRITE_UNAVAILABLE',
    );
  } finally {
    if (temporaryNeedsCleanup) await removeStaged(root, temporary, handle).catch(() => undefined);
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Removes a staged file that was not put in place, and says whether nothing of it is left in the
 * workspace. When a folder above it was renamed meanwhile, the file is no longer at the path it
 * was created at: it is found through its open handle and removed where it is now. A staged file
 * that cannot be removed there loses its content.
 */
async function removeStaged(root: string, temporary: string, handle?: FileHandle): Promise<boolean> {
  let missing = false;
  try {
    await unlink(temporary);
    return true;
  } catch (error) {
    missing = isMissingEntry(error);
  }
  if (handle === undefined) return missing;
  const now = currentPath(handle);
  // Another name of the file is one a write has put in place, never the staged one.
  if (now === undefined || basename(now) !== basename(temporary)) return missing;
  if (now !== temporary && isWithinRoot(root, now)) {
    try {
      const [entry, staged] = await Promise.all([lstat(now), handle.stat()]);
      if (entry.dev === staged.dev && entry.ino === staged.ino) {
        await unlink(now);
        return true;
      }
    } catch {
      // Its content is discarded below.
    }
  }
  try {
    if ((await handle.stat()).nlink === 1) await handle.truncate(0);
  } catch {
    return false;
  }
  return !isWithinRoot(root, now);
}

async function writeWorkspaceFile(
  root: string,
  request: WorkspaceWriteFileRequest,
  signal?: AbortSignal,
): Promise<WorkspaceWriteFileResult> {
  const content = Buffer.from(request.content, 'utf8');
  throwIfAborted(signal);
  assertWithinWriteLimit(content);
  const directories = await createMissingParentDirectories(
    root,
    resolveWorkspacePath(root, request.path),
  );
  let created: boolean;
  try {
    /** Once parents exist, finish the write rather than abandon them to a cancellation. */
    ({ created } = await atomicWriteConfinedFile(
      root,
      request.path,
      content,
      directories.length === 0 ? signal : undefined,
      undefined,
      request.overwrite !== false,
    ));
  } catch (error) {
    throw afterCreatedDirectories(directories, classifyWritePathValidationError(error));
  }
  return {
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    operation: 'write_file',
    workspaceId: request.workspaceId,
    path: request.path,
    created,
    bytesWritten: content.byteLength,
  };
}

interface ImportTargetIdentity {
  dev: bigint | number;
  ino: bigint | number;
}

type ImportTarget =
  | { state: 'missing' }
  | { state: 'unchanged' }
  | ({ state: 'different' } & ImportTargetIdentity);

function importIntegrityError(message: string): WorkspaceToolError {
  return new WorkspaceToolError(message, 'INVALID_REQUEST');
}

/** Size and SHA-256 of everything an open file holds now, read through its descriptor. */
async function hashOpenFile(
  handle: FileHandle,
  signal?: AbortSignal,
): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(IMPORT_HASH_CHUNK_BYTES);
  let position = 0;
  for (;;) {
    throwIfAborted(signal);
    const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, position);
    if (bytesRead === 0) break;
    hash.update(chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
  return { bytes: position, sha256: hash.digest('hex') };
}

/** Hash an existing target only when its size already matches the import. */
async function inspectImportTarget(
  root: string,
  request: WorkspaceImportFileRequest,
  signal?: AbortSignal,
): Promise<ImportTarget> {
  try {
    return await withConfinedFile(root, request.path, async (handle, size) => {
      const { dev, ino } = await handle.stat();
      if (size !== request.bytes) return { state: 'different', dev, ino };
      const existing = await hashOpenFile(handle, signal);
      return existing.bytes === request.bytes && existing.sha256 === request.sha256
        ? { state: 'unchanged' }
        : { state: 'different', dev, ino };
    });
  } catch (error) {
    if (error instanceof WorkspaceToolError && error.code === 'NOT_FOUND') {
      return { state: 'missing' };
    }
    throw error;
  }
}

/**
 * Undo parent directories this import created; true when every one is gone
 * again. A directory is removed only while it is still the inode this import
 * created, so a replacement made by another local process is never deleted.
 */
async function removeCreatedDirectories(
  created: readonly string[],
  identities: readonly ImportTargetIdentity[],
): Promise<boolean> {
  if (identities.length !== created.length) return false;
  for (let index = created.length - 1; index >= 0; index -= 1) {
    const directory = created[index]!;
    try {
      const current = await lstat(directory);
      if (
        current.isSymbolicLink() ||
        !current.isDirectory() ||
        current.dev !== identities[index]!.dev ||
        current.ino !== identities[index]!.ino
      ) {
        return false;
      }
      await rmdir(directory);
      await syncWorkspaceDirectory(dirname(directory));
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Record each directory this import created, then give it the documented mode
 * regardless of the worker's umask. `identities` fills as each is opened.
 */
async function setImportDirectoryModes(
  created: readonly string[],
  identities: ImportTargetIdentity[],
): Promise<void> {
  for (const directory of created) {
    const handle = await open(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      const { dev, ino } = await handle.stat();
      identities.push({ dev, ino });
      await handle.chmod(IMPORT_DIRECTORY_MODE);
    } finally {
      await handle.close();
    }
  }
}

async function writeImportChunk(handle: FileHandle, chunk: Uint8Array, position: number): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset, position + offset);
    if (bytesWritten < 1) throw new Error('short workspace write');
    offset += bytesWritten;
  }
}

/** Confirm the installed entry is the staged inode, inside the root, after syncing its directory. */
async function confirmInstalledImport(
  root: string,
  installTarget: string,
  staged: ImportTargetIdentity,
): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    await syncWorkspaceDirectory(dirname(installTarget));
    handle = await open(
      installTarget,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const [installed, canonicalPath] = await Promise.all([handle.stat(), realpath(installTarget)]);
    if (
      !installed.isFile() ||
      !isWithinRoot(root, canonicalPath) ||
      installed.dev !== staged.dev ||
      installed.ino !== staged.ino
    ) {
      throw new Error('installed workspace import changed');
    }
  } catch {
    throw new WorkspaceToolError(
      'Workspace import durability could not be confirmed',
      'WRITE_UNAVAILABLE',
      true,
    );
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Stream one object into a same-directory temporary file, verify the synced
 * file's size and SHA-256 through its own descriptor, then install it
 * atomically. A create links exclusively so a racing file is never replaced.
 * An overwrite rechecks the inspected inode immediately before its rename, the
 * same check-then-rename `write_file` uses; bridge mutations of one root are
 * serialized, so only an out-of-band local writer can race that last step.
 */
async function installImportedFile(
  root: string,
  candidate: string,
  request: WorkspaceImportFileRequest & { egressGrant: string },
  importer: WorkspaceFileImporter,
  target: Exclude<ImportTarget, { state: 'unchanged' }>,
  signal?: AbortSignal,
): Promise<{ created: boolean }> {
  const parent = dirname(candidate);
  let canonicalParent: string;
  let parentIdentity: Awaited<ReturnType<typeof lstat>>;
  try {
    canonicalParent = await realpath(parent);
    parentIdentity = await verifyDirectoryPathHasNoSymlinks(root, parent);
    if (!isWithinRoot(root, canonicalParent) || !parentIdentity.isDirectory()) {
      throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
    }
    assertNoGitSegment(root, canonicalParent, basename(candidate));
  } catch (error) {
    if (isMissingEntry(error)) throw await classifyMissingWorkspacePath(root, parent);
    throw classifyWritePathValidationError(error);
  }
  let available: number;
  try {
    available = await importer.availableBytes(canonicalParent);
  } catch {
    throw new WorkspaceToolError('Workspace free space could not be determined', 'WRITE_UNAVAILABLE');
  }
  if (available < request.bytes + WORKSPACE_IMPORT_FREE_SPACE_RESERVE_BYTES) {
    throw new WorkspaceToolError(
      'Workspace filesystem does not have enough free space for this file',
      'WRITE_LIMIT_EXCEEDED',
    );
  }

  const temporary = resolve(canonicalParent, `.librechat-code-${randomBytes(18).toString('hex')}.tmp`);
  const installTarget = resolve(canonicalParent, basename(candidate));
  let handle: FileHandle | undefined;
  let temporaryNeedsCleanup = false;
  try {
    handle = await open(
      temporary,
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    temporaryNeedsCleanup = true;
    let written = 0;
    for await (const chunk of await importer.open(request, signal)) {
      throwIfAborted(signal);
      if (written + chunk.byteLength > request.bytes) {
        throw importIntegrityError('Imported file is larger than its declared size');
      }
      await writeImportChunk(handle, chunk, written);
      written += chunk.byteLength;
    }
    throwIfAborted(signal);
    if (written !== request.bytes) {
      throw importIntegrityError('Imported file is smaller than its declared size');
    }
    await handle.chmod(IMPORT_FILE_MODE);
    await handle.sync();
    // Verify what will be installed, not what arrived: the staged file is a workspace entry.
    const staged = await hashOpenFile(handle, signal);
    if (staged.bytes !== request.bytes) {
      throw importIntegrityError('Imported file does not match its declared size');
    }
    if (staged.sha256 !== request.sha256) {
      throw importIntegrityError('Imported file does not match its declared SHA-256');
    }
    const stagedStat = await handle.stat();
    const stagedIdentity = { dev: stagedStat.dev, ino: stagedStat.ino };
    if (process.platform === 'win32') {
      await handle.close();
      handle = undefined;
    }

    const [currentParent, currentParentIdentity] = await Promise.all([
      realpath(parent),
      verifyDirectoryPathHasNoSymlinks(root, parent),
    ]);
    if (
      currentParent !== canonicalParent ||
      currentParentIdentity.dev !== parentIdentity.dev ||
      currentParentIdentity.ino !== parentIdentity.ino
    ) {
      throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
    }
    let current: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
      current = await lstat(candidate);
    } catch (error) {
      if (!isMissingEntry(error)) throw error;
    }
    if (
      target.state === 'missing'
        ? current != null
        : current == null || current.isSymbolicLink() || current.dev !== target.dev || current.ino !== target.ino
    ) {
      throw new WorkspaceToolError(
        'Workspace file changed before import could be committed',
        'EDIT_CONFLICT',
      );
    }
    throwIfAborted(signal);
    if (target.state === 'different') {
      await rename(temporary, installTarget);
      temporaryNeedsCleanup = false;
    } else {
      try {
        await link(temporary, installTarget);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new WorkspaceToolError('Workspace file already exists', 'EDIT_CONFLICT');
        }
        throw error;
      }
      try {
        await unlink(temporary);
        temporaryNeedsCleanup = false;
      } catch {
        throw new WorkspaceToolError(
          'Workspace import cleanup could not be confirmed',
          'WRITE_UNAVAILABLE',
          true,
        );
      }
    }
    await confirmInstalledImport(root, installTarget, stagedIdentity);
    return { created: target.state === 'missing' };
  } catch (error) {
    const refusal = pathRefusal(error);
    if (refusal) throw refusal;
    throw new WorkspaceToolError('Workspace storage is unavailable', 'WRITE_UNAVAILABLE');
  } finally {
    try {
      // A staging file that cannot be removed is left in the workspace: never a clean failure.
      if (temporaryNeedsCleanup && !(await removeStaged(root, temporary, handle))) {
        throw new WorkspaceToolError(
          'Workspace import staging file could not be removed',
          'WRITE_UNAVAILABLE',
          true,
        );
      }
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
}

async function importWorkspaceFile(
  root: string,
  request: WorkspaceImportFileRequest,
  importer: WorkspaceFileImporter,
  signal?: AbortSignal,
): Promise<WorkspaceImportFileResult> {
  throwIfAborted(signal);
  if (!isWorkspaceImportFilePath(request.path)) {
    throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
  }
  const { egressGrant } = request;
  if (egressGrant === undefined) {
    throw new WorkspaceToolError('Import source grant is unavailable', 'INVALID_REQUEST');
  }
  if (request.bytes > importer.maxBytes) {
    throw new WorkspaceToolError('Imported file exceeds the worker file limit', 'WRITE_LIMIT_EXCEEDED');
  }
  const result = (created: boolean, bytesWritten: number, unchanged = false): WorkspaceImportFileResult => ({
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    operation: 'import_file',
    workspaceId: request.workspaceId,
    path: request.path,
    created,
    ...(unchanged ? { unchanged: true } : {}),
    bytesWritten,
    sha256: request.sha256,
  });
  const candidate = resolveWorkspacePath(root, request.path);
  const target = await inspectImportTarget(root, request, signal);
  if (target.state === 'unchanged') return result(false, 0, true);
  if (target.state === 'different' && request.overwrite !== true) {
    throw new WorkspaceToolError(
      'Workspace file already exists with different content',
      'EDIT_CONFLICT',
    );
  }
  const directories = await createMissingParentDirectories(root, candidate, IMPORT_DIRECTORY_MODE);
  const identities: ImportTargetIdentity[] = [];
  try {
    await setImportDirectoryModes(directories, identities);
    const { created } = await installImportedFile(
      root,
      candidate,
      { ...request, egressGrant },
      importer,
      target,
      signal,
    );
    return result(created, request.bytes);
  } catch (error) {
    const failure = classifyWritePathValidationError(error);
    if (directories.length === 0 || failure.mutationMayHaveCommitted) throw failure;
    if (await removeCreatedDirectories(directories, identities)) throw failure;
    throw afterCreatedDirectories(directories, failure);
  }
}

async function editWorkspaceFile(
  root: string,
  request: WorkspaceEditFileRequest,
  signal?: AbortSignal,
): Promise<WorkspaceEditFileResult> {
  const candidate = resolveWorkspacePath(root, request.path);
  let opened: FileHandle | undefined;
  try {
    opened = await open(
      candidate,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const [openedStat, canonicalPath] = await Promise.all([
      opened.stat(),
      realpath(candidate),
    ]);
    const canonicalStat = await stat(canonicalPath);
    if (
      !openedStat.isFile() ||
      !isWithinRoot(root, canonicalPath) ||
      openedStat.dev !== canonicalStat.dev ||
      openedStat.ino !== canonicalStat.ino
    ) {
      throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
    }
    if (openedStat.size > BRIDGE_WORKSPACE_WRITE_MAX_BYTES) {
      throw new WorkspaceToolError(
        'Workspace file exceeds write limit',
        'WRITE_LIMIT_EXCEEDED',
      );
    }
    const original = await readBoundedEditFile(opened);
    if (
      request.expectedBaseSha256 !== undefined &&
      createHash('sha256').update(original).digest('hex') !==
        request.expectedBaseSha256
    ) {
      throw new WorkspaceToolError(
        'Workspace file changed after edit preview',
        'EDIT_CONFLICT',
      );
    }
    const { updated, replacements, matches } = applyWorkspaceEdits(
      original,
      request,
    );
    await atomicWriteConfinedFile(
      root,
      request.path,
      updated,
      signal,
      {
        dev: openedStat.dev,
        ino: openedStat.ino,
        content: original,
      },
    );
    return {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      operation: 'edit_file',
      workspaceId: request.workspaceId,
      path: request.path,
      replacements,
      bytesWritten: updated.byteLength,
      ...(matches ? { matches } : {}),
    };
  } catch (error) {
    if (error instanceof WorkspaceToolError) throw error;
    if (isMissingEntry(error)) {
      throw await classifyMissingWorkspacePath(root, candidate);
    }
    throw classifyWritePathValidationError(error);
  } finally {
    await opened?.close().catch(() => undefined);
  }
}

function applyWorkspaceEdits(
  original: Buffer,
  request: WorkspaceEditFileRequest | WorkspacePreviewEditRequest,
): { updated: Buffer; replacements: number; matches?: WorkspaceEditMatch[] } {
  const hasBom =
    original[0] === 0xef && original[1] === 0xbb && original[2] === 0xbf;
  const body = hasBom ? original.subarray(3) : original;
  const text = body.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(body)) {
    throw new WorkspaceToolError(
      'Workspace file is not UTF-8 text',
      'INVALID_REQUEST',
    );
  }
  const edits = request.edits ?? [
    { oldText: request.oldText ?? '', newText: request.newText ?? '' },
  ];
  let applied: AppliedEdits;
  try {
    applied = applyTextEdits(text, edits, request.matching ?? 'exact');
  } catch (error) {
    if (error instanceof WorkspaceEditMatchError) {
      throw new WorkspaceToolError(error.message, 'EDIT_CONFLICT');
    }
    if (error instanceof WorkspaceEditOutputLimitError) {
      throw new WorkspaceToolError(error.message, 'WRITE_LIMIT_EXCEEDED');
    }
    throw error;
  }
  const updatedText = applied.text;
  const updatedBody = Buffer.from(updatedText, 'utf8');
  const updated = hasBom
    ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), updatedBody])
    : updatedBody;
  if (updated.byteLength > BRIDGE_WORKSPACE_WRITE_MAX_BYTES) {
    throw new WorkspaceToolError(
      'Workspace file exceeds write limit',
      'WRITE_LIMIT_EXCEEDED',
    );
  }
  return {
    updated,
    replacements: edits.length,
    ...(workspaceEditRequestReportsMatches(request)
      ? { matches: applied.matches }
      : {}),
  };
}

async function previewWorkspaceEdit(
  root: string,
  request: WorkspacePreviewEditRequest,
  signal?: AbortSignal,
): Promise<WorkspacePreviewEditResult> {
  const original = await readConfinedFileBuffer(root, request.path);
  if (signal?.aborted) {
    throw new WorkspaceToolError(
      'Workspace tool execution aborted',
      'EXECUTION_ABORTED',
    );
  }
  const { updated, replacements, matches } = applyWorkspaceEdits(
    original,
    request,
  );
  if (signal?.aborted) {
    throw new WorkspaceToolError(
      'Workspace tool execution aborted',
      'EXECUTION_ABORTED',
    );
  }
  const hasUtf8Bom =
    updated[0] === 0xef && updated[1] === 0xbb && updated[2] === 0xbf;
  return {
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    operation: 'preview_edit',
    workspaceId: request.workspaceId,
    path: request.path,
    content: decodeWorkspaceText(updated),
    hasUtf8Bom,
    baseSha256: createHash('sha256').update(original).digest('hex'),
    replacements,
    bytesWritten: updated.byteLength,
    ...(matches ? { matches } : {}),
  };
}

interface SearchCandidates {
  paths: string[];
  truncated: boolean;
}

async function listSearchCandidates(
  root: string,
  searchPath: string,
  signal: AbortSignal | undefined,
  deadline: number,
): Promise<SearchCandidates> {
  return new Promise<SearchCandidates>((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let outputBytes = 0;
    let stoppedForLimit = false;
    const child = spawn(
      'rg',
      [
        '--files',
        '--no-config',
        '--no-follow',
        /* Deterministic order, as list_files uses: without it ripgrep's parallel
         * walk decides both result order and which files survive truncation. */
        '--sort',
        'path',
        '--path-separator',
        '/',
        '--null',
        '--max-filesize',
        '1M',
        '--',
        searchPath,
      ],
      { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let aborted = false;
    let timedOut = false;
    const abort = () => {
      aborted = true;
      child.kill();
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timeout = setTimeout(
      () => {
        timedOut = true;
        child.kill();
      },
      Math.max(0, deadline - Date.now()),
    );
    const cleanup = () => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    };

    child.stdout.on('data', (chunk: Buffer) => {
      if (stoppedForLimit) return;
      const remaining = MAX_SEARCH_CANDIDATE_BYTES - outputBytes;
      if (chunk.length > remaining) {
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        outputBytes = MAX_SEARCH_CANDIDATE_BYTES;
        stoppedForLimit = true;
        child.kill();
        return;
      }
      chunks.push(chunk);
      outputBytes += chunk.length;
    });
    child.once('error', () => {
      cleanup();
      reject(
        new WorkspaceToolError(
          'Workspace search unavailable',
          'SEARCH_UNAVAILABLE',
        ),
      );
    });
    child.once('close', (code) => {
      cleanup();
      if (aborted) {
        reject(
          new WorkspaceToolError(
            'Workspace tool execution aborted',
            'EXECUTION_ABORTED',
          ),
        );
        return;
      }
      if (timedOut) {
        reject(
          new WorkspaceToolError(
            'Workspace search timed out',
            'SEARCH_TIMEOUT',
          ),
        );
        return;
      }
      if (!stoppedForLimit && code !== 0 && code !== 1) {
        reject(
          new WorkspaceToolError(
            'Workspace search unavailable',
            'SEARCH_UNAVAILABLE',
          ),
        );
        return;
      }

      const output = Buffer.concat(chunks);
      const paths: string[] = [];
      let start = 0;
      let end = output.indexOf(0, start);
      while (end >= 0 && paths.length <= MAX_SEARCH_CANDIDATES) {
        if (end > start)
          paths.push(output.subarray(start, end).toString('utf8'));
        start = end + 1;
        end = output.indexOf(0, start);
      }
      const exceededCandidateLimit = paths.length > MAX_SEARCH_CANDIDATES;
      if (exceededCandidateLimit) paths.pop();
      resolvePromise({
        paths,
        truncated:
          stoppedForLimit || exceededCandidateLimit || start < output.length,
      });
    });
  });
}

async function searchWorkspace(
  root: string,
  request: WorkspaceSearchTextRequest,
  signal?: AbortSignal,
): Promise<WorkspaceSearchTextResult> {
  const encodedQuery = Buffer.from(request.query);
  if (
    !request.query ||
    request.query.length > 4096 ||
    encodedQuery.length > BRIDGE_WORKSPACE_SEARCH_TEXT_MAX_LENGTH ||
    encodedQuery.toString('utf8') !== request.query ||
    request.query.includes('\0') ||
    request.query.includes('\n') ||
    request.query.includes('\r')
  ) {
    throw new WorkspaceToolError('Invalid workspace search', 'INVALID_REQUEST');
  }
  const maxResults = request.maxResults ?? 50;
  if (
    !Number.isSafeInteger(maxResults) ||
    maxResults < 1 ||
    maxResults > BRIDGE_WORKSPACE_SEARCH_MAX_RESULTS
  ) {
    throw new WorkspaceToolError('Invalid workspace search', 'INVALID_REQUEST');
  }

  const searchPath = request.path ?? '.';
  const target = resolveWorkspacePath(root, searchPath);
  let canonicalTarget: string;
  try {
    canonicalTarget = await realpath(target);
  } catch (error) {
    if (isMissingEntry(error)) {
      throw await classifyMissingWorkspacePath(root, target);
    }
    throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
  }
  if (!isWithinRoot(root, canonicalTarget))
    throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
  const canonicalSearchPath = relative(root, canonicalTarget) || '.';
  const portableCanonicalSearchPath = canonicalSearchPath.split(sep).join('/');
  const normalizedRequestedResultPath = request.path
    ?.split('/')
    .filter((segment) => segment.length > 0 && segment !== '.')
    .join('/');
  const requestedResultPath = normalizedRequestedResultPath || undefined;

  const deadline = Date.now() + SEARCH_TIMEOUT_MS;
  const candidates = await listSearchCandidates(
    root,
    canonicalSearchPath,
    signal,
    deadline,
  );
  const matches: WorkspaceSearchMatch[] = [];
  let truncated = candidates.truncated;
  for (const candidate of candidates.paths) {
    if (signal?.aborted) {
      throw new WorkspaceToolError(
        'Workspace tool execution aborted',
        'EXECUTION_ABORTED',
      );
    }
    if (Date.now() >= deadline) {
      throw new WorkspaceToolError(
        'Workspace search timed out',
        'SEARCH_TIMEOUT',
      );
    }
    const path = candidate.startsWith('./') ? candidate.slice(2) : candidate;
    const resultPath =
      requestedResultPath == null
        ? path
        : portableCanonicalSearchPath === '.'
          ? `${requestedResultPath}/${path}`
          : path === portableCanonicalSearchPath ||
              path.startsWith(`${portableCanonicalSearchPath}/`)
            ? `${requestedResultPath}${path.slice(portableCanonicalSearchPath.length)}`
            : path;
    let content: Buffer;
    try {
      content = await readConfinedFileBuffer(root, path);
    } catch (error) {
      if (
        error instanceof WorkspaceToolError &&
        (error.code === 'INVALID_PATH' ||
          error.code === 'NOT_FOUND' ||
          error.code === 'READ_LIMIT_EXCEEDED')
      ) {
        continue;
      }
      throw error;
    }
    if (signal?.aborted) {
      throw new WorkspaceToolError(
        'Workspace tool execution aborted',
        'EXECUTION_ABORTED',
      );
    }
    if (Date.now() >= deadline) {
      throw new WorkspaceToolError(
        'Workspace search timed out',
        'SEARCH_TIMEOUT',
      );
    }
    const decodedContent = decodeWorkspaceText(content);
    let lineStart = 0;
    let lineNumber = 1;
    while (lineStart <= decodedContent.length) {
      const newline = decodedContent.indexOf('\n', lineStart);
      const lineEnd = newline < 0 ? decodedContent.length : newline;
      const line = decodedContent.slice(
        lineStart,
        lineEnd > lineStart && decodedContent[lineEnd - 1] === '\r'
          ? lineEnd - 1
          : lineEnd,
      );
      const column = line.indexOf(request.query);
      if (column >= 0) {
        if (matches.length === maxResults) {
          truncated = true;
          break;
        }
        const previewStart = Math.min(
          Math.max(
            0,
            column -
              Math.floor(
                (BRIDGE_WORKSPACE_SEARCH_TEXT_MAX_LENGTH -
                  request.query.length) /
                  2,
              ),
          ),
          Math.max(
            0,
            line.length - BRIDGE_WORKSPACE_SEARCH_TEXT_MAX_LENGTH,
          ),
        );
        matches.push({
          path: resultPath,
          line: lineNumber,
          column: column + 1,
          text: sliceWithoutSplittingSurrogates(
            line,
            previewStart,
            BRIDGE_WORKSPACE_SEARCH_TEXT_MAX_LENGTH,
          ),
        });
      }
      if (newline < 0) break;
      lineStart = newline + 1;
      lineNumber += 1;
    }
    if (matches.length === maxResults && truncated) break;
  }

  return {
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    operation: 'search_text',
    workspaceId: request.workspaceId,
    matches,
    truncated,
  };
}

async function listWorkspaceFiles(
  root: string,
  request: WorkspaceListFilesRequest,
  signal?: AbortSignal,
): Promise<WorkspaceListFilesResult> {
  const deadline = Date.now() + LIST_TIMEOUT_MS;
  const maxResults = request.maxResults ?? 100;
  if (
    !Number.isSafeInteger(maxResults) ||
    maxResults < 1 ||
    maxResults > BRIDGE_WORKSPACE_LIST_MAX_RESULTS
  ) {
    throw new WorkspaceToolError(
      'Invalid workspace listing',
      'INVALID_REQUEST',
    );
  }

  const listPath = request.path ?? '.';
  const target = resolveWorkspacePath(root, listPath);
  let canonicalTarget: string;
  try {
    canonicalTarget = await withinListDeadline(
      realpath(target),
      signal,
      deadline,
    );
  } catch (error) {
    if (error instanceof WorkspaceToolError) throw error;
    if (isMissingEntry(error)) {
      throw await withinListDeadline(
        classifyMissingWorkspacePath(root, target),
        signal,
        deadline,
      );
    }
    throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
  }
  if (!isWithinRoot(root, canonicalTarget)) {
    throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
  }
  const canonicalListPath = relative(root, canonicalTarget) || '.';
  const portableCanonicalListPath = canonicalListPath.split(sep).join('/');
  let canonicalTargetIsDirectory = false;
  try {
    canonicalTargetIsDirectory = (
      await withinListDeadline(stat(canonicalTarget), signal, deadline)
    ).isDirectory();
  } catch (error) {
    if (error instanceof WorkspaceToolError) throw error;
    if (isMissingEntry(error)) {
      throw await withinListDeadline(
        classifyMissingWorkspacePath(root, target),
        signal,
        deadline,
      );
    }
    throw new WorkspaceToolError('Invalid workspace path', 'INVALID_PATH');
  }
  const normalizedRequestedResultPath = request.path
    ?.split('/')
    .filter((segment) => segment.length > 0 && segment !== '.')
    .join('/');
  const requestedResultPath = normalizedRequestedResultPath || undefined;
  let afterPath = request.afterPath;

  for (;;) {
    await withinListDeadline(Promise.resolve(), signal, deadline);
    const candidates: Array<{ filesystemPath: string; resultPath: string }> = [];
    let truncated = false;
    let pending: Buffer = Buffer.alloc(0);
    let stoppedForLimit = false;
    await new Promise<void>((resolvePromise, reject) => {
      const args = [
        '--files',
        '--no-config',
        '--no-follow',
        '--no-messages',
        '--sort',
        'path',
        '--null',
      ];
      if (portableCanonicalListPath !== '.') {
        args.push(
          '--glob',
          canonicalTargetIsDirectory
            ? `${portableCanonicalListPath}/**`
            : portableCanonicalListPath,
        );
      }
      args.push('--', '.');
      const child = spawn(
        'rg',
        args,
        { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      let aborted = false;
      let timedOut = false;
      const abort = () => {
        aborted = true;
        child.kill();
      };
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      const timeout = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, Math.max(0, deadline - Date.now()));
      const cleanup = () => {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
      };
      const pathDecoder = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      });
      const consumePath = (rawPath: Buffer) => {
        if (rawPath.length === 0 || stoppedForLimit) return;
        let path: string;
        try {
          path = pathDecoder.decode(rawPath);
        } catch {
          return;
        }
        if (!Buffer.from(path).equals(rawPath)) return;
        if (candidates.length === maxResults + BRIDGE_WORKSPACE_LIST_MAX_RESULTS) {
          truncated = true;
          stoppedForLimit = true;
          child.kill();
          return;
        }
        const portablePath = sep === '\\' ? path.split(sep).join('/') : path;
        const normalizedPath = portablePath.startsWith('./')
          ? portablePath.slice(2)
          : portablePath;
        const resultPath =
          requestedResultPath == null
            ? normalizedPath
            : portableCanonicalListPath === '.'
              ? `${requestedResultPath}/${normalizedPath}`
              : normalizedPath === portableCanonicalListPath ||
                  normalizedPath.startsWith(`${portableCanonicalListPath}/`)
                ? `${requestedResultPath}${normalizedPath.slice(portableCanonicalListPath.length)}`
                : normalizedPath;
        if (!isSafePortableRelativePath(resultPath)) return;
        if (
          afterPath !== undefined &&
          comparePortableRelativePaths(resultPath, afterPath) <= 0
        ) {
          return;
        }
        candidates.push({ filesystemPath: normalizedPath, resultPath });
      };

      child.stdout.on('data', (chunk: Buffer) => {
        pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
        let delimiter = pending.indexOf(0);
        while (delimiter >= 0) {
          consumePath(pending.subarray(0, delimiter));
          pending = pending.subarray(delimiter + 1);
          delimiter = pending.indexOf(0);
        }
      });
      child.once('error', () => {
        cleanup();
        reject(
          new WorkspaceToolError(
            'Workspace listing unavailable',
            'LIST_UNAVAILABLE',
          ),
        );
      });
      child.once('close', (code) => {
        cleanup();
        consumePath(pending);
        if (aborted) {
          reject(
            new WorkspaceToolError(
              'Workspace tool execution aborted',
              'EXECUTION_ABORTED',
            ),
          );
        } else if (timedOut) {
          reject(
            new WorkspaceToolError('Workspace listing timed out', 'LIST_TIMEOUT'),
          );
        } else if (stoppedForLimit || code === 0 || code === 1) {
          resolvePromise();
        } else {
          reject(
            new WorkspaceToolError(
              'Workspace listing unavailable',
              'LIST_UNAVAILABLE',
            ),
          );
        }
      });
    });

    const paths: string[] = [];
    const seenPaths = new Set<string>();
    for (const candidate of candidates) {
      let canonicalPath: string;
      try {
        canonicalPath = await withinListDeadline(
          realpath(resolveWorkspacePath(root, candidate.filesystemPath)),
          signal,
          deadline,
        );
      } catch (error) {
        if (error instanceof WorkspaceToolError) throw error;
        continue;
      }
      if (!isWithinRoot(root, canonicalPath)) {
        continue;
      }
      const reportedPath = resolveWorkspacePath(root, candidate.resultPath);
      try {
        const reportedPathStat = await withinListDeadline(
          lstat(reportedPath),
          signal,
          deadline,
        );
        if (reportedPathStat.isSymbolicLink()) continue;
        const canonicalReportedPath = await withinListDeadline(
          realpath(reportedPath),
          signal,
          deadline,
        );
        if (canonicalReportedPath !== canonicalPath) continue;
      } catch (error) {
        if (error instanceof WorkspaceToolError) throw error;
        continue;
      }
      let regularFile = false;
      try {
        regularFile = (
          await withinListDeadline(stat(canonicalPath), signal, deadline)
        ).isFile();
      } catch (error) {
        if (error instanceof WorkspaceToolError) throw error;
        continue;
      }
      if (!regularFile || seenPaths.has(candidate.resultPath)) continue;
      if (paths.length === maxResults) {
        truncated = true;
        break;
      }
      seenPaths.add(candidate.resultPath);
      paths.push(candidate.resultPath);
    }

    if (truncated && paths.length === 0) {
      // A scan window can consist entirely of vanished files or symlinks.
      // Advance the internal scan cursor, not the public page cursor, and
      // keep the original deadline and per-window candidate limit.
      afterPath = candidates[candidates.length - 1].resultPath;
      continue;
    }

    return {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      operation: 'list_files',
      workspaceId: request.workspaceId,
      paths,
      truncated,
      ...(truncated && paths.length > 0
        ? { nextAfterPath: paths[paths.length - 1] }
        : {}),
    };
  }
}

async function withinListDeadline<T>(
  operation: Promise<T>,
  signal: AbortSignal | undefined,
  deadline: number,
): Promise<T> {
  // The filesystem operation has already started. Observe its rejection even
  // when cancellation or the deadline prevents us from waiting for it.
  void operation.catch(() => undefined);
  if (signal?.aborted) {
    throw new WorkspaceToolError(
      'Workspace tool execution aborted',
      'EXECUTION_ABORTED',
    );
  }
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    throw new WorkspaceToolError('Workspace listing timed out', 'LIST_TIMEOUT');
  }
  return new Promise<T>((resolvePromise, reject) => {
    let settled = false;
    const settle = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      callback();
    };
    const abort = () =>
      settle(() =>
        reject(
          new WorkspaceToolError(
            'Workspace tool execution aborted',
            'EXECUTION_ABORTED',
          ),
        ),
      );
    const timeout = setTimeout(
      () =>
        settle(() =>
          reject(
            new WorkspaceToolError(
              'Workspace listing timed out',
              'LIST_TIMEOUT',
            ),
          ),
        ),
      remainingMs,
    );
    signal?.addEventListener('abort', abort, { once: true });
    operation.then(
      (value) => settle(() => resolvePromise(value)),
      (error: unknown) => settle(() => reject(error)),
    );
  });
}

export class LocalWorkspaceTools implements WorkspaceToolExecutor {
  readonly capabilities: BridgeWorkspaceToolCapabilities;
  readonly mutationFailuresAreAtomic = true as const;
  private repositoryInstructions = false;

  async instructionDescriptors() {
    if (!this.repositoryInstructions) return undefined;
    const entries = await Promise.all([...this.roots].map(async ([id, { root, identity }]) => {
      const snapshot = await withWorkspaceRoot(root, identity, () => readRepositoryInstructions(root));
      return [id, snapshot ? [snapshot.descriptor] : []] as const;
    }));
    return new Map(entries);
  }

  private constructor(
    private readonly roots: ReadonlyMap<string, WorkspaceRoot>,
    operations: BridgeWorkspaceToolCapabilities['operations'],
    workspaces: BridgeWorkspaceDescriptor[],
    writeFileModes?: BridgeWorkspaceToolCapabilities['writeFileModes'],
    editFileModes?: BridgeWorkspaceToolCapabilities['editFileModes'],
    editFileFeatures?: BridgeWorkspaceToolCapabilities['editFileFeatures'],
    listFileFeatures?: BridgeWorkspaceToolCapabilities['listFileFeatures'],
    readFileFeatures?: BridgeWorkspaceToolCapabilities['readFileFeatures'],
    private readonly importer?: WorkspaceFileImporter,
  ) {
    this.capabilities = {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      operations,
      workspaces,
      ...(writeFileModes != null ? { writeFileModes } : {}),
      ...(editFileModes != null ? { editFileModes } : {}),
      ...(editFileFeatures != null ? { editFileFeatures } : {}),
      ...(listFileFeatures != null ? { listFileFeatures } : {}),
      ...(readFileFeatures != null ? { readFileFeatures } : {}),
    };
  }

  static async create(
    options: LocalWorkspaceToolsOptions,
  ): Promise<LocalWorkspaceTools> {
    const roots = new Map<string, WorkspaceRoot>();
    const admit = options.admitRoot;
    for (const workspace of options.workspaces) {
      let canonicalRoot: string;
      let identity = workspace.identity;
      try {
        if (admit !== undefined) {
          if (identity == null) throw new Error();
          const { path, dev, ino } = identity;
          identity = Object.freeze({ path, dev, ino });
        }
        canonicalRoot = await realpath(workspace.root);
        if (identity && !(await matchesWorkspaceRoot(canonicalRoot, identity))) throw new Error();
        await withWorkspaceRoot(canonicalRoot, identity, async () => undefined);
        if (!(await stat(canonicalRoot)).isDirectory()) throw new Error();
        if (
          admit !== undefined &&
          (identity == null ||
            (await admit(identity)) !== true ||
            !(await matchesWorkspaceRoot(canonicalRoot, identity)))
        ) throw new Error();
      } catch {
        throw new WorkspaceToolError(
          'Invalid workspace registration',
          'REGISTRATION_INVALID',
        );
      }
      const writable = workspace.writable === true;
      const importable = writable && options.importer != null;
      const anchorable =
        (identity == null || importable) &&
        (await canAnchorWorkspaceRoot(canonicalRoot, identity));
      roots.set(workspace.id, {
        identity,
        anchored: identity == null && anchorable,
        root: canonicalRoot,
        writable,
        /** Imports land in folders that may not exist yet, so only where parents can be created. */
        imports: importable && anchorable,
      });
    }
    const anyWritable = options.workspaces.some(
      (workspace) => workspace.writable === true,
    );
    const anyImports = [...roots.values()].some((root) => root.imports);
    const mutationsFor = (root: WorkspaceRoot | undefined) => [
      ...(root?.writable ? WRITE_OPERATIONS : []),
      ...(root?.imports ? IMPORT_OPERATIONS : []),
    ];
    const operations: BridgeWorkspaceToolCapabilities['operations'] = [
      ...READ_OPERATIONS,
      ...(anyWritable ? WRITE_OPERATIONS : []),
      ...(anyImports ? IMPORT_OPERATIONS : []),
    ];
    const workspaces: BridgeWorkspaceDescriptor[] = options.workspaces.map(
      (workspace) => ({
        id: workspace.id,
        ...(workspace.name !== undefined ? { name: workspace.name } : {}),
        ...(anyWritable
          ? {
              operations: [
                ...READ_OPERATIONS,
                ...mutationsFor(roots.get(workspace.id)),
              ],
            }
          : {}),
      }),
    );
    const capabilities: BridgeWorkspaceToolCapabilities = {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      operations,
      workspaces,
      ...(anyWritable ? { writeFileModes: ['replace', 'create'] } : {}),
      ...(anyWritable ? { editFileModes: ['single', 'batch'] } : {}),
      ...(anyWritable
        ? { editFileFeatures: [...WORKSPACE_EDIT_FILE_FEATURES] }
        : {}),
      listFileFeatures: ['after_path'],
      readFileFeatures: ['image'],
    };
    if (!isValidBridgeWorkspaceToolCapabilities(capabilities)) {
      throw new WorkspaceToolError(
        'Invalid workspace registration',
        'REGISTRATION_INVALID',
      );
    }
    const tools = new LocalWorkspaceTools(
      roots,
      operations,
      workspaces,
      capabilities.writeFileModes,
      capabilities.editFileModes,
      capabilities.editFileFeatures,
      capabilities.listFileFeatures,
      capabilities.readFileFeatures,
      anyImports ? options.importer : undefined,
    );
    tools.repositoryInstructions = options.repositoryInstructions === true;
    return tools;
  }

  /** Workspaces this host cannot hold by descriptor: their requests check paths by name. */
  get unheldWorkspaces(): string[] {
    return [...this.roots]
      .filter(([, root]) => root.identity == null && !root.anchored)
      .map(([id]) => id);
  }

  async execute(
    request: WorkspaceToolRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceToolResult> {
    const workspace = this.roots.get(request?.workspaceId);
    if (!workspace?.identity) {
      if (!workspace?.anchored) return this.executeBound(request, signal);
      return withAnchoredRoot(workspace.root, () => this.executeBound(request, signal));
    }
    try {
      return await withWorkspaceRoot(workspace.root, workspace.identity, () => this.executeBound(request, signal));
    } catch (error) {
      if (error instanceof WorkspaceRootAccessError) throw new WorkspaceToolError(error.message, 'REGISTRATION_INVALID');
      throw error;
    }
  }

  private async executeBound(
    request: WorkspaceToolRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceToolResult> {
    if (signal?.aborted) {
      throw new WorkspaceToolError(
        'Workspace tool execution aborted',
        'EXECUTION_ABORTED',
      );
    }
    if (!isWorkspaceToolRequest(request)) {
      throw new WorkspaceToolError(
        'Invalid workspace tool request',
        'INVALID_REQUEST',
      );
    }
    const workspace = this.roots.get(request.workspaceId);
    if (!workspace) {
      throw new WorkspaceToolError('Unknown workspace', 'INVALID_REQUEST');
    }
    const { root } = workspace;

    if (request.operation === 'import_file') {
      if (!workspace.writable) {
        throw new WorkspaceToolError(
          'Workspace mutations are disabled by the worker',
          'WRITE_DISABLED',
        );
      }
      const { importer } = this;
      if (importer == null || !workspace.imports) {
        throw new WorkspaceToolError(
          'Workspace file import is not configured on this worker',
          'WRITE_UNAVAILABLE',
        );
      }
      return withAnchoredParentCreation(root, request.path, () =>
        guardGitMetadata(() => importWorkspaceFile(root, request, importer, signal)),
      );
    }

    if (
      request.operation === 'write_file' ||
      request.operation === 'preview_edit' ||
      request.operation === 'edit_file'
    ) {
      if (!workspace.writable) {
        throw new WorkspaceToolError(
          'Workspace mutations are disabled by the worker',
          'WRITE_DISABLED',
        );
      }
      if (signal?.aborted) {
        throw new WorkspaceToolError(
          'Workspace tool execution aborted',
          'EXECUTION_ABORTED',
        );
      }
      await assertOutsideGitMetadata(root, request.path);
      if (request.operation === 'write_file') {
        return withAnchoredParentCreation(root, request.path, () =>
          guardGitMetadata(() => writeWorkspaceFile(root, request, signal)),
        );
      }
      return request.operation === 'preview_edit'
        ? previewWorkspaceEdit(root, request, signal)
        : guardGitMetadata(() => editWorkspaceFile(root, request, signal));
    }

    if (request.operation === 'search_text') {
      return searchWorkspace(root, request, signal);
    }
    if (request.operation === 'list_files') {
      return listWorkspaceFiles(root, request, signal);
    }
    if (request.operation === 'execute_command') {
      throw new WorkspaceToolError(
        'Command execution requires a sandbox runtime executor',
        'COMMAND_DISABLED',
      );
    }

    if (request.operation === 'create_worktree' || request.operation === 'remove_worktree') {
      throw new WorkspaceToolError(
        'Worktree lifecycle requires a linked worktree executor',
        'WRITE_UNAVAILABLE',
      );
    }

    if (request.instructionSha256 !== undefined) {
      const snapshot = this.repositoryInstructions ? await readRepositoryInstructions(root) : undefined;
      if (!snapshot || snapshot.descriptor.path !== request.path || snapshot.descriptor.sha256 !== request.instructionSha256) {
        throw new WorkspaceToolError('Repository instructions changed or are unavailable', 'INVALID_PATH');
      }
      return { protocolVersion: BRIDGE_PROTOCOL_VERSION, operation: 'read_file', workspaceId: request.workspaceId,
        path: request.path, content: snapshot.content, startLine: 1, endLine: snapshot.content.split('\n').length,
        truncated: snapshot.descriptor.truncated };
    }
    if (isWorkspaceReadImageRequest(request)) return readConfinedImage(root, request, signal);
    const startLine = request.startLine ?? 1;
    const maxLines = request.maxLines ?? 200;
    if (
      !Number.isSafeInteger(startLine) ||
      startLine < 1 ||
      !Number.isSafeInteger(maxLines) ||
      maxLines < 1 ||
      maxLines > BRIDGE_WORKSPACE_READ_MAX_LINES
    ) {
      throw new WorkspaceToolError('Invalid workspace read', 'INVALID_REQUEST');
    }
    return readConfinedFile(root, request, signal);
  }
}

/** Composes ordinary workspace tools with an explicitly supplied sandboxed command boundary. */
export class SandboxWorkspaceTools implements WorkspaceToolExecutor {
  readonly capabilities: BridgeWorkspaceToolCapabilities;
  readonly mutationFailuresAreAtomic?: true;
  private readonly commandWorkspaces: ReadonlySet<string>;

  constructor(private readonly options: SandboxWorkspaceToolsOptions) {
    this.mutationFailuresAreAtomic =
      options.workspaceTools.mutationFailuresAreAtomic === true &&
      options.commandSandbox.mutationFailuresAreAtomic === true
        ? true
        : undefined;
    const base = options.workspaceTools.capabilities;
    const registeredIds = new Set(base.workspaces.map(({ id }) => id));
    const commandWorkspaces = new Set(options.commandWorkspaces);
    if (
      commandWorkspaces.size === 0 ||
      commandWorkspaces.size !== options.commandWorkspaces.length ||
      [...commandWorkspaces].some((id) => !registeredIds.has(id))
    ) {
      throw new WorkspaceToolError(
        'Invalid sandbox workspace registration',
        'REGISTRATION_INVALID',
      );
    }
    this.commandWorkspaces = commandWorkspaces;
    this.capabilities = {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      operations: [...new Set([...base.operations, 'execute_command' as const])],
      ...(base.writeFileModes != null
        ? { writeFileModes: base.writeFileModes }
        : {}),
      ...(base.editFileModes != null
        ? { editFileModes: base.editFileModes }
        : {}),
      ...(base.editFileFeatures != null
        ? { editFileFeatures: base.editFileFeatures }
        : {}),
      ...(base.listFileFeatures != null
        ? { listFileFeatures: base.listFileFeatures }
        : {}),
      ...(base.readFileFeatures != null
        ? { readFileFeatures: base.readFileFeatures }
        : {}),
      ...(options.commandFeatures?.length
        ? { commandFeatures: [...options.commandFeatures] }
        : {}),
      ...(options.commandSecrets ? { commandSecrets: { ...options.commandSecrets } } : {}),
      ...(options.commandResultFeatures?.length
        ? { commandResultFeatures: [...options.commandResultFeatures] }
        : {}),
      ...(options.programmaticLanguages?.length
        ? { programmaticLanguages: [...options.programmaticLanguages] }
        : {}),
      workspaces: base.workspaces.map((workspace) => ({
        ...workspace,
        operations: [
          ...(workspace.operations ?? base.operations),
          ...(commandWorkspaces.has(workspace.id)
            ? (['execute_command'] as const)
            : []),
        ],
      })),
    };
    if (!isValidBridgeWorkspaceToolCapabilities(this.capabilities)) {
      throw new WorkspaceToolError(
        'Invalid sandbox workspace registration',
        'REGISTRATION_INVALID',
      );
    }
  }

  async execute(
    request: WorkspaceToolRequest,
    signal?: AbortSignal,
    context?: { deadlineAtMs?: number } & WorkspaceCommandContext,
  ): Promise<WorkspaceToolResult> {
    if (!isWorkspaceToolRequest(request)) {
      throw new WorkspaceToolError(
        'Invalid workspace tool request',
        'INVALID_REQUEST',
      );
    }
    if (request.operation !== 'execute_command') {
      return this.options.workspaceTools.execute(request, signal, context);
    }
    if (request.environmentAction) {
      throw new WorkspaceToolError('Environment action was not resolved by this worker', 'INVALID_REQUEST');
    }
    if (request.detached === true && !this.capabilities.commandFeatures?.includes('detached')) {
      throw new WorkspaceToolError('Detached commands are unavailable in this command sandbox', 'INVALID_REQUEST');
    }
    // The worker opens `secrets` and passes the values beside the request.
    if (request.secrets !== undefined || (context?.secrets?.length && !this.capabilities.commandSecrets)) {
      throw new WorkspaceToolError('Command secrets are unavailable in this command sandbox', 'SECRETS_UNAVAILABLE');
    }
    if (!this.commandWorkspaces.has(request.workspaceId)) {
      throw new WorkspaceToolError(
        'Command execution is disabled for this workspace',
        'COMMAND_DISABLED',
      );
    }
    if (signal?.aborted) {
      throw new WorkspaceToolError(
        'Workspace command execution aborted',
        'EXECUTION_ABORTED',
      );
    }
    let result: unknown;
    try {
      result = await this.options.commandSandbox.execute(request, signal, context);
    } catch (error) {
      if (error instanceof WorkspaceToolError) {
        if (
          this.options.commandSandbox.mutationFailuresAreAtomic === true ||
          error.mutationMayHaveCommitted
        ) {
          throw error;
        }
        throw new WorkspaceToolError(error.message, error.code, true, true, error.commandDiagnostic);
      }
      throw new WorkspaceToolError(
        'Sandboxed command execution unavailable',
        'COMMAND_UNAVAILABLE',
        true,
      );
    }
    if (!isMeasuredWorkspaceToolResult(request, result)) {
      throw new WorkspaceToolError(
        'Sandboxed command returned an invalid result',
        'COMMAND_UNAVAILABLE',
        true,
      );
    }
    return result;
  }
}
