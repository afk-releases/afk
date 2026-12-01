import type { PgDb } from "./connection";
import { prepareQuietly } from "./connection";

/**
 * Which UI surfaces are used (AFK-660, part P4 of AFK-634's plan).
 *
 * The rest of the store records what sessions do; this is the one table
 * about what the person clicks. A row is a page view or a UI action, and it
 * carries a route pattern, an action name, a time and a viewport class —
 * never an id, a title or anything else a page shows. TODO-73 makes its cut
 * from two weeks of these rows: `usageCounts` is the read it queries, and
 * the raw table is there for any cut it would rather make itself.
 *
 * What a route and an action name look like is the client's business
 * (`usage.ts` in `src/lib`); the store only bounds them, so a stray caller
 * cannot write a paragraph into a row.
 */

export type UsageKind = "view" | "action";
export type UsageViewport = "phone" | "desktop";

export interface UsageEntry {
  kind: UsageKind;
  /** The route pattern — `/products/[id]?tab=todos`, never the id. */
  route: string;
  /** What was pressed; null on a page view. */
  action: string | null;
  viewport: UsageViewport;
  /** When. Defaults to now. */
  at?: string;
}

/** One bucket of `usageCounts`. */
export interface UsageCount {
  kind: UsageKind;
  route: string;
  /** Null on a page view. */
  action: string | null;
  viewport: UsageViewport;
  count: number;
  firstAt: string;
  lastAt: string;
}

/** Longest a route or an action name may be; longer is cut, not refused. */
export const USAGE_FIELD_MAX = 120;

const clip = (s: string) => s.slice(0, USAGE_FIELD_MAX);

export function makeUsage(db: PgDb) {
  const stmts = {
    // Quiet (AFK-503): no page reads this table, and a nudge per click would
    // have every open page refetch each time anyone navigates.
    insert: prepareQuietly(
      db,
      `
      INSERT INTO ui_usage (at, kind, route, action, viewport)
      VALUES (@at, @kind, @route, @action, @viewport)
    `,
    ),
    counts: db.prepare(`
      SELECT kind, route, action, viewport, COUNT(*) AS count,
             MIN(at) AS "firstAt", MAX(at) AS "lastAt"
        FROM ui_usage
       WHERE (@from::timestamptz IS NULL OR at >= @from::timestamptz)
         AND (@to::timestamptz IS NULL OR at < @to::timestamptz)
       GROUP BY kind, route, action, viewport
       ORDER BY count DESC, kind, route, action NULLS FIRST, viewport
    `),
    views: db.prepare(`
      SELECT COUNT(*)::int AS n FROM ui_usage
       WHERE kind = 'view' AND at >= @from::timestamptz AND at < @to::timestamptz
    `),
  };

  /** Store one page view or UI action. */
  async function recordUsage(entry: UsageEntry): Promise<void> {
    await stmts.insert.run({
      at: entry.at ?? new Date().toISOString(),
      kind: entry.kind,
      route: clip(entry.route),
      action: entry.kind === "view" || entry.action == null ? null : clip(entry.action),
      viewport: entry.viewport,
    });
  }

  /**
   * How often each surface was used in `[from, to)`, most used first. Both
   * bounds are optional: unbounded, it is every row ever recorded.
   */
  async function usageCounts(query: { from?: string; to?: string } = {}): Promise<UsageCount[]> {
    return (await stmts.counts.all({
      from: query.from ?? null,
      to: query.to ?? null,
    })) as UsageCount[];
  }

  /**
   * People's page views in `[from, to)` (AFK-2873): every row is a person's,
   * since `/api/usage` drops software's before it writes.
   */
  async function pageViews(query: { from: string; to: string }): Promise<number> {
    return ((await stmts.views.get(query)) as { n: number }).n;
  }

  return { recordUsage, usageCounts, pageViews };
}
