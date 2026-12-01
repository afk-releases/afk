import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { ROOT } from "./guardrails/imports";
import { type Graph, edgeKey, readGraph, readModule } from "./import-structure";

/**
 * afk's layers (AFK-6045, the Verification standard's Dependency direction):
 * the one place they are declared, lowest first, and what the layer check
 * holds against them. A module may import from its own layer and the layers
 * below it, at run time or for a type (rules 6.1 and 6.4). Tests, and modules
 * only tests import, sit outside the layers.
 */

/**
 * A layer: its number, lowest first, its name as the section gives it, and
 * the names it holds, each a file or, ending in `/`, a directory. Every name
 * matches a module, and no module is named by two layers.
 */
export type Layer = { n: 1 | 2 | 3 | 4 | 5; name: string; names: string[] };

/**
 * The five layers. Layer 1 also holds the leaf modules the store and the
 * domain load, which the structure guard lists as `storeClosure` in
 * `import-structure.baseline.json`, so they are read from there rather than
 * named twice. Layer 3 holds every other module under `src/lib/`, so it names
 * that directory and takes only what no other layer names.
 */
export const LAYERS: Layer[] = [
  { n: 1, name: "the model and its leaves", names: ["src/lib/domain/"] },
  { n: 2, name: "the store", names: ["src/lib/store/"] },
  { n: 3, name: "the line's logic", names: ["src/lib/"] },
  { n: 4, name: "the pages' parts", names: ["src/components/", "src/hooks/"] },
  {
    n: 5,
    name: "the entry points",
    names: [
      "src/app/",
      "src/lib/harness-mcp.ts",
      "src/lib/tools/",
      "src/instrumentation.ts",
      "src/lib/session-wire.ts",
      "src/lib/todo-readers-wire.ts",
      "src/proxy.ts",
      "next.config.ts",
      // The suite's config, which scripts/clock-skew.mts reads its projects' files from (AFK-11142).
      "vitest.config.mts",
      "src/lib/eval-suite/",
      "runner/",
      "cell-agent/",
      "shell-agent/",
      "mac-agent/",
      "scripts/",
      "e2e/",
    ],
  },
];

/** The layer that takes only what no other layer names. */
const REST = 3;

/** The directories the check reads, beside `next.config.ts` and `vitest.config.mts`: `src` and the programs that run on their own. */
export const LAYER_DIRS = ["src", "runner", "cell-agent", "shell-agent", "mac-agent", "scripts", "e2e"];

/** The source files a module may import: what the check reads, and what a module no layer names would be. */
const CODE = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;

/**
 * A test, outside the layers: vitest's and Playwright's test files, and the
 * suite's own setup at the top of `src`, which `vitest.config.mts` loads.
 */
export const isTest = (file: string) => /\.(test|spec)\.m?tsx?$/.test(file) || /^src\/test-[^/]+\.m?ts$/.test(file);

const named = (file: string, name: string) => (name.endsWith("/") ? file.startsWith(name) : file === name);

/** The layers that name a module, leaves read as layer 1's, without layer 3 where another names it. */
function claims(file: string, leaves: ReadonlySet<string>, layers: Layer[]): Layer[] {
  const out = layers.filter((l) => l.names.some((n) => named(file, n)) || (l.n === 1 && leaves.has(file)));
  return out.length > 1 ? out.filter((l) => l.n !== REST) : out;
}

/** The layer a module sits in, or null where none names it or two do. */
export function layerOf(file: string, leaves: ReadonlySet<string>, layers = LAYERS): Layer | null {
  const c = claims(file, leaves, layers);
  return c.length === 1 ? c[0] : null;
}

/** Every source file the check reads, tests included: what the graph covers. */
export function layerFiles(): string[] {
  const out: string[] = ["next.config.ts", "vitest.config.mts"];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (CODE.test(name) && !name.endsWith(".d.ts")) out.push(path.relative(ROOT, full));
    }
  };
  for (const dir of LAYER_DIRS) walk(path.join(ROOT, dir));
  return out.sort();
}

/** The graph the check reads: `src` and the programs, tests included, so it can tell who imports what. */
export function readLayerGraph(files = layerFiles()): Graph {
  return readGraph(files);
}

/**
 * The repo's source files that the given modules import and the graph doesn't
 * read, such as a file under `deploy/` or `plugin/`: `importer -> target`,
 * sorted. Read from each module's reading, since the graph drops such an edge.
 */
export function unreadTargets(modules: string[], graph: Graph): string[] {
  const out: string[] = [];
  for (const file of modules) {
    for (const { specifier, target } of readModule(file).imports) {
      if (target === specifier || graph.has(target) || !CODE.test(target) || target.startsWith("node_modules/")) continue;
      if (existsSync(path.join(ROOT, target))) out.push(edgeKey(file, target));
    }
  }
  return [...new Set(out)].sort();
}

/** Each module's imports of any kind, as one list. */
function allEdges(graph: Graph): Map<string, string[]> {
  return new Map([...graph].map(([from, e]) => [from, [...e.load, ...e.lazy, ...e.type]]));
}

function reached(edges: Map<string, string[]>, roots: Iterable<string>): Set<string> {
  const seen = new Set<string>();
  const todo = [...roots];
  while (todo.length) {
    const m = todo.pop()!;
    if (seen.has(m)) continue;
    seen.add(m);
    todo.push(...(edges.get(m) ?? []));
  }
  return seen;
}

/**
 * The modules outside the layers: the tests, and each module a test reaches
 * through imports of any kind that no production root reaches. The roots are
 * the entry points, which Next or a program's own process runs from outside
 * the graph, and each other module nothing imports, which keeps its layer.
 * Told apart by who imports them, not by name, since modules such as
 * `seat-briefings.ts` have no test-like name.
 */
export function testOnly(graph: Graph, leaves: ReadonlySet<string>, layers = LAYERS): Set<string> {
  const edges = allEdges(graph);
  const imported = new Set([...edges.values()].flat());
  const tests = [...graph.keys()].filter(isTest);
  const roots = [...graph.keys()].filter((m) => !isTest(m) && (!imported.has(m) || layerOf(m, leaves, layers)?.n === 5));
  const production = reached(edges, roots);
  const out = new Set(tests);
  for (const m of reached(edges, tests)) if (!production.has(m)) out.add(m);
  return out;
}

/** An import that points up: `importer -> target`, by when it loads. */
export type Breach = { from: string; to: string; kind: "run" | "type"; fromLayer: Layer; toLayer: Layer };

/** What the check holds: each upward import on main, one entry to a line, sorted, with why it stands. */
export type LayerBaseline = {
  /** Run-time imports, at load or lazy, that point up a layer (rule 6.1), `importer -> target`. */
  run: Record<string, string>;
  /** Type-only imports that point up a layer (rule 6.4), `importer -> target`. */
  type: Record<string, string>;
};

/** What the check reads from the graph. */
export type LayerReading = {
  /** Every import from a layered module into a higher layer. */
  breaches: Breach[];
  /** The modules outside the tests that no layer names, or two do, each with the layers naming it. */
  unplaced: { file: string; layers: Layer[] }[];
  /** The layer file's names that match no module. */
  stale: string[];
};

/**
 * Every import from a module into a higher layer, each module outside the
 * tests that sits in no layer or in two, and each name in the layer file that
 * matches nothing. An edge that is both run-time and type-only is read as
 * run-time, and a lazy import is run-time. `unread` is what `unreadTargets`
 * reads, each target placed as a module.
 */
export function layerReading(graph: Graph, leaves: ReadonlySet<string>, unread: string[] = [], layers = LAYERS): LayerReading {
  const outside = testOnly(graph, leaves, layers);
  const breaches: Breach[] = [];
  const unplaced = new Map<string, Layer[]>();
  const place = (file: string) => {
    const c = claims(file, leaves, layers);
    if (c.length !== 1) unplaced.set(file, c);
    return c.length === 1 ? c[0] : null;
  };
  for (const [from, e] of graph) {
    if (outside.has(from)) continue;
    const fromLayer = place(from);
    if (!fromLayer) continue;
    const run = new Set([...e.load, ...e.lazy]);
    for (const to of new Set([...run, ...e.type])) {
      const toLayer = layerOf(to, leaves, layers);
      if (!toLayer || toLayer.n <= fromLayer.n) continue;
      breaches.push({ from, to, kind: run.has(to) ? "run" : "type", fromLayer, toLayer });
    }
  }
  for (const edge of unread) {
    const [from, to] = edge.split(" -> ");
    if (!outside.has(from)) place(to);
  }
  const modules = [...graph.keys()];
  const stale = [
    ...layers.flatMap((l) => l.names.filter((n) => !modules.some((m) => named(m, n)))),
    ...[...leaves].filter((m) => !graph.has(m)),
  ];
  breaches.sort((a, b) => (edgeKey(a.from, a.to) < edgeKey(b.from, b.to) ? -1 : 1));
  return {
    breaches,
    unplaced: [...unplaced].map(([file, l]) => ({ file, layers: l })).sort((a, b) => (a.file < b.file ? -1 : 1)),
    stale: stale.sort(),
  };
}

const FIX: Record<Breach["kind"], string> = {
  run: "Move the shared code down to the lowest layer that needs it, or have the code above hand in what the code below needs (a parameter, a callback, or an interface declared below and set from above); never a lazy import() (rules 6.1 and 6.3, AFK-6045).",
  type: "Move the type down to the lowest module that needs it, a domain slice for the model's types or a types module beside the behaviour, or have the code above hand it in (rule 6.4, AFK-6045).",
};

const layerWords = (l: Layer) => `layer ${l.n}, ${l.name}`;

/** What the reading breaches beyond the baseline, and what the baseline lists that no longer points up. */
export function layerFaults(reading: LayerReading, baseline: LayerBaseline): string[] {
  const faults: string[] = [];
  const seen = { run: new Set<string>(), type: new Set<string>() };
  for (const b of reading.breaches) {
    const key = edgeKey(b.from, b.to);
    seen[b.kind].add(key);
    if (key in baseline[b.kind]) continue;
    const what = b.kind === "run" ? "run-time import" : "type-only import";
    faults.push(`New ${what} up the layers: ${key}, from ${layerWords(b.fromLayer)}, into ${layerWords(b.toLayer)}. ${FIX[b.kind]}`);
  }
  for (const kind of ["run", "type"] as const) {
    const what = kind === "run" ? "a run-time" : "a type-only";
    for (const key of Object.keys(baseline[kind])) {
      if (!seen[kind].has(key)) faults.push(`${kind} lists ${key}, which no longer points up the layers as ${what} import: take it out`);
    }
  }
  for (const { file, layers } of reading.unplaced) {
    faults.push(
      layers.length
        ? `${file} is named by ${layers.map(layerWords).join(" and by ")}: name it in one layer in src/lib/import-layers.ts (AFK-6045)`
        : `${file} sits in no layer and is no test: name its layer in src/lib/import-layers.ts (AFK-6045)`,
    );
  }
  for (const name of reading.stale) faults.push(`The layers name ${name}, which matches no module: take it out of src/lib/import-layers.ts or the structure guard's storeClosure`);
  return faults;
}
