"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { List, Maximize, Maximize2, Minimize, Minus, MoveHorizontal, Plus, X } from "lucide-react";
import { MermaidDiagram } from "./Markdown";
import { PartBody, PartsPanel, panelWidth, type C4PartInfo } from "./C4Part";
import { Button } from "@/components/ui/button";
import { inertBeneath } from "@/components/ui/inert-beneath";
import { useBelowLg } from "@/hooks/use-below-lg";
import { NUDGE, STEP, clampScale as clampWithin, clampView, zoomAt as zoomWithin, type FrameView, type ScaleBounds } from "@/lib/frame-view";
import { shapesInRow, wideRows, withRow } from "@/lib/c4-row";

export type { FrameView };
export type { C4PartInfo };

/**
 * A C4 view in a frame of its own (AFK-3548, P2 of AFK-3531's plan, boards 3
 * and 6 of its design): drawn at full size and moved and zoomed inside the
 * frame, never shrunk to fit it. It opens at the frame's width on a desk,
 * between 80% and 100%, and at 80% on a phone. A drag moves it, a pinch or
 * ⌘/Ctrl with the wheel zooms it, and with focus the arrow keys move it and
 * + and − zoom it. A chosen part is outlined in mauve and its row opens:
 * on a desk in the Parts panel over the frame's right edge, which *Parts*
 * also opens as a list of every part (AFK-14989), and on a phone in a sheet
 * over the lower half. Where the caller offers it, both offer *Only its
 * lines* for the part (AFK-14991).
 * Where it is, `FrameView`, is the caller's, so a change's Before and After
 * share one. So is how many shapes it draws in a row (AFK-14969): it tells
 * the caller what its width holds, and draws with the count it is given,
 * redrawing in place, full screen kept, whenever the count or the view
 * changes. As a page's own drawing (`page`, AFK-14987), it takes the page's
 * width, its toolbar sticks while the drawing shows and folds to one row,
 * and from `lg` the frame runs to the foot of the box the page scrolls in.
 */

export const MIN_SCALE = 0.1;
export const MAX_SCALE = 4;
/** A C4 view's own bounds, which `@/lib/frame-view` holds it to. */
export const C4_BOUNDS: ScaleBounds = { min: MIN_SCALE, max: MAX_SCALE };

const clampScale = (s: number) => clampWithin(s, C4_BOUNDS);
const zoomAt = (v: FrameView, scale: number, px: number, py: number) => zoomWithin(v, scale, { x: px, y: py }, C4_BOUNDS);

/** The zoom a view opens at: 80% on a phone; on a desk the frame's width, never below 80% nor past 100%. */
export function openScale(frameWidth: number, width: number, phone: boolean): number {
  if (phone) return 0.8;
  return Math.min(1, Math.max(0.8, frameWidth / width));
}

/** The C4 renderer's hardcoded greys, lifted for the overview as `globals.css` lifts them on the page. */
const OVERVIEW_STYLE =
  '[stroke="#444444"]{stroke:#7f849c}text[fill="#444444"]{fill:#bac2de}rect[stroke="#444444"]{stroke:#6c7086}';

/** The drawing as a picture for the overview: a copy, so its ids and buttons aren't in the page twice. */
function overviewOf(svg: SVGSVGElement): string {
  const copy = svg.cloneNode(true) as SVGSVGElement;
  const style = document.createElementNS("http://www.w3.org/2000/svg", "style");
  style.textContent = OVERVIEW_STYLE;
  copy.prepend(style);
  copy.removeAttribute("style");
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
}

/** The frame's size, as it is laid out, in and out of Full screen. */
function useFrameBox(frame: React.RefObject<HTMLDivElement | null>) {
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    const el = frame.current;
    if (!el) return;
    const read = () => setBox((b) => (b && b.w === el.clientWidth && b.h === el.clientHeight ? b : { w: el.clientWidth, h: el.clientHeight }));
    read();
    if (typeof ResizeObserver !== "function") return;
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, [frame]);
  return box;
}

/** ⌘ or Ctrl with the wheel zooms about the pointer; the wheel alone scrolls the page. */
function useWheelZoom(frame: React.RefObject<HTMLDivElement | null>, latest: React.RefObject<{ view: FrameView | null }>, set: (v: FrameView) => void) {
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      const v = latest.current.view;
      if (!(e.ctrlKey || e.metaKey) || !v) return;
      e.preventDefault();
      const f = el.getBoundingClientRect();
      const dy = Math.max(-50, Math.min(50, e.deltaY));
      set(zoomAt(v, v.scale * Math.exp(-dy * 0.01), e.clientX - f.left, e.clientY - f.top));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [frame, latest, set]);
}

/** How long a frame's width keeps still before it tells its count again, so a drag redraws once. */
export const SETTLE_MS = 200;

/**
 * Tells how many shapes a row of the frame holds: at once the first time,
 * then once its width or Full screen has kept still `SETTLE_MS`, and only
 * where that changed. A frame with no width, hidden, tells nothing.
 */
function useRowFit(box: { w: number } | null, full: boolean, onShapes: (shapes: number, full: boolean) => void) {
  const tell = useRef(onShapes);
  tell.current = onShapes;
  const told = useRef<string | null>(null);
  const width = box?.w ?? 0;
  useEffect(() => {
    if (width === 0) return;
    const shapes = shapesInRow(width);
    const key = `${shapes} ${full}`;
    if (key === told.current) return;
    const send = () => {
      told.current = key;
      tell.current(shapes, full);
    };
    if (told.current === null) return send();
    const wait = setTimeout(send, SETTLE_MS);
    return () => clearTimeout(wait);
  }, [width, full]);
}

/** The box the page scrolls in, which a page-wide frame's height follows: the Architect page's (AFK-14987). */
export const PAGE_SCROLL = "data-page-scroll";

/**
 * The height of the page's scroll box around `root`, kept as it resizes, or
 * null where there is none or `on` is false. Measured rather than read by a
 * CSS size container, which would hold Full screen's `position: fixed` to the
 * box rather than the window.
 */
function usePageHeight(root: React.RefObject<HTMLElement | null>, on: boolean) {
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const scroller = on ? root.current?.closest<HTMLElement>(`[${PAGE_SCROLL}]`) : null;
    if (!scroller) return setHeight(null);
    const read = () => setHeight(scroller.clientHeight || null);
    read();
    if (typeof ResizeObserver !== "function") return;
    const watch = new ResizeObserver(read);
    watch.observe(scroller);
    return () => watch.disconnect();
  }, [root, on]);
  return height;
}

/**
 * How far a page's toolbar has folded to fit one row (plan P1 of AFK-14961):
 * 1 hides the views' counts, kept for screen readers; 2 hides the zoom level
 * and draws Fit the width as its icon alone; 3 puts what follows the views on
 * a second row. It folds one step at a time while the row runs past its width,
 * and starts again from 0 whenever its width changes.
 */
export function useFold(row: React.RefObject<HTMLElement | null>, on: boolean) {
  const [fold, setFold] = useState(0);
  const width = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = on ? row.current : null;
    if (!el) return;
    if (typeof ResizeObserver !== "function") return;
    const watch = new ResizeObserver(() => {
      if (el.clientWidth === width.current) return;
      width.current = el.clientWidth;
      setFold(0);
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, [row, on]);
  useLayoutEffect(() => {
    const el = on ? row.current : null;
    if (fold < 3 && runsPast(el)) setFold(fold + 1);
  });
  return on ? fold : 0;
}

/** Whether a row's content runs past its width, by more than a rounding. */
function runsPast(el: HTMLElement | null): boolean {
  return !!el && el.scrollWidth > el.clientWidth + 1;
}

/** The layer the frame moves: shown only once its own drawing is sized and placed, so a redraw never shows the last one where the next one sits. */
function layerOf(view: FrameView | null, size: { w: number; h: number } | null) {
  if (!view || !size) return { hidden: "invisible", style: undefined };
  return { hidden: "", style: { transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` } };
}

/** The drawing's size as drawn, and none while the chart it is given has not drawn yet, so a view opens only on its own drawing. */
function useDrawnSize(chart: string | null) {
  const [drawn, setDrawn] = useState<{ w: number; h: number; of: string | null } | null>(null);
  const current = useRef(chart);
  current.current = chart;
  const set = useCallback((w: number, h: number) => setDrawn({ w, h, of: current.current }), []);
  return [drawn?.of === chart ? drawn : null, set] as const;
}

/** What a frame is given: its drawing, where it sits, and how many shapes it draws in a row. */
export interface C4FrameProps {
  /** The view's Mermaid source, marked. */
  source: string;
  /** How many shapes it draws in a row, as the caller shares it; it draws nothing until it is told one. */
  shapes: number | null;
  /** Told how many shapes a row of this frame holds, and whether it is in Full screen. */
  onShapes: (shapes: number, full: boolean) => void;
  /** What the drawing is, as its group is named: "Context view". */
  label: string;
  /** The frame's name as a scrolling region: "Diagram". */
  name: string;
  view: FrameView | null;
  onView: (v: FrameView) => void;
  /** Each part the drawing can choose, by alias. */
  parts: Record<string, C4PartInfo>;
  /** Opens a part's row in the parts, where it has one. */
  onRow?: (alias: string) => void;
  /** Beside the zoom on a desk, and above the drawing on a phone. */
  head?: React.ReactNode;
  /** Shown with `head` in Full screen only: the view switch where `head` doesn't carry it. */
  fullHead?: React.ReactNode;
  /**
   * A page's own drawing, the Architect page's (AFK-14987): from `lg` its
   * toolbar sticks at the top while the drawing shows, folds to one row, and
   * the frame runs to just above the foot of the page's scroll box; below
   * `lg` the frame is 400px tall.
   */
  page?: boolean;
  /** Controls that follow the views in a page's toolbar, which take a second row once it folds that far. */
  extra?: React.ReactNode;
  /** The key to the outlines, in the frame's lower left. */
  legend?: React.ReactNode;
  /** Whether the source is the writer's grouped one, which draws one boundary a row at every count (AFK-14988). */
  grouped?: boolean;
  /** What a view taller than the frame opens on, 16px below the frame's top: the product's own part or its boundary (AFK-14988). */
  opensOn?: C4Opening;
  /** A part chosen from outside the frame, as a row beneath it on a phone: each new `n` chooses it again, bringing the frame into sight unless `quiet`. */
  pick?: { alias: string; n: number; quiet?: boolean } | null;
  /** Offers *Only its lines* for the chosen part, which puts the panel or sheet away and tells this (AFK-14991). */
  onOnly?: (alias: string) => void;
  /** A part that wears the chosen ring while no part is chosen, with no panel: the part *Only its lines* draws (AFK-14991). */
  ringed?: string | null;
}

/** What a view opens on: a part by alias, or a boundary or a deployment node by its label, since Mermaid gives neither an id. */
export type C4Opening = { part: string } | { boundary: string } | { node: string };

/** How far below the frame's top the product opens. */
export const OPEN_TOP = 16;

/** The boundary drawn with this label: the dashed outline of the group its label text is drawn in, never a part's box of the same name. */
function boundaryOf(svg: SVGSVGElement, label: string): Element | null {
  const outlines = [...svg.querySelectorAll("rect[stroke-dasharray]")];
  return outlines.find((r) => [...(r.parentElement?.children ?? [])].some((t) => t.tagName === "text" && t.textContent?.trim() === label)) ?? null;
}

/**
 * Where a view opens down the frame: with what it opens on 16px below the
 * frame's top, where the drawing at that zoom is taller than the frame
 * (`tall`) and that part is found, and at its top otherwise. The layer is
 * drawn unmoved until the view opens, so the part's offset is the drawing's.
 */
export function openTop(svg: SVGSVGElement | null, opensOn: C4Opening | undefined, scale: number, tall: boolean): number {
  if (!svg || !opensOn) return 0;
  const el = tall ? openedOn(svg, opensOn) : null;
  if (!el) return 0;
  const top = el.getBoundingClientRect().top - svg.getBoundingClientRect().top;
  return Math.min(0, OPEN_TOP - top * scale);
}

/** The deployment node drawn with this label (AFK-14990): Mermaid draws its outline solid, so it is the box of the labelled group no part's group holds, a part's group being the one with an id. */
function nodeOf(svg: SVGSVGElement, label: string): Element | null {
  const text = [...svg.querySelectorAll("text")].find((t) => t.textContent?.trim() === label && !t.parentElement?.closest(`[id^="${svg.id}-"]`));
  return text?.parentElement?.querySelector(":scope > rect") ?? null;
}

/** What a view opens on, as drawn. */
function openedOn(svg: SVGSVGElement, opensOn: C4Opening): Element | null {
  if ("part" in opensOn) return svg.querySelector(`[id="${svg.id}-${opensOn.part}"]`);
  return "node" in opensOn ? nodeOf(svg, opensOn.node) : boundaryOf(svg, opensOn.boundary);
}

export function C4Frame({ source, label, name, view, onView, parts, onRow, head, fullHead, shapes, onShapes, page = false, extra, legend, grouped = false, opensOn, pick, onOnly, ringed }: C4FrameProps) {
  const frame = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const chart = useMemo(() => withRow(source, shapes, grouped), [source, shapes, grouped]);
  const [size, setSize] = useDrawnSize(chart);
  const box = useFrameBox(frame);
  const [full, setFull] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  // The Parts panel opened by *Parts* with no part chosen.
  const [listed, setListed] = useState(false);
  const [overview, setOverview] = useState<string | null>(null);
  const phone = useBelowLg();
  const root = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const pageHeight = usePageHeight(root, page && !phone);
  const fold = useFold(row, page && !phone);
  const panelOpen = !!chosen || listed;
  // What the Parts panel covers of the frame's right side.
  const inset = panelOpen && box && !phone ? panelWidth(box.w) : 0;

  // Listeners on the drawing and the window read these, never a stale render's.
  const latest = useRef({ view, onView, size, box, parts, phone, opensOn, inset });
  latest.current = { view, onView, size, box, parts, phone, opensOn, inset };
  const dragged = useRef(false);

  const set = useCallback((v: FrameView) => {
    const { onView: write, box: b, size: s } = latest.current;
    write(clampView(v, b, s));
  }, []);

  useRowFit(box, full, onShapes);
  // A new drawing, of another view or count, has none of the parts' buttons the chosen one was.
  useEffect(() => setChosen(null), [chart]);

  // It opens once both sizes are known, on the product where it is given one, unless a Before or After beside it opened it already.
  useEffect(() => {
    if (view || !size || !box || box.w === 0) return;
    const scale = openScale(box.w, size.w, phone);
    const spare = box.w - size.w * scale;
    set({ scale, x: phone && spare < 0 ? spare / 2 : 0, y: openTop(svgRef.current, latest.current.opensOn, scale, size.h * scale > box.h) });
  }, [view, size, box, phone, set]);

  const partOf = useCallback((svg: SVGSVGElement, alias: string) => svg.ownerDocument.getElementById(`${svg.id}-${alias}`), []);

  /** A part's box in the frame's pixels. */
  const rectOf = useCallback(
    (alias: string) => {
      const svg = svgRef.current;
      const el = svg && partOf(svg, alias);
      const f = frame.current?.getBoundingClientRect();
      if (!el || !f) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left - f.left, top: r.top - f.top, right: r.right - f.left, bottom: r.bottom - f.top };
    },
    [partOf],
  );

  /** A part out of sight, or under the Parts panel's `inset`, is moved into what is left in sight. */
  const reveal = useCallback(
    (alias: string, inset: number) => {
      const { view: v, box: b } = latest.current;
      if (!v || !b) return;
      const r = rectOf(alias);
      const w = b.w - inset;
      if (!r || inSight(r, w, b.h)) return;
      set({ ...v, x: v.x + w / 2 - (r.left + r.right) / 2, y: v.y + b.h / 2 - (r.top + r.bottom) / 2 });
    },
    [rectOf, set],
  );

  const choose = useCallback(
    (alias: string) => {
      setChosen(alias);
      const { phone: onPhone, view: v, box: b } = latest.current;
      // On a desk the panel opens over the right side, so a part it would hide moves left of it.
      if (!onPhone) {
        if (b) reveal(alias, panelWidth(b.w));
        return;
      }
      const r = rectOf(alias);
      if (!v || !b || !r) return;
      // The sheet covers the lower half, so the part moves to the frame's upper part and the page follows.
      const cx = b.w / 2;
      const cy = Math.min(b.h * 0.3, b.h / 2 - (r.bottom - r.top) / 2);
      set({ ...v, x: v.x + cx - (r.left + r.right) / 2, y: v.y + cy - (r.top + r.bottom) / 2 });
      requestAnimationFrame(() => {
        const moved = rectOf(alias);
        const f = frame.current?.getBoundingClientRect();
        if (!moved || !f) return;
        const over = f.top + moved.bottom + 12 - window.innerHeight / 2;
        if (over > 0) window.scrollBy({ top: over });
      });
    },
    [rectOf, reveal, set],
  );

  // Once drawn and framed, it is sized as drawn, and each part becomes a button.
  const onDrawn = useCallback(
    (svg: SVGSVGElement) => {
      if (!svg.dataset.c4Framed) return;
      const [, , w, h] = (svg.getAttribute("viewBox") ?? "").split(/\s+/).map(Number);
      if (!(w > 0 && h > 0)) return;
      svg.style.maxWidth = "none";
      svg.style.width = `${w}px`;
      svg.style.height = `${h}px`;
      svgRef.current = svg;
      setSize(w, h);
      if (svg.dataset.c4Parts) return;
      svg.dataset.c4Parts = "1";
      setOverview(overviewOf(svg));
      svg.setAttribute("role", "group");
      svg.setAttribute("aria-label", label);
      for (const [alias, info] of Object.entries(latest.current.parts)) {
        const el = partOf(svg, alias);
        if (!(el instanceof SVGGraphicsElement)) continue;
        el.classList.add("c4-part");
        el.setAttribute("role", "button");
        el.setAttribute("tabindex", "0");
        // Named by the words drawn in it, so its name holds what a person sees (WCAG 2.5.3).
        const drawnWords = [...el.querySelectorAll("text")].map((t) => t.textContent?.trim()).filter(Boolean).join(" ");
        el.setAttribute("aria-label", drawnWords || info.name);
        const b = el.getBBox();
        const ring = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        ring.setAttribute("class", "c4-ring");
        ring.setAttribute("x", String(b.x - 5));
        ring.setAttribute("y", String(b.y - 5));
        ring.setAttribute("width", String(b.width + 10));
        ring.setAttribute("height", String(b.height + 10));
        ring.setAttribute("rx", "8");
        ring.setAttribute("visibility", "hidden");
        el.append(ring);
        el.addEventListener("click", () => {
          if (!dragged.current) choose(alias);
        });
        el.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            choose(alias);
          }
        });
        // Only a keyboard's focus moves it: a pointer's would move the part from under the click it is making.
        el.addEventListener("focus", () => {
          if (el.matches(":focus-visible")) reveal(alias, latest.current.inset);
        });
      }
    },
    [label, partOf, choose, reveal, setSize],
  );

  // The chosen part wears the ring, or with none chosen the part it is given to ring.
  useRing(svgRef, chosen ?? ringed, size);

  // The panel or sheet goes away, and focus goes back to the part it showed, or to the drawing.
  const close = useCallback(() => {
    const svg = svgRef.current;
    const was = chosen && svg ? (partOf(svg, chosen) as SVGGraphicsElement | null) : null;
    setChosen(null);
    setListed(false);
    (was ?? frame.current)?.focus({ preventScroll: true });
  }, [chosen, partOf]);

  usePick(pick, frame, choose);

  useWheelZoom(frame, latest, set);

  // A drag moves it and a pinch zooms it. The window follows the pointers, so a click still reaches the part under them.
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const start = useRef<{ view: FrameView; at: Map<number, { x: number; y: number }> } | null>(null);
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const v = latest.current.view;
    if (!v) return;
    if (pointers.current.size === 0) {
      dragged.current = false;
      const move = (ev: PointerEvent) => {
        if (!pointers.current.has(ev.pointerId)) return;
        pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        const s = start.current;
        const f = frame.current?.getBoundingClientRect();
        if (!s || !f) return;
        const [a, b] = [...pointers.current.entries()];
        const a0 = s.at.get(a[0]);
        if (!a0) return;
        if (!b) {
          const dx = a[1].x - a0.x;
          const dy = a[1].y - a0.y;
          if (!dragged.current && Math.hypot(dx, dy) < 4) return;
          dragged.current = true;
          set({ ...s.view, x: s.view.x + dx, y: s.view.y + dy });
          return;
        }
        const b0 = s.at.get(b[0]);
        if (!b0) return;
        dragged.current = true;
        const d0 = Math.hypot(b0.x - a0.x, b0.y - a0.y) || 1;
        const d = Math.hypot(b[1].x - a[1].x, b[1].y - a[1].y);
        const m0 = { x: (a0.x + b0.x) / 2 - f.left, y: (a0.y + b0.y) / 2 - f.top };
        const m = { x: (a[1].x + b[1].x) / 2 - f.left, y: (a[1].y + b[1].y) / 2 - f.top };
        const z = zoomAt(s.view, s.view.scale * (d / d0), m0.x, m0.y);
        set({ ...z, x: z.x + m.x - m0.x, y: z.y + m.y - m0.y });
      };
      const up = (ev: PointerEvent) => {
        pointers.current.delete(ev.pointerId);
        const v2 = latest.current.view;
        start.current = v2 ? { view: v2, at: new Map(pointers.current) } : null;
        if (pointers.current.size > 0) return;
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", up);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", up);
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    start.current = { view: v, at: new Map(pointers.current) };
  };

  const zoomBy = (factor: number) => {
    if (!view || !box) return;
    set(zoomAt(view, view.scale * factor, box.w / 2, box.h / 2));
  };
  const fitWidth = () => {
    if (!view || !size || !box) return;
    const scale = clampScale(box.w / size.w);
    set({ scale, x: 0, y: (view.y * scale) / view.scale });
  };
  const fitWhole = () => {
    if (!size || !box) return;
    const scale = clampScale(Math.min(box.w / size.w, box.h / size.h));
    set({ scale, x: (box.w - size.w * scale) / 2, y: (box.h - size.h * scale) / 2 });
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // Keys typed in the Parts panel, such as − in Find a part, are the panel's.
    if (!view || inRow(e.target)) return;
    const pan: Record<string, [number, number]> = { ArrowLeft: [NUDGE, 0], ArrowRight: [-NUDGE, 0], ArrowUp: [0, NUDGE], ArrowDown: [0, -NUDGE] };
    if (pan[e.key]) {
      e.preventDefault();
      set({ ...view, x: view.x + pan[e.key][0], y: view.y + pan[e.key][1] });
    } else if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      zoomBy(STEP);
    } else if (e.key === "-" || e.key === "_") {
      e.preventDefault();
      zoomBy(1 / STEP);
    }
  };

  // Escape puts the Parts panel or a chosen part away, then leaves Full screen, from anywhere inside; in Full screen Tab stays inside.
  const onRootKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && (panelOpen || full)) {
      e.preventDefault();
      if (panelOpen) close();
      else setFull(false);
      return;
    }
    if (e.key !== "Tab" || !full || !root.current) return;
    const stops = [...root.current.querySelectorAll<HTMLElement>('button, [href], [tabindex]:not([tabindex="-1"]), input, select, textarea')].filter(
      (el) => !el.hasAttribute("disabled") && el.getClientRects().length > 0,
    );
    if (stops.length === 0) return;
    const [first, last] = [stops[0], stops[stops.length - 1]];
    if (e.shiftKey ? document.activeElement === first : document.activeElement === last) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
  };

  // Full screen is a modal: the page beneath is inert and doesn't scroll, the drawing takes focus, and focus goes back on leaving.
  useEffect(() => {
    const el = root.current;
    if (!full || !el) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const was = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const giveBack = inertBeneath(el);
    frame.current?.focus({ preventScroll: true });
    return () => {
      document.body.style.overflow = was;
      giveBack();
      // The phone's Full screen button is gone while it is open, so the drawing takes focus where the opener has left the page.
      if (opener?.isConnected && opener.getClientRects().length > 0) opener.focus({ preventScroll: true });
      else frame.current?.focus({ preventScroll: true });
    };
  }, [full]);

  const putAway = () => {
    setChosen(null);
    setListed(false);
  };
  // Where the drawing has a table beneath, a chosen part's row there, out of Full screen; none where it has none.
  const toRow = awayThen(() => {
    putAway();
    setFull(false);
  }, onRow);
  // *Only its lines* puts the panel or sheet away, since the drawing it asks for opens on the part.
  const toOnly = awayThen(putAway, onOnly);

  // The drawing's own element is kept across pans, so its buttons and ring survive a render; a new chart draws afresh.
  const drawing = useMemo(
    () => chart && <MermaidDiagram key={chart} chart={chart} wide={wideRows(source, shapes, grouped)} onDrawn={onDrawn} className="block whitespace-pre-wrap p-2 font-mono text-xs" />,
    [chart, source, shapes, grouped, onDrawn],
  );
  const layer = layerOf(view, size);
  const info = chosen ? parts[chosen] : null;
  const percent = view ? `${Math.round(view.scale * 100)}%` : "";

  const tools = (
    <ZoomTools
      full={full}
      fold={fold}
      percent={percent}
      onZoom={zoomBy}
      onFitWidth={fitWidth}
      onFitWhole={fitWhole}
      onFull={() => setFull(!full)}
      parts={panelOpen}
      onParts={() => (panelOpen ? close() : setListed(true))}
    />
  );

  return (
    <div
      ref={root}
      onKeyDown={onRootKeyDown}
      role={full ? "dialog" : undefined}
      aria-modal={full || undefined}
      aria-label={full ? `${label}, full screen` : undefined}
      {...rootLook(full, page, pageHeight)}
    >
      <FrameBar look={barLook(page, full)} fold={fold} row={row} lead={full && fullHead} head={head} extra={extra} tools={tools} />
      <div
        ref={frame}
        role="region"
        aria-label={name}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onKeyDown={onKeyDown}
        className={`c4-frame relative touch-none select-none overflow-hidden rounded-md border border-border bg-background outline-none focus-visible:ring-3 focus-visible:ring-ring/50 ${frameSize(full, page, pageHeight)} ${
          view ? "cursor-grab active:cursor-grabbing" : ""
        }`}
      >
        {/* The layer the frame moves: the accessibility check reads it as a
            box that scrolls, since its parts are brought into view (AFK-4956). */}
        <div
          data-pans=""
          className={`absolute top-0 left-0 origin-top-left [&_.mermaid-diagram]:m-0 [&_.mermaid-diagram]:overflow-visible ${layer.hidden}`}
          style={layer.style}
          onClick={(e) => {
            // A tap on the drawing, away from a part, puts the chosen part away.
            if (!dragged.current && !(e.target as Element).closest?.(".c4-part")) setChosen(null);
          }}
        >
          {drawing}
        </div>
        {!full && <PhoneTools onFull={() => setFull(true)} onZoom={zoomBy} onFitWhole={fitWhole} />}
        {legend && <div className="absolute bottom-2 left-2 max-w-[calc(100%-4rem)] rounded-md border border-border bg-background/90 px-2 py-1">{legend}</div>}
        {overview && view && size && <Overview src={overview} view={view} size={size} box={box} inset={inset} />}
        {inset > 0 && <PartsPanel parts={parts} chosen={chosen} width={inset} onChoose={choose} onClose={close} onRow={toRow} onOnly={toOnly} />}
        {info && phone && <PartSheet alias={chosen!} info={info} onClose={close} onRow={toRow} onOnly={toOnly} />}
      </div>
    </div>
  );
}

/** The ring on one part of the drawing, and on none for none, put on again each time the drawing is drawn (`drawnAt`). */
function useRing(svgRef: React.RefObject<SVGSVGElement | null>, alias: string | null | undefined, drawnAt: unknown) {
  useLayoutEffect(() => {
    const svg = svgRef.current;
    svg?.querySelectorAll(".c4-chosen").forEach((el) => el.classList.remove("c4-chosen"));
    if (svg && alias) svg.ownerDocument.getElementById(`${svg.id}-${alias}`)?.classList.add("c4-chosen");
  }, [svgRef, alias, drawnAt]);
}

/** A handler for a part that first puts the panel or sheet `away`, then tells `then`; none where there is no `then`. */
function awayThen(away: () => void, then: ((alias: string) => void) | undefined) {
  return (
    then &&
    ((alias: string) => {
      away();
      then(alias);
    })
  );
}

/** Whether a box in the frame's pixels lies wholly within its first `w` × `h`. */
function inSight(r: { left: number; top: number; right: number; bottom: number }, w: number, h: number): boolean {
  return Math.min(r.left, r.top) >= 0 && Math.max(r.right - w, r.bottom - h) <= 0;
}

/** Whether a key or pointer event comes from inside the Parts panel or the sheet, whose keys are their own. */
function inRow(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest("[data-c4-row]");
}

/** Chooses each part picked from outside the frame, each new pick once, bringing the frame into sight first unless the pick is `quiet`. */
function usePick(pick: C4FrameProps["pick"], frame: React.RefObject<HTMLDivElement | null>, choose: (alias: string) => void) {
  useEffect(() => {
    if (!pick) return;
    if (!pick.quiet) frame.current?.scrollIntoView({ block: "start" });
    choose(pick.alias);
  }, [pick, frame, choose]);
}

/** Below `lg`, in the frame: Full screen at its top right, and zoom in, zoom out and Fit the whole view at its foot. */
function PhoneTools({ onFull, onZoom, onFitWhole }: { onFull: () => void; onZoom: (factor: number) => void; onFitWhole: () => void }) {
  return (
    <>
      <Button variant="outline" size="icon" className="absolute top-2 right-2 bg-background/90 lg:hidden" aria-label="Full screen" onClick={onFull}>
        <Maximize aria-hidden />
      </Button>
      <div role="group" aria-label="Zoom" className="absolute right-2 bottom-2 flex flex-col overflow-hidden rounded-lg border border-border bg-background/90 lg:hidden">
        <Button variant="ghost" size="icon" aria-label="Zoom in" onClick={() => onZoom(STEP)}>
          <Plus aria-hidden />
        </Button>
        <Button variant="ghost" size="icon" aria-label="Zoom out" onClick={() => onZoom(1 / STEP)}>
          <Minus aria-hidden />
        </Button>
        <Button variant="ghost" size="icon" aria-label="Fit the whole view" onClick={onFitWhole}>
          <Maximize2 aria-hidden />
        </Button>
      </div>
    </>
  );
}

/** The frame's root: a modal over the window in Full screen, and on a page the scroll box's height from `lg`. */
function rootLook(full: boolean, page: boolean, pageHeight: number | null): { className: string; style?: React.CSSProperties } {
  if (full) return { className: "fixed inset-0 z-50 flex flex-col gap-2 bg-background p-3" };
  if (!page) return { className: "flex flex-col gap-2" };
  return { className: "flex flex-col", style: pageHeight ? { height: pageHeight } : undefined };
}

/** How tall the frame is: what Full screen leaves, what a page's scroll box leaves from `lg`, or a height of its own. */
function frameSize(full: boolean, page: boolean, pageHeight: number | null): string {
  if (full) return "min-h-0 flex-1";
  const desk = pageHeight ? "lg:h-auto lg:min-h-0 lg:flex-1" : "lg:h-[calc(100dvh-10rem)] lg:min-h-80";
  return page ? `mx-4 mt-3 h-[400px] lg:mb-3 ${desk}` : "h-[392px] lg:h-[calc(100dvh-10rem)] lg:min-h-80";
}

/** The toolbar's classes: its box, its first row, and the views' group in that row. */
interface BarLook {
  bar: string;
  row: string;
  group: string;
}

const PAGE_ROW = "flex items-center gap-2 max-lg:flex-wrap lg:whitespace-nowrap";
const PAGE_GROUP = "flex items-center gap-2 max-lg:w-full max-lg:flex-wrap lg:shrink-0";
const BAR_LOOKS: Record<"plain" | "page" | "full", BarLook> = {
  plain: { bar: "flex flex-col gap-2", row: "flex flex-wrap items-center justify-between gap-2", group: "flex flex-wrap items-center gap-2" },
  // A page's toolbar sticks at the top of the page while the drawing shows (AFK-14987).
  page: { bar: "z-20 flex flex-col gap-2 bg-background px-4 pt-4 lg:sticky lg:top-0 lg:border-b lg:border-border lg:py-2", row: PAGE_ROW, group: PAGE_GROUP },
  full: { bar: "flex flex-col gap-2", row: PAGE_ROW, group: PAGE_GROUP },
};

function barLook(page: boolean, full: boolean): BarLook {
  if (!page) return BAR_LOOKS.plain;
  return full ? BAR_LOOKS.full : BAR_LOOKS.page;
}

/**
 * The frame's toolbar: the views and what follows them, then the zoom. As
 * it folds (`useFold`) the views' counts hide past the first step, and what
 * follows the views takes a second row at the third.
 */
function FrameBar({
  look,
  fold,
  row,
  lead,
  head,
  extra,
  tools,
}: {
  look: BarLook;
  fold: number;
  row: React.RefObject<HTMLDivElement | null>;
  /** Before `head`: Full screen's view switch, where `head` doesn't carry it. */
  lead: React.ReactNode;
  head: React.ReactNode;
  extra: React.ReactNode;
  tools: React.ReactNode;
}) {
  const below = fold >= 3;
  return (
    <div data-fold-counts={fold >= 1 || undefined} className={look.bar}>
      <div ref={row} className={look.row}>
        <div className={look.group}>
          {lead}
          {head}
          {!below && extra}
        </div>
        {tools}
      </div>
      {below && extra ? <div className="flex items-center gap-2">{extra}</div> : null}
    </div>
  );
}

/**
 * Zoom out, its level, zoom in, Fit the width, Parts and Full screen: on a
 * desk, and in Full screen at every width, Parts from `lg` alone, since a
 * phone's parts are the rows beneath its drawing.
 */
function ZoomTools({
  full,
  fold,
  percent,
  onZoom,
  onFitWidth,
  onFitWhole,
  onFull,
  parts,
  onParts,
}: {
  full: boolean;
  fold: number;
  percent: string;
  onZoom: (factor: number) => void;
  onFitWidth: () => void;
  onFitWhole: () => void;
  onFull: () => void;
  /** Whether the Parts panel is open. */
  parts: boolean;
  onParts: () => void;
}) {
  // Folded to its second step, the zoom level hides, and Fit the width and Parts are their icons alone.
  const tight = fold >= 2;
  return (
    <div className={`${full ? "flex" : "hidden lg:flex"} ml-auto shrink-0 items-center gap-1`}>
      <div role="group" aria-label="Zoom" className="flex items-center gap-1">
        <Button variant="outline" size="icon-sm" aria-label="Zoom out" onClick={() => onZoom(1 / STEP)}>
          <Minus aria-hidden />
        </Button>
        <output aria-label="Zoom level" className={`min-w-12 text-center font-mono text-xs tabular-nums text-muted-foreground ${tight ? "hidden" : ""}`}>
          {percent}
        </output>
        <Button variant="outline" size="icon-sm" aria-label="Zoom in" onClick={() => onZoom(STEP)}>
          <Plus aria-hidden />
        </Button>
        <Button variant="outline" size={tight ? "icon-sm" : "sm"} className="hidden lg:inline-flex" aria-label={tight ? "Fit the width" : undefined} onClick={onFitWidth}>
          <MoveHorizontal aria-hidden />
          {!tight && "Fit the width"}
        </Button>
        <Button variant="outline" size="icon-sm" className="lg:hidden" aria-label="Fit the whole view" onClick={onFitWhole}>
          <Maximize2 aria-hidden />
        </Button>
      </div>
      <PartsToggle tight={tight} open={parts} onParts={onParts} />
      <Button variant="outline" size="icon-sm" aria-label={full ? "Leave full screen" : "Full screen"} onClick={onFull}>
        {full ? <Minimize aria-hidden /> : <Maximize aria-hidden />}
      </Button>
    </div>
  );
}

/** *Parts*, which opens the Parts panel with every part listed, and closes it: its icon alone once the toolbar folds to its second step. */
function PartsToggle({ tight, open, onParts }: { tight: boolean; open: boolean; onParts: () => void }) {
  return (
    <Button
      variant="outline"
      size={tight ? "icon-sm" : "sm"}
      className={`hidden lg:inline-flex ${open ? "border-primary/60 bg-primary-soft dark:border-primary/60 dark:bg-primary-soft" : ""}`}
      aria-pressed={open}
      aria-label={tight ? "Parts" : undefined}
      onClick={onParts}
    >
      <List aria-hidden />
      {!tight && "Parts"}
    </Button>
  );
}

/** The whole view small in the frame's corner, on a desk, left of the Parts panel's `inset`, with what is in sight outlined in mauve. */
function Overview({ src, view, size, box, inset }: { src: string; view: FrameView; size: { w: number; h: number }; box: { w: number; h: number } | null; inset: number }) {
  if (!box) return null;
  const pct = (n: number, of: number) => `${Math.min(100, Math.max(0, (n / of) * 100))}%`;
  const left = -view.x / view.scale;
  const top = -view.y / view.scale;
  const right = left + box.w / view.scale;
  const bottom = top + box.h / view.scale;
  return (
    <div
      aria-hidden
      className="c4-overview pointer-events-none absolute right-2 bottom-2 hidden w-44 overflow-hidden rounded-md border border-border bg-card/90 p-1 lg:block"
      style={inset ? { right: inset + 8 } : undefined}
    >
      <div className="relative">
        <img src={src} alt="" className="block max-h-36 w-full object-contain object-top-left" />
        <span
          className="absolute rounded-sm border-2 border-primary"
          style={{
            left: pct(left, size.w),
            top: pct(top, size.h),
            width: `calc(${pct(right, size.w)} - ${pct(left, size.w)})`,
            height: `calc(${pct(bottom, size.h)} - ${pct(top, size.h)})`,
          }}
        />
      </div>
    </div>
  );
}

/** On a phone, a sheet over the lower half; Close, a swipe down or a tap on the drawing puts it away. */
function PartSheet({ alias, info, onClose, onRow, onOnly }: { alias: string; info: C4PartInfo; onClose: () => void; onRow?: (alias: string) => void; onOnly?: (alias: string) => void }) {
  const [drop, setDrop] = useState(0);
  const from = useRef<number | null>(null);
  return (
    <div
      role="dialog"
      aria-label={info.name}
      data-c4-row
      onPointerDown={(e) => e.stopPropagation()}
      className="fixed inset-x-0 bottom-0 z-50 flex max-h-[50dvh] flex-col gap-2 overflow-y-auto rounded-t-xl border-t border-border bg-popover px-4 pb-[max(1rem,env(safe-area-inset-bottom))] text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10"
      style={drop ? { transform: `translateY(${drop}px)` } : undefined}
    >
      <div
        className="sticky top-0 -mx-4 flex touch-none flex-col gap-1 bg-popover px-4 pt-2"
        onPointerDown={(e) => {
          from.current = e.clientY;
          (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (from.current !== null) setDrop(Math.max(0, e.clientY - from.current));
        }}
        onPointerUp={() => {
          from.current = null;
          if (drop > 72) onClose();
          else setDrop(0);
        }}
        onPointerCancel={() => {
          from.current = null;
          setDrop(0);
        }}
      >
        <span aria-hidden className="mx-auto h-1 w-10 rounded-full bg-muted-foreground/40" />
        <div className="flex items-start justify-between gap-2">
          <h2 className="text-lg font-semibold">{info.name}</h2>
          <Button variant="outline" size="icon" aria-label="Close" onClick={onClose}>
            <X aria-hidden />
          </Button>
        </div>
      </div>
      <PartBody info={info} onRow={onRow && info.row !== false ? () => onRow(alias) : undefined} onOnly={onOnly && (() => onOnly(alias))} />
    </div>
  );
}
