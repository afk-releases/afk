import { explorationStandings, sessionsByIds } from "./store/bound/sessions";
import { explorationsWaiting, isLiveStatus, needsYou, type HarnessSession } from "./domain/sessions";
import { type SessionScope } from "./domain/todos";
import { liveSessions } from "./live-sessions";
import { hrefsForSessions } from "./session-where";
import { addresseesOf } from "./owners";
import { loadRoleWorld } from "./roles";

/**
 * The rail's Explorations count (`explorationsWaiting`), from the live map
 * (AFK-723) and, since AFK-1591, the ended explorations still in Open that
 * wait on a turn you started. The rail read every live session's summary off `/api/sessions`
 * for this one number; it rides `/api/status` now, and only the sessions
 * already waiting on a turn you started are read from the store, to tell an
 * exploration from a role's session or a todo's.
 *
 * A session *Needs you* lists is the Inbox's to count (AFK-790): one you
 * are talking to from the Inbox stays there whoever started the turn, so
 * `inInbox` leaves it out here and nothing is counted twice.
 *
 * Each names who it waits on (AFK-1040), so a hub person's count is of the
 * explorations waiting on them.
 */
export async function countExplorationsWaiting(inInbox: ReadonlySet<string> = new Set()): Promise<number> {
  return (await explorationsWaitingOn(inInbox)).length;
}

/**
 * The same explorations, each with what it is attached to (AFK-979): a
 * product or a client, so Overview can count them at a scope.
 */
export async function explorationsWaitingOn(
  inInbox: ReadonlySet<string> = new Set(),
): Promise<{ altitude: "product" | "client"; attachId: string; to: string[] }[]> {
  const liveMap = liveSessions.listLive();
  const waiting = liveMap.filter((s) => s.userTurn && needsYou(s.status, s.rest, 0) && !inInbox.has(s.id));
  // Ended ones too (AFK-1591): an exploration whose last rest after a turn
  // you started needs you stays in Open once its process stops, a restart's
  // end included, so it is still waiting on you.
  const live = new Set(liveMap.filter((s) => isLiveStatus(s.status)).map((s) => s.id));
  const everywhere: SessionScope = { kind: "explorations", products: [], clients: [] };
  const ended = (await explorationStandings({ scope: everywhere }, { waitingOnYou: true }))
    .filter((s) => !live.has(s.id) && !inInbox.has(s.id))
    .map((s) => s.id);
  if (waiting.length === 0 && ended.length === 0) return [];
  const records = [...(await sessionsByIds([...waiting.map((s) => s.id), ...ended])).values()];
  const hrefs = await hrefsForSessions(records);
  const liveById = new Map(waiting.map((s) => [s.id, s]));
  const kept: HarnessSession[] = records.filter((r) => {
    const s = liveById.get(r.id);
    // The ended ones are explorations already, by the store's scope.
    if (!s) return true;
    const one = { userTurn: s.userTurn, status: s.status, rest: s.rest, altitude: r.altitude, href: hrefs.get(r.id) ?? null };
    return explorationsWaiting([one]) === 1;
  });
  // Who each waits on (AFK-1040): its owner, or everyone who steers while
  // unowned. An exploration is above any todo, so its row says its owner.
  const world = kept.length > 0 ? await loadRoleWorld() : null;
  return kept.map((r) => {
    const altitude = r.altitude as "product" | "client";
    const to = r.owner
      ? [r.owner.id]
      : addresseesOf({ kind: "steer", scope: { kind: altitude, id: r.attachId } }, world!);
    return { altitude, attachId: r.attachId, to };
  });
}
