/**
 * One reading of the server's container (AFK-13692), for
 * `container-cpu.ts`: every process the container's `/proc` shows, each
 * with its parent, its start and its CPU (`stat`'s `utime` and `stime`) and
 * the CPU of the children it has reaped (`cutime` and `cstime`); the
 * server's own threads (`/proc/<pid>/task`) by name; and the cgroup's
 * `usage_usec`, the container's whole CPU. It reads one file at a time,
 * through libuv's pool, so a container with many children never holds the
 * thread for them all at once, and a process's `cmdline` only at the
 * reading that first sees it.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { CGROUP_DIR } from "./pod-peaks";

/** One clock tick of `/proc`'s CPU counters (`USER_HZ`, 100 on Linux). */
export const TICK_MS = 10;

/** One process as its `/proc/<pid>/stat` reads. */
export interface ProcStat {
  pid: number;
  comm: string;
  ppid: number;
  /** Its own CPU, in ticks. */
  ticks: number;
  /** The CPU of the children it has reaped, in ticks. */
  reaped: number;
  /** When it started, in ticks since boot: with the pid, which process it is. */
  start: number;
}

export interface ThreadStat {
  tid: number;
  name: string;
  ticks: number;
  start: number;
}

/** What one reading saw. */
export interface Reading {
  at: number;
  self: ProcStat;
  threads: ThreadStat[];
  procs: ProcStat[];
  /** The command of each process the reading saw for the first time. */
  commands: Map<number, string>;
  /** The cgroup's `usage_usec`, null where unread. */
  usageUs: number | null;
}

/** A `stat` line's fields, the command name read between its first `(` and last `)`, since a name may hold either. */
export function parseStat(text: string | null): ProcStat | null {
  const open = text?.indexOf("(") ?? -1;
  const close = text?.lastIndexOf(")") ?? -1;
  if (open < 0 || close < open) return null;
  const f = text!.slice(close + 2).split(" ");
  // `f[0]` is the line's third field, its state.
  const at = (n: number) => Number(f[n - 3]);
  const stat = { pid: Number(text!.slice(0, open)), comm: text!.slice(open + 1, close), ppid: at(4), ticks: at(14) + at(15), reaped: at(16) + at(17), start: at(22) };
  return [stat.pid, stat.ppid, stat.ticks, stat.reaped, stat.start].every(Number.isFinite) ? stat : null;
}

const BARE_WORD = /^[a-z][a-z0-9-]{1,30}$/;
const RUNTIME = /^(node|bun|deno)$/;
const SCRIPT = /^[^-].*\.[cm]?js$/;

/**
 * A process's command, from its `cmdline`: the program's file name, and its
 * first argument where that is a bare word (`git upload-pack`) or, for
 * node, a script's file name (`node cli.js`). Never a path's directories,
 * an option or any other argument, which can carry a token.
 */
export function commandOfArgs(cmdline: string | null, comm: string): string {
  const [first, next] = (cmdline ?? "").split("\0").filter(Boolean);
  if (!first) return comm;
  const base = path.basename(first).slice(0, 40);
  if (!next) return base;
  if (BARE_WORD.test(next)) return `${base} ${next}`;
  if (RUNTIME.test(base) && SCRIPT.test(next)) return `${base} ${path.basename(next).slice(0, 40)}`;
  return base;
}

/** Where a reading reads. */
export interface ReadDirs {
  proc: string;
  cgroup: string;
  selfPid: number;
}

const defaultDirs = (): ReadDirs => ({ proc: "/proc", cgroup: CGROUP_DIR, selfPid: process.pid });

async function text(...parts: string[]): Promise<string | null> {
  try {
    return await readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ ...parts), "utf8");
  } catch {
    return null;
  }
}

async function names(...parts: string[]): Promise<number[] | null> {
  try {
    return (await readdir(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ ...parts))).filter((n) => /^\d+$/.test(n)).map(Number);
  } catch {
    return null;
  }
}

/** Every process `/proc` lists, the server apart, and the command of each `known` says no reading has. */
async function readProcs(pids: number[], known: (pid: number, start: number) => boolean, dirs: ReadDirs) {
  let self: ProcStat | null = null;
  const procs: ProcStat[] = [];
  const commands = new Map<number, string>();
  for (const pid of pids) {
    // A process that ended since the list was read has no stat, and is read as gone.
    const stat = parseStat(await text(dirs.proc, String(pid), "stat"));
    if (stat?.pid !== pid) continue;
    if (pid === dirs.selfPid) self = stat;
    else procs.push(stat);
    if (pid !== dirs.selfPid && !known(pid, stat.start)) commands.set(pid, commandOfArgs(await text(dirs.proc, String(pid), "cmdline"), stat.comm));
  }
  return { self, procs, commands };
}

async function readThreads(dirs: ReadDirs): Promise<ThreadStat[]> {
  const threads: ThreadStat[] = [];
  for (const tid of (await names(dirs.proc, String(dirs.selfPid), "task")) ?? []) {
    const stat = parseStat(await text(dirs.proc, String(dirs.selfPid), "task", String(tid), "stat"));
    if (stat) threads.push({ tid, name: stat.comm, ticks: stat.ticks, start: stat.start });
  }
  return threads;
}

async function readUsage(dirs: ReadDirs): Promise<number | null> {
  const usage = Number(/^usage_usec (\d+)$/m.exec((await text(dirs.cgroup, "cpu.stat")) ?? "")?.[1]);
  return Number.isFinite(usage) ? usage : null;
}

/**
 * One reading of the container, a file at a time. `known` says which
 * processes an earlier reading has the command of. Null where `/proc` or
 * the server's own entry can't be read.
 */
export async function readContainer(known: (pid: number, start: number) => boolean, dirs: ReadDirs = defaultDirs()): Promise<Reading | null> {
  const at = Date.now();
  const pids = await names(dirs.proc);
  if (!pids) return null;
  const { self, procs, commands } = await readProcs(pids, known, dirs);
  if (!self) return null;
  return { at, self, threads: await readThreads(dirs), procs, commands, usageUs: await readUsage(dirs) };
}
