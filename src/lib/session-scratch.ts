import { mkdirSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { ClockSpec } from "./clock";
import { getTodo } from "./store/bound/products";
import { getSession, listLimitedSessions } from "./store/bound/sessions";
import { isRolePass } from "./domain/sessions";
import { isSessionEntry, removeAside, removeLeftAside } from "./remove-tree";
import { SCRATCH_ROOT } from "./repo-path";
import { log } from "./log";
import { roundOfSession } from "./verify-round-of";

/**
 * Each session's own scratch directory (AFK-2132), under {@link SCRATCH_ROOT}
 * and handed to it as `AFK_SCRATCH`. The briefing tells a session to clone
 * there. Before, it named only "<scratchpad>", so each session improvised a
 * path in `/tmp` (`v<ref>` for a Verify, `afk<ref>` for a Do) that nothing
 * owned, and on 23 Oct 2026 they held 29 GiB and grew about 1 GiB an hour.
 *
 * A directory is kept while its session can come back, and deleted once it
 * cannot, by the sweep below on the session secrets' pattern
 * (`openbao-boot.ts`) and the simulator sets' (`simulators.ts`):
 *
 * - **live**: never touched, whatever its todo's state, since a Do may close
 *   its todo before it cleans up;
 * - **a todo's session**: kept while the todo is open, however long its Do is
 *   parked or resting (one may rest for weeks with work not yet pushed), and
 *   deleted once the todo has closed;
 * - **a Verify**, of a branch, a range or a plan: deleted once its round is
 *   no longer running, or it holds none, since a round belongs to one
 *   session and nothing records into it again (AFK-3857);
 * - **a role's pass** (the tech lead's codebase pass, the UX manager's or the
 *   security lead's): deleted once unused for {@link SCRATCH_PASS_UNUSED_MS}
 *   (AFK-3857). Past its warm hour a role's pass comes back only for an
 *   answer to its card or a person's message, at any age, and then makes a
 *   fresh directory and clones again: what it decided is in the store, so
 *   the day is a choice of cost, not of safety;
 * - **anything else** (an exploration, a hand-run pass, a role's other
 *   sessions): deleted only once it is past revival, unused for
 *   {@link SCRATCH_UNUSED_MS};
 * - **no row**: deleted.
 *
 * Neither time runs while a usage limit will wake the session.
 */

export function sessionScratchDir(sessionId: string): string {
  return path.join(/*turbopackIgnore: true*/ SCRATCH_ROOT, sessionId);
}

/** The variable its spawn is handed, the directory made first so a clone into it needs no `mkdir`. */
export function scratchEnv(sessionId: string): { AFK_SCRATCH: string } {
  const dir = sessionScratchDir(sessionId);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (e) {
    log.error("session-scratch", `session ${sessionId}'s scratch directory could not be made`, e);
  }
  return { AFK_SCRATCH: dir };
}

/** How long an exploration's or a role's scratch may sit unused: past when its session can be revived (about 30 days). */
export const SCRATCH_UNUSED_MS = 30 * 24 * 60 * 60_000;

/** How long a role's pass's scratch may sit unused (AFK-3857): a day. */
export const SCRATCH_PASS_UNUSED_MS = 24 * 60 * 60_000;

/**
 * When a directory was last used: the newest mtime among it, its entries and
 * theirs. A clone's own directory and its `.git` change whenever git writes
 * the index or a ref, which is cheaper to read than a walk of `node_modules`.
 */
export async function lastUsed(dir: string): Promise<number> {
  let newest = 0;
  const look = async (p: string, depth: number): Promise<void> => {
    let st;
    try {
      st = await stat(/*turbopackIgnore: true*/ p);
    } catch {
      return;
    }
    newest = Math.max(newest, st.mtimeMs);
    if (depth === 0 || !st.isDirectory()) return;
    let names: string[] = [];
    try {
      names = await readdir(/*turbopackIgnore: true*/ p);
    } catch {
      return;
    }
    for (const n of names) await look(path.join(/*turbopackIgnore: true*/ p, n), depth - 1);
  };
  await look(dir, 2);
  return newest;
}

/**
 * The scratch directories on disk, from `SCRATCH_ROOT`, read without holding
 * the server's thread (AFK-2293): the scan grows with what is on disk. A name
 * starting with a dot is one `removeAside` moved aside, never a session's.
 */
export async function scratchesOnDisk(): Promise<{ sessionId: string; usedAt: number }[]> {
  let entries;
  try {
    entries = await readdir(/*turbopackIgnore: true*/ SCRATCH_ROOT, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: { sessionId: string; usedAt: number }[] = [];
  for (const d of entries) {
    if (d.isDirectory() && isSessionEntry(d.name)) out.push({ sessionId: d.name, usedAt: await lastUsed(path.join(/*turbopackIgnore: true*/ SCRATCH_ROOT, d.name)) });
  }
  return out;
}

/**
 * Where a session stands, for its scratch: `live` and `can_return` keep it;
 * `todo_closed`, `round_over` and `no_row` delete it; `pass` and `idle` wait
 * on time.
 */
export type ScratchStanding = "live" | "can_return" | "todo_closed" | "round_over" | "no_row" | "pass" | "idle";

/** Why each standing that lets a directory go let it go, as the sweep logs it. */
const GONE_BECAUSE: Partial<Record<ScratchStanding, string>> = {
  todo_closed: "its todo has closed",
  round_over: "its Verify's round is over",
  no_row: "no session row owns it",
  pass: "its pass has sat unused a day",
  idle: "it has sat unused 30 days",
};

/** How long a directory of each standing that waits on time may sit unused. */
const UNUSED_FOR: Partial<Record<ScratchStanding, number>> = { pass: SCRATCH_PASS_UNUSED_MS, idle: SCRATCH_UNUSED_MS };

/** Whether a directory goes now, by its standing and when it was last used. */
function goes(standing: ScratchStanding, usedAt: number, now: number): boolean {
  if (standing === "live" || standing === "can_return") return false;
  const unused = UNUSED_FOR[standing];
  return unused === undefined || now - usedAt >= unused;
}

/** What the scratch sweep reads of the world, and does to it — the suite scripts it. */
export interface ScratchWorld {
  scratches: () => Promise<{ sessionId: string; usedAt: number }[]>;
  /**
   * `live`: its process may be up, or a usage limit will wake it; `can_return`:
   * its todo is open, or its Verify's round runs; `todo_closed`, `round_over`,
   * `no_row`: it cannot come back; `pass`: a role's pass, so a day says;
   * `idle`: none of those, so 30 days say.
   */
  standing: (sessionId: string) => Promise<ScratchStanding>;
  remove: (sessionId: string) => Promise<void>;
}

/** One pass over the scratch directories: what was deleted, and why. */
export async function sweepSessionScratch(world: ScratchWorld, now = Date.now()): Promise<{ sessionId: string; why: string }[]> {
  const removed: { sessionId: string; why: string }[] = [];
  for (const { sessionId, usedAt } of await world.scratches()) {
    try {
      const standing = await world.standing(sessionId);
      if (goes(standing, usedAt, now)) {
        await world.remove(sessionId);
        removed.push({ sessionId, why: GONE_BECAUSE[standing]! });
      }
    } catch (e) {
      log.error("scratch-sweep", sessionId, e);
    }
  }
  return removed;
}

/** Not ended or errored: the session's process may be up. */
const LIVE = new Set(["starting", "running", "awaiting_permission", "idle", "retrying", "compacting"]);

async function liveStatus(sessionId: string): Promise<string | undefined> {
  const { liveSessions } = await import("./live-sessions");
  return liveSessions.get(sessionId)?.status;
}

/** A session's standing, read from this server's live sessions and the store. */
export async function scratchStanding(sessionId: string, now = Date.now()): Promise<ScratchStanding> {
  const session = await getSession(sessionId);
  if (LIVE.has((await liveStatus(sessionId)) ?? session?.status ?? "ended")) return "live";
  if (!session) return "no_row";
  if (session.altitude === "todo") {
    const todo = await getTodo(session.attachId);
    return !todo || todo.state !== "open" ? "todo_closed" : "can_return";
  }
  const limited = (await listLimitedSessions()).find((s) => s.id === sessionId);
  if (limited && Date.parse(limited.limitedUntil) > now) return "live";
  if (session.job === "verify") {
    return (await roundOfSession(sessionId))?.round.state === "running" ? "can_return" : "round_over";
  }
  return isRolePass(session) ? "pass" : "idle";
}

const machineScratch: ScratchWorld = {
  scratches: scratchesOnDisk,
  standing: (id) => scratchStanding(id),
  // Asked again right before the delete: a session revived between the
  // first look and here keeps its directory.
  // Moved aside, then deleted off the server's thread (AFK-2293): a session
  // revived mid-delete makes a fresh directory rather than losing files from one.
  remove: async (sessionId) => {
    if ((await scratchStanding(sessionId)) === "live") throw new Error("its session came back live; its scratch is left alone");
    await removeAside(sessionScratchDir(sessionId));
  },
};

/** Sessions' scratch directories: five minutes after boot, then hourly. */
export const sessionScratchClock: ClockSpec = {
  name: "session scratch sweep",
  everyMs: 60 * 60_000,
  first: 5 * 60_000,
  tick: async () => {
    await removeLeftAside(SCRATCH_ROOT);
    for (const { sessionId, why } of await sweepSessionScratch(machineScratch)) log.info("scratch-sweep", `deleted session ${sessionId}'s scratch: ${why}`);
  },
};
