import { afterEach, describe, expect, test } from 'bun:test';
import RedisMock from 'ioredis-mock';

import type Redis from 'ioredis';

import { BRIDGE_PROTOCOL_VERSION } from '../../../packages/code/src/protocol';
import {
  callerAcceptsCommandResources,
  commandResourceAttributes,
  commandResourcesDropReason,
  hasCommandResources,
  readCommandResources,
  resultForCaller,
  withoutCommandResources,
} from './command-resources';
import { RedisBridgeStore } from './store';

const redis = new RedisMock() as unknown as Redis;
const incarnationId = 'incarnation-00000001';
const resources = { durationMs: 1840, cpuMs: 1210, peakMemoryBytes: 3_328_599_654, oomKilled: true };

afterEach(async () => {
  await redis.flushall();
});

type Feature = 'lane_git' | 'resources';

function capabilities(features: Feature[]) {
  return {
    statefulWorkspace: true,
    sandboxProfile: 'nsjail',
    runtimes: ['bash'],
    workspaceTools: {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      operations: ['read_file' as const, 'execute_command' as const],
      workspaces: [{ id: 'primary' }],
      ...(features.length > 0 ? { commandResultFeatures: features } : {}),
    },
  };
}

const request = {
  protocolVersion: BRIDGE_PROTOCOL_VERSION,
  operation: 'execute_command' as const,
  workspaceId: 'primary',
  command: 'make test',
};

function commandResult(extra: Record<string, unknown> = {}) {
  return {
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    operation: 'execute_command' as const,
    workspaceId: 'primary',
    exitCode: 137,
    stdout: '',
    stderr: '',
    truncated: false,
    timedOut: false,
    ...extra,
  };
}

/** The result a caller received, whatever operation the settlement type allows. */
function resultOf(settlement: unknown): Record<string, unknown> {
  return (settlement as { result: Record<string, unknown> }).result;
}

function store(options: { resources?: boolean; laneGit?: boolean } = {}): RedisBridgeStore {
  return new RedisBridgeStore(
    redis, undefined, undefined, 1, options.laneGit ?? false,
    undefined, undefined, undefined, undefined, undefined, options.resources ?? true,
  );
}

/**
 * Registers a worker, settles one command with `sent` beside its result, and returns what the
 * dispatching replica receives.
 */
async function run(opts: { enabled?: boolean; advertise: Feature[]; sent?: unknown; workerResult?: Record<string, unknown> }) {
  const bridge = store({ resources: opts.enabled });
  await bridge.register({
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    workerId: 'measured-worker',
    incarnationId,
    capabilities: capabilities(opts.advertise),
  });
  const completion = bridge.dispatchWorkspaceTool({
    workerId: 'measured-worker',
    tenantId: 'tenant-1',
    request,
    deadlineAtMs: Date.now() + 5_000,
    signal: new AbortController().signal,
  });
  const assignment = await bridge.lease('measured-worker', incarnationId, 1_000);
  await bridge.settle('measured-worker', assignment?.assignmentId ?? '', {
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    generation: assignment?.generation ?? 0,
    leaseToken: assignment?.leaseToken ?? '',
    incarnationId,
    status: 'fulfilled',
    result: (opts.workerResult ?? commandResult()) as never,
    ...('sent' in opts ? { resources: opts.sent as never } : {}),
  });
  // Read the durable copy before the dispatcher cleans it up; it must exist, or the
  // "not stored" assertions below would pass vacuously.
  const stored = await redis.get(`codeapi:bridge:v1:assignment:${assignment?.assignmentId}:settlement`);
  expect(stored).not.toBeNull();
  const settlement = await completion;
  return { settlement, stored: stored as string };
}

describe('resources on command settlements', () => {
  test('the feature is on unless the deployment opts out', () => {
    expect(new RedisBridgeStore(redis).commandResourcesEnabled).toBe(true);
    expect(store({ resources: false }).commandResourcesEnabled).toBe(false);
  });

  for (const value of [resources, { durationMs: 12 }, { durationMs: 0, oomKilled: false }, {}]) {
    test(`valid resources ${JSON.stringify(value)} from an advertising worker are kept beside an unchanged result`, async () => {
      const { settlement } = await run({ advertise: ['resources'], sent: value });
      expect(settlement.status).toBe('fulfilled');
      expect(readCommandResources(settlement)).toEqual(value);
      expect(resultOf(settlement)).toEqual(commandResult());
    });
  }

  const invalid: Array<[string, unknown]> = [
    ['a negative duration', { durationMs: -1 }],
    ['a fractional figure', { cpuMs: 1.5 }],
    ['a figure sent as text', { peakMemoryBytes: '3 GB' }],
    ['a flag that is not a boolean', { oomKilled: 'yes' }],
    ['a field this Code API does not know', { durationMs: 5, hostname: 'build-box' }],
    ['a null', null],
    ['an array', [1, 2]],
  ];
  for (const [name, value] of invalid) {
    test(`resources with ${name} are dropped and the command still completes`, async () => {
      const { settlement, stored } = await run({ advertise: ['resources'], sent: value });
      expect(settlement.status).toBe('fulfilled');
      expect(hasCommandResources(settlement)).toBe(false);
      expect(resultOf(settlement)).toEqual(commandResult());
      expect(stored).not.toContain('resources');
    });
  }

  test('resources from a worker that did not advertise them are stripped', async () => {
    const { settlement, stored } = await run({ advertise: [], sent: resources });
    expect(settlement.status).toBe('fulfilled');
    expect(hasCommandResources(settlement)).toBe(false);
    expect(stored).not.toContain('resources');
  });

  test('resources are stripped when the deployment opted out, even from an advertising worker', async () => {
    const { settlement, stored } = await run({ enabled: false, advertise: ['resources'], sent: resources });
    expect(settlement.status).toBe('fulfilled');
    expect(hasCommandResources(settlement)).toBe(false);
    expect(stored).not.toContain('resources');
  });

  test('resources inside the result are refused as an invalid result, as a replica that predates them refuses them', async () => {
    const bridge = store();
    await bridge.register({
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      workerId: 'measured-worker',
      incarnationId,
      capabilities: capabilities(['resources']),
    });
    const completion = bridge.dispatchWorkspaceTool({
      workerId: 'measured-worker',
      tenantId: 'tenant-1',
      request,
      deadlineAtMs: Date.now() + 5_000,
      signal: new AbortController().signal,
    });
    const refused = completion.then(() => undefined, (error: unknown) => error);
    const assignment = await bridge.lease('measured-worker', incarnationId, 1_000);
    await bridge.settle('measured-worker', assignment?.assignmentId ?? '', {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      generation: assignment?.generation ?? 0,
      leaseToken: assignment?.leaseToken ?? '',
      incarnationId,
      status: 'fulfilled',
      result: commandResult({ resources }) as never,
    });
    expect(await refused).toMatchObject({ code: 'RESULT_INVALID' });
  });

  test('an old worker without the field still registers and runs commands, with the setting on or off', async () => {
    for (const enabled of [true, false]) {
      for (const advertise of [[], ['lane_git']] as Feature[][]) {
        const { settlement } = await run({ enabled, advertise });
        expect(settlement.status).toBe('fulfilled');
        expect(resultOf(settlement)).toEqual(commandResult());
        expect(hasCommandResources(settlement)).toBe(false);
        await redis.flushall();
      }
    }
  });

  test('the reason a value is dropped is a fixed label, in a fixed order', () => {
    const all = { resources, command: true, enabled: true, advertised: true };
    expect(commandResourcesDropReason(all)).toBeUndefined();
    expect(commandResourcesDropReason({ ...all, resources: { durationMs: 5, note: 'private' } })).toBe('invalid');
    expect(commandResourcesDropReason({ ...all, advertised: false })).toBe('not_advertised');
    expect(commandResourcesDropReason({ ...all, enabled: false, advertised: false })).toBe('disabled');
    expect(commandResourcesDropReason({ ...all, command: false, enabled: false })).toBe('not_a_command');
  });

  test('resources on anything but a fulfilled command are dropped', async () => {
    const bridge = store();
    await bridge.register({
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      workerId: 'measured-worker',
      incarnationId,
      capabilities: capabilities(['resources']),
    });
    const read = { protocolVersion: BRIDGE_PROTOCOL_VERSION, operation: 'read_file' as const, workspaceId: 'primary', path: 'a.txt' };
    const completion = bridge.dispatchWorkspaceTool({
      workerId: 'measured-worker',
      tenantId: 'tenant-1',
      request: read,
      deadlineAtMs: Date.now() + 5_000,
      signal: new AbortController().signal,
    });
    const assignment = await bridge.lease('measured-worker', incarnationId, 1_000);
    await bridge.settle('measured-worker', assignment?.assignmentId ?? '', {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      generation: assignment?.generation ?? 0,
      leaseToken: assignment?.leaseToken ?? '',
      incarnationId,
      status: 'fulfilled',
      result: { ...read, content: '', startLine: 1, endLine: 1, truncated: false } as never,
      resources: resources as never,
    });
    expect(hasCommandResources(await completion)).toBe(false);
  });
});

describe('retried settlements across replicas that disagree on a setting', () => {
  // A replica commits a settlement and its response is lost; the worker retries the same body
  // against another replica mid-rollout. The retry must be recognized as the same settlement.
  const settings = [
    { resources: true, laneGit: true },
    { resources: true, laneGit: false },
    { resources: false, laneGit: true },
    { resources: false, laneGit: false },
  ];
  const head = 'a'.repeat(40);
  for (const first of settings) {
    for (const second of settings) {
      test(`commit on ${JSON.stringify(first)}, retry on ${JSON.stringify(second)}`, async () => {
        const a = store(first);
        const b = store(second);
        await a.register({
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          workerId: 'measured-worker',
          incarnationId,
          capabilities: capabilities(['lane_git', 'resources']),
        });
        const completion = a.dispatchWorkspaceTool({
          workerId: 'measured-worker',
          tenantId: 'tenant-1',
          request,
          deadlineAtMs: Date.now() + 5_000,
          signal: new AbortController().signal,
        });
        completion.catch(() => undefined);
        const assignment = await a.lease('measured-worker', incarnationId, 1_000);
        const settlement = {
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          generation: assignment?.generation ?? 0,
          leaseToken: assignment?.leaseToken ?? '',
          incarnationId,
          status: 'fulfilled' as const,
          result: commandResult({ laneGit: { branch: 'main', head } }) as never,
          resources,
        };
        await a.settle('measured-worker', assignment?.assignmentId ?? '', settlement);
        await expect(b.settle('measured-worker', assignment?.assignmentId ?? '', settlement)).resolves.toBeUndefined();
        const delivered = await completion;
        expect(hasCommandResources(delivered)).toBe(first.resources);
        expect('laneGit' in resultOf(delivered)).toBe(first.laneGit);
      });
    }
  }

  test('a retry that differs in anything else is still refused', async () => {
    const bridge = store();
    await bridge.register({
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      workerId: 'measured-worker',
      incarnationId,
      capabilities: capabilities(['resources']),
    });
    const completion = bridge.dispatchWorkspaceTool({
      workerId: 'measured-worker',
      tenantId: 'tenant-1',
      request,
      deadlineAtMs: Date.now() + 5_000,
      signal: new AbortController().signal,
    });
    completion.catch(() => undefined);
    const assignment = await bridge.lease('measured-worker', incarnationId, 1_000);
    const settlement = (result: Record<string, unknown>, sent: Record<string, unknown>) => ({
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      generation: assignment?.generation ?? 0,
      leaseToken: assignment?.leaseToken ?? '',
      incarnationId,
      status: 'fulfilled' as const,
      result: result as never,
      resources: sent,
    });
    await bridge.settle('measured-worker', assignment?.assignmentId ?? '', settlement(commandResult(), resources));
    await expect(
      bridge.settle('measured-worker', assignment?.assignmentId ?? '', settlement(commandResult({ stdout: 'changed' }), resources)),
    ).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
    await expect(
      bridge.settle('measured-worker', assignment?.assignmentId ?? '', settlement(commandResult(), { ...resources, durationMs: 1 })),
    ).rejects.toMatchObject({ code: 'ASSIGNMENT_FENCED' });
    await completion;
  });
});

describe('what a caller receives', () => {
  test('a caller accepts resources only by naming them in the header', () => {
    for (const header of ['resources', 'Resources', ' lane_git , resources ', 'resources,future']) {
      expect(callerAcceptsCommandResources(header)).toBe(true);
    }
    for (const header of [undefined, '', 'lane_git', 'resource', 'resources-v2', 'true']) {
      expect(callerAcceptsCommandResources(header)).toBe(false);
    }
  });

  const settled = (sent?: unknown) => ({ status: 'fulfilled', result: commandResult(), ...(sent === undefined ? {} : { resources: sent }) });

  test('removing resources leaves every other field and a settlement without them alone', () => {
    const plain = settled();
    expect(withoutCommandResources(plain)).toBe(plain);
    expect(withoutCommandResources(settled(resources))).toEqual(plain);
    expect(withoutCommandResources(undefined)).toBeUndefined();
  });

  test('the result carries resources only for a caller that accepts them', () => {
    const result = commandResult();
    expect(resultForCaller(result, resources, true)).toEqual({ ...result, resources } as typeof result);
    expect(resultForCaller(result, resources, false)).toBe(result);
    expect(resultForCaller(result, undefined, true)).toBe(result);
  });

  test('only valid resources are read, whichever replica stored the settlement, and logged as flat attributes', () => {
    expect(readCommandResources(settled(resources))).toEqual(resources);
    expect(readCommandResources(settled({ durationMs: 'long' }))).toBeUndefined();
    expect(readCommandResources(settled({ durationMs: 5, note: 'private' }))).toBeUndefined();
    expect(readCommandResources(settled())).toBeUndefined();
    expect(readCommandResources(undefined)).toBeUndefined();
    expect(commandResourceAttributes(settled(resources))).toEqual({
      'codeapi.command.duration_ms': 1840,
      'codeapi.command.cpu_ms': 1210,
      'codeapi.command.peak_memory_bytes': 3_328_599_654,
      'codeapi.command.oom_killed': true,
    });
    expect(commandResourceAttributes(settled({ durationMs: 9, oomKilled: false }))).toEqual({
      'codeapi.command.duration_ms': 9,
      'codeapi.command.oom_killed': false,
    });
    expect(commandResourceAttributes(settled())).toEqual({});
  });
});
