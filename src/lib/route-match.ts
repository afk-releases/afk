/**
 * Matching a request's path to a route as the app's filesystem names it
 * (`/api/products/[id]/todos`, `/git/[...path]`, `/p/[product]/settings/[[...level]]`),
 * the way Next picks among them: segment by segment, a static segment over a
 * dynamic one, a dynamic one over a catch-all. Pure, for the route manifest
 * (`route-manifest.ts`) and its test.
 */

export interface Matched<T> {
  pattern: string;
  value: T;
  params: Record<string, string | string[]>;
}

type Seg =
  | { kind: "static"; text: string }
  | { kind: "param"; name: string }
  | { kind: "rest"; name: string; optional: boolean };

function parse(pattern: string): Seg[] {
  return pattern
    .split("/")
    .filter(Boolean)
    .map((s): Seg => {
      const optional = /^\[\[\.\.\.(.+)\]\]$/.exec(s);
      if (optional) return { kind: "rest", name: optional[1], optional: true };
      const rest = /^\[\.\.\.(.+)\]$/.exec(s);
      if (rest) return { kind: "rest", name: rest[1], optional: false };
      const param = /^\[(.+)\]$/.exec(s);
      if (param) return { kind: "param", name: param[1] };
      return { kind: "static", text: s };
    });
}

/** The params a pattern takes from a path's segments, or null where it doesn't match. */
function matchSegs(segs: Seg[], parts: string[]): Record<string, string | string[]> | null {
  const params: Record<string, string | string[]> = {};
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (seg.kind === "rest") {
      const rest = parts.slice(i);
      if (!rest.length && !seg.optional) return null;
      params[seg.name] = rest;
      return params;
    }
    const part = parts[i];
    if (part === undefined) return null;
    if (seg.kind === "static" ? seg.text !== part : !part) return null;
    if (seg.kind === "param") params[seg.name] = part;
  }
  return segs.length === parts.length ? params : null;
}

/** Lower sorts first: static, then dynamic, then catch-all, compared segment by segment. */
function rank(segs: Seg[]): number[] {
  return segs.map((s) => (s.kind === "static" ? 0 : s.kind === "param" ? 1 : 2));
}

function compareRanks(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? -1;
    const y = b[i] ?? -1;
    if (x !== y) return x - y;
  }
  return 0;
}

/** A table of patterns, compiled once, that answers which one a path is. */
export function routeTable<T>(entries: Record<string, T>): (path: string) => Matched<T> | null {
  const compiled = Object.entries(entries)
    .map(([pattern, value]) => ({ pattern, value, segs: parse(pattern) }))
    .sort((a, b) => compareRanks(rank(a.segs), rank(b.segs)));
  return (path: string) => {
    let parts: string[];
    try {
      parts = path.split("/").filter(Boolean).map(decodeURIComponent);
    } catch {
      return null;
    }
    for (const c of compiled) {
      const params = matchSegs(c.segs, parts);
      if (params) return { pattern: c.pattern, value: c.value, params };
    }
    return null;
  };
}
