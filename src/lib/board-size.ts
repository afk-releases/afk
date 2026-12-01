import type { ClockSpec } from "./clock";
import type { BoardFlag } from "./domain/delivery-chains";
import type { Product } from "./domain/products";
import { findingTell, READINGS, registerOwner, tellOnce, type FindingTell } from "./findings";
import { REAL, type RealCount } from "./real-board";
import { afkOf } from "./route-timings";
import { boardOutgrownTask } from "./wakes";
import { historySetUp } from "./history/pools";

/**
 * The board-size reading (AFK-2105): Q3's production reading. The route
 * budgets project each list to `Q3`, beside `REAL`, which holds no count
 * under `REAL`'s (AFK-4526), and the tier's seed holds `REAL`, so a board
 * grown past `REAL` is one the tier no longer stands for. Hourly on the
 * leader, it reads what the board holds of each of `REAL`'s counts, keeps
 * each count held past `REAL` in `board_flags` for Overview's *Worth a look*,
 * clears one no longer held past it, and tells Q3's owner, the tech lead (or
 * the ops manager standing in), once per count and `REAL`'s value for it, as
 * every finding is told (`findings.ts`, AFK-2562). Keyed so rather than by
 * install, an Install now that leaves `REAL` alone wakes nobody again, and a
 * landing that raises `REAL` makes the next outgrowing a new finding; so does
 * a count back past `REAL` a week after it cleared (`READINGS.board`).
 *
 * Hourly, since the counts move over days and the mentions count scans every
 * todo's body and document (0.2–0.3 s on the real board on 23 Oct 2026). It
 * reads every count of `REAL` but range commits (AFK-3805): spent todos, one
 * role's sessions and one session's touches as Spend, a role's tab and a
 * session's details pane list them, the first over a week of spend through
 * the spend seam (0.1 to 0.4 s on the replica on 11 Nov 2026).
 */
export const CHECK_MS = 60 * 60_000;
/** Counts cleared this long ago are gone: past their hold, so one back is new either way. */
export const KEEP_MS = 30 * 24 * 3_600_000;

/** What the board holds of each count it can read: range commits are no board's. */
export type BoardCounts = Partial<Record<RealCount, number>>;

export interface BoardSizeWorld {
  counts: () => Promise<BoardCounts>;
  openBoardFlags: () => Promise<BoardFlag[]>;
  noteBoardFlag: (f: Pick<BoardFlag, "count" | "real" | "held">, at: string) => Promise<void>;
  clearBoardFlags: (fs: Pick<BoardFlag, "count" | "real">[], at: string) => Promise<void>;
  /** Stamp outgrown counts told to `role` at `at`, where standing and never told: those claimed. */
  claimBoardFlags: (fs: Pick<BoardFlag, "count" | "real">[], role: string, at: string) => Promise<BoardFlag[]>;
  /** Take that claim's stamps off again: the words never arrived. */
  unclaimBoardFlags: (fs: Pick<BoardFlag, "count" | "real">[], role: string, at: string) => Promise<void>;
  pruneBoardFlags: (beforeIso: string) => Promise<void>;
  /** The product whose register it reads against: afk's own. */
  afkProduct: () => Promise<Product | null>;
  /** Words to the owner through the one door, as every told-once reading's (`FindingTell`). */
  tell: FindingTell;
}

/** The counts `counts` holds more of than `real` says, in `real`'s order. */
export function outgrownOf(counts: BoardCounts, real: Record<string, number> = REAL): Pick<BoardFlag, "count" | "real" | "held">[] {
  return Object.entries(real).flatMap(([count, value]) => {
    const held = counts[count as RealCount];
    return held !== undefined && held > value ? [{ count, real: value, held }] : [];
  });
}

const keyOf = (f: Pick<BoardFlag, "count" | "real">) => `${f.count} ${f.real}`;

export async function checkBoardSize(
  world: BoardSizeWorld,
  now: Date,
  real: Record<string, number> = REAL,
): Promise<{ outgrown: number; told: number }> {
  const at = now.toISOString();
  const outgrown = outgrownOf(await world.counts(), real);
  const open = await world.openBoardFlags();
  const found = new Set(outgrown.map(keyOf));
  await world.clearBoardFlags(open.filter((f) => !found.has(keyOf(f))), at);
  for (const f of outgrown) await world.noteBoardFlag(f, at);
  await world.pruneBoardFlags(new Date(now.getTime() - KEEP_MS).toISOString());

  const untold = (await world.openBoardFlags()).filter((f) => f.wokenAt === null);
  const product = untold.length > 0 ? await world.afkProduct() : null;
  const role = product ? registerOwner("Q3", product.rolesOn) : null;
  if (!product || !role) return { outgrown: outgrown.length, told: 0 };
  const told = await tellOnce(world.tell, product.id, role, {
    reading: "board",
    due: async () => (await world.openBoardFlags()).filter((f) => f.wokenAt === null),
    claim: world.claimBoardFlags,
    unclaim: world.unclaimBoardFlags,
    words: (flags) => {
      const outgrown = flags.map(({ count, real, held }) => ({ count, real, held }));
      return { message: boardOutgrownTask(outgrown, historySetUp("platform")), event: { type: "board_outgrown", payload: { outgrown, label: READINGS_LABEL } } };
    },
  });
  return { outgrown: outgrown.length, told };
}

/**
 * What the platform reads of the board: the store's counts, and the three
 * only the platform holds: the Inbox's open items as the chrome keeps them,
 * the explorations in Open, and the sessions with a live process or a stored
 * card (at most, since one can be both).
 */
async function platformCounts(): Promise<BoardCounts> {
  const db = { ...(await import("./store/bound/board-flags")), ...(await import("./store/bound/products")) };
  const { chromeInbox } = await import("./inbox-summary");
  const { explorationsPage } = await import("./explorations");
  const { liveSessions } = await import("./live-sessions");
  const { isLiveStatus } = await import("./domain/sessions");
  const [store, inbox, explorations] = await Promise.all([db.boardCounts(), chromeInbox(), explorationsPage({})]);
  const { storedSessions, ...counts } = store;
  const live = liveSessions.listLive().filter((s) => isLiveStatus(s.status)).length;
  return {
    ...counts,
    inboxItems: inbox.keys.length,
    liveExplorations: Object.values(explorations.counts).reduce((n, c) => n + c.open, 0),
    sessions: storedSessions + live,
  };
}

async function platformWorld(): Promise<BoardSizeWorld> {
  const db = { ...(await import("./store/bound/board-flags")), ...(await import("./store/bound/products")) };
  const { roleWakes } = await import("./role-wakes");
  return {
    counts: platformCounts,
    openBoardFlags: db.openBoardFlags,
    noteBoardFlag: db.noteBoardFlag,
    clearBoardFlags: db.clearBoardFlags,
    claimBoardFlags: db.claimBoardFlags,
    unclaimBoardFlags: db.unclaimBoardFlags,
    pruneBoardFlags: db.pruneBoardFlags,
    afkProduct: async () => afkOf(await db.listProducts("active")),
    tell: findingTell(roleWakes, "board"),
  };
}

/** The wake's label, as the event names it. */
const READINGS_LABEL = READINGS.board.label;

export const boardSizeClock: ClockSpec = {
  name: "board-size reading",
  everyMs: CHECK_MS,
  tick: async (now) => await checkBoardSize(await platformWorld(), now),
};
