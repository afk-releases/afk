import { describe, expect, it } from "vitest";
import * as storeLineSpeed from "@/lib/store/bound/line-speed";
import { checkRunOutput, createLanding, finishCheckRun, startCheckRun, updateLanding } from "@/lib/store/bound/landings";
import { createProduct, getProduct, getTodo, setTodoOnActivity, setTodoWait } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { type Landing } from "@/lib/domain/chrome-status";
import { type Product } from "@/lib/domain/products";
import { BY_HUMAN, type ListedTodo, BY_PLATFORM } from "@/lib/domain/todos";
import { landingsOnBoard, landingView } from "./landing-read";
import { landingLine, TRAIN_WAIT_STEP } from "./landing-words";
import { landingsByRepoIn, landingsIn } from "./line-speed";

/*
 * AFK-2291: what Activity reads of a landing — each card's in one batch, and
 * one landing's read (AFK-4951), which its region and page show (AFK-4953),
 * its check's output redacted on read.
 */

// Shaped as afk's patterns know them (`redaction.ts`), and no real key.
const AWS = "AKIA" + "QWERTYUIOPASDFGH";
const ANTHROPIC = "sk-ant-api03-" + "x".repeat(24);

type Ended = "landed" | "failed" | "conflict" | "interrupted" | "declined" | "nothing";

async function world() {
  const product = await createProduct(`Landing read ${Math.random()}`);
  const session = await createSession("product", product.id, "Do", "do");
  const asked = async (title: string, state: "queued" | "running" | Ended, opts: { result?: Record<string, unknown>; landed?: string; sessionless?: boolean } = {}) => {
    const todo = await createTodo(product.id, title, BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const landing = await createLanding({ productId: product.id, repoName: "app", sessionId: opts.sessionless ? null : session.id, ref: todo.ref, branch: "b", headSha: "a".repeat(40) });
    if (state !== "queued") await updateLanding(landing.id, { state: "running", step: "checking: types, suite" });
    if (state !== "queued" && state !== "running") await updateLanding(landing.id, { state, landedSha: opts.landed ?? null, result: opts.result ?? null });
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "landing", landingId: landing.id, repo: "app", branch: "b" }, why: "Its landing." });
    return { todo: (await getTodo(todo.id))! as ListedTodo, landing };
  };
  return { product: (await getProduct(product.id))! as Product, asked };
}

const check = async (landing: Landing, name: string) =>
  await startCheckRun({ productId: landing.productId, repoName: "app", landingId: landing.id, name, trigger: "land", sha: "b" });

describe("Activity's landings", () => {
  it("reads each card's place on its repo's queue, what the running one checks, and its restart", async () => {
    const { product, asked } = await world();
    const done = await asked("Done", "landed", { landed: "9d41c7b" + "0".repeat(33), result: { restart: { state: "restarting" } } });
    const running = await asked("Running", "running");
    const types = await check(running.landing, "types");
    await finishCheckRun(types.id, "passed", null);
    await check(running.landing, "suite");
    const next = await asked("Next", "queued");
    const last = await asked("Last", "queued");

    const now = Date.now();
    const cards = await landingsOnBoard([done.todo, running.todo, next.todo, last.todo], () => product, now);
    expect(cards.get(running.todo.id)).toMatchObject({ state: "running", ahead: 0, doing: "checking: suite" });
    expect(cards.get(next.todo.id)).toMatchObject({ state: "queued", ahead: 1 });
    expect(cards.get(last.todo.id)).toMatchObject({ state: "queued", ahead: 2 });
    expect(cards.get(done.todo.id)).toMatchObject({ state: "landed", landed: expect.stringMatching(/^9d41c7b/), restart: "restarting" });
    // A landing landed this week, so there is a median run to estimate the start from.
    expect(cards.get(last.todo.id)!.startsInMs).not.toBeNull();
  });

  it("passes a failed check's output through afk's redaction rules before it reaches the browser", async () => {
    const { product, asked } = await world();
    const failed = await asked("Failed", "running");
    const suite = await check(failed.landing, "suite");
    await finishCheckRun(suite.id, "failed", `FAIL src/a.test.ts\nkey ${AWS} leaked`);
    await updateLanding(failed.landing.id, { state: "failed", result: { error: "suite failed: nothing landed." } });
    const view = await landingView(failed.landing.id, async () => product);
    expect(view!.output!.step).toBe("check:suite");
    expect(view!.output!.text).toContain("FAIL src/a.test.ts");
    expect(view!.output!.text).not.toContain(AWS);
  });

  it("serves a running check's tail, redacted too, while it runs", async () => {
    const { product, asked } = await world();
    const running = await asked("Running", "running");
    const suite = await check(running.landing, "suite");
    await checkRunOutput(suite.id, `✓ src/b.test.ts\ntoken ${ANTHROPIC}`);
    const view = await landingView(running.landing.id, async () => product);
    expect(view!.output).toMatchObject({ step: "check:suite", live: true });
    expect(view!.output!.text).toContain("✓ src/b.test.ts");
    expect(view!.output!.text).not.toContain(ANTHROPIC);
    expect(view!.steps.find((s) => s.id === "check:suite")).toMatchObject({ state: "running" });
  });

  it("lists the landings ahead of a queued one, and none of its repo's checks", async () => {
    const { product, asked } = await world();
    const ahead = await asked("Ahead", "running");
    const mine = await asked("Mine", "queued");
    await asked("Behind", "queued");
    const view = await landingView(mine.landing.id, async () => product);
    expect(view!.queue!.ahead.map((n) => [n.ref, n.title])).toEqual([[ahead.todo.ref, "Ahead"]]);
    expect(view!.steps.filter((s) => s.stage === "checks")).toEqual([]);
  });

  it("words a train of landings by room: the queue's places count the queue alone, and the card words each by what it does (AFK-4435)", async () => {
    const { product, asked } = await world();
    const head = await asked("Head", "running");
    await new Promise((r) => setTimeout(r, 5));
    const second = await asked("Second", "running");
    await updateLanding(second.landing.id, { step: TRAIN_WAIT_STEP });
    const first = await asked("First queued", "queued");
    const later = await asked("Later", "queued");
    const now = Date.now();
    const cards = await landingsOnBoard([head.todo, second.todo, first.todo, later.todo], () => product, now);
    // Two on the train, none queued ahead: the first queued is next, as its card marks it.
    expect(cards.get(first.todo.id)).toMatchObject({ ahead: 1 });
    expect(cards.get(later.todo.id)).toMatchObject({ ahead: 2 });
    // The card behind the head words the train's step short.
    expect(landingLine(cards.get(second.todo.id)!, "landing", now)).toMatch(/^waiting on those ahead · \d+ min$/);
  });

  // AFK-4126: checks run side by side, so the line names three and counts the rest wherever it shows.
  it("names three of a landing's running checks and counts the rest, on its card and the picker's row", async () => {
    const { product, asked } = await world();
    const running = await asked("Running", "running");
    for (const name of ["suite", "e2e", "types", "guards", "copies", "mac-types", "mac-suite", "diagrams", "reach", "terraform"]) await check(running.landing, name);
    const line = "checking: suite, e2e, types and 7 more";

    const now = Date.now();
    const card = (await landingsOnBoard([running.todo], () => product, now)).get(running.todo.id)!;
    expect(card.doing).toBe(line);
    // Activity's card, and the picker's row end, which reads the same `doing`.
    expect(landingLine(card, "landing", now)).toMatch(new RegExp(`^${line} · `));
  });

  // AFK-2559: line speed is the one decider of a repo's landing figures, so a queued landing's start reads Speed's week.
  it("shows the same week on its repo as Speed counts", async () => {
    const { product, asked } = await world();
    await asked("Landed", "landed", { landed: "1".repeat(40) });
    await asked("Landed too", "landed", { landed: "2".repeat(40) });
    await asked("Conflict", "conflict");
    await asked("Failed", "failed");
    await asked("Interrupted", "interrupted");
    await asked("Declined", "declined");
    await asked("Nothing", "nothing");
    // The lander's own landing of the store: no session made it, so neither counts it.
    await asked("Docs", "failed", { sessionless: true });
    const mine = await asked("Mine", "queued");

    const now = Date.now() + 1000;
    const week = { from: new Date(now - 7 * 24 * 60 * 60 * 1000), to: new Date(now) };
    const scope = { productIds: [product.id], repo: "app" };
    const [speed] = await landingsIn(storeLineSpeed, [week], scope);
    const [byRepo] = await landingsByRepoIn(storeLineSpeed, [week], scope);
    const repoWeek = byRepo![0];
    expect(repoWeek).toMatchObject({ landed: 2, conflict: 1, failed: 3 });
    expect({ landed: repoWeek.landed, conflict: repoWeek.conflict, failed: repoWeek.failed }).toEqual({ landed: speed!.landed, conflict: speed!.conflict, failed: speed!.failed });
    expect(repoWeek.queueMs).toBe(speed!.queue!.median);
    expect(repoWeek.landToLandedMs).toBe(speed!.landToLanded!.median);
    expect(repoWeek.runMs).not.toBeNull();
    // The card's start estimate reads the same week's running time.
    expect((await landingsOnBoard([mine.todo], () => product, now)).get(mine.todo.id)!.startsInMs).not.toBeNull();
  });

  it("is nothing for a card whose Do sleeps on no landing", async () => {
    const { product } = await world();
    const todo = await createTodo(product.id, "Plain", BY_HUMAN);
    expect((await landingsOnBoard([(await getTodo(todo.id))! as ListedTodo], () => product)).size).toBe(0);
  });
});
