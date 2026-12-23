"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/**
 * What a windowed list needs around virtua (AFK-725). A long list mounts only
 * the rows near the viewport, and each row is memoised, so a refetch whose
 * rows did not change re-renders none of them — which takes the two things
 * here: callbacks whose identity never changes, and the list's offset inside
 * a scroller it shares with the controls above it.
 */

/**
 * A callback whose identity is fixed for the component's life and which
 * always runs the latest `fn` — so a memoised row can be handed one without
 * the row re-rendering every time its parent does. Only for event handlers:
 * calling it during render reads the previous render's `fn`.
 */
export function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const latest = useRef(fn);
  useLayoutEffect(() => {
    latest.current = fn;
  });
  return useCallback((...args: A) => latest.current(...args), []);
}

/**
 * How far below the top of `scrollRef`'s content `listRef` starts: virtua's
 * `startMargin` for a list that shares its scroller with a composer, chips or
 * a heading above it. Re-measured whenever anything in the scroller resizes.
 */
export function useStartMargin(
  listRef: React.RefObject<HTMLElement | null>,
  scrollRef: React.RefObject<HTMLElement | null>,
): number {
  const [margin, setMargin] = useState(0);
  // What it was last set to: a render that measures the same sets nothing, so
  // it costs no second render (AFK-14903).
  const set = useRef(0);
  useLayoutEffect(() => {
    const list = listRef.current;
    const scroller = scrollRef.current;
    if (!list || !scroller) return;
    const measure = () => {
      const top =
        list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      const next = Math.max(0, Math.round(top));
      if (next === set.current) return;
      set.current = next;
      setMargin(next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(measure);
    for (const child of Array.from(scroller.children)) watch.observe(child);
    watch.observe(scroller);
    return () => watch.disconnect();
  });
  return margin;
}

/**
 * A memoised row's relative time, kept moving on its own: the row skips the
 * renders a refetch would have given it, so "3 minutes ago" would otherwise
 * stand still. Ticks once a minute, only while mounted — which, windowed, is
 * only while near the viewport.
 */
export function useMinuteTick(): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 60_000);
    return () => clearInterval(t);
  }, []);
}

/**
 * An object of functions — `useTodoActions`'s, say — as one whose identity and
 * methods are fixed for the component's life, each running the latest
 * render's. The keys are read once: an object that grows a method later does
 * not get it here.
 */
export function useStableMethods<T extends Record<string, (...args: never[]) => unknown>>(obj: T): T {
  const latest = useRef(obj);
  useLayoutEffect(() => {
    latest.current = obj;
  });
  const [stable] = useState(
    () =>
      Object.fromEntries(
        Object.keys(obj).map((key) => [
          key,
          (...args: never[]) => (latest.current[key] as (...a: never[]) => unknown)(...args),
        ]),
      ) as T,
  );
  return stable;
}
