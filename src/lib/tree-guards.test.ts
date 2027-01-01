/**
 * The guards that read every file's syntax, in one module context, so the
 * tree is walked and each file parsed once between them (AFK-12880,
 * `tree-walk.guard.ts`). Each guard's cases are in its own `.guard.ts`.
 * module-state.test.ts keeps its own parse: it holds every server module's
 * tree for its reads across modules, which a shared walk would hold with
 * parent nodes too.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import "./async-surface.guard";
import "./computed-loads.guard";
import "./console-calls.guard";
import "./dates-locale.guard";
import "./esbuild-calls.guard";
import "./guard-files.guard";
import "./screen-its.guard";
import "./thread-hold.guard";
import { walkTree } from "./tree-walk.guard";

/**
 * The walk runs here, outside every case, so no case pays for the guards'
 * parse under the 15 s testTimeout (AFK-15324). A read that stops it fails
 * the file in this hook, naming the error, and vitest runs none of the cases.
 *
 * The limit: on 2 CPUs beside a cold typecheck, route-budgets.test.ts and 8
 * busy loops the walk took about 78 s, and a Verify's pod read 52.9 s
 * (AFK-15279), both past the 30 s hookTimeout.
 */
beforeAll(walkTree, 120_000);

describe("the shared walk (AFK-12880)", () => {
  it("throws at every later ask once a guard's read stops it, so no guard passes on part of its files", async () => {
    vi.resetModules();
    const { onTree, walkTree } = await import("./tree-walk.guard");
    const read: string[] = [];
    onTree({ files: () => [__filename], read: (file) => read.push(file) });
    onTree({ files: () => [__filename], read: () => { throw new Error("a guard's read failed"); } });
    expect(() => walkTree()).toThrow("a guard's read failed");
    expect(() => walkTree()).toThrow("a guard's read failed");
    expect(read).toEqual([__filename]);
  });
});
