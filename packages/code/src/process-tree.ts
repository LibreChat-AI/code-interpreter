import { readFileSync, readdirSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';

const PR_SET_CHILD_SUBREAPER = 36;
const WNOHANG = 1;
const POLL_INTERVAL_MS = 20;

interface ProcessBinding {
  prctl: (option: number, ...variadic: Array<string | number>) => number;
  waitpid: (pid: number, status: null, options: number) => number;
}

let binding: Promise<ProcessBinding | undefined> | undefined;

/** Loaded on first use, and only on Linux, like the other native bindings. */
async function processBinding(): Promise<ProcessBinding | undefined> {
  binding ??= process.platform !== 'linux'
    ? Promise.resolve(undefined)
    : import('koffi').then(({ default: koffi }) => {
        const lib = koffi.load(null);
        return {
          prctl: lib.func('int prctl(int option, ...)'),
          waitpid: lib.func('int waitpid(int pid, void *status, int options)'),
        };
      });
  return await binding;
}

interface ProcessState {
  pid: number;
  pgrp: number;
  /** One of the kernel's state letters; `Z` and `X` have exited. */
  state: string;
}

/**
 * Makes this process a child subreaper (Linux only), so an orphan anywhere beneath it is
 * reparented here instead of to init: nothing a command starts can leave its executor's
 * process tree, even after `setsid` or a double fork. Returns whether that now holds.
 */
export async function adoptOrphans(): Promise<boolean> {
  try {
    return (await processBinding())?.prctl(PR_SET_CHILD_SUBREAPER, 'unsigned long', 1,
      'unsigned long', 0, 'unsigned long', 0, 'unsigned long', 0) === 0;
  } catch {
    return false;
  }
}

function parseState(pid: number, text: string): ProcessState {
  const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
  return { pid, state: fields[0] ?? '', pgrp: Number(fields[2]) };
}

function exited(entry: ProcessState): boolean {
  return entry.state === 'Z' || entry.state === 'X';
}

function parsePids(lists: string[]): number[] {
  return lists.flatMap((list) => list.split(' ').filter(Boolean).map(Number));
}

/** The direct children of `pid`, across all of its threads: an adopted orphan may join any of them. */
async function childrenOf(pid: number): Promise<number[]> {
  const tasks = await readdir(`/proc/${pid}/task`);
  return parsePids(await Promise.all(
    tasks.map((task) => readFile(`/proc/${pid}/task/${task}/children`, 'utf8')),
  ));
}

async function stateOf(pid: number): Promise<ProcessState> {
  return parseState(pid, await readFile(`/proc/${pid}/stat`, 'utf8'));
}

/** A thread group leader that exited reads as a zombie while its other threads still run. */
async function liveness(pid: number): Promise<{ pid: number; pgrp: number; live: boolean }> {
  const leader = await stateOf(pid);
  if (!exited(leader)) return { pid, pgrp: leader.pgrp, live: true };
  const tasks = await readdir(`/proc/${pid}/task`);
  const states = await Promise.all(
    tasks.map(async (task) => parseState(pid, await readFile(`/proc/${pid}/task/${task}/stat`, 'utf8'))),
  );
  return { pid, pgrp: leader.pgrp, live: !states.every(exited) };
}

/**
 * Exited orphans this subreaper adopted are reaped here, since Node reaps only the children
 * it spawned. Those are excluded by `spawned` (detached command leaders still owned by a
 * ChildProcess) and by process group (everything else Node spawns shares this process's group).
 */
export async function reapAdoptedOrphans(spawned: ReadonlySet<number>): Promise<void> {
  try {
    const native = await processBinding();
    if (!native) return;
    const own = parseState(process.pid, readFileSync('/proc/self/stat', 'utf8'));
    const children = parsePids(readdirSync('/proc/self/task').map(
      (task) => readFileSync(`/proc/self/task/${task}/children`, 'utf8'),
    ));
    for (const pid of children) {
      if (spawned.has(pid)) continue;
      const child = parseState(pid, readFileSync(`/proc/${pid}/stat`, 'utf8'));
      if (child.state === 'Z' && child.pgrp !== own.pgrp) native.waitpid(pid, null, WNOHANG);
    }
  } catch {
    // Best effort: an unreaped orphan is reaped by init once this executor exits.
  }
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch {
    // Already gone; the next scan decides.
  }
}

/**
 * Stops `root` and every process beneath it, and resolves true only when that is proven.
 * Linux only, and sound only when `root` is a child subreaper (see {@link adoptOrphans}).
 *
 * `root` is stopped first, so it can neither spawn nor reap. Its direct children can then
 * only grow (orphans join them) and stay listed once they exit. Each live one is killed, with
 * its process group when it leads one; its own children then become direct children. A live
 * process has only live ancestors, so once every direct child has exited nothing beneath
 * `root` runs. A PID namespace's init exits only after every process in its namespace has.
 * Proof needs two consecutive scans with the same direct children, all exited, while `root`
 * stays stopped. `root` is then killed. When the deadline passes first, `root` is resumed so
 * its ordinary shutdown proceeds, and the result is false.
 */
export async function stopProcessTree(root: number, deadlineAtMs: number): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  signal(root, 'SIGSTOP');
  let previous: string | undefined;
  while (Date.now() < deadlineAtMs) {
    let scan: string | undefined;
    try {
      if (!/^[tT]$/.test((await stateOf(root)).state)) throw new Error('not stopped');
      const children = await Promise.all((await childrenOf(root)).map(liveness));
      const live = children.filter((child) => child.live);
      for (const child of live) {
        signal(child.pid, 'SIGKILL');
        if (child.pgrp === child.pid) signal(-child.pid, 'SIGKILL');
      }
      if (live.length === 0 && /^[tT]$/.test((await stateOf(root)).state)) {
        scan = children.map((child) => child.pid).sort((a, b) => a - b).join(' ');
      }
    } catch {
      // Not yet stopped, or a listed child is unreadable: no proof from this scan.
    }
    if (scan !== undefined && scan === previous) {
      signal(root, 'SIGKILL');
      return true;
    }
    previous = scan;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  signal(root, 'SIGCONT');
  return false;
}
