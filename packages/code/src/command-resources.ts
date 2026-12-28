import { existsSync, readFileSync, readdirSync } from 'node:fs';
import type { WorkspaceCommandResources } from './protocol.js';

/** Delays before the first samples, so a command of a second or two is still seen. */
const EARLY_SAMPLE_DELAYS_MS = [100, 200, 400, 800];
const STEADY_SAMPLE_DELAY_MS = 1000;
/** A sample is never followed by another sooner than this many times its own cost. */
const SAMPLE_COST_FACTOR = 50;
const MAX_SAMPLED_PROCESSES = 512;
const MAX_SAMPLED_THREADS = 4096;
/** `USER_HZ`, the unit of the CPU fields in `/proc/<pid>/stat`, is 100 on every Linux ABI Node runs on. */
const CLOCK_TICK_MS = 10;
/** A shell reports a child killed by SIGKILL as 128 + 9. */
const SIGKILL_EXIT_CODE = 137;

export interface CommandOutcome {
  exitCode: number | null;
  signal?: string | null;
  timedOut: boolean;
}

export interface CommandResourceMeter {
  /** Stops sampling and reports what was measured. */
  finish(outcome: CommandOutcome): WorkspaceCommandResources;
  /** Stops sampling for a command that produces no result. */
  stop(): void;
}

export interface CommandResourceMeterOptions {
  platform?: NodeJS.Platform;
  /** Mounted procfs. */
  procRoot?: string;
  /** Monotonic milliseconds. */
  now?: () => number;
}

interface TreeSample {
  cpuTicks: number;
  residentKb: number;
}

function read(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** Kernel OOM kills on this host since boot, global and memory-cgroup alike. Linux 4.13 and later. */
export function readOomKills(procRoot = '/proc'): number | undefined {
  const match = /^oom_kill (\d+)$/m.exec(read(`${procRoot}/vmstat`) ?? '');
  return match ? Number(match[1]) : undefined;
}

function threadIds(procRoot: string, pid: number, threads: number): string[] {
  if (threads <= 1) return [String(pid)];
  try {
    return readdirSync(`${procRoot}/${pid}/task`);
  } catch {
    return [];
  }
}

/**
 * One pass over the process tree rooted at `rootPid`: resident memory, and CPU time of every
 * live process together with the children it has already reaped. Children are listed per
 * thread, and the walk crosses PID namespaces because it reads the host's procfs. Returns
 * undefined once the root is gone.
 */
function sampleTree(procRoot: string, rootPid: number): TreeSample | undefined {
  const sample: TreeSample = { cpuTicks: 0, residentKb: 0 };
  const queue = [rootPid];
  const seen = new Set(queue);
  let threadsRead = 0;
  for (let index = 0; index < queue.length && index < MAX_SAMPLED_PROCESSES; index++) {
    const pid = queue[index];
    const stat = read(`${procRoot}/${pid}/stat`);
    if (stat === undefined) {
      if (pid === rootPid) return undefined;
      continue;
    }
    // The command name is parenthesised and may itself contain spaces and parentheses.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    sample.cpuTicks += Number(fields[11]) + Number(fields[12]) + Number(fields[13]) + Number(fields[14]);
    const resident = /^VmRSS:\s+(\d+) kB$/m.exec(read(`${procRoot}/${pid}/status`) ?? '');
    if (resident) sample.residentKb += Number(resident[1]);
    for (const tid of threadIds(procRoot, pid, Number(fields[17]))) {
      if (++threadsRead > MAX_SAMPLED_THREADS) break;
      for (const child of (read(`${procRoot}/${pid}/task/${tid}/children`) ?? '').split(' ')) {
        const childPid = Number(child);
        if (child === '' || !Number.isSafeInteger(childPid) || seen.has(childPid)) continue;
        seen.add(childPid);
        queue.push(childPid);
      }
    }
  }
  return Number.isFinite(sample.cpuTicks) ? sample : undefined;
}

/**
 * Whether this worker measures commands and offers `resources` on their results. On unless the
 * machine owner opts out with `--no-command-resources` or `LIBRECHAT_CODE_COMMAND_RESOURCES=false`;
 * any other value of that variable fails startup rather than silently choosing either way.
 */
export function commandResourcesEnabled(input: { optOut: boolean; enabled?: string }): boolean {
  const enabled = input.enabled?.trim().toLowerCase() ?? '';
  if (enabled !== '' && enabled !== 'true' && enabled !== 'false') {
    throw new Error('LIBRECHAT_CODE_COMMAND_RESOURCES must be true or false');
  }
  return !input.optOut && enabled !== 'false';
}

/**
 * Measures one spawned command from outside it. Everything but the duration is Linux only and
 * is left out, never estimated, where the host cannot provide it: memory and CPU are sampled
 * from procfs on a timer that backs off to once a second and stops with the command, and an
 * out-of-memory kill is the kernel's own counter moving while the command ran, attributed only
 * to a command that ended by a SIGKILL the worker did not send.
 */
export function meterCommand(
  pid: number | undefined,
  options: CommandResourceMeterOptions = {},
): CommandResourceMeter {
  const now = options.now ?? (() => performance.now());
  const procRoot = options.procRoot ?? '/proc';
  const linux = (options.platform ?? process.platform) === 'linux';
  const startedAt = now();
  const oomKillsBefore = linux ? readOomKills(procRoot) : undefined;
  let peakResidentKb = 0;
  let peakCpuTicks = 0;
  let samples = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const schedule = (lastCostMs: number): void => {
    const delay = EARLY_SAMPLE_DELAYS_MS[samples] ?? STEADY_SAMPLE_DELAY_MS;
    timer = setTimeout(take, Math.max(delay, Math.ceil(lastCostMs * SAMPLE_COST_FACTOR)));
    timer.unref();
  };
  const take = (): void => {
    if (stopped || pid === undefined) return;
    const sampledAt = now();
    const sample = sampleTree(procRoot, pid);
    if (sample === undefined) return;
    samples++;
    peakResidentKb = Math.max(peakResidentKb, sample.residentKb);
    peakCpuTicks = Math.max(peakCpuTicks, sample.cpuTicks);
    schedule(now() - sampledAt);
  };
  // Without per-thread child lists only the wrapper process would be seen, which is not the command.
  if (linux && pid !== undefined && existsSync(`${procRoot}/${process.pid}/task/${process.pid}/children`)) {
    schedule(0);
  }

  const stop = (): void => {
    stopped = true;
    clearTimeout(timer);
  };
  return {
    stop,
    finish(outcome) {
      stop();
      const resources: WorkspaceCommandResources = { durationMs: Math.max(0, Math.round(now() - startedAt)) };
      if (samples > 0) {
        resources.cpuMs = peakCpuTicks * CLOCK_TICK_MS;
        resources.peakMemoryBytes = peakResidentKb * 1024;
      }
      const oomKillsAfter = oomKillsBefore === undefined ? undefined : readOomKills(procRoot);
      if (oomKillsBefore === undefined || oomKillsAfter === undefined) return resources;
      if (oomKillsAfter === oomKillsBefore) {
        resources.oomKilled = false;
      } else if (
        !outcome.timedOut &&
        (outcome.signal === 'SIGKILL' || outcome.exitCode === SIGKILL_EXIT_CODE)
      ) {
        resources.oomKilled = true;
      }
      return resources;
    },
  };
}
