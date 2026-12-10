import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe } from "node:diagnostics_channel";
import { basename } from "node:path";
import { lowerChild } from "./child-nice";
import { tickingNow } from "./clock";
import { noteChildStarter } from "./container-cpu";
import { onRelayed } from "./exec-relay";
import { behindNote, requestNote } from "./request-note";

/**
 * How long each process the server starts holds its thread (AFK-7713). On
 * Linux, `spawn` and `execFile` return only once libuv's fork has copied the
 * page tables of the whole process and the child has exec'd, so the hold
 * grows with the server's memory: about 45 ms at the leader's 2.2 GB, where
 * a bare node holds it under 2 ms. One hold is far under the stall log's
 * line, so nothing else reads it.
 *
 * Node publishes `tracing:child_process.spawn:start` and `:end` around the
 * synchronous spawn, the same call on the same thread, so the time between
 * them is the hold. Each start is paired with its end by the child process
 * object the two messages carry, never by `options`, which holds the
 * child's whole environment; a spawn that fails before exec publishes
 * `error` in place of `end`, and closes there. Each hold is tallied by who started it and
 * the command's file name, never its arguments or environment:
 *
 * - `lander`: a turn of a repo's landing queue and the train work it starts
 *   (`spawnsAs` in `lander.ts`), wherever the landing was asked from;
 * - `route` and `behind`: a timed request's own, and work begun behind one
 *   (`behindRequest`), as the route readings count forks (AFK-2271);
 * - `clock:<name>`: a clock's tick, as `tickingNow` reads it;
 * - `other`: anything else, such as a session's pump or a boot step.
 *
 * The same end lowers the child below the server's thread (`child-nice.ts`,
 * AFK-13692) and notes its starter for the container's CPU reading
 * (`container-cpu.ts`): who started it as above, with the route and tool
 * for a request's, and forgotten once the child exits. Neither throws out
 * of the subscriber, which runs inside every spawn.
 *
 * `execFileSync` and `spawnSync` publish neither message, so their holds go
 * unread here, `process-tree.ts`'s `ps` at reap and exit among them, the
 * standing exception rule 2.20 of the Verification standard names.
 * `server-readings.ts` takes the tallies each minute into `spawn_readings`,
 * an hour's row per holder, role, caller and command.
 */

/** One spawn's hold at the leader's 2.2 GB, as read above (AFK-7713): what a bound on spawns started together counts. */
export const SPAWN_HOLD_MS = 45;

/**
 * How many units of work, each starting `spawnsEach` processes, may start
 * together so that their holds, one after another on the thread, stay within
 * `lineMs` (AFK-8989): at least one.
 */
export function spawnsWithin(lineMs: number, spawnsEach: number): number {
  return Math.max(1, Math.floor(lineMs / (SPAWN_HOLD_MS * Math.max(1, spawnsEach))));
}

export interface SpawnTally {
  caller: string;
  command: string;
  spawns: number;
  holdMs: number;
  holdMaxMs: number;
  /** The calls the exec relay ran in its place (`exec-relay.ts`), and the server's own time on each. */
  relayed: number;
  relayedMs: number;
  relayedMaxMs: number;
}

interface State {
  subscribed: boolean;
  tallies: Map<string, SpawnTally>;
  starts: WeakMap<object, number>;
  callers: AsyncLocalStorage<string>;
}

/** On `globalThis`: both bundles load this module, and two subscribers would count each hold twice (Verification standard 2.15). */
const g = globalThis as unknown as { __afkSpawnHoldsV1?: State };
const state = (): State =>
  (g.__afkSpawnHoldsV1 ??= { subscribed: false, tallies: new Map(), starts: new WeakMap(), callers: new AsyncLocalStorage() });

/** Run `fn` with every process it and the work it starts spawn counted as `caller`'s. */
export function spawnsAs<T>(caller: string, fn: () => T): T {
  return state().callers.run(caller, fn);
}

/** Who is starting a process now, as the tally keys it. */
export function spawnCaller(): string {
  const marked = state().callers.getStore();
  if (marked) return marked;
  if (behindNote()) return "behind";
  if (requestNote()) return "route";
  const tick = tickingNow();
  if (tick) return `clock:${tick.clock}`;
  return "other";
}

/** Who is starting a process now, as the container's CPU reading names it: the caller, with a request's route and tool. */
export function spawnStarter(): string {
  const caller = spawnCaller();
  const note = caller === "route" ? requestNote() : caller === "behind" ? behindNote() : undefined;
  if (!note?.route) return caller.replace(/^clock:/, "clock ");
  const route = note.tool ? `${note.route} ${note.tool}` : note.route;
  return caller === "behind" ? `behind ${route}` : route;
}

/**
 * Lower a child the server just spawned, and note whose work it is, never
 * throwing: this runs inside every spawn. Its starter is read here, in the
 * spawn's own context; the rest runs on the next tick, since Node sets the
 * child's pid only once the traced call has returned, and before any I/O
 * the spawn's caller awaits.
 */
function noteChild(child: { pid?: number; once?: (event: "exit", listener: () => void) => unknown }, starter: string): void {
  process.nextTick(() => {
    try {
      lowerChild(child.pid);
      if (!child.pid) return;
      const forget = noteChildStarter(child.pid, starter);
      child.once?.("exit", forget);
    } catch {
      // The child runs as it was, and the reading takes its ancestor's starter.
    }
  });
}

/** The tally of a caller's command, made where it is the first. */
function tallyOf(caller: string, command: string): SpawnTally {
  const tallies = state().tallies;
  const key = `${caller}\0${command}`;
  let t = tallies.get(key);
  if (!t) tallies.set(key, (t = { caller, command, spawns: 0, holdMs: 0, holdMaxMs: 0, relayed: 0, relayedMs: 0, relayedMaxMs: 0 }));
  return t;
}

/** Add one hold to the tally. */
export function tallySpawn(caller: string, command: string, ms: number): void {
  const t = tallyOf(caller, command);
  t.spawns++;
  t.holdMs += ms;
  t.holdMaxMs = Math.max(t.holdMaxMs, ms);
}

/** Add one relayed call, and the server's own time on it, to the tally. */
export function tallyRelayed(caller: string, command: string, ms: number): void {
  const t = tallyOf(caller, command);
  t.relayed++;
  t.relayedMs += ms;
  t.relayedMaxMs = Math.max(t.relayedMaxMs, ms);
}

/** The command's file name alone: a path's directories, arguments and environment are never kept. */
export function commandOf(file: unknown): string {
  return typeof file === "string" && file ? basename(file).slice(0, 100) : "unknown";
}

/** Count each process's hold, once per process. */
export function countSpawnHolds(): void {
  const s = state();
  if (s.subscribed) return;
  s.subscribed = true;
  subscribe("tracing:child_process.spawn:start", (m) => {
    const child = (m as { process?: object }).process;
    if (child) s.starts.set(child, performance.now());
  });
  subscribe("tracing:child_process.spawn:end", (m) => {
    // Read first, so the tally's own work stays out of the hold it reports.
    const to = performance.now();
    const child = (m as { process?: { spawnfile?: string; pid?: number; once?: (event: "exit", listener: () => void) => unknown } }).process;
    const from = child ? s.starts.get(child) : undefined;
    if (!child || from === undefined) return;
    s.starts.delete(child);
    tallySpawn(spawnCaller(), commandOf(child.spawnfile), to - from);
    noteChild(child, spawnStarter());
  });
  // A call the relay runs: its caller is read at the call, its time once it closes.
  onRelayed((file) => {
    const caller = spawnCaller();
    const starter = spawnStarter();
    const command = commandOf(file);
    return { done: (ms) => tallyRelayed(caller, command, ms), started: (pid) => noteChildStarter(pid, starter) };
  });
  // A spawn that fails before exec (ENOENT) publishes `error` and no `end`.
  subscribe("tracing:child_process.spawn:error", (m) => {
    const child = (m as { process?: object }).process;
    if (child) s.starts.delete(child);
  });
}

/** Everything tallied since the last call, handed over and forgotten. */
export function takeSpawnTallies(): SpawnTally[] {
  const tallies = state().tallies;
  const out = [...tallies.values()];
  tallies.clear();
  return out;
}

/** What a write that failed took, back into the tally beside whatever came since. */
export function putBackSpawnTallies(back: SpawnTally[]): void {
  for (const b of back) {
    const t = tallyOf(b.caller, b.command);
    t.spawns += b.spawns;
    t.holdMs += b.holdMs;
    t.holdMaxMs = Math.max(t.holdMaxMs, b.holdMaxMs);
    t.relayed += b.relayed;
    t.relayedMs += b.relayedMs;
    t.relayedMaxMs = Math.max(t.relayedMaxMs, b.relayedMaxMs);
  }
}
