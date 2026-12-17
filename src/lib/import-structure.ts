import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { ROOT, parseModule, resolveImport } from "./guardrails/imports";

/**
 * afk's import structure (AFK-5213, the Verification standard's rule 1.1.4):
 * the graph of the modules under `src`, with each import told apart by when it
 * loads, and what the structure guard holds and prints from it.
 *
 * - `load`: a static import or re-export, or a `require`, which runs as the
 *   importer loads.
 * - `lazy`: an `import()`, which runs when the code calling it does.
 * - `type`: an `import type`, an `export type`, a named import whose every
 *   specifier is `type`, or an `import("…")` type, which the bundler erases.
 *
 * The parser is `guardrails/imports.ts`'s, so this reads one graph with the
 * browser bundle's guard and the guardrail ratchet.
 */

export type ImportKind = "load" | "lazy" | "type";

/** Each module's imports of other modules in the graph, by kind. */
export type Graph = Map<string, { load: Set<string>; lazy: Set<string>; type: Set<string> }>;

/** The modules a graph covers: every source file under `src` that isn't a test or a declaration. */
export function srcModules(dir = path.join(ROOT, "src"), out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) srcModules(full, out);
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !name.endsWith(".d.ts") && !/\.test\.m?tsx?$/.test(name)) {
      out.push(path.relative(ROOT, full));
    }
  }
  return out.sort();
}

/** What one visit of a module reads: each import with when it loads, the names it takes from each specifier, and the specifiers a test mocks. */
export type SourceReading = {
  imports: { specifier: string; kind: ImportKind }[];
  named: { specifier: string; names: string[] }[];
  mocked: string[];
};

/** A module's imports, named imports and mocks, read in one visit of its tree. */
export function readSource(source: ts.SourceFile): SourceReading {
  const imports: SourceReading["imports"] = [];
  const named: SourceReading["named"] = [];
  const mocked: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const erased =
        clause?.isTypeOnly ||
        (clause &&
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((e) => e.isTypeOnly));
      imports.push({ specifier: node.moduleSpecifier.text, kind: erased ? "type" : "load" });
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        named.push({ specifier: node.moduleSpecifier.text, names: bindings.elements.map((e) => (e.propertyName ?? e.name).text) });
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.exportClause;
      const erased =
        node.isTypeOnly ||
        (clause && ts.isNamedExports(clause) && clause.elements.length > 0 && clause.elements.every((e) => e.isTypeOnly));
      imports.push({ specifier: node.moduleSpecifier.text, kind: erased ? "type" : "load" });
      if (clause && ts.isNamedExports(clause)) {
        named.push({ specifier: node.moduleSpecifier.text, names: clause.elements.map((e) => (e.propertyName ?? e.name).text) });
      }
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      imports.push({ specifier: node.argument.literal.text, kind: "type" });
    } else if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        imports.push({ specifier: node.arguments[0].text, kind: "lazy" });
      } else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
        imports.push({ specifier: node.arguments[0].text, kind: "load" });
      } else if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "vi" &&
        ["mock", "doMock", "unmock", "importActual"].includes(node.expression.name.text)
      ) {
        mocked.push(node.arguments[0].text);
      }
    } else if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
      let init: ts.Expression = node.initializer;
      while (ts.isAwaitExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
      if (ts.isCallExpression(init) && init.expression.kind === ts.SyntaxKind.ImportKeyword && init.arguments[0] && ts.isStringLiteralLike(init.arguments[0])) {
        const names = node.name.elements.flatMap((e) => {
          const key = e.propertyName ?? e.name;
          return ts.isIdentifier(key) ? [key.text] : [];
        });
        named.push({ specifier: init.arguments[0].text, names });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { imports, named, mocked };
}

/** The specifiers a module imports, each with when it loads. */
export function importsByKind(source: ts.SourceFile): { specifier: string; kind: ImportKind }[] {
  return readSource(source).imports;
}

/** A module's reading with each specifier resolved to the file or package it names. */
export type ModuleReading = {
  imports: { specifier: string; kind: ImportKind; target: string }[];
  named: { target: string; names: string[] }[];
  /** What it takes in any way, imports and mocks alike, as resolved. */
  takes: string[];
};

const readings = new Map<string, ModuleReading>();

/**
 * A repo-relative module read once per run (AFK-8670): one visit of its tree,
 * and each specifier resolved against the disk once, kept for every list that
 * reads it, the graph's, the layers', the façade's, the barrel's and the
 * store's names alike.
 */
export function readModule(file: string): ModuleReading {
  let reading = readings.get(file);
  if (reading) return reading;
  const from = path.join(ROOT, file);
  const { imports, named, mocked } = readSource(parseModule(from));
  const resolved = new Map<string, string>();
  const resolve = (specifier: string) => {
    let target = resolved.get(specifier);
    if (target === undefined) resolved.set(specifier, (target = resolveImport(specifier, from)));
    return target;
  };
  reading = {
    imports: imports.map((i) => ({ ...i, target: resolve(i.specifier) })),
    named: named.map((n) => ({ target: resolve(n.specifier), names: n.names })),
    takes: [...imports.map((i) => i.specifier), ...mocked].map(resolve),
  };
  readings.set(file, reading);
  return reading;
}

/** The graph of `src`, read from disk: edges only between the modules it covers. */
export function readGraph(modules = srcModules()): Graph {
  const known = new Set(modules);
  const graph: Graph = new Map();
  for (const file of modules) {
    const edges = { load: new Set<string>(), lazy: new Set<string>(), type: new Set<string>() };
    for (const { kind, target } of readModule(file).imports) {
      if (target !== file && known.has(target)) edges[kind].add(target);
    }
    graph.set(file, edges);
  }
  return graph;
}

/** The edges of one reading of the graph: load-time, run-time (load and lazy), or every import. */
export type Reading = "load" | "run" | "all";

export function edgesOf(graph: Graph, reading: Reading, without: Set<string> = new Set()): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [from, e] of graph) {
    const to = new Set(e.load);
    if (reading !== "load") for (const t of e.lazy) to.add(t);
    if (reading === "all") for (const t of e.type) to.add(t);
    out.set(
      from,
      [...to].filter((t) => !without.has(edgeKey(from, t))),
    );
  }
  return out;
}

export const edgeKey = (from: string, to: string) => `${from} -> ${to}`;

/** The cyclic groups (strongly connected components of more than one module), each sorted, largest first. */
export function cyclicGroups(edges: Map<string, string[]>): string[][] {
  // Tarjan's algorithm, iterative, so a deep graph can't overflow the stack.
  let next = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const groups: string[][] = [];
  for (const root of edges.keys()) {
    if (index.has(root)) continue;
    const work: { node: string; i: number }[] = [{ node: root, i: 0 }];
    index.set(root, next);
    low.set(root, next++);
    stack.push(root);
    onStack.add(root);
    while (work.length) {
      const top = work[work.length - 1];
      const out = edges.get(top.node) ?? [];
      if (top.i < out.length) {
        const to = out[top.i++];
        if (!index.has(to)) {
          index.set(to, next);
          low.set(to, next++);
          stack.push(to);
          onStack.add(to);
          work.push({ node: to, i: 0 });
        } else if (onStack.has(to)) {
          low.set(top.node, Math.min(low.get(top.node)!, index.get(to)!));
        }
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1].node;
        low.set(parent, Math.min(low.get(parent)!, low.get(top.node)!));
      }
      if (low.get(top.node) === index.get(top.node)) {
        const group: string[] = [];
        let member: string;
        do {
          member = stack.pop()!;
          onStack.delete(member);
          group.push(member);
        } while (member !== top.node);
        if (group.length > 1) groups.push(group.sort());
      }
    }
  }
  return groups.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
}

/** Every module `from` reaches through `edges`, itself included. */
export function reach(edges: Map<string, string[]>, from: string): Set<string> {
  const seen = new Set([from]);
  const todo = [from];
  while (todo.length) {
    for (const to of edges.get(todo.pop()!) ?? []) {
      if (!seen.has(to)) {
        seen.add(to);
        todo.push(to);
      }
    }
  }
  return seen;
}

/**
 * Propagation cost (MacCormack, Baldwin and Rusnak): the average share of all
 * modules a change to one module can reach, through its importers, itself
 * counted.
 */
export function propagationCost(edges: Map<string, string[]>): number {
  const n = edges.size;
  if (n === 0) return 0;
  let total = 0;
  for (const from of edges.keys()) total += reach(edges, from).size;
  return total / (n * n);
}

/**
 * The lazy imports that dodge a cycle: an `import()` of a module that already
 * reaches the importer at load time, so written as a plain import it would
 * close a cycle at load. As `importer -> target`, sorted.
 */
export function dodges(graph: Graph): string[] {
  const load = edgesOf(graph, "load");
  const out: string[] = [];
  for (const [from, e] of graph) {
    for (const to of e.lazy) {
      if (e.load.has(to)) continue;
      if (reach(load, to).has(from)) out.push(edgeKey(from, to));
    }
  }
  return out.sort();
}

/** The store and the domain, as rule 1.1.4 names them. */
export function isStoreOrDomain(file: string): boolean {
  return /^src\/lib\/(store|domain)\//.test(file);
}

/**
 * The store and domain modules in a run-time cycle once the excepted edges
 * are cut, each with the group it sits in.
 */
export function storeInCycles(graph: Graph, exceptions: string[]): string[] {
  const groups = cyclicGroups(edgesOf(graph, "run", new Set(exceptions)));
  return groups.flatMap((g) => g.filter(isStoreOrDomain)).sort();
}

/**
 * The modules outside the store and the domain that the store and the domain
 * reach at run time (AFK-5227): every module any of them reaches through load
 * and lazy imports, not only those they import, so a leaf that later grows an
 * import shows up too. Sorted.
 */
export function storeClosure(graph: Graph): string[] {
  const run = edgesOf(graph, "run");
  const out = new Set<string>();
  for (const file of graph.keys()) {
    if (!isStoreOrDomain(file)) continue;
    for (const m of reach(run, file)) if (!isStoreOrDomain(m)) out.add(m);
  }
  return [...out].sort();
}

/** What the guard holds: each list in the baseline, one entry to a line, sorted. */
export type Baseline = {
  /** The load-time cycles, each its modules joined by a space. */
  loadCycles: string[];
  /** The lazy imports that dodge a cycle, `importer -> target`. */
  dodges: string[];
  /** The run-time cycles still standing (AFK-5231), each its modules joined by a space, with why it stands. */
  runCycles: Record<string, string>;
  /** The run-time edges cut before the store and the domain are read for cycles, `importer -> target`. */
  storeExceptions: string[];
  /** The modules outside the store and the domain that they reach at run time (`storeClosure`). */
  storeClosure: string[];
  /** The files under `src`, `scripts` and `e2e` that take the store's façade, `db.ts`, which is gone (`facadeImporters`, AFK-5228): none. */
  facadeImporters: string[];
  /** The files under `src`, `scripts` and `e2e` that take the domain's barrel, `domain.ts`, which is gone (`barrelImporters`, AFK-5229): none. */
  barrelImporters: string[];
};

const STAY_LOW =
  "The store and the domain load only themselves and leaf modules: move what the store needs down into one, or have the code above hand it in; never a lazy import() (rule 1.1.4, AFK-5227).";

const MOVE_DOWN =
  "Move the shared code down to a module both can import, or have the code above hand in what the code below needs (a parameter, a callback, or an interface declared below and set from above); never a lazy import() (rule 1.1.4, AFK-5213).";

const TYPE_DOWN =
  "Move the type the module below needs down to the lowest module that needs it, a domain slice for the model's types or a types module beside the behaviour, or have the importer name only the narrow type it uses (rule 1.1.4, AFK-5216).";

/**
 * The modules whose cyclic group counting type-only imports is not the group
 * they sit in at run time (AFK-5216): each module a type-only import pulls into
 * a cycle, and each module of a run-time group that type-only imports grow or
 * merge with another. Read as groupings, so two groups merging shows even
 * where the largest size is the same. Sorted. The guard holds it empty: since
 * AFK-5216 emptied it, any module on it fails, with no baseline to list one.
 */
export function typeCycleModules(graph: Graph): string[] {
  const groupOf = (groups: string[][]) => {
    const out = new Map<string, string>();
    for (const group of groups) for (const m of group) out.set(m, group.join(" "));
    return out;
  };
  const run = groupOf(cyclicGroups(edgesOf(graph, "run")));
  const out: string[] = [];
  for (const [m, group] of groupOf(cyclicGroups(edgesOf(graph, "all")))) if (run.get(m) !== group) out.push(m);
  return out.sort();
}

/**
 * The run-time cyclic groups the guard holds (AFK-5231): those of the graph's
 * load and lazy imports, the store's excepted edges cut, less a group that is
 * itself a load-time cycle or holds a store or domain module, which the rules
 * for those already fail.
 */
export function runCycles(graph: Graph, exceptions: string[] = []): string[][] {
  const load = new Set(cyclicGroups(edgesOf(graph, "load")).map((g) => g.join(" ")));
  return cyclicGroups(edgesOf(graph, "run", new Set(exceptions))).filter(
    (g) => !load.has(g.join(" ")) && !g.some(isStoreOrDomain),
  );
}

/**
 * What the run-time groups breach against the listed ones: a new group; a
 * listed one grown or merged, naming the modules and edges that joined it; a
 * listed one shrunk or split, whose entry is replaced; and one that is gone.
 */
export function runCycleFaults(graph: Graph, groups: string[][], listed: string[]): string[] {
  const faults: string[] = [];
  const known = listed.map((entry) => ({ entry, modules: new Set(entry.split(" ")) }));
  const found = new Set(groups.map((g) => g.join(" ")));
  const run = edgesOf(graph, "run");
  const accounted = new Set<string>();
  for (const group of groups) {
    const key = group.join(" ");
    if (known.some((k) => k.entry === key)) continue;
    const meets = known.filter((k) => group.some((m) => k.modules.has(m)));
    if (meets.length === 0) {
      faults.push(`New run-time cycle: ${key}. ${MOVE_DOWN}`);
      continue;
    }
    for (const k of meets) accounted.add(k.entry);
    if (meets.length === 1 && group.every((m) => meets[0].modules.has(m))) {
      faults.push(`runCycles lists ${meets[0].entry}, which now cycles only as ${key}: list that in its place, with why`);
      continue;
    }
    const before = new Set(meets.flatMap((k) => [...k.modules]));
    const inGroup = new Set(group);
    const added = group.filter((m) => !before.has(m));
    const joining = group.flatMap((from) =>
      (run.get(from) ?? [])
        .filter((to) => inGroup.has(to) && !meets.some((k) => k.modules.has(from) && k.modules.has(to)))
        .map((to) => edgeKey(from, to)),
    );
    const what = meets.length > 1 ? `the run-time cycles listed as ${meets.map((k) => k.entry).join(" and ")} now cycle as one` : `the run-time cycle listed as ${meets[0].entry} has grown`;
    faults.push(
      `Run-time cycle grown: ${what}${added.length ? `, joined by ${added.join(" ")}` : ""}, through ${joining.join(", ")}. ${MOVE_DOWN}`,
    );
  }
  for (const k of known) {
    if (!found.has(k.entry) && !accounted.has(k.entry)) faults.push(`runCycles lists ${k.entry}, which is gone: take it out`);
  }
  return faults;
}

/** What the graph breaches beyond the baseline, and what the baseline lists that the graph no longer has. */
export function structureFaults(graph: Graph, baseline: Baseline): string[] {
  const faults: string[] = [];
  const cycles = cyclicGroups(edgesOf(graph, "load")).map((g) => g.join(" "));
  diff(cycles, baseline.loadCycles, "load-time cycle", "loadCycles", faults);
  diff(dodges(graph), baseline.dodges, "lazy import that dodges a cycle", "dodges", faults);
  faults.push(...runCycleFaults(graph, runCycles(graph, baseline.storeExceptions), Object.keys(baseline.runCycles)));
  const store = storeInCycles(graph, baseline.storeExceptions);
  for (const file of store) {
    faults.push(`${file} is in a run-time cycle: the store and the domain import nothing that reaches them back. ${MOVE_DOWN}`);
  }
  const closure = storeClosure(graph);
  const listed = new Set(baseline.storeClosure);
  for (const file of closure) {
    if (!listed.has(file)) faults.push(`${file} is newly reached by the store or the domain at run time. ${STAY_LOW}`);
  }
  const reached = new Set(closure);
  for (const file of baseline.storeClosure) {
    if (!reached.has(file)) faults.push(`storeClosure lists ${file}, which the store and the domain no longer reach: take it out`);
  }
  for (const file of typeCycleModules(graph)) {
    faults.push(`${file} sits in another cyclic group once type-only imports are counted. ${TYPE_DOWN}`);
  }
  const run = edgesOf(graph, "run");
  for (const edge of baseline.storeExceptions) {
    const [from, to] = edge.split(" -> ");
    if (!run.get(from)?.includes(to)) {
      faults.push(`storeExceptions lists ${edge}, which is no longer a run-time import: take it out`);
    } else if (store.length === 0 && storeInCycles(graph, baseline.storeExceptions.filter((e) => e !== edge)).length === 0) {
      faults.push(`storeExceptions lists ${edge}, but the store is in no run-time cycle without it: take it out`);
    }
  }
  return faults;
}

function diff(found: string[], listed: string[], what: string, list: keyof Baseline, faults: string[]): void {
  const known = new Set(listed);
  const seen = new Set(found);
  for (const entry of found) if (!known.has(entry)) faults.push(`New ${what}: ${entry}. ${MOVE_DOWN}`);
  for (const entry of listed) if (!seen.has(entry)) faults.push(`${list} lists ${entry}, which is gone: take it out`);
}

/** The figures printed beside the guard's reading and never held (rule 1.1.4). */
export function structureFigures(graph: Graph): {
  modules: number;
  loadCycles: number;
  largestRunGroup: number;
  largestAllGroup: number;
  loadCost: number;
  runCost: number;
} {
  const load = edgesOf(graph, "load");
  const run = edgesOf(graph, "run");
  return {
    modules: graph.size,
    loadCycles: cyclicGroups(load).length,
    largestRunGroup: cyclicGroups(run)[0]?.length ?? 0,
    largestAllGroup: cyclicGroups(edgesOf(graph, "all"))[0]?.length ?? 0,
    loadCost: propagationCost(load),
    runCost: propagationCost(run),
  };
}

/* ---------------------------------------------------------------------------
 * The store's façade and its bindings (AFK-5228)
 *
 * `db.ts` re-exported every store area's binding (`store/bound/`), so its
 * importers loaded the whole store. They moved to the bindings they use, and
 * AFK-5230 deleted the façade: the guard's list of files taking it, tests
 * and scripts included, stays empty, so any import of it fails. A wrapped
 * name goes to its wrapper (`store/bound/todo-writes.ts`), never to the
 * store method beneath it, and an area object a binding exports for the
 * bindings that depend on it stays inside the store.
 * ------------------------------------------------------------------------- */

/** The store's façade, now gone. */
export const FACADE = "src/lib/db.ts";

/** The wrapper over the store's todo writes. */
export const WRAPPER = "src/lib/store/bound/todo-writes.ts";

/**
 * The names a store module may give only through the wrapper: the todo writes
 * it wraps, and the store methods beneath them that the bindings withhold.
 */
export const WRAPPED = [
  "appendTodoBody",
  "applyRelationshipWrites",
  "closeAskByCheck",
  "createTodo",
  "createTodoWith",
  "expireUpkeepTodo",
  "fileHold",
  "fileHoldUnclassified",
  "inFiling",
  "lookup",
  "prefixAt",
  "relationshipWritesRefusal",
  "seedRefCounter",
  "setTodoState",
  "updateTodo",
  "writeTodoText",
];

/** Every source file under `src`, tests included, and under `scripts` and `e2e`: what the façade's and the barrel's lists read. */
export function facadeFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !name.endsWith(".d.ts")) out.push(path.relative(ROOT, full));
    }
  };
  walk(path.join(ROOT, "src"));
  walk(path.join(ROOT, "scripts"));
  walk(path.join(ROOT, "e2e"));
  return out.sort();
}

/** What a module takes by name from each specifier: imports, re-exports and destructured `await import()`s. */
export function namedImports(source: ts.SourceFile): { specifier: string; names: string[] }[] {
  return readSource(source).named;
}

/**
 * Whether `specifier`, written in the file at `from`, names `target`: the
 * file itself, or its path without the extension where the file is gone, so
 * an import of a retired module is still caught (AFK-5230).
 */
export function names(specifier: string, from: string, target: string): boolean {
  return namesTarget(resolveImport(specifier, from), target);
}

const namesTarget = (resolved: string, target: string) => resolved === target || resolved === target.replace(/\.tsx?$/, "");

/** The files that take `target` in any way: an import of any kind, a re-export, or a mock of it. */
function importersOf(target: string, files: string[]): string[] {
  return files.filter((file) => file !== target && readModule(file).takes.some((t) => namesTarget(t, target)));
}

/** The files that take the façade in any way: an import of any kind, a re-export, or a mock of it. */
export function facadeImporters(files = facadeFiles()): string[] {
  return importersOf(FACADE, files);
}

const isStoreTest = (file: string) => /^src\/lib\/store\/.*\.test\.tsx?$/.test(file);

/**
 * Each place a file takes a wrapped name from a store module other than the
 * wrapper, or an area object from a binding outside the store: `file: name
 * from target`. The wrapper and the store's own tests may do either.
 */
export function storeNameBreaches(files = facadeFiles()): string[] {
  const wrapped = new Set(WRAPPED);
  const out: string[] = [];
  for (const file of files) {
    if (file === WRAPPER || isStoreTest(file)) continue;
    for (const { target, names } of readModule(file).named) {
      if (!/^src\/lib\/store\//.test(target) || target === WRAPPER) continue;
      for (const name of names) {
        const area = /Area$/.test(name) && /^src\/lib\/store\/bound\//.test(target) && !/^src\/lib\/store\//.test(file);
        if (wrapped.has(name) || area) out.push(`${file}: ${name} from ${target}`);
      }
    }
  }
  return out.sort();
}

const TO_WRAPPER = `take a wrapped todo write from ${WRAPPER}, never the store method beneath it, and a store area's names from its binding in src/lib/store/bound/, never its area object (AFK-5228)`;

/** What the façade's list and the store's names breach. */
export function facadeFaults(importers: string[], listed: string[], breaches: string[]): string[] {
  const faults: string[] = [];
  const known = new Set(listed);
  const seen = new Set(importers);
  for (const file of importers) {
    if (!known.has(file)) {
      faults.push(`${file} newly takes the store's façade, ${FACADE}: import what it uses from the store's bindings in src/lib/store/bound/ instead, and mock those (AFK-5228)`);
    }
  }
  for (const file of listed) if (!seen.has(file)) faults.push(`facadeImporters lists ${file}, which no longer takes the façade: take it out`);
  for (const breach of breaches) faults.push(`${breach}: ${TO_WRAPPER}`);
  return faults;
}

/* -------------------------------------------------------------------------
 * The domain's barrel (AFK-5229). `domain.ts` re-exported every slice under
 * `domain/` (AFK-3176), so a change to one slice reached every importer of
 * the barrel. Its importers were re-pointed to the slices and AFK-5230
 * deleted it: the list stays empty, so any import of it fails.
 * ------------------------------------------------------------------------- */

/** The domain's barrel, now gone. */
export const BARREL = "src/lib/domain.ts";

/** The files that take the domain's barrel in any way: an import of any kind, a re-export, or a mock of it. */
export function barrelImporters(files = facadeFiles()): string[] {
  return importersOf(BARREL, files);
}

/** What the barrel's list breaches: a file newly taking it, and a listed one that no longer does. */
export function barrelFaults(importers: string[], listed: string[]): string[] {
  const faults: string[] = [];
  const known = new Set(listed);
  const seen = new Set(importers);
  for (const file of importers) {
    if (!known.has(file)) {
      faults.push(`${file} newly takes the domain's barrel, ${BARREL}: import each name from the slice under src/lib/domain/ that declares it, and mock that slice (AFK-5229)`);
    }
  }
  for (const file of listed) if (!seen.has(file)) faults.push(`barrelImporters lists ${file}, which no longer takes the barrel: take it out`);
  return faults;
}

/** The chain of load imports from a setup file to `target`, breadth first, as `a → b → target`. */
export function loadChain(load: Map<string, string[]>, setup: string[], target: string): string {
  const from = new Map<string, string | null>(setup.map((s) => [s, null]));
  const queue = [...setup];
  while (queue.length && !from.has(target)) {
    const at = queue.shift()!;
    for (const to of (load.get(at) ?? []).filter((t) => !from.has(t))) {
      from.set(to, at);
      queue.push(to);
    }
  }
  const chain: string[] = [];
  for (let at: string | null | undefined = target; at; at = from.get(at)) chain.unshift(at);
  return chain.join(" → ");
}

/**
 * The setup's load closure against its baseline (AFK-14389): each module the
 * suite's setup loads that `listed` doesn't name, with the chain that loads
 * it, and each listed module it no longer loads. A change to a module the
 * setup loads runs the whole suite, so the list only grows with a reason.
 */
export function setupClosureFaults(load: Map<string, string[]>, setup: string[], reached: Set<string>, listed: string[]): string[] {
  const known = new Set(listed);
  const added = [...reached].filter((m) => !known.has(m)).sort();
  const gone = listed.filter((m) => !reached.has(m));
  return [
    ...added.map((m) => `the suite's setup newly loads ${m}, through ${loadChain(load, setup, m)}: cut the import, or list it in src/lib/setup-closure.baseline.json and say why in the commit`),
    ...gone.map((m) => `setup-closure.baseline.json lists ${m}, which the setup no longer loads: take it out`),
  ];
}
