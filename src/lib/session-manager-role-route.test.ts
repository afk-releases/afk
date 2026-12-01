/**
 * Questions an exploration stores off a sitting product, what reads a
 * session as building or as discharging a finding it took, questions to
 * other roles, and hand-overs.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334, AFK-5221, AFK-7066). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerDelivery } from "@/lib/answer-delivery";
import { livePresence } from "@/lib/live-presence";
import { LiveSession } from "@/lib/live-session";
import { sessionManager } from "@/lib/session-manager";
import { sessionStoredCards } from "@/lib/session-stored-cards";
import { dischargesFinding, startsBuilding } from "@/lib/session-turn-ends";
import { resolveAcross, routeHooks, storeHooks } from "@/lib/session-hooks";
import { createDeck, listSlidesForDeck as listSlidesForDeckForTest } from "@/lib/store/bound/decks";
import { getDeferredQuestion, openDeferredQuestionsOfSession } from "@/lib/store/bound/deferred-questions";
import { createProduct, setProductRole, getProduct } from "@/lib/store/bound/products";
import { createSession, appendSessionEvent, getSession, setSessionCliId, listSessionEvents, holdsTakenFinding } from "@/lib/store/bound/sessions";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { storedCardsForSession } from "@/lib/deferred-questions";
import { answerStoredCard } from "@/lib/stored-card-answers";
import { tmpdir } from "node:os";
import path from "node:path";
import { heldAnswers } from "@/lib/held-answers";
import { questionRoutes } from "@/lib/question-routes";
import { PRODUCT_JOBS, roleCardRefusal } from "@/lib/session-specs";
import { NOBODY, headOf, roleFor, routes } from "@/lib/route-policy";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { afkReadsOf, giveGrant } from "@/lib/store/bound/reach";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import {
  building,
  doRouteOf,
  grillsSinceAskCarry,
  resultMessage,
  ScriptedCli,
  testSpec,
  askStoring,
  drain,
  until,
  payloads,
  running,
} from "./session-manager-testing";
// Its sessions are spawned with a harness server, so it wires the tool factories the helper leaves unwired (AFK-11079).
import "./session-wire";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));
const storeOut = vi.hoisted(() => ({ reads: false }));
vi.mock("./store/bound/sessions", async (real) => {
  const db = await real<typeof import("./store/bound/sessions")>();
  return {
    ...db,
    getSession: async (...args: Parameters<typeof db.getSession>) => {
      if (storeOut.reads) throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
      return await db.getSession(...args);
    },
  };
});
vi.mock("./rest-verdict", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rest-verdict")>()),
  SETTLE_MS: 20,
  classifyRest: vi.fn(async () => null),
  classifyPeerTurn: vi.fn(async () => null),
}));


/* AFK-530, AFK-687: an exploration the user is not in — woken by a route,
   holding a loose end it took — stores its card, and that discharges what
   the loose end owes. On a sitting product it is a stored card in the Inbox,
   as everywhere, never a slide. The answer comes back to it, reviving it. */
describe("an exploration's question on a sitting product", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  let n = 0;
  let spawned: ScriptedCli[];
  const realFactory = sessionManager.liveSession;
  const QUESTION = {
    question: "File the stale-park finding as a todo of its own?",
    header: "Stale park",
    options: [{ label: "File it", recommended: true }, { label: "Leave it" }],
  };

  beforeEach(() => {
    spawned = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(id, async () => testSpec(), { query: cli.fn });
    };
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
  });

  /** A sitting product with an open deck, and a live exploration on it holding a loose end it took. */
  async function aSittingExploration() {
    const product = await createProduct(`An exploring product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const deck = await createDeck(product.id);
    const row = await createSession("product", product.id, "Where the cards go");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await appendSessionEvent(row.id, "finding_taken", { todo: "AFK-1", questions: ["a finding"] });
    const cli = new ScriptedCli();
    const exploration = new LiveSession(
      row.id,
      async () => ({
        ...testSpec(),
        holdsSitting: true,
        ...storeHooks(row.id, product.id),
      }),
      { query: cli.fn },
    );
    live.set(row.id, exploration);
    await running(cli, exploration);
    return { product, deck, row, cli, exploration };
  }

  it("stores the card a taken loose end owes in the Inbox, never on the deck, and frees the session to end", async () => {
    const { deck, row, exploration } = await aSittingExploration();
    expect(await holdsTakenFinding(row.id, "mcp__harness__ask_questions")).toBe(true);
    const result = JSON.parse(await askStoring(exploration, { questions: [QUESTION], remaining_estimate: 0 }));
    expect(result.deferred).toEqual([QUESTION.question]);
    expect(result.note).toMatch(/end your turn/);
    expect(result.note).toMatch(/a stored card in their Inbox/);
    expect(result.note).not.toMatch(/wait_for/);
    expect((await listSessionEvents(row.id)).some((e) => e.type === "permission_request")).toBe(false);
    expect(await holdsTakenFinding(row.id, "mcp__harness__ask_questions")).toBe(false);

    const [q] = await openDeferredQuestionsOfSession(row.id);
    expect(q).toMatchObject({ todoId: null, sessionId: row.id, header: "Stale park", handedAt: null });
    expect((await storedCardsForSession(row.id)).map((c) => c.id)).toEqual([q.id]);
    expect(await listSlidesForDeckForTest(deck.id)).toEqual([]);
  });

  it("revives the ended exploration with the Inbox's answer, and the revive leaves the user out of it", async () => {
    const { row, exploration } = await aSittingExploration();
    await askStoring(exploration, { questions: [QUESTION], remaining_estimate: 0 });
    live.delete(row.id);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    // The user once sat in it; a platform revive says nothing about now.
    livePresence.markUserPresent(row.id);

    const [q] = await openDeferredQuestionsOfSession(row.id);
    expect(await answerStoredCard(q.id, ["Leave it"], "it is AFK-12's")).not.toBeNull();
    expect(await answerDelivery.deliverOriginAnswers(row.id)).toBe(true);
    expect(
      await until(() =>
        spawned.some((c) => c.prompts.some((p) => p.includes('user picked "Leave it"; user typed: "it is AFK-12\'s"'))),
      ),
    ).toBe(true);
    expect((await getDeferredQuestion(q.id))!.toldAt).not.toBeNull();
    expect(livePresence.userPresent(row.id)).toBe(false);
  });

  // AFK-761: a stored batch is a chain, and its asker resumes once per batch.
  const FOLLOW_UP = {
    question: "Which epic should the stale-park todo join?",
    header: "Its epic",
    options: [{ label: "AFK-634", recommended: true }, { label: "No epic" }],
  };

  async function anEndedBatch() {
    const { row, exploration } = await aSittingExploration();
    await askStoring(exploration, { questions: [QUESTION, FOLLOW_UP], remaining_estimate: 0 });
    live.delete(row.id);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    const [first, second] = await openDeferredQuestionsOfSession(row.id);
    return { row, first, second };
  }

  it("stores the batch as one chain, and resumes the exploration once, after its last answer", async () => {
    const { row, first, second } = await anEndedBatch();
    expect([first, second].map((q) => [q.question, q.position])).toEqual([
      [QUESTION.question, 0],
      [FOLLOW_UP.question, 1],
    ]);
    expect(second.batchId).toBe(first.batchId);

    expect(await answerStoredCard(first.id, ["File it"], null)).not.toBeNull();
    expect(await answerDelivery.deliverOriginAnswers(row.id)).toBe(false);
    expect(spawned).toHaveLength(0);
    expect((await storedCardsForSession(row.id)).map((c) => c.id)).toEqual([second.id]);

    expect(await answerStoredCard(second.id, ["AFK-634"], null)).not.toBeNull();
    expect(await answerDelivery.deliverOriginAnswers(row.id)).toBe(true);
    expect(await answerDelivery.deliverOriginAnswers(row.id)).toBe(false);
    expect(await until(() => spawned.length === 1)).toBe(true);
    const told = spawned[0].prompts.join("\n");
    expect(told).toContain('user picked "File it"');
    expect(told).toContain('user picked "AFK-634"');
    expect(told).not.toContain("dropped");
  });

  it("drops the follow-up when the answer goes against the recommendation, and resumes the exploration at once", async () => {
    const { row, first, second } = await anEndedBatch();
    expect(await answerStoredCard(first.id, ["Leave it"], null)).not.toBeNull();
    expect(await getDeferredQuestion(second.id)).toMatchObject({
      answeredAt: null,
      withdrawnReason: "it assumed File it, and you answered Leave it",
    });
    expect((await getDeferredQuestion(second.id))!.withdrawnAt).not.toBeNull();
    expect(await storedCardsForSession(row.id)).toEqual([]);

    expect(await answerDelivery.deliverOriginAnswers(row.id)).toBe(true);
    expect(await until(() => spawned.length === 1)).toBe(true);
    const told = spawned[0].prompts.join("\n");
    expect(told).toContain('user picked "Leave it"');
    expect(told).toContain(`- Q: ${JSON.stringify(FOLLOW_UP.question)} (it assumed File it, and the user answered Leave it)`);
    const [answered] = await payloads(row.id, "sitting_answered");
    expect(answered).toMatchObject({
      card: true,
      answers: [{ question: QUESTION.question, header: "Stale park", labels: ["Leave it"] }],
      dropped: [{ question: FOLLOW_UP.question, header: "Its epic", reason: "it assumed File it, and you answered Leave it" }],
    });
  });

  /* AFK-886: answered on the exploration's own page, the answer is the
     user's act in it, live or revived, and it is told they are here. */
  it("makes the live exploration's turn the user's when its card is answered on its own page, and its next card holds live", async () => {
    const { product, row, cli, exploration } = await aSittingExploration();
    expect(JSON.parse(await askStoring(exploration, { questions: [QUESTION], remaining_estimate: 0 })).deferred).toEqual([
      QUESTION.question,
    ]);
    const [q] = await openDeferredQuestionsOfSession(row.id);
    expect(await answerStoredCard(q.id, ["Leave it"], null)).not.toBeNull();
    expect(await answerDelivery.deliverOriginAnswers(row.id, true)).toBe(true);
    // Told as the turn that asked ends, never into it (AFK-945).
    cli.push(resultMessage());
    const told = await until(() => cli.prompts.some((p) => p.includes("own page")));
    expect(livePresence.userPresent(row.id)).toBe(true);
    expect(told).toBe(true);
    const prompt = cli.prompts.find((p) => p.includes("own page"))!;
    expect(prompt).toContain(`The user answered here, on ${row.ref}'s own page`);
    expect(prompt).toContain("they are in this conversation now");
    expect(prompt).not.toContain("while they were not in this conversation");
    expect(await sessionStoredCards.storeOriginQuestions(row.id, product.id, [FOLLOW_UP])).toBeNull();
  });

  it("marks the user present on the exploration a page answer revives", async () => {
    const { row, exploration } = await aSittingExploration();
    await askStoring(exploration, { questions: [QUESTION], remaining_estimate: 0 });
    live.delete(row.id);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    const [q] = await openDeferredQuestionsOfSession(row.id);
    expect(await answerStoredCard(q.id, ["Leave it"], null)).not.toBeNull();
    expect(await answerDelivery.deliverOriginAnswers(row.id, true)).toBe(true);
    expect(livePresence.userPresent(row.id)).toBe(true);
    expect(
      await until(() => spawned.some((c) => c.prompts.some((p) => p.includes(`The user answered here, on ${row.ref}'s own page`)))),
    ).toBe(true);
  });

  it("leaves the live exploration's turn the platform's when its card is answered in the Inbox", async () => {
    const { product, row, cli, exploration } = await aSittingExploration();
    await askStoring(exploration, { questions: [QUESTION], remaining_estimate: 0 });
    const [q] = await openDeferredQuestionsOfSession(row.id);
    expect(await answerStoredCard(q.id, ["Leave it"], null)).not.toBeNull();
    expect(await answerDelivery.deliverOriginAnswers(row.id)).toBe(true);
    // Told into the turn that asked, at once (AFK-1010).
    expect(livePresence.userPresent(row.id)).toBe(false);
    expect(
      await until(() =>
        cli.prompts.some((p) => p.includes(`The user answered on its card what ${row.ref} put to them while they were not in this conversation:`)),
      ),
    ).toBe(true);
    expect(await sessionStoredCards.storeOriginQuestions(row.id, product.id, [FOLLOW_UP])).toEqual([FOLLOW_UP.question]);
  });

  it("does not revive an exploration the user ended by hand, and ending it withdraws its questions", async () => {
    const { row, exploration } = await aSittingExploration();
    await exploration.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
    await exploration.endByHand();
    expect(await openDeferredQuestionsOfSession(row.id)).toEqual([]);
    expect(await answerDelivery.deliverOriginAnswers(row.id)).toBe(false);
  });

  it("keeps the card where the user is in the exploration", async () => {
    const { product, row, exploration } = await aSittingExploration();
    livePresence.markUserPresent(row.id);
    expect(await sessionStoredCards.storeOriginQuestions(row.id, product.id, [QUESTION])).toBeNull();
    void exploration.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
    await drain();
    expect(await until(() => exploration.status === "awaiting_permission")).toBe(true);
  });

  it("stores the card on a product with no sitting, and hands nothing to a deck (AFK-588)", async () => {
    const { product, deck, row } = await aSittingExploration();
    await setProductRole(product.id, "product_manager", false);
    expect(await sessionStoredCards.storeOriginQuestions(row.id, product.id, [QUESTION])).toEqual([QUESTION.question]);
    expect(await openDeferredQuestionsOfSession(row.id)).toMatchObject([{ question: QUESTION.question, handedAt: null }]);
    expect((await listSlidesForDeckForTest(deck.id)).some((s) => s.kind === "question")).toBe(false);
  });
});

/* AFK-249: a Do or Chat that filed a todo is that todo's origin too — with
   the real route, not a stubbed one, so the altitude it once refused is what
   is under test. */
/**
 * AFK-290: the gate on the briefing paragraph that sends a Do's loose ends to
 * the session that drew its todo. It is a fact about a row, so it is testable
 * without a live session — and every case it refuses is a case where the
 * paragraph would say something untrue.
 */
/* AFK-574: whether one tool call shows a session building rather than
   grilling — what releases the origins its questions woke, now that no
   `set_stage` call says so. AFK-369's signal: the earliest of Edit/Write or a
   Bash commit. */
describe("what shows a session building", () => {
  it("reads an Edit or Write", () => {
    expect(startsBuilding("Edit", { file_path: "src/foo.ts" })).toBe(true);
    expect(startsBuilding("Write", { file_path: "src/foo.ts" })).toBe(true);
  });

  it("reads git … commit in Bash, in either order of distance", () => {
    expect(startsBuilding("Bash", { command: "git commit -m 'AFK-1'" })).toBe(true);
    expect(startsBuilding("Bash", { command: "git -C afk commit -m 'AFK-1'" })).toBe(true);
  });

  it("ignores a Bash call that is not a commit", () => {
    expect(startsBuilding("Bash", { command: "npx vitest run" })).toBe(false);
    expect(startsBuilding("Bash", { command: "git log" })).toBe(false);
  });

  /* AFK-7505: a heredoc that mentions a commit makes none. */
  it("ignores an afk-tool call whose heredoc mentions a git commit, and reads one chained after it", () => {
    const call = `afk-tool ask_questions <<'JSON'\n{"question":"Should git commit -m say the ref?"}\nJSON`;
    expect(startsBuilding("Bash", { command: call })).toBe(false);
    expect(startsBuilding("Bash", { command: "afk-tool list && git commit -m 'AFK-1'" })).toBe(true);
  });

  /* AFK-352 caught this before it landed: AFK-150 made `git -C <checkout>
     fetch origin` / `git -C <checkout> worktree add …` the first thing
     nearly every Do does, for its isolated checkout — often before grilling
     finishes. Matching bare `git -C` would read every session as building
     from birth. */
  it("does not read the AFK-150 isolated-checkout setup", () => {
    expect(startsBuilding("Bash", { command: "git -C afk fetch origin" })).toBe(false);
    expect(
      startsBuilding("Bash", {
        command: "git -C afk worktree add /tmp/wt/afk-356 -b afk-356 origin/main",
      }),
    ).toBe(false);
  });

  /* AFK-847: the afk:design skill draws in afk-design/<slug>/ under the
     temporary directory, and a Do draws while it is still grilling — so a
     write there never releases the origins its questions woke. An
     afk-design/ folder anywhere else, a checkout's included, still builds. */
  it("does not read a drawing in a temporary afk-design folder", () => {
    const scratch = path.join(tmpdir(), "afk-design", "drafts-panel");
    expect(startsBuilding("Write", { file_path: path.join(scratch, "board.html") })).toBe(false);
    expect(startsBuilding("Edit", { file_path: path.join(scratch, "design.json") })).toBe(false);
    expect(startsBuilding("Write", { file_path: "/tmp/afk-design/drafts-panel/design.css" })).toBe(false);
    expect(startsBuilding("Write", { file_path: "/var/folders/x1/abc/T/afk-design/p/board.html" })).toBe(false);
    expect(startsBuilding("Write", { file_path: "/Users/me/.afk/products/afk/afk/afk-design/x/board.html" })).toBe(true);
    expect(startsBuilding("Write", { file_path: "/tmp/scratch/afk/src/foo.ts" })).toBe(true);
    expect(startsBuilding("Write", { file_path: "afk-design/x/board.html" })).toBe(true);
  });

  it("ignores every other tool, a published canvas included", () => {
    expect(startsBuilding("Artifact", { action: "publish", url: "https://x" })).toBe(false);
    expect(startsBuilding("Read", { file_path: "src/foo.ts" })).toBe(false);
  });
});

/* AFK-344: the product manager has no card to raise for a taken finding, so
   `recordTurn` reads `add_todo`/`edit_doc` as its version of one. */
describe("what tool call discharges a taken finding", () => {
  it("reads add_todo and edit_doc as discharging it", () => {
    expect(dischargesFinding("mcp__harness__add_todo")).toBe(true);
    expect(dischargesFinding("mcp__harness__edit_doc")).toBe(true);
  });

  // AFK-304: folding it into a todo that already holds the rest.
  it("reads update_todo and edit_todo as discharging it", () => {
    expect(dischargesFinding("mcp__harness__update_todo")).toBe(true);
    expect(dischargesFinding("mcp__harness__edit_todo")).toBe(true);
  });

  it("reads every other tool, including a near-miss name, as not discharging it", () => {
    expect(dischargesFinding("mcp__harness__create_doc")).toBe(false);
    expect(dischargesFinding("mcp__harness__ask_questions")).toBe(false);
    expect(dischargesFinding("Bash")).toBe(false);
  });
});

/* AFK-7768: a taker whose why names the todo it filed files first and
   answers second, so a filing earlier in the turn of the take settles it;
   one in an earlier turn does not. */
describe("a finding filed before it was taken", () => {
  const TOOL = "mcp__harness__ask_questions";

  async function anOrigin() {
    const product = await createProduct(`A taking product ${Math.random()}`, { clientId: PERSONAL_CLIENT_ID });
    const row = await createSession("product", product.id, "Takes a loose end");
    await setSessionCliId(row.id, `cli-${row.id}`);
    const cli = new ScriptedCli();
    const origin = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    await running(cli, origin);
    return { row, cli, origin };
  }

  it("reads it settled when the filing came earlier in the same turn", async () => {
    const { row, cli, origin } = await anOrigin();
    cli.push(building({ name: "mcp__harness__add_todo", input: { title: "Held landings drift" } }));
    expect(await until(() => origin.turn.tools.some((t) => t.name === "mcp__harness__add_todo"))).toBe(true);
    await origin.noteFindingTaken("AFK-1", ["Held landings drift"]);
    expect(await holdsTakenFinding(row.id, TOOL)).toBe(false);
    expect(await payloads(row.id, "finding_discharged")).toEqual([{ tool: "mcp__harness__add_todo", before: true }]);
  });

  it("still holds it when the filing was in an earlier turn", async () => {
    const { row, cli, origin } = await anOrigin();
    cli.push(building({ name: "mcp__harness__add_todo", input: { title: "Something else" } }));
    expect(await until(() => origin.turn.tools.length > 0)).toBe(true);
    cli.push(resultMessage());
    expect(await until(() => origin.status === "idle")).toBe(true);
    await origin.noteFindingTaken("AFK-1", ["Held landings drift"]);
    expect(await holdsTakenFinding(row.id, TOOL)).toBe(true);
  });

  it("still reads a filing after the take as settling it", async () => {
    const { row, cli, origin } = await anOrigin();
    await origin.noteFindingTaken("AFK-1", ["Held landings drift"]);
    expect(await holdsTakenFinding(row.id, TOOL)).toBe(true);
    cli.push(building({ name: "mcp__harness__add_todo", input: { title: "Held landings drift" } }));
    expect(await until(async () => !(await holdsTakenFinding(row.id, TOOL)))).toBe(true);
  });
});

/**
 * Routing between roles and across products (AFK-595): a role's own batch,
 * marked with a kind another role on its product answers, goes to that
 * role; any session's batch naming another product goes to that product's
 * role. Both answer through `answer_questions`, naming the asker's ref.
 */
describe("a question to another role, here or on another product", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const QUESTION = {
    question: "May the twelve asks be re-judged?",
    options: [{ label: "Yes", recommended: true }, { label: "No" }],
  };
  let n = 0;

  async function aLiveRole(productId: string, job: "product_manager" | "ops_manager", spec = () => testSpec()) {
    const row = await createSession("product", productId, job, job);
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => spec(), { query: cli.fn });
    live.set(row.id, session);
    await running(cli, session);
    return { row, cli, session };
  }

  async function aSittingProduct() {
    const product = await createProduct(`A routing product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    await setProductRole(product.id, "ops_manager", true);
    return (await getProduct(product.id))!;
  }

  it("stores the product manager's own card in the Inbox with its subject, and passes one marked for another role that is on (AFK-1905)", async () => {
    const product = await aSittingProduct();
    const pm = await createSession("product", product.id, "PM", "product_manager");
    // Its own card is stored, not refused for the deck: it names its subject (AFK-1231).
    expect(await roleCardRefusal(pm.id, "product_manager", { questions: [QUESTION] })).toMatch(/names no subject/);
    const subject = { ref: (await createTodo(product.id, "Asks", BY_HUMAN)).ref };
    expect(await roleCardRefusal(pm.id, "product_manager", { questions: [{ ...QUESTION, subject }] })).toBeNull();
    // What it routes names its subject too: a forward comes back to the Inbox as its card.
    expect(await roleCardRefusal(pm.id, "product_manager", { questions: [{ ...QUESTION, kind: "ops" }] })).toMatch(/names no subject/);
    expect(await roleCardRefusal(pm.id, "product_manager", { questions: [{ ...QUESTION, kind: "ops", subject }] })).toBeNull();
    // Its own kind is still its card, and so is a kind whose role is off.
    for (const kind of ["product", "ux"] as const) {
      expect(await roleCardRefusal(pm.id, "product_manager", { questions: [{ ...QUESTION, kind }] })).toMatch(/names no subject/);
      expect(await roleCardRefusal(pm.id, "product_manager", { questions: [{ ...QUESTION, kind, subject }] })).toBeNull();
    }
  });

  it("puts the product manager's kind ops question to its ops manager, and brings the answer back", async () => {
    const product = await aSittingProduct();
    const ops = await aLiveRole(product.id, "ops_manager");
    const pmRow = await createSession("product", product.id, "PM", "product_manager");
    const pmCli = new ScriptedCli();
    const pm = new LiveSession(
      pmRow.id,
      async () => ({
        ...testSpec(),
        cardRefusal: async (input: Parameters<typeof roleCardRefusal>[2]) => await roleCardRefusal(pmRow.id, "product_manager", input),
        ...routeHooks(pmRow.id, product, "product_manager"),
      }),
      { query: pmCli.fn },
    );
    live.set(pmRow.id, pm);
    await running(pmCli, pm);

    const subject = { ref: (await createTodo(product.id, "Asks", BY_HUMAN)).ref };
    const call = pm.askQuestions({ questions: [{ ...QUESTION, kind: "ops", subject }], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => pm.routedTo === ops.row.id)).toBe(true);
    const ref = (await getSession(pmRow.id))!.ref!;
    expect(await payloads(ops.row.id, "questions_routed")).toMatchObject([{ todo: ref, questions: [QUESTION.question] }]);

    expect(
      await heldAnswers.answerFromOrigin(ops.row.id, ref, [
        { question: QUESTION.question, labels: ["Yes"], why: "the policy covers it" },
      ]),
    ).toContain(`"answered":[${JSON.stringify(QUESTION.question)}]`);
    expect(JSON.parse(await call).answers[0]).toMatchObject({
      answer: "Yes",
      answeredBy: (await getSession(ops.row.id))!.ref,
      role: "ops manager",
    });
  });

  it("keeps an unmarked role question its own: nothing is routed", async () => {
    const product = await aSittingProduct();
    await aLiveRole(product.id, "ops_manager");
    const pmRow = await createSession("product", product.id, "PM", "product_manager");
    const { route } = routeHooks(pmRow.id, product, "product_manager");
    expect(roleFor({ seat: route!, head: headOf(QUESTION) })).toBeNull();
    expect(roleFor({ seat: route!, head: headOf({ ...QUESTION, kind: "product" }) })).toBeNull();
    expect(roleFor({ seat: route!, head: headOf({ ...QUESTION, kind: "ops" }) })).toBe("ops_manager");
  });

  it("names a role on another product, and refuses what cannot go there", async () => {
    const home = await createProduct(`A home product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const there = await aSittingProduct();
    const bare = await createProduct(`A bare product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    expect(await resolveAcross(home.id, [QUESTION])).toBeNull();
    expect(await resolveAcross(home.id, [{ ...QUESTION, kind: "ops", product: home.id }])).toBeNull();
    expect(await resolveAcross(home.id, [{ ...QUESTION, kind: "ops", product: there.id }])).toEqual({
      productId: there.id,
      job: "ops_manager",
    });
    // By exact name, and a kind whose role is off falls back to the product manager.
    expect(await resolveAcross(home.id, [{ ...QUESTION, kind: "ux", product: there.name.toUpperCase() }])).toEqual({
      productId: there.id,
      job: "product_manager",
    });
    await expect(async () => await resolveAcross(home.id, [{ ...QUESTION, product: there.id }])).rejects.toThrow(/no kind/);
    await expect(async () => await resolveAcross(home.id, [{ ...QUESTION, kind: "ops", product: "no such" }])).rejects.toThrow(/list_products/);
    await expect(async () => await resolveAcross(home.id, [{ ...QUESTION, kind: "ops", product: bare.id }])).rejects.toThrow(/nothing there can answer/);
    await expect(async () =>
      await resolveAcross(home.id, [
        { ...QUESTION, kind: "ops", product: there.id },
        { ...QUESTION, question: "Two?", kind: "ops", product: bare.id },
      ]),
    ).rejects.toThrow(/names 2 products/);
    await expect(async () => await resolveAcross(home.id, [QUESTION, { ...QUESTION, question: "Two?", kind: "ops", product: there.id }])).rejects.toThrow(
      /head question sets/,
    );
  });

  /**
   * The fence (AFK-2426): a product outside the asker's reach is refused in
   * an unknown product's words, by id or by name; a grant opens no route;
   * afk's own product asks anyone's, and the ask is logged for that client.
   */
  describe("within the asker's reach", () => {
    const platformSlug = process.env.AFK_HISTORY_PLATFORM;
    afterEach(() => {
      if (platformSlug === undefined) delete process.env.AFK_HISTORY_PLATFORM;
      else process.env.AFK_HISTORY_PLATFORM = platformSlug;
    });

    async function twoClients() {
      const acme = await createClient(`Acme ${++n}`);
      const globex = await createClient(`Globex ${n}`);
      const home = await createProduct(`Acme home ${n}`, { clientId: acme.id });
      const sibling = await createProduct(`Acme sibling ${n}`, { clientId: acme.id });
      const theirs = await createProduct(`Globex shop ${n}`, { clientId: globex.id });
      for (const p of [sibling, theirs]) await setProductRole(p.id, "ops_manager", true);
      return { acme, globex, home, sibling: (await getProduct(sibling.id))!, theirs: (await getProduct(theirs.id))! };
    }

    const refusal = async (asker: string, product: string) => {
      try {
        await resolveAcross(asker, [{ ...QUESTION, kind: "ops", product }]);
      } catch (e) {
        return (e as Error).message;
      }
      return null;
    };

    it("refuses another client's product, by id and by name, in an unknown product's words", async () => {
      const { acme, home, theirs } = await twoClients();
      expect(await refusal(home.id, theirs.id)).toBe(`no product ${JSON.stringify(theirs.id)} — list_products gives each product's id and name`);
      expect(await refusal(home.id, theirs.name)).toBe(`no product ${JSON.stringify(theirs.name)} — list_products gives each product's id and name`);
      expect(await refusal(home.id, "no such")).toBe(`no product "no such" — list_products gives each product's id and name`);
      // A grant to read is no licence to ask.
      await giveGrant({ readerProductId: home.id, ownerClientId: theirs.clientId, width: "product", productId: theirs.id, givenBy: "Avery" });
      expect(await refusal(home.id, theirs.id)).toMatch(/^no product/);
      expect(acme.id).not.toBe(theirs.clientId);
    });

    it("routes to its own client's product as ever, and refuses it once the client keeps its products apart", async () => {
      const { acme, home, sibling } = await twoClients();
      expect(await resolveAcross(home.id, [{ ...QUESTION, kind: "ops", product: sibling.id }])).toEqual({ productId: sibling.id, job: "ops_manager" });
      expect(await resolveAcross(home.id, [{ ...QUESTION, kind: "ops", product: sibling.name }])).toEqual({ productId: sibling.id, job: "ops_manager" });
      await updateClient(acme.id, { productsApart: true });
      expect(await refusal(home.id, sibling.id)).toMatch(/^no product/);
      expect(await refusal(home.id, sibling.name)).toMatch(/^no product/);
      // Its own product still routes at home.
      expect(await resolveAcross(home.id, [{ ...QUESTION, kind: "ops", product: home.id }])).toBeNull();
    });

    it("lets afk's own product ask another client's role, and logs the ask for that client", async () => {
      const { globex, theirs } = await twoClients();
      const platformClient = await createClient(`Platform ${++n}`);
      const platform = await createProduct(`Platform ${n}`, { clientId: platformClient.id });
      process.env.AFK_HISTORY_PLATFORM = platform.slug;
      const target = await resolveAcross(platform.id, [{ ...QUESTION, kind: "ops", product: theirs.name }]);
      expect(target).toEqual({ productId: theirs.id, job: "ops_manager" });

      const ops = await aLiveRole(theirs.id, "ops_manager");
      const asker = await createSession("product", platform.id, "afk's ops manager", "ops_manager");
      await questionRoutes.routeAcross(asker.id, target!, [{ ...QUESTION, kind: "ops", product: theirs.name }]);
      expect(await payloads(ops.row.id, "questions_routed")).toHaveLength(1);
      const log = await afkReadsOf(globex.id);
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({ sessionId: asker.id, kind: "read", what: `Asked ${theirs.name}'s ops manager`, detail: QUESTION.question });
      expect(await afkReadsOf(platformClient.id)).toEqual([]);
    });
  });

  it("puts a Do's question to another product's ops manager, past its origin, and its answer authorises nothing here", async () => {
    const home = await createProduct(`A home product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const there = await aSittingProduct();
    const ops = await aLiveRole(there.id, "ops_manager");
    const asked = await createTodo(home.id, "Something about another product", BY_HUMAN);
    const askerRow = await createSession("todo", asked.id, "Do");
    const askerCli = new ScriptedCli();
    const toOrigin = vi.fn(async () => NOBODY);
    const hooks = await doRouteOf(askerRow.id, asked);
    const asker = new LiveSession(
      askerRow.id,
      async () => ({
        ...testSpec(),
        ...hooks,
        // Its todo had a filer, as far as the route is concerned.
        route: { ...hooks.route!, origin: true },
        reach: { ...hooks.reach, origin: toOrigin },
      }),
      { query: askerCli.fn },
    );
    live.set(askerRow.id, asker);
    await running(askerCli, asker);

    const call = asker.askQuestions({
      questions: [{ ...QUESTION, kind: "ops", product: there.name }],
      remaining_estimate: 0,
    } as never);
    await drain();
    expect(await until(() => asker.routedTo === ops.row.id)).toBe(true);
    expect(toOrigin).not.toHaveBeenCalled();
    await grillsSinceAskCarry(asker.id, asker.grillState!.routedTo!);
    expect(await payloads(ops.row.id, "questions_routed")).toMatchObject([
      { todo: asked.ref, questions: [QUESTION.question], from: home.name },
    ]);

    await heldAnswers.answerFromOrigin(ops.row.id, asked.ref, [
      { question: QUESTION.question, labels: ["Yes"], why: "re-judged under our policy" },
    ]);
    const result = JSON.parse(await call);
    expect(result.answers[0]).toMatchObject({ answer: "Yes", role: "ops manager", product: there.name });
    expect(result.note).toMatch(/authorises nothing here/);
    expect(result.note).not.toMatch(/means the accepted Ops policy covers it/);
  });

  /**
   * An exploration or a pass on the real spec (AFK-824): its route is the
   * spec's own, so a test that passes proves the spec carries it.
   */
  async function anAsker(productId: string, job: "explore" | "architecture" | "ux") {
    const row = await createSession("product", productId, `An ${job}`, job === "explore" ? undefined : job);
    const spec = await PRODUCT_JOBS[job](productId, row.id);
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => ({ ...testSpec(), route: spec.route, reach: spec.reach }), { query: cli.fn });
    live.set(row.id, session);
    await running(cli, session);
    return { row, cli, session, spec, ref: (await getSession(row.id))!.ref! };
  }

  for (const job of ["explore", "architecture"] as const) {
    it(`puts ${job === "explore" ? "an exploration's" : "a pass's"} kind ops question to the ops manager, and brings its answer back (AFK-824)`, async () => {
      const product = await aSittingProduct();
      const ops = await aLiveRole(product.id, "ops_manager");
      const asker = await anAsker(product.id, job);

      const call = asker.session.askQuestions({ questions: [{ ...QUESTION, kind: "ops" }], remaining_estimate: 0 } as never);
      await drain();
      expect(await until(() => asker.session.routedTo === ops.row.id)).toBe(true);
      // The panel shows who holds it from the first (AFK-694).
      await grillsSinceAskCarry(asker.row.id, asker.session.grillState!.routedTo!);
      expect(asker.session.grillState!.routedRole).toMatchObject({ role: "ops manager" });
      expect(await payloads(ops.row.id, "questions_routed")).toMatchObject([{ todo: asker.ref, questions: [QUESTION.question] }]);
      // The ops manager is handed the questions with its consent moves, and no entry to write for them (AFK-1010).
      expect(await until(() => ops.cli.prompts.some((p) => p.includes(QUESTION.question)))).toBe(true);
      expect(ops.cli.prompts.some((p) => /cannot rest|read_auto_mode|set_auto_mode/.test(p))).toBe(false);

      await heldAnswers.answerFromOrigin(ops.row.id, asker.ref, [
        { question: QUESTION.question, labels: ["Yes"], why: "the policy covers it" },
      ]);
      const result = JSON.parse(await call);
      expect(result.answers[0]).toMatchObject({ answer: "Yes", role: "ops manager" });
      // Nothing blocks a call in bypass (AFK-1010), so the yes is the whole of it.
      expect(result.note).toMatch(/means the accepted Ops policy covers it/);
      expect(result.note).not.toMatch(/rest_until|cannot rest|block/);
    });
  }

  it("gives an exploration back what the ops manager forwards, to ask the user itself (AFK-824)", async () => {
    const product = await aSittingProduct();
    const ops = await aLiveRole(product.id, "ops_manager");
    const asker = await anAsker(product.id, "explore");
    const call = asker.session.askQuestions({ questions: [{ ...QUESTION, kind: "ops" }], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => asker.session.routedTo === ops.row.id)).toBe(true);
    await heldAnswers.answerFromOrigin(ops.row.id, asker.ref, [
      { question: QUESTION.question, forward: true, why: "the policy does not cover it" },
    ]);
    const result = JSON.parse(await call);
    expect(result.sentOn).toEqual([{ question: QUESTION.question, by: expect.any(String), role: "ops manager", why: "the policy does not cover it" }]);
    expect(result.note).toMatch(/marked `for_user`/);
  });

  it("puts an exploration's kind product question to the product manager, and brings its answer back (AFK-3126)", async () => {
    const product = await aSittingProduct();
    const pm = await aLiveRole(product.id, "product_manager");
    const asker = await anAsker(product.id, "explore");
    expect(roleFor({ seat: asker.spec.route!, head: headOf({ ...QUESTION, kind: "product" }) })).toBe("product_manager");
    const call = asker.session.askQuestions({ questions: [{ ...QUESTION, kind: "product" }], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => asker.session.routedTo === pm.row.id)).toBe(true);
    expect(await payloads(pm.row.id, "questions_routed")).toMatchObject([{ todo: asker.ref, questions: [QUESTION.question] }]);
    // Only the ops manager hears the cannot-rest line.
    expect(pm.cli.prompts.some((p) => p.includes("is not a Do and cannot rest"))).toBe(false);
    await heldAnswers.answerFromOrigin(pm.row.id, asker.ref, [
      { question: QUESTION.question, labels: ["Yes"], why: "the epic rules settle it" },
    ]);
    const result = JSON.parse(await call);
    expect(result.answers[0]).toMatchObject({ answer: "Yes", role: "product manager" });
  });

  it("keeps an exploration's unmarked question, and one whose role is off, the user's card (AFK-824, AFK-3126)", async () => {
    const product = await aSittingProduct();
    const ops = await aLiveRole(product.id, "ops_manager");
    const asker = await anAsker(product.id, "explore");
    expect(roleFor({ seat: asker.spec.route!, head: headOf(QUESTION) })).toBeNull();
    expect(roleFor({ seat: asker.spec.route!, head: headOf({ ...QUESTION, kind: "ux" }) })).toBeNull();
    const unmarked = asker.session.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never);
    void unmarked;
    expect(await until(() => asker.session.pendingPermission !== null)).toBe(true);
    expect(asker.session.routedTo).toBeNull();
    expect(await payloads(ops.row.id, "questions_routed")).toMatchObject([]);
  });

  it("leaves an exploration's and a pass's questions cards where no role is on (AFK-824)", async () => {
    const product = await createProduct(`A routing product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    for (const job of ["explore", "architecture", "ux"] as const) {
      const { route } = await PRODUCT_JOBS[job](product.id, "a-session");
      expect(route?.asker).toBe("attended");
      expect(routes(route!)).toBe(false);
    }
  });

  it("routes only what a role that is on takes, where the ops manager is off (AFK-3126)", async () => {
    const product = await createProduct(`A routing product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    for (const job of ["explore", "architecture", "ux"] as const) {
      const { route } = await PRODUCT_JOBS[job](product.id, "a-session");
      expect(roleFor({ seat: route!, head: headOf({ ...QUESTION, kind: "ops" }) })).toBeNull();
      expect(roleFor({ seat: route!, head: headOf({ ...QUESTION, kind: "product" }) })).toBe("product_manager");
    }
  });

  it("cards an exploration's kind ops question the ops manager couldn't be reached for, saying so (AFK-824)", async () => {
    const product = await aSittingProduct();
    const asker = await anAsker(product.id, "explore");
    const reach = vi
      .spyOn(questionRoutes as unknown as { reachRole: () => Promise<never> }, "reachRole")
      .mockRejectedValue(new Error("spawn failed"));
    try {
      const call = asker.session.askQuestions({ questions: [{ ...QUESTION, kind: "ops" }], remaining_estimate: 0 } as never);
      void call;
      expect(await until(() => asker.session.pendingPermission !== null)).toBe(true);
      expect(asker.session.grillState!.current).toMatchObject({ question: QUESTION.question, opsUnreached: true });
    } finally {
      reach.mockRestore();
    }
  });

  it("refuses an answer naming a session nothing is out with", async () => {
    const product = await aSittingProduct();
    const ops = await aLiveRole(product.id, "ops_manager");
    const pmRow = await createSession("product", product.id, "PM", "product_manager");
    await expect(
      heldAnswers.answerFromOrigin(ops.row.id, (await getSession(pmRow.id))!.ref!, [
        { question: QUESTION.question, labels: ["Yes"], why: "x" },
      ]),
    ).rejects.toThrow(/nothing from .* is out with you/);
  });
});

/* AFK-566: a question that hands the user an act carries `hand`. On a
   product with the ops manager on it goes there first, past the todo's
   origin; what the ops manager forwards reaches the user's card with the
   one-click reply, which comes back as the user's own words. */
describe("a hand-over", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const HAND = {
    question: "As the Account Holder, request the Tap to Pay entitlement at developer.apple.com?",
    header: "Apple entitlement",
    options: [{ label: "Requested", recommended: true }, { label: "Not now" }],
    hand: {
      wall: "named_person" as const,
      why: "Apple keeps entitlement requests to the Account Holder",
      tried: "no API requests entitlements; the agent identity is an Admin, not the Account Holder",
    },
  };
  let n = 0;

  async function aDo(opts: { ops: boolean }) {
    const product = await createProduct(`A hand product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    let roleRow: Awaited<ReturnType<typeof createSession>> | null = null;
    if (opts.ops) {
      await setProductRole(product.id, "ops_manager", true);
      roleRow = await createSession("product", product.id, "Ops manager", "ops_manager");
      const roleCli = new ScriptedCli();
      const role = new LiveSession(roleRow.id, async () => testSpec(), { query: roleCli.fn });
      live.set(roleRow.id, role);
      await running(roleCli, role);
    }
    const todo = await createTodo(product.id, "Request the entitlement", BY_HUMAN);
    const askerRow = await createSession("todo", todo.id, "Do");
    const askerCli = new ScriptedCli();
    const routeQuestions = vi.fn(async () => NOBODY);
    const hooks = await doRouteOf(askerRow.id, todo);
    const asker = new LiveSession(
      askerRow.id,
      async () => ({
        ...testSpec(),
        opsManagerOn: opts.ops,
        ...hooks,
        route: { ...hooks.route!, origin: true },
        reach: { ...hooks.reach, origin: routeQuestions },
      }),
      { query: askerCli.fn },
    );
    live.set(askerRow.id, asker);
    await running(askerCli, asker);
    return { roleRow, todo, askerRow, asker, routeQuestions };
  }

  it("goes to the ops manager first, past the origin, and its forward reaches the card with only its own options", async () => {
    const { roleRow, todo, askerRow, asker, routeQuestions } = await aDo({ ops: true });
    const call = asker.askQuestions({ questions: [HAND], remaining_estimate: 0 });
    await drain();
    expect(await until(() => asker.routedTo === roleRow!.id)).toBe(true);
    expect(routeQuestions).not.toHaveBeenCalled();
    expect(await payloads(askerRow.id, "hand_put")).toEqual([]);

    await heldAnswers.answerFromOrigin(roleRow!.id, todo.ref, [
      { question: HAND.question, forward: true, why: "named_person: only the Account Holder may request it" },
    ]);
    expect(await until(() => asker.grillState?.routedTo === undefined && !!asker.grillState)).toBe(true);
    const current = asker.grillState!.current;
    expect(current.kind).toBe("ops");
    expect(current.options.map((o) => o.label)).toEqual(["Requested", "Not now"]);
    expect(current.opsOff).toBeUndefined();
    expect(await until(async () => (await payloads(askerRow.id, "hand_put")).length === 1)).toBe(true);
    expect(await payloads(askerRow.id, "hand_put")).toEqual([{ question: HAND.question, wall: "named_person", via: "card" }]);

    expect(await asker.answerQuestion(HAND.question, ["Requested"])).toBe(true);
    const result = JSON.parse(await call);
    expect(result.answers[0]).toMatchObject({ question: HAND.question, answer: "Requested" });
    expect(result.answers[0].answeredBy).toBeUndefined();
    expect(await payloads(askerRow.id, "hand_answered")).toEqual([]);
  });

  it("goes to the origin as any question does where no ops manager is on, and the card says so", async () => {
    const { asker, routeQuestions } = await aDo({ ops: false });
    void asker.askQuestions({ questions: [HAND], remaining_estimate: 0 });
    await drain();
    expect(await until(() => !!asker.grillState)).toBe(true);
    expect(routeQuestions).toHaveBeenCalled();
    expect(asker.grillState!.current).toMatchObject({ opsOff: true, hand: HAND.hand });
  });
});
