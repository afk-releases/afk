import { describe, expect, it } from "vitest";
import type { Recorded } from "../../src/lib/read-recorder.mts";
import { COLLAPSE, compacted, edgesOf, mergedMaps, readMapOf, rootsOf, SETUP_EDGES, testsOfReport, TREES, withoutFiles } from "./build-map.mts";

const record = (over: Partial<Recorded>): Recorded => ({ file: "src/a.test.ts", pid: 1, child: false, reads: [], lists: [], modules: [], evaluated: [], untraced: [], ...over });
const dirs = new Set(["deploy", "deploy/hub", "k8s"]);
const isDir = (p: string) => dirs.has(p);

describe("the read map from a run's records", () => {
  it("maps each path read, listed or loaded by a node child to the test files that did, for the files the run ran", () => {
    const records = [
      record({ reads: ["k8s/a.yaml", "public/x.png"], lists: ["deploy/*"] }),
      record({ file: "src/b.test.ts", child: true, reads: ["k8s/a.yaml"], modules: ["scripts/run.mjs", "src/lib/read-recorder.mts"] }),
      record({ file: "src/b.test.ts", modules: ["src/vite-left.mjs"] }),
      record({ file: "elsewhere/nested.test.ts", reads: ["k8s/a.yaml"] }),
    ];
    expect(readMapOf(records, new Set(["src/a.test.ts", "src/b.test.ts"]), isDir)).toEqual({
      reads: { "deploy/*": ["src/a.test.ts"], "k8s/a.yaml": ["src/a.test.ts", "src/b.test.ts"], "public/x.png": ["src/a.test.ts"], "scripts/run.mjs": ["src/b.test.ts"] },
      untraced: {},
    });
  });

  it("gives an untraced child's test file the child's roots, and keeps one whose child names nothing", () => {
    const records = [
      record({ untraced: [{ command: "sh", cwd: "", paths: ["scripts/run.sh", "deploy/hub"], scriptDirs: ["k8s"] }] }),
      record({ file: "src/b.test.ts", untraced: [{ command: "git", cwd: null, paths: [], scriptDirs: [] }] }),
    ];
    expect(readMapOf(records, new Set(["src/a.test.ts", "src/b.test.ts"]), isDir, (p) => (p === "scripts/run.sh" ? ["images/hub"] : []))).toEqual({
      reads: {},
      untraced: { "src/a.test.ts": ["", "deploy/hub", "images/hub", "k8s", "scripts"], "src/b.test.ts": [] },
    });
  });

  it("takes a path on a command line as its directory, a directory as itself, and the root as the whole repo", () => {
    expect(rootsOf({ command: "git", cwd: null, paths: ["", "deploy", "top.json"], scriptDirs: [] }, isDir)).toEqual(["", "deploy"]);
  });

  it("takes a child's working directory in the repo as one of its roots (AFK-11886)", () => {
    expect(rootsOf({ command: "helm", cwd: "deploy/hub", paths: [], scriptDirs: [] }, isDir)).toEqual(["deploy/hub"]);
    expect(rootsOf({ command: "git", cwd: "", paths: [], scriptDirs: [] }, isDir)).toEqual([""]);
  });

  it("merges a file's fresh entries into the map, taking nothing away (AFK-11886)", () => {
    const was = { reads: { "k8s/a.yaml": ["src/a.test.ts"] }, untraced: { "src/a.test.ts": ["deploy"] } };
    const fresh = { reads: { "k8s/a.yaml": ["src/b.test.ts"], "public/x.png": ["src/b.test.ts"] }, untraced: { "src/a.test.ts": ["k8s"], "src/b.test.ts": [] } };
    expect(mergedMaps(was, fresh)).toEqual({
      reads: { "k8s/a.yaml": ["src/a.test.ts", "src/b.test.ts"], "public/x.png": ["src/b.test.ts"] },
      untraced: { "src/a.test.ts": ["deploy", "k8s"], "src/b.test.ts": [] },
    });
  });

  it("replaces a re-recorded file's entries, so a read or a root it lost leaves the map and every other file's stay (AFK-12764)", () => {
    const was = { reads: { "k8s/a.yaml": ["src/a.test.ts", "src/b.test.ts"], "deploy/x.sh": ["src/a.test.ts"] }, untraced: { "src/a.test.ts": [""], "src/b.test.ts": [""] } };
    const fresh = { reads: { "k8s/a.yaml": ["src/a.test.ts"] }, untraced: { "src/a.test.ts": [] } };
    expect(mergedMaps(withoutFiles(was, new Set(["src/a.test.ts"])), fresh)).toEqual({
      reads: { "k8s/a.yaml": ["src/a.test.ts", "src/b.test.ts"] },
      untraced: { "src/a.test.ts": [], "src/b.test.ts": [""] },
    });
  });
});

describe("the run-time edges", () => {
  const readings = {
    load: new Map([["src/a.test.ts", ["src/a.ts"]], ["src/a.ts", []], ["src/test-setup.ts", ["src/calendar.ts"]], ["src/calendar.ts", []]]),
    run: new Map([["src/a.test.ts", ["src/a.ts"]], ["src/a.ts", []], ["src/test-setup.ts", ["src/calendar.ts"]], ["src/calendar.ts", []]]),
  };

  it("are the modules a test file's process loaded that neither its graph nor the setup reaches", () => {
    const records = [record({ evaluated: ["src/a.test.ts", "src/a.ts", "src/calendar.ts", "src/test-setup.ts", "src/app/api/x/route.ts", "src/lib/read-recorder.mts"], modules: ["plugin/x.mjs"] }), record({ file: "src/b.test.ts", evaluated: ["src/b.test.ts"] })];
    expect(edgesOf(records, new Set(["src/a.test.ts", "src/b.test.ts"]), readings, { setup: ["src/test-setup.ts"], paths: [] })).toEqual({ tests: { "src/a.test.ts": ["plugin/x.mjs", "src/app/api/x/route.ts"] }, setup: SETUP_EDGES });
  });
});

describe("the test files a run ran", () => {
  it("are its json report's, from the root", () => {
    expect(testsOfReport("/r", { testResults: [{ name: "/r/src/a.test.ts" }, { name: "/r/scripts/b.test.ts" }] })).toEqual(new Set(["src/a.test.ts", "scripts/b.test.ts"]));
  });
});

describe("the map as it is kept", () => {
  it("leaves out a path the fall-back list runs whole, and names a tree a test file reads most of rather than its every file", () => {
    const walked = Object.fromEntries(Array.from({ length: COLLAPSE }, (_, i) => [`src/lib/m${i}.ts`, ["src/walk.test.ts"]]));
    const reads = { ...walked, "src/lib/m0.ts": ["src/walk.test.ts", "src/one.test.ts"], "src/lib/store/pg-migrations/*": ["src/one.test.ts"], "src/lib/store/pg-migrations/1.sql": ["src/one.test.ts"], "k8s/a.yaml": ["src/walk.test.ts"] };
    const fallback = { setup: [], paths: [{ glob: "src/lib/store/pg-migrations/**", why: "the migrations" }] };
    expect(compacted(reads, fallback)).toEqual({ "k8s/a.yaml": ["src/walk.test.ts"], "src/lib/**": ["src/walk.test.ts"], "src/lib/m0.ts": ["src/one.test.ts"] });
  });

  it("keeps a tree's files where a test file reads fewer of them", () => {
    const reads = Object.fromEntries(Array.from({ length: COLLAPSE - 1 }, (_, i) => [`src/lib/m${i}.ts`, ["src/walk.test.ts"]]));
    expect(Object.keys(compacted(reads, { setup: [], paths: [] }))).toHaveLength(COLLAPSE - 1);
  });

  it("keeps every read under docs/store, the listing of docs/store itself included, as the one tree docs/store/** (AFK-12743)", () => {
    expect(TREES).toEqual(["docs/store"]);
    const walker = ["scripts/check-reach.test.ts"];
    const reads = { "docs/store/*": walker, "docs/store/adr/0059/deep/*": walker, "docs/store/adr/x.md": ["src/one.test.ts"], "docs/storefront/*": walker, "docs/*": walker };
    expect(compacted(reads, { setup: [], paths: [] })).toEqual({ "docs/*": walker, "docs/store/**": ["scripts/check-reach.test.ts", "src/one.test.ts"], "docs/storefront/*": walker });
  });

  it("adds no per-folder docs/store key back on a merge (AFK-12743)", () => {
    const was = { reads: { "docs/store/**": ["scripts/check-reach.test.ts"] }, untraced: {} };
    const fresh = { reads: compacted({ "docs/store/new/*": ["scripts/check-reach.test.ts"], "docs/store/new/a.md": ["src/test-shards.test.ts"] }, { setup: [], paths: [] }), untraced: {} };
    expect(mergedMaps(was, fresh).reads).toEqual({ "docs/store/**": ["scripts/check-reach.test.ts", "src/test-shards.test.ts"] });
  });
});
