/**
 * The guards that read every file's syntax, in one module context, so the
 * tree is walked and each file parsed once between them (AFK-12880,
 * `tree-walk.guard.ts`). Each guard's cases are in its own `.guard.ts`.
 * module-state.test.ts keeps its own parse: it holds every server module's
 * tree for its reads across modules, which a shared walk would hold with
 * parent nodes too.
 */
import { describe, expect, it, vi } from "vitest";
import "./async-surface.guard";
import "./computed-loads.guard";
import "./console-calls.guard";
import "./dates-locale.guard";
import "./esbuild-calls.guard";
import "./guard-files.guard";
import "./screen-its.guard";
import "./thread-hold.guard";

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
