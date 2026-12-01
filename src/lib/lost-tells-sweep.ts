import type { ClockSpec } from "./clock";
import type { SessionStatus } from "./domain/sessions";
import { adoptionSettled } from "./adoption-grace";
import { liveSessions } from "./live-sessions";
import { log } from "./log";
import { platformPutBack, putBackStamp, type PutBackWorld } from "./lost-tells";
import { sessionRevives } from "./session-revives";
import { endedForGood } from "./start-failure";
import { firstTurnMissed, type FirstTurnReads } from "./first-turn";
import { isOpenBaoOutage } from "./openbao";
import { openBaoReading, type OpenBaoReading } from "./openbao-watch";
import { stampKey, stampKeys, stampUnder, TOLD_EVENTS, type ToldStamp } from "./told-stamp";
import * as sessions from "./store/bound/sessions";

/**
 * Told-once words a session came up for and then lost (AFK-5650). The ops
 * wake sweep, the told-once readings (`tellOnce`), the lander's `raiseOnce`
 * and the starter wave stamp their words told once the door reports told or
 * woken, and carry the stamp as `told` on the event (`told-stamp.ts`). A
 * session that never came up puts it back at its failed start or at the
 * restart's boot sweep (AFK-2569, AFK-5305), except where its start failed
 * on an OpenBao outage: that one this sweep puts back, once the watch's last
 * reading says OpenBao is back and was taken after the start failed
 * (AFK-6122), so a restart in between loses nothing. One that came up can still end
 * without acting on the words: its revive gives up, the boot sweep can't
 * revive it, its stream ends mid-turn, or Claude.ai fails past the retry's
 * budget. This sweep reads the words' events from the last day and puts the
 * stamp back for each nobody heard, so the teller's next tick tells again.
 *
 * Heard is `toldHeard`'s: the words reached the conversation in the life
 * they went into, and a turn then ended. Nothing is put back while the
 * session is mid-turn, starting or reviving, while its usage window holds
 * (the reset wakes it with the words in its transcript), where a person
 * ended it, before adoption has settled after a restart, or within
 * {@link LOST_TELLS.graceMs} of the words. A put-back writes `told_lost` on
 * the session, naming the event, so later ticks pass over it; and a stamp
 * whose words were lost and put back within {@link LOST_TELLS.boundMs}
 * stays stamped where words of it written since its first put-back there
 * are lost again, and is logged, so a wake whose own task kills its session
 * doesn't wake one every tick. Words written before that put-back can't be
 * its re-tell, so they go back, as several tells into one dead session do
 * (AFK-9605). An amendments stamp is bounded per amendment (AFK-9962): a
 * combined re-tell goes back only for the amendments in it not yet put back
 * that day, since an amendment left stamped is never told again, and a
 * hand-on stamp per history entry, for the same reason (AFK-10210). A put-back that changed nothing still standing, such as a
 * claim whose findings have all cleared, counts as none. An outage's put-back is
 * marked as one, and the bound neither counts nor stops it: the outage, not
 * the words, lost them. Words whose outage outlasts the day's window stay
 * stamped.
 */
export const LOST_TELLS = { everyMs: 5 * 60_000, graceMs: 5 * 60_000, boundMs: 24 * 3_600_000 };

export interface LostTellsSweepWorld extends PutBackWorld, FirstTurnReads {
  toldEventsBetween: typeof sessions.toldEventsBetween;
  toldHeard: typeof sessions.toldHeard;
  toldLostSince: typeof sessions.toldLostSince;
  getSession: typeof sessions.getSession;
  sessionEndedSince: typeof sessions.sessionEndedSince;
  appendSessionEvent: typeof sessions.appendSessionEvent;
  listLimitedSessions: typeof sessions.listLimitedSessions;
  /** Its status where it is live in this server, else null. */
  liveStatus: (sessionId: string) => SessionStatus | null;
  reviving: (sessionId: string) => boolean;
  adoptionSettled: () => boolean;
  /** The OpenBao watch's last reading (`openBaoReading`), null before the first. */
  openBao: () => OpenBaoReading | null;
}

const platformWorld: LostTellsSweepWorld = {
  ...sessions,
  ...platformPutBack,
  liveStatus: (id) => liveSessions.get(id)?.status ?? null,
  reviving: (id) => sessionRevives.reviving(id),
  adoptionSettled: () => adoptionSettled(liveSessions.listLive().map((s) => s.id)),
  openBao: () => openBaoReading(),
};

const g = globalThis as unknown as { __afkToldSettled?: Map<string, string>; __afkToldKept?: Map<string, string> };
/** Told events found heard, or with nothing left to put back, by `session:seq`, with when: never read again inside the window. */
const settled = (g.__afkToldSettled ??= new Map<string, string>());
/** Told events kept stamped by the bound, logged once, with when. */
const kept = (g.__afkToldKept ??= new Map<string, string>());

/** One tick: how many stamps went back. */
export async function sweepLostTells(now: Date = new Date(), world: LostTellsSweepWorld = platformWorld): Promise<number> {
  if (!world.adoptionSettled()) return 0;
  const since = new Date(now.getTime() - LOST_TELLS.boundMs).toISOString();
  const before = new Date(now.getTime() - LOST_TELLS.graceMs).toISOString();
  for (const memo of [settled, kept]) for (const [k, at] of memo) if (at < since) memo.delete(k);

  const lost = await world.toldLostSince(new Date(now.getTime() - 2 * LOST_TELLS.boundMs).toISOString());
  const handled = new Set(lost.map((l) => `${l.sessionId}:${l.seq}`));
  // Each key's first and last put-back within the bound, in the order they were written.
  const putAt = new Map<string, { first: string; last: string }>();
  const putBack = (key: string, at: string) => {
    const was = putAt.get(key);
    if (was) was.last = at;
    else putAt.set(key, { first: at, last: at });
  };
  // An outage's put-back counts toward no bound (AFK-6122).
  for (const l of lost) if (l.createdAt >= since && !l.outage) for (const k of l.keys) putBack(k, l.createdAt);
  const limited = new Set((await world.listLimitedSessions()).filter((s) => Date.parse(s.limitedUntil) > now.getTime()).map((s) => s.id));

  let put = 0;
  for (const type of TOLD_EVENTS) {
    for (const e of await world.toldEventsBetween(type, since, before)) {
      const at = `${e.sessionId}:${e.seq}`;
      // One the bound kept stays kept for the day: its session's events aren't read again.
      if (handled.has(at) || settled.has(at) || kept.has(at)) continue;
      const told = (e.payload as { told?: ToldStamp } | null)?.told;
      const row = await world.getSession(e.sessionId);
      if (!told || !row || row.altitude !== "product") continue;
      if (!row.cliSessionId) {
        // A session that never came up is its failed start's and the boot
        // sweep's (AFK-2569, AFK-5305), but for one an OpenBao outage failed,
        // which goes back here once OpenBao is back (AFK-6122).
        const missed = await firstTurnMissed(row.id, undefined, world);
        if (!missed || !isOpenBaoOutage(missed.why)) continue;
        const bao = world.openBao();
        // Read again next tick, unmemoised, while OpenBao is out or unread.
        if (!bao || bao.state !== "ok" || Date.parse(bao.at) <= Date.parse(missed.at)) continue;
        const key = `${row.attachId}:${stampKey(told)}`;
        try {
          if ((await putBackStamp(row.attachId, told, world)) === 0) {
            settled.set(at, e.createdAt);
            continue;
          }
          await world.appendSessionEvent(row.id, "told_lost", { seq: e.seq, type: e.type, key, outage: true });
          put++;
          log.info("lost-tells", `${row.id}'s start failed on an OpenBao outage before its ${e.type} words were heard, so ${key} is told again now OpenBao is back`);
        } catch (err) {
          log.error("lost-tells", `could not put back what ${row.id}'s ${e.type} stamped`, err);
        }
        continue;
      }
      const live = world.liveStatus(row.id);
      if (live !== null ? live !== "idle" : !["ended", "error", "idle"].includes(row.status)) continue;
      if (world.reviving(row.id) || limited.has(row.id)) continue;
      if (await world.toldHeard(row.id, e.seq)) {
        settled.set(at, e.createdAt);
        continue;
      }
      if (endedForGood((await world.sessionEndedSince(row.id, e.createdAt))?.by)) continue;
      const key = `${row.attachId}:${stampKey(told)}`;
      // Words written before the key's first put-back in the bound can't be
      // its re-tell, whatever their session (AFK-9605), so they go back too.
      // An amendments stamp is bounded per amendment (AFK-9962), and a
      // hand-on stamp per entry (AFK-10210): only those not yet put back go back.
      const keys = stampKeys(told).map((k) => `${row.attachId}:${k}`);
      const fresh = keys.filter((k) => {
        const was = putAt.get(k);
        return !was || Date.parse(e.createdAt) < Date.parse(was.first);
      });
      if (fresh.length === 0) {
        const last = keys.map((k) => putAt.get(k)!.last).sort().at(-1)!;
        kept.set(at, e.createdAt);
        log.warn("lost-tells", `${row.id} lost its ${e.type} words again, ${Math.round((now.getTime() - Date.parse(last)) / 60_000)} min after the last put-back of ${key}, so the stamp stays`);
        continue;
      }
      const part = fresh.length === keys.length ? told : stampUnder(told, fresh.map((k) => k.slice(row.attachId.length + 1)));
      try {
        if ((await putBackStamp(row.attachId, part, world)) === 0) {
          // A later tick stamped it again, or it went back some other way.
          settled.set(at, e.createdAt);
          continue;
        }
        await world.appendSessionEvent(row.id, "told_lost", { seq: e.seq, type: e.type, key, ...(told.kind === "amendments" || told.kind === "hand-on" ? { keys: fresh } : {}) });
        for (const k of fresh) putBack(k, now.toISOString());
        put++;
        log.info("lost-tells", `${row.id} ended without acting on its ${e.type} words, so ${fresh.length === keys.length ? key : fresh.join(", ")} is told again`);
      } catch (err) {
        log.error("lost-tells", `could not put back what ${row.id}'s ${e.type} stamped`, err);
      }
    }
  }
  return put;
}

/** The sweep's clock, started from `clocks.ts` beside the others. */
export const lostTellsClock: ClockSpec = {
  name: "lost tells sweep",
  everyMs: LOST_TELLS.everyMs,
  tick: (now) => sweepLostTells(now),
};
