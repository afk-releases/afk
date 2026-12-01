/**
 * Where each surface of a journey's clip sits on its frame (AFK-553): every
 * surface at one scale per logical pixel (iOS points, CSS px), laid out to
 * fill one 16:9 frame as fully as that scale allows.
 *
 * The candidates are every guillotine arrangement — split recursively into
 * a row or a column of two parts — over every order of the surfaces. Each
 * gets the largest scale at which it fits inside the margin, and the
 * largest wins, except that an arrangement in the journey's own order (its
 * surfaces met left to right, top to bottom, as they were given) is kept
 * unless another beats it by more than `PREFER`. The scale never passes the
 * lowest source density, so no surface is drawn past its recorded pixels.
 *
 * Labels, gaps and the margin do not scale: each surface carries a `LABEL`
 * strip above it.
 */

export const FRAME_W = 1920;
export const FRAME_H = 1080;
export const MARGIN = 24;
export const GAP = 24;
export const LABEL = 40;
/** An arrangement in the journey's order stands unless another is more than 2% larger. */
const PREFER = 1.02;

/** A surface's logical size, and its recorded device pixels per logical pixel. */
export interface LayoutSurface {
  w: number;
  h: number;
  density: number;
}

/** A surface's place on the frame, in frame pixels; its label strip is the `LABEL` above `y`. */
export interface PlacedSurface {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ClipLayout {
  /** Frame pixels per logical pixel, the same for every surface. */
  scale: number;
  /** One per surface, in the order given. */
  surfaces: PlacedSurface[];
  /** The arrangement, for tests and logs: `row(0, col(1, 2))`. */
  shape: string;
}

type Node = number | { dir: "row" | "col"; a: Node; b: Node };

/** Every guillotine arrangement of `seq`, keeping its order. */
function trees(seq: number[]): Node[] {
  if (seq.length === 1) return [seq[0]];
  const out: Node[] = [];
  for (let k = 1; k < seq.length; k++) {
    const left = trees(seq.slice(0, k));
    const right = trees(seq.slice(k));
    for (const a of left) for (const b of right) for (const dir of ["row", "col"] as const) out.push({ dir, a, b });
  }
  return out;
}

function permutations(n: number): number[][] {
  const out: number[][] = [];
  const walk = (seq: number[], rest: number[]) => {
    if (rest.length === 0) out.push(seq);
    rest.forEach((x, i) => walk([...seq, x], [...rest.slice(0, i), ...rest.slice(i + 1)]));
  };
  walk([], Array.from({ length: n }, (_, i) => i));
  return out;
}

function size(node: Node, s: number, all: LayoutSurface[]): [number, number] {
  if (typeof node === "number") return [all[node].w * s, all[node].h * s + LABEL];
  const [aw, ah] = size(node.a, s, all);
  const [bw, bh] = size(node.b, s, all);
  return node.dir === "row" ? [aw + GAP + bw, Math.max(ah, bh)] : [Math.max(aw, bw), ah + GAP + bh];
}

/** The largest scale, up to `cap`, at which `node` fits the frame inside its margin; 0 where nothing does. */
function fit(node: Node, all: LayoutSurface[], cap: number): number {
  const fits = (s: number) => {
    const [w, h] = size(node, s, all);
    return w <= FRAME_W - 2 * MARGIN && h <= FRAME_H - 2 * MARGIN;
  };
  if (fits(cap)) return cap;
  let lo = 0;
  let hi = cap;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

function shapeOf(node: Node): string {
  return typeof node === "number" ? String(node) : `${node.dir}(${shapeOf(node.a)}, ${shapeOf(node.b)})`;
}

const even = (n: number) => Math.round(n / 2) * 2;

/** Lay `node` out in the cell at (x, y), `w` × `h`, centring each part across its split's axis. */
function place(node: Node, s: number, all: LayoutSurface[], x: number, y: number, out: PlacedSurface[]): void {
  if (typeof node === "number") {
    out[node] = { x: even(x), y: even(y + LABEL), w: even(all[node].w * s), h: even(all[node].h * s) };
    return;
  }
  const [w, h] = size(node, s, all);
  const [aw, ah] = size(node.a, s, all);
  const [bw, bh] = size(node.b, s, all);
  if (node.dir === "row") {
    place(node.a, s, all, x, y + (h - ah) / 2, out);
    place(node.b, s, all, x + aw + GAP, y + (h - bh) / 2, out);
  } else {
    place(node.a, s, all, x + (w - aw) / 2, y, out);
    place(node.b, s, all, x + (w - bw) / 2, y + ah + GAP, out);
  }
}

export function layoutClip(surfaces: LayoutSurface[]): ClipLayout {
  if (surfaces.length === 0) throw new Error("no surface to lay out");
  for (const v of surfaces) {
    if (!(v.w > 0 && v.h > 0 && v.density > 0)) throw new Error(`a surface needs a size and a density, not ${JSON.stringify(v)}`);
  }
  const cap = Math.min(...surfaces.map((v) => v.density));
  const best = (seqs: number[][]) => {
    let top: { node: Node; s: number } | null = null;
    for (const seq of seqs) {
      for (const node of trees(seq)) {
        const s = fit(node, surfaces, cap);
        if (!top || s > top.s) top = { node, s };
      }
    }
    return top!;
  };
  const journey = best([surfaces.map((_, i) => i)]);
  const any = best(permutations(surfaces.length));
  const pick = any.s > journey.s * PREFER ? any : journey;
  if (pick.s <= 0) throw new Error("these surfaces do not fit one frame at any scale");

  const [w, h] = size(pick.node, pick.s, surfaces);
  const out: PlacedSurface[] = [];
  place(pick.node, pick.s, surfaces, (FRAME_W - w) / 2, (FRAME_H - h) / 2, out);
  return { scale: pick.s, surfaces: out, shape: shapeOf(pick.node) };
}
