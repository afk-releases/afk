"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/** Arrow-key nudge; shift multiplies it. */
const STEP = 16;

// A size must be applied before paint, or the panel visibly snaps from its
// default to the stored value on every page load.
const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

export interface SplitterSpec {
  /**
   * Which way the panels are stacked. `x` sizes a left/right panel and the
   * divider is a vertical hairline you drag sideways; `y` sizes a top/bottom
   * panel and the divider is a horizontal one you drag up and down.
   */
  axis: "x" | "y";
  /**
   * Which side of the divider the sized panel is on — left/top is `start`,
   * right/bottom is `end`.
   */
  side: "start" | "end";
  min: number;
  max: number;
  /** The size with nothing stored, and what a double-click returns to. */
  initial: number;
  /** localStorage key. One key per surface: a tree and a session pane are not the same width. */
  storageKey: string;
  /** Never let the drag crush the panel on the *other* side below this. */
  otherMin?: number;
  /** Read out by assistive tech, and the divider's tooltip. */
  label: string;
}

/**
 * The one draggable divider in the app: docs tree, todo master column, session
 * pane, and Activity's board-over-todo seam. A 9px grab band around a 1px
 * hairline that goes primary on hover and while dragging; double-click resets;
 * the two arrows along the axis nudge, ×4 with shift; Home and End jump to the
 * bounds. It is a `separator` with a live `aria-valuenow`, so a keyboard
 * reaches it and a screen reader says where it is.
 *
 * The uses differ only in which axis is split, which side is sized, the bounds,
 * and the key the size persists under — so they are arguments, not four
 * components. Before this there were three: a bare hairline the tree could not
 * resize at all, a pointer-only drag on the todo column, and this behaviour on
 * the session pane; the same control behaved differently depending on which one
 * you happened to grab.
 *
 * `useSplitter` owns the size and hands back the props for the divider; the
 * caller owns the panel, because a panel is a flex child of a layout only the
 * caller knows, and passing that layout through here would be the wrong seam.
 * Drag distance is measured from the container's live edge rather than the
 * window's — the page sits inside other chrome, and the two must not disagree.
 *
 * **The far side keeps its floor at every width** (AFK-8427). The size drawn
 * is the size chosen cut to what the container leaves past `otherMin`, read
 * again whenever the container resizes, so a size stored on a wider window,
 * or the starting one, never takes the far side under its floor. Only a
 * drag, a key or a double-click stores a size, never what a cut gave, so the
 * width a person chose comes back once there is room; `aria-valuenow` reads
 * the size drawn.
 *
 * **`aria-orientation` names the divider, not the split.** A separator between
 * a left and a right panel is itself vertical, which is why the `x` axis reads
 * `vertical` and the `y` axis reads `horizontal`.
 */
export function useSplitter(spec: SplitterSpec, chosenSize?: ChosenSize) {
  const { axis, side, min, max, initial, otherMin, label } = spec;
  const own = useChosenSize(spec);
  const { chosen, setChosen, persist } = chosenSize ?? own;
  const [dragging, setDragging] = useState(false);
  // The sized panel, so the drag can measure against its container.
  const panelRef = useRef<HTMLDivElement>(null);
  const horizontal = axis === "x";

  // The container, watched, so a stored or starting size is cut to what it
  // leaves as the window narrows or a column opens beside the far side.
  const [box, setBox] = useState<HTMLElement | null>(null);
  const [extent, setExtent] = useState<number | null>(null);
  useIsomorphicLayoutEffect(() => {
    const next = containerOf(panelRef.current);
    if (next !== box) setBox(next);
  });
  useIsomorphicLayoutEffect(() => {
    if (!box) return;
    const read = () => setExtent(horizontal ? box.clientWidth : box.clientHeight);
    read();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(read);
    watch.observe(box);
    return () => watch.disconnect();
  }, [box, horizontal]);

  // What is drawn: the size chosen, cut to fit. The chosen one is kept, so it
  // comes back once the container has room for it again.
  const size = fit(chosen, { min, max, otherMin }, extent);

  /** A size a person sets, cut to the live container, so the other side always survives. */
  const clamp = useCallback(
    (w: number) => {
      const container = containerOf(panelRef.current);
      const live = horizontal ? container?.clientWidth : container?.clientHeight;
      return fit(w, { min, max, otherMin }, live ?? null);
    },
    [min, max, otherMin, horizontal],
  );

  function startDrag(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    setDragging(true);

    // Capture keeps the cursor and events with the handle while dragging; the
    // window listeners below are what actually drive it, so a browser that
    // refuses the capture still resizes.
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // no live pointer to capture (synthetic events); window listeners suffice
    }

    const box = panelRef.current?.parentElement?.getBoundingClientRect();
    const edge = horizontal
      ? side === "end"
        ? (box?.right ?? window.innerWidth)
        : (box?.left ?? 0)
      : side === "end"
        ? (box?.bottom ?? window.innerHeight)
        : (box?.top ?? 0);

    // The pointer will travel over text; stop the drag selecting it.
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = horizontal ? "col-resize" : "row-resize";
    document.body.style.userSelect = "none";

    const onMove = (ev: PointerEvent) => {
      const along = horizontal ? ev.clientX : ev.clientY;
      setChosen(clamp(side === "end" ? edge - along : along - edge));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      setDragging(false);
      setChosen((w) => {
        persist(w);
        return w;
      });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    // The arrows mean "move the divider", not "grow the panel" — so which key
    // grows it depends on which side the panel is on.
    const step = (e.shiftKey ? STEP * 4 : STEP) * (side === "end" ? -1 : 1);
    const [less, more] = horizontal
      ? ["ArrowLeft", "ArrowRight"]
      : ["ArrowUp", "ArrowDown"];
    let next: number | null = null;
    if (e.key === less) next = clamp(size - step);
    else if (e.key === more) next = clamp(size + step);
    else if (e.key === "Home") next = clamp(side === "end" ? max : min);
    else if (e.key === "End") next = clamp(side === "end" ? min : max);
    if (next === null) return;
    e.preventDefault();
    setChosen(next);
    persist(next);
  }

  function reset() {
    const next = clamp(initial);
    setChosen(next);
    persist(next);
  }

  /**
   * The divider itself. Hidden below `lg`, where every one of these layouts
   * stacks or drills in and there is no second panel to size.
   */
  const separator = (
    <div
      role="separator"
      aria-orientation={horizontal ? "vertical" : "horizontal"}
      aria-label={label}
      aria-valuenow={Math.round(size)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={startDrag}
      onKeyDown={onKeyDown}
      onDoubleClick={reset}
      title={`${label} — drag to resize, double-click to reset`}
      className={`hidden lg:flex shrink-0 touch-none select-none z-10 outline-none group ${
        horizontal
          ? "w-[9px] -mx-[4px] cursor-col-resize justify-center self-stretch"
          : "h-[9px] -my-[4px] cursor-row-resize items-center"
      }`}
    >
      <div
        className={`${horizontal ? "w-px self-stretch" : "h-px w-full"} ${
          dragging ? "bg-primary" : "bg-border group-hover:bg-primary group-focus-visible:bg-primary"
        }`}
      />
    </div>
  );

  return { size, chosen, extent, dragging, panelRef, separator };
}

/** A splitter's chosen size: stored or starting, and set only by a person. */
export interface ChosenSize {
  chosen: number;
  setChosen: React.Dispatch<React.SetStateAction<number>>;
  persist: (w: number) => void;
}

/**
 * The size a person chose for a panel, read from storage after mount, apart
 * from the splitter that draws it: a layout of three columns reads one
 * column's choice into the other's bounds in the same render (Explorations'
 * list counts Details' chosen width), and hands it back to `useSplitter` to draw.
 */
export function useChosenSize(spec: Pick<SplitterSpec, "min" | "max" | "initial" | "storageKey">): ChosenSize {
  const { min, max, initial, storageKey } = spec;
  const [chosen, setChosen] = useState(initial);
  useIsomorphicLayoutEffect(() => {
    try {
      const stored = Number(localStorage.getItem(storageKey));
      if (stored >= min && stored <= max) setChosen(stored);
    } catch {
      // storage unavailable; keep the default
    }
  }, [storageKey, min, max]);
  const persist = useCallback(
    (w: number) => {
      try {
        localStorage.setItem(storageKey, String(Math.round(w)));
      } catch {
        // storage unavailable; the size just won't persist
      }
    },
    [storageKey],
  );
  return { chosen, setChosen, persist };
}

/**
 * A size cut to its bounds and to what its container leaves past `otherMin`:
 * the panel never goes past `max` or under `min`, and never takes the far
 * side under `otherMin` while the container can hold both floors. Where it
 * can't, the panel keeps its own `min` and the page gives way by its own
 * rule, as Explorations shows one at a time. A container not yet measured, or
 * 0 wide because it isn't drawn, cuts nothing.
 */
export function fit(
  w: number,
  bounds: Pick<SplitterSpec, "min" | "max" | "otherMin">,
  extent: number | null,
): number {
  const { min, max, otherMin } = bounds;
  const ceiling = extent && otherMin ? Math.min(max, Math.max(min, extent - otherMin)) : max;
  return Math.min(ceiling, Math.max(min, w));
}

/**
 * The box a panel's size is measured against: its parent, past any
 * `display: contents` wrapper, which draws no box and measures 0. Explorations'
 * list sits in one (`ScreenHost`), and measured against it, its divider ran
 * to the maximum.
 */
function containerOf(panel: HTMLElement | null): HTMLElement | null {
  let box = panel?.parentElement ?? null;
  while (box && getComputedStyle(box).display === "contents") box = box.parentElement;
  return box;
}
