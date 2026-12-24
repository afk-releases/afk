import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readGraph, structureFigures } from "./import-structure";

/**
 * The codebase pass's Change reach figures (AFK-3337):
 * `plugin/afk/skills/improve-codebase-architecture/reach.mjs`, which a pass
 * runs over a product's import graph on any stack. These pin its figures
 * against graphs small enough to count by hand.
 */

type Edges = Map<string, string[]>;
type Spread = { landings: number; median: number | null; p90: number | null; overHalf: number | null; underTwentieth: number | null };
const scriptPath = path.resolve(__dirname, "..", "..", "plugin", "afk", "skills", "improve-codebase-architecture", "reach.mjs");
const reach = (await import(/* @vite-ignore */ scriptPath)) as {
  TEST_PATH: RegExp;
  readingsOf: (graph: unknown, strip?: string) => Record<string, Edges>;
  cyclicGroups: (edges: Edges) => string[][];
  propagationCost: (edges: Edges) => number;
  landingsOfLog: (log: string) => string[][];
  timesOf: (json: unknown, strip?: string) => Map<string, number>;
  importsOf: (text: string) => { specifier: string; kind: "load" | "lazy" | "type" }[];
  scanGraph: (root: string, dirs: string[]) => Record<string, { load: string[]; lazy: string[]; type: string[] }>;
  figures: (input: { graph: unknown; times?: Map<string, number> | null; landings?: string[][] | null; strip?: string }) => {
    modules: number;
    cycles: Record<string, { largest: number; share: number; groups: number }>;
    propagation: Record<string, number>;
    suiteReach?: Spread & { modules: Spread; suiteMs: number; timedNotInGraph: number };
  };
};

const root = mkdtempSync(path.join(tmpdir(), "afk-pass-reach-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("reach.mjs, the pass's Change reach figures (AFK-3337)", () => {
  it("reads a flat graph as one reading, and counts its cyclic group and propagation cost", () => {
    // a -> b -> c -> a is one group of three; d imports a; e stands alone.
    const graph = { "a.ts": ["b.ts"], "b.ts": ["c.ts"], "c.ts": ["a.ts"], "d.ts": ["a.ts"], "e.ts": [] };
    const f = reach.figures({ graph });
    expect(f.modules).toBe(5);
    expect(f.cycles).toEqual({ all: { largest: 3, share: 0.6, groups: 1 } });
    // a, b and c reach 3 each, d reaches 4, e reaches 1: 14 of 25.
    expect(f.propagation).toEqual({ all: 0.56 });
  });

  it("tells load-time imports from lazy ones where the graph gives kinds, and erases type-only ones", () => {
    const graph = {
      "a.ts": { load: ["b.ts"], lazy: [], type: ["c.ts"] },
      "b.ts": { load: [], lazy: ["a.ts"], type: [] },
      "c.ts": { load: [], lazy: [], type: ["a.ts"] },
    };
    const f = reach.figures({ graph });
    expect(f.cycles.load).toEqual({ largest: 0, share: 0, groups: 0 });
    expect(f.cycles.run).toEqual({ largest: 2, share: 0.667, groups: 1 });
    expect(f.cycles.all).toBeUndefined();
    // load: a reaches a and b, b and c themselves: 4 of 9. run: a and b reach both: 5 of 9.
    expect(f.propagation).toEqual({ load: 0.444, run: 0.556 });
  });

  it("leaves test files out of the module counts, whether timed or named as tests", () => {
    const graph = { "src/a.ts": ["src/b.ts"], "src/b.ts": [], "src/a.test.ts": ["src/a.ts"], "tests/e2e.py": ["src/b.ts"], "src/odd.ts": ["src/a.ts"] };
    const times = new Map([["src/odd.ts", 10]]);
    expect(reach.figures({ graph, times }).modules).toBe(2);
    for (const p of ["a.test.ts", "x/a.spec.tsx", "__tests__/a.js", "test_orders.py", "orders_test.go", "models/user_spec.rb"]) expect([p, reach.TEST_PATH.test(p)]).toEqual([p, true]);
    for (const p of ["src/testing.ts", "src/contest.ts", "lib/latest.go", "src/lib/session-spec.ts", "src/lib/journey-test.ts"]) expect([p, reach.TEST_PATH.test(p)]).toEqual([p, false]);
  });

  it("gives each landing's share of the suite's time that reaches its changes, and the median over them", () => {
    // store.ts is reached by two tests (60 + 30 of 100 ms); view.ts by one (10).
    const graph = {
      "store.ts": [],
      "orders.ts": ["store.ts"],
      "view.ts": [],
      "orders.test.ts": ["orders.ts"],
      "store.test.ts": ["store.ts"],
      "view.test.ts": ["view.ts"],
    };
    const times = reach.timesOf({ files: [{ path: "orders.test.ts", medianMs: 60 }, { path: "store.test.ts", medianMs: 30 }, { path: "view.test.ts", medianMs: 10 }, { path: "gone.test.ts", medianMs: 0 }] });
    const landings = [["store.ts"], ["view.ts"], ["view.test.ts", "README.md"], ["orders.ts", "view.ts"], ["README.md"]];
    const f = reach.figures({ graph, times, landings });
    // 0.9, 0.1, 0.1, 0.7, 0: median 0.1, 9 in 10 at 0.9, two past half and one under a twentieth.
    // The test-only and README-only landings change no module: 0.9, 0.1 and 0.7 have median 0.7 (AFK-7850).
    expect(f.suiteReach).toEqual({
      landings: 5, median: 0.1, p90: 0.9, overHalf: 0.4, underTwentieth: 0.2,
      modules: { landings: 3, median: 0.7, p90: 0.9, overHalf: 0.667, underTwentieth: 0 },
      suiteMs: 100, timedNotInGraph: 1,
    });
  });

  it("reads null for the module landings' figures where no landing changes a module (AFK-7850)", () => {
    // odd.ts is timed, so a test though its name isn't; notes.md is outside the graph.
    const graph = { "a.ts": [], "odd.ts": ["a.ts"], "a.test.ts": ["a.ts"] };
    const times = new Map([["a.test.ts", 40], ["odd.ts", 60]]);
    const f = reach.figures({ graph, times, landings: [["a.test.ts"], ["odd.ts", "notes.md"]] });
    expect(f.suiteReach).toEqual({
      landings: 2, median: 0.4, p90: 0.6, overHalf: 0.5, underTwentieth: 0,
      modules: { landings: 0, median: null, p90: null, overHalf: null, underTwentieth: null },
      suiteMs: 100, timedNotInGraph: 0,
    });
  });

  it("takes a prefix off every path, so a graph's, times' and landings' paths match", () => {
    const graph = { "./a.ts": ["./b.ts"], "./b.ts": [], "./a.test.ts": ["./a.ts"] };
    const f = reach.figures({ graph, times: reach.timesOf({ "./a.test.ts": 5 }, "./"), landings: [["./b.ts"]], strip: "./" });
    expect(f.suiteReach?.median).toBe(1);
  });

  it("reads a run of commits from one session as one landing, and leaves out the lander's own", () => {
    // git log prints newest first.
    const log = ["\x1es2\x1f\nc.ts\n", "\x1es2\x1f\nb.ts\nc.ts\n", "\x1e\x1f\ndocs/store/x.md\n", "\x1es1\x1f\na.ts\n"].join("");
    expect(reach.landingsOfLog(log)).toEqual([["a.ts"], ["b.ts", "c.ts"]]);
    // A history no lander wrote: each commit is a landing.
    expect(reach.landingsOfLog(["\x1e\x1f\nb.ts\n", "\x1e\x1f\na.ts\n"].join(""))).toEqual([["a.ts"], ["b.ts"]]);
  });

  it("tells each import's kind by syntax, past comments and strings", () => {
    const text = [
      'import type { A } from "./a";',
      'import { type B, type C } from "./b";',
      "import { type D, E } from './c';",
      'import x from "./d"; // import y from "./commented"',
      "/* import z from './blocked' */",
      'export * from "./e";',
      'export type { F } from "./f";',
      'export { G } from "./g";',
      'import "./h";',
      'const m = await import("./i");',
      'type T = typeof import("./j");',
      'let k: import("./k").K;',
      'import("./l").then(() => 1);',
      'const r = require("./m");',
      'const s = "import q from \'./quoted\'";',
      "import {\n  n1,\n  n2,\n} from './n';",
      "export const o = 1;",
    ].join("\n");
    const got = Object.fromEntries(reach.importsOf(text).map((i) => [i.specifier, i.kind]));
    expect(got).toEqual({
      "./a": "type", "./b": "type", "./c": "load", "./d": "load", "./e": "load", "./f": "type", "./g": "load", "./h": "load",
      "./i": "lazy", "./j": "type", "./k": "type", "./l": "lazy", "./m": "load", "./n": "load",
    });
  });

  it("resolves relative imports, a tsconfig's paths and a .js written for a .ts, among the files scanned", () => {
    const dir = path.join(root, "scan");
    const write = (file: string, text: string) => {
      execFileSync("mkdir", ["-p", path.dirname(path.join(dir, file))], { cwd: root });
      writeFileSync(path.join(dir, file), text);
    };
    write("tsconfig.json", '{ // a comment\n "compilerOptions": { "paths": { "~/*": ["./src/*"], }, }, }');
    write("src/a.ts", 'import { b } from "~/b";\nimport type { C } from "./c/index.js";\nimport React from "react";\nexport const a = () => import("./d.js");');
    write("src/b.ts", 'import { a } from "./a";\nexport const b = 1;');
    write("src/c/index.ts", "export type C = 1;");
    write("src/d.ts", "export const d = 1;");
    write("src/types.d.ts", 'import "./a";');
    write("node_modules/react/index.js", "");
    const graph = reach.scanGraph(dir, ["src"]);
    expect(graph).toEqual({
      "src/a.ts": { load: ["src/b.ts"], lazy: ["src/d.ts"], type: ["src/c/index.ts"] },
      "src/b.ts": { load: ["src/a.ts"], lazy: [], type: [] },
      "src/c/index.ts": { load: [], lazy: [], type: [] },
      "src/d.ts": { load: [], lazy: [], type: [] },
    });
    expect(reach.figures({ graph }).cycles.load).toEqual({ largest: 2, share: 0.5, groups: 1 });
  });

  /* What the tech lead holds Q14 to (AFK-5970's terms on AFK-3337): a pass
     can't install afk in its pod, so the scan must read afk's own graph as
     the structure guard does, edge for edge. */
  it("reads afk's own src as the structure guard does, edge for edge, with its figures", () => {
    const repo = path.resolve(__dirname, "..", "..");
    const scanned = reach.scanGraph(repo, ["src"]);
    const guard = readGraph();
    const sorted = (e: { load: Iterable<string>; lazy: Iterable<string>; type: Iterable<string> }) => ({ load: [...e.load].sort(), lazy: [...e.lazy].sort(), type: [...e.type].sort() });
    const differ = [...guard].filter(([file, edges]) => !scanned[file] || JSON.stringify(sorted(scanned[file])) !== JSON.stringify(sorted(edges))).map(([file]) => file);
    expect(differ).toEqual([]);
    const f = reach.figures({ graph: scanned });
    const g = structureFigures(guard);
    expect(f.modules).toBe(g.modules);
    expect(f.cycles.load.groups).toBe(g.loadCycles);
    expect(f.cycles.run.largest).toBe(g.largestRunGroup);
    expect(f.propagation.load).toBeCloseTo(g.loadCost, 3);
    expect(f.propagation.run).toBeCloseTo(g.runCost, 3);
  });

  it("reads landings from a repo's history by its Afk-Session trailers when run as a command", () => {
    const repo = path.join(root, "repo");
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root, encoding: "utf8" });
    execFileSync("git", ["init", "-q", "-b", "main", repo], { cwd: root });
    const commit = (file: string, message: string) => {
      writeFileSync(path.join(repo, file), `${message}\n`);
      git("add", file);
      git("commit", "-q", "-m", message);
    };
    commit("store.ts", "base");
    const since = git("rev-parse", "HEAD").trim();
    commit("store.ts", "one\n\nAfk-Todo: X-1\nAfk-Session: s1");
    commit("view.ts", "two\n\nAfk-Todo: X-1\nAfk-Session: s1");
    commit("view.ts", "three\n\nAfk-Todo: X-2\nAfk-Session: s2");
    const graphFile = path.join(root, "graph.json");
    const timesFile = path.join(root, "times.json");
    writeFileSync(graphFile, JSON.stringify({ "store.ts": [], "view.ts": [], "store.test.ts": ["store.ts"], "view.test.ts": ["view.ts"] }));
    writeFileSync(timesFile, JSON.stringify({ "store.test.ts": 75, "view.test.ts": 25 }));
    const out = JSON.parse(execFileSync(process.execPath, [scriptPath, "--graph", graphFile, "--tests", timesFile, "--git", repo, "--since", since], { cwd: root, encoding: "utf8" }));
    // Landing s1 changed both (1.0), s2 view.ts alone (0.25).
    const spread = { landings: 2, median: 0.25, p90: 1, overHalf: 0.5, underTwentieth: 0 };
    expect(out.suiteReach).toEqual({ ...spread, modules: spread, suiteMs: 100, timedNotInGraph: 0 });
    expect(out.modules).toBe(2);
  });
});
