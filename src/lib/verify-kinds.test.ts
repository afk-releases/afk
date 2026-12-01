import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDoc } from "@/lib/store/bound/docs";
import { productSessionName } from "@/lib/session-name";
import { completeJourneys, recordJourneyRuns } from "@/lib/store/bound/journey-runs";
import { addJourney } from "@/lib/store/bound/journeys";
import { createLanding, updateLanding } from "@/lib/store/bound/landings";
import { createPlanVerification, planVerificationsOf, setPlanVerificationSession } from "@/lib/store/bound/plan-verifications";
import { untoldDoMessagesFor } from "@/lib/store/bound/do-messages";
import { createProduct } from "@/lib/store/bound/products";
import { createRangeReview, startRangeReviewRow } from "@/lib/store/bound/range-reviews";
import { createSession, sessionVerifyKindOf, setSessionVerifyKind } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { createVerification, endVerification, startVerification, verificationsOf } from "@/lib/store/bound/verifications";
import { BY_HUMAN } from "@/lib/domain/todos";
import { roundOfSession, VERIFY_ADAPTERS } from "./verify-kinds";
import { VERIFY_KINDS } from "./verify-rounds";

/* AFK-2008: which kind of Verify a session is, asked in one place, and each kind's adapter. */

let n = 0;

async function aChangeRound() {
  const product = await createProduct(`Kinds ${++n} ${Math.random()}`);
  const todo = await createTodo(product.id, "Change it", BY_HUMAN);
  const v = await createVerification({
    productId: product.id,
    todoId: todo.id,
    doSessionId: "the-do",
    repoName: "app",
    branch: "b",
    headSha: "a".repeat(40),
    patchId: "p".repeat(40),
    messagesId: "m".repeat(64),
    round: 1,
    proof: "ran it",
    disputes: [],
    rulings: [],
  });
  const session = await createSession("product", product.id, "Verify", "verify");
  return { product, todo, v, session };
}

describe("roundOfSession", () => {
  it("reads the table its start's kind names", async () => {
    const { todo, v, session } = await aChangeRound();
    await setSessionVerifyKind(session.id, "change");
    await startVerification(v.id, session.id);
    expect(await sessionVerifyKindOf(session.id)).toBe("change");
    expect(await roundOfSession(session.id)).toMatchObject({ kind: "change", round: { id: v.id, state: "running" }, subject: { todoId: todo.id } });
  });

  it("trusts the kind written over the tables: one written as a plan's reads no Do's round", async () => {
    const { v, session } = await aChangeRound();
    await setSessionVerifyKind(session.id, "plan");
    await startVerification(v.id, session.id);
    expect(await roundOfSession(session.id)).toBeNull();
  });

  it("finds a row written with no kind, as a hub's old leader writes one, by the table holding its round", async () => {
    const product = await createProduct(`Kinds ${++n} ${Math.random()}`);
    const exploration = await createSession("product", product.id, "Plan it");
    const p = await createPlanVerification({ productId: product.id, explorationSessionId: exploration.id, docId: "d", designId: null, contentKey: "doc:x", round: 1, context: "", rulings: [] });
    const ofPlan = await createSession("product", product.id, "Verify", "verify");
    await setPlanVerificationSession(p.id, ofPlan.id);
    const r = await createRangeReview({ productId: product.id, chain: "hub", target: "hub", ranges: [{ repo: "app", from: "a".repeat(40), to: "b".repeat(40), commits: 2 }], askedBy: null });
    const ofRange = await createSession("product", product.id, "Verify", "verify");
    await startRangeReviewRow(r.id, ofRange.id);
    expect(await sessionVerifyKindOf(ofPlan.id)).toBeNull();
    expect(await roundOfSession(ofPlan.id)).toMatchObject({ kind: "plan", round: { id: p.id }, subject: { explorationSessionId: exploration.id } });
    expect(await roundOfSession(ofRange.id)).toMatchObject({ kind: "range", round: { id: r.id }, subject: { target: "hub" } });
    expect(await roundOfSession(exploration.id)).toBeNull();
  });
});

describe("each kind's adapter", () => {
  it.each([
    ["change", "afk:verify", "ceiling", "requeue"],
    ["plan", "afk:verify-plan", "now", "lapse"],
    ["range", "afk:verify-range", "now", "requeue"],
  ] as const)("%s runs %s, is admitted %s, and on a failed start does %s", (kind, skill, admission, undo) => {
    expect(VERIFY_ADAPTERS[kind]).toMatchObject({ kind, skill, admission, undo });
  });

  it("is one per kind", () => {
    expect(Object.keys(VERIFY_ADAPTERS).sort()).toEqual([...VERIFY_KINDS].sort());
  });

  it("claims a queued round once, and requeues it when its start fails, noting why for its Do once (AFK-5298)", async () => {
    const { todo, v, session } = await aChangeRound();
    const why = "its runner in Acme's cell did not say hello within 20 min";
    expect(await VERIFY_ADAPTERS.change.claim(v, session.id)).toBe(true);
    expect(await VERIFY_ADAPTERS.change.claim(v, session.id)).toBe(false);
    await VERIFY_ADAPTERS.change.release(v, session.id, why);
    const again = await createSession("product", v.productId, "Verify", "verify");
    expect(await VERIFY_ADAPTERS.change.claim(v, again.id)).toBe(true);
    await VERIFY_ADAPTERS.change.release(v, again.id, why);
    expect((await verificationsOf(todo.id))[0]).toMatchObject({ state: "queued", sessionId: null });
    const notes = await untoldDoMessagesFor(todo.id);
    expect(notes).toHaveLength(1);
    expect(notes[0].message).toContain(`Round 1 of your Verify did not start: ${why}.`);
    expect(notes[0].message).not.toMatch(/without recording a verdict/);
  });

  it("lapses a plan round whose start fails with why, never as one that ended without a verdict (AFK-5298)", async () => {
    const product = await createProduct(`Kinds ${++n} ${Math.random()}`);
    const exploration = await createSession("product", product.id, "Plan it");
    const p = await createPlanVerification({ productId: product.id, explorationSessionId: exploration.id, docId: "d", designId: null, contentKey: "doc:x", round: 1, context: "", rulings: [] });
    const session = await createSession("product", product.id, "Verify", "verify");
    await VERIFY_ADAPTERS.plan.claim(p, session.id);
    await VERIFY_ADAPTERS.plan.release(p, session.id, "the platform restarted before this turn finished");
    expect((await planVerificationsOf(exploration.id, { docId: "d" }))[0]).toMatchObject({
      state: "lapsed",
      note: "its session never started (the platform restarted before this turn finished)",
    });
  });
});

/* AFK-6332: each adapter tells its Verify of query_history exactly where its seat is served it, on afk alone (`readsHistory`, AFK-2567). */
describe("each kind's briefing names query_history on afk alone", () => {
  const platformSlug = process.env.AFK_HISTORY_PLATFORM;
  afterEach(() => {
    if (platformSlug === undefined) delete process.env.AFK_HISTORY_PLATFORM;
    else process.env.AFK_HISTORY_PLATFORM = platformSlug;
  });

  /** A change round carrying a ruling, so its rulings line is said, and a plan round on a draft, each on this product. */
  async function briefs(productId: string): Promise<{ change: string; plan: string }> {
    const todo = await createTodo(productId, "Change it", BY_HUMAN);
    const ruling = { finding: "F1", ruling: "Leave it", by: "the tech lead" };
    const v = await createVerification({ productId, todoId: todo.id, doSessionId: "the-do", repoName: "app", branch: "b", headSha: "a".repeat(40), patchId: "p".repeat(40), messagesId: "m".repeat(64), round: 2, proof: "ran it", disputes: [], rulings: [ruling] });
    const exploration = await createSession("product", productId, "Plan it");
    const draft = await createDoc({ sessionId: exploration.id }, "The plan", "1. Build it.");
    const p = await createPlanVerification({ productId, explorationSessionId: exploration.id, docId: draft.id, designId: null, contentKey: "doc:x", round: 1, context: "", rulings: [] });
    const [change, plan] = [await VERIFY_ADAPTERS.change.brief(v), await VERIFY_ADAPTERS.plan.brief(p)];
    if (typeof change === "string" || typeof plan === "string") throw new Error(`a brief couldn't be built: ${String(change)}, ${String(plan)}`);
    return { change: change.task, plan: plan.task };
  }

  it("names it for a change's and a plan's Verify on afk, and for neither on another product", async () => {
    const platform = await createProduct(`Kinds platform ${++n} ${Math.random()}`);
    const other = await createProduct(`Kinds other ${n} ${Math.random()}`);
    process.env.AFK_HISTORY_PLATFORM = platform.slug;
    vi.stubEnv("AFK_HISTORY_DB", "postgres://history@replica.invalid/afk");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const [on, off] = [await briefs(platform.id), await briefs(other.id)];
    expect(on.change).toContain(", which query_history shows");
    expect(on.plan).toContain("query_history on its session shows the same conversation as rows");
    // read_session names the exploration's conversation on every product (AFK-6285).
    for (const plan of [on.plan, off.plan]) expect(plan).toContain("read_session on its session for the conversation the draft came from");
    expect(off.change).toContain("Leave it");
    expect(off.change).not.toContain("query_history");
    expect(off.plan).not.toContain("query_history");
    // Its read_session is the one session off afk, and beside query_history on afk (AFK-10522).
    expect(off.plan).toContain("the one session a plan Verify on this product reads, while its round runs");
    expect(on.plan).not.toContain("the one session a plan Verify");
    expect(on.plan).not.toContain("your only way into history");
  });

  /* AFK-10253: on afk, a hub with no query_history connection serves it to no Verify, so neither brief names it. */
  it("names it for neither on afk where the hub names no connection for it", async () => {
    const platform = await createProduct(`Kinds unset ${++n} ${Math.random()}`);
    process.env.AFK_HISTORY_PLATFORM = platform.slug;
    vi.stubEnv("AFK_HISTORY_DB", "");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const unset = await briefs(platform.id);
    expect(unset.change).toContain("Leave it");
    expect(unset.change).not.toContain("query_history");
    expect(unset.plan).not.toContain("query_history");
    expect(unset.plan).toContain("read_session on its session for the conversation the draft came from");
    // read_session is then its only way into history, on any session, never the one session a Verify off afk reads (AFK-10522).
    expect(unset.plan).toContain("for the conversation the draft came from, your only way into history on this hub, on any session.");
    expect(unset.plan).not.toContain("the one session a plan Verify");
  });

  /* AFK-8821: the briefing names no todo or session, so the change round's brief opens by naming both. */
  it("opens a change round's brief with whose Verify it is, by its ref and its name", async () => {
    const product = await createProduct(`Kinds named ${++n} ${Math.random()}`);
    const todo = await createTodo(product.id, "Name it", BY_HUMAN);
    const v = await createVerification({ productId: product.id, todoId: todo.id, doSessionId: "the-do", repoName: "app", branch: "b", headSha: "a".repeat(40), patchId: "p".repeat(40), messagesId: "m".repeat(64), round: 1, proof: "ran it", disputes: [], rulings: [] });
    const change = await VERIFY_ADAPTERS.change.brief(v);
    if (typeof change === "string") throw new Error(`the brief couldn't be built: ${change}`);
    expect(String(change.task).startsWith(`You are ${todo.ref}'s Verify (\`${productSessionName(product.slug, "verify", todo.ref)}\`).\n`)).toBe(true);
  });
});

/* AFK-9507: a later change round's brief names each stored earlier round's head in full, since no ref names it once a push replaced it. */
describe("a later change round's brief", () => {
  it("names the passed and the sent-back rounds' heads in full", async () => {
    const product = await createProduct(`Kinds heads ${++n} ${Math.random()}`);
    const todo = await createTodo(product.id, "Head it", BY_HUMAN);
    const round = (r: number, head: string) =>
      createVerification({ productId: product.id, todoId: todo.id, doSessionId: "the-do", repoName: "app", branch: "b", headSha: head, patchId: "p".repeat(40), messagesId: "m".repeat(64), round: r, proof: "ran it", disputes: [], rulings: [] });
    const [first, second] = [await round(1, "1".repeat(40)), await round(2, "2".repeat(40))];
    await endVerification(first.id, "passed", [], null);
    await endVerification(second.id, "sent_back", [], null);
    const change = await VERIFY_ADAPTERS.change.brief(await round(3, "3".repeat(40)));
    if (typeof change === "string") throw new Error(`the brief couldn't be built: ${change}`);
    expect(String(change.task)).toContain(`- Round 1 passed an earlier change, at ${"1".repeat(40)};`);
    expect(String(change.task)).toContain(`- Round 2, at ${"2".repeat(40)}, sent it back`);
    expect(String(change.task)).toContain("git fetch origin <sha>");
  });
});

/* AFK-3684: a plan Verify reads the draft against the product's complete journeys and their steps on main. */
describe("a plan Verify's brief lists the product's complete journeys", () => {
  async function planBrief(productId: string): Promise<string> {
    const exploration = await createSession("product", productId, "Plan it");
    const draft = await createDoc({ sessionId: exploration.id }, "The plan", "1. Retire Backlog.");
    const p = await createPlanVerification({ productId, explorationSessionId: exploration.id, docId: draft.id, designId: null, contentKey: "doc:x", round: 1, context: "", rulings: [] });
    const brief = await VERIFY_ADAPTERS.plan.brief(p);
    if (typeof brief === "string") throw new Error(`a brief couldn't be built: ${brief}`);
    return String(brief.task);
  }

  it("with the steps main's run named, a journey being built left out, and no line where none is complete", async () => {
    const product = await createProduct(`Kinds journeys ${++n} ${Math.random()}`);
    expect(await planBrief(product.id)).not.toContain("journeys lens");
    const filed = await addJourney({ productId: product.id, title: "An idea explored and filed as a todo", roles: ["Manager"], why: "It matters." });
    const building = await addJourney({ productId: product.id, title: "A guest pays", roles: ["Guest"], why: "It matters." });
    await completeJourneys(product.id, [filed.ref]);
    expect(await planBrief(product.id)).toContain(`{"ref":"${filed.ref}","title":"An idea explored and filed as a todo","steps":null}`);
    const landing = await createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "s", branch: "b", headSha: "a".repeat(40) });
    await recordJourneyRuns(product.id, landing.id, "a".repeat(40), [{ ref: filed.ref, check: "e2e", result: "passed", steps: ["The idea is explored", "The todo is on Backlog"] }]);
    await updateLanding(landing.id, { state: "landed", landedSha: "a".repeat(40) });
    const brief = await planBrief(product.id);
    expect(brief).toContain(`"steps":["The idea is explored","The todo is on Backlog"]`);
    expect(brief).toContain("Read the draft with verify-plan's journeys lens");
    expect(brief).not.toContain(building.ref);
  });
});
