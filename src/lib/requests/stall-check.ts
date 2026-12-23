import type { ClockSpec } from "../clock";
import { log } from "../log";
import type { StoredRequest } from "../store/requests";
import { stallKeys } from "./position";

/**
 * The daily check (AFK-14296, Tending part 1 of AFK-14150's plan): a check
 * in code, no agent, that puts the stall lines on each team's Inbox item at
 * Laurence's fixed figures (`stallKeys`). A line it puts moves the item's
 * time, so the Inbox marks it unread and pushes it once; a line that no
 * longer holds is taken away. Idempotent: a second run the same day puts
 * nothing new.
 */
export async function checkStalls(now: Date = new Date()): Promise<number> {
  const { openRequests, requestEvents, lastConversations, setStalls, teamsByIds, teamsWithStalls } = await import("../store/bound/teams");
  const open = await openRequests();
  const byTeam = new Map<string, StoredRequest[]>();
  for (const r of open) (byTeam.get(r.request.teamId) ?? byTeam.set(r.request.teamId, []).get(r.request.teamId)!).push(r);
  const teams = [...new Set([...byTeam.keys(), ...(await teamsWithStalls())])];
  const [events, last, rows] = await Promise.all([requestEvents(open.map((r) => r.id)), lastConversations(teams), teamsByIds(teams)]);
  // A first conversation booked ahead holds back the never-met line (AFK-14974).
  const next = new Map(rows.map((t) => [t.id, t.nextConversationAt]));
  let put = 0;
  for (const teamId of teams) {
    const requests = (byTeam.get(teamId) ?? []).map((r) => ({ id: r.id, createdAt: r.createdAt, events: events.get(r.id)! }));
    try {
      put += (await setStalls(teamId, stallKeys(requests, { last: last.get(teamId)?.at ?? null, next: next.get(teamId) ?? null }, now), now.toISOString())).length;
    } catch (e) {
      log.warn("requests", `the daily check could not set team ${teamId}'s stall lines: ${(e as Error).message}`);
    }
  }
  return put;
}

/** The daily check, a day apart, its first tick a minute after the server starts, on whichever server leads. */
export const teamStallClock: ClockSpec = { name: "team stall check", everyMs: 24 * 60 * 60_000, first: 60_000, on: "both", tick: (now) => checkStalls(now) };
