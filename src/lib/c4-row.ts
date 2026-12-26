/**
 * How many C4 shapes a frame draws in a row (AFK-14969). Mermaid's C4
 * layout puts `c4ShapeInRow` shapes in a row and `c4BoundaryInRow`
 * boundaries side by side, 4 and 2 unless a source says otherwise, so a
 * view never filled a frame wider than four shapes. A row of n shapes
 * measures 316n + 24px at 100% once framed, so a frame holds the most n
 * whose row fits it at 80%, the least a view opens at (`openScale` in
 * `C4Frame.tsx`), and never fewer than Mermaid's own four. Mermaid itself
 * also wraps a row at `screen.availWidth`, so a view drawn more than four a
 * row is drawn with that limit lifted (`wideRows`), and one drawn four a
 * row keeps it, as on a phone, where it wraps at the screen as it always did.
 * A Deployment view takes no count and keeps the limit: Mermaid halves the
 * screen's width for each level of boundaries side by side, which squeezes
 * its places narrow, and any count past four drew the large fixture's wider
 * than that.
 *
 * A grouped view (AFK-14988), the writer's in `architecture-views.ts`, stacks its
 * boundaries one a row at every count, so the parts that call the product
 * sit above it and never beside it, and takes the count wherever it is
 * written, a Deployment place's among them.
 */

import { setsOwnLayout } from "./architecture-views";

/** A framed row of n shapes at 100%: 316n + 24px. */
const SHAPE_WIDTH = 316;
const ROW_EDGE = 24;
/** The least a view opens at on a desk, so a row of the count always fits the frame there. */
const OPEN_SCALE = 0.8;
/** Mermaid's own count, which a narrow frame keeps. */
export const LEAST_SHAPES = 4;
/** Shapes across the widest a view draws at Mermaid's own counts: two boundaries of four. */
const ACROSS = LEAST_SHAPES * 2;

/** The most shapes a row of a frame this wide holds at 80%, never fewer than four. */
export function shapesInRow(frameWidth: number): number {
  const most = Math.floor((frameWidth / OPEN_SCALE - ROW_EDGE) / SHAPE_WIDTH);
  return Math.max(LEAST_SHAPES, most);
}

/** Boundaries side by side, so boundaries and their shapes stay as narrow as Mermaid's two of four: 2 at four shapes, 1 past it. */
export function boundariesInRow(shapes: number): number {
  return Math.max(1, Math.floor(ACROSS / shapes));
}

const DEPLOYMENT = /^\s*C4Deployment\b/m;

/** Whether a frame sets the count on this view: a grouped one always, and otherwise not where the source sets its own layout, nor on a Deployment view. */
const takesCount = (source: string, grouped: boolean) => grouped || (!setsOwnLayout(source) && !DEPLOYMENT.test(source));

/**
 * The source as a frame of that count draws it: with `UpdateLayoutConfig`
 * added at its end, unless the source sets its own or is a Deployment
 * view, which keep theirs. A grouped source draws one boundary a row.
 * Nothing where the count isn't known yet.
 */
export function withRow(source: string, shapes: number | null, grouped = false): string | null {
  if (shapes === null) return null;
  if (!takesCount(source, grouped)) return source;
  const boundaries = grouped ? 1 : boundariesInRow(shapes);
  return `${source.replace(/\s+$/, "")}\n  UpdateLayoutConfig($c4ShapeInRow="${shapes}", $c4BoundaryInRow="${boundaries}")\n`;
}

/** Whether a view drawn at this count wraps its rows at the count alone, past the screen's width: only where it adds its own count, and that is past four. */
export function wideRows(source: string, shapes: number | null, grouped = false): boolean {
  return shapes !== null && shapes > LEAST_SHAPES && takesCount(source, grouped);
}

/** The count an Architecture's frames share, and the frame in full screen that told it, where one did. */
export interface RowFit {
  shapes: number | null;
  fullFrame: string | null;
}

/**
 * The shared count once a frame tells its own: a frame in full screen sets
 * it while it is there, and any other frame only while none is, so a
 * narrower frame behind full screen never shrinks the view in it. A
 * frame leaving full screen tells its count on the page, which sets it.
 */
export function nextFit(was: RowFit, frame: string, shapes: number, full: boolean): RowFit {
  if (full) return { shapes, fullFrame: frame };
  if (behindFull(was, frame)) return was;
  return { shapes, fullFrame: null };
}

/** Whether another of the Architecture's frames is in full screen, so this one, beneath it, tells and places nothing. */
export function behindFull(fit: RowFit, frame: string): boolean {
  return fit.fullFrame !== null && fit.fullFrame !== frame;
}
