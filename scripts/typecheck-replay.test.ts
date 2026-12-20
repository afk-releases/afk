import { describe, expect, it } from "vitest";
import { basesOf, differs, errorsOf, programsOf } from "./typecheck-replay.mjs";

/**
 * scripts/typecheck-replay.mjs, the replay that judges whether `types` may
 * start from build info kept across landings (AFK-13247): its reading of
 * each run, and of where each landing starts. Whether a checker passes the
 * replay is the replay's own run to show, at afk's size.
 */

const run = (config: string, ok: boolean, errors: string[] = []) => ({ config, ok, errors, ms: 1 });

describe("scripts/typecheck-replay.mjs (AFK-13247)", () => {
  it("reads the app's programs from a commit's own typecheck script", () => {
    const source = 'export const PROGRAMS = {\n  app: ["tsconfig.lib.json", "tsconfig.src.json"],\n  mac: ["mac-agent/tsconfig.json"],\n};';
    expect(programsOf(source)).toEqual(["tsconfig.lib.json", "tsconfig.src.json"]);
    expect(() => programsOf("export const PROGRAMS = {};")).toThrow(/names no app programs/);
  });

  it("keeps a run's errors alone, sorted, and none of its other lines", () => {
    const out = "b.ts(2,1): error TS2741: Property 'x' is missing.\nFiles: 12\na.ts(1,7): error TS2322: Type 'string' is not assignable.\n  a.ts(1,7): the related line\n";
    expect(errorsOf(out)).toEqual(["a.ts(1,7): error TS2322: Type 'string' is not assignable.", "b.ts(2,1): error TS2741: Property 'x' is missing."]);
  });

  it("calls a case the same only where every program's verdict and errors are", () => {
    const cold = [run("a.json", true), run("b.json", false, ["b.ts(1,1): error TS2741: x"])];
    expect(differs([run("a.json", true), run("b.json", false, ["b.ts(1,1): error TS2741: x"])], cold)).toBe(false);
    expect(differs([run("a.json", true), run("b.json", true)], cold)).toBe(true);
    expect(differs([run("a.json", true), run("b.json", false, ["b.ts(1,1): error TS2322: y"])], cold)).toBe(true);
    expect(differs([run("a.json", true)], cold)).toBe(true);
    expect(differs([run("b.json", true), run("a.json", false, ["b.ts(1,1): error TS2741: x"])], cold)).toBe(true);
  });

  it("starts each landing at the parent of the first of its commits, by their Afk-Todo trailer", () => {
    const commits = [
      { sha: "a", parent: "z", todo: "AFK-1" },
      { sha: "b", parent: "a", todo: null },
      { sha: "c", parent: "b", todo: "AFK-2" },
      { sha: "d", parent: "c", todo: "AFK-2" },
      { sha: "e", parent: "d", todo: "AFK-3" },
      { sha: "f", parent: "e", todo: "AFK-2" },
    ];
    expect(basesOf(commits, ["a", "d", "e", "f"])).toEqual([
      { head: "a", base: "z" },
      { head: "d", base: "b" },
      { head: "e", base: "d" },
      { head: "f", base: "e" },
    ]);
    expect(() => basesOf(commits, ["x"])).toThrow(/not on the log/);
  });
});
