"use client";

import { useEffect, useState } from "react";

/**
 * Whether anybody is using this page (AFK-2328): a visible tab with no input
 * for five minutes is idle, and an idle page is a minute behind at most and
 * says nothing about it (the UX standard's rule).
 *
 * A tab left open on a desk, or in a session's browser after its last call,
 * is visible, so the hidden-tab rule (AFK-718) never reached it, and it
 * refetched every view it mounted on every nudge, all night. While idle, the
 * live channel drops nudges (`live-client.ts`) and every poll slows to the
 * minute (`paced`); the first input after it catches every view up at once.
 *
 * **What counts as input** is what a person does: a key, a press, a touch, a
 * wheel, a pointer whose position changed (a browser can fire a move while
 * the pointer stands still), and focus coming to the window or moving within
 * it, which is how a screen reader's moves show. Never focus the page's own
 * script moves (AFK-3107): a question card arriving on an idle tab focuses
 * itself, and that woke the page, so it counted as watching the very session
 * whose card should have buzzed. Every such move goes through
 * `HTMLElement.prototype.focus` (React's `autoFocus`, base-ui's dialogs and
 * a component's own call alike), which a screen reader's never does, so a
 * `focusin` arriving inside one is the page's. Never a scroll event by
 * itself: the page makes those too, and a transcript following its output
 * would keep a tab awake for ever. A person's own scroll arrives as one of
 * the others anyway. Being shown again is not input here: `live-client.ts`
 * catches up on that by itself, and calls `stir` so it is counted.
 */

/** How long without input before a visible page is idle. */
export const IDLE_AFTER_MS = 5 * 60_000;

/** The slowest an idle page's reads may be: once a minute, channel up or down. */
export const IDLE_POLL_MS = 60_000;

const watchers = new Set<(idle: boolean) => void>();

let idle = false;
let lastInput = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
let listening = false;
let pointer: { x: number; y: number } | null = null;
/** How deep in the page's own `focus()` calls we are: a `focusin` then is the page's, not a person's. */
let scriptedFocus = 0;

/** Is this page idle right now? */
export function pageIdle(): boolean {
  return idle;
}

/** `ms`, or the minute where the page is idle and `ms` is quicker. */
export function paced(ms: number): number {
  return idle ? Math.max(ms, IDLE_POLL_MS) : ms;
}

function setIdle(next: boolean): void {
  if (idle === next) return;
  idle = next;
  for (const watcher of [...watchers]) watcher(next);
}

/** Wait out the threshold from the last input, and go idle at its end. */
function arm(): void {
  if (timer) clearTimeout(timer);
  const left = lastInput + IDLE_AFTER_MS - Date.now();
  timer = setTimeout(() => {
    timer = null;
    if (Date.now() - lastInput >= IDLE_AFTER_MS) setIdle(true);
    else arm();
  }, Math.max(left, 0));
  timer.unref?.();
}

/**
 * Somebody is here. Cheap on every event: the timer is only re-armed where
 * the page was idle, and otherwise checks the time when it fires.
 */
export function stir(): void {
  lastInput = Date.now();
  if (!idle) return;
  setIdle(false);
  arm();
}

function onPointerMove(event: PointerEvent): void {
  const moved = !pointer || pointer.x !== event.clientX || pointer.y !== event.clientY;
  pointer = { x: event.clientX, y: event.clientY };
  if (moved) stir();
}

function onFocusIn(): void {
  if (scriptedFocus === 0) stir();
}

/** Note each `focus()` the page's script makes, so the `focusin` it fires isn't taken for a person. */
function noteScriptedFocus(): void {
  if (typeof HTMLElement === "undefined") return;
  const focus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function (this: HTMLElement, options?: FocusOptions) {
    scriptedFocus++;
    try {
      return focus.call(this, options);
    } finally {
      scriptedFocus--;
    }
  };
}

const INPUTS = ["keydown", "pointerdown", "touchstart", "wheel"] as const;

function listen(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  lastInput = Date.now();
  const opts = { capture: true, passive: true };
  for (const type of INPUTS) window.addEventListener(type, stir, opts);
  window.addEventListener("focusin", onFocusIn, opts);
  noteScriptedFocus();
  window.addEventListener("pointermove", onPointerMove, opts);
  // Captured on the window, `focus` is every element's too: only the
  // window's own is somebody coming back to it.
  window.addEventListener("focus", (event) => {
    if (!(event.target instanceof Element)) stir();
  }, opts);
  arm();
}

/**
 * Hear the page go idle or come back, until the returned function is
 * called. The first watcher starts reading input; until one does, nothing
 * here runs.
 */
export function watchIdle(watcher: (idle: boolean) => void): () => void {
  watchers.add(watcher);
  listen();
  return () => {
    watchers.delete(watcher);
  };
}

/** Whether the page is idle, as state, for a view that times a poll of its own. */
export function useIdle(): boolean {
  const [isIdle, setIsIdle] = useState(idle);
  useEffect(() => {
    setIsIdle(idle);
    return watchIdle(setIsIdle);
  }, []);
  return isIdle;
}
