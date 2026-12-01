import { describe, expect, it } from "vitest";
import type { Product, ProductRepo } from "../domain/products";
import type { Findings } from "../code-health/findings";
import { codeHealthTools, type CodeHealthToolDeps } from "./code-health";

/** `read_code_health` (AFK-10364): who holds it, and its answer in the plan's words. */

describe("read_code_health's seats", () => {
  it("is served to the tech lead with its role on, the codebase pass and explorations, and never to a Do, a Verify or another role", async () => {
    const { productSurface } = await import("@/lib/harness-mcp");
    const { createProduct } = await import("@/lib/store/bound/products");
    const product = await createProduct(`Health ${Math.random().toString(36).slice(2)}`);
    const has = async (seat: { job: import("@/lib/domain/jobs").SessionJob | null; rolesOn: import("@/lib/domain/jobs").RoleJob[]; todoId?: string }) =>
      (await productSurface({ productId: product.id, sessionId: "probe", ...seat })).some((t) => t.name === "read_code_health");
    expect(await has({ job: "tech_lead", rolesOn: ["tech_lead"] })).toBe(true);
    expect(await has({ job: "architecture", rolesOn: [] })).toBe(true);
    expect(await has({ job: "explore", rolesOn: [] })).toBe(true);
    expect(await has({ job: "tech_lead", rolesOn: [] })).toBe(false);
    expect(await has({ job: "do", rolesOn: ["tech_lead"], todoId: "probe-todo" })).toBe(false);
    expect(await has({ job: "verify", rolesOn: ["tech_lead"], todoId: "probe-todo" })).toBe(false);
    expect(await has({ job: "explore", rolesOn: [], todoId: "probe-todo" })).toBe(false);
    expect(await has({ job: "ops_manager", rolesOn: ["ops_manager"] })).toBe(false);
    expect(await has({ job: "ux_manager", rolesOn: ["ux_manager"] })).toBe(false);
  });
});

const findings = (over: Partial<Findings>): Findings => ({ mode: "whole", functions: [], files: [], duplicates: [], read: { files: 0, functions: 0, newOrChanged: 0, alreadyPast: 0 }, unread: [], ...over });
const product = (repos: string[]) => ({ id: "p", name: "Fixture", repos: repos.map((name) => ({ name }) as ProductRepo) }) as unknown as Product;

function tool(repos: string[], read: CodeHealthToolDeps["read"]) {
  return codeHealthTools("p", { product: async () => product(repos), read })[0] as unknown as { run(args: object): Promise<string> };
}

describe("read_code_health's answer", () => {
  it("reads main whole: a head counting what it read, then each file's lines, the files with the most first, capped with what is left", async () => {
    const asked: [string, string | null][] = [];
    const t = tool(["fixture"], async (_, repo, branch) => {
      asked.push([repo.name, branch]);
      return {
        head: "abcdef0123",
        base: null,
        findings: findings({
          read: { files: 120, functions: 900, newOrChanged: 0, alreadyPast: 0 },
          functions: [
            { path: "src/one.ts", line: 3, name: "one", isNew: false, figures: [{ key: "complexity", before: null, after: 12, limit: 8 }] },
            { path: "src/two.ts", line: 5, name: "(anonymous)", isNew: false, figures: [{ key: "lines", before: null, after: 96, limit: 69 }] },
            { path: "src/two.ts", line: 50, name: "two", isNew: false, figures: [{ key: "nesting", before: null, after: 5, limit: 3 }] },
          ],
          unread: [{ path: "scripts/run.sh", why: null }],
        }),
      };
    });
    const answer = await t.run({ most: 2 });
    expect(asked).toEqual([["fixture", null]]);
    expect(answer.split("\n")).toEqual([
      "`fixture` at main abcdef0, read whole: 120 files and 900 functions read; 3 functions past a Code health limit. Duplicated blocks are read only on a change, so none is listed. 1 file not read, listed last.",
      "`src/two.ts:5` an anonymous function: 96 lines (limit 69)",
      "`src/two.ts:50` `two`: nesting 5 (limit 3)",
      "and 2 more",
    ]);
  });

  it("reads a branch against its merge base, with the duplicated blocks it adds, and narrows its lines to a path", async () => {
    const t = tool(["fixture", "other"], async () => ({
      head: "1111111aaa",
      base: "2222222bbb",
      findings: findings({
        mode: "change",
        read: { files: 2, functions: 4, newOrChanged: 0, alreadyPast: 0 },
        functions: [
          { path: "src/a.ts", line: 4, name: "worse", isNew: false, figures: [{ key: "complexity", before: 107, after: 109, limit: 8 }] },
          { path: "lib/b.ts", line: 1, name: "fresh", isNew: true, figures: [{ key: "arguments", before: null, after: 6, limit: 4 }] },
        ],
        duplicates: [{ blocks: [{ path: "src/a.ts", line: 10, endLine: 30 }, { path: "src/a.ts", line: 44, endLine: 64 }], lines: 21 }],
      }),
    }));
    const answer = await t.run({ repo: "fixture", branch: "s/AFK-1/x", path: "src/" });
    expect(answer.split("\n")).toEqual([
      "`fixture` branch `s/AFK-1/x` at 1111111, against its merge base with main, 2222222: 2 changed files and 4 functions read; 2 functions past a Code health limit. 1 duplicated block the branch adds. Lines are of files under `src/` alone.",
      "`src/a.ts:4` `worse`: complexity 107 → 109 (limit 8)",
      "`src/a.ts:10-30` repeats `src/a.ts:44-64`, 21 lines",
    ]);
  });

  it("asks which repo where the product has several, and says why a reading failed", async () => {
    await expect(tool(["a", "b"], async () => ({ failed: "x" })).run({})).rejects.toThrow("read_code_health: Fixture has 2 repos, so name one: a, b");
    await expect(tool(["a"], async () => ({ failed: "the code-health reading timed out before it finished" })).run({})).rejects.toThrow("read_code_health: the code-health reading timed out before it finished");
  });
});
