import { differenceInCalendarDays } from "date-fns/differenceInCalendarDays";
import { format } from "date-fns/format";
import type { RequestSignal } from "./domain/requests";

/**
 * The briefing's teams line (AFK-14299, part F of AFK-14150's plan): one
 * line for each team the work waits on, in the figures the waits on
 * Activity and Plan give, so a report a session writes from it says where
 * each request truly stands. Pure; `requests/teams-feed.ts` reads the teams.
 */

/** A team as the line reads it: its name, where its open requests stand, and when it was last heard from. */
export interface TeamLine {
  name: string;
  requests: RequestSignal[];
  lastHeardAt: string | null;
}

const days = (n: number): string => (n === 0 ? "today" : n === 1 ? "1 day" : `${n} days`);

/** The most calendar days from any of `at` to `now`. */
const oldest = (at: string[], now: Date): number => Math.max(...at.map((a) => Math.max(0, differenceInCalendarDays(now, new Date(a)))));

/**
 * One team's clause: "Payments platform, 3 open requests (1 not raised,
 * oldest 6 days; 2 raised, oldest 12 days with no answer), last heard from
 * 11 Dec". A raised request counts from its first raise, as its wait does.
 */
export function teamClause(t: TeamLine, now: Date): string {
  const open = t.requests.filter((r) => r.place === "not_raised" || r.place === "raised" || r.place === "part");
  const notRaised = open.filter((r) => r.place === "not_raised");
  const raised = open.filter((r) => r.place !== "not_raised");
  const parts: string[] = [];
  if (notRaised.length > 0) parts.push(`${notRaised.length} not raised, oldest ${days(oldest(notRaised.map((r) => r.filedAt), now))}`);
  if (raised.length > 0) {
    const first = [...raised].sort((a, b) => a.firstRaisedAt!.localeCompare(b.firstRaisedAt!))[0];
    parts.push(`${raised.length} raised, oldest ${days(oldest([first.firstRaisedAt!], now))} ${first.place === "part" ? "answered in part" : "with no answer"}`);
  }
  const heard = t.lastHeardAt ? `last heard from ${format(new Date(t.lastHeardAt), "d MMM")}` : "never heard from";
  return `${t.name}, ${open.length} open ${open.length === 1 ? "request" : "requests"} (${parts.join("; ")}), ${heard}`;
}

/**
 * The lines a briefing carries: at a product, the teams its work waits on;
 * at a client, every team with an open request. One team reads as one line,
 * "Teams this product's work waits on: Payments platform, …"; several each
 * take a line of their own under the lead. None where nothing waits.
 */
export function teamsLines(at: "product" | "client", teams: TeamLine[], now: Date): string[] {
  const shown = teams.filter((t) => t.requests.some((r) => r.place === "not_raised" || r.place === "raised" || r.place === "part"));
  if (shown.length === 0) return [];
  const lead = at === "product" ? "Teams this product's work waits on" : "Teams of this client with an open request";
  if (shown.length === 1) return [`${lead}: ${teamClause(shown[0], now)}.`];
  return [`${lead}, one line each:`, ...shown.map((t) => `- ${teamClause(t, now)}.`)];
}
