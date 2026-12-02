import { describe, expect, it } from "vitest";
import type { Recorded } from "../../src/lib/read-recorder.mts";
import { breachesOf, heldFor, listingHeld, refusal } from "./enforce.mts";
import { readJson } from "./graph.mts";
import type { Edges, Fallback, ReadMap } from "./select.mts";

const FILE = "src/a.test.ts";
const record = (over: Partial<Recorded>): Recorded => ({ file: FILE, pid: 1, child: false, reads: [], lists: [], modules: [], evaluated: [], untraced: [], ...over });
const MAP: ReadMap = {
  reads: { "k8s/x.yaml": [FILE], "deploy/**": [FILE], "public/*": [FILE], "plugin/y.mjs": ["src/b.test.ts"] },
  untraced: { [FILE]: ["deploy", "scripts"], "src/b.test.ts": [] },
};
const FALLBACK: Fallback = { setup: [], paths: [{ glob: "src/lib/store/pg-migrations/**", why: "the migrations" }] };
const breaches = (records: Recorded[], file = FILE) => breachesOf(records, file, { map: MAP, fallback: FALLBACK });

describe("the read map held in a test file's run (AFK-11886, criterion 6)", () => {
  it("passes reads the map lists for the file, by path, listing or tree, a fall-back path, and the file itself and its snapshots", () => {
    const own = record({ reads: ["k8s/x.yaml", "deploy/hub/values.yaml", "public/icon.png", "src/lib/store/pg-migrations/1.sql", FILE, "src/__snapshots__/a.test.ts.snap", "src/lib/read-recorder.mts"], lists: ["deploy/hub/*", "deploy/**", "public/*", "src/lib/store/pg-migrations/*"] });
    expect(breaches([own])).toEqual([]);
    expect(breaches([record({ reads: ["src/lib/store/pg-migrations"], lists: ["src/lib/store/pg-migrations/*"] })])).toEqual([]);
    expect(breachesOf([record({ reads: ["src/thread.mjs"] })], FILE, { map: MAP, fallback: FALLBACK, loads: ["src/thread.mjs"] })).toEqual([]);
  });

  it("fails a read, stat or listing the map doesn't list for the file, in its own process or a node child's", () => {
    expect(breaches([record({ reads: ["plugin/y.mjs"] })])).toEqual(["reads plugin/y.mjs, which the read map doesn't list for it"]);
    expect(breaches([record({ child: true, modules: ["scripts/z.mjs"] })])).toEqual(["reads scripts/z.mjs, which the read map doesn't list for it"]);
    expect(breaches([record({ lists: ["public/**", "k8s/*"] })])).toEqual(["lists k8s/*, which the read map doesn't list for it", "lists public/**, which the read map doesn't list for it"]);
  });

  it("fails an untraced child the map records none of for the file", () => {
    const git = { command: "git", cwd: null, paths: [], scriptDirs: [] };
    expect(breaches([record({ file: "src/c.test.ts", untraced: [git] })], "src/c.test.ts")).toEqual(["starts `git`, an untraced child the read map records none of for it"]);
    expect(breaches([record({ file: "src/b.test.ts", untraced: [git] })], "src/b.test.ts")).toEqual([]);
  });

  it("fails a child naming a path, a script naming a directory, or a working directory in the repo, outside its recorded roots", () => {
    const sh = { command: "sh", cwd: "scripts", paths: ["scripts/run.sh", "deploy/hub"], scriptDirs: ["deploy/cell"] };
    expect(breaches([record({ untraced: [sh] })])).toEqual([]);
    expect(breaches([record({ untraced: [{ ...sh, paths: ["k8s/x.yaml"] }] })])).toEqual(["starts `sh` naming k8s/x.yaml, outside its untraced children's recorded roots"]);
    expect(breaches([record({ untraced: [{ ...sh, scriptDirs: ["images/hub"] }] })])).toEqual(["starts `sh` on a script naming images/hub, outside its untraced children's recorded roots"]);
    expect(breaches([record({ untraced: [{ ...sh, cwd: "" }] })])).toEqual(["starts `sh` in the repo's root, outside its untraced children's recorded roots"]);
    expect(breaches([record({ untraced: [{ ...sh, cwd: null }] })])).toEqual([]);
  });

  it("reads a recorded listing as held by the same listing or a tree at or above it", () => {
    expect(listingHeld("a/*", "a/*")).toBe(true);
    expect(listingHeld("a/*", "a/**")).toBe(false);
    expect(listingHeld("a/**", "a/b/*")).toBe(true);
    expect(listingHeld("a/**", "a/**")).toBe(true);
    expect(listingHeld("**", "x/*")).toBe(true);
    expect(listingHeld("ab/**", "a/*")).toBe(false);
  });

  it("reads what the map holds for one file, and words the refusal with the command that adds to the map", () => {
    expect(heldFor(MAP, "src/b.test.ts")).toEqual({ keys: ["plugin/y.mjs"], roots: [] });
    expect(heldFor(MAP, "src/none.test.ts")).toEqual({ keys: [], roots: null });
    expect(refusal(FILE, ["reads x"])).toMatch(/^src\/a\.test\.ts breaks the suite's read map .*\n- it reads x\nRecord it again .*build-map\.mts --merge/);
  });
});

describe("the shipped read map and a folder the docs export adds (AFK-12743)", () => {
  const root = new URL("../..", import.meta.url).pathname;
  const map = readJson<ReadMap>(root, "scripts/suite-select/reads.json");
  const fallback = readJson<Fallback>(root, "scripts/suite-select/fallback.json");
  const edges = readJson<Edges>(root, "scripts/suite-select/edges.json");
  const walkers = ["scripts/check-reach.test.ts", "src/test-shards.test.ts"];
  const shipped = (file: string, over: Partial<Recorded>) => breachesOf([record({ file, ...over })], file, { map, fallback, loads: edges.tests[file] ?? [] });

  it.each(walkers)("passes %s walking a new folder, and one nested in it, under docs/store", (file) => {
    const walk = { lists: ["docs/store/*", "docs/store/brand-new/*", "docs/store/brand-new/nested/*"], reads: ["docs/store/brand-new", "docs/store/brand-new/nested", "docs/store/brand-new/a-document.md"] };
    expect(shipped(file, walk)).toEqual([]);
  });

  it.each(walkers)("still fails %s on a new path outside docs/store", (file) => {
    expect(shipped(file, { lists: ["docs/storefront/*", "docs/brand-new/*"], reads: ["docs/brand-new/a.md"] })).toEqual([
      "lists docs/brand-new/*, which the read map doesn't list for it",
      "lists docs/storefront/*, which the read map doesn't list for it",
      "reads docs/brand-new/a.md, which the read map doesn't list for it",
    ]);
  });
});
