/* ---------- references ---------- */

import type { RoleScope } from "./jobs";
import type { EpicPreview, ExplorationPreview, JourneyPreview, TodoPreview } from "./journeys";

/**
 * What a reference row is. Not the section it lands in: `todo` and `doc` are
 * mentions, `epic` is the Epic section's one row (AFK-215), the other three are
 * work. The kind picks the icon, and the icon
 * is the only thing on the row that says what it is — the heading says
 * something else.
 */
export type ReferenceKind = "todo" | "epic" | "doc" | "session" | "commit" | "pull_request" | "delivery" | "landing";

/**
 * One row under a todo, in the four slots the design draws: icon (from
 * `kind`), token, title, meta. Everything presentational is derived from
 * these by the component — the wire carries semantics, not classes.
 *
 * Two of its four sections come off this wire and two are built in the
 * browser from the board's own needs edges (AFK-189), so a field here may be
 * one only a client-built row ever sets. The shape is the row's, not the
 * endpoint's.
 */
export interface ReferenceRow {
  kind: ReferenceKind;
  /** Stable within a response, and the React key: `commit:ui:9fb8076`. */
  id: string;
  /** The mono token: a ref, a session mode, a short sha, `#212`. "" for none. */
  token: string;
  /** The one line: a todo/doc/session title, a commit subject, a PR title. */
  title: string;
  /** The muted right-hand column: a folder, a foreign product's name. "" for none. */
  meta: string;
  /** Where the row goes. null = nothing to open — a commit in a repo with no remote. */
  href: string | null;
  /** href leaves the app: the row draws the arrow and opens a new tab. */
  external: boolean;
  /**
   * What the Work trail sorts on, and what the two time columns are formatted
   * from client-side — a relative time baked server-side is wrong the moment
   * it is cached. null on rows that have no moment (todos, docs).
   */
  at: string | null;
  /** Which repo it came from, for the tooltip and the multi-repo title prefix. Commits and PRs only. */
  repo?: string;
  /** The scope a todo, document or session row is at (AFK-1131): what a reader's sight is checked against. */
  scope?: RoleScope | null;
  /** A row standing for this many items on products the reader can't see (AFK-1131): a count, with nothing to open. */
  hidden?: number;
  /** A closed todo: struck through at 60%, icon included. Todo rows only. */
  closed?: boolean;
  /**
   * A need whose todo closed as won't do: the meta word in peach, because it
   * can never be met on its own and only a human can clear it. Need rows
   * only, and never `closed` with it — an abandoned need is not spent.
   */
  abandoned?: boolean;
  /** Two lines at every width, its title under its token and meta: a request's, whose meta is its position with its team (AFK-14299). */
  stacked?: true;
  /** A session this instance can still stream: the pulsing dot. Session rows only. */
  live?: boolean;
  /** What the session's own turns cost (AFK-318); absent with nothing recorded. Session rows only. */
  spendUsd?: number;
  /** Which word the meta column carries, and which colour. Pull requests only. */
  prState?: "merged" | "open" | "closed" | "draft";
  /** A landing's state word, as Activity's picker says it (`landingStateWord`), which the meta column carries in its colour. Landing rows only (AFK-4952). */
  landingState?: "landed" | "conflict" | "failed" | "queued" | "running" | "open on GitHub" | "merged on GitHub";
  /** The word before the landing's moment, which the page words from `at`: "started", "asked", or none where it ended. Landing rows only. */
  momentWord?: "started" | "asked" | null;
}

/**
 * A thing that could not be looked at: one repo, one kind, one reason.
 *
 * A gap is not a failure. Rows that *were* found still render; the gap is the
 * footnote the design specifies, and only for the kind that could not be
 * checked.
 */
export interface ReferenceGap {
  repo: string;
  what: "commits" | "pull_requests";
  why: "no_checkout" | "no_remote" | "forge_unavailable" | "scan_failed" | "truncated";
}

/**
 * How many pull requests one `gh pr list` asks for. A repo with more than
 * this loses the oldest, so coming back with exactly this many files a
 * `truncated` gap — a cap that says so beats a cap that reads as an answer.
 */
export const PR_SCAN_LIMIT = 200;

/**
 * The footnote sentences, spelled here so no component invents its own
 * wording for the same fact.
 *
 * Collapsed by (kind, reason) rather than listed per repo. A product holding
 * one repo — the case the design draws — is unchanged: one gap, one sentence,
 * the repo named. A product holding twenty-one uncloned repos would otherwise
 * be forty-two footnotes under one heading, which is a wall of text saying
 * one thing. So the repo is named when there is exactly one and counted when
 * there are more, and the sentence stays a sentence at every size.
 */
export function referenceGapLines(gaps: ReferenceGap[]): string[] {
  const grouped = new Map<string, string[]>();
  for (const gap of gaps) {
    const key = `${gap.what}:${gap.why}`;
    grouped.set(key, [...(grouped.get(key) ?? []), gap.repo]);
  }
  return [...grouped].map(([key, repos]) => {
    const [what, why] = key.split(":") as [ReferenceGap["what"], ReferenceGap["why"]];
    const label = what === "commits" ? "Commits" : "Pull requests";
    // "gh unavailable" is about the tool, not about a repo, so it neither
    // names one nor counts them.
    const where =
      repos.length === 1 ? repos[0] : `${repos.length} repos`;
    const reason = {
      no_checkout: `no checkout on ${where}`,
      no_remote: `no remote on ${where}`,
      forge_unavailable: "gh unavailable",
      scan_failed: `the scan failed on ${where}`,
      truncated: `more than ${PR_SCAN_LIMIT} on ${where}`,
    }[why];
    return `${label} not checked — ${reason}`;
  });
}

/** GET /api/todos/[id]/references */
export interface TodoReferences {
  /** Todos and documents naming this todo. Todos first, then docs. */
  mentions: ReferenceRow[];
  /** Sessions, commits and pull requests, newest first, kinds interleaved. */
  work: ReferenceRow[];
  /**
   * `running` until this product has an index at all — the "Checking commits
   * and pull requests…" row. A refresh behind a settled index does not move
   * this back, or the row would flash on every poll.
   */
  scan: "running" | "settled";
  /** Only what could not be checked. Empty is the ordinary case. */
  gaps: ReferenceGap[];
  /** How many rows of each list are on products the reader holds no role on (AFK-1131), cut from it. */
  hidden?: { mentions: number; work: number };
  /** The product has more than one repo, so a commit's title takes a repo prefix. */
  multiRepo: boolean;
}

/**
 * GET /api/todos/[id]/preview — what a hover over a bare ref in prose shows.
 * A ref names a todo, an epic, the exploration that drew one (AFK-174,
 * AFK-205), or a journey (AFK-1850), and `names` says which, since the cards
 * share a ref and nothing else.
 */
export type RefPreview = TodoPreview | ExplorationPreview | EpicPreview | JourneyPreview;
