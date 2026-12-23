import type { PgDb } from "./connection";
import { prepareQuietly } from "./connection";
import type { PageWaitBand, PageWaitEngine, PageWaitMeasure, PageWaitReport } from "../domain/page-waits";

/**
 * How long a session's page kept people waiting in their own browsers
 * (AFK-14906): a row per wait, an opening's or a key's, with the engine, the
 * viewport class and the transcript's band of rows, and never a person, a
 * session or a word. `/api/page-waits` writes only people's reports
 * (`isAutomated`), and `pageWaitFigures` is the read the tech lead and the
 * hub's live check take Q1 and Q2 from. The browser errors' clock deletes
 * waits past 90 days (`browser-errors-sweep.ts`, AFK-14930).
 */

/** One bucket of `pageWaitFigures`: a measure's waits on one UTC day, in one engine and band. */
export interface PageWaitFigure {
  /** The UTC day, `YYYY-MM-DD`. */
  day: string;
  measure: PageWaitMeasure;
  engine: PageWaitEngine;
  band: PageWaitBand;
  count: number;
  /** Milliseconds, interpolated as `percentile_cont` reads them. */
  p50: number;
  p95: number;
}

export function makePageWaits(db: PgDb) {
  const stmts = {
    // Quiet (AFK-503): no page reads this table, and a nudge per report would
    // have every open page refetch while anyone types.
    insert: prepareQuietly(
      db,
      `
      INSERT INTO page_waits (at, measure, engine, viewport, band, ms)
      SELECT @at, @measure, @engine, @viewport, @band, w::float8
        FROM jsonb_array_elements_text(@ms::jsonb) AS w
    `,
    ),
    figures: db.prepare(`
      SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, measure, engine, band,
             COUNT(*)::int AS count,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) AS p50,
             percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95
        FROM page_waits
       WHERE (@from::timestamptz IS NULL OR at >= @from::timestamptz)
         AND (@to::timestamptz IS NULL OR at < @to::timestamptz)
       GROUP BY 1, measure, engine, band
       ORDER BY 1, measure, engine, band
    `),
    // Quiet, as the insert is: no page reads this table. On `idx_page_waits_at`.
    deleteBefore: prepareQuietly(db, `DELETE FROM page_waits WHERE at < @before`),
  };

  /** Store each wait one report carries, stamped now. */
  async function recordPageWaits(report: PageWaitReport, at = new Date().toISOString()): Promise<void> {
    for (const g of report.waits) {
      await stmts.insert.run({
        at,
        measure: g.measure,
        engine: report.engine,
        viewport: report.viewport,
        band: g.band,
        // An array goes as JSON text (Verification standard 1.2.10).
        ms: JSON.stringify(g.ms),
      });
    }
  }

  /**
   * Each measure's p50, p95 and count by UTC day, engine and band in
   * `[from, to)`, oldest day first. Both bounds are optional here: unbounded,
   * it is every wait kept; `/api/page-waits` gives `from` a default.
   */
  async function pageWaitFigures(query: { from?: string; to?: string } = {}): Promise<PageWaitFigure[]> {
    const rows = (await stmts.figures.all({ from: query.from ?? null, to: query.to ?? null })) as PageWaitFigure[];
    return rows.map((r) => ({ ...r, p50: Number(r.p50), p95: Number(r.p95) }));
  }

  /** Delete every wait recorded before `before`; returns how many (AFK-14930). */
  async function deletePageWaitsBefore(before: string): Promise<number> {
    return (await stmts.deleteBefore.run({ before })).changes;
  }

  return { recordPageWaits, pageWaitFigures, deletePageWaitsBefore };
}
