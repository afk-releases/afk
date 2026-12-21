import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { isModule, readJson, type Readings } from "./graph.mts";
import { ownedRoots } from "../../src/lib/handed-back-reads.ts";
import { checksWhole, closure, globMatch, HAND_BACK, handedBackRootsOf, keyHolds, listingMoved, mapMoved, select, wholeFor, type Edges, type Fallback, type MapFile, type ReadMap, type SelectInput } from "./select.mts";

/** Each module named, as an importer or an import, to what `graph` gives it. */
function mapOf(graph: Record<string, string[]>): Map<string, string[]> {
  const named = [...Object.keys(graph), ...Object.values(graph).flat()];
  return new Map(named.map((m) => [m, graph[m] ?? []]));
}

/** A graph from `{ module: [imports] }`, with `lazy`'s imports added to the run reading alone. */
function readings(graph: Record<string, string[]>, lazy: Record<string, string[]> = {}): Readings {
  const run = Object.fromEntries([...mapOf({ ...lazy, ...graph })].map(([k, v]) => [k, [...v, ...(lazy[k] ?? [])]]));
  return { load: mapOf(graph), run: mapOf(run) };
}

const GRAPH = readings(
  {
    "src/a.test.ts": ["src/a.ts"],
    "src/b.test.ts": ["src/b.ts", "src/fixture.ts"],
    "src/c.test.ts": ["src/inbox-summary.ts"],
    "src/d.test.ts": [],
    "src/a.ts": ["src/shared.ts"],
    "src/b.ts": ["src/shared.ts"],
    "src/inbox.ts": ["src/deep.ts"],
    "src/test-setup.ts": ["src/calendar.ts"],
  },
  { "src/a.ts": ["src/later.ts"] },
);

function input(changed: string[] | null, over: Partial<SelectInput> = {}): SelectInput {
  return {
    changed,
    tests: ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts", "src/d.test.ts"],
    readings: GRAPH,
    reads: { reads: { "k8s/x.yaml": ["src/d.test.ts"], "public/*": ["src/a.test.ts"], "deploy/**": ["src/b.test.ts"] }, untraced: { "src/c.test.ts": ["scripts/run"] } },
    edges: { tests: { "src/d.test.ts": ["src/routes/one.ts"] }, setup: { "src/inbox-summary.ts": ["src/inbox.ts"] } },
    fallback: { setup: ["src/test-setup.ts"], paths: [{ glob: "package.json", why: "a package" }, { glob: "**/vitest*.config.*", why: "a vitest config" }] },
    exists: () => true,
    isModule,
    ...over,
  };
}

describe("the selection's whole runs (Verification standard 1.1.8 (b))", () => {
  it("runs the whole project with no list or an empty one", () => {
    expect(select(input(null)).whole).toEqual({ path: null, why: "no list" });
    expect(select(input([])).whole).toEqual({ path: null, why: "no list" });
    expect(select(input([])).files).toHaveLength(4);
  });

  it("runs it whole for a path on the fall-back list, naming the path and why", () => {
    expect(select(input(["src/a.ts", "package.json"])).whole).toEqual({ path: "package.json", why: "a package" });
    expect(select(input(["src/lib/guardrails/vitest.config.mts"])).whole?.why).toBe("a vitest config");
  });

  it("runs it whole for a module the test setup loads, through its static imports", () => {
    expect(select(input(["src/calendar.ts"])).whole).toEqual({ path: "src/calendar.ts", why: "the test setup loads it" });
  });

  it("runs it whole for a module the change deletes or renames, but not for one it only changes", () => {
    const gone = input(["src/shared.ts"], { exists: (p) => p !== "src/shared.ts" });
    expect(select(gone).whole).toEqual({ path: "src/shared.ts", why: "a module deleted or renamed" });
    expect(select(input(["src/shared.ts"])).whole).toBeNull();
  });

  it("runs it whole for a path that is no module and that nothing in the read map holds", () => {
    expect(select(input(["docs/notes.md"])).whole).toEqual({ path: "docs/notes.md", why: "no module, and the read map doesn't name it" });
  });
});

describe("what a narrowed run selects (Verification standard 1.1.8 (c))", () => {
  it("selects the test files whose run-time imports reach a changed module, lazy ones included", () => {
    expect(select(input(["src/shared.ts"]))).toEqual({ whole: null, files: ["src/a.test.ts", "src/b.test.ts"], by: { "src/a.test.ts": "imports", "src/b.test.ts": "imports" } });
    expect(select(input(["src/later.ts"])).files).toEqual(["src/a.test.ts"]);
  });

  it("selects a changed test file, and those importing a changed helper", () => {
    expect(select(input(["src/d.test.ts"])).by).toEqual({ "src/d.test.ts": "changed" });
    expect(select(input(["src/fixture.ts"])).files).toEqual(["src/b.test.ts"]);
  });

  it("selects by the read map: a path read, a directory listed, a tree read or copied", () => {
    expect(select(input(["k8s/x.yaml"])).by).toEqual({ "src/d.test.ts": "reads" });
    expect(select(input(["public/icon.png"])).by).toEqual({ "src/a.test.ts": "reads" });
    expect(select(input(["public/icons/icon.png"])).whole?.why).toBe("no module, and the read map doesn't name it");
    expect(select(input(["deploy/hub/chart/values.yaml"])).by).toEqual({ "src/b.test.ts": "reads" });
  });

  it("selects a test file for its own snapshots, whether or not the map names them (AFK-11886)", () => {
    expect(select(input(["src/__snapshots__/a.test.ts.snap"])).by).toEqual({ "src/a.test.ts": "reads" });
    expect(select(input(["src/__snapshots__/gone.test.ts.snap"])).whole?.why).toBe("no module, and the read map doesn't name it");
  });

  it("selects a test file whose untraced child's roots hold a changed path, whether or not the map names it", () => {
    expect(select(input(["scripts/run/step.sh"])).by).toEqual({ "src/c.test.ts": "untraced" });
  });

  it("follows the setup as it loads: a file reaching inbox-summary.ts reaches inbox.ts and what it imports", () => {
    expect(select(input(["src/deep.ts"])).files).toEqual(["src/c.test.ts"]);
  });

  it("follows a test file's own run-time loads the graph can't see, such as a computed import", () => {
    expect(select(input(["src/routes/one.ts"])).by).toEqual({ "src/d.test.ts": "imports" });
  });

  it("follows a module's computed load or worker thread's script that edges.json's modules name (AFK-11886)", () => {
    const edges = { tests: {}, setup: {}, modules: { "src/a.ts": ["src/worker.mts"] } };
    const graph = readings({ ...Object.fromEntries([...GRAPH.load]), "src/worker.mts": ["src/parse.ts"] });
    expect(select(input(["src/parse.ts"], { edges, readings: graph })).files).toEqual(["src/a.test.ts"]);
    expect(select(input(["src/parse.ts"], { readings: graph })).files).toEqual([]);
  });

  it("follows the setup as it loads hand-back.ts for a file that reads under a handed-back root (AFK-11886)", () => {
    const graph = readings({ ...Object.fromEntries([...GRAPH.load]), [HAND_BACK]: ["src/lib/public-guard.ts"] });
    const reads = { reads: { "plugin/afk/evals/x.json": ["src/a.test.ts"], "plugin/**": ["src/b.test.ts"], "k8s/x.yaml": ["src/d.test.ts"] }, untraced: {} };
    const handedBack = ["plugin/afk/evals"];
    expect(select(input(["src/lib/public-guard.ts"], { readings: graph, reads, handedBack })).files).toEqual(["src/a.test.ts", "src/b.test.ts"]);
    expect(select(input(["src/lib/public-guard.ts"], { readings: graph, reads })).files).toEqual([]);
  });

  it("selects nothing for a module no test file reaches, and runs no file the project doesn't hold", () => {
    expect(select(input(["src/unreached.ts"]))).toEqual({ whole: null, files: [], by: {} });
    expect(select(input(["src/a.test.ts"], { tests: ["src/b.test.ts"] })).files).toEqual([]);
  });
});

describe("a change to the read map, against main's copy (AFK-13110)", () => {
  const MAP = "scripts/suite-select/reads.json";
  const READER = "scripts/suite-select/select.test.ts";
  const fallback: Fallback = {
    setup: ["src/test-setup.ts"],
    map: { path: MAP, why: "the read map, with no copy of main's to diff it against", readers: [READER] },
    paths: [{ glob: "scripts/suite-select/**", why: "the selection itself" }],
  };
  const tests = ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts", "src/d.test.ts", "src/e.test.ts", READER];
  const main: MapFile = {
    commit: "a".repeat(40),
    tests: ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts", "src/d.test.ts"],
    known: ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts", "src/d.test.ts"],
    reads: { "k8s/x.yaml": ["src/d.test.ts", "src/a.test.ts"], "public/*": ["src/a.test.ts"] },
    untraced: { "src/c.test.ts": ["scripts/run"] },
  };
  /** The selection for `changed` with the tree's map `tree` diffed against main's. */
  const picked = (changed: string[], tree: MapFile, before: MapFile | null = main) =>
    select(input(changed, { tests, fallback, reads: tree, mapMoved: before ? mapMoved(before, tree) : null }));

  it("runs a new test file added to `tests` alone, and the files that read the map", () => {
    const tree = { ...main, commit: "b".repeat(40), tests: [...main.tests!, "src/e.test.ts"], known: [...main.known!, "src/e.test.ts"] };
    expect(picked([MAP], tree)).toEqual({ whole: null, files: [READER, "src/e.test.ts"], by: { "src/e.test.ts": "map", [READER]: "map" } });
  });

  it("runs a file added to or dropped from `known` alone", () => {
    expect(picked([MAP], { ...main, known: [...main.known!.slice(1), "src/e.test.ts"] }).by).toEqual({ "src/a.test.ts": "map", "src/e.test.ts": "map", [READER]: "map" });
  });

  it("runs nothing for the map where the change leaves the map alone", () => {
    const tree = { ...main, tests: [...main.tests!, "src/e.test.ts"] };
    expect(picked(["src/fixture.ts"], tree).by).toEqual({ "src/b.test.ts": "imports" });
  });

  it("runs both the file a `reads` key's list gains and the one it drops", () => {
    const tree = { ...main, reads: { ...main.reads, "k8s/x.yaml": ["src/a.test.ts", "src/b.test.ts"] } };
    expect(picked([MAP], tree).by).toEqual({ "src/b.test.ts": "map", "src/d.test.ts": "map", [READER]: "map" });
    expect(mapMoved(main, { ...main, reads: { "public/*": ["src/a.test.ts"] } })).toEqual(["src/a.test.ts", "src/d.test.ts"]);
  });

  it("runs a file whose `untraced` roots change, or that gains or loses an entry there", () => {
    expect(picked([MAP], { ...main, untraced: { "src/c.test.ts": ["scripts/run", "deploy"] } }).by).toEqual({ "src/c.test.ts": "map", [READER]: "map" });
    expect(mapMoved(main, { ...main, untraced: { ...main.untraced, "src/d.test.ts": [] } })).toEqual(["src/d.test.ts"]);
    expect(mapMoved(main, { ...main, untraced: {} })).toEqual(["src/c.test.ts"]);
  });

  it("runs it beside what the rest of the change reaches, by the first reason for each", () => {
    const tree = { ...main, tests: [...main.tests!, "src/e.test.ts"] };
    expect(picked([MAP, "src/shared.ts", "src/e.test.ts"], tree).by).toEqual({ "src/e.test.ts": "changed", "src/a.test.ts": "imports", "src/b.test.ts": "imports", [READER]: "map" });
  });

  it("runs whole beside a change to select.mts, or another file of the selection's", () => {
    const tree = { ...main, tests: [...main.tests!, "src/e.test.ts"] };
    expect(picked([MAP, "scripts/suite-select/select.mts"], tree).whole).toEqual({ path: "scripts/suite-select/select.mts", why: "the selection itself" });
    expect(picked(["scripts/suite-select/fallback.json", MAP], tree).whole?.path).toBe("scripts/suite-select/fallback.json");
    expect(picked(["scripts/suite-select/edges.json", MAP], tree).whole?.path).toBe("scripts/suite-select/edges.json");
  });

  it("runs whole, with the map's own why, where main's copy isn't at hand or the map changes beyond its entries", () => {
    const tree = { ...main, tests: [...main.tests!, "src/e.test.ts"] };
    expect(picked([MAP], tree, null).whole).toEqual({ path: MAP, why: "the read map, with no copy of main's to diff it against" });
    expect(mapMoved(main, { ...tree, format: 2 } as MapFile)).toBeNull();
    expect(picked([MAP], { ...tree, format: 2 } as MapFile).whole?.path).toBe(MAP);
  });

  it("runs nothing more for a map whose only change is its commit, but the files that read it", () => {
    expect(picked([MAP], { ...main, commit: "c".repeat(40) })).toEqual({ whole: null, files: [READER], by: { [READER]: "map" } });
  });
});

describe("a change to the checks file, against main's copy (AFK-13496)", () => {
  const CHECKS = ".afk/checks.yaml";
  const WHY = "the checks file, with no copy of main's at /repos/afk to diff it against";
  const fallback: Fallback = { setup: ["src/test-setup.ts"], checks: { path: CHECKS, why: WHY }, paths: [{ glob: "package.json", why: "a package" }] };
  const reads: ReadMap = { reads: { [CHECKS]: ["src/d.test.ts"], "public/*": ["src/a.test.ts"] }, untraced: {} };
  const MAIN = [
    "# the checks",
    "image: node:24@sha256:aa",
    "env: { A: '1' }",
    "setup: corepack pnpm install --frozen-lockfile",
    "keep: [node_modules]",
    "shared: [.npmrc]",
    "checks:",
    "  suite:",
    "    run: node scripts/suite-select/run.mts",
    "    timeout: 15m",
    "  copies:",
    "    run: pnpm copies",
    "    hands_back: [plugin/afk/evals, '!plugin/afk/evals/**/graders/**']",
    "    timeout: 5m",
    "",
  ].join("\n");
  const edited = (from: string, to: string) => {
    expect(MAIN).toContain(from);
    return MAIN.replace(from, to);
  };
  const whole = (tree: string) => checksWhole(MAIN, tree, parseYaml);

  it.each([
    ["moves a hands_back: glob", edited("plugin/afk/evals, ", "plugin/afk/evals-by-command, "), "its hands_back: globs differ from main's"],
    ["drops a ! negation from hands_back:", edited(", '!plugin/afk/evals/**/graders/**'", ""), "its hands_back: globs differ from main's"],
    ["moves the image", edited("sha256:aa", "sha256:bb"), "its image differs from main's"],
    ["moves the env", edited("A: '1'", "A: '2'"), "its env differs from main's"],
    ["moves the setup", edited("--frozen-lockfile", ""), "its setup differs from main's"],
    ["moves the keep", edited("[node_modules]", "[node_modules, .next]"), "its keep differs from main's"],
    ["moves the suite check's run:", edited("run: node scripts", "run: node --inspect scripts"), "its suite check differs from main's"],
    ["moves the suite check's timeout:", edited("15m", "20m"), "its suite check differs from main's"],
  ])("runs whole where the change %s", (_, tree, why) => {
    expect(whole(tree)).toBe(why);
    expect(select(input([CHECKS], { fallback, reads, checksWhole: whole(tree) })).whole).toEqual({ path: CHECKS, why });
  });

  it.each([
    ["changes another check's entry", edited("pnpm copies", "pnpm copies --fast")],
    ["changes another check's timeout", edited("timeout: 5m", "timeout: 6m")],
    ["changes shared:", edited("[.npmrc]", "[.npmrc, .env]")],
    ["changes a comment", edited("# the checks", "# the checks, and why")],
  ])("selects the files that read it where the change %s", (_, tree) => {
    expect(whole(tree)).toBeNull();
    expect(select(input([CHECKS], { fallback, reads, checksWhole: whole(tree) }))).toEqual({ whole: null, files: ["src/d.test.ts"], by: { "src/d.test.ts": "reads" } });
  });

  it("runs whole where either side doesn't parse, or the tree's is gone", () => {
    expect(whole("checks: [")).toBe("the tree's copy doesn't parse");
    expect(whole("")).toBe("the tree's copy doesn't parse");
    expect(whole("image: x")).toBe("the tree's copy doesn't parse");
    expect(checksWhole("checks: [", MAIN, parseYaml)).toBe("main's copy doesn't parse");
  });

  it("runs whole, with the checks file's own why, where main's copy isn't at hand", () => {
    expect(select(input([CHECKS], { fallback, reads })).whole).toEqual({ path: CHECKS, why: WHY });
  });

  it("runs whole beside another path the selection can't follow, and adds what the rest of the change reaches", () => {
    expect(select(input([CHECKS, "package.json"], { fallback, reads, checksWhole: null })).whole).toEqual({ path: "package.json", why: "a package" });
    expect(select(input([CHECKS, "src/shared.ts"], { fallback, reads, checksWhole: null })).by).toEqual({ "src/d.test.ts": "reads", "src/a.test.ts": "imports", "src/b.test.ts": "imports" });
  });
});

describe("the hands_back: roots", () => {
  it("are read as the test setup reads them (ownedRoots)", () => {
    const globs = ["plugin/afk/evals", "!plugin/afk/evals/**/graders/**", "./src/lib/tools/tool-inputs.baseline.json", "src/x/**/*.json", "deploy/a/"];
    expect(handedBackRootsOf(globs)).toEqual(ownedRoots(globs));
    expect(handedBackRootsOf(globs)).toEqual(["plugin/afk/evals", "src/lib/tools/tool-inputs.baseline.json", "src/x", "deploy/a"]);
  });
});

describe("the matchers", () => {
  it("reads a glob's ** across directories and * within one name", () => {
    expect(globMatch("**/vitest*.config.*", "vitest.config.mts")).toBe(true);
    expect(globMatch("**/vitest*.config.*", "src/lib/guardrails/vitest.config.mts")).toBe(true);
    expect(globMatch("tsconfig*.json", "tsconfig.lib.json")).toBe(true);
    expect(globMatch("tsconfig*.json", "src/tsconfig.json")).toBe(false);
    expect(globMatch("patches/**", "patches/postgres@1.patch")).toBe(true);
    expect(globMatch(".env*", ".envrc")).toBe(true);
    expect(globMatch(".env*", "x.env")).toBe(false);
  });

  it("reads a map key as the path, its directory's listing, or the tree under it", () => {
    expect(keyHolds("a/b.json", "a/b.json")).toBe(true);
    expect(keyHolds("a/*", "a/b.json")).toBe(true);
    expect(keyHolds("a/*", "a/c/b.json")).toBe(false);
    expect(keyHolds("*", "top.json")).toBe(true);
    expect(keyHolds("a/**", "a/c/b.json")).toBe(true);
    expect(keyHolds("a/**", "ab/c.json")).toBe(false);
    expect(keyHolds("**", "x/y")).toBe(true);
  });
});

describe("a listing whose entry a change adds or takes out (AFK-13913)", () => {
  /** `a/new` only in the landed tree, `a/old` only in main's, `a/existing` in both. */
  const tree = new Set(["a", "a/new", "a/new/b.json", "a/existing", "a/existing/c.json"]);
  const main = new Set(["a", "a/old", "a/old/d.json", "a/existing"]);
  const reads = { reads: { "a/*": ["src/d.test.ts"], "a/**": ["src/b.test.ts"] }, untraced: {} };
  const mounted = (changed: string[]) => select(input(changed, { reads, exists: (p) => tree.has(p), inMain: (p) => main.has(p) }));
  const unmounted = (changed: string[]) => select(input(changed, { reads, exists: (p) => tree.has(p) }));

  it("runs the listing's readers for a file under an entry new to main's tree", () => {
    expect(mounted(["a/new/b.json"])).toMatchObject({ whole: null, files: ["src/b.test.ts", "src/d.test.ts"] });
  });

  it("runs them for the last file deleted under an entry gone from the tree, with main's tree and without", () => {
    expect(mounted(["a/old/d.json"])).toMatchObject({ whole: null, files: ["src/b.test.ts", "src/d.test.ts"] });
    expect(unmounted(["a/old/d.json"])).toMatchObject({ whole: null, files: ["src/b.test.ts", "src/d.test.ts"] });
  });

  it("leaves them out for a file added under an entry both trees hold, and counts it in without main's tree", () => {
    expect(mounted(["a/existing/c.json"])).toMatchObject({ whole: null, files: ["src/b.test.ts"] });
    expect(unmounted(["a/existing/c.json"])).toMatchObject({ whole: null, files: ["src/b.test.ts", "src/d.test.ts"] });
  });

  it("follows the entry directly under the listed directory, at any depth below it, and no listing elsewhere", () => {
    const at = { exists: (p: string) => tree.has(p), inMain: (p: string) => main.has(p) };
    const unmounted = { exists: (p: string) => tree.has(p) };
    const cases: [Parameters<typeof listingMoved>[0], string, string][] = [
      [at, "a/*", "a/new/deep/e.json"],
      [at, "a/*", "a/existing/deep/e.json"],
      [at, "a/*", "a/f.json"],
      [unmounted, "a/*", "a/f.json"],
      [at, "a/b", "a/new/b.json"],
      [at, "a/**", "a/new/b.json"],
      [at, "a/*", "ab/new/b.json"],
      [{ exists: (p) => p === "new" }, "*", "new/b.json"],
    ];
    expect(cases.map(([input, key, p]) => listingMoved(input, key, p))).toEqual([true, false, false, false, false, false, false, true]);
  });

  it("still runs whole for a file no key but the moved listing names, as keyHolds alone reads it", () => {
    const only = { reads: { "a/*": ["src/d.test.ts"] }, untraced: {} };
    expect(select(input(["a/new/b.json"], { reads: only, exists: (p) => tree.has(p), inMain: (p) => main.has(p) })).whole).toEqual({ path: "a/new/b.json", why: "no module, and the read map doesn't name it" });
  });
});

describe("the shipped fall-back list (AFK-11886, criterion 2)", () => {
  const root = new URL("../..", import.meta.url).pathname;
  const fallback = readJson<Fallback>(root, "scripts/suite-select/fallback.json");
  const real = (p: string) => wholeFor({ ...input([p]), fallback, reads: { reads: {}, untraced: {} } }, p, closure(new Map(), fallback.setup));

  it.each([
    ["a setup file", "src/test-setup.ts"],
    ["the inbox setup", "src/test-setup-inbox.ts"],
    ["a global setup", "src/test-global-pglite.ts"],
    ["what the global setup spawns", "src/test-pglite-pool.ts"],
    ["the migrations it runs", "src/lib/store/pg-migrations/20261130222257_check-run-selection.sql"],
    ["a shared: file", ".npmrc"],
    ["package.json", "package.json"],
    ["the lockfile", "pnpm-lock.yaml"],
    ["a vitest config", "vitest.config.mts"],
    ["a TypeScript config", "tsconfig.lib.json"],
    ["the script", "scripts/suite-select/run.mts"],
    ["the rule", "scripts/suite-select/select.mts"],
    ["the fall-back list", "scripts/suite-select/fallback.json"],
    ["the edges", "scripts/suite-select/edges.json"],
    ["the read map", "scripts/suite-select/reads.json"],
    ["the graph module", "scripts/suite-select/graph.mts"],
    ["the graph it reuses", "plugin/afk/skills/improve-codebase-architecture/reach.mjs"],
    ["the recorder", "src/lib/read-recorder.mts"],
    ["the recorder's preload", "src/lib/read-recorder-preload.mjs"],
  ])("runs the whole project for %s", (_, p) => {
    expect(real(p)).toMatchObject({ path: p });
  });
});

describe("the shipped read map's entry on the fall-back list (AFK-13110)", () => {
  const root = new URL("../..", import.meta.url).pathname;
  const fallback = readJson<Fallback>(root, "scripts/suite-select/fallback.json");
  const shipped = readJson<MapFile>(root, "scripts/suite-select/reads.json");

  it("names the read map, which the selection's own glob still holds for the recorder, and readers the suite runs", () => {
    expect(fallback.map?.path).toBe("scripts/suite-select/reads.json");
    expect(fallback.paths.some((f) => globMatch(f.glob, fallback.map!.path))).toBe(true);
    expect(fallback.map!.readers.filter((f) => !shipped.tests!.includes(f))).toEqual([]);
  });

  it("names every test file beside the selection that reads the shipped map, by a read of its path or through run.mts' chosen", () => {
    const here = "scripts/suite-select";
    const reads = /\bchosen\(|suite-select\/reads\.json"\)/;
    const readers = readdirSync(path.join(root, here)).filter((f) => /\.test\.(ts|mts|tsx)$/.test(f) && reads.test(readFileSync(path.join(root, here, f), "utf8")));
    expect(readers.map((f) => `${here}/${f}`).sort()).toEqual([...fallback.map!.readers].sort());
  });
});

describe("the shipped checks file's entry on the fall-back list (AFK-13496)", () => {
  const root = new URL("../..", import.meta.url).pathname;
  const fallback = readJson<Fallback>(root, "scripts/suite-select/fallback.json");
  const shipped = readJson<MapFile>(root, "scripts/suite-select/reads.json");

  it("names the checks file, which no glob of the list holds, so the map records and the recorder holds its readers", () => {
    expect(fallback.checks?.path).toBe(".afk/checks.yaml");
    expect(fallback.paths.filter((f) => globMatch(f.glob, ".afk/checks.yaml"))).toEqual([]);
    expect(shipped.reads[".afk/checks.yaml"]).toEqual(expect.arrayContaining(["src/lib/checks.test.ts"]));
  });

  it("follows the shipped checks file against itself, which moves nothing", () => {
    const text = readFileSync(path.join(root, ".afk/checks.yaml"), "utf8");
    expect(checksWhole(text, `${text}\n# a comment\n`, parseYaml)).toBeNull();
  });
});

describe("a docs-only change under the shipped read map (AFK-12743, criterion 3)", () => {
  const root = new URL("../..", import.meta.url).pathname;
  const shipped = readJson<ReadMap & { tests: string[] }>(root, "scripts/suite-select/reads.json");
  /** The folders c3189ad's map listed one by one under docs/store, each as `docs/store/<folder>/*`. */
  const FOLDERS = ["", "adr", "adr/0022", "adr/0045", "adr/0059", "adr/0059/failures-overlap-and-checks-yaml", "adr/0064", "adr/0072", "architecture", "architecture/accessibility-checks", "architecture/cells", "architecture/cells/admission", "architecture/cells/sessions-toolchains-and-warm-pools", "architecture/cells/what-a-cell-is-made-of", "architecture/checkout", "architecture/checkout/the-suite", "architecture/design-system", "architecture/diagnosing-a-slow-afk", "architecture/entities", "architecture/entities/holds", "architecture/entities/the-spend-ledger-and-limit-readings", "architecture/inbox", "architecture/mac-service", "architecture/plugin-eval-suite", "architecture/postgres-store", "architecture/postgres-store/where-it-is-the-connection-and-the-schema", "architecture/projection", "architecture/providers", "architecture/providers/providers-the-floor-afks-accounts-at-a-glance-and-an-api-key", "architecture/releasing-afk", "architecture/sessions", "architecture/sessions/lifecycle", "architecture/sessions/lifecycle/a-do-asks-its-filer-first", "architecture/sessions/lifecycle/finishing", "architecture/sessions/lifecycle/states-and-the-rest-verdict", "architecture/sessions/lifecycle/the-runner", "kiro-ide", "records", "security"];
  const walkers = ["scripts/check-reach.test.ts", "src/test-shards.test.ts"];
  // Each folder read by whatever reads the tree now: the walkers, and afk-docs.test.ts, which reads every document (AFK-14643).
  const before = Object.fromEntries([...Object.entries(shipped.reads).filter(([k]) => k !== "docs/store/**"), ...FOLDERS.map((f): [string, string[]] => [`docs/store/${f ? `${f}/` : ""}*`, shipped.reads["docs/store/**"]!])]);
  const fallback = readJson<Fallback>(root, "scripts/suite-select/fallback.json");
  const edges = readJson<Edges>(root, "scripts/suite-select/edges.json");
  const empty = { load: new Map(), run: new Map() };
  const picked = (changed: string[], reads: Record<string, string[]>) => select({ changed, tests: shipped.tests, readings: empty, reads: { reads, untraced: shipped.untraced }, edges, fallback, exists: () => true, isModule });

  it.each(FOLDERS)("selects the same files for a change in docs/store/%s as c3189ad's map did", (folder) => {
    const changed = [`docs/store/${folder ? `${folder}/` : ""}a-document.md`];
    expect(picked(changed, shipped.reads)).toEqual(picked(changed, before));
    expect(picked(changed, shipped.reads).files).toEqual(expect.arrayContaining(walkers));
  });
});
