/* ---------- the ready sweep's held stretches ---------- */

/**
 * What the ready sweep records each time a product's hold changes
 * (AFK-5364): a row with a `hold` opens a stretch of ready work with no
 * start, held so until the product's next row; one with `ended` closes it.
 */
export interface SweepHold {
  productId: string;
  at: string;
  /** The afk release that wrote it (`installedVersion`); null on a dev server. */
  release: string | null;
  /** The hold's kind (`admission.ts`), `threw` where the start itself failed, or null on a row that ends a stretch. */
  hold: string | null;
  /** The hold's line at the stretch's first tick, as a queued card says it. */
  line: string | null;
  /** The todo whose hold it is (its product's head, as the tick tried it), where one was tried. */
  ref: string | null;
  /** How much of the product's work the tick could have started. */
  waiting: number;
  /** On a row that ends a stretch: a fresh Do started, or no work was left ready. */
  ended: "started" | "none-ready" | null;
}
