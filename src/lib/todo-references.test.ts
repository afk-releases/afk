import { describe, expect, it } from "vitest";
import { createLanding, updateLanding } from "@/lib/store/bound/landings";
import { createProduct } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { recordTurnSpend } from "@/lib/store/bound/spend";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { referencesFor } from "@/lib/todo-references";

/* AFK-318: a session row in the todo pane's Work section says what it cost. */
describe("referencesFor — session rows", () => {
  it("carry what the session's turns cost, and none where nothing was recorded", async () => {
    const product = await createProduct("Trail");
    const todo = await createTodo(product.id, "Worked on", BY_HUMAN);
    const paid = await createSession("todo", todo.id, "Design", "design");
    const free = await createSession("todo", todo.id, "Do", "do");
    const r = await appendSessionEvent(paid.id, "sdk", { type: "result", total_cost_usd: 43.16 });
    await recordTurnSpend({
      accountId: "default",
      sessionId: paid.id,
      eventSeq: r.seq,
      at: new Date().toISOString(),
      cumUsd: 43.16,
      cliProcess: "/tmp/cc-socks/9.sock",
    });

    const rows = (await referencesFor(todo)).work.filter((row) => row.kind === "session");
    expect(rows.find((row) => row.id === `session:${paid.id}`)?.spendUsd).toBeCloseTo(43.16);
    expect(rows.find((row) => row.id === `session:${free.id}`)?.spendUsd).toBeUndefined();
  });
});

/* AFK-4952: a todo's landings in its Work section, each opening its landing's page. */
describe("referencesFor — landing rows", () => {
  it("lists every landing of the todo's ref on its product, in each end's words", async () => {
    const product = await createProduct(`Landings ${Math.random()}`);
    const todo = await createTodo(product.id, "Landed", BY_HUMAN);
    const l = (branch: string) => createLanding({ productId: product.id, repoName: "afk", sessionId: null, ref: todo.ref, branch, headSha: "a".repeat(40) });
    const landed = await l("one");
    await updateLanding(landed.id, { state: "running" });
    await updateLanding(landed.id, { state: "landed", landedSha: "9fc4e07".padEnd(40, "0") });
    const failed = await l("two");
    await updateLanding(failed.id, { state: "running" });
    await updateLanding(failed.id, { state: "held" });
    const queued = await l("three");
    // A reader that doesn't ask, such as a tab on the release before, gets none.
    expect((await referencesFor(todo)).work.filter((row) => row.kind === "landing")).toEqual([]);
    const rows = (await referencesFor(todo, { landings: true })).work.filter((row) => row.kind === "landing");
    expect(rows.find((r) => r.id === `landing:${landed.id}`)).toMatchObject({ title: "Landing on afk as 9fc4e07 · 1 min", landingState: "landed", momentWord: null, href: `/landings/${landed.id}` });
    expect(rows.find((r) => r.id === `landing:${failed.id}`)).toMatchObject({ title: "Landing on afk · 1 min", landingState: "failed" });
    expect(rows.find((r) => r.id === `landing:${queued.id}`)).toMatchObject({ title: "Landing on afk", landingState: "queued", momentWord: "asked", at: queued.askedAt });
  });

  it("lists a pull request's pushes as one row, its newest, open on GitHub, with no time of its own (AFK-10415)", async () => {
    const product = await createProduct(`Pull landings ${Math.random()}`);
    const todo = await createTodo(product.id, "Through a pull request", BY_HUMAN);
    const l = () => createLanding({ productId: product.id, repoName: "afk", sessionId: null, ref: todo.ref, branch: "vat", headSha: "a".repeat(40) });
    const pr = (push: number) => ({ pullRequest: { number: 57, url: "u", branch: `s/${todo.ref}/vat`, head: "h", base: "b", commits: [], pushedAt: new Date().toISOString(), method: "rebase", push } });
    const first = await l();
    await updateLanding(first.id, { state: "running" });
    await updateLanding(first.id, { state: "failed", result: pr(1) });
    const second = await l();
    await updateLanding(second.id, { state: "running" });
    await updateLanding(second.id, { state: "in_review", result: pr(2) });
    const rows = (await referencesFor(todo, { landings: true })).work.filter((row) => row.kind === "landing");
    expect(rows).toEqual([expect.objectContaining({ id: `landing:${second.id}`, title: "Landing on afk · pull request #57", landingState: "open on GitHub" })]);
  });
});
