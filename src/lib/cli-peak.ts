import { readdir, readFile } from "node:fs/promises";

/**
 * A one-turn CLI's own memory peak, read from its process tree while it runs
 * (AFK-9924), so the one-turn line's figure for each engine
 * (`CLI_PEAK_BYTES` in `one-turn-line.ts`) can be checked against what the
 * calls on the hub held rather than one reading in a Do's pod.
 *
 * - **What is read**: every {@link PEAK_SAMPLE_MS} the walk goes down from
 *   the CLI's pid through each thread's `children` and reads each process's
 *   `status`, its `VmHWM` and `VmRSS`. Nothing else of a process is read:
 *   never its `cmdline` or `environ`, which hold the call's key and settings.
 * - **The peak** is the sum, over every process seen, of the last `VmHWM`
 *   read for it: the kernel's own high-water mark, so a spike between two
 *   samples still counts. Beside it, the highest `VmRSS` summed in one
 *   sample, which is how the 24 Nov reading of kiro-cli was taken.
 * - **One file at a time**, awaited, so a walk never holds the server's
 *   thread (Verification standard 2.20), and a walk still under way when the
 *   next is due is not doubled.
 * - **Where there is no /proc**, as on a Mac, no process is ever read, and
 *   the peak is null.
 */

/** How often a call's tree is walked. */
export const PEAK_SAMPLE_MS = 250;

/** What a call's tree held, as far as its walks read it. */
export interface TreePeak {
  /** The sum of the last `VmHWM` read for each process seen. */
  hwmBytes: number;
  /** The highest sum of `VmRSS` over the processes of one walk. */
  rssBytes: number;
  /** Walks that read at least one process. */
  samples: number;
  /** The most processes one walk read. */
  most: number;
  /** Every process seen. */
  seen: number;
}

/** Test seams: how a file under /proc and a directory of it are read. */
export interface ProcReads {
  read: (path: string) => Promise<string>;
  list: (path: string) => Promise<string[]>;
}

const procReads: ProcReads = {
  read: (p) => readFile(/*turbopackIgnore: true*/ p, "utf8"),
  list: (p) => readdir(/*turbopackIgnore: true*/ p),
};

/** A field of a `status` file in bytes, from its `kB`, or null where it has none (a kernel thread, a zombie). */
export function statusBytes(status: string, field: "VmHWM" | "VmRSS"): number | null {
  const m = new RegExp(`^${field}:\\s+(\\d+)\\s+kB`, "m").exec(status);
  return m ? Number(m[1]) * 1024 : null;
}

/** A process's children, read from each of its threads' `children`. */
async function childrenOf(pid: number, reads: ProcReads): Promise<number[]> {
  const tasks = await reads.list(`/proc/${pid}/task`).catch(() => [] as string[]);
  const kids: number[] = [];
  for (const task of tasks) {
    const text = await reads.read(`/proc/${pid}/task/${task}/children`).catch(() => "");
    for (const word of text.split(/\s+/)) if (/^\d+$/.test(word)) kids.push(Number(word));
  }
  return kids;
}

/** A process tree's peak, read while it runs. */
export interface PeakWatch {
  /** Start walking down from `pid`: the CLI, once it is spawned. Once only, and nothing where the pid is unknown. */
  watch(pid: number | undefined): void;
  /** Walk once more now, as the turn's result comes, and say what has been read. */
  read(): Promise<TreePeak | null>;
  /** Stop walking, once the last walk under way ends, and say what was read. */
  stop(): Promise<TreePeak | null>;
  /** What has been read so far: null where no walk read a process, or none started. */
  peak(): TreePeak | null;
  /** Whether a CLI was ever watched, stopped or not. */
  readonly watched: boolean;
}

export function peakWatch(o: { everyMs?: number; reads?: ProcReads } = {}): PeakWatch {
  const reads = o.reads ?? procReads;
  let root: number | null = null;
  // Kept once a CLI was watched, through stop(), so a call whose tree no walk read still says so.
  let watched = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let walking: Promise<void> | null = null;
  const hwm = new Map<number, number>();
  let rssBytes = 0;
  let samples = 0;
  let most = 0;

  async function walkOnce(from: number): Promise<void> {
    const stack = [from];
    const walked = new Set<number>();
    let rss = 0;
    let read = 0;
    while (stack.length > 0) {
      const pid = stack.pop()!;
      if (walked.has(pid)) continue;
      walked.add(pid);
      const status = await reads.read(`/proc/${pid}/status`).catch(() => null);
      // A process gone since its parent named it: nothing to read, and no children to follow.
      if (status === null) continue;
      const high = statusBytes(status, "VmHWM");
      const now = statusBytes(status, "VmRSS");
      if (high !== null) hwm.set(pid, Math.max(hwm.get(pid) ?? 0, high));
      if (now !== null) rss += now;
      read++;
      stack.push(...(await childrenOf(pid, reads)));
    }
    if (read === 0) return;
    samples++;
    most = Math.max(most, read);
    rssBytes = Math.max(rssBytes, rss);
  }

  function walk(): Promise<void> {
    if (root === null) return Promise.resolve();
    walking ??= walkOnce(root)
      .catch(() => undefined)
      .finally(() => {
        walking = null;
      });
    return walking;
  }

  const peak = (): TreePeak | null =>
    samples === 0 ? null : { hwmBytes: [...hwm.values()].reduce((a, b) => a + b, 0), rssBytes, samples, most, seen: hwm.size };

  return {
    get watched() {
      return watched;
    },
    watch(pid) {
      if (root !== null || pid === undefined) return;
      root = pid;
      watched = true;
      void walk();
      timer = setInterval(() => void walk(), o.everyMs ?? PEAK_SAMPLE_MS);
      timer.unref?.();
    },
    async read() {
      // A walk under way may have passed a process already: wait for it, then walk again.
      await walking;
      await walk();
      return peak();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await walking;
      root = null;
      return peak();
    },
    peak,
  };
}

const mib = (bytes: number) => Math.round(bytes / 2 ** 20);

/**
 * What a call's line says of its CLI's peak (AFK-9924): `kiro-cli's process
 * tree peaked at 431 MiB (summed VmHWM of 2 processes; summed VmRSS at most
 * 402 MiB, 2 at once, over 18 samples)`, or that none was read.
 */
export function peakWords(cli: string, peak: TreePeak | null): string {
  if (!peak) return `no peak was read of ${cli}'s process tree`;
  const processes = peak.seen === 1 ? "1 process" : `${peak.seen} processes`;
  return `${cli}'s process tree peaked at ${mib(peak.hwmBytes)} MiB (summed VmHWM of ${processes}; summed VmRSS at most ${mib(peak.rssBytes)} MiB, ${peak.most} at once, over ${peak.samples} samples)`;
}
