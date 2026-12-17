import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Baseline,
  type Graph,
  BARREL,
  FACADE,
  barrelFaults,
  barrelImporters,
  cyclicGroups,
  dodges,
  edgesOf,
  facadeFaults,
  facadeFiles,
  facadeImporters,
  importsByKind,
  namedImports,
  names,
  propagationCost,
  readGraph,
  runCycles,
  setupClosureFaults,
  storeClosure,
  storeNameBreaches,
  structureFaults,
  structureFigures,
  typeCycleModules,
} from "./import-structure";
import { ROOT } from "./guardrails/imports";
import { guardedAmong, parseGuardrails } from "./guardrails/manifest";
import { type LayerBaseline, LAYERS, layerFaults, layerOf, layerReading, readLayerGraph, testOnly, unreadTargets } from "./import-layers";
import ts from "typescript";
import { readJson, treeGraph } from "../../scripts/suite-select/graph.mts";
import { closure, type Fallback } from "../../scripts/suite-select/select.mts";

/**
 * afk's import structure, held as a ratchet (AFK-5213, the Verification
 * standard's rule 1.1.4).
 *
 * At e032c442, 307 of 1,475 modules under `src` formed one cycle at run time,
 * held together by 40 lazy `import()`s that each fetch a module already
 * reaching the importer at load. So this fails what a change adds: a new
 * cycle at load, a new lazy import that dodges one, the store or the
 * domain in a run-time cycle, or the store and the domain reaching a module
 * at run time that they didn't (AFK-5227). Once the store, the cells cluster
 * and the session manager had left the run-time group, it fails a new
 * run-time cycle too, and lists those still standing, each with why
 * (`runCycles`, AFK-5231), until AFK-6048 cuts them. `import-structure.baseline.json`
 * lists what main has today, and an entry that is gone fails too, so the
 * lists only shrink. The groups' sizes and propagation cost also move when a change adds
 * nothing named here, so they are printed and never held.
 *
 * The baseline sits outside every glob in `.afk/guardrails.yaml`, so a fall
 * written into it waits on no one. A change that adds an entry says why in its
 * proof, and the Verify reads the baseline's diff for it.
 *
 * The layer check of afk's tree (AFK-6045) runs here too, so both guards read
 * each module once, in one module context: `readModule` keeps every module's
 * imports, resolved, for each list that reads them (AFK-8670). Its fixture
 * tests are in `import-layers.test.ts`.
 *
 * So does the setup's closure (AFK-14389): the modules the suite's setup
 * files load, read as the suite's selection reads them, through
 * `scripts/suite-select/graph.mts`'s `treeGraph` and `select.mts`'s
 * `closure` over the `setup` files `fallback.json` names. A change to any of
 * them runs the whole suite, so `setup-closure.baseline.json` lists them, and
 * a module a change adds fails with the chain that loads it until the change
 * lists it and says why in its commit. That reading walks the whole tree
 * once more, apart from `readGraph`'s walk of `src`, since it is the
 * selection's own.
 */

const BASELINE = path.join(__dirname, "import-structure.baseline.json");

const SETUP_BASELINE = path.join(__dirname, "setup-closure.baseline.json");

/** A list worked out once per run, at the first test that reads it, for every test that does. */
const once = <T,>(read: () => T) => {
  let value: T | undefined;
  return () => (value ??= read());
};

/** Every file the façade's and the barrel's lists read, walked once for both. */
const takers = once(facadeFiles);
const facade = once(() => facadeImporters(takers()));
const barrel = once(() => barrelImporters(takers()));

const HOW =
  "afk's import structure has gained a cycle at load or at run time, a lazy import that dodges one, or a store or domain module in a run-time cycle, or the store and the domain newly reach a module at run time, or a type-only import pulls a module into a cycle, or the baseline lists one that is gone. Fix a new one in the code: move the shared code down, or hand in what the code below needs; never a lazy import(); a type the module below needs moves down to it. Take a gone one out of src/lib/import-structure.baseline.json, and put a shrunk run-time cycle's modules in place of its entry. An entry added there says why in the change's proof (rule 1.1.4, AFK-5213).";

/** A fixture graph from `from: [load, lazy, type]` lists. */
function graphOf(spec: Record<string, { load?: string[]; lazy?: string[]; type?: string[] }>): Graph {
  const graph: Graph = new Map();
  const names = new Set(Object.keys(spec));
  for (const e of Object.values(spec)) for (const t of [...(e.load ?? []), ...(e.lazy ?? []), ...(e.type ?? [])]) names.add(t);
  for (const name of names) {
    const e = spec[name] ?? {};
    graph.set(name, { load: new Set(e.load), lazy: new Set(e.lazy), type: new Set(e.type) });
  }
  return graph;
}

const EMPTY: Baseline = { loadCycles: [], dodges: [], runCycles: {}, storeExceptions: [], storeClosure: [], facadeImporters: [], barrelImporters: [] };

/** A baseline over a fixture graph that lists its store closure and run-time cycles as they stand, so a test reads the other lists alone. */
const held = (g: Graph, b: Partial<Baseline> = {}): Baseline => ({
  ...EMPTY,
  storeClosure: storeClosure(g),
  runCycles: Object.fromEntries(runCycles(g, b.storeExceptions).map((c) => [c.join(" "), "why"])),
  ...b,
});

describe("afk's import structure (AFK-5213)", () => {
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as Baseline;
  const graph = readGraph();

  it("reads src, telling load, lazy and type-only imports apart", () => {
    // The todo writes' wrapper loads the products binding, and session-manager.ts is reached lazily from many.
    expect(graph.get("src/lib/store/bound/todo-writes.ts")?.load.has("src/lib/store/bound/products.ts")).toBe(true);
    expect(graph.size).toBeGreaterThan(1000);
    const source = ts.createSourceFile(
      "x.ts",
      [
        'import { a } from "./a";',
        'import type { B } from "./b";',
        'import { type C } from "./c";',
        'import { type D, d } from "./d";',
        'export { e } from "./e";',
        'export type { F } from "./f";',
        'type G = import("./g").G;',
        'const h = () => import("./h");',
        'const i = require("./i");',
      ].join("\n"),
      ts.ScriptTarget.Latest,
    );
    expect(importsByKind(source)).toEqual([
      { specifier: "./a", kind: "load" },
      { specifier: "./b", kind: "type" },
      { specifier: "./c", kind: "type" },
      { specifier: "./d", kind: "load" },
      { specifier: "./e", kind: "load" },
      { specifier: "./f", kind: "type" },
      { specifier: "./g", kind: "type" },
      { specifier: "./h", kind: "lazy" },
      { specifier: "./i", kind: "load" },
    ]);
  });

  it("lists each run-time cycle with why it stands (AFK-5231)", () => {
    for (const [modules, why] of Object.entries(baseline.runCycles)) expect(why, modules).toMatch(/AFK-6048/);
  });

  it("adds no cycle at load or at run time, no dodging lazy import, and keeps the store and the domain out of run-time cycles", () => {
    expect(structureFaults(graph, baseline), HOW).toEqual([]);
  });

  it("adds no importer of the store's façade, and takes no wrapped name or area object from a store module (AFK-5228)", () => {
    expect(facadeFaults(facade(), baseline.facadeImporters, storeNameBreaches(takers()))).toEqual([]);
  });

  it("adds no importer of the domain's barrel (AFK-5229)", () => {
    expect(barrelFaults(barrel(), baseline.barrelImporters)).toEqual([]);
  });

  it("keeps the baseline one entry to a line and sorted, so branches that clear different entries merge", () => {
    const sorted: Baseline = {
      loadCycles: [...baseline.loadCycles].sort(),
      dodges: [...baseline.dodges].sort(),
      runCycles: Object.fromEntries(Object.entries(baseline.runCycles).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      storeExceptions: [...baseline.storeExceptions].sort(),
      storeClosure: [...baseline.storeClosure].sort(),
      facadeImporters: [...baseline.facadeImporters].sort(),
      barrelImporters: [...baseline.barrelImporters].sort(),
    };
    expect(readFileSync(BASELINE, "utf8")).toBe(JSON.stringify(sorted, null, 2) + "\n");
  });

  it("keeps the cells, environments and terminal modules out of a run-time cycle among themselves (AFK-5217)", () => {
    // These 17 formed one cycle at run time until AFK-5217 untangled them;
    // whether they sit in a run-time cycle of the whole graph is AFK-5231's.
    const cluster = new Set(
      [
        "cells/coordinator", "cells/environments", "cells/images", "cells/release", "cells/research", "cells/sessions", "cells/toolchains",
        "environments/deploy", "environments/own", "environments/pool-room", "mac-service/env-agent", "mac-service/forwards",
        "session-shells", "screens", "pty-server", "simulators", "runner-link",
      ].map((m) => `src/lib/${m}.ts`),
    );
    const run = edgesOf(graph, "run");
    const among = new Map([...cluster].map((m) => [m, (run.get(m) ?? []).filter((t) => cluster.has(t))]));
    expect(cyclicGroups(among), HOW).toEqual([]);
  });

  it("keeps the tool catalogue out of what the session manager's test helper loads (AFK-11079)", () => {
    // At load or lazily: session-wire.ts brought about 460 modules to each file that loads the
    // helper; the files whose sessions reach a tool factory import it themselves.
    const run = edgesOf(graph, "run");
    const seen = new Set(["src/lib/session-manager-testing.ts"]);
    for (const m of seen) for (const t of run.get(m) ?? []) seen.add(t);
    const tools = [...seen].filter((m) => m === "src/lib/session-wire.ts" || m === "src/lib/harness-mcp.ts" || m.startsWith("src/lib/tools/"));
    expect(seen.size).toBeGreaterThan(100);
    expect(tools).toEqual([]);
  });

  it("keeps the migrations and the drivers out of what a store binding loads (AFK-12241)", () => {
    // At load: about 8,000 modules over 500 test files that import a binding and may send it nothing.
    // The connection loads both at its first open.
    const load = edgesOf(graph, "load");
    const seen = new Set(["src/lib/store/bound/connection.ts"]);
    for (const m of seen) for (const t of load.get(m) ?? []) seen.add(t);
    expect(seen.has("src/lib/store/open.ts")).toBe(true);
    expect([...seen].filter((m) => m === "src/lib/store/migrations.ts" || m === "src/lib/store/driver.ts")).toEqual([]);
  });

  it("prints the groups' sizes and propagation cost, holding none of them", () => {
    const f = structureFigures(graph);
    const split = (files: string[]) =>
      `${files.length} (${files.filter((f) => f.startsWith("src/") && !/\.test\.tsx?$/.test(f)).length} in src outside tests, ${files.filter((f) => /\.test\.tsx?$/.test(f)).length} tests, ${files.filter((f) => f.startsWith("scripts/")).length} scripts, ${files.filter((f) => f.startsWith("e2e/")).length} in e2e)`;
    const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
    // Written straight to stdout: vitest's default reporter leaves out a passing test's console.
    process.stdout.write(
      [
        `import structure over ${f.modules} modules under src (AFK-5213):`,
        `  load-time cycles: ${f.loadCycles}`,
        `  largest run-time cyclic group: ${f.largestRunGroup} (${pct(f.largestRunGroup / f.modules)})`,
        `  run-time cycles listed: ${runCycles(graph, baseline.storeExceptions).map((g) => g.length).join(", ") || "none"}`,
        `  largest counting type-only imports: ${f.largestAllGroup} (${pct(f.largestAllGroup / f.modules)})`,
        `  modules type-only imports put in another cyclic group: ${typeCycleModules(graph).length}`,
        `  propagation cost: ${pct(f.loadCost)} at load, ${pct(f.runCost)} at run time`,
        `  store's run-time closure outside the store and the domain: ${storeClosure(graph).length} modules`,
        `  files taking the store's façade, db.ts: ${split(facade())}`,
        `  files taking the domain's barrel, domain.ts: ${split(barrel())}`,
      ].join("\n") + "\n",
    );
    expect(f.modules).toBe(graph.size);
  });

  describe("on fixture graphs", () => {
    it("fails a new load-time cycle, naming its modules", () => {
      const g = graphOf({ "src/lib/a.ts": { load: ["src/lib/b.ts"] }, "src/lib/b.ts": { load: ["src/lib/a.ts"] } });
      const faults = structureFaults(g, held(g));
      expect(faults).toHaveLength(1);
      expect(faults[0]).toMatch(/^New load-time cycle: src\/lib\/a\.ts src\/lib\/b\.ts\. Move the shared code down/);
      expect(structureFaults(g, held(g, { loadCycles: ["src/lib/a.ts src/lib/b.ts"] }))).toEqual([]);
    });

    it("fails a listed cycle that has grown, as a new one with the old one gone", () => {
      const g = graphOf({
        "src/lib/a.ts": { load: ["src/lib/b.ts"] },
        "src/lib/b.ts": { load: ["src/lib/c.ts"] },
        "src/lib/c.ts": { load: ["src/lib/a.ts"] },
      });
      expect(structureFaults(g, held(g, { loadCycles: ["src/lib/a.ts src/lib/b.ts"] }))).toEqual([
        expect.stringMatching(/^New load-time cycle: src\/lib\/a\.ts src\/lib\/b\.ts src\/lib\/c\.ts\./),
        "loadCycles lists src/lib/a.ts src/lib/b.ts, which is gone: take it out",
      ]);
    });

    it("fails a new run-time cycle, naming its modules, and passes it listed (AFK-5231)", () => {
      // Lazy imports only, dodging nothing: no load-time cycle, no dodge.
      const g = graphOf({ "src/lib/a.ts": { lazy: ["src/lib/b.ts"] }, "src/lib/b.ts": { lazy: ["src/lib/a.ts"] } });
      expect(cyclicGroups(edgesOf(g, "load"))).toEqual([]);
      expect(dodges(g)).toEqual([]);
      expect(structureFaults(g, held(g, { runCycles: {} }))).toEqual([
        expect.stringMatching(/^New run-time cycle: src\/lib\/a\.ts src\/lib\/b\.ts\. Move the shared code down/),
      ]);
      expect(structureFaults(g, held(g, { runCycles: { "src/lib/a.ts src/lib/b.ts": "why" } }))).toEqual([]);
    });

    it("fails a new load-time cycle once, not again as a run-time one (AFK-5231)", () => {
      const g = graphOf({ "src/lib/a.ts": { load: ["src/lib/b.ts"] }, "src/lib/b.ts": { load: ["src/lib/a.ts"] } });
      expect(runCycles(g)).toEqual([]);
      expect(structureFaults(g, held(g))).toEqual([expect.stringMatching(/^New load-time cycle:/)]);
    });

    it("fails a listed run-time cycle that has grown, naming the modules and edges that joined it (AFK-5231)", () => {
      const g = graphOf({
        "src/lib/a.ts": { lazy: ["src/lib/b.ts"] },
        "src/lib/b.ts": { lazy: ["src/lib/a.ts"], load: ["src/lib/c.ts"] },
        "src/lib/c.ts": { lazy: ["src/lib/a.ts"] },
      });
      expect(structureFaults(g, held(g, { runCycles: { "src/lib/a.ts src/lib/b.ts": "why" } }))).toEqual([
        "Run-time cycle grown: the run-time cycle listed as src/lib/a.ts src/lib/b.ts has grown, joined by src/lib/c.ts, through src/lib/b.ts -> src/lib/c.ts, src/lib/c.ts -> src/lib/a.ts. " +
          "Move the shared code down to a module both can import, or have the code above hand in what the code below needs (a parameter, a callback, or an interface declared below and set from above); never a lazy import() (rule 1.1.4, AFK-5213).",
      ]);
    });

    it("fails two listed run-time cycles merged into one, naming the edge that joined them (AFK-5231)", () => {
      const g = graphOf({
        "src/lib/a.ts": { lazy: ["src/lib/b.ts"] },
        "src/lib/b.ts": { lazy: ["src/lib/a.ts", "src/lib/c.ts"] },
        "src/lib/c.ts": { lazy: ["src/lib/d.ts"] },
        "src/lib/d.ts": { lazy: ["src/lib/c.ts", "src/lib/a.ts"] },
      });
      const listed = { "src/lib/a.ts src/lib/b.ts": "why", "src/lib/c.ts src/lib/d.ts": "why" };
      expect(structureFaults(g, held(g, { runCycles: listed }))).toEqual([
        expect.stringMatching(
          /^Run-time cycle grown: the run-time cycles listed as src\/lib\/a\.ts src\/lib\/b\.ts and src\/lib\/c\.ts src\/lib\/d\.ts now cycle as one, through src\/lib\/b\.ts -> src\/lib\/c\.ts, src\/lib\/d\.ts -> src\/lib\/a\.ts\. /,
        ),
      ]);
    });

    it("asks for a shrunk or split run-time cycle's entry to be replaced, and fails one that is gone (AFK-5231)", () => {
      const g = graphOf({
        "src/lib/a.ts": { lazy: ["src/lib/b.ts"] },
        "src/lib/b.ts": { lazy: ["src/lib/a.ts"] },
        "src/lib/c.ts": { lazy: ["src/lib/d.ts"] },
        "src/lib/d.ts": { lazy: ["src/lib/c.ts"] },
      });
      const listed = { "src/lib/a.ts src/lib/b.ts src/lib/c.ts src/lib/d.ts": "why", "src/lib/x.ts src/lib/y.ts": "why" };
      expect(structureFaults(g, held(g, { runCycles: listed }))).toEqual([
        "runCycles lists src/lib/a.ts src/lib/b.ts src/lib/c.ts src/lib/d.ts, which now cycles only as src/lib/a.ts src/lib/b.ts: list that in its place, with why",
        "runCycles lists src/lib/a.ts src/lib/b.ts src/lib/c.ts src/lib/d.ts, which now cycles only as src/lib/c.ts src/lib/d.ts: list that in its place, with why",
        "runCycles lists src/lib/x.ts src/lib/y.ts, which is gone: take it out",
      ]);
    });

    it("fails a new lazy import that dodges a cycle, and passes one that closes none", () => {
      const g = graphOf({
        "src/lib/a.ts": { load: ["src/lib/b.ts"] },
        "src/lib/b.ts": { lazy: ["src/lib/a.ts", "src/lib/c.ts"] },
        "src/lib/c.ts": {},
      });
      expect(dodges(g)).toEqual(["src/lib/b.ts -> src/lib/a.ts"]);
      expect(structureFaults(g, held(g))).toEqual([
        expect.stringMatching(/^New lazy import that dodges a cycle: src\/lib\/b\.ts -> src\/lib\/a\.ts\. .*never a lazy import\(\)/),
      ]);
      expect(structureFaults(g, held(g, { dodges: ["src/lib/b.ts -> src/lib/a.ts"] }))).toEqual([]);
    });

    it("fails a store module reaching itself back through a module above, at run time", () => {
      // The store loads a helper that lazily loads the store: no load cycle, no dodge, but a run-time cycle.
      const g = graphOf({
        "src/lib/store/index.ts": { load: ["src/lib/store/needs.ts"] },
        "src/lib/store/needs.ts": { load: ["src/lib/ref-sight.ts"] },
        "src/lib/ref-sight.ts": { lazy: ["src/lib/scope-of.ts"] },
        "src/lib/scope-of.ts": { lazy: ["src/lib/store/index.ts"] },
      });
      expect(cyclicGroups(edgesOf(g, "load"))).toEqual([]);
      expect(dodges(g)).toEqual([]);
      expect(structureFaults(g, held(g))).toEqual([
        expect.stringMatching(/^src\/lib\/store\/index\.ts is in a run-time cycle/),
        expect.stringMatching(/^src\/lib\/store\/needs\.ts is in a run-time cycle/),
      ]);
      expect(structureFaults(g, held(g, { storeExceptions: ["src/lib/scope-of.ts -> src/lib/store/index.ts"] }))).toEqual([]);
    });

    it("fails a domain module in a run-time cycle, and passes a cycle the store isn't in", () => {
      const g = graphOf({
        "src/lib/domain/todos.ts": { lazy: ["src/lib/x.ts"] },
        "src/lib/x.ts": { lazy: ["src/lib/domain/todos.ts"] },
        "src/lib/y.ts": { lazy: ["src/lib/z.ts"] },
        "src/lib/z.ts": { lazy: ["src/lib/y.ts"] },
      });
      // The y and z cycle is a run-time cycle of its own, listed; the domain's is failed once, by the store's rule.
      expect(structureFaults(g, held(g, { runCycles: { "src/lib/y.ts src/lib/z.ts": "why" } }))).toEqual([
        expect.stringMatching(/^src\/lib\/domain\/todos\.ts is in a run-time cycle/),
      ]);
    });

    it("fails any module a type-only import pulls into a cycle, with no baseline to list it (AFK-5216)", () => {
      const g = graphOf({ "src/lib/store/index.ts": { load: ["src/lib/a.ts"] }, "src/lib/a.ts": { type: ["src/lib/store/index.ts"] } });
      expect(cyclicGroups(edgesOf(g, "run"))).toEqual([]);
      expect(cyclicGroups(edgesOf(g, "all"))).toEqual([["src/lib/a.ts", "src/lib/store/index.ts"]]);
      expect(structureFaults(g, held(g))).toEqual([
        expect.stringMatching(/^src\/lib\/a\.ts sits in another cyclic group once type-only imports are counted\. Move the type/),
        expect.stringMatching(/^src\/lib\/store\/index\.ts sits in another cyclic group once type-only imports are counted\./),
      ]);
      // The same type moved down to a module below both: nothing to fail.
      const moved = graphOf({
        "src/lib/store/index.ts": { load: ["src/lib/a.ts"], type: ["src/lib/db-types.ts"] },
        "src/lib/a.ts": { type: ["src/lib/db-types.ts"] },
        "src/lib/db-types.ts": {},
      });
      expect(structureFaults(moved, held(moved))).toEqual([]);
    });

    it("reads type-only imports that merge two run-time groups as a difference, though the largest size holds (AFK-5216)", () => {
      const g = graphOf({
        "src/lib/a.ts": { lazy: ["src/lib/b.ts"] },
        "src/lib/b.ts": { lazy: ["src/lib/a.ts"], type: ["src/lib/c.ts"] },
        "src/lib/c.ts": { lazy: ["src/lib/d.ts"] },
        "src/lib/d.ts": { lazy: ["src/lib/c.ts"], type: ["src/lib/a.ts"] },
        "src/lib/e.ts": { lazy: ["src/lib/f.ts", "src/lib/g.ts", "src/lib/h.ts"] },
        "src/lib/f.ts": { lazy: ["src/lib/e.ts"] },
        "src/lib/g.ts": { lazy: ["src/lib/e.ts"] },
        "src/lib/h.ts": { lazy: ["src/lib/e.ts"] },
      });
      expect(structureFigures(g).largestRunGroup).toBe(structureFigures(g).largestAllGroup);
      expect(typeCycleModules(g)).toEqual(["src/lib/a.ts", "src/lib/b.ts", "src/lib/c.ts", "src/lib/d.ts"]);
      expect(structureFaults(g, held(g))).toEqual(
        ["a", "b", "c", "d"].map((m) => expect.stringMatching(new RegExp(`^src/lib/${m}\\.ts sits in another cyclic group once type-only imports are counted\\.`))),
      );
    });

    it("fails a stale entry in each list", () => {
      const g = graphOf({ "src/lib/store/index.ts": { load: ["src/lib/a.ts"] }, "src/lib/a.ts": { lazy: ["src/lib/b.ts"] } });
      expect(
        structureFaults(g, {
          ...held(g),
          loadCycles: ["src/lib/a.ts src/lib/b.ts"],
          dodges: ["src/lib/a.ts -> src/lib/b.ts"],
          storeExceptions: ["src/lib/b.ts -> src/lib/store/index.ts", "src/lib/store/index.ts -> src/lib/a.ts"],
        }),
      ).toEqual([
        "loadCycles lists src/lib/a.ts src/lib/b.ts, which is gone: take it out",
        "dodges lists src/lib/a.ts -> src/lib/b.ts, which is gone: take it out",
        "storeExceptions lists src/lib/b.ts -> src/lib/store/index.ts, which is no longer a run-time import: take it out",
        "storeExceptions lists src/lib/store/index.ts -> src/lib/a.ts, but the store is in no run-time cycle without it: take it out",
      ]);
    });

    it("fails a module the store newly reaches, through a leaf that grew an import, and a closure entry that is gone", () => {
      const before = graphOf({
        "src/lib/store/index.ts": { load: ["src/lib/store/todos.ts"] },
        "src/lib/store/todos.ts": { load: ["src/lib/leaf.ts"], type: ["src/lib/above.ts"] },
        "src/lib/leaf.ts": {},
        "src/lib/above.ts": {},
      });
      // A type-only import reaches nothing at run time; the store's own modules and the domain are not listed.
      expect(storeClosure(before)).toEqual(["src/lib/leaf.ts"]);
      const baseline = held(before);
      expect(structureFaults(before, baseline)).toEqual([]);
      // The leaf grows a lazy import of a module above: the store reaches it now, though the store's own imports didn't change.
      const grown = graphOf({
        "src/lib/store/index.ts": { load: ["src/lib/store/todos.ts"] },
        "src/lib/store/todos.ts": { load: ["src/lib/leaf.ts"], type: ["src/lib/above.ts"] },
        "src/lib/leaf.ts": { lazy: ["src/lib/prose.ts"] },
        "src/lib/prose.ts": {},
        "src/lib/above.ts": {},
      });
      expect(structureFaults(grown, baseline)).toEqual([
        expect.stringMatching(/^src\/lib\/prose\.ts is newly reached by the store or the domain at run time\. The store and the domain load only themselves and leaf modules/),
      ]);
      // The store stops importing the leaf: the entry goes stale.
      const cut = graphOf({ "src/lib/store/index.ts": { load: ["src/lib/store/todos.ts"] }, "src/lib/store/todos.ts": {}, "src/lib/leaf.ts": {} });
      expect(structureFaults(cut, baseline)).toEqual([
        "storeClosure lists src/lib/leaf.ts, which the store and the domain no longer reach: take it out",
      ]);
    });

    it("fails a new importer of the façade and a listed one that has gone, and a wrapped name or area object from a store module", () => {
      expect(facadeFaults(["src/lib/a.ts", "src/lib/b.test.ts"], ["src/lib/a.ts", "src/lib/c.ts"], [])).toEqual([
        expect.stringMatching(/^src\/lib\/b\.test\.ts newly takes the store's façade, src\/lib\/db\.ts: import what it uses from the store's bindings/),
        "facadeImporters lists src/lib/c.ts, which no longer takes the façade: take it out",
      ]);
      expect(facadeFaults([], [], ["src/lib/a.ts: createTodo from src/lib/store/bound/products.ts"])).toEqual([
        expect.stringMatching(/^src\/lib\/a\.ts: createTodo from src\/lib\/store\/bound\/products\.ts: take a wrapped todo write from src\/lib\/store\/bound\/todo-writes\.ts/),
      ]);
    });

    it("fails a new importer of the domain's barrel and a listed one that has gone (AFK-5229)", () => {
      expect(barrelFaults(["src/lib/a.ts", "src/lib/b.test.ts"], ["src/lib/a.ts", "src/lib/c.ts"])).toEqual([
        expect.stringMatching(/^src\/lib\/b\.test\.ts newly takes the domain's barrel, src\/lib\/domain\.ts: import each name from the slice/),
        "barrelImporters lists src/lib/c.ts, which no longer takes the barrel: take it out",
      ]);
    });

    it("catches an import of the façade or the barrel by its path once the file is gone (AFK-5230)", () => {
      const from = path.join(ROOT, "src/lib/tools/x.ts");
      for (const s of ["@/lib/db", "../db", "../db.ts"]) expect(names(s, from, FACADE), s).toBe(true);
      for (const s of ["@/lib/domain", "../domain"]) expect(names(s, from, BARREL), s).toBe(true);
      for (const s of ["@/lib/domain/todos", "../store/bound/products", "../dbx"]) {
        expect(names(s, from, FACADE) || names(s, from, BARREL), s).toBe(false);
      }
    });

    it("reads the names a module takes, from imports, re-exports and destructured import()s", () => {
      const source = ts.createSourceFile(
        "x.ts",
        [
          'import { createTodo, getTodo as read } from "./store/bound/todo-writes";',
          'import type { Todo } from "./domain";',
          'export { productsArea } from "./store/bound/products";',
          'const { fileHold } = await import("./store/bound/needs");',
          'const whole = await import("./db");',
        ].join("\n"),
        ts.ScriptTarget.Latest,
      );
      expect(namedImports(source)).toEqual([
        { specifier: "./store/bound/todo-writes", names: ["createTodo", "getTodo"] },
        { specifier: "./domain", names: ["Todo"] },
        { specifier: "./store/bound/products", names: ["productsArea"] },
        { specifier: "./store/bound/needs", names: ["fileHold"] },
      ]);
    });

    it("counts propagation cost with each module reaching itself", () => {
      // a reaches a and b; b reaches b: 3 of 4 pairs.
      const g = graphOf({ "src/lib/a.ts": { load: ["src/lib/b.ts"] } });
      expect(propagationCost(edgesOf(g, "load"))).toBe(0.75);
    });
  });
});

const LAYER_BASELINE = path.join(__dirname, "import-layers.baseline.json");

const LAYERS_HOW =
  "An import points up afk's layers (src/lib/import-layers.ts), or the baseline lists one that no longer does, or a module sits in no layer or in two, or the layers name a path that matches nothing. Fix a new one in the code: move the shared code or type down to the lowest layer that needs it, or hand in from above what the code below needs; never a lazy import(). Take a gone one out of src/lib/import-layers.baseline.json. An entry added there says why in the change's proof (rules 6.1 and 6.4, AFK-6045).";

/**
 * afk's layer check (AFK-6045, the Verification standard's rules 6.1, 6.4
 * and 6.5), beside the structure guard (AFK-5213). It reads `src` and the
 * programs that run on their own, and fails a run-time or type-only import
 * from a module into a higher layer, as `src/lib/import-layers.ts` declares
 * the layers. `import-layers.baseline.json` lists what main had when the
 * check began, each entry with why, and an entry that no longer points up
 * fails too, so the lists only shrink. Like the structure guard's, the
 * baseline sits outside every glob in `.afk/guardrails.yaml`.
 */

describe("afk's layers (AFK-6045)", () => {
  const baseline = JSON.parse(readFileSync(LAYER_BASELINE, "utf8")) as LayerBaseline;
  const leaves = new Set((JSON.parse(readFileSync(BASELINE, "utf8")) as Baseline).storeClosure);
  const graph = readLayerGraph();

  it("reads src and the programs that run on their own, tests included", () => {
    for (const file of ["runner/runner.mts", "cell-agent/agent.mts", "mac-agent/agent.mts", "next.config.ts", "src/lib/import-layers.test.ts"]) {
      expect(graph.has(file), file).toBe(true);
    }
    expect(layerOf("src/lib/store/bound/todo-writes.ts", leaves)?.n).toBe(2);
    expect(layerOf("src/lib/log.ts", leaves)?.n).toBe(1);
    expect(layerOf("src/lib/tools/questions.ts", leaves)?.n).toBe(5);
  });

  it("adds no import up the layers, and the baseline lists none that is gone", () => {
    const faults = layerFaults(layerReading(graph, leaves, unreadTargets([...graph.keys()], graph)), baseline);
    expect(faults, LAYERS_HOW).toEqual([]);
  });

  it("keeps the baseline one entry to a line and sorted, each with why, outside every guardrail glob", () => {
    const sort = (r: Record<string, string>) => Object.fromEntries(Object.entries(r).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    expect(readFileSync(LAYER_BASELINE, "utf8")).toBe(JSON.stringify({ run: sort(baseline.run), type: sort(baseline.type) }, null, 2) + "\n");
    for (const [edge, why] of [...Object.entries(baseline.run), ...Object.entries(baseline.type)]) expect(why, edge).toMatch(/\S.*AFK-\d+/);
    const globs = parseGuardrails(readFileSync(path.join(ROOT, ".afk/guardrails.yaml"), "utf8"));
    expect(guardedAmong(["src/lib/import-layers.baseline.json"], globs)).toEqual([]);
  });

  it("prints how many imports point up, holding no figure", () => {
    const reading = layerReading(graph, leaves);
    const count = (kind: "run" | "type") => reading.breaches.filter((b) => b.kind === kind).length;
    process.stdout.write(
      [
        `layers over ${graph.size} modules in src and the programs (AFK-6045):`,
        ...LAYERS.map((l) => `  layer ${l.n}, ${l.name}: ${[...graph.keys()].filter((m) => layerOf(m, leaves)?.n === l.n).length} modules`),
        `  outside the layers, tests and what only tests reach: ${testOnly(graph, leaves).size}`,
        `  imports up the layers: ${count("run")} run-time, ${count("type")} type-only`,
      ].join("\n") + "\n",
    );
    expect(reading.breaches.length).toBeGreaterThanOrEqual(0);
  });
});

describe("the suite's setup closure (AFK-14389)", () => {
  const load = (spec: Record<string, string[]>) => new Map(Object.entries(spec));
  const fixture = load({ "src/test-setup.ts": ["src/a.ts"], "src/a.ts": ["src/b.ts"], "src/b.ts": [], "src/wide.ts": ["src/deep.ts"], "src/deep.ts": [] });
  const faultsOf = (graph: Map<string, string[]>, listed: string[]) => setupClosureFaults(graph, ["src/test-setup.ts"], closure(graph, ["src/test-setup.ts"]), listed);
  const listed = ["src/a.ts", "src/b.ts", "src/test-setup.ts"];

  it("passes a graph whose closure the baseline lists", () => {
    expect(faultsOf(fixture, listed)).toEqual([]);
  });

  it("fails a load edge from a listed module to an unlisted one, naming the chain from the setup file", () => {
    const grown = new Map(fixture).set("src/b.ts", ["src/wide.ts"]);
    expect(faultsOf(grown, listed)).toEqual([
      "the suite's setup newly loads src/deep.ts, through src/test-setup.ts → src/a.ts → src/b.ts → src/wide.ts → src/deep.ts: cut the import, or list it in src/lib/setup-closure.baseline.json and say why in the commit",
      "the suite's setup newly loads src/wide.ts, through src/test-setup.ts → src/a.ts → src/b.ts → src/wide.ts: cut the import, or list it in src/lib/setup-closure.baseline.json and say why in the commit",
    ]);
  });

  it("fails a listed module the setup no longer loads", () => {
    expect(faultsOf(fixture, [...listed, "src/wide.ts"])).toEqual(["setup-closure.baseline.json lists src/wide.ts, which the setup no longer loads: take it out"]);
  });

  it("adds no module to what afk's suite setup loads, as the selection reads it", () => {
    const graph = treeGraph(ROOT).load;
    const setup = readJson<Fallback>(ROOT, "scripts/suite-select/fallback.json").setup;
    const baseline = JSON.parse(readFileSync(SETUP_BASELINE, "utf8")) as string[];
    expect(setupClosureFaults(graph, setup, closure(graph, setup), baseline)).toEqual([]);
  });

  it("keeps the baseline one module to a line and sorted, outside every guardrail glob", () => {
    const baseline = JSON.parse(readFileSync(SETUP_BASELINE, "utf8")) as string[];
    expect(readFileSync(SETUP_BASELINE, "utf8")).toBe(JSON.stringify([...baseline].sort(), null, 2) + "\n");
    const globs = parseGuardrails(readFileSync(path.join(ROOT, ".afk/guardrails.yaml"), "utf8"));
    expect(guardedAmong(["src/lib/setup-closure.baseline.json"], globs)).toEqual([]);
  });
});
