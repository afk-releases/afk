/**
 * The moved mark (AFK-3354): the M5's board stops for good at the switch.
 *
 * The switch's stop command (`scripts/switch-off-m5.mts`) writes the mark
 * into the M5's store as its last write, naming the hub the board moved to by
 * that hub's `AFK_URL` origin. From then on, a server that opens a store
 * holding the mark serves only where it is that hub: `onHub()`, with its own
 * `AFK_URL` naming the same origin. Anywhere else it stays up but inert, since
 * launchd's `KeepAlive` would only restart a server that exited: `register`
 * starts no clock, takeover, lander, OpenBao or listener, and the proxy
 * answers every request 503 naming the hub. So a restarted M5, and a
 * rehearsal or fixture hub restored from a backup taken after the switch,
 * serve nothing, and none of their clocks wake.
 *
 * A store with no mark, and one whose `board_moved` table isn't there yet,
 * serves as it always has: an Install now carrying this never stops a board.
 *
 * The mark replicates to the hub with the rest of the store, where it is that
 * hub's own. The promote guard (AFK-3355), the M5-side carries (AFK-3356) and
 * the git remote and Zot carry (AFK-3357) read it as the sign the M5 stopped.
 */
import type { MovedMark, SessionAtStop, WaitingLinkCode } from "./store/moved-mark";
import { log } from "./log";

export type { MovedMark } from "./store/moved-mark";

type Env = Record<string, string | undefined>;

/** A hub's name in the mark: its `AFK_URL`'s origin, so a trailing slash or a path never makes it another hub. */
export function hubOrigin(url: string): string {
  const u = new URL(url.trim());
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`${url} is not an http(s) URL`);
  return u.origin;
}

/**
 * Why a server on a store holding `mark` must not serve as a board, or null
 * where it may: no mark, or this server is the hub the mark names.
 */
export function movedRefusal(mark: MovedMark | null, env: Env = process.env): string | null {
  if (!mark) return null;
  let here: string | null = null;
  try {
    // `onHub()`'s own rule (lib/hub.ts), read from `env` so a test can give one.
    here = env.AFK_HUB === "1" && env.AFK_URL ? hubOrigin(env.AFK_URL) : null;
  } catch {
    here = null;
  }
  if (here === mark.hub) return null;
  return `this board moved to ${mark.hub} at ${mark.at}${mark.by ? `, switched by ${mark.by}` : ""}, and this server ${here ? `is the hub at ${here}` : "is not that hub"}, so it serves nothing`;
}

const g = globalThis as unknown as { __afkMoved?: string | null };

/** The refusal `register` found at boot, which the proxy answers every request with. Null while serving. */
export function movedAway(): string | null {
  return g.__afkMoved ?? null;
}

/**
 * Read the mark at boot and decide (AFK-3354). Called first in `register`,
 * before anything that writes. A store that can't be read yet is read again
 * every 5 s, holding the boot, since a server that started its clocks without
 * knowing would be the second board the mark exists to stop; a store that is
 * down serves nothing meanwhile anyway.
 */
export async function holdIfMoved(
  read: () => Promise<MovedMark | null> = async () => (await import("./store/bound/moved-mark")).movedMark(),
  env: Env = process.env,
  pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
): Promise<string | null> {
  for (let tries = 0; ; tries++) {
    try {
      const why = movedRefusal(await read(), env);
      g.__afkMoved = why;
      return why;
    } catch (e) {
      if (tries % 12 === 0) log.error("moved-mark", "could not read the moved mark yet, so nothing starts until it can", (e as Error).message);
      await pause(5000);
    }
  }
}

/** How long a link code must still run at the stop: the switch takes hours, and the code is spent on the hub (AFK-1937). */
export const LINK_CODE_MARGIN_MS = 24 * 3600_000;

/** What the switch's stop reads and writes: the store, launchd and the archiver, each injectable for its test. */
export interface SwitchActs {
  movedMark(): Promise<MovedMark | null>;
  writeMovedMark(hub: string, by: string): Promise<{ mark: MovedMark; lsn: string }>;
  currentWalLsn(): Promise<string>;
  /** Sessions a stop would cut off: live, mid-turn, or idle on a background task. */
  sessionsAtStop(): Promise<SessionAtStop[]>;
  linkCodesWaiting(until: Date): Promise<WaitingLinkCode[]>;
  /** Disable the launchd agent, then boot it out, so nothing brings it back. */
  stopServer(): Promise<void>;
  /** Enable it again and bootstrap it: the refusal after a stop that met a live session. */
  startServer(): Promise<void>;
  /** The WAL file holding `lsn`, and whether the archiver has archived it yet. */
  walFileOf(lsn: string): Promise<string>;
  walArchived(walFile: string): Promise<boolean>;
  /** How long to wait for the archive; {@link ARCHIVE_WAIT_MS} where unsaid. */
  archiveWaitMs?: number;
  now(): Date;
  pause(ms: number): Promise<void>;
  say(line: string): void;
}

/** How long the stop waits for the mark's segment to reach the archive: afk-pg's `archive_timeout` is 5 min. */
export const ARCHIVE_WAIT_MS = 10 * 60_000;

/**
 * Every session the stop would cut off: one whose status says a turn is under
 * way, and one idle while a background task of its own runs, which dies with
 * the server (`sessionsLostMidWork`'s second kind).
 */
export async function sessionsAtStop(
  given?: Pick<typeof import("./store/bound/moved-mark") & typeof import("./store/bound/sessions"), "sessionsLiveAtStop" | "sessionsLostMidWork" | "getSession">,
): Promise<SessionAtStop[]> {
  const db = given ?? { ...(await import("./store/bound/moved-mark")), ...(await import("./store/bound/sessions")) };
  const live = await db.sessionsLiveAtStop();
  const seen = new Set(live.map((s) => s.id));
  const waiting: SessionAtStop[] = [];
  for (const { id, kind } of await db.sessionsLostMidWork([])) {
    if (kind !== "waiting_on_task" || seen.has(id)) continue;
    const s = await db.getSession(id);
    waiting.push({ id, ref: s?.ref ?? null, title: s?.title ?? "", status: "idle on a background task" });
  }
  return [...live, ...waiting];
}

const named = (s: SessionAtStop) => `  ${s.ref ?? s.id} (${s.status}): ${s.title}`;

/**
 * The switch's stop (AFK-3354), in the only order that keeps every write:
 *
 * 1. Refuse, naming what stands, while any session is live or mid-turn or
 *    idle on a background task, or no link code waits with a day to run.
 * 2. Disable the server under launchd and boot it out, so nothing writes.
 * 3. Read the sessions again. One that went live in between means no mark:
 *    the server is enabled and started again, and the stop refuses naming it.
 * 4. Write the mark, now the store's last write, and its LSN.
 * 5. Wait until the archiver has the mark's segment, and print the final LSN.
 *
 * Run again on a marked store naming the same hub, it skips to 2 and 5, so a
 * stop that timed out at the archive is finished by a second run. A mark
 * naming another hub refuses. Exit code 0 only once the mark is archived.
 */
export async function switchOff(hub: string, by: string, a: SwitchActs): Promise<number> {
  const origin = hubOrigin(hub);
  const marked = await a.movedMark();
  if (marked && marked.hub !== origin) {
    a.say(`✗ this store is already marked as moved to ${marked.hub} at ${marked.at}, not ${origin}: nothing done`);
    return 1;
  }
  if (!marked) {
    const stands: string[] = [];
    const live = await a.sessionsAtStop();
    if (live.length) stands.push(`${live.length} session${live.length === 1 ? " is" : "s are"} live, mid-turn or on a background task; rest each first:`, ...live.map(named));
    const codes = await a.linkCodesWaiting(new Date(a.now().getTime() + LINK_CODE_MARGIN_MS));
    if (!codes.length) stands.push("no unredeemed link code has a day left to run: mint one on Settings › People first (AFK-1937)");
    if (stands.length) {
      a.say("✗ not stopping:");
      for (const s of stands) a.say(s);
      return 1;
    }
    a.say(`link code waiting: ${codes[0].personName}'s, until ${codes[0].expiresAt}`);
  }
  a.say("stopping the server under launchd and disabling it there");
  await a.stopServer();
  let lsn: string;
  if (!marked) {
    const late = await a.sessionsAtStop();
    if (late.length) {
      a.say("✗ a session went live as the server stopped, so no mark is written; starting the server again:");
      for (const s of late) a.say(named(s));
      await a.startServer();
      a.say("rest it and run this again");
      return 1;
    }
    const wrote = await a.writeMovedMark(origin, by);
    lsn = wrote.lsn;
    a.say(`moved mark written: ${wrote.mark.hub} at ${wrote.mark.at}, by ${wrote.mark.by}`);
  } else {
    a.say(`moved mark already written: ${marked.hub} at ${marked.at}, by ${marked.by}`);
    lsn = await a.currentWalLsn();
  }
  const wal = await a.walFileOf(lsn);
  a.say(`waiting for the archiver to take ${wal}, which holds it (afk-pg closes a segment at least every 5 minutes)`);
  const waitMs = a.archiveWaitMs ?? ARCHIVE_WAIT_MS;
  const until = a.now().getTime() + waitMs;
  while (!(await a.walArchived(wal))) {
    if (a.now().getTime() >= until) {
      a.say(`✗ ${wal} is not archived after ${waitMs / 60_000} minutes: read afk-pg's archiver, then run this again, which picks up here`);
      return 1;
    }
    await a.pause(5000);
  }
  a.say(`archived ${wal}`);
  a.say(`FINAL LSN ${lsn}`);
  return 0;
}
