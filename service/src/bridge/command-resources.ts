import { isWorkspaceCommandResources } from '../../../packages/code/src/protocol';
import type { WorkspaceCommandResources } from '../../../packages/code/src/protocol';

export type CommandResourcesDropReason = 'disabled' | 'not_advertised' | 'not_a_command' | 'invalid';

/**
 * A caller lists the optional command result fields it accepts here, comma separated. LibreChat
 * validates command results against a closed key set, so `resources` is returned only to a
 * caller that names it; an older caller receives the result it has always received.
 */
export const WORKSPACE_RESULT_FEATURES_HEADER = 'X-LibreChat-Workspace-Result-Features';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether a settlement carries a `resources` key at all. A worker sends it beside the result,
 * never inside it, so a replica that predates the field stores it and validates the result as
 * it always has.
 */
export function hasCommandResources(settlement: unknown): boolean {
  return isRecord(settlement) && 'resources' in settlement;
}

/** The valid `resources` of a settlement, whichever replica stored it. */
export function readCommandResources(settlement: unknown): WorkspaceCommandResources | undefined {
  return isRecord(settlement) && isWorkspaceCommandResources(settlement.resources) ? settlement.resources : undefined;
}

export function withoutCommandResources<T>(settlement: T): T {
  if (!hasCommandResources(settlement)) return settlement;
  const { resources: _resources, ...rest } = settlement as T & { resources?: unknown };
  return rest as T;
}

export function callerAcceptsCommandResources(header: string | undefined): boolean {
  return header?.split(',').some((feature) => feature.trim().toLowerCase() === 'resources') === true;
}

/** The result a caller receives: it carries the settlement's resources only for a caller that accepts them. */
export function resultForCaller<T extends object>(
  result: T,
  resources: WorkspaceCommandResources | undefined,
  accepted: boolean,
): T {
  return accepted && resources !== undefined ? { ...result, resources } : result;
}

/**
 * Why the `resources` on a settlement are dropped, if they are. They are kept, unchanged, only
 * on a fulfilled execute_command whose worker advertised `resources`, when the deployment has
 * not opted out and the value holds nothing but the known figures. Anything else is dropped; the
 * settlement itself is never refused over it. The reason is a fixed label, never the value.
 */
export function commandResourcesDropReason(args: {
  resources: unknown;
  command: boolean;
  enabled: boolean;
  advertised: boolean;
}): CommandResourcesDropReason | undefined {
  if (!args.command) return 'not_a_command';
  if (!args.enabled) return 'disabled';
  if (!args.advertised) return 'not_advertised';
  return isWorkspaceCommandResources(args.resources) ? undefined : 'invalid';
}

/** Flat log and span attributes for what a command used. */
export function commandResourceAttributes(settlement: unknown): Record<string, number | boolean> {
  const resources = readCommandResources(settlement);
  if (resources === undefined) return {};
  return {
    ...(resources.durationMs !== undefined ? { 'codeapi.command.duration_ms': resources.durationMs } : {}),
    ...(resources.cpuMs !== undefined ? { 'codeapi.command.cpu_ms': resources.cpuMs } : {}),
    ...(resources.peakMemoryBytes !== undefined ? { 'codeapi.command.peak_memory_bytes': resources.peakMemoryBytes } : {}),
    ...(resources.oomKilled !== undefined ? { 'codeapi.command.oom_killed': resources.oomKilled } : {}),
  };
}
