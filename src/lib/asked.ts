import type { ConnectionView } from "./connections/connect";

/**
 * An unmanaged product's Overview (AFK-2658, board 3 of AFK-2418's design):
 * what afk has asked of its team, what waits on them, the Working agreement
 * and how afk reaches them, as `GET /api/products/[id]/asked` answers it.
 * afk records no team name, so the page names the product's team.
 */
export interface AskedOfTeam {
  /** The tracker afk files in, for the list's *Open in Jira*; null with no tracker connected. */
  tracker: { toolName: string; url: string | null } | null;
  /** Its linked todos still open, longest waiting first. */
  asked: AskedRow[];
  /** How many of them have had no reply since afk's one follow-up. */
  noReply: number;
  /**
   * The open todos on other products that need one of them, and the products
   * those are on, each with how many; `hidden`, after a reader's cut, how many
   * are on products they can't see.
   */
  holdingUp: { count: number; products: { id: string; name: string; todos: number }[]; hidden?: number };
  /** Linked todos closed done since the month began, and the median whole days from filing to done. */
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
  return s.stage === "owner_told" ? `${days}, so its owner was told` : `${days}, so afk followed up once`;
}

/** The median of whole numbers, or null for none. */
export function medianDays(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}
