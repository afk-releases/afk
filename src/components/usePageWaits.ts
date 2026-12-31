"use client";

import { useEffect, useRef, type RefObject } from "react";
import { viewportClass } from "@/lib/usage";
import { atEnd } from "@/lib/scroll-pin";
import {
  PAGE_WAIT_MS_MAX,
  PAGE_WAIT_PACE_MS,
  PAGE_WAIT_VALUES_MAX,
  bandOf,
  engineOf,
  isWait,
  type PageWaitBand,
  type PageWaitGroup,
  type PageWaitMeasure,
} from "@/lib/domain/page-waits";

/**
 * The browser's half of the page-wait reading (AFK-14906): how long a
 * session's page keeps a person waiting, sent as `UsageRecorder` sends a
 * view. What a report may say is `src/lib/domain/page-waits.ts`'s business; this
 * only times and sends.
 *
 * **One queue a page**, whichever panels are mounted: a value waits there
 * until a report may leave, at most one every {@link PAGE_WAIT_PACE_MS}, and
 * a timer is armed only while a value waits, so an idle page sends nothing.
 * A page that goes away sends what waits only where the pace allows, and
 * otherwise drops it.
 *
 * **A wait the page was hidden through is dropped.** A hidden tab draws no
 * frames, so the value would read the time it was hidden.
 *
 * Fire and forget, as `UsageRecorder` is: a report lost costs a value.
 */

/** Values waiting to leave, by measure and band. */
let pending: PageWaitGroup[] = [];
let count = 0;
/** When the last report left, on `performance.now()`'s clock. */
let sentAt = -Infinity;
let timer: ReturnType<typeof setTimeout> | null = null;
/** Bumped each time the page is hidden, so a wait can tell it was hidden through. */
let hides = 0;
let listening = false;

function send(waits: PageWaitGroup[]) {
  const engine = engineOf(navigator.userAgent);
  if (!engine) return;
  try {
    void fetch("/api/page-waits", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ engine, viewport: viewportClass(), waits }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // A browser without fetch keepalive, or one mid-unload: the report is lost.
  }
}

function flush() {
  timer = null;
  if (pending.length === 0) return;
  const waits = pending;
  pending = [];
  count = 0;
  sentAt = performance.now();
  send(waits);
}

function arm() {
  if (timer !== null || pending.length === 0) return;
  timer = setTimeout(flush, Math.max(0, sentAt + PAGE_WAIT_PACE_MS - performance.now()));
}

function listen() {
  if (listening) return;
  listening = true;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") hides++;
  });
  window.addEventListener("pagehide", () => {
    if (performance.now() - sentAt < PAGE_WAIT_PACE_MS) return;
    if (timer !== null) clearTimeout(timer);
    flush();
  });
}

/** Queue one wait, where the page wasn't hidden while it ran. */
function record(measure: PageWaitMeasure, band: PageWaitBand, ms: number, hidesAtStart: number) {
  if (hides !== hidesAtStart || document.visibilityState === "hidden") return;
  if (!isWait(ms) || count >= PAGE_WAIT_VALUES_MAX) return;
  const group = pending.find((g) => g.measure === measure && g.band === band);
  if (group) group.ms.push(ms);
  else pending.push({ measure, band, ms: [ms] });
  count++;
  arm();
}

/** Runs `then` after the next frame is drawn: a frame's callback, then a task after it. */
function afterFrame(then: () => void): () => void {
  let task: ReturnType<typeof setTimeout> | null = null;
  const frame = requestAnimationFrame(() => {
    task = setTimeout(then, 0);
  });
  return () => {
    cancelAnimationFrame(frame);
    if (task !== null) clearTimeout(task);
  };
}

/** A minute of frames at 60 a second: an opening checked this often and never drawn is dropped. */
const OPEN_FRAMES_MAX = 3600;

/** Whether an opening checked `frames` times since `start` has run past what is still being drawn. */
const expired = (frames: number, start: number) => frames > OPEN_FRAMES_MAX || performance.now() - start > PAGE_WAIT_MS_MAX;

/** The attribute each of the transcript's rows carries, holding the id of the item it draws last. */
export const ROW_ATTR = "data-row";

/** Whether the newest item's row is in the DOM and the transcript is at its end. */
function drawn(scroller: HTMLElement, newest: string | null): boolean {
  if (newest !== null && !scroller.querySelector(`[${ROW_ATTR}="${newest.replace(/["\\]/g, "\\$&")}"]`)) return false;
  return atEnd(scroller);
}

/** What the panel shows now, for what outlives a render: how many rows, and the newest one's id. */
interface Shown {
  rows: number;
  newest: string | null;
}

/** An opening being timed: `ms` once its newest row is drawn. */
interface Opening {
  sessionId: string;
  start: number;
  hides: number;
  /** nothing more to look for: drawn, or given up on */
  done: boolean;
  ms: number | null;
}

/** Record an opening once it is drawn and its rows are all there to count: its band is the whole transcript's. */
function settleOpening(o: Opening, whole: boolean, rows: number) {
  if (!whole || o.ms === null) return;
  record("open", bandOf(rows), o.ms, o.hides);
  o.ms = null;
}

/**
 * Times the opening. `ready` once there are rows to look for, and `whole`
 * once they are all there (AFK-15279): a long session's newest come first,
 * which is when a person can read it, and the rest a moment later.
 */
function useOpening({
  sessionId,
  ready,
  whole,
  now,
  scrollerRef,
}: {
  sessionId: string;
  ready: boolean;
  whole: boolean;
  now: RefObject<Shown>;
  scrollerRef: RefObject<HTMLElement | null>;
}) {
  // The clock starts at the first render for a session, before its rows mount.
  const opening = useRef<Opening | null>(null);
  if (opening.current?.sessionId !== sessionId) {
    opening.current = { sessionId, start: performance.now(), hides, done: false, ms: null };
  }
  const wholeNow = useRef(whole);
  wholeNow.current = whole;

  useEffect(() => {
    // Set in the render for this session, before any effect runs.
    const o = opening.current!;
    if (!ready || o.done) return;
    let cancel = () => {};
    let frame = 0;
    let frames = 0;
    const check = () => {
      const el = scrollerRef.current;
      // A minute's frames, or a minute: past it nothing is still being drawn.
      frames++;
      if (expired(frames, o.start)) {
        o.done = true;
        return;
      }
      if (!el || !drawn(el, now.current.newest)) {
        frame = requestAnimationFrame(check);
        return;
      }
      o.done = true;
      cancel = afterFrame(() => {
        o.ms = performance.now() - o.start;
        settleOpening(o, wholeNow.current, now.current.rows);
      });
    };
    frame = requestAnimationFrame(check);
    return () => {
      cancelAnimationFrame(frame);
      cancel();
    };
  }, [ready, sessionId, now, scrollerRef]);

  useEffect(() => settleOpening(opening.current!, whole, now.current.rows), [whole, now]);
}

/**
 * Times a session's page for the person reading it (AFK-14906):
 * - **an opening**, from the panel's first render for a session to the first
 *   frame where the newest item's row, found by its id, is in the DOM and the
 *   transcript's scroller is at its end, so it holds however the rows are
 *   drawn. Once per session the panel shows: a new session starts the clock
 *   again. A long session's newest rows come ahead of the rest (`partial`,
 *   AFK-15279): they end it, and its band waits for the whole transcript.
 * - **each key in the message box**, from its keydown to the frame after it,
 *   or the duration Event Timing gives that key where the browser reports one
 *   (only for an event of 16 ms or more, so a quicker key keeps its frame's
 *   reading).
 */
export function usePageWaits({
  sessionId,
  loading,
  partial = false,
  items,
  scrollerRef,
  inputRef,
}: {
  sessionId: string;
  loading: boolean;
  /** Whether `items` are only the newest rows, the whole transcript still on its way. */
  partial?: boolean;
  /** The transcript's items: their count is its band, and the last one's id finds the newest row. */
  items: readonly { id?: string }[];
  scrollerRef: RefObject<HTMLElement | null>;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const rows = items.length;
  // Read by the listeners and the frame loop, which outlive a render.
  const now = useRef<Shown>({ rows, newest: null });
  now.current = { rows, newest: items[rows - 1]?.id ?? null };

  useOpening({ sessionId, ready: rows > 0 && (partial || !loading), whole: !partial, now, scrollerRef });
  useEffect(listen, []);

  useEffect(() => {
    type Key = { at: number; timed: boolean; hides: number; band: PageWaitBand; ms: number | null; done: ReturnType<typeof setTimeout> | null; cancel: () => void };
    /** Each key until its frame or Event Timing reads it, in the order pressed: two keys can share a timeStamp. */
    const keys = new Set<Key>();
    const settle = (k: Key) => {
      if (!keys.has(k) || k.ms === null) return;
      keys.delete(k);
      record("key", k.band, k.ms, k.hides);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.target !== inputRef.current || e.target === null) return;
      const k: Key = { at: e.timeStamp, timed: false, hides, band: bandOf(now.current.rows), ms: null, done: null, cancel: () => {} };
      keys.add(k);
      k.cancel = afterFrame(() => {
        if (k.ms === null) k.ms = performance.now() - k.at;
        // Event Timing's entry for the key comes after its frame, where it comes at all.
        k.done = setTimeout(() => settle(k), KEY_SETTLE_MS);
      });
    };
    document.addEventListener("keydown", onKey, true);

    let observer: PerformanceObserver | null = null;
    if (typeof PerformanceObserver !== "undefined" && PerformanceObserver.supportedEntryTypes?.includes("event")) {
      observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.name !== "keydown") continue;
          const k = [...keys].find((key) => key.at === entry.startTime && !key.timed);
          if (!k) continue;
          k.timed = true;
          k.ms = entry.duration;
          if (k.done !== null) {
            clearTimeout(k.done);
            settle(k);
          }
        }
      });
      observer.observe({ type: "event", durationThreshold: 16, buffered: false } as PerformanceObserverInit);
    }
    return () => {
      document.removeEventListener("keydown", onKey, true);
      observer?.disconnect();
      for (const k of keys) {
        k.cancel();
        if (k.done !== null) clearTimeout(k.done);
        settle(k);
      }
    };
  }, [inputRef]);
}

/**
 * How long a key waits past its frame for Event Timing's entry: a browser
 * hands entries to observers after the frame they ended in, within a frame
 * or two.
 */
export const KEY_SETTLE_MS = 250;

/** Puts the page's queue back as a fresh page has it, for a test. */
export function resetPageWaits() {
  if (timer !== null) clearTimeout(timer);
  pending = [];
  count = 0;
  sentAt = -Infinity;
  timer = null;
  hides = 0;
}
