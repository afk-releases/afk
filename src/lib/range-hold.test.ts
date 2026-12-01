import { BY_PLATFORM } from "./domain/todos";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RangeReview, ReviewedRange, VerifyFinding } from "./domain/chrome-status";
import type { ListedTodo } from "./domain/todos";

/**
 * What a failed release Verify's fixes hold (AFK-2246): the hold read per
 * target, never stored, so a queued or lapsed later review leaves it and a
 * pass ends it; a fix todo's pane naming the target and what waits on it; a
 * finding another chain's review already filed cited rather than filed
 * again; and the last fix closing telling the asker and the ops manager.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-range-hold-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const told = { roles: [] as { key: string; message: string }[] };

const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/range-reviews")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { heldTargets, heldKey } = await import("./range-hold");
const { heldFixesOf } = await import("./order-read");
const { earlierFixes, recordRangeReview, tellFixedReviews } = await import("./range-review");
// The ops manager's words, as range-review.ts tells them through the seam session-wire.ts sets at boot (AFK-5214).
const { wireSessionFactories } = await import("./session-factories");
wireSessionFactories({
  tellRole: async (_to, key, said) => {
    told.roles.push({ key, message: String(said.message) });
    return { dropped: "none live" };
  },
});
const { sweepRangeReviews } = await import("./range-review-sweep");
const { rangeLine } = await import("./delivery/range-gate");
const { todoNeedsFor } = await import("./todo-maps");
const { rangeVerifyTask } = await import("./wakes");
const { sessionTells } = await import("./session-tells");
const { connection } = await import("./store/bound/connection");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const asked: { todoId: string | null; message: string }[] = [];
beforeEach(() => {
  asked.length = 0;
  told.roles.length = 0;
  vi.spyOn(sessionTells, "tellAsker").mockImplementation(async (asker, message) => {
    asked.push({ todoId: asker.todoId, message: String(message("")) });
    return "told";
  });
});

/** A product with one repo of four commits on main, and its bare copy. */
async function world() {
  const p = await db.createProduct(`hold ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "infra");
  mkdirSync(path.join(repo.localPath, "aws"), { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  const shas: string[] = [];
  for (let i = 0; i < 4; i++) {
    writeFileSync(path.join(repo.localPath, "aws/main.tf"), `# ${i}\n`);
    git(repo.localPath, "add", ".");
    git(repo.localPath, ...AUTHOR, "commit", "-qm", `Change ${i}`);
    shas.push(git(repo.localPath, "rev-parse", "HEAD"));
  }
  await db.setProductRole(p.id, "ops_manager", true);
  const product = (await db.getProduct(p.id))!;
  await prepareBare(bareRepoPath(product.slug, "infra"), repo.localPath);
  const range = (from: number, to: number): ReviewedRange[] => [{ repo: "infra", from: shas[from], to: shas[to], commits: to - from }];
  // When a commit was committed, by git's clock, which a moved test clock doesn't move.
  const committedAt = (i: number) => Date.parse(git(repo.localPath, "show", "-s", "--format=%cI", shas[i]));
  return { product, shas, range, committedAt };
}

const finding = (id: string, why: string): VerifyFinding => ({ id, kind: "verification", severity: "major", rule: "Verification standard", where: "infra aws/main.tf", why, fix: "Fix it.", title: `Fix ${why}` });

/** A review asked by `askedBy`, run by a session of its own: started, so it can record. */
async function review(productId: string, target: string, chain: string, ranges: ReviewedRange[], askedBy: string | null = null) {
  const r = await db.createRangeReview({ productId, chain, target, ranges, askedBy });
  const s = await db.createSession("product", productId, "Verify the range", "verify");
  expect(await db.startRangeReviewRow(r.id, s.id)).toBe(true);
  return { review: r, session: s.id };
}

async function fail(productId: string, target: string, chain: string, ranges: ReviewedRange[], findings: VerifyFinding[], askedBy: string | null = null): Promise<RangeReview> {
  const { session } = await review(productId, target, chain, ranges, askedBy);
  const out = await recordRangeReview(session, { verdict: "send_back", findings });
  if (typeof out === "string") throw new Error(out);
  return out.review;
}

describe("the hold", () => {
  it("is the open fixes of a target's newest failed review, which a queued or lapsed later review leaves and a pass ends", async () => {
    const w = await world();
    const failed = await fail(w.product.id, "stg", "infra", w.range(0, 3), [finding("F1", "one"), finding("F2", "two")]);
    const held = (await heldTargets([w.product.id])).get(heldKey(w.product.id, "stg"))!;
    expect(held).toMatchObject({ target: "stg", reviewId: failed.id });
    expect(held.fixes.map((f) => f.ref)).toEqual(failed.fixTodos);
    // A target nobody failed holds nothing; nor does another product's.
    expect((await heldTargets([w.product.id])).has(heldKey(w.product.id, "prd"))).toBe(false);
    expect((await heldTargets(["no-such-product"])).size).toBe(0);
    expect((await heldTargets()).has(heldKey(w.product.id, "stg"))).toBe(true);

    // A fix closed holds no more.
    const first = (await db.getTodo(failed.fixTodos[0]))!;
    await db.setTodoState(BY_PLATFORM, first.id, "closed", "done");
    expect((await heldTargets([w.product.id])).get(heldKey(w.product.id, "stg"))!.fixes.map((f) => f.ref)).toEqual([failed.fixTodos[1]]);

    // A new evaluation's queued review, and a lapsed one, leave the hold standing.
    await db.createRangeReview({ productId: w.product.id, chain: "infra", target: "stg", ranges: w.range(0, 3), askedBy: null });
    const lapsed = await db.createRangeReview({ productId: w.product.id, chain: "infra", target: "stg", ranges: w.range(0, 3), askedBy: null });
    expect(await db.endRangeReview(lapsed.id, "lapsed", [], "ended")).toBe(true);
    const running = await review(w.product.id, "stg", "infra", w.range(0, 3));
    expect((await heldTargets([w.product.id])).get(heldKey(w.product.id, "stg"))?.fixes).toHaveLength(1);

    // A later review that passes ends it, with nothing stored to undo.
    expect(await recordRangeReview(running.session, { verdict: "pass", findings: [] })).toMatchObject({ outcome: "passed" });
    expect((await heldTargets([w.product.id])).has(heldKey(w.product.id, "stg"))).toBe(false);
  });

  it("leads a fix todo's pane from a delivery wait on its target to the fix: the target and the open todos waiting on it", async () => {
    const w = await world();
    const failed = await fail(w.product.id, "stg", "infra", w.range(0, 3), [finding("F1", "one")]);
    const fix = (await db.getTodo(failed.fixTodos[0]))!;
    const awaiting = await db.createTodo(w.product.id, "Waits on stg", { creator: "agent" });
    await db.setTodoAwait(BY_PLATFORM, awaiting.id, { kind: "delivery", target: "stg", repo: "infra", commit: w.shas[3] });
    const parked = await db.createTodo(w.product.id, "A Do parked on stg", { creator: "agent" });
    await db.setTodoWait(BY_PLATFORM, parked.id, { on: { kind: "delivery", target: "stg", repo: "infra", commit: w.shas[3] }, why: "stg carrying it" });
    const elsewhere = await db.createTodo(w.product.id, "Waits on prd", { creator: "agent" });
    await db.setTodoAwait(BY_PLATFORM, elsewhere.id, { kind: "delivery", target: "prd", repo: "infra", commit: w.shas[3] });

    const needs = (await todoNeedsFor([fix]))[fix.ref];
    expect(needs.holds).toHaveLength(1);
    expect(needs.holds![0]).toMatchObject({ target: "stg", productId: w.product.id, productSlug: w.product.slug, reviewId: failed.id });
    expect(needs.holds![0].waiting.map((t) => t.ref).sort()).toEqual([awaiting.ref, parked.ref].sort());
    // A todo that holds nothing has no holds; nor does a fix once a pass ends its hold.
    expect((await todoNeedsFor([awaiting]))[awaiting.ref]).toBeUndefined();
    const passed = await review(w.product.id, "stg", "infra", w.range(0, 3));
    await recordRangeReview(passed.session, { verdict: "pass", findings: [] });
    expect((await todoNeedsFor([fix]))[fix.ref]).toBeUndefined();
  });
});

describe("the order's pull", () => {
  it("reads a delivery wait on a held target as waiting on its open fixes, until a closed fix or a pass ends it", async () => {
    const w = await world();
    const failed = await fail(w.product.id, "stg", "infra", w.range(0, 3), [finding("F1", "one"), finding("F2", "two")]);
    const parked = await db.createTodo(w.product.id, "A Do parked on stg", { creator: "agent" });
    await db.setTodoWait(BY_PLATFORM, parked.id, { on: { kind: "delivery", target: "stg", repo: "infra", commit: w.shas[3] }, why: "stg carrying it" });
    const fixesOf = async () => {
      const open = (await db.listOpenWork([w.product.id])) as ListedTodo[];
      return (heldFixesOf(open, await heldTargets([w.product.id])).get(parked.id) ?? []).map((t) => t.ref);
    };
    expect(await fixesOf()).toEqual(failed.fixTodos);
    await db.setTodoState(BY_PLATFORM, (await db.getTodo(failed.fixTodos[0]))!.id, "closed", "done");
    expect(await fixesOf()).toEqual([failed.fixTodos[1]]);
    const passed = await review(w.product.id, "stg", "infra", w.range(0, 3));
    await recordRangeReview(passed.session, { verdict: "pass", findings: [] });
    expect(await fixesOf()).toEqual([]);
  });
});

describe("the stuck check's walk (AFK-1924)", () => {
  it("follows a parked Do's delivery wait on a held target to the open fixes nothing will start, in read_upkeep", async () => {
    const { deliveryLeadTools } = await import("./tools/delivery-lead");
    const w = await world();
    await db.setProductRole(w.product.id, "delivery_lead", true);
    const failed = await fail(w.product.id, "stg", "infra", w.range(0, 3), [finding("F1", "one")]);
    const parked = await db.createTodo(w.product.id, "A Do parked on stg", { creator: "agent" });
    await db.setTodoOnActivity(BY_PLATFORM, parked.id, true);
    const row = await db.createSession("todo", parked.id, "Do", "do");
    await db.appendSessionEvent(row.id, "session_ended", { by: "finished" });
    await db.setTodoWait(BY_PLATFORM, parked.id, { on: { kind: "delivery", target: "stg", repo: "infra", commit: w.shas[3] }, why: "stg carrying it" });
    const lead = await db.createSession("product", w.product.id, "Delivery lead", "delivery_lead");
    const read = async () => {
      const tool = deliveryLeadTools(w.product.id, lead.id).find((t) => t.name === "read_upkeep")!;
      return JSON.parse(String(await tool.run({} as never))).stuck as { ref: string; leaf: string; kind: string; why: string }[];
    };
    expect(await read()).toEqual([
      expect.objectContaining({ ref: parked.ref, leaf: failed.fixTodos[0], kind: "unstarted", why: expect.stringMatching(/^it waits on stg, held by the fix/) }),
    ]);
    const passed = await review(w.product.id, "stg", "infra", w.range(0, 3));
    await recordRangeReview(passed.session, { verdict: "pass", findings: [] });
    expect(await read()).toEqual([]);
  });
});

describe("a finding already filed", () => {
  it("is listed in the brief and cited, not filed again, keeping each finding paired with its todo", async () => {
    const w = await world();
    // Another chain's review over commits 1..3 filed F1's fix.
    const earlier = await fail(w.product.id, "hub-infra", "hub-infra", w.range(0, 3), [finding("F1", "the same flaw")]);
    // One over commits that end where this range starts shares none.
    await fail(w.product.id, "old", "old", w.range(0, 1), [finding("F1", "an older flaw")]);

    const { review: r, session } = await review(w.product.id, "hub", "hub", w.range(1, 3));
    const listed = await earlierFixes(r);
    expect(listed.map((e) => e.ref)).toEqual(earlier.fixTodos);
    expect(listed[0]).toMatchObject({ state: "open", target: "hub-infra", chain: "hub-infra", finding: { id: "F1", why: "the same flaw" } });
    const brief = String(rangeVerifyTask(r, undefined, listed));
    expect(brief).toContain(earlier.fixTodos[0]);
    expect(brief).toContain("`cites`");

    // A ref the brief didn't list is refused before anything is recorded.
    const stray = await recordRangeReview(session, { verdict: "send_back", findings: [{ ...finding("F1", "x"), cites: "AFK-99999" }] });
    expect(stray).toMatch(/F1 cites AFK-99999, which your brief doesn't list/);

    const out = await recordRangeReview(session, { verdict: "send_back", findings: [finding("F1", "a new flaw"), { ...finding("F2", "the same flaw"), cites: earlier.fixTodos[0] }] });
    if (typeof out === "string") throw new Error(out);
    expect(out.review.fixTodos).toHaveLength(2);
    expect(out.review.fixTodos[1]).toBe(earlier.fixTodos[0]);
    expect((await db.getTodo(out.review.fixTodos[0]))!.title).toBe("Fix a new flaw");
    // One todo filed, not two.
    expect((await db.listOpenTodosForProduct(w.product.id)).filter((t) => t.title === "Fix the same flaw")).toHaveLength(1);
    const line = rangeLine(out.review, "2 commits");
    expect(line.detail).toEqual([expect.stringMatching(new RegExp(`^F1 .* ${out.review.fixTodos[0]}: a new flaw`)), expect.stringMatching(new RegExp(`^F2 .* ${earlier.fixTodos[0]}: the same flaw`))]);
    // The cited fix holds both targets.
    const held = await heldTargets([w.product.id]);
    expect(held.get(heldKey(w.product.id, "hub"))!.fixes.map((f) => f.ref)).toContain(earlier.fixTodos[0]);
    expect(held.get(heldKey(w.product.id, "hub-infra"))!.fixes.map((f) => f.ref)).toEqual(earlier.fixTodos);
  });
});

describe("the earlier fixes a brief reads (AFK-8983)", () => {
  const createdAt = (id: string, at: string) => connection.db.prepare("UPDATE range_reviews SET created_at = ? WHERE id = ?").run(at, id);
  /** A failed review with a fix ref of its own, recorded without a session: what the read sees. */
  async function failedRow(productId: string, target: string, ranges: ReviewedRange[], ref: string) {
    const r = await db.createRangeReview({ productId, chain: target, target, ranges, askedBy: null });
    expect(await db.endRangeReview(r.id, "failed", [finding("F1", target)], null)).toBe(true);
    await db.setRangeReviewFixes(r.id, [ref]);
    return r;
  }
  const hoursBefore = (ms: number, h: number) => new Date(ms - h * 3_600_000).toISOString();

  it("finds a sharing review's fix behind more than 50 newer failed reviews with fixes", async () => {
    const w = await world();
    const wanted = await fail(w.product.id, "oldest", "oldest", w.range(0, 3), [finding("F1", "the wanted flaw")]);
    await createdAt(wanted.id, hoursBefore(w.committedAt(1), 0.5));
    // 51 newer failed reviews whose ranges end where this one starts, so share nothing.
    for (let i = 0; i < 51; i++) await failedRow(w.product.id, `newer-${i}`, w.range(0, 1), `AFK-NEWER-${i}`);
    const failedRows = (await connection.db.prepare("SELECT count(*)::int AS n FROM range_reviews WHERE product_id = ? AND state = 'failed'").get(w.product.id)) as { n: number };
    expect(failedRows.n).toBe(52);

    const { review: r } = await review(w.product.id, "hub", "hub", w.range(1, 3));
    expect((await earlierFixes(r)).map((e) => e.ref)).toEqual(wanted.fixTodos);
  });

  it("leaves out a review made before an hour ahead of the range's start commit, though its range shares", async () => {
    const w = await world();
    const old = await fail(w.product.id, "old", "old", w.range(0, 3), [finding("F1", "an old flaw")]);
    await createdAt(old.id, hoursBefore(w.committedAt(1), 2));
    const recent = await fail(w.product.id, "recent", "recent", w.range(0, 3), [finding("F1", "a recent flaw")]);
    await createdAt(recent.id, hoursBefore(w.committedAt(1), 0.5));

    const { review: r } = await review(w.product.id, "hub", "hub", w.range(1, 3));
    expect((await earlierFixes(r)).map((e) => e.ref)).toEqual(recent.fixTodos);
  });

  it("reads unbounded where a range's start can't be read: a sha the bare copy lacks, or none", async () => {
    const w = await world();
    const old = await fail(w.product.id, "old", "old", w.range(0, 3), [finding("F1", "an old flaw")]);
    await createdAt(old.id, hoursBefore(w.committedAt(1), 48));

    for (const from of ["f".repeat(40), ""]) {
      const { review: r } = await review(w.product.id, "hub", "hub", [{ repo: "infra", from, to: w.shas[3], commits: 2 }]);
      expect((await earlierFixes(r)).map((e) => e.ref)).toEqual(old.fixTodos);
    }
    // One readable range with one unreadable still reads unbounded.
    const { review: mixed } = await review(w.product.id, "hub", "hub", [...w.range(1, 3), { repo: "infra", from: "", to: w.shas[3], commits: 3 }]);
    expect((await earlierFixes(mixed)).map((e) => e.ref)).toEqual(old.fixTodos);
  });
});

describe("the last fix closing", () => {
  it("tells the asker and the ops manager once every fix has closed as done, once, and not before", async () => {
    const w = await world();
    const work = await db.createTodo(w.product.id, "The work the delivery holds", { creator: "agent" });
    const asker = await db.createSession("todo", work.id, "Do", "do");
    const failed = await fail(w.product.id, "stg", "infra", w.range(0, 3), [finding("F1", "one"), finding("F2", "two")], asker.id);
    asked.length = 0;
    told.roles.length = 0;
    const tick = async () => (await sweepRangeReviews(Date.now(), async () => false)).fixed.filter((id) => id === failed.id);

    const [a, b] = await Promise.all(failed.fixTodos.map(async (ref) => (await db.getTodo(ref))!));
    await db.setTodoState(BY_PLATFORM, a.id, "closed", "done");
    expect(await tick()).toEqual([]);
    // Won't do isn't fixed.
    await db.setTodoState(BY_PLATFORM, b.id, "closed", "wont_do");
    expect(await tick()).toEqual([]);
    expect(asked).toHaveLength(0);
    await db.setTodoState(BY_PLATFORM, b.id, "open");
    await db.setTodoState(BY_PLATFORM, b.id, "closed", "done");
    expect(await tick()).toEqual([failed.id]);
    expect(asked).toEqual([{ todoId: work.id, message: expect.stringContaining("Every fix the release Verify of the range to stg") }]);
    expect(told.roles).toEqual([{ key: `range_review_fixed:${failed.id}`, message: expect.stringContaining(failed.fixTodos.join(", ")) }]);
    // Told once, whatever sweeps follow.
    expect(await tick()).toEqual([]);
    expect(asked).toHaveLength(1);
  });

  it("tells nothing for a review a later one superseded, and at once where every finding cites a fix already closed as done", async () => {
    const w = await world();
    const earlier = await fail(w.product.id, "hub-infra", "hub-infra", w.range(0, 3), [finding("F1", "the same flaw")]);
    // A later fail of the same target supersedes it: its fixes closing tell nothing of the earlier.
    const newer = await fail(w.product.id, "hub-infra", "hub-infra", w.range(0, 3), [finding("F1", "another flaw")]);
    await db.setTodoState(BY_PLATFORM, (await db.getTodo(earlier.fixTodos[0]))!.id, "closed", "done");
    expect((await tellFixedReviews(w.product.id))).toEqual([]);
    told.roles.length = 0;
    const later = await fail(w.product.id, "hub", "hub", w.range(1, 3), [{ ...finding("F1", "the same flaw"), cites: earlier.fixTodos[0] }]);
    expect(told.roles.map((t) => t.key)).toEqual([`range_review_failed:${later.id}`, `range_review_fixed:${later.id}`]);
    expect(newer.fixTodos).toHaveLength(1);
  });
});
