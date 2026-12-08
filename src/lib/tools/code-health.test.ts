import { describe, expect, it } from "vitest";
import type { Product, ProductRepo } from "../domain/products";
import type { Findings } from "../code-health/findings";
import { READING_NAMES } from "../code-health/record";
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

/** Thursday 10 Dec 2026 at noon in London, so last week runs from Monday 30 Nov to Monday 7 Dec. */
const NOW = new Date("2026-12-10T12:00:00Z");
const QUIET: Omit<CodeHealthToolDeps, "product" | "read"> = { landed: async () => [], target: async () => null, landings: async () => new Map(), now: () => NOW };

function tool(repos: string[], read: CodeHealthToolDeps["read"], over: Partial<CodeHealthToolDeps> = {}) {
  return codeHealthTools("p", { product: async () => product(repos), read, ...QUIET, ...over })[0] as unknown as { run(args: object): Promise<string> };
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
      "Landed in the week of Mon 30 Nov 2026, across Fixture's repos: no new or changed function landed, so there is no share to read.",
      "Hotspots: 0 of the 2 files with a finding changed in the 28 days before this reading.",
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

/** What a reading of main adds for the codebase pass's Code health look (AFK-10371): last week's landed share, and the hotspots. */
describe("read_code_health's figures at main", () => {
  const reading = async () => ({
    head: "abcdef0123",
    base: null,
    findings: findings({
      read: { files: 3, functions: 30, newOrChanged: 0, alreadyPast: 0 },
      functions: [
        { path: "src/hot.ts", line: 1, name: "a", isNew: false, figures: [{ key: "complexity" as const, before: null, after: 12, limit: 8 }] },
        { path: "src/hot.ts", line: 9, name: "b", isNew: false, figures: [{ key: "lines" as const, before: null, after: 90, limit: 69 }] },
        { path: "src/warm.ts", line: 1, name: "c", isNew: false, figures: [{ key: "nesting" as const, before: null, after: 5, limit: 3 }] },
        { path: "lib/cold.ts", line: 1, name: "d", isNew: false, figures: [{ key: "nesting" as const, before: null, after: 5, limit: 3 }] },
      ],
      files: [{ path: "src/warm.ts", isNew: false, figures: [{ key: "averageComplexity" as const, before: null, after: 4.6, limit: 3.9 }] }],
    }),
  });
  const landed = (productId: string, counts: Record<string, number> | null) => ({ productId, at: "2026-12-02T10:00:00.000Z", counts });
  const counts = (newOrChanged: number, smelly: number, explained = 0) => ({ [READING_NAMES.newOrChanged]: newOrChanged, [READING_NAMES.smelly]: smelly, [READING_NAMES.explained]: explained });
  const lines = async (over: Partial<CodeHealthToolDeps>, args: object = {}) => (await tool(["fixture"], reading, over).run(args)).split("\n");

  it("sums last week's landed functions on this product alone, as Metrics bounds the week, beside the accepted register's target", async () => {
    const asked: [string, string][] = [];
    const got = await lines({
      landed: async (from, to) => {
        asked.push([from, to]);
        return [landed("p", counts(500, 6, 2)), landed("p", counts(100, 2)), landed("p", null), landed("other", counts(900, 400))];
      },
      target: async (id) => (id === "p" ? 0.98 : null),
    });
    expect(asked).toEqual([["2026-11-30T00:00:00.000Z", "2026-12-07T00:00:00.000Z"]]);
    expect(got[1]).toBe(
      "Landed in the week of Mon 30 Nov 2026, across Fixture's repos: 600 new or changed functions, 8 with a Code health smell (2 of them explained): 98.7% without one, against the Quality register's target of 98%. 1 landing's run kept no reading, and count nowhere.",
    );
  });

  it("says where the register gives no accepted target, and where no function landed", async () => {
    expect((await lines({ landed: async () => [landed("p", counts(40, 1))] }))[1]).toBe(
      "Landed in the week of Mon 30 Nov 2026, across Fixture's repos: 40 new or changed functions, 1 with a Code health smell: 97.5% without one, and the Quality register has no accepted Code health target.",
    );
    expect((await lines({ landed: async () => [landed("p", counts(0, 0)), landed("p", null), landed("p", null)] }))[1]).toBe(
      "Landed in the week of Mon 30 Nov 2026, across Fixture's repos: no new or changed function landed, so there is no share to read. 2 landings' runs kept no reading, and count nowhere.",
    );
  });

  it("ranks the hotspots by findings times landings, under the files with a finding that changed, and narrows them to a path", async () => {
    const landings = async () => new Map([["src/hot.ts", 2], ["src/warm.ts", 3], ["lib/cold.ts", 1], ["src/clean.ts", 9]]);
    expect((await lines({ landings })).slice(2, 6)).toEqual([
      "Hotspots: 3 of the 3 files with a finding changed in the 28 days before this reading, the first 3 listed by findings times landings.",
      "`src/warm.ts`: 1 function past a limit, average complexity 4.6 (limit 3.9); 3 landings, scoring 6",
      "`src/hot.ts`: 2 functions past a limit; 2 landings, scoring 4",
      "`lib/cold.ts`: 1 function past a limit; 1 landing, scoring 1",
    ]);
    expect((await lines({ landings }, { path: "src/" })).slice(2, 5)).toEqual([
      "Hotspots: 2 of the 2 files with a finding changed in the 28 days before this reading, the first 2 listed by findings times landings.",
      "`src/warm.ts`: 1 function past a limit, average complexity 4.6 (limit 3.9); 3 landings, scoring 6",
      "`src/hot.ts`: 2 functions past a limit; 2 landings, scoring 4",
    ]);
  });

  it("lists no more than ten hotspots", async () => {
    const many = async () => ({
      head: "abcdef0123",
      base: null,
      findings: findings({ functions: Array.from({ length: 12 }, (_, i) => ({ path: `src/f${i}.ts`, line: 1, name: "f", isNew: false, figures: [{ key: "lines" as const, before: null, after: 90, limit: 69 }] })) }),
    });
    const got = (await tool(["fixture"], many, { landings: async () => new Map(Array.from({ length: 12 }, (_, i) => [`src/f${i}.ts`, i + 1])) }).run({ most: 1 })).split("\n");
    expect(got[2]).toBe("Hotspots: 12 of the 12 files with a finding changed in the 28 days before this reading, the first 10 listed by findings times landings.");
    expect(got.slice(3, 13).map((l) => l.split("`")[1])).toEqual(["src/f11.ts", "src/f10.ts", "src/f9.ts", "src/f8.ts", "src/f7.ts", "src/f6.ts", "src/f5.ts", "src/f4.ts", "src/f3.ts", "src/f2.ts"]);
    expect(got[13]).toMatch(/^`src\/f\d+\.ts:1` `f`: 90 lines/);
  });

  it("words each part unread with why where it can't be read, and keeps the reading", async () => {
    const got = await lines({
      landed: async () => {
        throw new Error("the store didn't answer");
      },
      landings: async () => ({ failed: "git log over the last 28 days exited 128: fatal: bad object" }),
    });
    expect(got.slice(0, 3)).toEqual([
      expect.stringMatching(/^`fixture` at main abcdef0, read whole/),
      "Landed in the week of Mon 30 Nov 2026, across Fixture's repos: unread, since afk couldn't read its landings' records: the store didn't answer",
      "Hotspots: unread, since git log over the last 28 days exited 128: fatal: bad object.",
    ]);
    expect(got.slice(3)).toContain("`src/hot.ts:1` `a`: complexity 12 (limit 8)");
    const thrown = await lines({ target: async () => Promise.reject(new Error("no documents")), landings: async () => Promise.reject(new Error("spawn git ENOENT")) });
    expect(thrown[1]).toBe("Landed in the week of Mon 30 Nov 2026, across Fixture's repos: unread, since afk couldn't read its landings' records: no documents");
    expect(thrown[2]).toBe("Hotspots: unread, since spawn git ENOENT.");
  });

  it("adds neither part to a branch's reading", async () => {
    const asked: string[] = [];
    const got = await tool(["fixture"], reading, { landed: async () => (asked.push("landed"), []), landings: async () => (asked.push("landings"), new Map()) }).run({ branch: "s/AFK-1/x" });
    expect(asked).toEqual([]);
    expect(got).not.toMatch(/Landed in|Hotspots/);
  });
});
