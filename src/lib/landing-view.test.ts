import { describe, expect, it } from "vitest";
import { checkRunOutput, checkRunsOfLanding, createLanding, finishCheckRun, restartCheckRunClock, startCheckRun, updateLanding, waitCheckRun, waitCheckRunForRoom } from "@/lib/store/bound/landings";
import { createProduct, getProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { landingView } from "./landing-read";
import { checksIn } from "./line-speed";
import * as storeLineSpeed from "@/lib/store/bound/line-speed";
import { scopeOfLanding } from "./scope-of";

/*
 * AFK-4951: one landing's read by its id, whatever its state and whatever
 * became of its Do, and the record its checks keep of their waits and needs.
 */

// Shaped as afk's patterns know them (`redaction.ts`), and no real key.
const AWS = "AKIA" + "QWERTYUIOPASDFGH";

async function world() {
  const product = await createProduct(`Landing view ${Math.random()}`);
  const landing = async (ref: string) => await createLanding({ productId: product.id, repoName: "app", sessionId: null, ref, branch: "b", headSha: "a".repeat(40) });
  const check = async (landingId: string, name: string, needs: string[] = []) => await startCheckRun({ productId: product.id, repoName: "app", landingId, name, trigger: "land", sha: "b", needs });
  return { product, landing, check, productOf: getProduct };
}

describe("a check run's record of its wait and needs", () => {
  it("says it waits for room and since when, and once admitted starts its time there, the wait kept apart", async () => {
    const { landing, check } = await world();
    const l = await landing("NOTODO-1");
    const run = await check(l.id, "suite");
    await waitCheckRunForRoom(run.id, "2026-11-04T10:00:00.000Z");
    expect((await checkRunsOfLanding(l.id))[0]).toMatchObject({ waitsFor: "room", waitingSince: "2026-11-04T10:00:00.000Z", startedAt: run.startedAt });
    await restartCheckRunClock(run.id, "2026-11-04T10:05:00.000Z");
    expect((await checkRunsOfLanding(l.id))[0]).toMatchObject({ waitsFor: null, waitingSince: "2026-11-04T10:00:00.000Z", startedAt: "2026-11-04T10:05:00.000Z" });
  });

  it("says it waits for its needs and since when, and records the names of its needs as its row is made", async () => {
    const { landing, check } = await world();
    const l = await landing("NOTODO-2");
    const e2e = await check(l.id, "e2e", ["build", "deploy"]);
    const lint = await check(l.id, "lint");
    await waitCheckRun(e2e.id, "[afk] waiting for build and deploy");
    const runs = await checkRunsOfLanding(l.id);
    expect(runs.find((r) => r.id === e2e.id)).toMatchObject({ needs: ["build", "deploy"], waitsFor: "needs", waitingSince: expect.any(String) });
    expect(runs.find((r) => r.id === lint.id)).toMatchObject({ needs: [], waitsFor: null, waitingSince: null });
  });

  it("leaves `started_at` and Metrics' check figures as they were: a run's time is from its admission", async () => {
    const { product, check } = await world();
    // Metrics counts a session's landings alone.
    const session = await createSession("product", product.id, "Do", "do");
    const l = await createLanding({ productId: product.id, repoName: "app", sessionId: session.id, ref: "NOTODO-3", branch: "b", headSha: "a".repeat(40) });
    await updateLanding(l.id, { state: "running" });
    const run = await check(l.id, "suite");
    const admitted = new Date(Date.parse(run.startedAt) + 60_000).toISOString();
    await waitCheckRunForRoom(run.id, run.startedAt);
    expect((await checkRunsOfLanding(l.id))[0].startedAt).toBe(run.startedAt);
    await restartCheckRunClock(run.id, admitted);
    await finishCheckRun(run.id, "passed", "ok");
    await updateLanding(l.id, { state: "landed", landedSha: "c".repeat(40) });
    const [ended] = await checkRunsOfLanding(l.id);
    expect(ended.startedAt).toBe(admitted);
    const now = Date.now();
    const [week] = await checksIn(storeLineSpeed, [{ from: new Date(now - 60 * 60_000), to: new Date(now + 60_000) }], { productIds: [product.id], repo: "app" });
    expect(week!.checks.find((c) => c.name === "suite")!.medianMs).toBe(Date.parse(ended.endedAt!) - Date.parse(admitted));
  });
});

describe("a landing's read by its id", () => {
  it("answers for a landing in any state, with no Do and a ref that names no todo", async () => {
    const { landing, productOf } = await world();
    const queued = await landing("afk-docs");
    const view = (await landingView(queued.id, productOf))!;
    expect(view).toMatchObject({ state: "queued", ref: "afk-docs", title: null, branch: "s/afk-docs/b", output: null, queue: { ahead: [] } });
    // An ended landing keeps how it ended (AFK-2273), so each end is a landing of its own.
    for (const state of ["running", "landed", "failed", "conflict", "interrupted", "nothing"] as const) {
      const l = state === "running" ? queued : await landing("afk-docs");
      await updateLanding(l.id, { state });
      expect((await landingView(l.id, productOf))!.state).toBe(state);
    }
    expect(await landingView("no-such-landing", productOf)).toBeNull();
  });

  it("is a landing's product's scope, and none for an id no landing has", async () => {
    const { product, landing } = await world();
    const l = await landing("NOTODO-4");
    expect(await scopeOfLanding(l.id)).toEqual({ kind: "product", id: product.id });
    expect(await scopeOfLanding("no-such-landing")).toBeNull();
  });

  it("names titles only among its own product's todos: another product's todo of the same ref gets none", async () => {
    const mine = await world();
    const other = await world();
    const theirs = await createTodo(other.product.id, "Theirs", BY_HUMAN);
    const ahead = await mine.landing(theirs.ref);
    await updateLanding(ahead.id, { state: "running" });
    const l = await mine.landing(theirs.ref);
    const view = (await landingView(l.id, mine.productOf))!;
    expect(view.title).toBeNull();
    expect(view.queue!.ahead).toEqual([{ id: ahead.id, ref: theirs.ref, title: null, state: "running" }]);
    // Its own product's todo of that ref is named.
    const own = await other.landing(theirs.ref);
    expect((await landingView(own.id, other.productOf))!.title).toBe("Theirs");
  });

  it("gives its steps, the count done, and the running check's output redacted, or the one asked for", async () => {
    const { landing, check, productOf } = await world();
    const l = await landing("NOTODO-5");
    await updateLanding(l.id, { state: "running", step: "checking: types, suite" });
    for (const name of ["secrets", "tests", "dependencies", "long-files", "shape", "code-health"]) await finishCheckRun((await check(l.id, name)).id, "passed", `${name} ok`);
    const types = await check(l.id, "types");
    await checkRunOutput(types.id, `key ${AWS}`);
    const suite = await check(l.id, "suite");
    await waitCheckRunForRoom(suite.id, new Date().toISOString());
    const view = (await landingView(l.id, productOf))!;
    expect(view.steps.map((s) => [s.id, s.state])).toEqual([
      ["rebase", "passed"],
      ["every:secrets", "passed"],
      ["every:tests", "passed"],
      ["every:dependencies", "passed"],
      ["every:long-files", "passed"],
      ["every:shape", "passed"],
      ["every:code-health", "passed"],
      ["check:types", "running"],
      ["check:suite", "room"],
      ["fast-forward", "pending"],
      ["push", "pending"],
    ]);
    expect(view).toMatchObject({ done: 7, total: 11, waitingForRoom: 1, leftMs: null });
    expect(view.output).toMatchObject({ step: "check:types", live: true });
    expect(view.output!.text).not.toContain(AWS);
    expect((await landingView(l.id, productOf, "every:tests"))!.output).toEqual({ step: "every:tests", text: "tests ok", live: false });
  });
});
