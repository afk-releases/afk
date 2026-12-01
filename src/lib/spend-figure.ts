import { sharedLedger } from "@/lib/store/bound/limit-readings";
import { rollupSpend } from "@/lib/store/bound/spend";
import type { SpendFigure } from "@/lib/domain/chrome-status";
import type { HarnessSession } from "@/lib/domain/sessions";
import { shareRollup } from "@/lib/spend-pricing";
import type { SharedLedger, SpendQuery } from "@/lib/store";

/**
 * What a piece of work has cost, both ways, for the panes that say so
 * (AFK-318): dollars from the ledger (AFK-315) and a share of the weekly limit
 * from the share rule (AFK-316). The panes do no arithmetic — the figure
 * arrives as it is drawn — and this does none of its own: it asks the one
 * read those todos own and adds up what it answers.
 *
 * The read it takes, so a test hands it a store's without a database module.
 */
export interface SpendReads {
  sharedLedger: (query: Omit<SpendQuery, "by">, now?: string) => Promise<SharedLedger>;
}

/**
 * `null` where nothing is recorded, which is how a pane knows to draw no line
 * at all.
 *
 * **Asked over the work's whole life, not the current window.** A todo or an
 * exploration is routinely older than the week now running; each row is
 * priced on its own window's rate and the windows are added, so the percent
 * is the sum of the weeks it was spent in. One read of the work's own rows
 * answers all of it (AFK-722): the dollars, the sessions, the share and
 * whether it all fell this week.
 *
 * With no window on the board at all — no reading has ever been stored — there
 * is nothing to price a row against. The dollars are still true, so they are
 * drawn alone (`percent: null`).
 */
export async function spendFigureFrom(
  reads: SpendReads,
  query: Omit<SpendQuery, "by" | "from" | "to">,
  now: string = new Date().toISOString(),
): Promise<SpendFigure | null> {
  const to = new Date(Date.parse(now) + 1).toISOString();
  const { lines, weeks } = await reads.sharedLedger({ ...query, to }, now);
  if (lines.length === 0) return null;
  const [total] = shareRollup(lines, []);
  if (!(total.costUsd > 0)) return null;
  // "This week" is a claim about where the money fell: true only if nothing in
  // the query was spent before the window now running began. Each account's
  // week begins at its own time (AFK-429), so each account's rows are
  // checked against that account's own window.
  const thisWeek =
    weeks.length > 0 &&
    weeks.every((w) => lines.every((l) => l.accountId !== w.accountId || Date.parse(l.at) >= Date.parse(w.startsAt)));
  // A share of nothing reads the same as no share: neither is drawn.
  const percent = total.points !== null && total.points > 0 ? total.points : null;
  return {
    costUsd: total.costUsd,
    percent,
    approx: total.approx || percent === null,
    // Distinct over the whole life: one session that ran across a reset is one.
    sessions: total.sessions,
    thisWeek,
  };
}

/** A todo's, an epic's or one session's figure, off the live store. */
export async function spendFigure(query: Omit<SpendQuery, "by" | "from" | "to">): Promise<SpendFigure | null> {
  return await spendFigureFrom({ sharedLedger }, query);
}

/**
 * Set each session's own cost on it, for the history dropdown's rows and a
 * role's Sessions tab. One rollup by session for the whole list rather than
 * one per row, reading only the listed sessions' rows (AFK-2961), so a page
 * costs what it lists, never the scope's whole history; the scope still
 * keeps only what was spent within it. `source: "session"` so a row is what
 * its turns cost: an eval a session started carries that session's id, and
 * belongs to the todo's headline. An empty list reads nothing.
 */
export async function withSessionSpend(
  sessions: HarnessSession[],
  scope: { todoId: string } | { productId: string },
): Promise<HarnessSession[]> {
  if (sessions.length === 0) return sessions;
  const sessionIds = sessions.map((s) => s.id);
  const cost = new Map(
    (await rollupSpend({ ...scope, sessionIds, by: ["session"], source: "session" })).map((b) => [b.sessionId, b.costUsd]),
  );
  return sessions.map((s) => (cost.has(s.id) ? { ...s, spendUsd: cost.get(s.id) } : s));
}
