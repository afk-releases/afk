/**
 * Whether a transcript is following its own bottom — the rule behind
 * `SessionPanel`'s pin, kept pure so each case can be stated as tests
 * (jsdom has no layout, so a mounted panel reports every height as 0).
 *
 * The subtlety this exists for: a `scroll` event is dispatched a frame after
 * the scroll it reports, and a replaying transcript grows in that frame. So
 * the handler's own geometry is *newer* than its event — the panel scrolls to
 * a bottom that has since moved, and a naive "am I within 40px of the end?"
 * reads its own catch-up as the user walking away. AFK-15: opening a
 * 5,780-event session landed 44,000px short, because the pin turned itself
 * off 500ms in and the effect that follows the bottom never ran again.
 *
 * So the rule asks which way first. You leave the bottom by moving up; you
 * rejoin it by arriving at it. Growth below you never moves you up, and the
 * panel's own write is always toward the bottom, so a downward move that lands
 * short is the one case that must change nothing: it is the catch-up in
 * progress.
 *
 * Which way is not enough on its own (AFK-9618). At a turn's end the content
 * can shrink before it grows, in separate layouts: the shrink clamps the view
 * up, and WebKit delivers that scroll event late, after the growth has laid
 * out, so it reads as a move up that left the view short of the end. So a move
 * up asks who, as far as the page can tell: a person's own input on the
 * transcript (wheel, touch, a key, a press on its scrollbar) until the scroller
 * has been still a moment makes it theirs, and lets go; a move up with no input
 * that came with a change in size since the last event is layout, and keeps
 * the pin; a move up with neither (find-in-page, a focus reveal) still lets go.
 */

/**
 * How close to the end still counts as the end. Generous enough to survive a
 * part-rendered final row, small enough that a deliberate scroll off the
 * bottom is never mistaken for staying.
 */
export const PIN_SLACK = 40;

/** The scroller's geometry, as read inside the event. */
export interface ScrollView {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** What the panel knows of a scroll event beyond the geometry. */
export interface ScrollCause {
  /** a person's input on the transcript led to it, and the scroller has not yet been still */
  person: boolean;
  /** the content or the scroller was resized a moment before the event */
  resized: boolean;
}

/**
 * The pin after a scroll event: `pinned` and `last` are what they were before
 * it, `view` is the scroller as it reads now.
 */
export function nextPinned(
  pinned: boolean,
  last: ScrollView,
  view: ScrollView,
  cause: ScrollCause,
): boolean {
  if (atEnd(view)) return true;
  if (view.scrollTop >= last.scrollTop) return pinned;
  if (cause.person) return false;
  const resized =
    cause.resized ||
    view.scrollHeight !== last.scrollHeight ||
    view.clientHeight !== last.clientHeight;
  return resized ? pinned : false;
}

/** Whether the view is within `PIN_SLACK` of the end. */
export function atEnd(view: ScrollView): boolean {
  return view.scrollHeight - view.scrollTop - view.clientHeight < PIN_SLACK;
}
