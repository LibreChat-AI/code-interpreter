import { isWorkspaceCommandResources } from '../../../packages/code/src/protocol';
import type { WorkspaceCommandResources } from '../../../packages/code/src/protocol';

export type CommandResourcesDropReason = 'disabled' | 'not_advertised' | 'invalid';

/**
 * A caller lists the optional command result fields it accepts here, comma separated. LibreChat
 * validates command results against a closed key set, so `resources` is returned only to a
 * caller that names it; an older caller receives the result it has always received.
 */
export const WORKSPACE_RESULT_FEATURES_HEADER = 'X-LibreChat-Workspace-Result-Features';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a fulfilled command result carries a `resources` key at all. */
export function hasCommandResources(result: unknown): boolean {
  return isRecord(result) && 'resources' in result;
}

/** The valid `resources` of a result, for logs and spans. */
export function readCommandResources(result: unknown): WorkspaceCommandResources | undefined {
  return isRecord(result) && isWorkspaceCommandResources(result.resources) ? result.resources : undefined;
}

export function withoutCommandResources<T>(result: T): T {
  if (!hasCommandResources(result)) return result;
  const { resources: _resources, ...rest } = result as T & { resources?: unknown };
  return rest as T;
}

export function callerAcceptsCommandResources(header: string | undefined): boolean {
  return header?.split(',').some((feature) => feature.trim().toLowerCase() === 'resources') === true;
}

/**
 * Decide what happens to the `resources` on an execute_command result. They are kept,
 * unchanged, only when the deployment has not opted out, the worker advertised `resources`,
 * and the value holds nothing but the known figures. Anything else is dropped; the command
 * result itself is never failed over it. The reason is a fixed label, never the value.
 */
export function commandResourcesPolicy(args: {
  result: Record<string, unknown>;
  enabled: boolean;
  advertised: boolean;
}): { result: Record<string, unknown>; dropped?: CommandResourcesDropReason } {
  const reason: CommandResourcesDropReason | undefined = !args.enabled
    ? 'disabled'
    : !args.advertised
      ? 'not_advertised'
      : isWorkspaceCommandResources(args.result.resources)
        ? undefined
        : 'invalid';
  if (reason === undefined) return { result: args.result };
  return { result: withoutCommandResources(args.result), dropped: reason };
}

/** Flat log and span attributes for what a command used. */
export function commandResourceAttributes(result: unknown): Record<string, number | boolean> {
  const resources = readCommandResources(result);
  if (resources === undefined) return {};
  return {
    ...(resources.durationMs !== undefined ? { 'codeapi.command.duration_ms': resources.durationMs } : {}),
    ...(resources.cpuMs !== undefined ? { 'codeapi.command.cpu_ms': resources.cpuMs } : {}),
    ...(resources.peakMemoryBytes !== undefined ? { 'codeapi.command.peak_memory_bytes': resources.peakMemoryBytes } : {}),
    ...(resources.oomKilled !== undefined ? { 'codeapi.command.oom_killed': resources.oomKilled } : {}),
  };
}
