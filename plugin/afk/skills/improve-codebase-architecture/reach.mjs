#!/usr/bin/env node
// reach.mjs — the Change reach figures a codebase pass records (AFK-3337),
// from an import graph, on any stack. No dependencies: node 18 or later.
//
//   node reach.mjs (--scan <dir>[,<dir>...] | --graph <graph.json>) [--tests <times.json>] \
//     [--git <repo> --since <commit>] [--landings <landings.json>] [--strip <prefix>]
//
// - `--scan`: JavaScript or TypeScript, read from the directories given,
//   from the working directory, which is the repo's root: each file's
//   imports told apart by syntax (scanGraph), relative ones and those the
//   root's tsconfig.json `paths` map resolved to the files scanned, packages
//   left out. Scan the test files' directories too, so they are importers.
// - `--graph`: each module to the modules it imports, as JSON. Either shape:
//   { "a.ts": ["b.ts"] }, as `madge --json` writes it, every import counted
//   alike; or { "a.ts": { "load": [...], "lazy": [...], "type": [...] } },
//   as a product's own dependency check may print it, telling an import that
//   runs as its importer loads from an `import()` and from one the build
//   erases. Test files may be in it, as importers.
// - `--tests`: each test file to its time in ms, as JSON ({ "a.test.ts": 812 },
//   or `read_landing_speed`'s `files: [{ path, medianMs }]`). The files named
//   here are the suite; any other module whose path reads as a test
//   (TEST_PATH) is left out of the module counts too.
// - `--git` and `--since`: the landings since a commit, read from the repo's
//   first-parent history. A run of commits carrying the same `Afk-Session:`
//   trailer is one landing, as afk's lander writes it, and a commit without
//   one is the lander's own and left out; in a history with no such
//   trailers, each commit is a landing. `--landings` gives them instead, as JSON: a list
//   of lists of changed paths.
// - `--strip`: a prefix taken off every path, the graph's, the times' and
//   the landings', so all three name a file alike.
//
// It prints JSON:
// - `modules`: the modules counted, tests left out;
// - `cycles`: per reading, the largest cyclic group (modules each reaching
//   every other) as a count and a share of modules, and how many groups. The
//   readings are `load` (imports that run as the importer loads) and `run`
//   (those and lazy imports); a flat graph gives `all` alone;
// - `propagation`: per reading, the average share of all modules a change to
//   one module reaches through imports, itself counted (MacCormack, Baldwin
//   and Rusnak);
// - `suiteReach`, with times and landings: per landing, the share of the
//   suite's time in test files that reach a changed module through imports
//   (run reading), or that it changed; over the landings, the median, the
//   9-in-10 figure, and the shares of landings past half the suite's time
//   (`overHalf`) and under a twentieth of it (`underTwentieth`); the same
//   four under `modules`, over only the landings that change a module
//   counted in `modules` (AFK-7850), null where none does; and the timed
//   files the graph doesn't name, which count in the suite's time and reach
//   nothing.
import { constants as bufferConstants } from "node:buffer";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";

/**
 * How much output git may hand back (AFK-8990): a twelfth of this process's
 * heap, which Node sizes from the memory it may use, and never past the
 * longest string V8 makes, as afk's hub works its own out
 * (src/lib/child-output.ts says why a twelfth; its test runs this copy
 * against it).
 */
export function childOutputBytes(heapLimit) {
  return Math.min(bufferConstants.MAX_STRING_LENGTH, Math.floor(heapLimit / 12));
}

const CHILD_OUTPUT_BYTES = childOutputBytes(getHeapStatistics().heap_size_limit);

/** A path that reads as a test file on the common stacks. */
export const TEST_PATH = /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$|_(test|spec)\.(go|py|rb|exs?)$/;

/* ---- The scan: JavaScript and TypeScript, with no parser ---- */

/** The files a scan reads, and the extensions a specifier may leave off. */
const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/**
 * A source with its comments blanked, its strings kept: a quote opens a
 * string only outside a comment, and a template's text is kept whole. A
 * regular expression literal holding a quote can throw this off for the
 * rest of its line, which costs an import only where one shares that line.
 */
export function withoutComments(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const d = text[i + 1];
    if (c === "/" && d === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && d === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && !(c !== "`" && text[j] === "\n")) j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const SPEC = `(?<q>['"])([^'"\\n]+)\\k<q>`;
const DECLARATION = new RegExp(`(?:^|[;}\\n])\\s*(import|export)\\s+(type\\s+)?([\\w$*{},\\s]*?)\\s*from\\s*${SPEC}`, "g");
const BARE = new RegExp(`(?:^|[;}\\n])\\s*import\\s*${SPEC}`, "g");
const CALL = new RegExp(`(typeof\\s+)?\\b(import|require)\\s*\\(\\s*${SPEC}\\s*\\)(\\s*\\.\\s*([\\w$]+))?`, "g");

/**
 * Each import in a module's text, with when it loads, told apart by syntax
 * as a parser would: `load`, a declaration or `require`, which runs as the
 * importer loads; `lazy`, an `import()`; `type`, one the build erases (`import
 * type`, `export type`, braces whose every name is `type`, or an `import()`
 * read as a type, after `typeof` or followed by a name other than `then`).
 */
export function importsOf(text) {
  const src = withoutComments(text);
  const out = [];
  for (const m of src.matchAll(DECLARATION)) {
    const [, , typeOnly, clause, , specifier] = m;
    if (m[1] === "export" && !/^(\*(\s+as\s+[\w$]+)?|\{[\s\S]*\})$/.test(clause.trim())) continue;
    const braces = clause.trim().match(/^\{([\s\S]*)\}$/);
    const names = braces ? braces[1].split(",").map((x) => x.trim()).filter(Boolean) : [];
    const erased = Boolean(typeOnly) || (names.length > 0 && names.every((n) => /^type\s/.test(n)));
    out.push({ specifier, kind: erased ? "type" : "load" });
  }
  for (const m of src.matchAll(BARE)) out.push({ specifier: m[2], kind: "load" });
  for (const m of src.matchAll(CALL)) {
    const [, typeOf, fn, , specifier, , member] = m;
    if (fn === "require") out.push({ specifier, kind: "load" });
    else out.push({ specifier, kind: typeOf || (member && !["then", "catch", "finally"].includes(member)) ? "type" : "lazy" });
  }
  return out;
}

/** A tsconfig's `paths`, as [prefix, [targets' prefixes]] from the root, where the root's tsconfig.json has any. */
export function pathsOf(root) {
  const file = path.join(root, "tsconfig.json");
  return existsSync(file) ? pathsOfConfig(root, readFileSync(file, "utf8")) : [];
}

/** {@link pathsOf} from the text of the root's tsconfig.json. */
export function pathsOfConfig(root, text) {
  let config;
  try {
    config = JSON.parse(withoutComments(text).replace(/,(\s*[}\]])/g, "$1"));
  } catch {
    return [];
  }
  const options = config?.compilerOptions ?? {};
  const base = path.join(root, options.baseUrl ?? ".");
  return Object.entries(options.paths ?? {}).map(([from, to]) => [from.replace(/\*$/, ""), to.map((t) => path.join(base, t.replace(/\*$/, "")))]);
}

/** Where a specifier points, as a path from the root, or null for a package or a file outside the scan. */
export function resolveSpecifier(specifier, from, root, paths, known) {
  const bases = [];
  if (specifier.startsWith(".")) bases.push(path.resolve(path.dirname(path.join(root, from)), specifier));
  else for (const [prefix, targets] of paths) if (specifier.startsWith(prefix)) for (const t of targets) bases.push(t + specifier.slice(prefix.length));
  for (const base of bases) {
    const stem = base.replace(/\.(m|c)?js$/, "");
    const candidates = [
      base,
      ...EXTENSIONS.map((ext) => base + ext),
      ...(stem !== base ? [".ts", ".mts", ".cts", ".tsx"].map((ext) => stem + ext) : []),
      ...EXTENSIONS.map((ext) => path.join(base, "index" + ext)),
    ];
    for (const c of candidates) {
      const rel = path.relative(root, c);
      if (known.has(rel)) return rel;
    }
  }
  return null;
}

/** The source files under each directory, from the root, leaving out packages, hidden directories and declarations. */
export function sourceFiles(root, dirs) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (SOURCE.test(name) && !/\.d\.(m|c)?ts$/.test(name)) out.push(path.relative(root, full));
    }
  };
  for (const d of dirs) {
    const full = path.join(root, d);
    if (statSync(full).isDirectory()) walk(full);
    else out.push(path.relative(root, full));
  }
  return [...new Set(out)].sort();
}

/** A kinded graph of the directories' modules, by scanning them: edges only between the files scanned. */
export function scanGraph(root, dirs) {
  return graphOf(root, sourceFiles(root, dirs), (file) => importsOf(readFileSync(path.join(root, file), "utf8")), pathsOf(root));
}

/**
 * A kinded graph of `files`, each file's imports read by `importsOfFile`, so
 * a caller may read the files from somewhere other than the disk, as afk's
 * suite selection reads a commit's from git (AFK-11877): edges only between
 * the files given.
 */
export function graphOf(root, files, importsOfFile, paths) {
  const known = new Set(files);
  const graph = {};
  for (const file of files) {
    const edges = { load: new Set(), lazy: new Set(), type: new Set() };
    for (const { specifier, kind } of importsOfFile(file)) {
      const to = resolveSpecifier(specifier, file, root, paths, known);
      if (to && to !== file) edges[kind].add(to);
    }
    graph[file] = { load: [...edges.load], lazy: [...edges.lazy], type: [...edges.type] };
  }
  return graph;
}

/**
 * The graph as readings: `{ load, run }` where kinds are told apart, else
 * `{ all }`; each a Map from module to the modules it imports, every module
 * named anywhere a key.
 */
export function readingsOf(graph, strip = "") {
  const name = (p) => (strip && p.startsWith(strip) ? p.slice(strip.length) : p);
  const kinded = Object.values(graph).some((v) => v && !Array.isArray(v));
  const build = (pick) => {
    const out = new Map();
    for (const [from, v] of Object.entries(graph)) {
      const to = (pick(v) ?? []).map(name);
      out.set(name(from), [...new Set([...(out.get(name(from)) ?? []), ...to])]);
      for (const t of to) if (!out.has(t)) out.set(t, []);
    }
    return out;
  };
  if (!kinded) return { all: build((v) => v) };
  return {
    load: build((v) => (Array.isArray(v) ? v : v.load)),
    run: build((v) => (Array.isArray(v) ? v : [...(v.load ?? []), ...(v.lazy ?? [])])),
  };
}

/** The edges among the modules alone, tests left out. */
export function withoutTests(edges, isTest) {
  const out = new Map();
  for (const [from, to] of edges) if (!isTest(from)) out.set(from, to.filter((t) => !isTest(t)));
  return out;
}

/** The cyclic groups (strongly connected components of more than one module), largest first. Tarjan's, iterative. */
export function cyclicGroups(edges) {
  let next = 0;
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const groups = [];
  for (const root of edges.keys()) {
    if (index.has(root)) continue;
    const work = [{ node: root, i: 0 }];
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
        } else if (onStack.has(to)) low.set(top.node, Math.min(low.get(top.node), index.get(to)));
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1].node;
        low.set(parent, Math.min(low.get(parent), low.get(top.node)));
      }
      if (low.get(top.node) === index.get(top.node)) {
        const group = [];
        let member;
        do {
          member = stack.pop();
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
export function reach(edges, from) {
  const seen = new Set([from]);
  const todo = [from];
  while (todo.length) {
    for (const to of edges.get(todo.pop()) ?? []) {
      if (!seen.has(to)) {
        seen.add(to);
        todo.push(to);
      }
    }
  }
  return seen;
}

/** The average share of all modules one module reaches, itself counted. */
export function propagationCost(edges) {
  const n = edges.size;
  if (n === 0) return 0;
  let total = 0;
  for (const from of edges.keys()) total += reach(edges, from).size;
  return total / (n * n);
}

const round = (x) => Math.round(x * 1000) / 1000;
const quantile = (xs, q) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)];
};

/** The median, the 9-in-10 figure, and the shares past half and under a twentieth, of landings' shares: null over none. */
function spread(shares) {
  const share = (keep) => (shares.length ? round(shares.filter(keep).length / shares.length) : null);
  return {
    landings: shares.length,
    median: shares.length ? round(quantile(shares, 0.5)) : null,
    p90: shares.length ? round(quantile(shares, 0.9)) : null,
    overHalf: share((s) => s > 0.5),
    underTwentieth: share((s) => s < 0.05),
  };
}

/**
 * Per landing, the share of the suite's time in test files that reach one
 * of its changed paths through `edges`, or that it changed itself; spread
 * over every landing, and under `modules` over those that change one of
 * `modules`, the modules the figures count.
 */
export function suiteReach(edges, times, landings, modules = new Set()) {
  const total = [...times.values()].reduce((a, b) => a + b, 0);
  const reaches = new Map([...times.keys()].map((t) => [t, edges.has(t) ? reach(edges, t) : new Set([t])]));
  const shares = landings.map((changed) => {
    if (total === 0) return 0;
    let ms = 0;
    for (const [t, r] of reaches) if (changed.some((c) => r.has(c))) ms += times.get(t);
    return ms / total;
  });
  return {
    ...spread(shares),
    modules: spread(shares.filter((_, i) => landings[i].some((c) => modules.has(c)))),
    suiteMs: total,
    timedNotInGraph: [...times.keys()].filter((t) => !edges.has(t)).length,
  };
}

/** Test times from either shape: `{ path: ms }` or `{ files: [{ path, medianMs }] }`. */
export function timesOf(json, strip = "") {
  const name = (p) => (strip && p.startsWith(strip) ? p.slice(strip.length) : p);
  const entries = Array.isArray(json?.files) ? json.files.map((f) => [f.path, f.medianMs]) : Object.entries(json);
  return new Map(entries.map(([p, ms]) => [name(p), Number(ms)]));
}

/** The landings in `log` (git log --first-parent --name-only, each commit `\x1e<session>\x1f` then its paths), oldest first. */
export function landingsOfLog(log) {
  const commits = log
    .split("\x1e")
    .filter((c) => c.trim())
    .map((c) => {
      const [session, rest = ""] = c.split("\x1f");
      return { session: session.trim() || null, paths: rest.split("\n").map((l) => l.trim()).filter(Boolean) };
    })
    .reverse();
  // Where sessions' landings carry the trailer, a commit without it is the lander's own, as its export of documents.
  const sessions = commits.some((c) => c.session);
  const out = [];
  let last = null;
  for (const c of commits) {
    if (sessions && !c.session) continue;
    if (c.session && c.session === last) out[out.length - 1].push(...c.paths);
    else out.push([...c.paths]);
    last = c.session;
  }
  return out.map((paths) => [...new Set(paths)]);
}

/** What reading the landings' log failed with: execFileSync says only "spawnSync git ENOBUFS" for output past its maxBuffer, so that is named. */
export function gitLogFailure(e, since) {
  return e?.code === "ENOBUFS" ? new Error(`git log: its output since ${since} passed the ${Math.round(CHILD_OUTPUT_BYTES / 2 ** 20)} MiB one child's output may take here: read from a later commit`) : e;
}

function gitLandings(repo, since) {
  let log;
  try {
    log = execFileSync(
      "git",
      ["-C", repo, "log", "--first-parent", "--name-only", "--format=%x1e%(trailers:key=Afk-Session,valueonly,separator=)%x1f", `${since}..HEAD`],
      { encoding: "utf8", maxBuffer: CHILD_OUTPUT_BYTES },
    );
  } catch (e) {
    throw gitLogFailure(e, since);
  }
  return landingsOfLog(log);
}

/** Every figure, from parsed inputs. */
export function figures({ graph, times = null, landings = null, strip = "" }) {
  const readings = readingsOf(graph, strip);
  const isTest = (p) => (times?.has(p) ?? false) || TEST_PATH.test(p);
  const out = { modules: 0, cycles: {}, propagation: {} };
  for (const [reading, edges] of Object.entries(readings)) {
    const mods = withoutTests(edges, isTest);
    out.modules = mods.size;
    const groups = cyclicGroups(mods);
    const largest = groups[0]?.length ?? 0;
    out.cycles[reading] = { largest, share: mods.size ? round(largest / mods.size) : 0, groups: groups.length };
    out.propagation[reading] = round(propagationCost(mods));
  }
  const name = (p) => (strip && p.startsWith(strip) ? p.slice(strip.length) : p);
  if (times && landings) {
    const edges = readings.run ?? readings.all;
    out.suiteReach = suiteReach(edges, times, landings.map((l) => l.map(name)), new Set(withoutTests(edges, isTest).keys()));
  }
  return out;
}

function main(argv) {
  const arg = (k) => {
    const i = argv.indexOf(`--${k}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const graphPath = arg("graph");
  const scan = arg("scan");
  if (!graphPath && !scan) {
    process.stderr.write("usage: reach.mjs (--scan <dir>[,<dir>...] | --graph <graph.json>) [--tests <times.json>] [--git <repo> --since <commit> | --landings <landings.json>] [--strip <prefix>]\n");
    process.exit(2);
  }
  const strip = arg("strip") ?? "";
  const read = (p) => JSON.parse(readFileSync(p, "utf8"));
  const graph = scan ? scanGraph(process.cwd(), scan.split(",")) : read(graphPath);
  const times = arg("tests") ? timesOf(read(arg("tests")), strip) : null;
  const landings = arg("landings") ? read(arg("landings")) : arg("git") && arg("since") ? gitLandings(arg("git"), arg("since")) : null;
  process.stdout.write(`${JSON.stringify(figures({ graph, times, landings, strip }), null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
