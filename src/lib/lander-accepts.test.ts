/**
 * A todo's journeys accepted before it lands (AFK-5505, part 1 of AFK-5244's
 * plan): `record_journeys` queues a recording at the Do's branch head, the
 * recordings sweep runs it there, it reaches the Inbox naming the todo, and
 * `land` refuses until a person accepts it; a Redirect goes to the Do; a
 * todo naming no journey lands as before. Once it lands, its Accept counts
 * at the landed commit for production's `journeys-accepted`, a landing
 * whose journey main changed since its recording ends as a conflict, and
 * nothing it covers is recorded again after landing (AFK-5509).
 *
 * One of the lander's test files, split from one by subject (AFK-4132). The
 * stand-ins every one of them opens with, and their shared world, are in
 * lander-stand-ins.ts and lander-testing.ts.
 */
import { describe, expect, it, vi } from "vitest";
import * as storeJourneyAnswers from "./store/bound/journey-answers";
import * as storeJourneyRecordings from "./store/bound/journey-recordings";
import * as storeJourneys from "./store/bound/journeys";
import * as storeProducts from "./store/bound/products";
import * as storeSessions from "./store/bound/sessions";
import * as storeTodoWrites from "./store/bound/todo-writes";
import { BY_PLATFORM } from "./domain/todos";
import { fakePlace, git, commit, world, push, verifyRound, land } from "./lander-testing";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
await vi.hoisted(async () => await import("./lander-stand-ins"));

vi.setConfig({ testTimeout: 60_000 });

vi.mock("./git-of-record", async (actual) => (await import("./lander-stand-ins")).gitOfRecordStandIn(await actual()));
vi.mock("./connections/app-routes", async (actual) => (await import("./lander-stand-ins")).appRoutesStandIn(await actual()));
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
vi.mock("./check-place", async (actual) => (await import("./lander-stand-ins")).checkPlaceStandIn(await actual()));
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

const playwright = (tests: Record<string, string>) =>
  JSON.stringify({
    suites: [{ title: "pay.spec.ts", file: "pay.spec.ts", specs: Object.entries(tests).map(([title, status]) => ({ title, file: "pay.spec.ts", tests: [{ projectName: "chromium", status, results: [{ status: "passed" }] }] })), suites: [] }],
  });
const CHECKS = { ".afk/checks.yaml": "image: alpine:3\nchecks:\n  e2e: { run: npx playwright test, report: test-results/e2e.json, paths: [e2e/**] }\n" };
const entry = (ref: string) => `  ${ref}:\n    test: { file: e2e/pay.spec.ts, name: a guest pays }\n    fast: e2e\n    slow: npx playwright test e2e/pay.spec.ts\n    surfaces: [{ kind: browser, name: Desk }]\n`;
const toMain = (w: { work: string }) => {
  git(w.work, "fetch", "-q");
  git(w.work, "reset", "-q", "--hard", "origin/main");
};

/** A world whose main declares one journey, complete unless its test reports `status` (AFK-5863), and a Do on a todo whose criteria name it, or name nothing. */
async function acceptsWorld(criteria: (ref: string) => string, status = "expected") {
  const place = fakePlace({ outcome: (c) => (c === "e2e" ? { report: { text: playwright({ "a guest pays": status }) } } : null) });
  const w = await world(CHECKS, place);
  git(w.work, "pull", "-q");
  const pays = await storeJourneys.addJourney({ productId: w.product.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
  commit(w.work, "e2e/pay.spec.ts", "test('a guest pays')\n", "The test");
  commit(w.work, ".afk/journeys.yaml", `journeys:\n${entry(pays.ref)}`, "Declare it");
  push(w.bare, w.work, "AFK-1859", "declare");
  expect((await land(w.product.id, "AFK-1859", "declare")).state).toBe("landed");
  expect((await storeJourneys.getJourney(pays.ref))!.state).toBe(status === "expected" ? "complete" : "being_built");
  // The landing marks the journey it made complete off its queue: wait for that waiting row, so a sweep later in the test never claims a row the mark then follows with another (AFK-9727).
  if (status === "expected")
    await vi.waitFor(async () => expect((await storeJourneyRecordings.recordingsOf(pays.id)).map((r) => r.state)).toEqual(["waiting"]), { timeout: 30_000, interval: 50 });
  toMain(w);
  const { landTools } = await import("./tools/land");
  const { stillTools } = await import("./tools/stills");
  const todo = await storeTodoWrites.createTodo(w.product.id, "Pay by card", { creator: "human" });
  await storeProducts.setTodoAcceptance(BY_PLATFORM, todo.id, criteria(pays.ref));
  // On Activity, so main's own recording of the journey waits, as it does for any todo naming it in flight.
  await storeProducts.setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const session = await storeSessions.createSession("todo", todo.id, "Do", "do");
  const landTool = landTools({ productId: w.product.id, sessionId: session.id }).find((t) => t.name === "land")!;
  const recordTool = stillTools({ productId: w.product.id, todoId: todo.id, sessionId: session.id } as never).find((t) => t.name === "record_journeys")!;
  const call = async (tool: typeof landTool, args: Record<string, unknown>) => JSON.parse((await tool.run(args as never)) as string);
  const landIt = async (branch: string) => {
    const preview = await call(landTool, { repo: "app", branch });
    return await call(landTool, { repo: "app", branch, what: branch, paths: preview.confirm.paths, diff: preview.confirm.diff });
  };
  return { w, place, pays, todo, session, landTool, recordTool, call, landIt };
}

describe("a todo's journeys, accepted before it lands (AFK-5505)", () => {
  it("records the journey at the pushed head, puts it to a person naming the todo, refuses land until it is accepted, and sends a Redirect to the Do", async () => {
    const { w, place, pays, todo, session, landTool, recordTool, call, landIt } = await acceptsWorld((ref) => `1. A guest pays by card.\nJourney: ${ref}`);
    const { sweepRecordings, recordingsSettled } = await import("./journey-record");
    const only = { productId: w.product.id };
    commit(w.work, "src/card.ts", "export const card = true;\n", "Pay by card");
    push(w.bare, w.work, todo.ref, "card");
    const head = git(w.work, "rev-parse", "HEAD");
    await verifyRound(w.product, todo, session.id, "card");

    // Criterion 3: land refuses while nothing is recorded, saying what to do.
    await expect(call(landTool, { repo: "app", branch: "card" })).rejects.toThrow(new RegExp(`${pays.ref} has no recording for this todo yet: call record_journeys`));

    // Criterion 1: recorded at the head afk's remote holds for the branch, which the recording names.
    const asked = await call(recordTool, { repo: "app", branch: "card" });
    expect(asked).toMatchObject({ head, queued: [pays.ref], owed: [{ kind: "journey", ref: pays.ref, state: "pending" }] });
    expect(asked.next).toContain("wait_for({ accepted:");
    const ran: string[] = [];
    place.record = async (ctx, _file, _check, mounts) => {
      ran.push(ctx.sha);
      const { writeFileSync } = await import("node:fs");
      writeFileSync(`${mounts.out}/clip.mp4`, "composed in the cell");
      return { state: "passed", output: "1 passed", result: { kind: "recorded", durationMs: 9000, steps: [{ title: "Order", offsetMs: 0 }, { title: "Pay by card", offsetMs: 4000 }] } };
    };
    await storeProducts.setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "accepted", repo: "app", branch: "card", head }, why: "its Accepts" });
    expect(await sweepRecordings(only)).toBe(pays.ref);
    await recordingsSettled();
    expect(ran).toEqual([head]);
    const [mine] = await storeJourneyRecordings.todoRecordingsOf(todo.id);
    expect(mine).toMatchObject({ state: "recorded", sha: head, branch: "card", todoId: todo.id });
    // Main's own waiting recording is no part of it, and still waits for the todo in flight.
    expect((await storeJourneyRecordings.recordingsOf(pays.id)).map((r) => r.state)).toEqual(["waiting"]);
    expect((await storeProducts.getTodo(todo.id))!.waitMetAt).toBeNull();

    // Criterion 2: its own Inbox item, naming the todo, and none of main's.
    const { journeyItems } = await import("./inbox/looks");
    const items = await journeyItems([(await storeProducts.getProduct(w.product.id))!]);
    expect(items).toEqual([expect.objectContaining({ key: `journey:${pays.id}:${todo.id}`, ref: todo.ref, journey: expect.objectContaining({ recording: mine.id, todoRef: todo.ref }) })]);
    expect(items[0].snippet).toContain(`Recorded for ${todo.ref} at ${head.slice(0, 7)}, before it lands`);
    expect(await storeJourneyAnswers.journeysWaiting([w.product.id])).toEqual([]);
    const { readJourneyPage } = await import("./journeys-read");
    const page = (await readJourneyPage(w.product.id, pays.ref, { recording: mine.id }))!;
    expect(page.todo).toEqual({ ref: todo.ref, title: "Pay by card" });
    expect(page.review).toMatchObject({ recording: mine.id, answered: null, redirectTo: "do" });
    await expect(call(landTool, { repo: "app", branch: "card" })).rejects.toThrow(/waits for a person's Accept in the Inbox/);

    // Criterion 4: a Redirect reaches the Do with the step and the words, never the product manager or an exploration.
    const { acceptAsPerson, redirectAsPerson } = await import("./journey-answer");
    const nowhere = async () => {
      throw new Error("a todo's Redirect goes to its Do");
    };
    const redirected = await redirectAsPerson(w.product.id, pays.ref, { recording: mine.id, step: 2, words: "the card form hides the total" }, { by: null, as: "person" }, { tellManager: nowhere, startExploration: nowhere });
    expect(redirected).toMatchObject({ ok: true, sentTo: "do" });
    const revived = (await storeProducts.getTodo(todo.id))!;
    expect(revived.waitMetAt).not.toBeNull();
    expect(revived.waitOn).toMatchObject({ kind: "accepted", outcome: "needs_you" });
    const { restRevivalMessage } = await import("./wakes");
    expect(restRevivalMessage(revived)).toContain(`${pays.ref}'s recording at ${head.slice(0, 7)} was redirected at step 2 (Pay by card) by someone: the card form hides the total`);

    // The Do fixes it and records again; this time the person accepts, and land goes through.
    commit(w.work, "src/card.ts", "export const card = true;\nexport const total = 'shown';\n", "Show the total");
    push(w.bare, w.work, todo.ref, "card");
    const fixed = git(w.work, "rev-parse", "HEAD");
    await verifyRound(w.product, todo, session.id, "card");
    expect((await call(recordTool, { repo: "app", branch: "card" })).queued).toEqual([pays.ref]);
    await storeProducts.setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "accepted", repo: "app", branch: "card", head: fixed }, why: "its Accepts" });
    expect(await sweepRecordings(only)).toBe(pays.ref);
    await recordingsSettled();
    const [again] = await storeJourneyRecordings.todoRecordingsOf(todo.id);
    expect(again).toMatchObject({ state: "recorded", sha: fixed });
    expect(await acceptAsPerson(w.product.id, pays.ref, again.id, { by: null, as: "person" })).toMatchObject({ ok: true });
    expect((await storeProducts.getTodo(todo.id))!.waitOn).toMatchObject({ kind: "accepted", outcome: "accepted" });
    // The todo's Accept is the todo's alone: main's acceptances, which production reads, don't list it.
    expect(await storeJourneys.acceptancesOf([pays.id])).toEqual([]);

    // A change to the journey's test after the Accept needs it recorded again.
    commit(w.work, "e2e/pay.spec.ts", "test('a guest pays')\n// by card\n", "Reword the test");
    push(w.bare, w.work, todo.ref, "card");
    await verifyRound(w.product, todo, session.id, "card");
    await expect(call(landTool, { repo: "app", branch: "card" })).rejects.toThrow(new RegExp(`${pays.ref} changed since it was accepted at ${fixed.slice(0, 7)}: its test changed \\(e2e/pay.spec.ts\\)`));
    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    git(w.bare, "update-ref", `refs/heads/s/${todo.ref}/card`, fixed);

    // An unrelated commit after the Accept leaves it standing.
    commit(w.work, "src/other.ts", "export const other = 1;\n", "Another file");
    push(w.bare, w.work, todo.ref, "card");
    await verifyRound(w.product, todo, session.id, "card");
    const landed = await landIt("card");
    expect(landed.state).toBe("landed");

    // AFK-5509: the Accept is carried to the landed commit, so production's journeys-accepted reads it there, and main records nothing after landing.
    const [carried] = await storeJourneyRecordings.todoRecordingsOf(todo.id);
    expect(carried.id).toBe(again.id);
    await vi.waitFor(async () => expect(await storeJourneyRecordings.recordingsOf(pays.id)).toEqual([]));
    await storeProducts.setTodoOnActivity(BY_PLATFORM, todo.id, false);
    expect(await sweepRecordings(only)).toBeNull();
    const { journeyGatesEvidence } = await import("./delivery/journeys-gates");
    const gate = async () => (await journeyGatesEvidence({ product: w.product, target: { spec: {} } as never, repo: "app", git: w.bare, version: landed.sha }, { accepted: true, replayed: false }))[0];
    expect(await gate()).toMatchObject({ met: true, detail: [`${pays.ref} accepted by someone at ${landed.sha.slice(0, 7)}`] });
    expect(await storeJourneyAnswers.journeysWaiting([w.product.id])).toEqual([]);
  });

  it("refuses a failed recording with no let-through, lands it once a person lets it through, and leaves journeys-accepted unmet (AFK-5870)", async () => {
    const { w, place, pays, todo, session, landTool, recordTool, call, landIt } = await acceptsWorld((ref) => `1. A guest pays by card.\nJourney: ${ref}`);
    const { sweepRecordings, recordingsSettled } = await import("./journey-record");
    const { WAIT_INPUTS } = await import("./tools/wait-inputs");
    const { letThroughAsPerson, sendBackAsPerson } = await import("./let-through-answer");
    const only = { productId: w.product.id };
    const product = (await storeProducts.getProduct(w.product.id))!;
    commit(w.work, "src/card.ts", "export const card = true;\n", "Pay by card");
    push(w.bare, w.work, todo.ref, "card");
    const head = git(w.work, "rev-parse", "HEAD");
    await verifyRound(w.product, todo, session.id, "card");
    // The recording passes its test and fails to compose where it ran, outside the branch.
    place.record = async () => ({ state: "passed", output: "1 passed\n[afk] the slow run passed\n[afk] the clip couldn't be composed in the cell: ffprobe could not read /afk-record/w0.webm" });
    const wait = (input: Record<string, unknown>) =>
      WAIT_INPUTS.accepted.read({ repo: "app", branch: "card", ...input } as never, { productId: w.product.id, sessionId: session.id, todoId: todo.id, self: todo, recheckOn: undefined, args: {} });
    const recordFailed = async () => {
      await call(recordTool, { repo: "app", branch: "card" });
      expect(await sweepRecordings(only)).toBe(pays.ref);
      await recordingsSettled();
      return (await storeJourneyRecordings.todoRecordingsOf(todo.id))[0];
    };
    const failed = await recordFailed();
    expect(failed).toMatchObject({ state: "failed", sha: head });

    // A failed line with no let-through is refused, worded by its cause rather than where it ran.
    const cause = "failed: the clip couldn't be composed in the cell: ffprobe could not read /afk-record/w0.webm";
    await expect(call(landTool, { repo: "app", branch: "card" })).rejects.toThrow(`${pays.ref}'s recording at ${head.slice(0, 7)} ${cause}`);
    // The plain wait is met already, and nothing reaches the Inbox until the Do asks.
    await expect(wait({})).rejects.toThrow(/nothing to wait on/);
    const { journeyItems, letThroughReader } = await import("./inbox/looks");
    const open = () => letThroughReader.open({ products: [product] } as never);
    expect(await journeyItems([product])).toEqual([]);
    expect(await open()).toEqual([]);

    // The Do asks with its words: it parks, the line waits on a person, and the ask is an item of its own.
    expect(await wait({ let_through: "The recorder's compose step fails in every cell (AFK-5273); the test passed." })).toEqual({ on: { kind: "accepted", repo: "app", branch: "card", head } });
    const [item] = await open();
    expect(item).toMatchObject({ kind: "let_through", ref: todo.ref, title: pays.title, letThrough: { kind: "journey", todoRef: todo.ref } });
    await expect(call(landTool, { repo: "app", branch: "card" })).rejects.toThrow(/asked to be let through, and waits for a person in the Inbox/);
    const { readLetThroughPane } = await import("./let-throughs-read");
    expect(await readLetThroughPane(w.product.id, item.letThrough!.id)).toMatchObject({ sha: head, cause: cause.slice("failed: ".length), askedWords: expect.stringContaining("AFK-5273"), open: true, answered: null });

    // Sent back: the Do hears the words, and the line reads failed again.
    const told: string[] = [];
    expect(await sendBackAsPerson(w.product.id, item.letThrough!.id, "This one is the branch's: fix the card form.", { by: null, as: "person" }, { tellDo: async (_t, m) => void told.push(String(m)) })).toMatchObject({ ok: true });
    expect(told[0]).toContain("This one is the branch's");
    expect(await open()).toEqual([]);
    await expect(call(landTool, { repo: "app", branch: "card" })).rejects.toThrow(/sent back by .*: This one is the branch's/);

    // A newer recording ends the ask: asked again, and let through with a reason, it lands, naming it.
    const again = await recordFailed();
    expect(again.id).not.toBe(failed.id);
    await storeProducts.setTodoWait(BY_PLATFORM, todo.id, { on: (await wait({ let_through: "Still the recorder's compose step (AFK-5273)." })).on, why: "its Accepts" });
    const [asked] = await open();
    expect(await letThroughAsPerson(w.product.id, asked.letThrough!.id, "", { by: null, as: "person" })).toMatchObject({ ok: false, status: 400 });
    expect(await letThroughAsPerson(w.product.id, asked.letThrough!.id, "AFK-5273 is the recorder's; the test passed.", { by: null, as: "person" })).toMatchObject({ ok: true });
    expect(await letThroughAsPerson(w.product.id, asked.letThrough!.id, "again", { by: null, as: "person" })).toMatchObject({ ok: false, status: 409 });
    // The press revives the parked Do, as an Accept does.
    expect((await storeProducts.getTodo(todo.id))!.waitOn).toMatchObject({ kind: "accepted", outcome: "accepted" });
    // record_journeys reads a let-through as land does: nothing is queued, and the Do is told to land.
    expect(await call(recordTool, { repo: "app", branch: "card" })).toMatchObject({ queued: [], owed: [{ state: "let_through" }], next: "Every one is already accepted, or let through: land." });
    const landed = await landIt("card");
    expect(landed.state).toBe("landed");
    expect(landed.letThrough).toEqual([expect.objectContaining({ kind: "journey", ref: pays.ref, line: again.id, sha: head, reason: "AFK-5273 is the recorder's; the test passed." })]);

    // It is no Accept: neither the todo's acceptances nor main's list it, and production's journeys-accepted stays unmet.
    expect(await storeJourneyAnswers.acceptancesOfRecordings([pays.id], [failed.id, again.id])).toEqual([]);
    expect(await storeJourneys.acceptancesOf([pays.id])).toEqual([]);
    const { journeyGatesEvidence } = await import("./delivery/journeys-gates");
    const gate = (await journeyGatesEvidence({ product: w.product, target: { spec: {} } as never, repo: "app", git: w.bare, version: landed.sha }, { accepted: true, replayed: false }))[0];
    expect(gate).toMatchObject({ met: false });
  });

  it("lands a todo naming no journey or still with no recording and no wait (criterion 5)", async () => {
    const { w, todo, session, recordTool, call, landIt } = await acceptsWorld(() => "1. Nothing a person does changes.");
    commit(w.work, "src/plain.ts", "export const plain = 1;\n", "Plain");
    push(w.bare, w.work, todo.ref, "plain");
    await verifyRound(w.product, todo, session.id, "plain");
    expect((await call(recordTool, { repo: "app", branch: "plain" })).owed).toEqual([]);
    expect((await landIt("plain")).state).toBe("landed");
    expect(await storeJourneyRecordings.todoRecordingsOf(todo.id)).toEqual([]);
  });

  it("completes a journey being built whose recording the todo's Accept covers, where the landing reads no result for it (AFK-9584)", async () => {
    const { w, place, pays, todo, session, recordTool, call, landIt } = await acceptsWorld((ref) => `1. A guest pays by card.\nJourney: ${ref}`, "skipped");
    const { sweepRecordings, recordingsSettled } = await import("./journey-record");
    const { acceptAsPerson } = await import("./journey-answer");
    commit(w.work, "src/card.ts", "export const card = true;\n", "Pay by card");
    push(w.bare, w.work, todo.ref, "card");
    await verifyRound(w.product, todo, session.id, "card");
    place.record = async (_ctx, _file, _check, mounts) => {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(`${mounts.out}/clip.mp4`, "composed in the cell");
      return { state: "passed", output: "1 passed", result: { kind: "recorded", durationMs: 9000, steps: [{ title: "Pay by card", offsetMs: 0 }] } };
    };
    await call(recordTool, { repo: "app", branch: "card" });
    expect(await sweepRecordings({ productId: w.product.id })).toBe(pays.ref);
    await recordingsSettled();
    const [mine] = await storeJourneyRecordings.todoRecordingsOf(todo.id);
    expect(await acceptAsPerson(w.product.id, pays.ref, mine.id, { by: null, as: "person" })).toMatchObject({ ok: true });
    const landed = await landIt("card");
    expect(landed.state).toBe("landed");
    // e2e ran at no landing here, so no result completed it: the Accept did.
    expect(landed.journeys ?? []).toEqual([]);
    expect((await storeJourneys.getJourney(pays.ref))!.state).toBe("complete");
  });

  it("refuses a branch that drops a named being-built journey's entry, and one forked before main declared it (AFK-5863)", async () => {
    const { w, pays, todo, session, landTool, recordTool, call } = await acceptsWorld((ref) => `1. A guest pays by card.\nJourney: ${ref}`, "skipped");
    commit(w.work, ".afk/journeys.yaml", "journeys: {}\n", "Drop the entry");
    push(w.bare, w.work, todo.ref, "drop");
    const head = git(w.work, "rev-parse", "HEAD");
    await verifyRound(w.product, todo, session.id, "drop");
    const dropped = `${pays.ref} is named on a Journey: line, and this branch drops its entry from .afk/journeys.yaml at ${head.slice(0, 7)}: put the entry back, then record_journeys`;
    await expect(call(landTool, { repo: "app", branch: "drop" })).rejects.toThrow(dropped);
    expect(await call(recordTool, { repo: "app", branch: "drop" })).toMatchObject({ queued: [], owed: [{ ref: pays.ref, state: "dropped", line: dropped }] });

    // A branch merely behind main lacks the entry too, and is told to rebase rather than that it dropped it.
    const declared = git(w.work, "rev-list", "-1", "origin/main", "--", ".afk/journeys.yaml");
    git(w.work, "checkout", "-q", "-B", "behind", `${declared}^`);
    commit(w.work, "src/card.ts", "export const card = true;\n", "Pay by card");
    push(w.bare, w.work, todo.ref, "behind");
    const behind = git(w.work, "rev-parse", "HEAD");
    await verifyRound(w.product, todo, session.id, "behind");
    await expect(call(landTool, { repo: "app", branch: "behind" })).rejects.toThrow(`${pays.ref} is named on a Journey: line, and main declares it since this branch forked, so ${behind.slice(0, 7)} lacks its entry: rebase onto main, then record_journeys`);
    expect(await storeJourneyRecordings.todoRecordingsOf(todo.id)).toEqual([]);
  });
});

describe("a todo's Accept, carried through its landing (AFK-5509)", () => {
  it("ends a landing whose journey another landing changed since its recording as a conflict, and lands once it is recorded and accepted again", async () => {
    const { w, place, pays, todo, session, recordTool, call, landIt } = await acceptsWorld((ref) => `1. A guest pays by card.\nJourney: ${ref}`);
    const { sweepRecordings, recordingsSettled } = await import("./journey-record");
    const { acceptAsPerson } = await import("./journey-answer");
    const { KEPT_PLACE } = await import("./lander");
    const only = { productId: w.product.id };
    place.record = async (_ctx, _file, _check, mounts) => {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(`${mounts.out}/clip.mp4`, "composed in the cell");
      return { state: "passed", output: "1 passed", result: { kind: "recorded", durationMs: 9000, steps: [{ title: "Pay by card", offsetMs: 0 }] } };
    };
    const recordAndAccept = async (branch: string) => {
      await call(recordTool, { repo: "app", branch });
      expect(await sweepRecordings(only)).toBe(pays.ref);
      await recordingsSettled();
      const [r] = await storeJourneyRecordings.todoRecordingsOf(todo.id);
      expect(r.state).toBe("recorded");
      expect(await acceptAsPerson(w.product.id, pays.ref, r.id, { by: null, as: "person" })).toMatchObject({ ok: true });
      return r;
    };

    // The Do's branch, recorded and accepted at its head.
    commit(w.work, "src/card.ts", "export const card = true;\n", "Pay by card");
    push(w.bare, w.work, todo.ref, "card");
    const first = git(w.work, "rev-parse", "HEAD");
    await verifyRound(w.product, todo, session.id, "card");
    expect((await recordAndAccept("card")).sha).toBe(first);

    // Another landing, for another todo naming the journey, changes its test meanwhile.
    const tip = await storeTodoWrites.createTodo(w.product.id, "Pay with a tip", { creator: "human" });
    await storeProducts.setTodoAcceptance(BY_PLATFORM, tip.id, `1. A guest tips.\nJourney: ${pays.ref}`);
    git(w.work, "checkout", "-q", "-b", "other", "origin/main");
    commit(w.work, "e2e/pay.spec.ts", "test('a guest pays')\n// with a tip\n", "Pay with a tip");
    push(w.bare, w.work, tip.ref, "tip");
    expect((await land(w.product.id, tip.ref, "tip")).state).toBe("landed");
    git(w.work, "checkout", "-q", "-");

    // Criterion 2: land ends it as a conflict naming the journey and the landing that changed it, its place kept.
    const refused = await landIt("card");
    expect(refused.state).toBe("conflict");
    const { getLanding } = await import("./store/bound/landings");
    const ended = (await getLanding(refused.landing ?? refused.id))!;
    const result = ended.result as { conflict: { journeys: { ref: string; lines: string[] }[]; met: { subject: string; todo: string | null }[]; files: string[] }; next: string };
    expect(result.conflict.journeys).toEqual([expect.objectContaining({ ref: pays.ref, sha: first, lines: ["its test changed (e2e/pay.spec.ts)", `${tip.ref} landed`] })]);
    expect(result.conflict.met).toEqual([expect.objectContaining({ subject: "Pay with a tip", todo: tip.ref })]);
    expect(result.conflict.files).toEqual(["e2e/pay.spec.ts"]);
    expect(result.next).toContain(`Main changed ${pays.ref} since its recording was accepted`);
    expect(result.next).toContain("record_journeys");
    expect(result.next).toContain(KEPT_PLACE);

    // Criterion 3: rebased, recorded again and accepted, it lands.
    git(w.work, "fetch", "-q");
    git(w.work, "-c", "user.name=A Do", "-c", "user.email=do@example.com", "rebase", "-q", "origin/main");
    push(w.bare, w.work, todo.ref, "card");
    const rebased = git(w.work, "rev-parse", "HEAD");
    // The rebase keeps the diff and messages, so the Verify's pass still stands.
    expect((await recordAndAccept("card")).sha).toBe(rebased);
    const landed = await landIt("card");
    expect(landed.state).toBe("landed");

    // Criterion 1: journeys-accepted passes at the landed commit on the carried Accept, and the Journeys page reads it accepted.
    await vi.waitFor(async () => expect((await storeJourneyRecordings.todoRecordingsOf(todo.id))[0]).toMatchObject({ sha: rebased }));
    const { journeyGatesEvidence } = await import("./delivery/journeys-gates");
    await vi.waitFor(async () =>
      expect((await journeyGatesEvidence({ product: w.product, target: { spec: {} } as never, repo: "app", git: w.bare, version: landed.sha }, { accepted: true, replayed: false }))[0]).toMatchObject({ met: true }),
    );
    const { readJourneys } = await import("./journeys-read");
    expect((await readJourneys(w.product.id))!.journeys[0].standing).toMatchObject({ kind: "accepted" });

    // Criterion 4: the waiting row the other landing marked goes, and nothing the Accept covers is recorded after landing.
    await vi.waitFor(async () => expect(await storeJourneyRecordings.recordingsOf(pays.id)).toEqual([]));
    await storeProducts.setTodoOnActivity(BY_PLATFORM, todo.id, false);
    expect(await sweepRecordings(only)).toBeNull();

    // A later landing that changes the journey and names none is recorded after landing as before, and holds the gate.
    git(w.work, "fetch", "-q");
    git(w.work, "checkout", "-q", "-b", "later", "origin/main");
    commit(w.work, "e2e/pay.spec.ts", "test('a guest pays')\n// with a tip\n// and a receipt\n", "A receipt");
    push(w.bare, w.work, "AFK-1861", "receipt");
    const later = await land(w.product.id, "AFK-1861", "receipt");
    expect(later.state).toBe("landed");
    await vi.waitFor(async () => expect((await storeJourneyRecordings.recordingsOf(pays.id)).map((r) => r.state)).toEqual(["waiting"]));
    const after = (await journeyGatesEvidence({ product: w.product, target: { spec: {} } as never, repo: "app", git: w.bare, version: later.landedSha! }, { accepted: true, replayed: false }))[0];
    expect(after).toMatchObject({ met: false, label: expect.stringContaining("its test changed (e2e/pay.spec.ts)") });
  });

  it("lands a todo's second branch over its own first landing, which changed the journey's test and was rebased onto main (AFK-6432)", async () => {
    const { w, place, pays, todo, session, recordTool, call, landIt } = await acceptsWorld((ref) => `1. A guest pays by card.\nJourney: ${ref}`);
    const { sweepRecordings, recordingsSettled } = await import("./journey-record");
    const { acceptAsPerson } = await import("./journey-answer");
    place.record = async (_ctx, _file, _check, mounts) => {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(`${mounts.out}/clip.mp4`, "composed in the cell");
      return { state: "passed", output: "1 passed", result: { kind: "recorded", durationMs: 9000, steps: [{ title: "Pay by card", offsetMs: 0 }] } };
    };

    // The first branch changes the journey's test, and is recorded and accepted at its head.
    commit(w.work, "e2e/pay.spec.ts", "test('a guest pays')\n// by card\n", "Pay by card");
    push(w.bare, w.work, todo.ref, "card");
    const first = git(w.work, "rev-parse", "HEAD");
    await verifyRound(w.product, todo, session.id, "card");
    await call(recordTool, { repo: "app", branch: "card" });
    expect(await sweepRecordings({ productId: w.product.id })).toBe(pays.ref);
    await recordingsSettled();
    const [r] = await storeJourneyRecordings.todoRecordingsOf(todo.id);
    expect(r).toMatchObject({ state: "recorded", sha: first });
    expect(await acceptAsPerson(w.product.id, pays.ref, r.id, { by: null, as: "person" })).toMatchObject({ ok: true });

    // Main moves meanwhile, so the lander rebases the branch onto it as a commit of its own.
    git(w.work, "checkout", "-q", "-b", "other", "origin/main");
    commit(w.work, "src/other.ts", "export const other = 1;\n", "Another file");
    push(w.bare, w.work, "AFK-1861", "other");
    expect((await land(w.product.id, "AFK-1861", "other")).state).toBe("landed");
    git(w.work, "checkout", "-q", "-");
    const landed = await landIt("card");
    expect(landed.state).toBe("landed");
    expect(landed.sha).not.toBe(first);

    // The same todo's second branch, off main, changes no journey: the Accept at the first head still stands, and it lands.
    git(w.work, "fetch", "-q");
    git(w.work, "checkout", "-q", "-b", "readme", "origin/main");
    commit(w.work, "README.md", "# App\n", "A readme");
    push(w.bare, w.work, todo.ref, "readme");
    await verifyRound(w.product, todo, session.id, "readme");
    expect(await call(recordTool, { repo: "app", branch: "readme" })).toMatchObject({ queued: [], owed: [{ state: "accepted" }] });
    expect((await landIt("readme")).state).toBe("landed");
  });

  it("records again once a rebase brings in another todo's landing that names the journey, where land called the Accept stale (AFK-8020)", async () => {
    const { w, place, pays, todo, session, landTool, recordTool, call, landIt } = await acceptsWorld((ref) => `1. A guest pays by card.\nJourney: ${ref}`);
    const { sweepRecordings, recordingsSettled } = await import("./journey-record");
    const { acceptAsPerson } = await import("./journey-answer");
    const { WAIT_INPUTS } = await import("./tools/wait-inputs");
    place.record = async (_ctx, _file, _check, mounts) => {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(`${mounts.out}/clip.mp4`, "composed in the cell");
      return { state: "passed", output: "1 passed", result: { kind: "recorded", durationMs: 9000, steps: [{ title: "Pay by card", offsetMs: 0 }] } };
    };
    const wait = () => WAIT_INPUTS.accepted.read({ repo: "app", branch: "card" } as never, { productId: w.product.id, sessionId: session.id, todoId: todo.id, self: todo, recheckOn: undefined, args: {} });
    const recordAndAccept = async () => {
      expect(await sweepRecordings({ productId: w.product.id })).toBe(pays.ref);
      await recordingsSettled();
      const [r] = await storeJourneyRecordings.todoRecordingsOf(todo.id);
      expect(r.state).toBe("recorded");
      expect(await acceptAsPerson(w.product.id, pays.ref, r.id, { by: null, as: "person" })).toMatchObject({ ok: true });
      return r;
    };

    // An accepted recording at the branch's head.
    commit(w.work, "src/card.ts", "export const card = true;\n", "Pay by card");
    push(w.bare, w.work, todo.ref, "card");
    const first = git(w.work, "rev-parse", "HEAD");
    await verifyRound(w.product, todo, session.id, "card");
    await call(recordTool, { repo: "app", branch: "card" });
    expect((await recordAndAccept()).sha).toBe(first);

    // Another todo whose criteria name the journey lands, touching neither its test nor its entry.
    const tip = await storeTodoWrites.createTodo(w.product.id, "Pay with a tip", { creator: "human" });
    await storeProducts.setTodoAcceptance(BY_PLATFORM, tip.id, `1. A guest tips.\nJourney: ${pays.ref}`);
    git(w.work, "checkout", "-q", "-b", "other", "origin/main");
    commit(w.work, "src/tip.ts", "export const tip = 1;\n", "Pay with a tip");
    push(w.bare, w.work, tip.ref, "tip");
    expect((await land(w.product.id, tip.ref, "tip")).state).toBe("landed");
    git(w.work, "checkout", "-q", "-");

    // land calls the Accept stale, naming that landing.
    const refused = await landIt("card");
    expect(refused.state).toBe("conflict");
    const { getLanding } = await import("./store/bound/landings");
    const result = (await getLanding(refused.landing ?? refused.id))!.result as { conflict: { journeys: { ref: string; lines: string[] }[] } };
    expect(result.conflict.journeys).toEqual([expect.objectContaining({ ref: pays.ref, sha: first, lines: [`${tip.ref} landed`] })]);

    // Rebased, the Accept reads changed by that landing: land no longer calls it stale, record_journeys queues, and the wait is unmet.
    git(w.work, "fetch", "-q");
    git(w.work, "-c", "user.name=A Do", "-c", "user.email=do@example.com", "rebase", "-q", "origin/main");
    push(w.bare, w.work, todo.ref, "card");
    const rebased = git(w.work, "rev-parse", "HEAD");
    await expect(call(landTool, { repo: "app", branch: "card" })).rejects.toThrow(`${pays.ref} changed since it was accepted at ${first.slice(0, 7)}: ${tip.ref} landed, so it needs recording again`);
    expect(await call(recordTool, { repo: "app", branch: "card" })).toMatchObject({ queued: [pays.ref] });
    expect(await wait()).toEqual({ on: { kind: "accepted", repo: "app", branch: "card", head: rebased } });

    // Accepted again at the rebased head, it lands.
    expect((await recordAndAccept()).sha).toBe(rebased);
    expect((await landIt("card")).state).toBe("landed");
  });

  it("lands a branch whose rebase kept its own change to the journey's test over main's, after main moved again (AFK-8020)", async () => {
    const { w, place, pays, todo, session, landTool, recordTool, call, landIt } = await acceptsWorld((ref) => `1. A guest pays by card.\nJourney: ${ref}`);
    const { sweepRecordings, recordingsSettled } = await import("./journey-record");
    const { acceptAsPerson } = await import("./journey-answer");
    place.record = async (_ctx, _file, _check, mounts) => {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(`${mounts.out}/clip.mp4`, "composed in the cell");
      return { state: "passed", output: "1 passed", result: { kind: "recorded", durationMs: 9000, steps: [{ title: "Pay by card", offsetMs: 0 }] } };
    };

    // The branch changes the journey's test, and is recorded and accepted at its head.
    commit(w.work, "e2e/pay.spec.ts", "test('a guest pays')\n// by card\n", "Pay by card");
    push(w.bare, w.work, todo.ref, "card");
    const first = git(w.work, "rev-parse", "HEAD");
    await verifyRound(w.product, todo, session.id, "card");
    await call(recordTool, { repo: "app", branch: "card" });
    expect(await sweepRecordings({ productId: w.product.id })).toBe(pays.ref);
    await recordingsSettled();
    const [r] = await storeJourneyRecordings.todoRecordingsOf(todo.id);
    expect(r).toMatchObject({ state: "recorded", sha: first });
    expect(await acceptAsPerson(w.product.id, pays.ref, r.id, { by: null, as: "person" })).toMatchObject({ ok: true });

    // A landing naming no journey changes the same test on main, so the branch conflicts with main there.
    git(w.work, "checkout", "-q", "-b", "other", "origin/main");
    commit(w.work, "e2e/pay.spec.ts", "test('a guest pays')\n// with a tip\n", "Pay with a tip");
    push(w.bare, w.work, "AFK-1861", "tip");
    expect((await land(w.product.id, "AFK-1861", "tip")).state).toBe("landed");
    git(w.work, "checkout", "-q", "-");
    expect(await call(landTool, { repo: "app", branch: "card" })).toHaveProperty("conflict");

    // The Do rebases, keeping its own version of the test, so the head's test is the one recorded.
    git(w.work, "fetch", "-q");
    git(w.work, "-c", "user.name=A Do", "-c", "user.email=do@example.com", "rebase", "-q", "-X", "theirs", "origin/main");
    expect(git(w.work, "show", "HEAD:e2e/pay.spec.ts")).toBe("test('a guest pays')\n// by card");
    push(w.bare, w.work, todo.ref, "card");
    await verifyRound(w.product, todo, session.id, "card");
    expect(await call(recordTool, { repo: "app", branch: "card" })).toMatchObject({ queued: [], owed: [{ state: "accepted" }] });

    // Main moves again before the landing, by a change to nothing of the journey's: land and its turn both pass.
    git(w.work, "checkout", "-q", "-b", "readme", "origin/main");
    commit(w.work, "README.md", "# App\n", "A readme");
    push(w.bare, w.work, "AFK-1862", "readme");
    expect((await land(w.product.id, "AFK-1862", "readme")).state).toBe("landed");
    git(w.work, "checkout", "-q", "-");
    expect((await landIt("card")).state).toBe("landed");
  });

  /** A todo with two branches, each recorded at its head when asked, and journeys-accepted read at a commit. */
  async function twoBranches() {
    const world = await acceptsWorld((ref) => `1. A guest pays by card.\nJourney: ${ref}`);
    const { w, place, pays, todo, session, recordTool, call } = world;
    const { sweepRecordings, recordingsSettled } = await import("./journey-record");
    const { acceptAsPerson } = await import("./journey-answer");
    place.record = async (_ctx, _file, _check, mounts) => {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(`${mounts.out}/clip.mp4`, "composed in the cell");
      return { state: "passed", output: "1 passed", result: { kind: "recorded", durationMs: 9000, steps: [{ title: "Pay by card", offsetMs: 0 }] } };
    };
    const branch = async (name: string, file: string) => {
      git(w.work, "fetch", "-q");
      git(w.work, "checkout", "-q", "-B", name, "origin/main");
      commit(w.work, file, `export const ${name} = 1;\n`, `The ${name}`);
      push(w.bare, w.work, todo.ref, name);
      await verifyRound(w.product, todo, session.id, name);
      return git(w.work, "rev-parse", "HEAD");
    };
    const recordAndAccept = async (name: string) => {
      await call(recordTool, { repo: "app", branch: name });
      expect(await sweepRecordings({ productId: w.product.id })).toBe(pays.ref);
      await recordingsSettled();
      const [r] = await storeJourneyRecordings.todoRecordingsOf(todo.id);
      expect(r).toMatchObject({ state: "recorded", branch: name });
      expect(await acceptAsPerson(w.product.id, pays.ref, r.id, { by: null, as: "person" })).toMatchObject({ ok: true });
      return r;
    };
    const { journeyGatesEvidence } = await import("./delivery/journeys-gates");
    const gate = async (version: string) => (await journeyGatesEvidence({ product: w.product, target: { spec: {} } as never, repo: "app", git: w.bare, version }, { accepted: true, replayed: false }))[0];
    // What the lander does after landing runs off the queue: wait until the landing's journeys are marked, by a waiting row changed since `since`, read before it.
    const waitingSince = async () => (await storeJourneyRecordings.recordingsOf(pays.id)).find((r) => r.state === "waiting")?.changedAt ?? "";
    const settled = async (since: string) => vi.waitFor(async () => expect((await waitingSince()) > since).toBe(true), { timeout: 30_000, interval: 50 });
    return { ...world, branch, recordAndAccept, gate, settled, waitingSince, sweepRecordings, recordingsSettled, acceptAsPerson };
  }

  it("carries an Accept only through its own branch's landing, never through the todo's other branch landing first, nor after it (AFK-7032 criterion 1)", async () => {
    const { w, pays, todo, branch, recordAndAccept, gate, landIt, settled, waitingSince, sweepRecordings, recordingsSettled, acceptAsPerson } = await twoBranches();
    // Main's own recording, accepted first: the last acceptance an evaluation reads.
    await storeProducts.setTodoOnActivity(BY_PLATFORM, todo.id, false);
    expect(await sweepRecordings({ productId: w.product.id })).toBe(pays.ref);
    await recordingsSettled();
    const mains = await storeJourneyRecordings.recordingsOf(pays.id);
    const [ofMain] = mains;
    expect(ofMain, `main's recordings: ${JSON.stringify(mains.map((r) => ({ state: r.state, reasons: r.reasons, error: r.error })))}`).toMatchObject({ state: "recorded", todoId: null });
    expect(await acceptAsPerson(w.product.id, pays.ref, ofMain.id, { by: null, as: "person" })).toMatchObject({ ok: true });
    await storeProducts.setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const last = ofMain.sha!.slice(0, 7);
    // The Accept on branch A, at A's head.
    await branch("a", "src/a.ts");
    const accepted = await recordAndAccept("a");
    // The same todo lands branch B first, on AFK-6432's rule that A's Accept still lets it land.
    await branch("b", "src/b.ts");
    const beforeB = await waitingSince();
    const b = await landIt("b");
    expect(b.state).toBe("landed");
    await settled(beforeB);
    // B's landing never ran the recording, so it carries nothing, and an evaluation of B's commit reads no Accept.
    expect((await storeJourneyRecordings.todoRecordingsOf(todo.id)).find((r) => r.id === accepted.id)).toMatchObject({ landedSha: null });
    const atB = await gate(b.sha);
    expect(atB).toMatchObject({ met: false });
    expect(atB.detail).toEqual([expect.stringMatching(new RegExp(`^${pays.ref} changed after it was accepted at ${last}: ${todo.ref} landed, so it needs a new acceptance`))]);

    // Then A lands: B's landing named the journey since A's recording ran, so A carries nothing either, and main's waiting row stays.
    const marked = await waitingSince();
    const a = await landIt("a");
    expect(a.state).toBe("landed");
    // A's landing marks the journey again once its carry is decided.
    await settled(marked);
    expect((await storeJourneyRecordings.todoRecordingsOf(todo.id)).find((r) => r.id === accepted.id)).toMatchObject({ landedSha: null });
    expect(await gate(a.sha)).toMatchObject({ met: false, detail: [expect.stringMatching(new RegExp(`^${pays.ref} changed after it was accepted at ${last}: ${todo.ref} landed`))] });
    // And B's commit reads as it did before A landed, but for where main's recording stands: A was the todo's work off main, so landed, the todo holds it no longer (AFK-14355).
    const held = `its new recording waits to be recorded while ${todo.ref}, which names it, is on Activity with work off main`;
    expect(atB.detail?.[0]).toContain(held);
    expect(await gate(b.sha)).toEqual(JSON.parse(JSON.stringify(atB).replaceAll(held, "its new recording waits its turn to be recorded")));
  });

  it("reads the same journeys-accepted line at a version once a landing above it lands, as a confirm after the evaluation does (AFK-7032 criterion 2)", async () => {
    const { pays, todo, branch, recordAndAccept, gate, landIt, settled, waitingSince } = await twoBranches();
    // The order that happened: A, where the recording ran, lands first and carries its Accept.
    await branch("a", "src/a.ts");
    const accepted = await recordAndAccept("a");
    const a = await landIt("a");
    expect(a.state).toBe("landed");
    await vi.waitFor(async () => expect((await storeJourneyRecordings.todoRecordingsOf(todo.id)).find((r) => r.id === accepted.id)).toMatchObject({ landedSha: a.sha }));
    const evaluated = await gate(a.sha);
    expect(evaluated).toMatchObject({ met: true, detail: [`${pays.ref} accepted by someone at ${a.sha.slice(0, 7)}`] });

    // Then the todo's branch B lands above that version. The carry stays where A landed, so the line at A's commit is unchanged.
    await branch("b", "src/b.ts");
    const beforeB = await waitingSince();
    const b = await landIt("b");
    expect(b.state).toBe("landed");
    await settled(beforeB);
    expect((await storeJourneyRecordings.todoRecordingsOf(todo.id)).find((r) => r.id === accepted.id)).toMatchObject({ landedSha: a.sha });
    expect(await gate(a.sha)).toEqual(evaluated);
    // B's own commit reads its landing as a change after the Accept, and main waits to record the journey.
    expect(await gate(b.sha)).toMatchObject({ met: false, label: expect.stringContaining(`${todo.ref} landed, so it needs a new acceptance`) });
  });
});
