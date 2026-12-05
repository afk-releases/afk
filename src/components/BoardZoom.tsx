"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Minus, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Board } from "@/lib/designs";
import { NUDGE, STEP, clampView, zoomAt, type FrameView } from "@/lib/frame-view";

/**
 * A board on a design's page zooms inside its frame (AFK-11928, P2 of
 * AFK-11895's plan, boards 1, 2 and 6 of its design). The frame keeps its
 * place and size; the board zooms from its fitted size to C4Frame's 400% and,
 * once zoomed in, always covers the frame. A board is a cross-origin
 * sandboxed frame, so afk's own clear layer over it takes the gestures: ⌘ or
 * Ctrl with the wheel (a trackpad's pinch in Chromium), a drag, a pinch, and
 * the keys with focus on it. The layer's `touch-action` is `pan-y` at the
 * fitted size, so one finger still scrolls the page and the pinch is afk's,
 * and `none` once zoomed in, so one finger moves the board. A pinch that
 * starts anywhere else zooms the page, as ever.
 */

/** The most a board zooms to, C4Frame's own most. */
const MOST = 4;

/** A box's size in its own pixels. */
type Size = { w: number; h: number };

export interface BoardZoom {
  /** The board's stage, whose width sets the board's fitted size. */
  stage: RefObject<HTMLDivElement | null>;
  /** Where the board sits in its frame: its fitted view until it is zoomed in. */
  view: FrameView;
  /** The fitted size, the least it zooms to. */
  fitted: number;
  zoomed: boolean;
  /** Puts the board at `v`, held between its fitted size and 400% and covering its frame. */
  set: (v: FrameView) => void;
  /** Zooms about the frame's middle. */
  zoomBy: (factor: number) => void;
  fit: () => void;
}

/** `v` held to a board's bounds, or null where that is its fitted size. */
export function heldView(v: FrameView, fitted: number, box: Size | null, board: Size): FrameView | null {
  const scale = Math.min(MOST, Math.max(fitted, v.scale));
  if (scale <= fitted * 1.0001) return null;
  return clampView({ ...v, scale }, box, board, 0);
}

/** `v` with each axis the board doesn't fill centred in its box. */
export function centred(v: FrameView, box: Size | null, board: Size): FrameView {
  if (!box) return v;
  const axis = (at: number, room: number, drawn: number) => (drawn < room ? (room - drawn) / 2 : at);
  return { scale: v.scale, x: axis(v.x, box.w, board.w * v.scale), y: axis(v.y, box.h, board.h * v.scale) };
}

/** The least a board zooms to: its width's share of its box, or with `fill` the smaller of its width's and its height's. */
export function fittedScale(box: Size | null, board: Size, fill: boolean): number {
  if (!box) return 1;
  const wide = Math.max(box.w, 1) / board.w;
  return Math.min(1, fill ? Math.min(wide, Math.max(box.h, 1) / board.h) : wide);
}

/**
 * A board's zoom in its stage. On the page the stage takes the board's
 * proportions and the board fits its width; with `fill`, as in a board full
 * screen (AFK-11930), the stage is whatever room it is given, so the board
 * fits both ways and sits centred on any axis it doesn't fill.
 */
export function useBoardZoom(board: Board, fill = false): BoardZoom {
  const stage = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<Size | null>(null);
  const [zoomedView, setZoomedView] = useState<FrameView | null>(null);
  const size = { w: board.w, h: board.h };
  const fitted = fittedScale(box, size, fill);

  // The stage's size, as it is laid out: a rotated phone or a folded sidebar moves the fitted size.
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const read = () => setBox((b) => (b && b.w === el.clientWidth && b.h === el.clientHeight ? b : { w: el.clientWidth, h: el.clientHeight }));
    read();
    if (typeof ResizeObserver !== "function") return;
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const hold = useCallback(
    (v: FrameView) => {
      const held = heldView(v, fitted, box, { w: board.w, h: board.h });
      return held && fill ? centred(held, box, { w: board.w, h: board.h }) : held;
    },
    [fitted, box, board.w, board.h, fill],
  );

  // A zoomed board is held again against a frame that changed size, keeping its percentage where it still can.
  useEffect(() => {
    setZoomedView((v) => v && hold(v));
  }, [hold]);

  const fit = { scale: fitted, x: 0, y: 0 };
  const view = zoomedView ?? (fill ? centred(fit, box, size) : fit);
  const set = useCallback((v: FrameView) => setZoomedView(hold(v)), [hold]);
  const zoomBy = (factor: number) => {
    const at = box ?? { w: size.w * fitted, h: size.h * fitted };
    set(zoomAt(view, view.scale * factor, { x: at.w / 2, y: at.h / 2 }, { min: fitted, max: MOST }));
  };
  return { stage, view, fitted, zoomed: zoomedView !== null, set, zoomBy, fit: () => setZoomedView(null) };
}

/** −, the percentage, + and Fit, at the end of the board's heading row; on a phone, the percentage and Fit once zoomed in. */
export function BoardZoomTools({ zoom }: { zoom: BoardZoom }) {
  const { view, zoomed } = zoom;
  return (
    <div className={`${zoomed ? "flex" : "hidden lg:flex"} shrink-0 items-center gap-1`}>
      <div role="group" aria-label="Zoom" className="flex items-center gap-0.5 lg:rounded-lg lg:border lg:border-border">
        <Button variant="ghost" size="icon-sm" className="hidden lg:inline-flex" aria-label="Zoom out" disabled={!zoomed} onClick={() => zoom.zoomBy(1 / STEP)}>
          <Minus aria-hidden />
        </Button>
        <output aria-label="Zoom level" className="min-w-12 text-center font-mono text-xs tabular-nums text-muted-foreground">
          {Math.round(view.scale * 100)}%
        </output>
        <Button variant="ghost" size="icon-sm" className="hidden lg:inline-flex" aria-label="Zoom in" disabled={view.scale >= MOST} onClick={() => zoom.zoomBy(STEP)}>
          <Plus aria-hidden />
        </Button>
      </div>
      <Button variant="ghost" size="sm" className="max-lg:border-border" disabled={!zoomed} onClick={zoom.fit}>
        Fit
      </Button>
    </div>
  );
}

/** WebKit's own pinch, on a Mac's trackpad and on an iPhone, which no other browser sends. */
type GestureEvent = UIEvent & { scale: number; clientX: number; clientY: number };

/**
 * afk's clear layer over a board's frame, which takes its gestures and keys:
 * the frame itself is the design origin's and keeps its sandbox and referrer
 * policy, and is inert, so the layer is the board's one stop (AFK-13188).
 */
export function BoardLayer({ zoom, title }: { zoom: BoardZoom; title: string }) {
  const layer = useRef<HTMLDivElement>(null);
  // Listeners on the layer read these, never a stale render's.
  const latest = useRef(zoom);
  latest.current = zoom;
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const from = useRef<{ view: FrameView; at: Map<number, { x: number; y: number }> } | null>(null);

  // React's wheel and touch listeners are passive, so these are the layer's own, to stop what the browser would do.
  useEffect(() => {
    const el = layer.current;
    if (!el) return;
    const bounds = () => ({ min: latest.current.fitted, max: MOST });
    // ⌘ or Ctrl with the wheel zooms about the pointer, as Chromium sends a trackpad's pinch; the wheel alone scrolls the page.
    const wheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const v = latest.current.view;
      const r = el.getBoundingClientRect();
      const dy = Math.max(-50, Math.min(50, e.deltaY));
      latest.current.set(zoomAt(v, v.scale * Math.exp(-dy * 0.01), { x: e.clientX - r.left, y: e.clientY - r.top }, bounds()));
    };
    // Chromium can claim a two-finger gesture's vertical drift under `pan-y` and cancel its pointers.
    const touchmove = (e: TouchEvent) => {
      if (e.touches.length >= 2) e.preventDefault();
    };
    // WebKit gives a pinch to the page unless its gesture is cancelled. A touch pinch is the pointers'; a trackpad's has none.
    let gestureFrom: FrameView | null = null;
    const gesturestart = (e: Event) => {
      e.preventDefault();
      gestureFrom = latest.current.view;
    };
    const gesturechange = (e: Event) => {
      e.preventDefault();
      const g = e as GestureEvent;
      if (!gestureFrom || !(g.scale > 0)) return;
      if (pointers.current.size >= 2) return;
      const r = el.getBoundingClientRect();
      latest.current.set(zoomAt(gestureFrom, gestureFrom.scale * g.scale, { x: g.clientX - r.left, y: g.clientY - r.top }, bounds()));
    };
    const gestureend = (e: Event) => {
      e.preventDefault();
      gestureFrom = null;
    };
    const opts = { passive: false };
    el.addEventListener("wheel", wheel, opts);
    el.addEventListener("touchmove", touchmove, opts);
    el.addEventListener("gesturestart", gesturestart, opts);
    el.addEventListener("gesturechange", gesturechange, opts);
    el.addEventListener("gestureend", gestureend, opts);
    return () => {
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("touchmove", touchmove);
      el.removeEventListener("gesturestart", gesturestart);
      el.removeEventListener("gesturechange", gesturechange);
      el.removeEventListener("gestureend", gestureend);
    };
  }, []);

  /** Each change in the pointers down starts the gesture again from where the board is. */
  const restart = () => {
    from.current = pointers.current.size > 0 ? { view: latest.current.view, at: new Map(pointers.current) } : null;
  };
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // A pointer the browser has already taken for its own scroll can't be captured.
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    restart();
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const start = from.current;
    if (!start) return;
    const z = latest.current;
    const [a, b] = [...pointers.current.entries()];
    const a0 = start.at.get(a[0]);
    if (!a0) return;
    if (!b) {
      // One pointer moves a zoomed board; at its fitted size it is the page's to scroll.
      if (z.zoomed) z.set({ ...start.view, x: start.view.x + a[1].x - a0.x, y: start.view.y + a[1].y - a0.y });
      return;
    }
    const b0 = start.at.get(b[0]);
    if (!b0) return;
    const r = e.currentTarget.getBoundingClientRect();
    const d0 = Math.hypot(b0.x - a0.x, b0.y - a0.y) || 1;
    const d = Math.hypot(b[1].x - a[1].x, b[1].y - a[1].y);
    const m0 = { x: (a0.x + b0.x) / 2 - r.left, y: (a0.y + b0.y) / 2 - r.top };
    const m = { x: (a[1].x + b[1].x) / 2 - r.left, y: (a[1].y + b[1].y) / 2 - r.top };
    const pinched = zoomAt(start.view, start.view.scale * (d / d0), m0, { min: z.fitted, max: MOST });
    z.set({ ...pinched, x: pinched.x + m.x - m0.x, y: pinched.y + m.y - m0.y });
  };
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.delete(e.pointerId)) return;
    restart();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const { view, zoomed } = zoom;
    const pan: Record<string, [number, number]> = { ArrowLeft: [NUDGE, 0], ArrowRight: [-NUDGE, 0], ArrowUp: [0, NUDGE], ArrowDown: [0, -NUDGE] };
    if (pan[e.key]) {
      // At its fitted size the board doesn't move, and the arrows scroll the page.
      if (!zoomed) return;
      e.preventDefault();
      zoom.set({ ...view, x: view.x + pan[e.key][0], y: view.y + pan[e.key][1] });
    } else if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      zoom.zoomBy(STEP);
    } else if (e.key === "-" || e.key === "_") {
      e.preventDefault();
      zoom.zoomBy(1 / STEP);
    } else if (e.key === "0") {
      e.preventDefault();
      zoom.fit();
    }
  };

  return (
    <div
      ref={layer}
      // A group, not a region: the board's section is already the region its title names.
      role="group"
      aria-label={title}
      tabIndex={0}
      data-board-layer=""
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onKeyDown={onKeyDown}
      // Its ring is drawn inside, since the stage around it hides what overflows.
      className={`absolute inset-0 select-none outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset ${
        zoom.zoomed ? "cursor-grab active:cursor-grabbing" : ""
      }`}
      style={{ touchAction: zoom.zoomed ? "none" : "pan-y" }}
    />
  );
}
