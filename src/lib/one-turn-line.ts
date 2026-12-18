import { CLONE_BYTES, uploadPacksAtOnce } from "./git-remote-types";
import { MEMORY_ALERT_PCT, readCgroupMemory, SAMPLE_MS, type CgroupMemory } from "./cgroup-memory";

/**
 * The one line every one-turn CLI on the server waits in (AFK-8989), on
 * Claude Code and Kiro alike: a todo's kind and waits, a question's kind, a
 * turn's rest verdict, a commit subject's form and the judges. What it
 * protects is the server container's memory, which each CLI holds while it
 * runs beside the server, git's clones, helm and kubectl.
 *
 * - **Let in** while the container's working set, as `readCgroupMemory`
 *   reads it, plus the whole peak of every call running, plus this call's
 *   own peak, stays within {@link lineCeiling}. A running call's peak counts
 *   whole on top of a working set that already holds what it has reached, so
 *   a call just started never leaves room another is about to take. One
 *   call always runs, however full the container.
 * - **Where the limit can't be read**, as on a Mac's dev server, at most
 *   {@link UNREAD_AT_ONCE} run at once.
 * - **In order**: a lower rank first, and within a rank in the order they
 *   came ({@link ONE_TURN_RANK}). A place waits no longer than its caller's
 *   timeout where it names one, and then the call fails as that timeout does.
 * - **Read again** each time a call leaves, and every {@link SAMPLE_MS}
 *   while any waits, since git's children end without telling the line.
 */

/** Which CLI a call runs. */
export type OneTurnEngine = "claude" | "kiro";

const MiB = 2 ** 20;

/**
 * What each CLI holds at its peak, its whole process tree, as the summed
 * `VmHWM` that `cli-peak.ts` (AFK-9924) reads while each call runs and the
 * hub's log gives on the call's line ("…'s process tree peaked at"):
 * - Claude Code: the largest of 565 calls on Dev Squad's hub on 26 Nov 2026,
 *   92 from 12:12:53 to 12:36:33 UTC (at most 314 MiB) and 473 from 17:52:21
 *   to 21:15:15 UTC (at most 289 MiB), none without a peak read (AFK-10574).
 *   Most calls peaked between 242 and 270 MiB.
 * - Kiro: still the reading in a Do's pod on Dev Squad's x86 workshop pool on
 *   24 Nov 2026 (AFK-8989), kiro-cli 3.2.1's `acp --agent-engine v3` through a
 *   new session, failing at its first model request, 414 to 418 MiB over
 *   three runs. No hub has logged a Kiro call's peak yet.
 */
export const CLI_PEAK_BYTES: Record<OneTurnEngine, number> = { claude: 314 * MiB, kiro: 418 * MiB };

/** At once where the container's limit can't be read: the two Kiro calls the line held since AFK-7009. */
export const UNREAD_AT_ONCE = 2;

/** Each place's rank: a call a session waits on first, then verdicts, then a todo's readings, then the boot's backfills. */
export const ONE_TURN_RANK = {
  "question-kind": 0,
  "subject-form": 0,
  "doc-hub-ahead": 0,
  "research-judge": 0,
  "upstream-judge": 0,
  "narrowing-judge": 0,
  "reword-judge": 0,
  "press-judge": 0,
  "request-judge": 0,
  "ask-judge": 0,
  "rest-verdict": 1,
  "peer-verdict": 1,
  "todo-kind": 2,
  "todo-waits": 2,
} as const;

/** A boot backfill's readings, behind every reading of a todo just edited. */
export const BACKFILL_RANK = 3;

/**
 * How much of the container the line's calls may fill, working set
 * included: the hub server's memory alert line, {@link MEMORY_ALERT_PCT} of
 * `memory.max`, less the git remote's slots full of clones at the worst a
 * clone was read to take, so a line kept full by a backfill never wakes the
 * ops manager through the alert poll, and a burst of clones beside it never
 * takes the container past that line.
 */
export function lineCeiling(max: number, env: Record<string, string | undefined> = process.env): number {
  return (max * MEMORY_ALERT_PCT) / 100 - uploadPacksAtOnce(env) * CLONE_BYTES;
}

interface Waiter {
  rank: number;
  peak: number;
  go: () => void;
}

interface Line {
  /** The peak of each call running. */
  running: number[];
  waiting: Waiter[];
  pumping: boolean;
  again: boolean;
  poll: ReturnType<typeof setTimeout> | null;
}

/** On `globalThis`: the clocks and the routes are bundled apart, and two lines would each let in what the container has room for once. */
const g = globalThis as unknown as { __afkOneTurnLineV1?: Line };
const line = (): Line => (g.__afkOneTurnLineV1 ??= { running: [], waiting: [], pumping: false, again: false, poll: null });

/** Test seams: how the container's memory is read. */
export const lineDeps: { memory: () => Promise<CgroupMemory | null> } = { memory: () => readCgroupMemory() };

/** Whether a call of `peak` fits beside those running. */
async function fits(peak: number): Promise<boolean> {
  const l = line();
  if (l.running.length === 0) return true;
  const memory = await lineDeps.memory().catch(() => null);
  if (!memory || memory.max === null) return l.running.length < UNREAD_AT_ONCE;
  return memory.bytes + l.running.reduce((a, b) => a + b, 0) + peak <= lineCeiling(memory.max);
}

/** Let in, in order, every call at the head of the line that fits. */
async function pump(): Promise<void> {
  const l = line();
  if (l.pumping) {
    l.again = true;
    return;
  }
  l.pumping = true;
  try {
    do {
      l.again = false;
      while (l.waiting.length > 0) {
        const head = l.waiting[0];
        if (!(await fits(head.peak))) break;
        // A head that gave up while the memory was read is gone: read the next.
        if (l.waiting[0] !== head) continue;
        l.waiting.shift();
        l.running.push(head.peak);
        head.go();
      }
    } while (l.again);
  } finally {
    l.pumping = false;
  }
  if (l.waiting.length === 0 && l.poll) {
    clearTimeout(l.poll);
    l.poll = null;
  }
  if (l.waiting.length > 0 && !l.poll) {
    l.poll = setTimeout(() => {
      line().poll = null;
      void pump();
    }, SAMPLE_MS);
    l.poll.unref?.();
  }
}

/**
 * A place in the line for a call on `engine` at `rank`: resolves to the
 * release that frees it, at most once, or null where `waitMs` passed first.
 */
export function takePlace(engine: OneTurnEngine, rank: number, waitMs?: number): Promise<(() => void) | null> {
  const l = line();
  const peak = CLI_PEAK_BYTES[engine];
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const waiter: Waiter = {
      rank,
      peak,
      go: () => {
        if (timer) clearTimeout(timer);
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          const at = line().running.indexOf(peak);
          if (at >= 0) line().running.splice(at, 1);
          void pump();
        });
      },
    };
    const at = l.waiting.findIndex((w) => w.rank > rank);
    l.waiting.splice(at < 0 ? l.waiting.length : at, 0, waiter);
    if (waitMs !== undefined) {
      timer = setTimeout(() => {
        const i = line().waiting.indexOf(waiter);
        if (i < 0) return;
        line().waiting.splice(i, 1);
        resolve(null);
        // One that gave up at the head may have held back a smaller call behind it.
        void pump();
      }, waitMs);
      timer.unref?.();
    }
    void pump();
  });
}

/** How many calls run and wait now: for tests and the hub's log. */
export function lineLoad(): { running: number; waiting: number } {
  const l = line();
  return { running: l.running.length, waiting: l.waiting.length };
}
