"use client";

import { useCallback, useLayoutEffect, useRef, useState, type HTMLAttributes, type Ref } from "react";
import { cn } from "@/lib/utils";

/** Whether a box's content runs past it, either way, by more than rounding. */
export function overflows(el: HTMLElement): boolean {
  return el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
}

// One observer for every region on the page, since a transcript holds many
// code blocks and each would otherwise keep one of its own (AFK-730). An
// element can be watched by two regions, one nested in the other.
const watched = new WeakMap<Element, Set<() => void>>();
let observer: ResizeObserver | null = null;
function watch(el: Element, check: () => void): () => void {
  if (typeof ResizeObserver !== "function") return () => {};
  observer ??= new ResizeObserver((entries) => {
    for (const entry of entries) watched.get(entry.target)?.forEach((f) => f());
  });
  const ro = observer;
  // Its element children beside it: a box at its cap keeps its size while
  // what it holds grows, as a live log does.
  const targets = new Set<Element>();
  const add = (t: Element) => {
    if (targets.has(t)) return;
    targets.add(t);
    const checks = watched.get(t) ?? new Set();
    if (checks.size === 0) ro.observe(t);
    checks.add(check);
    watched.set(t, checks);
  };
  const drop = (t: Element) => {
    targets.delete(t);
    const checks = watched.get(t);
    checks?.delete(check);
    if (checks?.size === 0) ro.unobserve?.(t);
  };
  add(el);
  for (const child of Array.from(el.children)) add(child);
  const kept = keepChildren(el, add, drop, check);
  return () => {
    kept?.disconnect();
    for (const t of Array.from(targets)) drop(t);
  };
}

/**
 * A child added after the region mounts is watched as the first ones are,
 * and one taken out is let go (AFK-14902). A `pre`'s lines grow wider with
 * no box resized, so its text changing reads it again too.
 */
function keepChildren(el: Element, add: (t: Element) => void, drop: (t: Element) => void, check: () => void): MutationObserver | null {
  if (typeof MutationObserver !== "function") return null;
  const pre = el.tagName === "PRE";
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      if (r.target !== el) continue;
      r.addedNodes.forEach((n) => n instanceof Element && add(n));
      r.removedNodes.forEach((n) => n instanceof Element && drop(n));
    }
    if (pre) check();
  });
  mo.observe(el, pre ? { childList: true, subtree: true, characterData: true } : { childList: true });
  return mo;
}

/** Whether a key's target is a region this primitive drew, whose arrows scroll it: a card that takes the arrows lets them through there. */
export function isScrollRegion(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.hasAttribute("data-scroll-region");
}

/**
 * A box that scrolls on its own (AFK-2225): while its content is wider or
 * taller than it, it takes keyboard focus and is a region named for what it
 * holds, so a keyboard can scroll it too (WCAG 2.1.1, axe's
 * `scrollable-region-focusable`). While its content fits it is none of these,
 * so a short code block is no Tab stop. Its size is read as it mounts and
 * again whenever it or a child is resized, as a pane is, or a `pre`'s text
 * changes (AFK-14902).
 *
 * Its focus ring is afk's (3px of `--ring` at half, as `ui/button.tsx` draws
 * it) drawn inset, so a scroller it sits flush in can't clip it. It is an
 * outline rather than an inset box-shadow, which paints under what the box
 * holds: a table's cells, filled, hid it.
 *
 * Its name, `label` or the words `labelledBy` points at, is copy, held to the
 * UX standard's *An accessible name is copy*.
 */
export function ScrollRegion({
  as: Tag = "div",
  label,
  labelledBy,
  className,
  ref,
  children,
  ...rest
}: HTMLAttributes<HTMLElement> & {
  as?: "div" | "pre";
  /** Its name, where no words drawn beside it say it. */
  label?: string;
  /** The id of the words drawn beside it that name it, where they are markup rather than a string. */
  labelledBy?: string;
  ref?: Ref<HTMLElement | null>;
}) {
  const el = useRef<HTMLElement | null>(null);
  const [scrolls, setScrolls] = useState(false);
  const check = useCallback(() => {
    if (el.current) setScrolls(overflows(el.current));
  }, []);
  const setRef = useCallback(
    (node: HTMLElement | null) => {
      el.current = node;
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );
  // Read once as it mounts, and then only as it or a child resizes, or a
  // `pre`'s text changes: never after every render, which forced a layout
  // per frame of a long transcript (AFK-14902).
  useLayoutEffect(() => {
    if (!el.current) return;
    check();
    return watch(el.current, check);
  }, [check]);

  const Element = Tag as "div";
  return (
    <Element
      {...rest}
      ref={setRef as Ref<HTMLDivElement>}
      data-scroll-region=""
      tabIndex={scrolls ? 0 : undefined}
      role={scrolls ? "region" : undefined}
      aria-label={scrolls && !labelledBy ? label : undefined}
      aria-labelledby={scrolls ? labelledBy : undefined}
      className={cn("outline-hidden focus-visible:outline-solid focus-visible:outline-3 focus-visible:-outline-offset-3 focus-visible:outline-ring/50", className)}
    >
      {children}
    </Element>
  );
}
