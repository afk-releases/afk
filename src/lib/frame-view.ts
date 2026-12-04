/**
 * The view arithmetic both of afk's zooming frames share (AFK-11928): a C4
 * view's (`C4Frame.tsx`, AFK-3548) and a board's on a design's page
 * (`BoardZoom.tsx`). Each frame brings its own bounds, so a C4 view keeps
 * its 10% to 400% and may move until half its frame is empty, while a board
 * zooms from its fitted size and always covers its frame.
 */

/** Where the drawing sits in its frame: its zoom, and its top-left corner in the frame's pixels. */
export interface FrameView {
  scale: number;
  x: number;
  y: number;
}

/** What −, + and their keys zoom by. */
export const STEP = 1.25;
/** How far an arrow key moves the drawing, in the frame's pixels. */
export const NUDGE = 48;

/** The least and most a frame zooms its drawing to. */
export interface ScaleBounds {
  min: number;
  max: number;
}

export function clampScale(s: number, bounds: ScaleBounds): number {
  return Math.min(bounds.max, Math.max(bounds.min, s));
}

/** Zoomed to `scale`, held to `bounds`, about a point in the frame, so what is under it stays there. */
export function zoomAt(v: FrameView, scale: number, at: { x: number; y: number }, bounds: ScaleBounds): FrameView {
  const s = clampScale(scale, bounds);
  return { scale: s, x: at.x - ((at.x - v.x) * s) / v.scale, y: at.y - ((at.y - v.y) * s) / v.scale };
}

/**
 * Kept in reach: the drawing may move until `slack` of the frame is empty on
 * a side, and no further, so a slack of 0.5 leaves half the frame empty at
 * most and a slack of 0 keeps a drawing larger than its frame covering it.
 */
export function clampView(
  v: FrameView,
  frame: { w: number; h: number } | null,
  size: { w: number; h: number } | null,
  slack = 0.5,
): FrameView {
  if (!frame || !size) return v;
  const axis = (at: number, room: number, drawn: number) => {
    const lo = Math.min(0, room - drawn) - room * slack;
    const hi = Math.max(0, room - drawn) + room * slack;
    return Math.min(hi, Math.max(lo, at));
  };
  return { scale: v.scale, x: axis(v.x, frame.w, size.w * v.scale), y: axis(v.y, frame.h, size.h * v.scale) };
}
