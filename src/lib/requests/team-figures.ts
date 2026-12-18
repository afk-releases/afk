import { silenceOf } from "../asked";
import { TOOLS, type ConnectionTool } from "../connections/types";
import type { StoredTeamIssue, StoredTeamPause } from "../domain/teams";

/**
 * A team's figures and the lines its tracker puts on its Inbox item
 * (AFK-14305, part J of AFK-14150's plan). A linked issue on a product the
 * team runs is a request raised through its tracker, so the figures count
 * it beside the team's requests: what the item's row says, and what any
 * other count of a team's open requests reads, so the two agree.
 */

/** A team's open requests, its linked issues among them; the open work waiting on any of them; and when the oldest was filed. */
export interface TeamFigures {
  open: number;
  waiting: number;
  oldestAt: string | null;
}

/** The figures of one team, from its open requests and linked issues and the open work each one's need is for, by work id. */
export function teamFigures(open: readonly { id: string; createdAt: string }[], waitingOf: (id: string) => readonly string[]): TeamFigures {
  const waiting = new Set(open.flatMap((r) => waitingOf(r.id)));
  const oldestAt = open.reduce<string | null>((a, r) => (a === null || r.createdAt < a ? r.createdAt : a), null);
  return { open: open.length, waiting: waiting.size, oldestAt };
}

/**
 * A line the team's tracker puts on its item, by key, and since when: a
 * linked issue with no reply since afk's one follow-up and past as many days
 * again (`no_reply:<todo id>`, from `ownerToldAt`), and a Working agreement
 * the team paused with its stop label (`paused:<product id>`). Each is read
 * from the issue and the agreement as they stand, so a reply or a resume
 * takes it away.
 */
export interface TrackerLine {
  key: string;
  since: string;
  /** The issue's row it sits on, or null for the team's own line. */
  issueId: string | null;
}

/** The lines a team's linked issues and paused agreements call for now. */
export function trackerLines(issues: readonly StoredTeamIssue[], pauses: readonly StoredTeamPause[], now: Date): TrackerLine[] {
  const quiet = issues.flatMap((i) => {
    const s = silenceOf(i.createdAt, i.issue, i.lastTeamReplyAt, now);
    return s?.stage === "owner_told" ? [{ key: `no_reply:${i.id}`, since: i.issue.ownerToldAt!, issueId: i.id }] : [];
  });
  return [...quiet, ...pauses.map((p) => ({ key: `paused:${p.productId}`, since: p.pausedAt, issueId: null }))];
}

/** A tracker's name as the item's lines say it: "Jira", or the tool's own word where afk doesn't know it. */
export const toolName = (tool: string): string => (tool in TOOLS ? TOOLS[tool as ConnectionTool].name : tool);
