/**
 * Which of the `app` project's test files a landing's change reaches
 * (AFK-11877, for AFK-11886's narrowed `suite`): the rule of AFK-11815's
 * plan, part P2, and Verification standard 1.1.8 (b) and (c).
 *
 * The whole project runs where there is no list of changed paths or it is
 * empty, and where a changed path is one the selection can't follow: on the
 * fall-back list (`fallback.json`), loaded by the test setup or the global
 * setup as it loads, a module deleted or renamed, or a path that is no module
 * and that the read map neither names nor holds under an untraced child's
 * roots. Otherwise it runs each test file that is changed, that reads a
 * changed path (`reads.json`), whose untraced child's roots hold one, or whose
 * run-time imports reach one: reach.mjs's import graph, with the setup as it
 * loads and the loads the graph can't see (`edges.json`).
 *
 * A change to the read map itself is followed where main's copy of it is at
 * hand (AFK-13110): it runs each test file whose entry the change moved,
 * against main's, and the files that read the map, and runs whole without
 * main's copy. A change to the checks file is followed likewise (AFK-13496):
 * it runs whole where it moves what reaches every test file, and otherwise
 * runs the test files the read map records reading it. A listing is
 * followed to a changed path deeper under its directory where the path's
 * entry directly under it is new to main's tree or gone from it (AFK-13913).
 */
import type { Readings } from "./graph.mts";

/** The read map: each path to the test files that read it (`dir/*` a listing, `dir/**` a tree), and each test file with an untraced child to that child's roots. */
export type ReadMap = { reads: Record<string, string[]>; untraced: Record<string, string[]> };

/**
 * What a test file loads at run time that the graph doesn't show: `tests`,
 * each file's own, `setup`, a module's that the test setup loads for it, and
 * `modules`, what a module loads by a computed import or as a worker
 * thread's script (AFK-11886), kept by hand and held by
 * `src/lib/computed-loads.guard.ts`.
 */
export type Edges = { tests: Record<string, string[]>; setup: Record<string, string[]>; modules?: Record<string, string[]> };

/**
 * The literal roots of `hands_back:` globs, as `ownedRoots` in
 * src/lib/handed-back-reads.ts reads them for the test setup, written here
 * so the selection loads nothing of the repo but guardrail files (the
 * Security lead's verdict on AFK-11886); select.test.ts holds the two equal.
 */
export function handedBackRootsOf(globs: string[]): string[] {
  return globs
    .filter((g) => !g.startsWith("!"))
    .map((g) => {
      const literal = g.replace(/^\.\//, "").split(/[*?]/)[0]!;
      return /[*?]/.test(g) ? literal.slice(0, literal.lastIndexOf("/") + 1).replace(/\/$/, "") : literal.replace(/\/+$/, "");
    });
}

/** The module the test setup loads for a file that reads under a root a check hands back (`src/test-setup.ts`). */
export const HAND_BACK = "src/lib/hand-back.ts";

/**
 * The paths that run the whole project, each with why, and the setup files
 * whose load closure does; and `map`, the read map, which the selection
 * follows by its change against main's copy (AFK-13110), running whole with
 * its own why where there is none, and `readers`, the test files that read
 * the map itself, which the map can't record of them.
 */
export type Fallback = { paths: { glob: string; why: string }[]; setup: string[]; map?: { path: string; why: string; readers: string[] }; checks?: { path: string; why: string } };

/** The read map as its file holds it: the map, and the test files it was recorded over. */
export type MapFile = ReadMap & { commit?: string; tests?: string[]; known?: string[] };

export type Reason = "changed" | "reads" | "untraced" | "imports" | "map";
export type Whole = { path: string | null; why: string };
export type Selection = { whole: Whole | null; files: string[]; by: Record<string, Reason> };

export type SelectInput = {
  changed: string[] | null;
  tests: string[];
  readings: Readings;
  reads: ReadMap;
  edges: Edges;
  fallback: Fallback;
  /** The roots of every check's `hands_back:` globs, under which a read loads {@link HAND_BACK}. */
  handedBack?: string[];
  /** Whether a path is in the tree the landing leaves. */
  exists: (p: string) => boolean;
  /** Whether a path is in main's tree (AFK-13913); absent where main's copy isn't at hand, which counts every entry under a listed directory as new. */
  inMain?: (p: string) => boolean;
  /** The test files the read map's change moved, by {@link mapMoved}; null or absent where main's copy isn't at hand, which runs a change to the map whole. */
  mapMoved?: string[] | null;
  /** Why the checks file's change runs whole, by {@link checksWhole}, or null where it moves nothing that reaches every test file; absent where main's copy isn't at hand, which runs it whole. */
  checksWhole?: string | null;
  isModule: (p: string) => boolean;
};

/** A glob's match: `**` any run of path, `*` any run within one name. */
export function globMatch(glob: string, p: string): boolean {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/?/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, ".*");
  return new RegExp(`^${re}$`).test(p);
}

/** Whether a read map key holds a path: the path itself, a listing of its directory, or a tree above it. */
export function keyHolds(key: string, p: string): boolean {
  if (key.endsWith("/**") || key === "**") return key === "**" || p.startsWith(key.slice(0, -2));
  if (key.endsWith("/*") || key === "*") return p.slice(0, Math.max(0, p.lastIndexOf("/"))) === key.slice(0, -2);
  return key === p;
}

/** Whether a root holds a path: `""` is the whole repo. */
export function underRoot(root: string, p: string): boolean {
  return root === "" || p === root || p.startsWith(`${root}/`);
}

/** Every module `from` reaches by the edges given, itself included. */
export function closure(edges: Map<string, string[]>, from: Iterable<string>): Set<string> {
  const seen = new Set(from);
  const todo = [...seen];
  while (todo.length) {
    const fresh = (edges.get(todo.pop()!) ?? []).filter((to) => !seen.has(to));
    fresh.forEach((to) => seen.add(to));
    todo.push(...fresh);
  }
  return seen;
}

/** The test file whose snapshots a path holds: vitest reads `dir/__snapshots__/x.test.ts.snap` for `dir/x.test.ts`, or null. */
export function snapshotOwner(p: string): string | null {
  const m = /^(.*?)__snapshots__\/([^/]+)\.snap$/.exec(p);
  return m ? `${m[1]}${m[2]}` : null;
}

/**
 * Whether a listing key holds, for the selection, a changed path deeper
 * under its directory (AFK-13913): where the path's entry directly under the
 * directory is in only one of main's tree and the landed tree, so the change
 * adds that entry to the listing or takes it out, though git names no path
 * directly in the directory. Without main's tree every such entry counts.
 */
export function listingMoved(input: Pick<SelectInput, "exists" | "inMain">, key: string, p: string): boolean {
  if (!key.endsWith("/*") && key !== "*") return false;
  const dir = key.slice(0, -2);
  const prefix = dir === "" ? "" : `${dir}/`;
  if (!p.startsWith(prefix)) return false;
  const rest = p.slice(prefix.length);
  if (!rest.includes("/")) return false;
  const entry = `${prefix}${rest.slice(0, rest.indexOf("/"))}`;
  return !input.inMain || input.inMain(entry) !== input.exists(entry);
}

/**
 * The test files that read a path, by the map or as their own snapshots, or
 * hold it under an untraced child's roots, by reason: with `listings`, a
 * listing whose entry the path's change adds or takes out reads it too.
 */
function readersOf(input: SelectInput, p: string, listings = false): [string, Reason][] {
  const owner = snapshotOwner(p);
  const own: [string, Reason][] = owner !== null && input.tests.includes(owner) ? [[owner, "reads"]] : [];
  const reads = Object.entries(input.reads.reads).filter(([key]) => keyHolds(key, p) || (listings && listingMoved(input, key, p))).flatMap(([, files]) => files.map((f): [string, Reason] => [f, "reads"]));
  const untraced = Object.entries(input.reads.untraced).filter(([, roots]) => roots.some((r) => underRoot(r, p))).map(([file]): [string, Reason] => [file, "untraced"]);
  return [...own, ...reads, ...untraced];
}

/**
 * Whether a changed path is a module the landing's tree no longer holds: a
 * deletion, or a rename's old side, since the list names both sides of a
 * rename. The landed tree's graph no longer holds it either, so its absence
 * from the tree alone says so (AFK-11886).
 */
function deleted(input: SelectInput, p: string): boolean {
  return input.isModule(p) && !input.exists(p);
}

/** The files on one side of a list and not the other. */
function apart(a: string[] = [], b: string[] = []): string[] {
  const inA = new Set(a);
  const inB = new Set(b);
  return [...a.filter((f) => !inB.has(f)), ...b.filter((f) => !inA.has(f))];
}

/**
 * The test files whose entries the read map's change moved (AFK-13110), from
 * main's copy to the tree's: each added to or dropped from `tests` or
 * `known`, or from a `reads` key's list, and each whose `untraced` roots
 * changed. Null where the file holds anything else that changed, which the
 * selection can't follow.
 */
export function mapMoved(before: MapFile, after: MapFile): string[] | null {
  const FOLLOWED = new Set(["commit", "tests", "known", "reads", "untraced"]);
  const other = (m: MapFile) => JSON.stringify(Object.entries(m).filter(([k]) => !FOLLOWED.has(k)).sort(([a], [b]) => a.localeCompare(b)));
  if (other(before) !== other(after)) return null;
  const keys = (a: Record<string, string[]>, b: Record<string, string[]>) => [...new Set([...Object.keys(a), ...Object.keys(b)])];
  const moved = [
    ...apart(before.tests, after.tests),
    ...apart(before.known, after.known),
    ...keys(before.reads, after.reads).flatMap((k) => apart(before.reads[k], after.reads[k])),
    ...keys(before.untraced, after.untraced).filter((f) => apart(before.untraced[f], after.untraced[f]).length > 0 || !(f in before.untraced) || !(f in after.untraced)),
  ];
  return [...new Set(moved)].sort();
}

/**
 * Why a change to the checks file runs the whole project (AFK-13496), main's
 * text against the tree's, or null where it moves nothing that reaches every
 * test file: the `hands_back:` globs, flattened raw as vitest.config.mts
 * hands them to the test setup, the top-level `image`, `env`, `setup` and
 * `keep`, and the `suite` check's own entry. Either side that doesn't parse
 * runs whole. The parser is given, so the selection loads nothing of its own.
 */
export function checksWhole(before: string, after: string, parse: (text: string) => unknown): string | null {
  type Checks = { image?: unknown; env?: unknown; setup?: unknown; keep?: unknown; checks: Record<string, { hands_back?: unknown[] } | null> };
  const read = (text: string): Checks | null => {
    try {
      const c = parse(text) as Checks | null;
      return c && typeof c === "object" && c.checks && typeof c.checks === "object" ? c : null;
    } catch {
      return null;
    }
  };
  const [b, a] = [read(before), read(after)];
  if (!b || !a) return `${!b ? "main's" : "the tree's"} copy doesn't parse`;
  const fields: [string, (c: Checks) => unknown][] = [
    ["its hands_back: globs differ", (c) => Object.values(c.checks).flatMap((k) => k?.hands_back ?? [])],
    ["its image differs", (c) => c.image],
    ["its env differs", (c) => c.env],
    ["its setup differs", (c) => c.setup],
    ["its keep differs", (c) => c.keep],
    ["its suite check differs", (c) => c.checks.suite],
  ];
  const moved = fields.find(([, of]) => JSON.stringify(of(b)) !== JSON.stringify(of(a)));
  return moved ? `${moved[0]} from main's` : null;
}

/** For the checks file's path, whether it runs whole: null where its change against main's moves nothing every test file reads; undefined for any other path. */
function checksWholeFor(input: SelectInput, p: string): Whole | null | undefined {
  const checks = input.fallback.checks;
  if (p !== checks?.path) return undefined;
  return input.checksWhole === null ? null : { path: p, why: input.checksWhole ?? checks.why };
}

/** For the read map's path, whether it runs whole: null where its change against main's is known; undefined for any other path. */
function mapWhole(input: SelectInput, p: string): Whole | null | undefined {
  const map = input.fallback.map;
  if (p !== map?.path) return undefined;
  return input.mapMoved ? null : { path: p, why: map.why };
}

/** Why a changed path runs the whole project, or null where the selection follows it. */
export function wholeFor(input: SelectInput, p: string, setupLoads: Set<string>): Whole | null {
  const own = p === input.fallback.map?.path ? mapWhole(input, p) : checksWholeFor(input, p);
  if (own !== undefined) return own;
  const listed = input.fallback.paths.find((f) => globMatch(f.glob, p));
  if (listed) return { path: p, why: listed.why };
  if (setupLoads.has(p)) return { path: p, why: "the test setup loads it" };
  if (!input.isModule(p)) return readersOf(input, p).length === 0 ? { path: p, why: "no module, and the read map doesn't name it" } : null;
  return deleted(input, p) ? { path: p, why: "a module deleted or renamed" } : null;
}

/** Each pair of `[from, [to…]]` as an edge `to → from`. */
function reversed(pairs: Iterable<[string, string[]]>): [string, string][] {
  return [...pairs].flatMap(([from, tos]) => tos.map((to): [string, string] => [to, from]));
}

/** A read map key's path: a listing's or a tree's directory, or the path read. */
const pathOfKey = (key: string) => key.replace(/\/?\*\*?$/, "");

/** Each test file that reads under a handed-back root, to {@link HAND_BACK}, which the test setup loads for it. */
function handBackLoads(input: SelectInput): [string, string[]][] {
  const roots = input.handedBack ?? [];
  const under = (key: string) => roots.some((r) => underRoot(r, pathOfKey(key)) || (key.endsWith("**") && underRoot(pathOfKey(key), r)));
  const readers = new Set(Object.entries(input.reads.reads).filter(([key]) => under(key)).flatMap(([, files]) => files));
  return [...readers].map((f) => [f, [HAND_BACK]]);
}

/** The run reading with the setup's, the modules' and the tests' own run-time loads added, reversed: each module to its importers. */
function importers(input: SelectInput): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const loads = [input.edges.setup, input.edges.tests, input.edges.modules ?? {}].flatMap((e) => Object.entries(e));
  const edges = [...reversed(input.readings.run), ...reversed(loads), ...reversed(handBackLoads(input))];
  edges.forEach(([to, from]) => out.set(to, [...(out.get(to) ?? []), from]));
  return out;
}

/** The first changed path the selection can't follow, as a whole run, or null. */
function wholeOf(input: SelectInput): Whole | null {
  if (!input.changed || input.changed.length === 0) return { path: null, why: "no list" };
  const setupLoads = closure(input.readings.load, input.fallback.setup);
  return input.changed.map((p) => wholeFor(input, p, setupLoads)).find((w) => w !== null) ?? null;
}

/** The test files a change to the read map runs (AFK-13110): those whose entries it moved, and those that read the map itself. */
function mapFiles(input: SelectInput, changed: string[]): string[] {
  const map = input.fallback.map;
  if (!map?.path || !input.mapMoved) return [];
  return changed.includes(map.path) ? [...input.mapMoved, ...map.readers] : [];
}

/** The test files the changed paths reach, each by its first reason: changed itself, read, under an untraced child's roots, or imported. */
export function reachedBy(input: SelectInput, changed: string[]): Record<string, Reason> {
  const tests = new Set(input.tests);
  const found: [string, Reason][] = [
    ...changed.map((p): [string, Reason] => [p, "changed"]),
    ...changed.flatMap((p) => readersOf(input, p, true)),
    ...mapFiles(input, changed).map((f): [string, Reason] => [f, "map"]),
    ...[...closure(importers(input), changed)].map((f): [string, Reason] => [f, "imports"]),
  ];
  const by: Record<string, Reason> = {};
  found.filter(([f]) => tests.has(f) && !(f in by)).forEach(([f, why]) => (by[f] ??= why));
  return by;
}

/** The selection for one landing's changed paths. */
export function select(input: SelectInput): Selection {
  const whole = wholeOf(input);
  if (whole) return { whole, files: input.tests, by: {} };
  const by = reachedBy(input, input.changed!);
  return { whole: null, files: Object.keys(by).sort(), by };
}
