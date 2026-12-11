import { existsSync, readdirSync } from "node:fs";
import os from "node:os";

/**
 * Every process the server starts runs below its thread's priority
 * (AFK-13692). The hub's leader is one Node thread serving every route and
 * every session's tools, and its children (git for afk's remote, the claude
 * CLIs the one-turn classifiers start, a delivery's scripts) share its
 * container's CPU with it: on 10 Dec 2026 the container spent about 2.5
 * cores while the thread got about 0.3, and people's looks waited on the
 * thread for seconds. At nice 10 a child weighs about a tenth of the thread
 * at nice 0 in the container's cgroup, so it still takes whatever CPU the
 * thread leaves, and gives it back when the thread wants it.
 *
 * On Linux a priority belongs to a thread: `setpriority` on a pid lowers
 * only the thread whose id it is, and a thread starts at its creator's. So
 * the child's main thread goes first, and every thread it started before
 * then is lowered after it, read from `/proc/<pid>/task` until a read finds
 * none new: a node child (a claude CLI) has started its V8 and libuv
 * threads by the time a starved server gets to it. What the child starts
 * after that, processes and threads, inherits it.
 *
 * `spawn-holds.ts` lowers every process the server spawns, as its spawn
 * ends, and `exec-relay.ts` the relay, whose commands inherit it. Off
 * macOS only: there the clamp is `taskpolicy`'s (`work-class.ts`).
 */

/** The nice every child of the server runs at. */
export const CHILD_NICE = 10;

export interface NiceDeps {
  platform: NodeJS.Platform;
  setPriority: (tid: number, priority: number) => void;
  /** The ids of a process's threads now: none where it can't be read, as once the process has gone. */
  threads: (pid: number) => number[];
}

export const niceDeps: NiceDeps = {
  platform: process.platform,
  setPriority: (tid, priority) => os.setPriority(tid, priority),
  threads: (pid) => {
    try {
      return readdirSync(/*turbopackIgnore: true*/ `/proc/${pid}/task`).map(Number).filter(Number.isInteger);
    } catch {
      return [];
    }
  },
};

/**
 * How many times the threads are read for ones started meanwhile. A
 * thread missed by every read keeps the server's priority, and so does
 * whatever it starts. On the tick after the spawn, 30 node children of 30
 * each took two reads, the first finding the main thread alone and the
 * second nothing new (AFK-13692, in a Do's pod): node starts its V8 and
 * libuv threads after exec, from a main thread already lowered. Four is
 * that and two more, for a child that has started threads by then, each a
 * small directory read.
 */
const READS = 4;

/**
 * Lower `pid` and each of its threads to `CHILD_NICE`, off macOS. Never
 * throws: a child that has gone (ESRCH), or one a priority can't be set on,
 * keeps whatever it had. Answers the threads it set.
 */
export function lowerChild(pid: number | undefined, deps: NiceDeps = niceDeps): number {
  if (!pid || deps.platform === "darwin") return 0;
  const tried = new Set<number>();
  let set = 0;
  const lower = (tid: number) => {
    tried.add(tid);
    try {
      deps.setPriority(tid, CHILD_NICE);
      set++;
    } catch {
      // Gone, or not ours to lower: it runs at what it had.
    }
  };
  // The main thread first, so whatever it starts from here on starts lowered.
  lower(pid);
  for (let read = 0; read < READS; read++) {
    const fresh = deps.threads(pid).filter((tid) => !tried.has(tid));
    if (fresh.length === 0) break;
    fresh.forEach(lower);
  }
  return set;
}

/** Where the hub's image has `chrt`, util-linux's, which Debian's images carry. */
export const CHRT = "/usr/bin/chrt";

export interface IdleDeps {
  platform: NodeJS.Platform;
  exists: (path: string) => boolean;
}

export const idleDeps: IdleDeps = { platform: process.platform, exists: (p) => existsSync(/*turbopackIgnore: true*/ p) };

/**
 * `command` run at SCHED_IDLE, where `chrt` is there to set it: for a long
 * child nobody waits on now, such as the release-image scan's git grep, which
 * spent 55 CPU-minutes over about 40 minutes beside the hub leader's thread
 * on 11 Dec 2026 (AFK-13692). Nice 10 still weighs a child a tenth of the
 * thread, and several of its threads together take a share of each CPU the
 * thread runs on; an idle child runs only on a CPU nothing else wants, so it
 * takes the CPU the node leaves and as long as that takes. Unchanged off
 * Linux, or where the image lacks `chrt`.
 */
export function idleCommand(command: string, args: string[], deps: IdleDeps = idleDeps): { command: string; args: string[] } {
  if (deps.platform !== "linux" || !deps.exists(CHRT)) return { command, args };
  return { command: CHRT, args: ["--idle", "0", command, ...args] };
}
