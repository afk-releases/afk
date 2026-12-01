import { useEffect, useState } from "react";

/**
 * Where the visible part of the window actually is, which on a phone is not
 * where the layout viewport says.
 *
 * iOS does not resize the page when the keyboard opens; it shrinks the visual
 * viewport over the top of it. A sheet sized to `100dvh` therefore keeps its
 * key bar behind the keyboard, which is the one place a key bar must not be.
 * So the sheet is sized to `visualViewport` and offset by however far iOS has
 * scrolled it.
 */
export function useKeyboardInset(): { top: number; height: number; keyboard: boolean } | null {
  const [inset, setInset] = useState<{ top: number; height: number; keyboard: boolean } | null>(
    null,
  );

  useEffect(() => {
    const vv = window.visualViewport;
    // No `visualViewport` — a desktop browser old enough to be surprising, or
    // a test environment. The sheet falls back to the layout viewport, which
    // is right everywhere a keyboard does not overlap.
    if (!vv) return;
    const read = () =>
      setInset({
        top: vv.offsetTop,
        height: vv.height,
        // A keyboard, rather than a toolbar sliding away: iOS keyboards are
        // 250pt and up, and nothing else takes a third of the window.
        keyboard: window.innerHeight - vv.height > 150,
      });
    read();
    vv.addEventListener("resize", read);
    vv.addEventListener("scroll", read);
    return () => {
      vv.removeEventListener("resize", read);
      vv.removeEventListener("scroll", read);
    };
  }, []);

  return inset;
}
