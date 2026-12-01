/**
 * Mermaid's C4 renderer gets two things wrong on every chart it draws
 * (AFK-3512). Its frame starts about 200px above the first row of shapes,
 * so a drawing is mostly empty room and is scaled down to fit its pane; and
 * it sets a line's label middle-anchored, then moves it right by half its
 * width, so a long one runs into the box it points at. `frameC4` places each
 * label back on its line, on a backing of the ground it is drawn on so the
 * line doesn't strike through it, then draws the frame in to what the
 * drawing holds. A label goes to the point of its line nearest the middle
 * where it covers no box's or boundary's text, no box and no label already
 * placed, and onto more rows where nowhere on a short line between
 * neighbouring boxes is clear (AFK-3516). A drawing with no layout yet,
 * drawn inside a hidden pane or in jsdom, measures 0×0 and is left as
 * Mermaid drew it, so it can be framed once it is shown. Done once per
 * drawing: says whether it is framed now.
 */
export function frameC4(svg: SVGSVGElement): boolean {
  if (svg.getAttribute("aria-roledescription") !== "c4") return false;
  if (svg.dataset.c4Framed) return true;
  const box = typeof svg.getBBox === "function" ? svg.getBBox() : null;
  if (!box || box.width <= 0 || box.height <= 0) return false;
  svg.dataset.c4Framed = "1";
  const lines = c4Lines(svg);
  const ground = groundOf(svg);
  const groups = lines.map((line) => {
    const labels: SVGTextElement[] = [];
    for (let next = line.nextElementSibling; next && !lines.includes(next as SVGElement); next = next.nextElementSibling) {
      if (next.tagName.toLowerCase() === "text") labels.push(next as SVGTextElement);
    }
    return { line, labels };
  });
  const room = roomOf(svg, new Set(groups.flatMap((g) => g.labels)));
  for (const { line } of groups) {
    const ends = endsOf(line);
    if (ends && ends.every(Number.isFinite)) room.heads.push({ x: ends[2] - 8, y: ends[3] - 8, width: 16, height: 16 });
  }
  // The shortest lines have the fewest places to go, so they choose first.
  const order = groups
    .map((g) => ({ ...g, ends: endsOf(g.line) }))
    .filter((g) => g.labels.length > 0 && g.ends && g.ends.every(Number.isFinite))
    .sort((a, b) => length(a.ends!) - length(b.ends!));
  for (const g of order) placeLabels(g.line, g.labels, room, ground);
  // Drawn last, so no line drawn after a label strikes through it; each
  // keeps the index of its line (`c4Lines`), for whoever gathers a line's parts.
  groups.forEach(({ line, labels }, i) => {
    for (const text of labels) {
      const back = text.previousElementSibling?.classList.contains("c4-label-back") ? text.previousElementSibling : null;
      for (const el of [back, text]) {
        if (!el) continue;
        el.setAttribute("data-c4-label", String(i));
        line.parentNode?.append(el);
      }
    }
  });
  // Measured again: a label moved back from past the drawing's edge narrows it.
  const fit = svg.getBBox();
  const pad = 12;
  svg.setAttribute("viewBox", `${fit.x - pad} ${fit.y - pad} ${fit.width + 2 * pad} ${fit.height + 2 * pad}`);
  svg.style.maxWidth = `${fit.width + 2 * pad}px`;
  return true;
}

/** A C4 chart's lines, in the order its `Rel`s are written: each line with an arrowhead, outside the markers. */
export function c4Lines(svg: SVGSVGElement): SVGElement[] {
  return [...svg.querySelectorAll<SVGElement>("line[marker-end], path[marker-end]")].filter((el) => !el.closest("marker"));
}

/** Where a C4 line starts and ends: a `line`'s ends, or a curved `path`'s first and last points. */
function endsOf(line: SVGElement): [number, number, number, number] | null {
  const p = pointsOf(line);
  return p.length >= 4 ? [p[0], p[1], p[p.length - 2], p[p.length - 1]] : null;
}

/** A line's points: a `line`'s two ends, or every point of a `path`, its control points between its ends. */
function pointsOf(line: SVGElement): number[] {
  if (line.tagName.toLowerCase() === "line") return ["x1", "y1", "x2", "y2"].map((a) => Number(line.getAttribute(a)));
  return (line.getAttribute("d") ?? "").match(/-?\d+(?:\.\d+)?(?:e-?\d+)?/gi)?.map(Number) ?? [];
}

const length = ([x1, y1, x2, y2]: readonly number[]) => Math.hypot(x2 - x1, y2 - y1);

/** The point `t` of the way along a line: straight, or Mermaid's quadratic or cubic curve. */
function pointAt(points: readonly number[], t: number): [number, number] {
  const u = 1 - t;
  if (points.length === 6) {
    const [x0, y0, cx, cy, x1, y1] = points;
    return [u * u * x0 + 2 * u * t * cx + t * t * x1, u * u * y0 + 2 * u * t * cy + t * t * y1];
  }
  if (points.length === 8) {
    const [x0, y0, ax, ay, bx, by, x1, y1] = points;
    const at = (a: number, b: number, c: number, d: number) => u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d;
    return [at(x0, ax, bx, x1), at(y0, ay, by, y1)];
  }
  const n = points.length;
  return [u * points[0] + t * points[n - 2], u * points[1] + t * points[n - 1]];
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What a label must keep off, and how much covering each costs: text and arrowheads most, a box's body less. */
interface Room {
  texts: Box[];
  heads: Box[];
  bodies: Box[];
  placed: Box[];
}

const BODY_COST = 0.25;

/** The room between a label's rows, so one row's backing doesn't clip the next. */
const ROW_GAP = 2;

/** Every text that isn't a line's label (box names, boundary names, the title), and every box: what is drawn in a group of a group. */
function roomOf(svg: SVGSVGElement, labels: ReadonlySet<SVGTextElement>): Room {
  const measured = (el: SVGGraphicsElement): Box | null => {
    const b = boxIn(svg, el);
    return b.width > 0 && b.height > 0 ? b : null;
  };
  const texts = [...svg.querySelectorAll<SVGTextElement>("text")]
    .filter((t) => !labels.has(t) && !t.closest("defs, marker"))
    .map(measured)
    .filter((b): b is Box => b !== null);
  const bodies = [...svg.querySelectorAll<SVGGElement>(":scope > g > g")]
    .filter((g) => g.querySelector("text"))
    .map(measured)
    .filter((b): b is Box => b !== null);
  return { texts, heads: [], bodies, placed: [] };
}

/** An element's box in the drawing's own units: Mermaid draws each box inside a `transform`, so its own `getBBox` is in the box's units. */
function boxIn(svg: SVGSVGElement, el: SVGGraphicsElement): Box {
  const b = el.getBBox();
  const from = typeof el.getScreenCTM === "function" ? el.getScreenCTM() : null;
  const to = typeof svg.getScreenCTM === "function" ? svg.getScreenCTM() : null;
  if (!from || !to) return { x: b.x, y: b.y, width: b.width, height: b.height };
  const m = to.inverse().multiply(from);
  const xs = [b.x, b.x + b.width].flatMap((x) => [b.y, b.y + b.height].map((y) => [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f]));
  const left = Math.min(...xs.map((p) => p[0]));
  const top = Math.min(...xs.map((p) => p[1]));
  return { x: left, y: top, width: Math.max(...xs.map((p) => p[0])) - left, height: Math.max(...xs.map((p) => p[1])) - top };
}

function overlap(a: Box, b: Box): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** How badly a label's rows at these boxes cover what it must keep off. */
function cost(rows: readonly Box[], room: Room): number {
  let sum = 0;
  for (const r of rows) {
    for (const t of room.texts) sum += overlap(r, t);
    for (const h of room.heads) sum += overlap(r, h);
    for (const p of room.placed) sum += overlap(r, p);
    for (const b of room.bodies) sum += BODY_COST * overlap(r, b);
  }
  return sum;
}

/** What a place's distance from the middle (as a share of the line) and a row more cost: less than covering a single word, in square pixels. */
const AWAY_COST = 40;
const ROW_COST = 60;

/** The places a label may go along its line, nearest the middle first. */
const ALONG = [0.5, 0.45, 0.55, 0.4, 0.6, 0.35, 0.65, 0.3, 0.7, 0.25, 0.75, 0.2, 0.8];

/** A label's words in rows of at most `width`, measured at the label's own size. */
function rowsOf(words: readonly string[], width: number, measure: (s: string) => number): string[] {
  const rows: string[] = [];
  let row = "";
  for (const w of words) {
    const next = row ? `${row} ${w}` : w;
    if (row && measure(next) > width) {
      rows.push(row);
      row = w;
    } else row = next;
  }
  if (row) rows.push(row);
  return rows;
}

/** The colour behind a drawing: the nearest ancestor's painted background, a card's on a card and the page's in a document. */
function groundOf(svg: SVGSVGElement): string {
  for (let el = svg.parentElement; el; el = el.parentElement) {
    const bg = getComputedStyle(el).backgroundColor;
    if (bg && bg !== "transparent" && !/^rgba\(.*,\s*0\)$/.test(bg)) return bg;
  }
  return "var(--background)";
}

/**
 * Place one line's labels (its description, then its technology) as one
 * block, on a backing each. The block goes to the first place along the
 * line, from the middle out, that covers nothing; where none is clear, to
 * the place that covers least, and the description goes onto two or three
 * rows where that covers less.
 */
function placeLabels(line: SVGElement, labels: readonly SVGTextElement[], room: Room, ground: string): void {
  const points = pointsOf(line);
  const sizes = labels.map((t) => {
    const b = t.getBBox();
    return { width: b.width, height: b.height + ROW_GAP };
  });
  if (sizes.every((s) => s.width === 0)) return;
  const first = labels[0];
  const words = (first.textContent ?? "").split(/\s+/).filter(Boolean);
  const measure = measurer(first, sizes[0].width);

  // Each way of setting the description: as drawn, then narrower.
  const settings: string[][] = [[words.join(" ")]];
  for (const n of [2, 3]) {
    if (words.length < n) break;
    const rows = rowsOf(words, sizes[0].width / n, measure);
    if (rows.length > settings[settings.length - 1].length) settings.push(rows);
  }

  let best: { cost: number; rows: string[]; at: [number, number] } | null = null;
  for (const [i, rows] of settings.entries()) {
    const width = Math.max(...rows.map(measure));
    const blocks = [...rows.map(() => ({ width, height: sizes[0].height })), ...sizes.slice(1)];
    let clear = false;
    for (const t of ALONG) {
      const at = pointAt(points, t);
      // A row more, or a place further from the middle, costs a little, so either is taken only where it covers less.
      const penalty = Math.abs(t - 0.5) * AWAY_COST + i * ROW_COST;
      const c = cost(stack(blocks, at), room) + penalty;
      if (!best || c < best.cost) best = { cost: c, rows, at };
      clear = c <= penalty;
      if (clear) break;
    }
    if (clear) break;
  }
  if (!best) return;
  if (best.rows.length > 1) setRows(first, best.rows, sizes[0].height);

  // Placed: each text's rows from the top of the block down, centred on the point.
  const heights = labels.map((_, i) => (i === 0 ? best.rows.length * sizes[0].height : sizes[i].height));
  let top = best.at[1] - heights.reduce((a, b) => a + b, 0) / 2;
  labels.forEach((text, i) => {
    text.setAttribute("x", String(best.at[0]));
    text.querySelectorAll("tspan").forEach((s) => s.hasAttribute("x") && s.setAttribute("x", String(best.at[0])));
    text.setAttribute("y", String(top + heights[i] / 2));
    top += heights[i];
    const box = text.getBBox();
    if (box.width === 0) return;
    const back = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    back.setAttribute("x", String(box.x - 4));
    back.setAttribute("y", String(box.y - 2));
    back.setAttribute("width", String(box.width + 8));
    back.setAttribute("height", String(box.height + 4));
    back.setAttribute("rx", "3");
    back.setAttribute("class", "c4-label-back");
    back.style.fill = ground;
    text.before(back);
    room.placed.push({ x: box.x - 4, y: box.y - 2, width: box.width + 8, height: box.height + 4 });
  });
}

/** Blocks stacked top to bottom and centred on a point, each with the backing's room around it. */
function stack(blocks: readonly { width: number; height: number }[], [x, y]: [number, number]): Box[] {
  let top = y - blocks.reduce((a, b) => a + b.height, 0) / 2;
  return blocks.map((b) => {
    const box = { x: x - b.width / 2 - 4, y: top - 2, width: b.width + 8, height: b.height + 4 };
    top += b.height;
    return box;
  });
}

/** How wide a string draws in a label: measured where the browser can, else by its share of the label's characters. */
function measurer(text: SVGTextElement, width: number): (s: string) => number {
  const whole = (text.textContent ?? "").length || 1;
  const probe = text.cloneNode(false) as SVGTextElement;
  return (s) => {
    if (typeof probe.getComputedTextLength !== "function" || !text.parentNode) return (width * s.length) / whole;
    probe.textContent = s;
    text.parentNode.insertBefore(probe, text);
    const w = probe.getComputedTextLength();
    probe.remove();
    return w > 0 ? w : (width * s.length) / whole;
  };
}

/** A label's text set as rows, one `tspan` each, the first where the label's own baseline sits. */
function setRows(text: SVGTextElement, rows: readonly string[], height: number): void {
  const like = text.querySelector("tspan");
  text.textContent = "";
  rows.forEach((row, i) => {
    const span = (like?.cloneNode(false) as SVGTSpanElement | undefined) ?? document.createElementNS("http://www.w3.org/2000/svg", "tspan");
    span.textContent = row;
    span.setAttribute("x", text.getAttribute("x") ?? "0");
    span.setAttribute("dy", i === 0 ? String((-(rows.length - 1) * height) / 2) : String(height));
    text.append(span);
  });
}
