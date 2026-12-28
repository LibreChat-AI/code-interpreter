import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { WorkspaceToolError } from './workspace.js';
import {
  commandFailureDiagnostic,
  commandSetupFailureDiagnostic,
  readCommandFailureDiagnostic,
} from './command-diagnostics.js';
import type { CommandFailureReason, CommandSetupStage } from './command-diagnostics.js';
import { NATIVE_PROGRAMMATIC_COMMAND } from './native-programmatic.js';
import { stopProcessTree } from './process-tree.js';
import { RUNTIME_ARGS } from './runtime-args.js';
import {
    BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS,
    BRIDGE_WORKSPACE_PROGRAMMATIC_MAX_FILES,
    isWorkspaceToolRequest,
    isMeasuredWorkspaceToolResult,
} from './protocol.js';
import type { ChildProcess, ForkOptions } from 'node:child_process';
import type { NativeSrtWorkspaceCommandSandboxOptions } from './native-sandbox.js';
import type { WorkspaceCommandContext, WorkspaceCommandSandbox } from './workspace.js';
import type {
  BridgeWorkspaceProgrammaticRequest,
  WorkspaceExecuteCommandRequest,
  WorkspaceExecuteCommandResult,
} from './protocol.js';

export type NativeProcessSandboxOptions = Omit<
  NativeSrtWorkspaceCommandSandboxOptions,
  'manager' | 'spawnCommand' | 'platform'
> & {
  /** Hardened Code API egress gateway used for execution-scoped files. */
  programmaticFileUpstream?: string;
};

const execFileAsync = promisify(execFile);
const PROGRAMMATIC_STAGING_TIMEOUT_MS = 60_000;
const PROGRAMMATIC_TRANSFER_TIMEOUT_MS = 30_000;
const RPC_SETTLEMENT_SLACK_MS = 5_000;

type RpcTimeoutBudget =
  | number
  | { stagingMs: number; commitMs: number };

async function systemProgrammaticExecutable(
    name: string,
    workspaceRoot: string,
): Promise<string | undefined> {
    // Preflight runs outside SRT. Never execute a workspace-controlled PATH
    // entry (including cwd, node_modules/.bin, or a symlink to another root).
    for (const directory of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/home/linuxbrew/.linuxbrew/bin']) {
        const candidate = join(directory, name);
        try {
            const canonical = await trustedProgrammaticExecutable(candidate, workspaceRoot);
            if (!['/opt/homebrew/', '/usr/local/', '/usr/bin/', '/bin/', '/home/linuxbrew/.linuxbrew/'].some(root => canonical.startsWith(root))) continue;
            return canonical;
        } catch {
            // Continue through the bounded PATH entries.
        }
    }
}

export async function trustedProgrammaticExecutable(candidate: string, workspaceRoot: string): Promise<string> {
    if (!isAbsolute(candidate)) throw new Error('Programmatic executable must be absolute');
    const [canonical, root] = await Promise.all([realpath(candidate), realpath(workspaceRoot)]);
    const path = relative(root, canonical);
    if (path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))) {
        throw new Error('Programmatic executable must be outside the workspace');
    }
    await access(canonical, fsConstants.X_OK);
    return canonical;
}

async function resolveProgrammaticShell(
    options: NativeProcessSandboxOptions,
): Promise<{ shellPath: string; jqPath: string }> {
    const environment = options.environment ?? process.env;
    const shellPath =
        options.shellPath != null
          ? await trustedProgrammaticExecutable(options.shellPath, options.workspaceRoot)
          : await systemProgrammaticExecutable('bash', options.workspaceRoot);
    const jqPath = await systemProgrammaticExecutable('jq', options.workspaceRoot);
    if (!shellPath || !jqPath) {
        throw new WorkspaceToolError(
            'Native programmatic execution requires trusted host installations of Bash 5.2 or newer and jq',
            'COMMAND_UNAVAILABLE',
        );
    }
    try {
        const [{ stdout: bashVersion }] = await Promise.all([
            execFileAsync(shellPath, ['--version'], {
                env: nativeExecutorEnvironment(environment),
                timeout: 5_000,
            }),
            execFileAsync(jqPath, ['--version'], {
                env: nativeExecutorEnvironment(environment),
                timeout: 5_000,
            }),
        ]);
        const match = /version\s+(\d+)\.(\d+)/i.exec(bashVersion);
        if (
            !match ||
            Number(match[1]) < 5 ||
            (Number(match[1]) === 5 && Number(match[2]) < 2)
        ) {
            throw new Error('unsupported Bash version');
        }
    } catch {
        throw new WorkspaceToolError(
            'Native programmatic execution requires trusted host installations of Bash 5.2 or newer and jq',
            'COMMAND_UNAVAILABLE',
        );
    }
    return { shellPath, jqPath };
}

/** Only OS discovery and conventional proxy settings cross into the executor.
 * In particular, never inherit NODE_OPTIONS, bridge identity, or app secrets. */
export function nativeExecutorEnvironment(
  source: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const allowed = new Set([
    'PATH',
    'HOME',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'LOGNAME',
    'USER',
    'SHELL',
    'TERM',
    'COLORTERM',
    'NO_COLOR',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
  ]);
  if (platform === 'win32') {
    for (const name of [
      'USERPROFILE',
      'SYSTEMROOT',
      'WINDIR',
      'COMSPEC',
      'TEMP',
      'TMP',
      'LOCALAPPDATA',
      'APPDATA',
      'PROGRAMDATA',
      'PROGRAMFILES',
      'PROGRAMFILES(X86)',
      'SYSTEMDRIVE',
      'PATHEXT',
      'HOMEDRIVE',
      'HOMEPATH',
    ]) {
      allowed.add(name);
    }
  }
  return Object.fromEntries(
    Object.entries(source).filter(
      ([name, value]) =>
        value != null &&
        allowed.has(platform === 'win32' ? name.toUpperCase() : name),
    ),
  );
}

/** The executor process was lost, refused a send, or stalled past its
 * deadline, as opposed to a failure the executor reported explicitly. */
class NativeExecutorUnavailableError extends WorkspaceToolError {
  constructor(mutation: boolean, reason: CommandFailureReason = 'executor_unavailable') {
        super(
            'Native executor is unavailable',
            'COMMAND_UNAVAILABLE',
            mutation,
            mutation,
            commandFailureDiagnostic('executor_transport', reason),
        );
    this.name = 'NativeExecutorUnavailableError';
  }
}

/**
 * The executor stopped answering at the command deadline, and the worker then proved that
 * the command and every process it started had exited (see `stopProcessTree`). This is an
 * ordinary failed command: what it wrote before stopping stays, and the lane needs no quarantine.
 */
export class NativeExecutorStoppedError extends WorkspaceToolError {
  constructor() {
    super(
      'The command stopped responding at its deadline; the worker killed it and confirmed that every process it started has exited. Changes it made before then remain.',
      'COMMAND_UNAVAILABLE',
      true,
      false,
      commandFailureDiagnostic('executor_transport', 'rpc_timeout'),
    );
    this.name = 'NativeExecutorStoppedError';
  }
}

/** Time to stop a silent executor's process tree before falling back to quarantine. */
const TREE_STOP_BUDGET_MS = 5_000;

/** One persistent, process-isolated SRT manager per workspace. No automatic
 * restart/replay: losing IPC after execution starts is an ambiguous mutation. */
export class NativeProcessWorkspaceCommandSandbox implements WorkspaceCommandSandbox {
  readonly mutationFailuresAreAtomic = true as const;
  private child?: ChildProcess;
  private ready?: Promise<void>;
  private active?: Promise<unknown>;
  private closing?: Promise<void>;
  private failed = false;
  /** The executor reported that every process its commands start stays beneath it. */
  private commandTreeContained = false;
  private terminationTimer?: ReturnType<typeof setTimeout>;
  private programmaticExecutables?: Promise<{
    shellPath: string;
    jqPath: string;
  }>;
  private pending?: {
    id: string;
    resolve(value: unknown): void;
    reject(error: Error): void;
    mutation: boolean;
    commit?(): void;
    /** Its watchdog fired: a late reply no longer decides the outcome. */
    expired?: boolean;
  };

  constructor(
    private readonly options: NativeProcessSandboxOptions,
    private readonly forkExecutor: (
      path: URL,
      args: string[],
      options: ForkOptions,
    ) => ChildProcess = fork,
  ) {}

  /** Overridable only for deterministic watchdog tests. */
  protected scheduleRpcTimeout(
    callback: () => void,
    timeoutMs: number,
  ): ReturnType<typeof setTimeout> {
    return setTimeout(callback, timeoutMs);
  }

  /** Overridable only for deterministic tests. Resolves true only on proof that the tree stopped. */
  protected async stopCommandTree(): Promise<boolean> {
    const child = this.child;
    if (child?.pid == null || child.exitCode !== null || child.signalCode !== null) return false;
    return await stopProcessTree(child.pid, Date.now() + TREE_STOP_BUDGET_MS);
  }

  async prepare(): Promise<void> {
    if (this.failed || this.closing) throw this.unavailable(false);
    if (this.ready) return this.ready;
    this.ready = this.start();
    return this.ready;
  }

  private unavailable(mutation: boolean, reason?: CommandFailureReason): WorkspaceToolError {
    return new NativeExecutorUnavailableError(mutation, reason);
  }

  private async resolveProgrammaticExecutables(): Promise<{
    shellPath: string;
    jqPath: string;
  }> {
    this.programmaticExecutables ??= resolveProgrammaticShell(this.options);
    try {
      return await this.programmaticExecutables;
    } catch (error) {
      // An operator may install or repair this optional dependency while the
      // worker stays online. Keep ordinary execution live and let PTC retry.
      this.programmaticExecutables = undefined;
      throw error;
    }
  }

  private async start(): Promise<void> {
    const child = this.forkExecutor(
      new URL('./native-process-child.js', import.meta.url),
      [],
      {
        execArgv: [...RUNTIME_ARGS],
                env: nativeExecutorEnvironment(
                    this.options.environment ?? process.env,
                ),
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'json',
      },
    );
    this.child = child;
    child.on('message', (raw: unknown) => {
      const message = raw as {
        id?: unknown;
        ok?: unknown;
        result?: unknown;
        mutation?: unknown;
        requiresQuarantine?: unknown;
        code?: unknown;
        errorMessage?: unknown;
        fatal?: unknown;
        phase?: unknown;
        diagnostic?: unknown;
      };
      if (
        !message ||
        typeof message !== 'object' ||
        message.id !== this.pending?.id
      )
        return;
      const pending = this.pending;
      if (!pending || pending.expired) return;
      if (message.phase === 'commit') {
        pending.mutation = true;
        const commit = pending.commit;
        pending.commit = undefined;
        commit?.();
        try {
          child.send({ type: 'commit-ack', id: pending.id }, error => {
            if (!error) return;
            this.failed = true;
            this.terminate();
            pending.reject(this.unavailable(true));
          });
        } catch {
          this.failed = true;
          this.terminate();
          pending.reject(this.unavailable(true));
        }
        return;
      }
      if (message.fatal === true) this.failed = true;
      if (message.ok === true) pending.resolve(message.result);
      else {
        const code =
          message.code === 'INVALID_PATH' ||
          message.code === 'INVALID_REQUEST' ||
          message.code === 'EXECUTION_ABORTED' ||
          message.code === 'REGISTRATION_INVALID'
            ? message.code
            : 'COMMAND_UNAVAILABLE';
        const processTerminationConfirmed =
          code === 'EXECUTION_ABORTED' &&
          message.requiresQuarantine === false;
        const mutationMayHaveCommitted =
          pending.mutation && message.mutation !== false;
        pending.reject(
          new WorkspaceToolError(
            typeof message.errorMessage === 'string' &&
            message.errorMessage.length <= 1024
              ? message.errorMessage
              : 'Native executor request failed',
            code,
            mutationMayHaveCommitted,
            mutationMayHaveCommitted && !processTerminationConfirmed,
            readCommandFailureDiagnostic(message.diagnostic) ?? commandFailureDiagnostic('dispatch', 'executor_rejected'),
          ),
        );
      }
    });
    const lost = () => {
      this.failed = true;
      if (this.pending?.expired) return;
      this.pending?.reject(this.unavailable(this.pending.mutation, 'executor_lost'));
    };
    child.on('error', lost);
    child.on('exit', lost);
    child.on('disconnect', lost);
    const {
      workspaceRoot,
      workspaceIdentity,
      commandPolicy,
      protectedPaths,
      allowedDomains,
      homeDirectory,
      shellPath,
      programmaticFileUpstream,
      linkedWorktree,
      resources,
      commandResources,
    } = this.options;
    const prepared = await this.rpc(
      'prepare',
      {
        options: {
          workspaceRoot,
          workspaceIdentity,
          commandPolicy,
          protectedPaths,
          allowedDomains,
          homeDirectory,
          shellPath,
          programmaticFileUpstream,
          linkedWorktree,
          resources,
          commandResources,
          variables: this.options.maskedEnvironment?.variables,
        },
      },
      30_000,
      false,
        ).catch(error => {
      this.failed = true;
      this.terminate();
      throw error;
    });
    this.commandTreeContained =
      typeof prepared === 'object' && prepared !== null &&
      'commandTreeContained' in prepared && prepared.commandTreeContained === true;
  }

  async execute(
    request: WorkspaceExecuteCommandRequest,
    signal?: AbortSignal,
    context?: WorkspaceCommandContext,
  ): Promise<WorkspaceExecuteCommandResult> {
    if (
      !isWorkspaceToolRequest(request) ||
      request.operation !== 'execute_command'
    ) {
            throw new WorkspaceToolError(
                'Invalid native command',
                'INVALID_REQUEST',
            );
    }
    if (this.active || this.closing || this.failed)
      throw this.unavailable(false);
    const active = this.executeOnce(request, signal, context);
    this.active = active;
    try {
      return await active;
    } finally {
      this.active = undefined;
    }
  }

  async executeProgrammatic(
    workspaceId: string,
    request: BridgeWorkspaceProgrammaticRequest,
    signal?: AbortSignal,
  ): Promise<object> {
    if (this.active || this.closing || this.failed)
      throw this.unavailable(false);
    if (!this.options.programmaticFileUpstream) {
      throw new WorkspaceToolError(
        'Native programmatic file transport is unavailable',
        'COMMAND_UNAVAILABLE',
        false, false,
        commandFailureDiagnostic('programmatic_preflight', 'prerequisite_failed'),
      );
    }
        const active = this.executeProgrammaticOnce(
            request,
            workspaceId,
            signal,
        );
    this.active = active;
    try {
      return await active;
    } finally {
      this.active = undefined;
    }
  }

  private async executeProgrammaticOnce(
    request: BridgeWorkspaceProgrammaticRequest,
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<object> {
    if (signal?.aborted)
            throw new WorkspaceToolError(
                'Programmatic execution aborted',
                'EXECUTION_ABORTED',
            );
    let credentials: Record<string, string> | undefined;
    let wrappedCommand: string | undefined;
    let programmaticExecutables: { shellPath: string; jqPath: string };
    let setupStage: CommandSetupStage = 'sandbox_startup';
    try {
      await this.prepare();
      if (signal?.aborted) throw new Error('aborted');
      setupStage = 'programmatic_preflight';
      programmaticExecutables = await this.resolveProgrammaticExecutables();
      if (signal?.aborted) throw new Error('aborted');
      setupStage = 'credential_resolution';
      credentials = await this.options.maskedEnvironment?.resolve(
        signal,
        this.options.workspaceRoot,
      );
      if (signal?.aborted) throw new Error('aborted');
      setupStage = 'command_wrapping';
      wrappedCommand = this.options.maskedEnvironment?.wrapCommand?.(
        NATIVE_PROGRAMMATIC_COMMAND,
        process.platform,
        credentials ?? {},
      );
      if (signal?.aborted) throw new Error('aborted');
    } catch (error) {
      if (signal?.aborted) {
        throw new WorkspaceToolError(
          'Programmatic execution aborted',
          'EXECUTION_ABORTED',
        );
      }
      const diagnostic = commandSetupFailureDiagnostic(setupStage, error);
      throw error instanceof WorkspaceToolError
        ? new WorkspaceToolError(error.message, error.code, false, false, error.commandDiagnostic ?? diagnostic)
        : new WorkspaceToolError(
            'Native programmatic executor setup failed before dispatch',
            'COMMAND_UNAVAILABLE',
            false, false, diagnostic,
          );
    }
    const result = await this.rpc(
      'programmatic',
      {
        programmaticRequest: request,
        workspaceId,
        credentials,
        wrappedCommand,
        programmaticShellPath: programmaticExecutables.shellPath,
        programmaticJqPath: programmaticExecutables.jqPath,
      },
      this.programmaticWatchdogBudget(request),
      false,
      signal,
    );
    if (signal?.aborted) {
      throw new WorkspaceToolError(
        'Programmatic execution aborted',
        'EXECUTION_ABORTED',
        true,
      );
    }
    if (typeof result !== 'object' || result === null) {
      this.failed = true;
      this.terminate();
      throw this.unavailable(true);
    }
    return result;
  }

  private programmaticWatchdogBudget(
    request: BridgeWorkspaceProgrammaticRequest,
  ): Exclude<RpcTimeoutBudget, number> {
    const runTimeoutMs = Math.min(
      request.body.run_timeout ?? BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS,
      BRIDGE_WORKSPACE_COMMAND_MAX_TIMEOUT_MS,
    );
    const transferTimeoutMs =
      request.body.transfer_timeout_ms ?? PROGRAMMATIC_TRANSFER_TIMEOUT_MS;
    const inputBatches = Math.ceil(
      request.body.files.filter(file => 'id' in file).length / 4,
    );
    const outputBatches = Math.ceil(
      (request.body.max_output_files ??
        BRIDGE_WORKSPACE_PROGRAMMATIC_MAX_FILES) / 4,
    );
    return {
      stagingMs:
        PROGRAMMATIC_STAGING_TIMEOUT_MS +
        inputBatches * transferTimeoutMs +
        ((request.body.replay_tool_count ?? 0) > 0 ? runTimeoutMs : 0) +
        RPC_SETTLEMENT_SLACK_MS,
      commitMs:
        runTimeoutMs +
        outputBatches * transferTimeoutMs +
        RPC_SETTLEMENT_SLACK_MS,
    };
  }

  private async executeOnce(
    request: WorkspaceExecuteCommandRequest,
    signal?: AbortSignal,
    { commandDeadlineAtMs, secrets }: WorkspaceCommandContext = {},
  ): Promise<WorkspaceExecuteCommandResult> {
    if (signal?.aborted)
            throw new WorkspaceToolError(
                'Command aborted',
                'EXECUTION_ABORTED',
            );
    let credentials: Record<string, string> | undefined;
    let wrappedCommand: string | undefined;
    let setupStage: CommandSetupStage = 'sandbox_startup';
    try {
      await this.prepare();
      if (signal?.aborted) throw new Error('aborted');
      const cwd = resolve(this.options.workspaceRoot, request.cwd ?? '.');
      setupStage = 'credential_resolution';
      credentials = await this.options.maskedEnvironment?.resolve(signal, cwd);
      if (signal?.aborted) throw new Error('aborted');
      setupStage = 'command_wrapping';
      wrappedCommand = this.options.maskedEnvironment?.wrapCommand?.(
        request.command,
        process.platform,
        credentials ?? {},
      );
      if (signal?.aborted) throw new Error('aborted');
    } catch (error) {
      // No execute RPC has been sent: setup, token refresh and wrapping cannot
      // have mutated the workspace. Do not quarantine it for setup failures.
      if (signal?.aborted)
                throw new WorkspaceToolError(
                    'Command aborted',
                    'EXECUTION_ABORTED',
                );
      const diagnostic = commandSetupFailureDiagnostic(setupStage, error);
      throw error instanceof WorkspaceToolError
        ? new WorkspaceToolError(error.message, error.code, false, false, error.commandDiagnostic ?? diagnostic)
        : new WorkspaceToolError(
            'Native executor setup failed before dispatch',
            'COMMAND_UNAVAILABLE',
            false, false, diagnostic,
          );
    }
    const remaining = commandDeadlineAtMs == null ? Infinity : commandDeadlineAtMs - Date.now();
    if (remaining < 1) throw new WorkspaceToolError('Command deadline elapsed before dispatch', 'COMMAND_TIMEOUT');
    const result = await this.rpc(
      'execute',
      { request, credentials, wrappedCommand, commandDeadlineAtMs, secrets },
      Math.min(request.timeoutMs ?? 30_000, remaining) + 5_000,
      true,
      signal,
    );
    if (signal?.aborted) {
      throw new WorkspaceToolError(
        'Command aborted',
        'EXECUTION_ABORTED',
        true,
      );
    }
    if (!isMeasuredWorkspaceToolResult(request, result)) {
      this.failed = true;
      this.terminate();
      throw this.unavailable(true);
    }
    return result as WorkspaceExecuteCommandResult;
  }

  private async rpc(
    type: string,
    payload: object,
    timeout: RpcTimeoutBudget,
    mutation: boolean,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.pending || !this.child?.connected || this.failed)
      throw this.unavailable(false);
    const id = randomUUID();
    const child = this.child;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
      try {
        if (child.connected)
          child.send({ type: 'cancel', id }, () => undefined);
      } catch {
        this.failed = true;
        this.terminate();
      }
    };
    try {
      return await new Promise((resolve, reject) => {
        const schedule = (timeoutMs: number): void => {
          if (timer) clearTimeout(timer);
          timer = this.scheduleRpcTimeout(() => {
            this.failed = true;
            const pending = this.pending;
            const expire = (): void => {
              reject(this.unavailable(pending?.mutation ?? mutation, 'rpc_timeout'));
              this.terminate();
            };
            if (type !== 'execute' || !this.commandTreeContained || !pending) return expire();
            // A silent executor leaves the command's outcome unknown unless its whole tree is proven stopped.
            pending.expired = true;
            void this.stopCommandTree().then((stopped) => {
              if (!stopped) return expire();
              reject(new NativeExecutorStoppedError());
              this.terminate();
            }, expire);
          }, timeoutMs);
        };
        this.pending = {
          id,
          resolve,
          reject,
          mutation,
          ...(typeof timeout === 'number'
            ? {}
            : { commit: () => schedule(timeout.commitMs) }),
        };
        schedule(typeof timeout === 'number' ? timeout : timeout.stagingMs);
        signal?.addEventListener('abort', abort, { once: true });
        const sendFailed = () => {
          this.failed = true;
          reject(this.unavailable(mutation, 'send_failed'));
          this.terminate();
        };
        try {
                    child.send({ type, id, ...payload }, error => {
            if (error) sendFailed();
          });
        } catch {
          sendFailed();
        }
        if (signal?.aborted) abort();
      });
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      this.pending = undefined;
    }
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = this.stop();
    return this.closing;
  }

  /** An executor that exits, disconnects, or stalls while closing is
   * terminated in `finally` regardless, and the active command has already
   * drained, so only a failure the executor reports explicitly is surfaced. */
  private async stop(): Promise<void> {
    await this.active?.catch(() => undefined);
    await this.ready?.catch(() => undefined);
    try {
      if (this.child?.connected && !this.failed)
                await this.rpc('close', {}, 10_000, false).catch(
                    (error: unknown) => {
                        if (!(error instanceof NativeExecutorUnavailableError))
                            throw error;
                    },
                );
    } finally {
      this.failed = true;
      this.terminate();
    }
  }

  private terminate(): void {
    const child = this.child;
    if (!child || this.terminationTimer) return;
    // Give SRT time to abort/reap its command, then bound executor shutdown.
    this.terminationTimer = setTimeout(() => child.kill('SIGKILL'), 6000);
    this.terminationTimer.unref();
    child.once('exit', () => clearTimeout(this.terminationTimer));
    // A connected executor leaves SIGTERM to its parent; disconnecting starts its shutdown.
    if (child.connected) child.disconnect();
    child.kill('SIGTERM');
  }
}
