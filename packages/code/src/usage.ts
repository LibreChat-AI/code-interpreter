import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { RUNTIME_ARGS } from './runtime-args.js';
import { packageVersion } from './version.js';

/** Reo.dev answers behind this name. */
export const USAGE_URL = 'https://telemetry.librechat.ai/data';
const SEND_LIMIT_MS = 2_000;

/** Counts one finished setup. README, "Usage data", lists everything that is sent. */
export interface SetupUsage {
  /** Says what will be sent while there is still time to stop. */
  announce(): void;
  /** Never fails, and never takes longer than two seconds. */
  send(): Promise<void>;
}

export const NO_USAGE: SetupUsage = { announce: () => undefined, send: async () => undefined };

export function isUsageOff(environment: NodeJS.ProcessEnv): boolean {
  const doNotTrack = environment.DO_NOT_TRACK?.trim().toLowerCase();
  return Boolean(environment.CI?.trim()) ||
    Boolean(doNotTrack && !['0', 'false'].includes(doNotTrack)) ||
    ['0', 'false'].includes(environment.LIBRECHAT_CODE_TELEMETRY?.trim().toLowerCase() ?? '');
}

/** A process of its own can be killed; a name lookup inside this one would keep it alive. */
function request(url: URL): Promise<void> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [...RUNTIME_ARGS, fileURLToPath(new URL('./usage-send.js', import.meta.url)), url.href], { stdio: 'ignore' });
    const timer = setTimeout(() => child.kill('SIGKILL'), SEND_LIMIT_MS);
    const done = (): void => { clearTimeout(timer); resolve(); };
    child.once('error', done);
    child.once('exit', done);
  });
}

export function setupUsage(off: boolean, address = USAGE_URL, environment: NodeJS.ProcessEnv = process.env): SetupUsage {
  if (off || isUsageOff(environment)) return NO_USAGE;
  return {
    announce: () => void process.stdout.write('\nUsage data: when setup finishes, the lc-code version, the system and the processor type go to Reo.dev. Turn off with --no-telemetry or DO_NOT_TRACK=1.\n'),
    send: async () => {
      try {
        const url = new URL(address);
        url.search = new URLSearchParams({ activity_type: 'lc_code_setup', version: await packageVersion(), os: process.platform, arch: process.arch }).toString();
        await request(url);
      } catch { /* A count is never worth a failed setup. */ }
    },
  };
}
