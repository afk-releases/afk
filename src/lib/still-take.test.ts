import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Check } from "./checks";
import type { CheckPlace } from "./check-place";
import { recordEnv } from "./check-place/shared";
import * as storeLandings from "./store/bound/landings";
import * as storeProducts from "./store/bound/products";
import * as storeSettings from "./store/bound/settings";
import * as storeStills from "./store/bound/stills";
import * as storeTodoWrites from "./store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { bareRepoPath } from "./git-remote";
import { blobEvents } from "./journey-record";
import { stillPath } from "./repo-path";
import { imageKind, readStillRun } from "./still-blob";
import { criteriaOf, openStillFix, stillCheck, stillLineOf, STILLS_SINCE, stillsSettled, sweepStills } from "./still-take";

/*
 * A todo's still, taken after it lands (AFK-1866): the criteria's `Still:`
 * line, the run that takes it, the attachment read from a real blob report,
 * and the sweep from a named still to a taken one, a failed one, or a landed
 * todo that named none.
 */

/** A blob report Playwright 1.64.1 wrote of a test that attached its screenshot twice: inline as `still`, and from a file as `still-path`. */
const FIXTURE = new URL("./fixtures/playwright-still-blob.zip", import.meta.url).pathname;
/** A one-pixel PNG. */
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const TEST = { file: "e2e/s.spec.js", name: "the order form, empty" };

/** Whichever place a product is given here, keyed by its id; the real one otherwise. */
const places = vi.hoisted(() => ({ of: new Map<string, unknown>() }));
vi.mock("./check-place", async (actual) => {
  const real = await actual<typeof import("./check-place")>();
  return { ...real, placeFor: (p: { id: string } | null) => ((p && places.of.get(p.id)) as ReturnType<typeof real.placeFor> | undefined) ?? real.placeFor(p as never) };
});

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const scratch = () => {
  const d = mkdtempSync(path.join(tmpdir(), "afk-still-"));
  made.push(d);
  return d;
};

describe("a todo's Still: line", () => {
  it("is read numbered or not, in any case, as the words after its label", () => {
    expect(stillLineOf("1. It works.\n2. Still: the order form, empty\nSetup: seed")).toBe("the order form, empty");
    expect(stillLineOf("still :  the board at 390pt ")).toBe("the board at 390pt");
    expect(stillLineOf("Journey: FIX-1\nNo journey: a build change")).toBeNull();
    expect(stillLineOf(null)).toBeNull();
  });
});

describe("a still's run", () => {
  const check = { name: "e2e", run: "npx playwright test -c e2e", report: "test-results/e2e.json", handsBack: ["x"], paths: ["e2e/**"] } as unknown as Check;

  it("is the named check with only the test picked out, and the blob reporter beside the list one", () => {
    expect(stillCheck(check, { file: "e2e/order.spec.js", name: "a guest's (empty) order" })).toMatchObject({
      run: "npx playwright test -c e2e 'e2e/order\\.spec\\.js' --grep 'a guest'\\''s \\(empty\\) order$' --reporter=list,blob",
      report: null,
      handsBack: null,
      paths: null,
    });
  });

  it("preloads nothing of afk's, so no cursor shows in the screenshot", () => {
    expect(recordEnv({ NODE_OPTIONS: "--max-old-space-size=2048" }, false)).toEqual({ NODE_OPTIONS: "--max-old-space-size=2048", PLAYWRIGHT_BLOB_OUTPUT_DIR: "/afk-record/blob" });
    expect(recordEnv({}).NODE_OPTIONS).toBe("--require /afk-kit/preload.cjs");
  });
});

describe("the attachment, read from a real blob report", () => {
  const out = () => {
    const o = scratch();
    mkdirSync(path.join(o, "blob"));
    copyFileSync(FIXTURE, path.join(o, "blob", "report-1.zip"));
    return o;
  };

  it("finds the test's last attempt, how it ended, and its attachment by name, inline or a file in the zip", async () => {
    const events = await blobEvents(out());
    const inline = readStillRun(events, TEST, "still")!;
    expect(inline.status).toBe("passed");
    expect(inline.attachment).toMatchObject({ name: "still", contentType: "image/png" });
    expect(imageKind(Buffer.from(inline.attachment!.base64!, "base64"))).toEqual({ ext: "png", mediaType: "image/png" });
    expect(readStillRun(events, TEST, "still-path")!.attachment).toMatchObject({ name: "still-path", path: expect.stringMatching(/^resources\/[0-9a-f]+\.png$/) });
    expect(readStillRun(events, TEST, "missing")!.attachment).toBeNull();
    expect(readStillRun(events, { file: TEST.file, name: "another" }, "still")).toBeNull();
  });

  it("knows an image by its first bytes, never by what it claims", () => {
    expect(imageKind(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toEqual({ ext: "jpg", mediaType: "image/jpeg" });
    expect(imageKind(Buffer.from("RIFF0000WEBPVP8 "))).toEqual({ ext: "webp", mediaType: "image/webp" });
    expect(imageKind(Buffer.from("<svg onload=alert(1)>"))).toBeNull();
  });
});

/* ---------- the sweep ---------- */

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

const CHECKS = "checks:\n  e2e:\n    image: mcr.microsoft.com/playwright:v1.64.1-noble\n    run: npx playwright test\n";

/** A product with one repo whose main declares an `e2e` check, a todo whose criteria name `Still:`, and its landing landed. */
async function world(criteria = "1. The form is empty.\nStill: the order form, empty") {
  const product = (await storeProducts.createProduct(`stills ${Math.random().toString(36).slice(2)}`))!;
  await storeProducts.createProductRepo(product.id, "app");
  const work = scratch();
  git(work, "init", "-q", "-b", "main");
  mkdirSync(path.join(work, ".afk"));
  writeFileSync(path.join(work, ".afk", "checks.yaml"), CHECKS);
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "Checks");
  const sha = git(work, "rev-parse", "HEAD");
  const bare = bareRepoPath(product.slug, "app");
  mkdirSync(path.dirname(bare), { recursive: true });
  execFileSync("git", ["clone", "-q", "--bare", work, bare], { cwd: tmpdir() });
  const todo = await storeTodoWrites.createTodo(product.id, "The order form, empty", BY_HUMAN);
  await storeProducts.setTodoAcceptance(BY_PLATFORM, todo.id, criteria);
  const land = async () => {
    const l = await storeLandings.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: todo.ref, branch: "form", headSha: sha });
    await storeLandings.updateLanding(l.id, { state: "landed", landedSha: sha });
    return l;
  };
  return { product: (await storeProducts.getProduct(product.id))!, todo, sha, land };
}

/** A place whose still runs leave the fixture's blob report, or nothing. */
function place(product: { id: string }, leaves: "report" | "nothing" | "cell" | "cell-nothing" | "no-room", room: () => string | null = () => "") {
  const ran: { sha: string; run: string | null; kit: string | null }[] = [];
  const p = {
    where: "cell",
    recordRoom: async () => room(),
    record: async (ctx, _file, check, mounts) => {
      ran.push({ sha: ctx.sha, run: check.run, kit: mounts.kit });
      if (leaves === "no-room") return { state: "error", output: "[afk] its cell's checks namespace had no room for its pod for 30 min", room: true };
      // A cell takes the still where it ran, and hands back only the image and what it came to (AFK-3519).
      if (leaves === "cell") {
        writeFileSync(path.join(mounts.out, "still"), Buffer.from(PNG_1PX, "base64"));
        return { state: "passed", output: "ran in a cell", still: { kind: "taken", ext: "png", mediaType: "image/png" } };
      }
      if (leaves === "cell-nothing") return { state: "passed", output: "[afk] its recording never reached the hub", still: null };
      if (leaves === "report") {
        mkdirSync(path.join(mounts.out, "blob"), { recursive: true });
        copyFileSync(FIXTURE, path.join(mounts.out, "blob", "report-1.zip"));
      }
      return { state: leaves === "report" ? "passed" : "failed", output: "ran" };
    },
  } as Partial<CheckPlace> as CheckPlace;
  places.of.set(product.id, p);
  return ran;
}

const name = (w: Awaited<ReturnType<typeof world>>, attachment = "still-path") =>
  storeStills.nameStill({ productId: w.product.id, todoId: w.todo.id, todoRef: w.todo.ref, repoName: "app", line: "the order form, empty", check: "e2e", test: TEST, attachment, sessionId: null });

describe("the stills sweep", () => {
  it("waits for the todo's landing, then takes the still at the landed commit with nothing of afk's preloaded, and keeps the screenshot", async () => {
    const w = await world();
    const ran = place(w.product, "report");
    const only = { productId: w.product.id };
    const named = await name(w);
    expect(await sweepStills(only)).toBeNull();
    await w.land();
    expect(await sweepStills(only)).toBe(w.todo.ref);
    await stillsSettled();
    expect(ran).toEqual([{ sha: w.sha, run: "npx playwright test 'e2e/s\\.spec\\.js' --grep 'the order form, empty$' --reporter=list,blob", kit: null }]);
    const still = (await storeStills.getStill(named.id))!;
    expect(still).toMatchObject({ state: "taken", sha: w.sha, mediaType: "image/png", file: `${named.id}.png` });
    expect(imageKind(readFileSync(stillPath(still.file!)))).toEqual({ ext: "png", mediaType: "image/png" });
    expect(await storeStills.stillsWaiting([w.product.id])).toEqual([expect.objectContaining({ id: named.id, todoRef: w.todo.ref, todoTitle: "The order form, empty", line: "the order form, empty", sha: w.sha })]);
    expect(await sweepStills(only)).toBeNull();
  });

  it("keeps the image a cell took where it ran, and reads nothing else (AFK-3519)", async () => {
    const w = await world();
    place(w.product, "cell");
    const named = await name(w);
    await w.land();
    await sweepStills({ productId: w.product.id });
    await stillsSettled();
    const still = (await storeStills.getStill(named.id))!;
    expect(still).toMatchObject({ state: "taken", mediaType: "image/png", file: `${named.id}.png` });
    expect(readFileSync(stillPath(still.file!)).equals(Buffer.from(PNG_1PX, "base64"))).toBe(true);
  });

  it("takes a still only while its cell has room, and puts one its pod found no room for back in its place, never failed (AFK-8989)", async () => {
    const w = await world();
    let room: string | null = null;
    const ran = place(w.product, "no-room", () => room);
    const only = { productId: w.product.id };
    const named = await name(w);
    await w.land();
    expect(await sweepStills(only)).toBeNull();
    expect(ran).toEqual([]);
    room = "cell-1";
    expect(await sweepStills(only)).toBe(w.todo.ref);
    await stillsSettled();
    expect(ran).toHaveLength(1);
    expect(await storeStills.getStill(named.id)).toMatchObject({ state: "named", error: null });
    place(w.product, "cell", () => "cell-1");
    expect(await sweepStills(only)).toBe(w.todo.ref);
    await stillsSettled();
    expect(await storeStills.getStill(named.id)).toMatchObject({ state: "taken" });
  });

  it("fails a still whose image didn't come back from its cell, saying so (AFK-3519)", async () => {
    const w = await world();
    place(w.product, "cell-nothing");
    const named = await name(w);
    await w.land();
    await sweepStills({ productId: w.product.id });
    await stillsSettled();
    expect((await storeStills.getStill(named.id))!.error).toContain("its run's still didn't come back from where it ran (it passed):\n[afk] its recording never reached the hub");
  });

  it("takes an inline attachment too", async () => {
    const w = await world();
    place(w.product, "report");
    const named = await name(w, "still");
    await w.land();
    await sweepStills({ productId: w.product.id });
    await stillsSettled();
    expect(existsSync(stillPath((await storeStills.getStill(named.id))!.file!))).toBe(true);
  });

  it("fails a still whose test left no such attachment, and keeps one fix todo for it, out of the Inbox", async () => {
    const w = await world();
    place(w.product, "report");
    const named = await name(w, "the-wrong-name");
    await w.land();
    await sweepStills({ productId: w.product.id });
    await stillsSettled();
    const still = (await storeStills.getStill(named.id))!;
    expect(still.state).toBe("failed");
    expect(still.error).toContain("attached nothing named the-wrong-name");
    const fix = (await storeProducts.getTodo(still.fixRef!))!;
    expect(fix.title).toBe(`Take ${w.todo.ref}'s still`);
    expect(fix.body).toContain(`- **Still:** ${named.id}`);
    expect(fix.filerPart).toBe("still_taker");
    // Its next failure finds it by its body, whatever its title says (AFK-11295).
    expect((await openStillFix(w.product.id, still))?.id).toBe(fix.id);
    expect(await storeStills.stillsWaiting([w.product.id])).toEqual([]);
  });

  it("gives a fix todo the still's line as its criteria, so its own Do names the still and takes it at main's head, landing nothing (AFK-5043)", async () => {
    const w = await world("1. The form is empty.\n2. Setup: seed an order\nStill: the order form, empty");
    place(w.product, "report");
    const only = { productId: w.product.id };
    const failed = await name(w, "the-wrong-name");
    await w.land();
    await sweepStills(only);
    await stillsSettled();
    const fix = (await storeProducts.getTodo((await storeStills.getStill(failed.id))!.fixRef!))!;
    expect(fix.acceptance).toBe(`1. The product's own test takes the screen ${w.todo.ref}'s still names, and a person accepts it in the Inbox.\nSetup: seed an order\nStill: the order form, empty`);
    expect(fix.body).toContain("Where main already carries the test, that branch is at main's head and nothing lands.");

    // Its Do names the still (name_still reads the criteria), pushes a branch at main's head, and record_journeys takes it there.
    const line = stillLineOf(await criteriaOf(fix.ref));
    expect(line).toBe("the order form, empty");
    const named = await storeStills.nameStill({ productId: w.product.id, todoId: fix.id, todoRef: fix.ref, repoName: "app", line, check: "e2e", test: TEST, attachment: "still-path", sessionId: null });
    git(bareRepoPath(w.product.slug, "app"), "update-ref", `refs/heads/s/${fix.ref}/still`, w.sha);
    const { recordTodo } = await import("./todo-accepts");
    expect((await recordTodo(w.product, "app", fix, "still", w.sha)).queued).toEqual([`${fix.ref}'s still`]);
    expect(await sweepStills(only)).toBe(fix.ref);
    await stillsSettled();
    expect(await storeStills.getStill(named.id)).toMatchObject({ state: "taken", branch: "still", sha: w.sha, landingId: null });
    expect(await storeStills.stillsWaiting([w.product.id])).toEqual([expect.objectContaining({ id: named.id, todoRef: fix.ref, line: "the order form, empty" })]);
  });

  it("gives an open fix todo filed with no criteria the still's line as its criteria, and leaves criteria written since alone (AFK-5443)", async () => {
    const w = await world("1. The form is empty.\nSetup: seed an order\nStill: the order form, empty");
    place(w.product, "report");
    const only = { productId: w.product.id };
    const failed = await name(w, "the-wrong-name");
    await w.land();
    await sweepStills(only);
    await stillsSettled();
    const ref = (await storeStills.getStill(failed.id))!.fixRef!;
    const fix = (await storeProducts.getTodo(ref))!;
    // As one filed before AFK-5043 was: no criteria.
    await storeProducts.setTodoAcceptance(BY_PLATFORM, fix.id, "");
    expect((await storeProducts.getTodo(ref))!.acceptance).toBeNull();
    await sweepStills(only);
    const backfilled = (await storeProducts.getTodo(ref))!.acceptance;
    expect(backfilled).toBe(`1. The product's own test takes the screen ${w.todo.ref}'s still names, and a person accepts it in the Inbox.\nSetup: seed an order\nStill: the order form, empty`);
    expect(stillLineOf(await criteriaOf(ref))).toBe("the order form, empty");

    // Criteria written since stand, and a closed fix todo is left as it closed.
    await storeProducts.setTodoAcceptance(null, fix.id, "1. Rewritten.\nStill: the order form, rewritten");
    await sweepStills(only);
    expect((await storeProducts.getTodo(ref))!.acceptance).toBe("1. Rewritten.\nStill: the order form, rewritten");
    await storeProducts.setTodoAcceptance(BY_PLATFORM, fix.id, "");
    await storeTodoWrites.setTodoState(BY_PLATFORM, fix.id, "closed", "wont_do");
    await sweepStills(only);
    expect((await storeProducts.getTodo(ref))!.acceptance).toBeNull();
  });

  it("writes a fix todo's criteria only where it is still open with none, so a write or a close since the sweep read it stands (AFK-5443)", async () => {
    const w = await world();
    const open = await storeTodoWrites.createTodo(w.product.id, "A fix todo", BY_HUMAN);
    // A person's criteria, written after the sweep read the todo as having none.
    await storeProducts.setTodoAcceptance(null, open.id, "1. A person's.\nStill: as a person wrote it");
    expect(await storeProducts.setTodoAcceptance(BY_PLATFORM, open.id, "1. The platform's.\nStill: x", { onlyWhereNone: true })).toBeNull();
    expect((await storeProducts.getTodo(open.id))!.acceptance).toBe("1. A person's.\nStill: as a person wrote it");
    // A close since the read.
    const closed = await storeTodoWrites.createTodo(w.product.id, "Another fix todo", BY_HUMAN);
    await storeTodoWrites.setTodoState(BY_PLATFORM, closed.id, "closed", "wont_do");
    expect(await storeProducts.setTodoAcceptance(BY_PLATFORM, closed.id, "1. The platform's.\nStill: x", { onlyWhereNone: true })).toBeNull();
    expect((await storeProducts.getTodo(closed.id))!.acceptance).toBeNull();
    // Open with none: written.
    const none = await storeTodoWrites.createTodo(w.product.id, "A third fix todo", BY_HUMAN);
    expect((await storeProducts.setTodoAcceptance(BY_PLATFORM, none.id, "1. The platform's.\nStill: x", { onlyWhereNone: true }))?.acceptance).toBe("1. The platform's.\nStill: x");
  });

  it("fails a still whose run never ran its test", async () => {
    const w = await world();
    place(w.product, "nothing");
    const named = await name(w);
    await w.land();
    await sweepStills({ productId: w.product.id });
    await stillsSettled();
    expect((await storeStills.getStill(named.id))!.error).toContain("its run never ran the test the order form, empty (it failed):\nran");
  });

  it("finds a landed todo whose criteria name Still: and that named none, once it has closed, and keeps a fix todo for it", async () => {
    await storeSettings.setSetting(STILLS_SINCE, new Date(Date.now() - 60_000).toISOString());
    const w = await world();
    const plain = await world("1. It works.\nJourney: none");
    await w.land();
    await plain.land();
    await sweepStills({ productId: w.product.id });
    expect(await storeStills.stillsOfTodos([w.todo.id])).toEqual([]);
    await storeTodoWrites.setTodoState(BY_PLATFORM, w.todo.id, "closed", "done");
    await storeTodoWrites.setTodoState(BY_PLATFORM, plain.todo.id, "closed", "done");
    for (const p of [w, plain]) await sweepStills({ productId: p.product.id });
    const [still] = await storeStills.stillsOfTodos([w.todo.id]);
    expect(still).toMatchObject({ state: "failed", line: "the order form, empty", sha: w.sha });
    expect(still.error).toMatch(/^never named/);
    const fix = (await storeProducts.getTodo(still.fixRef!))!;
    expect(fix.body).toContain("Its Do named no still (`name_still`) before it landed.");
    expect(stillLineOf(fix.acceptance)).toBe("the order form, empty");
    expect(await storeStills.stillsOfTodos([plain.todo.id])).toEqual([]);
    await sweepStills({ productId: w.product.id });
    expect(await storeStills.stillsOfTodos([w.todo.id])).toHaveLength(1);
  });

  it("takes a still queued at the todo's branch head before it lands, puts it to a person naming the todo, and never takes it again after landing (AFK-5505)", async () => {
    const w = await world();
    const ran = place(w.product, "cell");
    const only = { productId: w.product.id };
    const named = await name(w);
    // The Do's branch, as afk's remote holds it.
    const bare = bareRepoPath(w.product.slug, "app");
    git(bare, "update-ref", `refs/heads/s/${w.todo.ref}/form`, w.sha);
    const { recordTodo, todoAccepts, allAccepted } = await import("./todo-accepts");
    const { queued, accepts } = await recordTodo(w.product, "app", w.todo, "form", w.sha);
    expect(queued).toEqual([`${w.todo.ref}'s still`]);
    expect(accepts.owed).toEqual([expect.objectContaining({ kind: "still", state: "pending" })]);
    expect(await sweepStills(only)).toBe(w.todo.ref);
    await stillsSettled();
    expect(ran.map((r) => r.sha)).toEqual([w.sha]);
    expect(await storeStills.getStill(named.id)).toMatchObject({ state: "taken", branch: "form", sha: w.sha, landingId: null });
    expect(await storeStills.stillsWaiting([w.product.id])).toEqual([expect.objectContaining({ id: named.id, todoRef: w.todo.ref, branch: "form" })]);
    expect((await todoAccepts(w.product, "app", w.todo, w.sha)).owed[0].state).toBe("waiting");

    // A Redirect goes to the todo's Do, never the product manager or an exploration.
    const { acceptStillAsPerson, redirectStillAsPerson } = await import("./still-answer");
    const told: string[] = [];
    const world2 = { tellManager: async () => { throw new Error("not the product manager"); }, startExploration: async () => { throw new Error("not an exploration"); }, tellDo: async (_t: string, m: string) => void told.push(m) };
    const redirected = await redirectStillAsPerson(w.product.id, named.id, { words: "the total is cut off" }, { by: null, as: "person" }, world2);
    expect(redirected).toMatchObject({ ok: true, sentTo: "do" });
    expect(told[0]).toContain('"the total is cut off"');
    expect((await todoAccepts(w.product, "app", w.todo, w.sha)).owed[0]).toMatchObject({ state: "redirected", redirect: { words: "the total is cut off" } });

    // Taken again on the Do's next call, at the same head, and accepted: the landing may go ahead.
    await recordTodo(w.product, "app", w.todo, "form", w.sha);
    expect(await sweepStills(only)).toBe(w.todo.ref);
    await stillsSettled();
    const again = (await storeStills.stillsOfTodos([w.todo.id])).find((x) => x.id !== named.id)!;
    expect(again).toMatchObject({ state: "taken", branch: "form", check: "e2e", attachment: "still-path" });
    expect(await acceptStillAsPerson(w.product.id, again.id, { by: null, as: "person" })).toMatchObject({ ok: true });
    expect(allAccepted(await todoAccepts(w.product, "app", w.todo, w.sha))).toBe(true);

    // Landed, nothing is taken again.
    await w.land();
    expect(await sweepStills(only)).toBeNull();
    expect(await storeStills.stillsOfTodos([w.todo.id])).toHaveLength(2);
  });

  it("starts no queued or named still whose todo closed as won't do, and takes it again once the todo is reopened (AFK-11229)", async () => {
    const w = await world();
    const ran = place(w.product, "cell");
    const only = { productId: w.product.id };
    const queued = await name(w);
    expect(await storeStills.queueStill({ todoId: w.todo.id, repoName: "app", branch: "form", sha: w.sha })).toMatchObject({ state: "queued" });
    const dropped = await world();
    place(dropped.product, "cell");
    const named = await name(dropped);
    await dropped.land();
    await storeTodoWrites.setTodoState(BY_PLATFORM, w.todo.id, "closed", "wont_do");
    await storeTodoWrites.setTodoState(BY_PLATFORM, dropped.todo.id, "closed", "wont_do");
    expect([await sweepStills(only), await sweepStills({ productId: dropped.product.id })]).toEqual([null, null]);
    expect(ran).toEqual([]);
    expect([(await storeStills.getStill(queued.id))?.state, (await storeStills.getStill(named.id))?.state]).toEqual(["queued", "named"]);

    await storeTodoWrites.setTodoState(BY_PLATFORM, dropped.todo.id, "open");
    expect(await sweepStills({ productId: dropped.product.id })).toBe(dropped.todo.ref);
    await stillsSettled();
  });
});
