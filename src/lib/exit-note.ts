import { mkdirSync, writeFileSync } from "node:fs";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { AFK_HOME } from "./repo-path";

/**
 * Why a hub's server exited, for the next process in its pod (AFK-13589). A
 * leader that loses its lease, or a stop that runs out its hold, exits at
 * once with no stop mark (`leader.ts`), and its log line goes with the
 * container's previous log once the pod is replaced. So just before it
 * exits it writes a note here, synchronously, never through the store, so
 * the exit keeps its bound whatever the store does: which cause it was, the
 * line it logged, the holder and the time. The next process in the pod reads
 * it at its first readings write (`writeServerReadings`), takes it only where
 * the note's holder is the unclean end it found there, and removes it either
 * way, so a stale note from an older holder never reads as the next end's.
 *
 * The home is shared by both of a hub's servers (`/data`, ReadWriteMany), so
 * a note is keyed by its pod's name, as `server_readings` keys the process
 * before. A pod replaced after an unclean exit leaves its note behind, and
 * any process's read removes notes older than {@link NOTE_KEEP_MS}.
 */

/** Which of a server's ends without a stop mark it was: a lost lease (`lose`'s four causes) or a stop that couldn't finish. */
export type ExitCause = "refused" | "unrenewed" | "renewal-failed" | "unpointed" | "stop-deadline" | "release-failed";

export interface ExitNote {
  holder: string;
  cause: ExitCause;
  /** The line the process logged as it exited. */
  reason: string;
  at: string;
}

/** The causes that are a lease lost, apart from a stop's exit. */
export const LEASE_CAUSES: readonly string[] = ["refused", "unrenewed", "renewal-failed", "unpointed"];

/** The longest reason a note keeps, which a soak's `end` line carries whole (`END_REASON_CHARS` in `load-spec.ts` and `scripts/soak-load-script.mjs`). */
export const REASON_CHARS = 300;
/** How long a note no process came back to read is kept: a container restarts in its pod within CrashLoopBackOff's 5 minutes. */
export const NOTE_KEEP_MS = 24 * 3_600_000;

/** This process's pod, as `server_readings` names it. */
export const thisPod = (): string => process.env.POD_NAME || hostname();

export const exitNotesDir = (home: string = AFK_HOME): string => path.join(/*turbopackIgnore: true*/ home, "server-exits");

/** A pod's note: its name is a DNS label, but anything else in it is kept out of the path. */
const notePath = (dir: string, pod: string) => path.join(/*turbopackIgnore: true*/ dir, `${pod.replace(/[^A-Za-z0-9.-]/g, "_")}.json`);

/** The note, written before the exit: synchronous, so it is on disk however soon the process goes. Throws where the disk refuses it. */
export function writeExitNote(pod: string, note: ExitNote, dir: string = exitNotesDir()): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(notePath(dir, pod), `${JSON.stringify({ ...note, reason: note.reason.slice(0, REASON_CHARS) })}\n`);
}

/**
 * The note `pod`'s last process left, where `holder` wrote it, and null
 * otherwise; the note is removed either way, and every other note older than
 * {@link NOTE_KEEP_MS} with it. Never throws: a note that can't be read is no
 * note. Read, removed and swept through `node:fs/promises`, since the
 * directory is on a hub's shared volume and a new leader takes it in its
 * first seconds (AFK-14248).
 */
export async function takeExitNote(pod: string, holder: string | null, now: number = Date.now(), dir: string = exitNotesDir()): Promise<ExitNote | null> {
  const file = notePath(dir, pod);
  const note = await readNote(file);
  await drop(file);
  await sweep(dir, now);
  return holder !== null && note?.holder === holder ? note : null;
}

/** A note removed where the home lets this process remove it; one it can't stays, a missed note and nothing worse, since its holder never matches a later end's. */
async function drop(file: string): Promise<void> {
  try {
    await rm(file, { force: true });
  } catch {
    // Not this process's to remove, or not a file: the next take reads it as none.
  }
}

/** A note's file, its fields checked; null where there is none, or none that reads. */
async function readNote(file: string): Promise<ExitNote | null> {
  let v: Partial<Record<keyof ExitNote, unknown>>;
  try {
    v = JSON.parse(await readFile(file, "utf8")) as Partial<Record<keyof ExitNote, unknown>>;
  } catch {
    return null;
  }
  const [holder, cause, reason, at] = [v.holder, v.cause, v.reason, v.at].map((x) => (typeof x === "string" ? x : null));
  if ([holder, cause, reason, at].includes(null)) return null;
  return { holder: holder!, cause: cause as ExitCause, reason: reason!.slice(0, REASON_CHARS), at: at! };
}

async function sweep(dir: string, now: number): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(/*turbopackIgnore: true*/ dir, name);
    try {
      if (now - (await stat(file)).mtimeMs > NOTE_KEEP_MS) await drop(file);
    } catch {
      // Gone already, or another process's sweep took it.
    }
  }
}

/** A note in words, for the alert, the Admins' item and a soak's ends: a lost lease or a stop that couldn't finish, then the line it logged. */
export function exitWords(note: { cause: string; reason: string }): string {
  const what = LEASE_CAUSES.includes(note.cause) ? "it lost its lease" : "its stop couldn't finish";
  return `${what} (${note.cause}): ${note.reason}`;
}
