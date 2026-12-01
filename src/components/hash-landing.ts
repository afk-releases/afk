"use client";

import { useEffect, useRef, type RefObject } from "react";

/**
 * Anchors a section has been known by, each to the one it bears now: a push
 * already sent or an item already stored keeps the old link, so landing on it
 * puts the new name in the address bar (AFK-8560).
 */
const RENAMED: Record<string, string> = { "claude-accounts": "model-accounts" };

/**
 * Landing on the URL's anchor in a page whose sections draw after their data
 * arrives (Settings, and Metrics since AFK-2374). A link that navigates in
 * the client reaches the page before its target exists, so the browser's own
 * jump finds nothing: this watches `scroller` as it draws and brings the
 * anchor to its top once it is there.
 *
 * The anchor is held at the top for four seconds while the sections above it
 * are still drawing, and let go the moment the reader moves the page
 * themselves (a wheel, a touch, a key). A new hash lands afresh.
 *
 * `onDraw` runs on every change to what is drawn, before the landing, for a
 * page that reads its sections as they draw; `onLand` runs once per anchor.
 * An anchor RENAMED names is landed on by its new name, which replaces the
 * old in the address bar. It hands back the anchor last landed on, and `went`, for a page that moves
 * to a section itself: that section is the one landed on, and nothing holds.
 */
export function useHashLanding(
  scroller: RefObject<HTMLElement | null>,
  opts: { onDraw?: () => void; onLand?: (id: string) => void } = {},
): { landed: RefObject<string | null>; went: (id: string) => void } {
  const handlers = useRef(opts);
  handlers.current = opts;
  const landed = useRef<string | null>(null);
  const holding = useRef(false);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let release: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      handlers.current.onDraw?.();
      let hash = decodeURIComponent(window.location.hash.slice(1));
      const now = RENAMED[hash];
      if (now) {
        // In place, so Back still leaves the page rather than returning to the old name.
        window.history.replaceState(window.history.state, "", `#${now}`);
        hash = now;
      }
      if (!hash || (landed.current === hash && !holding.current)) return;
      const target = document.getElementById(hash);
      if (!target || !el.contains(target)) return;
      if (landed.current !== hash) {
        landed.current = hash;
        holding.current = true;
        clearTimeout(release);
        // Sections read their own data, so the page settles over a second or two.
        release = setTimeout(() => (holding.current = false), 4000);
        handlers.current.onLand?.(hash);
      }
      target.scrollIntoView({ block: "start" });
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-section", "id"] });
    const letGo = () => (holding.current = false);
    el.addEventListener("wheel", letGo, { passive: true });
    el.addEventListener("touchstart", letGo, { passive: true });
    window.addEventListener("keydown", letGo);
    const onHash = () => {
      landed.current = null;
      read();
    };
    window.addEventListener("hashchange", onHash);
    return () => {
      observer.disconnect();
      clearTimeout(release);
      window.removeEventListener("hashchange", onHash);
      el.removeEventListener("wheel", letGo);
      el.removeEventListener("touchstart", letGo);
      window.removeEventListener("keydown", letGo);
    };
  }, [scroller]);

  return {
    landed,
    went: (id) => {
      holding.current = false;
      landed.current = id;
    },
  };
}
