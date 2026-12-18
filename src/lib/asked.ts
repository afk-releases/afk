import type { ConnectionView } from "./connections/connect";
import type { LinkedIssue } from "./domain/todos";

/**
 * An unmanaged product's Overview (AFK-2658, board 3 of AFK-2418's design):
 * what afk has asked of the team that runs it, what waits on them, the
 * Working agreement and how afk reaches them, as `GET /api/products/[id]/asked`
 * answers it. The page names the team (AFK-14305).
 */
export interface AskedOfTeam {
  /** The team that runs it, with its record's path (AFK-14305); null where it names none. */
  team: { id: string; name: string; href: string } | null;
  /** The tracker afk files in, for the list's *Open in Jira*; null with no tracker connected. */
  tracker: { toolName: string; url: string | null } | null;
  /** Its linked todos still open, longest waiting first. */
  asked: AskedRow[];
  /** How many of them have had no reply since afk's one follow-up. */
  noReply: number;
  /**
   * The team's open requests, beside its linked issues (AFK-14305), longest
   * waiting first; `hiddenRequests`, after a reader's cut, how many are on
   * products they can't open.
   */
  requests: AskedRequest[];
  hiddenRequests?: number;
  /**
   * The open todos on other products that need one of them or one of the
   * team's requests, and the products
   * those are on, each with how many; `hidden`, after a reader's cut, how many
   * are on products they can't see.
   */
  holdingUp: { count: number; products: { id: string; name: string; todos: number }[]; hidden?: number };
  /** Linked todos closed done and the team's requests answered since the month began, and the median whole days from filing to done. */
  done: { count: number; medianDays: number | null };
  agreement: AgreementSummary | null;
  connections: ConnectionView[];
}

/** One open linked todo, as the list's row draws it. */
export interface AskedRow {
  id: string;
  ref: string;
  title: string;
  /** The issue's key in the tracker. */
  key: string;
  /** Where it is in the tracker; null on a restricted issue, as the todo pane keeps it. */
  url: string | null;
  restricted: boolean;
  /** The tracker's own word for its state, where the issue sweep has read one. */
  raw: string | null;
  filedAt: string;
  /**
   * Its silence, once afk has followed up once with no reply from the team
   * since: the whole days since it was filed or the team last replied, and
   * whether the work's owner has been told yet.
   */
  silence: { days: number; stage: "followed_up" | "owner_told" } | null;
  /** The open work on other products that needs it. */
  neededBy: { ref: string; productId: string; productName: string }[];
  /** After a reader's cut, how many of `neededBy` are on products they can't see. */
  hiddenNeeds?: number;
  /** Who filed it, as the row says it ("Fixture's architect"), and the product or client that names; null where afk can't say. */
  filedBy: { words: string; productId: string | null; clientId?: string } | null;
}

/** One of the team's open requests, as the list's row draws it (AFK-14305). */
export interface AskedRequest {
  id: string;
  ref: string;
  title: string;
  productId: string;
  productName: string;
  /** Where it stands: "Not raised", "Raised 4 Dec at a meeting", "Raised in their Jira as PAY-1482". */
  position: string;
  /** The daily check's stall line on it, in words, where there is one. */
  stall: string | null;
  filedAt: string;
  neededBy: AskedRow["neededBy"];
  hiddenNeeds?: number;
}

/** The Working agreement's card: accepted when and by whom, where afk files and writes, and the caps used. */
export interface AgreementSummary {
  docId: string;
  acceptedAt: string | null;
  acceptedBy: string | null;
  /** Its terms' *Files in* and *Writes pages in* rows, in words; null where its terms don't read. */
  filesIn: string | null;
  writesIn: string | null;
  /** Open linked todos against `open_at_once`, and those filed in the last seven days against `new_per_week`. */
  open: number;
  openCap: number | null;
  thisWeek: number;
  weekCap: number | null;
  /** When the team paused afk with its stop label, or null. */
  pausedAt: string | null;
  stopLabel: string | null;
}

/** "no reply in 16 days, so afk followed up once": a silent row's words (AFK-2418's answer on AFK-2658). */
export function silenceWords(s: NonNullable<AskedRow["silence"]>): string {
  const days = `no reply in ${s.days} ${s.days === 1 ? "day" : "days"}`;
  return s.stage === "owner_told" ? `${days} since afk followed up once, so it's on the team's Inbox item` : `${days}, so afk followed up once`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A linked issue's silence (AFK-2418's answer on AFK-2658): afk followed up
 * once and the team hasn't replied since, counted in whole days from the
 * filing or the team's last reply, whichever is later. The one decider of
 * it, which the Overview's rows and the team's Inbox item read (AFK-14305).
 */
export function silenceOf(filedAt: string, issue: LinkedIssue, lastTeamReply: string | null, now: Date): AskedRow["silence"] {
  if (!issue.nudgedAt) return null;
  if (lastTeamReply && Date.parse(lastTeamReply) > Date.parse(issue.nudgedAt)) return null;
  const quietSince = Math.max(Date.parse(filedAt), lastTeamReply ? Date.parse(lastTeamReply) : 0);
  return { days: Math.floor((now.getTime() - quietSince) / DAY_MS), stage: issue.ownerToldAt ? "owner_told" : "followed_up" };
}

/** The median of whole numbers, or null for none. */
export function medianDays(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}
