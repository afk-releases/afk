/**
 * What the server's container spends its CPU on, beyond the server's thread
 * (AFK-13692). On 10 Dec 2026 the hub leader's container spent about 2.5
 * cores while the thread-share window read the thread on CPU for 0.3 of
 * one, and nothing inside the container said where the rest went: the
 * server's other threads, or the processes it starts. This reads it from
 * the container's own `/proc` and cgroup (`container-reading.ts`), with no
 * exec from outside, into running totals by part (`container-tracker.ts`):
 * the main thread, the server's other threads, each child by its command
 * and the clock, route or lander whose work started it, what ended between
 * readings, and the cgroup's unseen rest.
 *
 * **When it reads.** The stall log's window, once a second, calls
 * `containerTick`: a reading every `SAMPLE_MS`, or every second while a
 * thread-share window is open (`holdFast`), so the window's short-lived
 * children are named by their starter more often. A reading at 49
 * processes held the thread at most about 2 ms, and about 3 ms of it in
 * all (5 ms at 128). Each reading leaves a mark, kept for `KEEP_MS`, so a
 * stall line reads what was spent from the mark before its stall to a
 * reading taken as it is written (`containerSince`). Off Linux, or where
 * `/proc` can't be read, nothing reads and the lines say nothing of it.
 *
 * State on `globalThis`, since the stall log and the thread-share window
 * load this in separate bundles (Verification standard 2.15).
 */
import { readContainer } from "./container-reading";
import { ContainerTracker, containerSpent, containerWords, type Mark } from "./container-tracker";
import { relayStatus } from "./exec-relay";
import { log } from "./log";

/** How often a reading is taken while no thread-share window is open. */
export const SAMPLE_MS = 5_000;
/**
 * How far back marks are kept, for a stall line to read from the mark
 * before its stall. A line is written a second or two after its stall
 * ends, so 60 s covers a stall of about 55 s: the longest the stall log
 * has met were 34.8 s and 24.8 s, on scratch servers on 24 Oct 2026
 * (AFK-2293). A longer stall's line reads from the oldest mark kept, part
 * of the way in. A mark is a map of the parts read, tens of entries, and
 * 60 s holds at most 60 of them, at one a second while a thread-share
 * window is open.
 */
export const KEEP_MS = 60_000;

interface State {
  tracker: ContainerTracker;
  /** Off for good once `/proc` can't be read. */
  off: boolean;
  reading: Promise<Mark | null> | null;
  lastAt: number;
  fast: number;
  marks: Mark[];
}

const g = globalThis as unknown as { __afkContainerCpuV1?: State };
const state = (): State =>
  (g.__afkContainerCpuV1 ??= {
    tracker: new ContainerTracker(process.pid, () => relayStatus().pid),
    off: process.platform !== "linux",
    reading: null,
    lastAt: 0,
    fast: 0,
    marks: [],
  });

/** A child the server started, for `starter`'s work: answers its forgetting, for once it has exited. */
export function noteChildStarter(pid: number | undefined, starter: string): () => void {
  const s = state();
  if (!pid || s.off) return () => {};
  return s.tracker.noteStarter(pid, starter);
}

/** Take a reading now, or join the one under way: answers the mark it leaves, null where nothing reads. */
export function markContainer(): Promise<Mark | null> {
  const s = state();
  if (s.off) return Promise.resolve(null);
  if (s.reading) return s.reading;
  s.lastAt = Date.now();
  s.reading = readContainer((pid, start) => s.tracker.knows(pid, start))
    .then((r) => {
      if (!r) {
        s.off = true;
        log.info("container-cpu", "the container's /proc can't be read here, so no line says what its CPU went to");
        return null;
      }
      s.tracker.take(r);
      const mark = s.tracker.mark()!;
      s.marks = [...s.marks.filter((m) => mark.at - m.at <= KEEP_MS), mark];
      return mark;
    })
    .catch((e) => {
      log.error("container-cpu", "the container's CPU could not be read", e);
      return null;
    })
    .finally(() => (s.reading = null));
  return s.reading;
}

/** From the stall log's window, once a second: a reading every `SAMPLE_MS`, or every time while held fast. */
export function containerTick(now = Date.now()): void {
  const s = state();
  const due = s.fast > 0 || now - s.lastAt >= SAMPLE_MS;
  if (due && !s.off) void markContainer();
}

/** Read every second from now until `holdFast(false)`: a thread-share window's. */
export function holdFast(on: boolean): void {
  const s = state();
  s.fast = Math.max(0, s.fast + (on ? 1 : -1));
}

/** The newest mark taken at or before `at`, or the oldest kept where none is that old. */
export function markAtOrBefore(at: number): Mark | null {
  const marks = state().marks;
  return [...marks].reverse().find((m) => m.at <= at) ?? marks[0] ?? null;
}

/** The words for what the container spent from the newest mark at or before `from` to a reading now, or null where nothing reads. */
export async function containerSince(from: number, named?: number): Promise<string | null> {
  const start = markAtOrBefore(from);
  const end = await markContainer();
  if (!start || !end) return null;
  return end.at > start.at ? containerWords(containerSpent(start, end), named) : null;
}

/** Forget every reading and starter: for tests. */
export function forgetContainerCpu(): void {
  delete g.__afkContainerCpuV1;
}
