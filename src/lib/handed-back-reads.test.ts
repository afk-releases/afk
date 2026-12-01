import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ownedBy } from "./hand-back";
import { judgedPath, ownedRoots, readsRefusal, underRoots, watchReads } from "./handed-back-reads";

// `copies`'s globs as .afk/checks.yaml declares them.
const COPIES = ["plugin/afk/evals", "!plugin/afk/evals/**/graders/**", "!plugin/afk/evals/**/results/**", "plugin/afk/evals-by-command", "!plugin/afk/evals-by-command/**/results/**", "src/lib/tools/tool-inputs.baseline.json"];

describe("the roots a read is kept under", () => {
  it("are each glob's literal directory, and leave the `!` globs to the matcher", () => {
    expect(ownedRoots(COPIES)).toEqual(["plugin/afk/evals", "plugin/afk/evals-by-command", "src/lib/tools/tool-inputs.baseline.json"]);
    expect(ownedRoots(["gen/**/*.json", "./out/", "*.lock"])).toEqual(["gen", "out", ""]);
  });

  it("take a read inside the repo under a root, by path, URL or Buffer, and nothing else", () => {
    const roots = ownedRoots(COPIES);
    expect(underRoots("/r", roots, "/r/plugin/afk/evals/x/case.yaml")).toBe("plugin/afk/evals/x/case.yaml");
    expect(underRoots("/r", roots, new URL("file:///r/plugin/afk/evals-by-command/a.json"))).toBe("plugin/afk/evals-by-command/a.json");
    expect(underRoots("/r", roots, Buffer.from("/r/src/lib/tools/tool-inputs.baseline.json"))).toBe("src/lib/tools/tool-inputs.baseline.json");
    expect(underRoots("/r", roots, "/r/plugin/afk/evalsx/a")).toBeNull();
    expect(underRoots("/r", roots, "/elsewhere/plugin/afk/evals/a")).toBeNull();
    expect(underRoots("/r", roots, 7)).toBeNull();
  });

  it("judge a copy of a directory by a path inside it, so a copy of graders is no read of what is handed back", () => {
    const owned = ownedBy(COPIES);
    expect(owned(judgedPath("plugin/afk/evals/mocks/harness", true))).toBe(true);
    expect(owned(judgedPath("plugin/afk/evals/land/graders", true))).toBe(false);
    expect(owned(judgedPath("plugin/afk/evals/land/graders/rubric.md", false))).toBe(false);
    expect(owned(judgedPath("plugin/afk/evals/mocks/harness/_tools.json", false))).toBe(true);
    expect(readsRefusal([judgedPath("plugin/afk/evals/mocks/harness", true), "plugin/afk/evals/a.json"])).toContain(": plugin/afk/evals/mocks/harness, plugin/afk/evals/a.json");
  });
});

describe("the watch on node:fs", () => {
  let root: string;
  let stop: () => void;
  let seen: string[];

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "afk-8151-"));
    mkdirSync(path.join(root, "gen/sub"), { recursive: true });
    writeFileSync(path.join(root, "gen/sub/a.json"), "{}");
    writeFileSync(path.join(root, "kept.txt"), "x");
    seen = [];
    stop = watchReads(root, ["gen"], (rel) => seen.push(rel));
  });

  afterEach(() => {
    stop();
    rmSync(root, { recursive: true, force: true });
  });

  it("sees a named import's sync, promise and callback reads and copies under the roots", async () => {
    const a = path.join(root, "gen/sub/a.json");
    const sees = async (read: () => unknown, judged: string) => {
      seen = [];
      await read();
      expect(seen).toContain(judged);
    };
    await sees(() => readFileSync(a), "gen/sub/a.json");
    await sees(() => readFile(a), "gen/sub/a.json");
    await sees(() => new Promise((done) => fs.readFile(a, done)), "gen/sub/a.json");
    await sees(() => fs.closeSync(fs.openSync(a, "r")), "gen/sub/a.json");
    await sees(() => fs.cpSync(path.join(root, "gen"), path.join(root, "copy"), { recursive: true }), "gen/_");
    seen = [];
    readFileSync(path.join(root, "kept.txt"));
    expect(seen).toEqual([]);
  });

  it("leaves a listing and a write alone, and puts node:fs back when stopped", () => {
    readdirSync(path.join(root, "gen/sub"));
    fs.closeSync(fs.openSync(path.join(root, "gen/b.json"), "w"));
    writeFileSync(path.join(root, "gen/c.json"), "{}");
    expect(seen).toEqual([]);
    stop();
    readFileSync(path.join(root, "gen/sub/a.json"));
    expect(seen).toEqual([]);
  });
});
