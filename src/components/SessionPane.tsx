"use client";

import { useUrlState } from "@/lib/client-data";
import { useSplitter } from "./Splitter";

/**
 * The pane's own splitter settings. One width for every session pane — the
 * pane is the same thing everywhere — and a floor under the document column
 * beside it, so a drag can never crush the thing you are steering.
 */
const SPLITTER = {
  axis: "x",
  side: "end",
  min: 300,
  max: 900,
  initial: 420,
  storageKey: "sessionPaneW",
  otherMin: 360,
  label: "Resize session pane",
} as const;

/** Search param naming the open session — `new` for the composer. */
export const SESSION_PARAM = "session";

/**
 * The open session, or null when the pane is collapsed. Read by both the pane
 * (for its layout) and its contents (for what to render) — cheaper than
 * threading it through, and it keeps one source of truth: the URL.
 */
export function useSessionUrlState() {
  return useUrlState(SESSION_PARAM, null);
}

/**
 * The session column and the divider that sizes it — the right-hand pane
 * beside a product's Todos tab and Activity's board, the two surfaces where a
 * session belongs to a todo. Explorations carry their transcript in a column
 * layout of their own (AFK-148). Renders both siblings so the handle always
 * sits immediately left of the pane inside the page's `lg:flex-row` split.
 *
 * The divider is the app's one Splitter, the same control the docs tree and
 * the todo master column use; only the bounds and the storage key differ.
 *
 * Below `lg` the pane stops being a share of the height and becomes a
 * mini-player: a one-line strip pinned under the page, which expands to a
 * full-screen overlay. `?session=` in the URL is what says which — so Back
 * and edge-swipe close the overlay, and a session deep-links.
 *
 * `whenCollapsed` is what a surface says about that strip. `strip` is the
 * mini-player, right where the page owns a session of its own. `hidden` takes
 * the pane off a small screen entirely, for a surface where a session belongs
 * to whatever you drilled into rather than to the page — Activity, where the
 * session is the selected card's, and a strip would be pinning one card's
 * transcript under a board of twenty.
 */
export default function SessionPane({
  children,
  whenCollapsed = "strip",
}: {
  children: React.ReactNode;
  whenCollapsed?: "strip" | "hidden";
}) {
  const [openSession] = useSessionUrlState();
  const expanded = openSession !== null;
  const { size: width, panelRef, separator } = useSplitter(SPLITTER);

  return (
    <>
      {separator}
      <div
        ref={panelRef}
        style={{ "--session-pane-w": `${width}px` } as React.CSSProperties}
        className={`min-w-0 shrink-0 flex flex-col overflow-hidden border-border lg:static lg:inset-auto lg:z-auto lg:h-auto lg:border-t-0 lg:border-l lg:w-[var(--session-pane-w)] ${
          expanded
            ? // Over everything, nav bar included: steering a session from a
              // phone wants every pixel. `viewport-fit: cover` means the
              // bottom edge reaches into the home indicator, so pad past it or
              // the composer sits under it.
              "fixed inset-0 z-40 bg-background pb-[env(safe-area-inset-bottom)] lg:pb-0"
            : whenCollapsed === "hidden"
              ? "max-lg:hidden"
              : "border-t"
        }`}
      >
        {children}
      </div>
    </>
  );
}
