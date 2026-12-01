import { NextResponse } from "next/server";
import { sessionsByIds } from "@/lib/store/bound/sessions";
import { liveSessions } from "@/lib/live-sessions";
import { hrefsForSessions, wheresFor } from "@/lib/session-where";
import { storedCardCounts } from "@/lib/deferred-questions";
import type { HarnessSession, LiveSessionSummary, SessionRest, SessionStatus } from "@/lib/domain/sessions";
import { readRoute } from "@/lib/read-memo";
import { hasOwnSight, sightFrom } from "@/lib/access";
import { scopeOfSession } from "@/lib/scope-of";
import { may } from "@/lib/sight";

export const dynamic = "force-dynamic";

/**
 * The sessions this instance is running, newest first — what Explorations
 * counts and the phone's session chrome reads.
 *
 * The live map, not the table: a row goes `running -> idle` at the end of
 * every turn and only reaches `ended` when the CLI stream closes, so the table
 * is full of sessions that look alive but belong to servers that are gone.
 * Status is read off the live object too, which is always at least as fresh as
 * the row. Per TODO-19 this is per-instance by design: another instance's
 * sessions are its own to show.
 *
 * The link goes out ready to render. `hrefForSession` is the only thing that
 * knows how a session link is spelled — the same function the push
 * notification uses — so a list and your phone cannot disagree about where a
 * session lives (TODO-104).
 */
export const GET = readRoute(async (req: Request) => {
  // A person reads the sessions of the scopes they hold (AFK-1039).
  const sight = sightFrom(req);
  const own = hasOwnSight(req);
  const shown = async (record: HarnessSession) => {
    if (!own) return true;
    const scope = await scopeOfSession(record.id);
    return scope !== null && may(sight, "read", scope);
  };
  // Stored cards (AFK-588) count against the session that raised them, and
  // a session with one is listed whether or not it is still live: a parked
  // Do's card is today's card, held off the session, and the Inbox holds it.
  const asks = await storedCardCounts();
  // Every session listed is read at once, and where each is attached a read
  // per kind of place (AFK-1744): a session or a todo read apiece grew with
  // every stored card.
  const live = liveSessions.listLive();
  const liveIds = new Set(live.map((l) => l.id));
  const records = await sessionsByIds([...live.map((l) => l.id), ...[...asks.keys()].filter((id) => !liveIds.has(id))]);
  const listed: { record: HarnessSession; status: SessionStatus; rest: SessionRest | null; userTurn: boolean }[] = [];
  for (const { id, status, rest, userTurn } of live) {
    const record = records.get(id);
    if (record && (await shown(record))) listed.push({ record, status, rest, userTurn });
  }
  for (const id of asks.keys()) {
    if (liveIds.has(id)) continue;
    const record = records.get(id);
    if (record && (await shown(record))) listed.push({ record, status: "ended", rest: null, userTurn: false });
  }
  const shownRecords = listed.map((l) => l.record);
  const [wheres, hrefs] = await Promise.all([wheresFor(shownRecords), hrefsForSessions(shownRecords)]);
  const sessions: LiveSessionSummary[] = listed.map(({ record, status, rest, userTurn }) => {
    const where = wheres.get(record.id);
    return {
      id: record.id,
      altitude: record.altitude,
      status,
      title: record.title,
      createdAt: record.createdAt,
      where: { ref: where?.ref ?? null, title: where?.title ?? "unknown" },
      href: hrefs.get(record.id) ?? null,
      rest,
      asks: asks.get(record.id) ?? 0,
      userTurn,
    };
  });
  return NextResponse.json({ sessions });
});
