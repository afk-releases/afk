import { describe, expect, it } from "vitest";
import { createLanding, finishCheckRun, markCheckSelection, recordTestFileTimes, startCheckRun } from "@/lib/store/bound/landings";
import { newestWholeTimes } from "@/lib/store/bound/line-speed";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";

/**
 * The file times the suite reach gate weighs reach by (AFK-14849): a
 * check's newest complete whole run, every shard of it joined, never a
 * landing's selection, a failed run or another check's.
 */

const fresh = async () => createProduct(`Reach ${Math.random().toString(36).slice(2)}`);

/** A landing's run of `name`, timed with `files`, ended `state` at `at`; `shard` one of several, `selected` a run of a selection. */
async function timedRun(product: { id: string }, at: string, files: Record<string, number>, o: { name?: string; state?: "passed" | "failed"; shard?: { index: number; count: number }; selected?: number; landing?: string } = {}) {
  const landingId = o.landing ?? (await landingOf(product.id));
  const run = await startCheckRun({ productId: product.id, repoName: "app", landingId, name: o.name ?? "suite", trigger: "land", sha: "abc", shard: o.shard ?? null });
  if (o.selected !== undefined) await markCheckSelection(run.id, { selected: o.selected, of: 10 });
  await recordTestFileTimes(run.id, Object.entries(files).map(([file, ms]) => ({ file, ms })), 1, true);
  await finishCheckRun(run.id, o.state ?? "passed", "", null, at);
  return landingId;
}

async function landingOf(productId: string): Promise<string> {
  const todo = await createTodo(productId, "Land it", BY_HUMAN);
  const session = await createSession("todo", todo.id, "a Do", "do");
  return (await createLanding({ productId, repoName: "app", sessionId: session.id, ref: todo.ref, branch: "x", headSha: "abc" })).id;
}

const sorted = (t: Awaited<ReturnType<typeof newestWholeTimes>>) => t && [...t.files].sort(([a], [b]) => (a < b ? -1 : 1));

describe("a check's newest whole run's file times (AFK-14849)", () => {
  it("reads the newest passing whole run, passing over a newer selection, a newer failure and another check", async () => {
    const product = await fresh();
    await timedRun(product, "2026-12-20T10:00:00Z", { "a.test.ts": 1 });
    await timedRun(product, "2026-12-21T10:00:00Z", { "a.test.ts": 2, "b.test.ts": 3 });
    await timedRun(product, "2026-12-22T10:00:00Z", { "a.test.ts": 9 }, { selected: 1 });
    await timedRun(product, "2026-12-22T11:00:00Z", { "a.test.ts": 8 }, { state: "failed" });
    await timedRun(product, "2026-12-22T12:00:00Z", { "a.test.ts": 7 }, { name: "e2e" });
    const times = await newestWholeTimes(product.id, "app", "suite");
    expect(sorted(times)).toEqual([
      ["a.test.ts", 2],
      ["b.test.ts", 3],
    ]);
    expect(times?.endedAt).toBe("2026-12-21T10:00:00.000Z");
  });

  it("joins every shard of a sharded run, and passes over a run missing a shard", async () => {
    const product = await fresh();
    const whole = await timedRun(product, "2026-12-21T10:00:00Z", { "a.test.ts": 1 }, { shard: { index: 1, count: 2 } });
    await timedRun(product, "2026-12-21T10:05:00Z", { "b.test.ts": 2 }, { shard: { index: 2, count: 2 }, landing: whole });
    await timedRun(product, "2026-12-22T10:00:00Z", { "c.test.ts": 3 }, { shard: { index: 1, count: 2 } });
    expect(sorted(await newestWholeTimes(product.id, "app", "suite"))).toEqual([
      ["a.test.ts", 1],
      ["b.test.ts", 2],
    ]);
  });

  it("reads none where no whole run was timed", async () => {
    const product = await fresh();
    await timedRun(product, "2026-12-22T10:00:00Z", { "a.test.ts": 9 }, { selected: 1 });
    expect(await newestWholeTimes(product.id, "app", "suite")).toBeNull();
  });
});
