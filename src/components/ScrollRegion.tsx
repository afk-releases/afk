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
  // Its element children beside it: a box at its cap keeps its size while
  // what it holds grows, as a live log does.
  const targets = [el, ...Array.from(el.children)];
  for (const t of targets) {
    const checks = watched.get(t) ?? new Set();
    if (checks.size === 0) observer.observe(t);
    checks.add(check);
    watched.set(t, checks);
  }
  return () => {
    for (const t of targets) {
      const checks = watched.get(t);
      checks?.delete(check);
      if (checks?.size === 0) observer?.unobserve?.(t);
    }
  };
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
 * so a short code block is no Tab stop. Its size is read again on every
 * render and whenever it or a child is resized, as a pane is.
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
  // No deps: what it holds can grow past its cap with no resize, as a log does.
  useLayoutEffect(check);
  useLayoutEffect(() => (el.current ? watch(el.current, check) : undefined), [check]);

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
