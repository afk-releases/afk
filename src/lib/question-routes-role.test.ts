/**
 * Questions from roles, and the route's readers and forwards: to the
 * origin, to a role, and back to the Do (`question-routes.ts`).
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334, AFK-5221). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { opsHandMoves } from "@/lib/preambles";
import { clickOpsFacts, setClickOps } from "@/lib/click-ops-switch";
import { answerDelivery } from "@/lib/answer-delivery";
import { roleWakes } from "@/lib/role-wakes";
import { tickProduct } from "@/lib/delivery-lead-sweep";
import { claimAskedForTell, claimLikelihoodTell } from "@/lib/store/bound/delivery-lead";
import { setDocAccepted } from "@/lib/store/bound/docs";
import { platformText } from "@/lib/platform-text";
import { log } from "@/lib/log";
import { heldAnswers } from "@/lib/held-answers";
import { livePresence } from "@/lib/live-presence";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { peerMessages, readerKeyOf } from "@/lib/peer-messages";
import { recordPeerSend } from "@/lib/store/bound/peer-messages";
import { dueHeldWakes } from "@/lib/store/bound/held-wakes";
import { sessionManager } from "@/lib/session-manager";
import { PRODUCT_JOBS, drawnOrigin, TODO_MODES } from "@/lib/session-specs";
import { storeHooks, STORE_HOOKS } from "@/lib/session-hooks";
import { SCHEDULED_PASS_TASK } from "@/lib/wakes";
import { wakePass } from "@/lib/pass-schedule-sweep";
import { createPlanVerification, setPlanVerificationSession } from "@/lib/store/bound/plan-verifications";
import { createVerification, startVerification } from "@/lib/store/bound/verifications";
import type { RoleJob } from "@/lib/domain/jobs";
import { WORDLESS_LINE, isLiveStatus } from "@/lib/domain/sessions";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { createDeck, listSlidesForDeck as listSlidesForDeckForTest } from "@/lib/store/bound/decks";
import { getDeferredQuestion, openDeferredQuestionsFor, openDeferredQuestionsOfSession, deferredQuestionImage, withdrawDeferredQuestion } from "@/lib/store/bound/deferred-questions";
import { publishDesign } from "@/lib/store/bound/designs";
import { createDoc } from "@/lib/store/bound/docs";
import { createProduct, getProduct, setProductRole, recordUxPass, recordArchPass } from "@/lib/store/bound/products";
import { createSession, appendSessionEvent, getSession, setSessionCliId, listSessionEvents, listSessionsFor } from "@/lib/store/bound/sessions";
import { deleteSetting, getSetting, setSetting } from "@/lib/store/bound/settings";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { storedCards } from "@/lib/deferred-questions";
import { answerStoredCard } from "@/lib/stored-card-answers";
import { productSessionName } from "@/lib/session-name";
import { BY_HAND_WITHDRAWN, restoreRoleQuestions, ROLE_QUESTION_RESTORE_KEY } from "@/lib/role-question-restore";
import { notifySessionBlocked } from "@/lib/push";
import { Transcript } from "@/lib/transcript";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { ROUTE_PARK_MS } from "@/lib/session-cards";
import { classifyRest, classifyPeerTurn } from "./rest-verdict";
import { notifySessionWaiting, notifyProviderStop } from "@/lib/push";
import {
  initMessage,
  resultMessage,
  ScriptedCli,
  testSpec,
  doRouteOf,
  askStoring,
  makeSession,
  drain,
  until,
  payloads,
  grillsSinceAskCarry,
  ask,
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
// Money made tight where a test says (AFK-9568), as `moneyWait` reads it.
const money = vi.hoisted(() => ({ tight: null as string | null }));
vi.mock("./money-wait", async (real) => {
  const mod = await real<typeof import("./money-wait")>();
  return { ...mod, moneyWait: async (...args: Parameters<typeof mod.moneyWait>) => money.tight ?? (await mod.moneyWait(...args)) };
});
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

/* AFK-535, AFK-1905: a tech lead, a UX manager or the product manager the
   user is not in — a pass woken with the demo runs as one — stores its
   question as an Inbox card on a sitting product, never a slide, and a
   question may carry a picture and a canvas link onto its card. */
/** The product jobs that ask nothing, whose specs hold no route or store hook: a Verify, a click op's driver and afk's go-ahead check. */
// A filed conversation's reader (AFK-14297) asks nothing too, and runs at a client alone.
const ASKS_NOTHING: readonly string[] = ["verify", "click_op", "go_ahead", "conversation"];

describe("a role's question on a sitting product", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  let n = 0;
  let spawned: ScriptedCli[];
  let dir: string;
  let image: string;
  const realFactory = sessionManager.liveSession;
  const CANVAS = "https://claude.ai/design/p/abc?file=Booking.html";
  // What it is about (AFK-1231): a todo of the role's product, which
  // `aSittingRole` files.
  let subjectRef = "";
  const question = (img: string) => ({
    question: "Take the tighter booking list, or decline it?",
    header: "Booking list",
    options: [{ label: "Take", recommended: true }, { label: "Decline" }],
    image: img,
    canvas_url: CANVAS,
    subject: { ref: subjectRef },
  });

  beforeEach(async () => {
    spawned = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(id, async () => testSpec(), { query: cli.fn });
    };
    dir = mkdtempSync(path.join(tmpdir(), "afk-535-"));
    image = path.join(dir, "booking.png");
    writeFileSync(
      image,
      await sharp({ create: { width: 8, height: 6, channels: 3, background: "#c33" } }).png().toBuffer(),
    );
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
    rmSync(dir, { recursive: true, force: true });
  });

  /** A sitting product with the tech lead and UX manager on, an open deck, and a live role on the real role spec. */
  async function aSittingRole(job: RoleJob = "ux_manager", first = "go", title = "UX manager") {
    const product = await createProduct(`A sitting role product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    for (const role of ["product_manager", "tech_lead", "ux_manager"] as const) await setProductRole(product.id, role, true);
    if (job !== "product_manager" && job !== "tech_lead" && job !== "ux_manager") await setProductRole(product.id, job, true);
    subjectRef = (await createTodo(product.id, "Booking list", BY_HUMAN)).ref;
    const deck = await createDeck(product.id);
    const row = await createSession("product", product.id, title, job);
    await setSessionCliId(row.id, `cli-${row.id}`);
    const spec = await PRODUCT_JOBS[job](product.id, row.id);
    const cli = new ScriptedCli();
    const role = new LiveSession(
      row.id,
      async () => ({
        ...testSpec(),
        holdsSitting: spec.holdsSitting,
        cardRefusal: spec.cardRefusal,
        ...storeHooks(row.id, product.id),
      }),
      { query: cli.fn },
    );
    live.set(row.id, role);
    await role.start({ text: first });
    cli.push(initMessage("cli-1"));
    expect(await until(() => role.status === "running")).toBe(true);
    return { product, deck, row, cli, role, spec };
  }

  /* AFK-1633: every spec that can store a card spreads `storeHooks`, so a
     builder that stops spreading it, or a hook added to it, is checked on
     every job here — sitting or not (AFK-588). */
  it("names a Verify by the todo it verifies, and briefs it to review read only with its own skill (AFK-1746)", async () => {
    const product = await createProduct(`A verified product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Gets verified", BY_HUMAN);
    // A shaped policy (AFK-8819): a change's brief quotes the parts that apply, so its briefing lists the core alone.
    await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Verification standard", "## Core\nEvery change.\n## The store\nApplies to: `src/lib/store/**`\nEach one.");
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
    const row = await createSession("product", product.id, "Verify", "verify");
    expect(row.ref).toBeNull();
    await startVerification(v.id, row.id);
    const spec = await PRODUCT_JOBS.verify(product.id, row.id);
    expect(spec.name).toMatch(new RegExp(`(^|/)${product.slug}/verify/${todo.ref}$`));
    // Its kind's one skill (AFK-2008, AFK-1988's finding), found here by the round it claimed: this row was written with no kind, as a hub's old leader writes one.
    expect(spec.skills).toEqual(["afk:verify"]);
    expect(spec.systemPromptAppend).toContain("You are a Verify:");
    expect(spec.systemPromptAppend).toContain("`record_verify` is your one write");
    // None of a builder's or a designer's protocols: it lands, files and announces nothing.
    expect(spec.systemPromptAppend).not.toContain("call `land` with the repo and the branch");
    // An empty workspace, on a hub or off one (AFK-3920, AFK-4626, AFK-2282).
    expect(spec.systemPromptAppend).toContain("starts with no repo checked out: never work in it");
    vi.stubEnv("AFK_HUB", "1");
    try {
      expect((await PRODUCT_JOBS.verify(product.id, row.id)).systemPromptAppend).toContain("starts with no repo checked out: never work in it");
    } finally {
      vi.unstubAllEnvs();
    }
    expect(spec.systemPromptAppend).not.toContain("SendMessage all of them a one-line plan");
    expect(spec.systemPromptAppend).toContain("  - Core: Core");
    expect(spec.systemPromptAppend).not.toContain("Part: The store");
  });

  /* AFK-8821: the briefing names no todo, no session and no count that moves, so a product's
     next Verify reads it from the prompt cache its last one wrote; the brief says whose it is. */
  it("briefs every change Verify of a product alike, while the board moves between them (AFK-8821)", async () => {
    const product = await createProduct(`A twice-verified product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const specOf = async (title: string) => {
      const todo = await createTodo(product.id, title, BY_HUMAN);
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
      const row = await createSession("product", product.id, "Verify", "verify");
      await startVerification(v.id, row.id);
      return { todo, spec: await PRODUCT_JOBS.verify(product.id, row.id) };
    };
    const first = await specOf("Gets verified first");
    const second = await specOf("Gets verified second");
    expect(second.spec.name).not.toBe(first.spec.name);
    expect(second.spec.systemPromptAppend).toBe(first.spec.systemPromptAppend);
    expect(first.spec.systemPromptAppend).not.toContain(first.todo.ref);
  });

  it("names a plan Verify by the exploration whose draft it reads, with the plan skill (AFK-1750)", async () => {
    const product = await createProduct(`A planned product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const exploration = await createSession("product", product.id, "Plan it");
    // A shaped policy (AFK-8819): a plan Verify is quoted no rules, so its briefing keeps each part, by heading alone (AFK-13515).
    await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Verification standard", "## Core\nEvery change.\n## The store\nApplies to: `src/lib/store/**`\nEach one.");
    const v = await createPlanVerification({
      productId: product.id,
      explorationSessionId: exploration.id,
      docId: "a-draft",
      designId: null,
      contentKey: "doc:x",
      round: 1,
      context: "",
      rulings: [],
    });
    const row = await createSession("product", product.id, "Verify", "verify");
    expect(row.ref).toBeNull();
    await setPlanVerificationSession(v.id, row.id);
    const spec = await PRODUCT_JOBS.verify(product.id, row.id);
    expect(spec.name).toMatch(new RegExp(`(^|/)${product.slug}/verify/${exploration.ref}$`));
    expect(spec.skills).toEqual(["afk:verify-plan"]);
    expect(spec.systemPromptAppend).toContain("  - Part: The store\n");
    expect(spec.systemPromptAppend).not.toContain("`src/lib/store/**`");
    expect(spec.systemPromptAppend).toContain(`You are the plan Verify for ${exploration.ref}`);
    expect(spec.systemPromptAppend).toContain("`record_verify` is your one write");
    expect(spec.systemPromptAppend).not.toContain("SendMessage all of them a one-line plan");
  });

  /* AFK-7627: a session on no todo holds a routed batch for its holder only
     where afk-tool asked it; a Do parks on any route past its bound. */
  it("gives the Do a hold for every route, and every other asking job one for afk-tool alone", async () => {
    const product = await createProduct(`A holding product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ops_manager", true);
    const todo = await createTodo(product.id, "Holds its routes", BY_HUMAN);
    const doSpec = await TODO_MODES.do.spec(todo.id, "a-session");
    expect(doSpec.holdWith).toBeTypeOf("function");
    expect(doSpec.holdsOnlyByCommand).toBe(false);
    for (const job of Object.keys(PRODUCT_JOBS) as (keyof typeof PRODUCT_JOBS)[]) {
      // A click op's driver asks nothing either: its spec is its run's alone (AFK-10220); nor does afk's go-ahead check (AFK-10942).
      if (ASKS_NOTHING.includes(job)) continue;
      const spec = await PRODUCT_JOBS[job](product.id, "a-session");
      expect(spec.holdWith, `${job}'s holdWith`).toBeTypeOf("function");
      expect(spec.holdsOnlyByCommand, `${job}'s holdsOnlyByCommand`).toBe(true);
    }
  });

  it("gives every product job and the Do every store hook", async () => {
    for (const sitting of [true, false]) {
      const product = await createProduct(`A storing product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      if (sitting) await setProductRole(product.id, "product_manager", true);
      await setProductRole(product.id, "ops_manager", true);
      const todo = await createTodo(product.id, "Stores its cards", BY_HUMAN);
      const specs: [string, Awaited<ReturnType<typeof TODO_MODES.do.spec>>][] = [["do", await TODO_MODES.do.spec(todo.id, "a-session")]];
      for (const job of Object.keys(PRODUCT_JOBS) as (keyof typeof PRODUCT_JOBS)[]) {
        // A Verify asks nothing and stores no card (AFK-1746), so it holds no store hook; nor does a click op's driver (AFK-10220), nor afk's go-ahead check (AFK-10942).
        if (ASKS_NOTHING.includes(job)) continue;
        specs.push([job, await PRODUCT_JOBS[job](product.id, "a-session")]);
      }
      for (const [job, spec] of specs) {
        for (const hook of STORE_HOOKS) expect(spec[hook], `${job}'s ${hook}${sitting ? " at a sitting" : ""}`).toBeTypeOf("function");
      }
    }
  });

  for (const job of ["ux_manager", "tech_lead", "product_manager"] as const) {
    it(`stores the ${job}'s question as an Inbox card with its picture and canvas link, and adds no slide (AFK-1905)`, async () => {
      const { deck, row, role } = await aSittingRole(job);
      const result = JSON.parse(await askStoring(role, { questions: [question(image)], remaining_estimate: 0 }));
      expect(result.deferred).toEqual([question(image).question]);
      expect(result.note).not.toMatch(/sitting|slide/);
      expect((await listSessionEvents(row.id)).some((e) => e.type === "permission_request")).toBe(false);
      expect(await payloads(row.id, "questions_deferred")).toEqual([{ questions: [question(image).question], card: true }]);

      const [q] = await openDeferredQuestionsOfSession(row.id);
      expect(q).toMatchObject({ todoId: null, canvasUrl: CANVAS, hasImage: true, handedAt: null, subject: { ref: subjectRef } });
      expect(await deferredQuestionImage(q.id)).toMatchObject({ name: "booking.png", mediaType: "image/png" });
      expect((await storedCards()).map((c) => c.id)).toContain(q.id);
      expect(await listSlidesForDeckForTest(deck.id)).toEqual([]);
    });
  }

  it("refuses a role's unattended question that names no subject, saying it goes to the Inbox", async () => {
    const { role } = await aSittingRole("tech_lead");
    const { subject: _, ...bare } = question(image);
    await expect(role.askQuestions({ questions: [bare], remaining_estimate: 0 })).rejects.toThrow(/names no subject[^]*card in their Inbox/);
  });

  it("carries no question to the next deck", async () => {
    const { product, row, role } = await aSittingRole();
    await askStoring(role, { questions: [question(image)], remaining_estimate: 0 });
    const next = await createDeck(product.id);
    expect(await listSlidesForDeckForTest(next.id)).toEqual([]);
    expect(await openDeferredQuestionsOfSession(row.id)).toHaveLength(1);
  });

  it("revives the ended role with its card's answer", async () => {
    const { row, role } = await aSittingRole();
    await askStoring(role, { questions: [question(image)], remaining_estimate: 0 });
    live.delete(row.id);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    const [q] = await openDeferredQuestionsOfSession(row.id);
    expect(await answerStoredCard(q.id, ["Take"], null)).not.toBeNull();
    await answerDelivery.deliverAnswersOf(q);
    expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes('user picked "Take"'))))).toBe(true);
    expect((await getDeferredQuestion(q.id))!.toldAt).not.toBeNull();
  });

  /* AFK-1018, AFK-1906: a scheduled pass ends once it has stamped, a peer's
     message to an ended role reaches the role, and ending or replacing a
     role's session leaves its stored questions in the Inbox. */
  const scheduledUx = `${SCHEDULED_PASS_TASK.ux} Nobody is watching.`;
  it("ends a scheduled pass at the end of its stamping turn, and leaves its question in the Inbox", async () => {
    const { product, deck, row, cli, role } = await aSittingRole("ux_manager", scheduledUx);
    await askStoring(role, { questions: [question(image)], remaining_estimate: 0 });
    await recordUxPass(product.id);
    cli.push(resultMessage());
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    expect(await payloads(row.id, "session_ended")).toEqual([{ by: "finished", stamped: true }]);
    const [q] = await openDeferredQuestionsOfSession(row.id);
    expect((await storedCards()).map((c) => c.id)).toContain(q.id);
  });

  it("ends a stamped pass again after the turn an answer revives it for", async () => {
    const { product, deck, row, cli, role } = await aSittingRole("ux_manager", scheduledUx);
    await askStoring(role, { questions: [question(image)], remaining_estimate: 0 });
    await recordUxPass(product.id);
    cli.push(resultMessage());
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    live.delete(row.id);
    const [q] = await openDeferredQuestionsOfSession(row.id);
    expect(await answerStoredCard(q.id, ["Take"], null)).not.toBeNull();
    await answerDelivery.deliverAnswersOf(q);
    expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes('user picked "Take"'))))).toBe(true);
    const revived = spawned.find((c) => c.prompts.some((p) => p.includes('user picked "Take"')))!;
    revived.push(resultMessage());
    expect(await until(() => revived.promptStreamEnded)).toBe(true);
    expect((await payloads(row.id, "session_ended")).filter((p) => (p as { stamped?: boolean }).stamped)).toHaveLength(2);
  });

  it("leaves a pass Run now started, and a scheduled pass not yet stamped, running at its turn's end", async () => {
    const runNow = await aSittingRole("ux_manager", "Use the afk:improve-ux skill to run a UX pass on this product.");
    await recordUxPass(runNow.product.id);
    runNow.cli.push(resultMessage());
    await drain();
    expect(runNow.cli.promptStreamEnded).toBe(false);

    const scheduled = await aSittingRole("ux_manager", scheduledUx);
    scheduled.cli.push(resultMessage());
    await drain();
    expect(scheduled.cli.promptStreamEnded).toBe(false);
  });

  it("ends a stamped scheduled codebase pass only on its own stamp, not the UX pass's", async () => {
    const { product, cli } = await aSittingRole("tech_lead", `${SCHEDULED_PASS_TASK.architecture} Nobody is watching.`);
    await recordUxPass(product.id);
    cli.push(resultMessage());
    await drain();
    expect(cli.promptStreamEnded).toBe(false);
    await recordArchPass(product.id, {});
    cli.push(resultMessage());
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
  });

  it("keeps a role's questions when the user ends it by hand, and its role hears their answer fresh", async () => {
    const { product, row, role } = await aSittingRole();
    const review = await createDoc({ sessionId: row.id, record: true }, "2026-10-14 UX review", "- Booking list: asked in the Inbox");
    await askStoring(role, { questions: [question(image)], remaining_estimate: 0 });
    await role.endByHand();
    expect(await openDeferredQuestionsOfSession(row.id)).toHaveLength(1);
    const [q] = await openDeferredQuestionsOfSession(row.id);
    expect(await answerStoredCard(q.id, ["Take"], null)).not.toBeNull();
    await answerDelivery.deliverAnswersOf(q);
    expect(
      await until(() => spawned.some((c) => c.prompts.some((p) => p.includes(`${row.ref}, an earlier session of your role`) && p.includes('user picked "Take"')))),
    ).toBe(true);
    expect(spawned.some((c) => c.prompts.some((p) => p.includes(`"2026-10-14 UX review" (doc_id ${review.id})`)))).toBe(true);
    const sessions = (await listSessionsFor("product", product.id)).filter((s) => s.job === "ux_manager");
    expect(sessions.map((s) => s.id)).toContain(row.id);
    expect(sessions).toHaveLength(2);
    expect((await getDeferredQuestion(q.id))!.toldAt).not.toBeNull();
  });

  it("keeps a role's questions when a replace ends it", async () => {
    const { row, role } = await aSittingRole();
    await askStoring(role, { questions: [question(image)], remaining_estimate: 0 });
    await role.endByHand({ replacing: true });
    expect(await openDeferredQuestionsOfSession(row.id)).toHaveLength(1);
  });

  /* AFK-7160: a role session resting `waiting` on its own stored card held
     its role off every later wake for as long as the card stood, since
     nothing ends such a rest. An unattended wake now replaces it, and the
     card's answer reaches the fresh session (AFK-1018). */
  /** A role whose turn stored a card and came to rest on it, idle. */
  async function restingOnItsCard(job: "delivery_lead" | "ux_manager" = "delivery_lead") {
    const sat = await aSittingRole(job);
    await askStoring(sat.role, { questions: [question(image)], remaining_estimate: 0 });
    sat.cli.push(resultMessage());
    expect(await until(() => sat.role.status === "idle" && sat.role.restVerdict?.state === "waiting")).toBe(true);
    return sat;
  }
  const wakeOf = (productId: string, opts: { attended: boolean; replaceIfLive?: boolean } = { attended: false }) =>
    roleWakes.wakeRole({ altitude: "product", id: productId }, "ux_manager", { label: "UX pass", task: platformText("Look again."), scheduled: !opts.attended, ...opts });

  it("has the Delivery lead's next due tick replace its session resting on a stored card, the card still open and its answer reaching the role", async () => {
    const { product, row, role } = await restingOnItsCard();
    const standard = await createDoc({ productId: product.id, roleJob: "delivery_lead" }, "Balance standard", "1. The line first.");
    await setDocAccepted(standard.id, true);
    // Its once-only tells said already, so the tick's one act is the daily run.
    await claimLikelihoodTell(product.id, new Date().toISOString());
    await claimAskedForTell(product.id, new Date().toISOString());
    const before = spawned.length;
    expect(await tickProduct((await getProduct(product.id))!, new Date())).toBe("daily");
    expect(await until(async () => (await payloads(row.id, "session_ended")).length > 0)).toBe(true);
    expect(await payloads(row.id, "session_ended")).toEqual([{ by: "replaced" }]);
    expect(live.get(row.id)?.status ?? "ended").toBe("ended");
    const leads = (await listSessionsFor("product", product.id)).filter((s) => s.job === "delivery_lead");
    expect(leads).toHaveLength(2);
    expect(await until(() => spawned.length > before)).toBe(true);
    void role;

    // The card is still the user's, and their answer reaches the role's fresh session.
    const [q] = await openDeferredQuestionsOfSession(row.id);
    expect((await storedCards()).map((c) => c.id)).toContain(q.id);
    expect(await answerStoredCard(q.id, ["Take"], null)).not.toBeNull();
    await answerDelivery.deliverAnswersOf(q);
    expect(await until(() => spawned.slice(before).some((c) => c.prompts.some((p) => p.includes('user picked "Take"'))))).toBe(true);
    expect((await getDeferredQuestion(q.id))!.toldAt).not.toBeNull();
  });

  it("replaces a role resting on its card for an unattended wake once nobody views it, and never for Run now", async () => {
    const { product, row, role } = await restingOnItsCard("ux_manager");
    expect(await wakeOf(product.id, { attended: true })).toMatchObject({ ok: false, reason: "already-live" });
    const leave = role.addViewer();
    expect(await wakeOf(product.id)).toMatchObject({ ok: false, reason: "already-live" });
    leave();
    expect(await wakeOf(product.id)).toMatchObject({ ok: true });
    expect(await until(async () => (await payloads(row.id, "session_ended")).length > 0)).toBe(true);
    expect(await openDeferredQuestionsOfSession(row.id)).toHaveLength(1);
  });

  it("carries the replace across a carried rest, as a peer's message leaves it", async () => {
    const { product, row, cli, role } = await restingOnItsCard("ux_manager");
    const said = "Is SHOP-3 yours?";
    await role.sendPlatformMessage(platformText(said), { type: "peer_message_relayed", payload: { from: "x/do/X-1" } }, { from: "x/do/X-1", text: said });
    cli.push(resultMessage());
    expect(await until(async () => (await payloads(row.id, "rest")).some((r) => (r as { carried?: boolean; startedBy?: string }).startedBy === "peer"))).toBe(true);
    expect(role.restVerdict?.state).toBe("waiting");
    expect(await wakeOf(product.id)).toMatchObject({ ok: true });
    expect(await until(async () => (await payloads(row.id, "session_ended")).length > 0)).toBe(true);
  });

  it("refuses an unattended wake beside a role session it may not end", async () => {
    // Mid-turn.
    const busy = await aSittingRole("ux_manager");
    await askStoring(busy.role, { questions: [question(image)], remaining_estimate: 0 });
    expect(await wakeOf(busy.product.id)).toMatchObject({ ok: false, reason: "already-live" });
    // Holding a finding it took and still owes a card for (AFK-344).
    const taken = await restingOnItsCard("ux_manager");
    await appendSessionEvent(taken.row.id, "finding_taken", { todo: "AFK-1", questions: ["a finding"] });
    expect(await wakeOf(taken.product.id)).toMatchObject({ ok: false, reason: "already-live" });
    // Waiting with no card of its own standing.
    const bare = await restingOnItsCard("ux_manager");
    for (const q of await openDeferredQuestionsOfSession(bare.row.id)) await withdrawDeferredQuestion(q.id, "withdrawn");
    expect(await wakeOf(bare.product.id)).toMatchObject({ ok: false, reason: "already-live" });
    // Waiting on a background task of its own, beside its card.
    const tasked = await restingOnItsCard("ux_manager");
    tasked.role.liveTasks = [{ taskType: "local_bash", description: "Watch the deploy" }];
    expect(await wakeOf(tasked.product.id)).toMatchObject({ ok: false, reason: "already-live" });
    // Held by a usage window.
    const limited = await restingOnItsCard("ux_manager");
    limited.role.usageLimited = { until: new Date(Date.now() + 3_600_000).toISOString(), line: "waiting for its usage window" };
    expect(await wakeOf(limited.product.id)).toMatchObject({ ok: false, reason: "already-live" });
    // Two live, one mid-turn: neither is ended.
    const two = await restingOnItsCard("ux_manager");
    const other = await createSession("product", two.product.id, "UX manager", "ux_manager");
    const otherCli = new ScriptedCli();
    const second = new LiveSession(other.id, async () => testSpec(), { query: otherCli.fn });
    live.set(other.id, second);
    await second.start({ text: "go" });
    otherCli.push(initMessage("cli-2"));
    expect(await until(() => second.status === "running")).toBe(true);
    // The refusal names the session that refused, never the first live one (AFK-9568).
    expect(await wakeOf(two.product.id)).toEqual({ ok: false, reason: "already-live", holder: other.id });
    expect(two.role.status).toBe("idle");
    for (const s of [busy, taken, bare, tasked, limited, two]) expect(await payloads(s.row.id, "session_ended")).toEqual([]);
  });

  /* AFK-7977: a role session resting `stalled` held its role off every
     later wake, since it holds nothing that ends it: the Delivery lead's on
     afk from 13:59 on 17 Nov 2026. An unattended wake now replaces it, within
     the bounds a card's rest keeps. */
  /** A role whose turn ended without finishing and without asking, idle. */
  async function restingStalled(job: "delivery_lead" | "ux_manager" = "ux_manager") {
    const sat = await aSittingRole(job);
    vi.mocked(classifyRest).mockResolvedValueOnce({ state: "stalled", line: "Blocked on AFK-1; no wake-up task" });
    sat.cli.push({ type: "assistant", session_id: "cli-1", message: { role: "assistant", content: [{ type: "text", text: "Blocked on AFK-1." }] } } as never);
    sat.cli.push(resultMessage());
    expect(await until(() => sat.role.status === "idle" && sat.role.restVerdict?.state === "stalled")).toBe(true);
    return sat;
  }

  it("has an unattended wake replace a stalled role session, the fresh session hearing the wake and the log naming what it last said", async () => {
    const info = vi.spyOn(log, "info");
    try {
      const { product, row } = await restingStalled();
      const before = spawned.length;
      expect(await wakeOf(product.id)).toMatchObject({ ok: true });
      expect(await until(async () => (await payloads(row.id, "session_ended")).length > 0)).toBe(true);
      expect(await payloads(row.id, "session_ended")).toEqual([{ by: "replaced" }]);
      expect(await until(() => spawned.slice(before).some((c) => c.prompts.some((p) => p.includes("Look again."))))).toBe(true);
      const lines = info.mock.calls.filter(([m]) => m === "role-wakes").map(([, line]) => String(line));
      expect(lines).toContain(`ux_manager's UX pass wake on ${product.name} replaced its live session ${row.ref}, idle and stalled: Blocked on AFK-1; no wake-up task`);
    } finally {
      info.mockRestore();
    }
  });

  it("keeps a stalled role session for a viewer, a taken finding, a task, a usage window and Run now", async () => {
    const viewed = await restingStalled();
    const leave = viewed.role.addViewer();
    expect(await wakeOf(viewed.product.id)).toMatchObject({ ok: false, reason: "already-live" });
    leave();
    const taken = await restingStalled();
    await appendSessionEvent(taken.row.id, "finding_taken", { todo: "AFK-1", questions: ["a finding"] });
    expect(await wakeOf(taken.product.id)).toMatchObject({ ok: false, reason: "already-live" });
    const tasked = await restingStalled();
    tasked.role.liveTasks = [{ taskType: "local_bash", description: "Watch the deploy" }];
    expect(await wakeOf(tasked.product.id)).toMatchObject({ ok: false, reason: "already-live" });
    const limited = await restingStalled();
    limited.role.usageLimited = { until: new Date(Date.now() + 3_600_000).toISOString(), line: "waiting for its usage window" };
    expect(await wakeOf(limited.product.id)).toMatchObject({ ok: false, reason: "already-live" });
    const attended = await restingStalled();
    expect(await wakeOf(attended.product.id, { attended: true })).toMatchObject({ ok: false, reason: "already-live" });
    for (const s of [viewed, taken, tasked, limited, attended]) expect(await payloads(s.row.id, "session_ended")).toEqual([]);
  });

  /* AFK-9176: a role session whose turn ended before it said anything had
     no rest at all, so no wake replaced it: a Security lead's, from a usage
     limit no stamp caught at 19:17 on 18 Nov 2026, held its product's pass
     off for days. It now rests `stalled` on its own line, which a wake
     replaces as it does any stall, putting back the stamps on what it was
     told and never heard. */
  /** A role whose turn ended in an error before it said a word, idle: having compacted on the way, where `compacted` (AFK-9269). */
  async function restingWordless(compacted = false) {
    const sat = await aSittingRole("ux_manager");
    if (compacted) sat.cli.push({ type: "system", subtype: "compact_boundary", session_id: "cli-1", compact_metadata: { pre_tokens: 90_000, post_tokens: 9_000 } } as never);
    sat.cli.push({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "cli-1" } as never);
    expect(await until(() => sat.role.status === "idle" && sat.role.restVerdict !== null)).toBe(true);
    expect(sat.role.restVerdict).toEqual({ state: "stalled", line: WORDLESS_LINE });
    return sat;
  }

  it.each([
    { name: "", compacted: false },
    { name: ", having compacted", compacted: true },
  ])("has an unattended wake replace a role whose turn said nothing$name, its teller's stamp put back and the log naming it", async ({ compacted }) => {
    const info = vi.spyOn(log, "info");
    try {
      const { product, row } = await restingWordless(compacted);
      const key = `afk-9176-told-${row.id}`;
      await setSetting(key, "told");
      await appendSessionEvent(row.id, "checkout_refused", { told: { kind: "setting", key, value: "told" } });
      const before = spawned.length;
      expect(await wakeOf(product.id)).toMatchObject({ ok: true });
      expect(await until(async () => (await payloads(row.id, "session_ended")).length > 0)).toBe(true);
      expect(await payloads(row.id, "session_ended")).toEqual([{ by: "replaced" }]);
      expect(await until(() => spawned.slice(before).some((c) => c.prompts.some((p) => p.includes("Look again."))))).toBe(true);
      expect(await getSetting(key)).toBeNull();
      expect((await payloads(row.id, "told_lost")).map((p) => (p as { type: string }).type)).toEqual(["checkout_refused"]);
      const lines = info.mock.calls.filter(([m]) => m === "role-wakes").map(([, line]) => String(line));
      expect(lines).toContain(`ux_manager's UX pass wake on ${product.name} replaced its live session ${row.ref}, idle and stalled: ${WORDLESS_LINE}`);
    } finally {
      info.mockRestore();
    }
  });

  it("keeps a role whose turn said nothing for a viewer, a task, a usage window and Run now", async () => {
    const viewed = await restingWordless();
    const leave = viewed.role.addViewer();
    expect(await wakeOf(viewed.product.id)).toMatchObject({ ok: false, reason: "already-live" });
    leave();
    const tasked = await restingWordless();
    tasked.role.liveTasks = [{ taskType: "local_bash", description: "Watch the deploy" }];
    expect(await wakeOf(tasked.product.id)).toMatchObject({ ok: false, reason: "already-live" });
    const limited = await restingWordless();
    limited.role.usageLimited = { until: new Date(Date.now() + 3_600_000).toISOString(), line: "waiting for its usage window" };
    expect(await wakeOf(limited.product.id)).toMatchObject({ ok: false, reason: "already-live" });
    const attended = await restingWordless();
    expect(await wakeOf(attended.product.id, { attended: true })).toMatchObject({ ok: false, reason: "already-live" });
    for (const s of [viewed, tasked, limited, attended]) expect(await payloads(s.row.id, "session_ended")).toEqual([]);
  });

  it("replaces a role resting on its card beside an ambient watcher only", async () => {
    const { product, row, role } = await restingOnItsCard("ux_manager");
    role.liveTasks = [{ taskType: "monitor_ws", description: "artifact watcher", ambient: true }];
    expect(await wakeOf(product.id)).toMatchObject({ ok: true });
    expect(await until(async () => (await payloads(row.id, "session_ended")).length > 0)).toBe(true);
  });

  it("says a refused unattended wake in the log once an hour, naming the role, the product, the reason and the live session", async () => {
    roleWakes.forgetRefusalsForTests();
    const info = vi.spyOn(log, "info");
    try {
      const { product, row } = await aSittingRole("ux_manager");
      const lines = () => info.mock.calls.filter(([m, line]) => m === "role-wakes" && String(line).includes(product.name)).map(([, line]) => String(line));
      expect(await wakeOf(product.id)).toEqual({ ok: false, reason: "already-live", holder: row.id });
      expect(await wakeOf(product.id)).toMatchObject({ ok: false, reason: "already-live" });
      expect(lines()).toHaveLength(1);
      expect(lines()[0]).toContain(`ux_manager's UX pass wake on ${product.name} was refused already-live`);
      expect(lines()[0]).toContain(`held by its live session ${row.ref}`);
      // An attended wake is a person's, who hears the refusal themselves.
      expect(await wakeOf(product.id, { attended: true })).toMatchObject({ ok: false, reason: "already-live" });
      expect(lines()).toHaveLength(1);
      const owner = { altitude: "product" as const, id: product.id };
      await roleWakes.logRefusal(owner, "ux_manager", "UX pass", { ok: false, reason: "already-live", holder: row.id }, Date.now() + 59 * 60_000);
      expect(lines()).toHaveLength(1);
      await roleWakes.logRefusal(owner, "ux_manager", "UX pass", { ok: false, reason: "already-live", holder: row.id }, Date.now() + 61 * 60_000);
      expect(lines()).toHaveLength(2);
    } finally {
      info.mockRestore();
    }
  });

  // AFK-8391: the held-wake check's spells, written here whether or not the line is.
  it("notes every refused wake into its holder's spell, inside the hourly gate too, and a refusal mid-turn counts for nothing", async () => {
    roleWakes.forgetRefusalsForTests();
    const { product, row, cli, role } = await aSittingRole("ux_manager");
    const owner = { altitude: "product" as const, id: product.id };
    const refused = { ok: false as const, reason: "already-live" as const, holder: row.id };
    const spells = async () => (await dueHeldWakes(0)).filter((h) => h.ownerId === product.id);
    const t = Date.now();
    // Mid-turn: the holder is busy for a reason, so no spell stands.
    await roleWakes.logRefusal(owner, "ux_manager", "UX pass", refused, t);
    expect(await spells()).toEqual([]);
    cli.push(resultMessage());
    expect(await until(() => role.status === "idle")).toBe(true);
    await roleWakes.logRefusal(owner, "ux_manager", "UX pass", refused, t + 60_000);
    // Inside the hour in which the log says it once, the spell still moves.
    await roleWakes.logRefusal(owner, "ux_manager", "UX pass", refused, t + 30 * 60_000);
    expect(await spells()).toEqual([
      expect.objectContaining({ job: "ux_manager", holder: row.id, since: new Date(t + 60_000).toISOString(), lastAt: new Date(t + 30 * 60_000).toISOString(), refusals: 2, holderStatus: "idle", atRest: true }),
    ]);
  });

  /* AFK-9568: a due codebase pass waited until no session of its role was
     live, while routed questions kept one live most of the day: 16.8 hours
     late on 23 Nov 2026. The schedule's codebase, UX and security passes
     now start beside any live session of their role but a pass of their
     own kind, and end none of them. */
  /** A live session of `job`, titled `title`: mid-turn, or resting `finished` where `finished`. */
  async function aLiveRole(job: RoleJob, title: string, finished = false) {
    const sat = await aSittingRole(job, "go", title);
    if (!finished) return sat;
    vi.mocked(classifyRest).mockResolvedValueOnce({ state: "finished", line: "Nothing left to do." });
    sat.cli.push({ type: "assistant", session_id: "cli-1", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } } as never);
    sat.cli.push(resultMessage());
    expect(await until(() => sat.role.status === "idle" && sat.role.restVerdict?.state === "finished")).toBe(true);
    return sat;
  }
  const sessionsOf = async (productId: string, job: RoleJob) => (await listSessionsFor("product", productId)).filter((s) => s.job === job);

  it.each([
    { name: "mid-turn", finished: false },
    { name: "resting finished", finished: true },
  ])("wakes a due codebase pass beside a tech lead session $name, ending it not", async ({ finished }) => {
    const { product, row, role } = await aLiveRole("tech_lead", "Tech lead", finished);
    expect(await wakePass(product.id, "architecture", false)).toMatchObject({ ok: true });
    expect(await sessionsOf(product.id, "tech_lead")).toHaveLength(2);
    expect(role.status).toBe(finished ? "idle" : "running");
    expect(await payloads(row.id, "session_ended")).toEqual([]);
  });

  it.each([
    { name: "mid-turn", finished: false },
    { name: "resting finished", finished: true },
  ])("refuses a due codebase pass beside a live codebase pass $name, naming it", async ({ finished }) => {
    const { product, row } = await aLiveRole("tech_lead", "Codebase pass · 23 Nov 2026", finished);
    expect(await wakePass(product.id, "architecture", false)).toEqual({ ok: false, reason: "already-live", holder: row.id });
    expect(await sessionsOf(product.id, "tech_lead")).toHaveLength(1);
    expect(await payloads(row.id, "session_ended")).toEqual([]);
  });

  it("refuses a due codebase pass beside a live pass under its pre-AFK-2424 title, and wakes it beside another kind's pass title", async () => {
    const old = await aLiveRole("tech_lead", "Architecture pass · 20 Oct 2026");
    expect(await wakePass(old.product.id, "architecture", false)).toEqual({ ok: false, reason: "already-live", holder: old.row.id });
    // A tech lead session titled like the UX pass is no pass of the tech lead's.
    const other = await aLiveRole("tech_lead", "UX pass · 23 Nov 2026");
    expect(await wakePass(other.product.id, "architecture", false)).toMatchObject({ ok: true });
  });

  it.each([
    { pass: "ux" as const, job: "ux_manager" as const },
    { pass: "security" as const, job: "security_lead" as const },
  ])("wakes a due $pass pass beside a live $job session", async ({ pass, job }) => {
    const { product, row } = await aLiveRole(job, "Routed question");
    expect(await wakePass(product.id, pass, false)).toMatchObject({ ok: true });
    expect(await sessionsOf(product.id, job)).toHaveLength(2);
    expect(await payloads(row.id, "session_ended")).toEqual([]);
  });

  it("leaves a routed session resting on its card live beside the pass, the card its own", async () => {
    const { product, row, role } = await restingOnItsCard("ux_manager");
    expect(await wakePass(product.id, "ux", false)).toMatchObject({ ok: true });
    expect(await sessionsOf(product.id, "ux_manager")).toHaveLength(2);
    expect(role.status).toBe("idle");
    expect(await payloads(row.id, "session_ended")).toEqual([]);
    expect(await openDeferredQuestionsOfSession(row.id)).toHaveLength(1);
  });

  it("still refuses the operations pass beside a live ops manager, and Run now beside any live session of the role", async () => {
    const ops = await aLiveRole("ops_manager", "Ops manager");
    expect(await wakePass(ops.product.id, "operations", false)).toEqual({ ok: false, reason: "already-live", holder: ops.row.id });
    const lead = await aLiveRole("tech_lead", "Tech lead");
    expect(await wakePass(lead.product.id, "architecture", true)).toEqual({ ok: false, reason: "already-live", holder: lead.row.id });
  });

  it("refuses a due pass `money` while money is tight, and holds two sweeps' wakes of it to one start", async () => {
    const { product } = await aLiveRole("tech_lead", "Tech lead");
    money.tight = "the last 7 days spent a week at the pace";
    try {
      expect(await wakePass(product.id, "architecture", false)).toEqual({ ok: false, reason: "money", why: "the last 7 days spent a week at the pace" });
    } finally {
      money.tight = null;
    }
    const both = await Promise.all([wakePass(product.id, "architecture", false), wakePass(product.id, "architecture", false)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    // The single flight's refusal names no holder: no live session refused it.
    expect(both.find((r) => !r.ok)).toEqual({ ok: false, reason: "already-live" });
    expect(await sessionsOf(product.id, "tech_lead")).toHaveLength(2);
  });

  it("notes a pass's refusals into one spell of the pass, whichever session refused, the reasons listed and a reason that explains the wait breaking it", async () => {
    roleWakes.forgetRefusalsForTests();
    const one = await aLiveRole("ux_manager", "UX pass · 22 Nov 2026", true);
    const owner = { altitude: "product" as const, id: one.product.id };
    const spell = async () => (await dueHeldWakes(0)).filter((h) => h.ownerId === one.product.id);
    const refuse = (result: Parameters<typeof roleWakes.logRefusal>[3], ms: number) => roleWakes.logRefusal(owner, "ux_manager", "UX pass", result, t + ms, "ux");
    const t = Date.now();
    await refuse({ ok: false, reason: "already-live", holder: one.row.id }, 0);
    await refuse({ ok: false, reason: "adopting" }, 60_000);
    await refuse({ ok: false, reason: "already-live" }, 120_000);
    await refuse({ ok: false, reason: "already-live", holder: one.row.id }, 180_000);
    expect(await spell()).toEqual([
      expect.objectContaining({
        holder: "pass:ux",
        since: new Date(t).toISOString(),
        lastAt: new Date(t + 180_000).toISOString(),
        refusals: 4,
        holderStatus: `already-live:${one.row.id}, adopting, already-live`,
        atRest: true,
      }),
    ]);
    // No row for the session that refused: the pass's spell is the pass's.
    expect((await dueHeldWakes(0)).filter((h) => h.holder === one.row.id)).toEqual([]);
    for (const breaks of [
      { ok: false as const, reason: "money" as const, why: "tight" },
      { ok: false as const, reason: "paused" as const },
      { ok: false as const, reason: "held" as const, why: "every account is held", backAt: null },
    ]) {
      await refuse({ ok: false, reason: "adopting" }, 240_000);
      expect(await spell()).toHaveLength(1);
      await refuse(breaks, 300_000);
      expect(await spell(), breaks.reason).toEqual([]);
    }
    // A pass of its kind mid-turn is the pass running: it breaks the spell too.
    const busy = await aLiveRole("ux_manager", "UX pass · 23 Nov 2026");
    await roleWakes.logRefusal({ altitude: "product", id: busy.product.id }, "ux_manager", "UX pass", { ok: false, reason: "adopting" }, t, "ux");
    await roleWakes.logRefusal({ altitude: "product", id: busy.product.id }, "ux_manager", "UX pass", { ok: false, reason: "already-live", holder: busy.row.id }, t + 60_000, "ux");
    expect((await dueHeldWakes(0)).filter((h) => h.ownerId === busy.product.id)).toEqual([]);
  });

  it("hands a peer's message to an ended role's session: revived while warm, fresh once the user ended it", async () => {
    const { product, row, cli, role } = await aSittingRole();
    const name = productSessionName(product.slug, "role", row.ref!);
    // Live: the CLI's own send reaches it.
    expect(await peerMessages.deliverToEndedRole("x/do/X-1", name, "hi")).toBe(false);
    cli.push(resultMessage());
    live.delete(row.id);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    expect(await peerMessages.deliverToEndedRole("x/do/X-1", `elsewhere/role/${row.ref}`, "hi")).toBe(false);
    expect(await peerMessages.deliverToEndedRole("x/do/X-1", name, "is SHOP-1 yours?")).not.toBe(false);
    expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes('"is SHOP-1 yours?"'))))).toBe(true);
    expect((await listSessionsFor("product", product.id)).filter((s) => s.job === "ux_manager")).toHaveLength(1);

    const other = await aSittingRole();
    const otherName = productSessionName(other.product.slug, "role", other.row.ref!);
    await other.role.endByHand();
    live.delete(other.row.id);
    expect(await peerMessages.deliverToEndedRole("x/do/X-1", otherName, "and this one?")).not.toBe(false);
    expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes('"and this one?"'))))).toBe(true);
    const roles = (await listSessionsFor("product", other.product.id)).filter((s) => s.job === "ux_manager");
    expect(roles).toHaveLength(2);
    void role;
  });

  it("hands a reply to an ended role's old address to its role (AFK-1644)", async () => {
    const { product, row, cli } = await aSittingRole();
    const name = productSessionName(product.slug, "role", row.ref!);
    cli.push(resultMessage());
    live.delete(row.id);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    const dir = mkdtempSync(path.join(tmpdir(), "cc-socks-"));
    const socket = path.join(dir, "11058.sock");
    const transcript = path.join(dir, "s.jsonl");
    const tag = `<cross-session-message from="uds:${socket}" from-name="${name}">\nIs SHOP-2 yours?\n</cross-session-message>`;
    writeFileSync(transcript, JSON.stringify({ type: "queue-operation", operation: "enqueue", content: tag }) + "\n");
    const sender = new ScriptedCli();
    const { session } = await makeSession(sender, { attachId: product.id });
    await running(sender, session);
    // A reply: the role messaged the sender within the day, so it isn't saved for the role's next turn (AFK-7385).
    await recordPeerSend({ sender: name, senderReader: readerKeyOf(row), to: testSpec().name, reader: null, text: "Is SHOP-2 yours?" });
    const hook = sender.options.hooks!.PreToolUse!.find((m) => m.matcher === "SendMessage")!;
    const pending = hook.hooks[0](
      {
        hook_event_name: "PreToolUse",
        tool_name: "SendMessage",
        tool_input: { to: `uds:${socket}`, message: "SHOP-2 is mine." },
        tool_use_id: "tu-1",
        cwd: "/tmp",
        session_id: "s-1",
        transcript_path: transcript,
      } as never,
      "tu-1",
      { signal: new AbortController().signal },
    );
    expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes('"SHOP-2 is mine."'))))).toBe(true);
    // Its role's session comes up, which is what the sender waits to hear.
    spawned.at(-1)!.push(initMessage("cli-role"));
    const verdict = ((await pending) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } })
      .hookSpecificOutput;
    expect(verdict?.permissionDecision).toBe("deny");
    expect(verdict?.permissionDecisionReason).toContain(name);
  });

  it("puts back, once, the questions a by-hand end of a role's session withdrew before AFK-1018", async () => {
    await deleteSetting(ROLE_QUESTION_RESTORE_KEY);
    const { product, deck, row, role } = await aSittingRole();
    await askStoring(role, { questions: [question(image)], remaining_estimate: 0 });
    const [q] = await openDeferredQuestionsOfSession(row.id);
    expect(await withdrawDeferredQuestion(q.id, BY_HAND_WITHDRAWN)).toBe(true);
    expect(await openDeferredQuestionsOfSession(row.id)).toEqual([]);
    const restored = await restoreRoleQuestions();
    expect(restored).toContainEqual({ id: q.id, productId: product.id });
    expect((await openDeferredQuestionsOfSession(row.id)).map((x) => x.id)).toEqual([q.id]);
    // An Inbox card again, and on no deck.
    expect((await storedCards()).map((c) => c.id)).toContain(q.id);
    expect(await listSlidesForDeckForTest(deck.id)).toEqual([]);
    expect(await restoreRoleQuestions()).toBeNull();
  });

  it("cards the user who is in the conversation, carrying the picture and the canvas link", async () => {
    const { row, role } = await aSittingRole();
    livePresence.markUserPresent(row.id);
    void role.askQuestions({ questions: [question(image)], remaining_estimate: 0 });
    await drain();
    expect(await until(() => role.status === "awaiting_permission")).toBe(true);
    expect(role.grillState!.current).toMatchObject({ image, canvas_url: CANVAS });
    expect(await openDeferredQuestionsOfSession(row.id)).toEqual([]);
  });

  it("refuses a picture it cannot show before anything is queued", async () => {
    const { role } = await aSittingRole();
    const notes = path.join(dir, "notes.txt");
    writeFileSync(notes, "not a picture");
    await expect(role.askQuestions({ questions: [question("booking.png")] })).rejects.toThrow(/not an absolute path/);
    await expect(role.askQuestions({ questions: [question(notes)] })).rejects.toThrow(/is not an image/);
    await expect(role.askQuestions({ questions: [question(path.join(dir, "gone.png"))] })).rejects.toThrow(/cannot read/);
    expect(role.grillState).toBeNull();
  });

  /* AFK-848: a question's design is pinned as it arrives, to the version
     then current and its first board, and the pin, not the latest, is what
     the stored card carries. */
  it("pins a question's design as it arrives and carries the pin to its row", async () => {
    const { product, deck, row, role } = await aSittingRole();
    const manifest = (v: string) => ({
      title: `Booking list ${v}`,
      boards: [
        { file: "list.html", title: "List", frame: "desk" as const, w: 10, h: 10 },
        { file: "row.html", title: "Row", frame: "phone" as const, w: 10, h: 10 },
      ],
      notes: [],
    });
    const { design } = await publishDesign({ owner: { productId: product.id }, manifest: manifest("1"), files: [], note: "1", sessionId: null });
    await publishDesign({ designId: design.id, manifest: manifest("2"), files: [], note: "2", sessionId: null });
    const asked = { ...question(image), canvas_url: undefined, design: `design:${design.id}` };
    await askStoring(role, { questions: [asked], remaining_estimate: 0 });
    const [q] = await openDeferredQuestionsOfSession(row.id);
    expect(q.design).toEqual({ id: design.id, version: 2, board: "list.html" });
    expect(await listSlidesForDeckForTest(deck.id)).toEqual([]);
    await publishDesign({ designId: design.id, manifest: manifest("3"), files: [], note: "3", sessionId: null });
    expect((await getDeferredQuestion(q.id))!.design!.version).toBe(2);
  });

  it("pins a named version and board, and refuses a design it cannot show before anything is queued", async () => {
    const { product, row, role } = await aSittingRole();
    livePresence.markUserPresent(row.id);
    const { design } = await publishDesign({
      owner: { productId: product.id },
      manifest: { title: "T", boards: [{ file: "a.html", title: "A", frame: "desk", w: 10, h: 10 }, { file: "b.html", title: "B", frame: "desk", w: 10, h: 10 }], notes: [] },
      files: [],
      note: "1",
      sessionId: null,
    });
    const ask = (d: string) => role.askQuestions({ questions: [{ ...question(image), design: d }], remaining_estimate: 0 });
    await expect(ask("design:0b5c7e2a-4b6f-4c1a-9a3e-2f1d8c7b6a50")).rejects.toThrow(/no design/);
    await expect(ask(`design:${design.id}@2`)).rejects.toThrow(/no version 2/);
    await expect(ask(`design:${design.id}#c.html`)).rejects.toThrow(/no board c.html — its boards: a.html, b.html/);
    await expect(ask("not a design")).rejects.toThrow(/not a design id/);
    expect(role.grillState).toBeNull();
    void ask(`${design.id}`.toUpperCase().replace(/^/, "design:") + "@1#b.html");
    await drain();
    expect(await until(() => role.status === "awaiting_permission")).toBe(true);
    expect(role.grillState!.current).toMatchObject({ design: `design:${design.id}@1#b.html` });
  });
});

describe("the session a todo was drawn by", () => {
  let n = 0;
  const aProduct = async () => await createProduct(`A drawn product ${++n}`, { clientId: PERSONAL_CLIENT_ID });

  /** An origin the route could actually wake: a spawn records the handle. */
  async function revivable(
    altitude: "product" | "todo",
    attachId: string,
    job?: "architecture" | "ux" | "do" | "product_manager" | "ux_manager" | "tech_lead" | "ops_manager",
  ) {
    const row = await createSession(altitude, attachId, "An origin", job as never);
    await setSessionCliId(row.id, `cli-${row.id}`);
    return (await getSession(row.id))!;
  }

  it("names an exploration and a codebase pass, by ref", async () => {
    const product = await aProduct();
    const exploration = await revivable("product", product.id);
    expect(await drawnOrigin(exploration.id)).toEqual({ name: exploration.ref, kind: "exploration" });

    const pass = await revivable("product", product.id, "architecture");
    expect(await drawnOrigin(pass.id)).toEqual({ name: pass.ref, kind: "codebase pass" });

    const uxPass = await revivable("product", product.id, "ux");
    expect(await drawnOrigin(uxPass.id)).toEqual({ name: uxPass.ref, kind: "UX pass" });
  });

  /* AFK-336: a standing role files todos too — its surface holds `add_todo`
     — so its loose ends must name the role rather than mislabel it as an
     exploration. */
  it("names a standing role by its own job, not as an exploration", async () => {
    const product = await aProduct();
    const pm = await revivable("product", product.id, "product_manager");
    expect(await drawnOrigin(pm.id)).toEqual({ name: pm.ref, kind: "product manager" });

    const ops = await revivable("product", product.id, "ops_manager");
    expect(await drawnOrigin(ops.id)).toEqual({ name: ops.ref, kind: "ops manager" });
  });

  /* A Do or Chat found the work rather than drawing it (AFK-249), so it holds
     no plan to weigh a finding against and gets no clause — its Do's loose
     ends stay the user's, exactly as before. */
  it("says nothing of a todo session, or of a todo nobody filed", async () => {
    const product = await aProduct();
    const own = await createTodo(product.id, "Where the defect was found", BY_HUMAN);
    expect(await drawnOrigin((await revivable("todo", own.id, "do")).id)).toBeUndefined();
    expect(await drawnOrigin(null)).toBeUndefined();
    expect(await drawnOrigin("a session that is not there")).toBeUndefined();
  });

  /* The one case `routeToOrigin` refuses: no resume handle, so nothing can
     wake it. The clause promises a route, so it is not given where the route
     would be refused. */
  it("says nothing of an origin that could never be woken", async () => {
    const product = await aProduct();
    const unrevivable = await createSession("product", product.id, "Died before its CLI booted");
    expect(unrevivable.cliSessionId).toBeNull();
    expect(await drawnOrigin(unrevivable.id)).toBeUndefined();
  });
});

describe("a todo session as the origin", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const QUESTION = { question: "Cap?", options: [{ label: "40", recommended: true }, { label: "80" }] };
  let n = 0;

  /** A live session on a todo of its own, plus a todo it filed with a Do on it. */
  async function aFilerAndItsDo() {
    const product = await createProduct(`An origin product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const own = await createTodo(product.id, "Where the defect was found", BY_HUMAN);
    const originRow = await createSession("todo", own.id, "Do");
    const originCli = new ScriptedCli();
    const origin = new LiveSession(originRow.id, async () => testSpec(), { query: originCli.fn });
    live.set(originRow.id, origin);
    await running(originCli, origin);

    const filed = await createTodo(product.id, "The defect", { creator: "agent", sessionId: originRow.id });
    const askerRow = await createSession("todo", filed.id, "Do");
    const askerCli = new ScriptedCli();
    const asker = new LiveSession(
      askerRow.id,
      async () => ({
        ...testSpec(),
        ...(await doRouteOf(askerRow.id, filed)),
      }),
      { query: askerCli.fn },
    );
    live.set(askerRow.id, asker);
    await running(askerCli, asker);
    return { origin, originCli, originRow, asker, filed, own };
  }

  afterEach(() => vi.useRealTimers());

  it("routes to it, and tells it it found the work rather than drew it", async () => {
    const { origin, originRow, asker, filed, own } = await aFilerAndItsDo();
    const call = asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never);
    await drain();

    expect(asker.routedTo).toBe(originRow.id);
    // Called by its todo's ref, since its row has none of its own.
    expect(asker.grillState?.routedTo).toBe(own.ref);
    await grillsSinceAskCarry(asker.id, own.ref!);
    expect(await payloads(origin.id, "questions_routed")).toMatchObject([
      { todo: filed.ref, questions: ["Cap?"] },
    ]);
    expect(
      await heldAnswers.answerFromOrigin(originRow.id, filed.ref, [
        { question: "Cap?", labels: ["40"], why: "the column is 40 wide" },
      ]),
    ).toContain('"answered":["Cap?"]');
    expect(JSON.parse(await call).answers[0]).toMatchObject({
      answer: "40",
      answeredBy: own.ref,
      why: "the column is 40 wide",
    });
  });

  /* AFK-285: the throw has to survive the manager hop, since that is what the
     `answer_questions` tool calls — `serve` turns it into an isError result the
     origin reads, the same channel the "nothing from X is out with you" refusal
     already uses. Nothing applies, so the Do's call stays parked. */
  it("hands a bad label back as a failure, with the batch still out", async () => {
    const { originRow, asker, filed } = await aFilerAndItsDo();
    void asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never);
    await drain();

    await expect(
      heldAnswers.answerFromOrigin(originRow.id, filed.ref, [
        { question: "Cap?", labels: ["Other"], why: "meant the words" },
      ]),
    ).rejects.toThrow(/no option labelled "Other"/);
    expect(asker.routedTo).toBe(originRow.id);
    expect(asker.status).toBe("running");
  });

  it("puts its words to it as a finder's", async () => {
    const { originCli, asker } = await aFilerAndItsDo();
    void asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => originCli.prompts.some((p) => p.includes("asks you first")))).toBe(true);
    const message = originCli.prompts.find((p) => p.includes("asks you first"))!;
    expect(message).toContain("you found what the Do works from");
    // AFK-13476: the finder answers its todo's plan, and forwards only what the user's calls keep.
    expect(message).toContain("whether to build it is settled");
    expect(message).toContain("with `kind` naming it");
  });

  /* AFK-366: the origin is itself grilling, parked on a card of its own — and
     that card is answered by the same human the backstop's forward would
     reach, so it no longer counts as rest. The questions stay with the
     origin rather than being handed back. */
  it("holds the questions rather than handing them back while the origin is on its own card", async () => {
    const { origin, asker } = await aFilerAndItsDo();
    void origin.askQuestions({ questions: [{ ...QUESTION, question: "Its own?" }], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => origin.status === "awaiting_permission")).toBe(true);

    vi.useFakeTimers();
    void asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never);
    await drain();
    expect(asker.routedTo).toBe(origin.id);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(asker.routedTo).toBe(origin.id);
    expect(asker.status).toBe("running");
  });

  /* AFK-284: and so is a codebase pass, refused until then on the
     reading that it files findings for the user to judge. It files nothing
     without that judgement — every todo it files is a shape it grilled on a
     card and the user accepted — so it stands where an exploration stands,
     with a design's reasoning behind it and a ref of its own. */
  it("routes to a codebase pass, and does not put its words to it as a finder's", async () => {
    const product = await createProduct(`An origin product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const passRow = await createSession("product", product.id, "Codebase pass", "architecture");
    const passCli = new ScriptedCli();
    const pass = new LiveSession(passRow.id, async () => testSpec(), { query: passCli.fn });
    live.set(passRow.id, pass);
    await running(passCli, pass);

    const filed = await createTodo(product.id, "A finding", { creator: "agent", sessionId: passRow.id });
    const askerRow = await createSession("todo", filed.id, "Do");
    const askerCli = new ScriptedCli();
    const asker = new LiveSession(
      askerRow.id,
      async () => ({
        ...testSpec(),
        ...(await doRouteOf(askerRow.id, filed)),
      }),
      { query: askerCli.fn },
    );
    live.set(askerRow.id, asker);
    await running(askerCli, asker);

    const call = asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never);
    await drain();
    expect(asker.routedTo).toBe(passRow.id);
    // Its own ref, as an exploration's, since a product row is minted one.
    expect(asker.grillState?.routedTo).toBe(passRow.ref);
    expect(await until(() => passCli.prompts.some((p) => p.includes("asks you first")))).toBe(true);
    expect(passCli.prompts.find((p) => p.includes("asks you first"))).not.toContain(
      "you found what the Do works from",
    );

    expect(
      await heldAnswers.answerFromOrigin(passRow.id, filed.ref, [
        { question: "Cap?", labels: ["40"], why: "the card settled 40" },
      ]),
    ).toContain('"answered":["Cap?"]');
    expect(JSON.parse(await call).answers[0]).toMatchObject({
      answer: "40",
      answeredBy: passRow.ref,
      why: "the card settled 40",
    });
  });
});

/* AFK-4681: a Do or Chat that found the work never answers a question marked
   ops where the ops manager is on — only the ops manager's yes means the Ops
   policy covers an act. AFK-4586's consent sat with AFK-4557's idle Do until
   it went stale. AFK-11253: it answers the rest whether or not its own todo
   is open, since the route wakes it. */
describe("a todo session as the origin, past the rungs it can't take", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const QUESTION = { question: "Release the stage?", options: [{ label: "Release", recommended: true }, { label: "Wait" }] };
  let n = 0;

  /** A Do's todo filed by a live Do on a todo of its own, with `job` on and live; `closed` closes the filer's todo first. */
  async function aFinderAndItsDo(job: "ops_manager" | "product_manager", closed = false) {
    const product = await createProduct(`A finder product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, job, true);
    const roleRow = await createSession("product", product.id, "A role", job);
    const roleCli = new ScriptedCli();
    const role = new LiveSession(roleRow.id, async () => testSpec(), { query: roleCli.fn });
    live.set(roleRow.id, role);
    await running(roleCli, role);

    const own = await createTodo(product.id, "Where the stuck stage was found", BY_HUMAN);
    const finderRow = await createSession("todo", own.id, "Do", "do");
    const finderCli = new ScriptedCli();
    const finder = new LiveSession(finderRow.id, async () => testSpec(), { query: finderCli.fn });
    live.set(finderRow.id, finder);
    await running(finderCli, finder);

    const filed = await createTodo(product.id, "The stuck stage", { creator: "agent", sessionId: finderRow.id });
    if (closed) await setTodoState(BY_PLATFORM, own.id, "closed", "done");
    const askerRow = await createSession("todo", filed.id, "Do", "do");
    const askerCli = new ScriptedCli();
    const asker = new LiveSession(
      askerRow.id,
      async () => ({
        ...testSpec(),
        ...(await doRouteOf(askerRow.id, filed)),
        // A stale route holds as the Do's own spec holds it.
        holdWith: async (qs: Parameters<typeof heldAnswers.holdWith>[2], holderId: string, images: Parameters<typeof heldAnswers.holdWith>[4]) =>
          await heldAnswers.holdWith(askerRow.id, filed.id, qs, holderId, images),
        parkOnHeld: async () => await heldAnswers.parkOnHeld(askerRow.id, filed.id),
      }),
      { query: askerCli.fn },
    );
    live.set(askerRow.id, asker);
    await running(askerCli, asker);
    return { roleRow, finderRow, finderCli, asker, filed, own };
  }

  const heard = async (finderRow: { id: string }, finderCli: ScriptedCli) =>
    (await payloads(finderRow.id, "questions_routed")).length > 0 || finderCli.prompts.some((p) => p.includes("asks you first"));

  afterEach(() => vi.useRealTimers());

  it("puts a question marked ops to the ops manager, never to the Do that filed the todo", async () => {
    const { roleRow, finderRow, finderCli, asker, filed } = await aFinderAndItsDo("ops_manager");
    void asker.askQuestions({ questions: [{ ...QUESTION, kind: "ops" }], remaining_estimate: 0 } as never);
    await drain();

    expect(await until(() => asker.routedTo === roleRow.id)).toBe(true);
    expect(await payloads(roleRow.id, "questions_routed")).toMatchObject([{ todo: filed.ref, questions: [QUESTION.question] }]);
    expect(await heard(finderRow, finderCli)).toBe(false);
  });

  it("wakes a filer whose own todo has closed with the questions, and the stale hold names that filer", async () => {
    const { roleRow, finderRow, finderCli, asker, filed, own } = await aFinderAndItsDo("product_manager", true);
    // Its todo closed, so its session ended: the route revives it, as one of its role's would be.
    await setSessionCliId(finderRow.id, `cli-${finderRow.id}`);
    finderCli.close();
    expect(await until(() => !isLiveStatus(live.get(finderRow.id)!.status))).toBe(true);
    live.delete(finderRow.id);
    const spawned: ScriptedCli[] = [];
    const realFactory = sessionManager.liveSession;
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(id, async () => testSpec(), { query: cli.fn });
    };
    try {
      const call = asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never);
      await drain();

      expect(await until(() => asker.routedTo === finderRow.id)).toBe(true);
      expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes("asks you first") && p.includes(QUESTION.question))))).toBe(true);
      expect(await payloads(finderRow.id, "questions_routed")).toMatchObject([{ todo: filed.ref, questions: [QUESTION.question], filer: true }]);
      expect(await payloads(roleRow.id, "questions_routed")).toEqual([]);

      expect(await asker.parkStaleRoute(finderRow.id, Date.now() + ROUTE_PARK_MS)).toBe(true);
      const result = JSON.parse(await call);
      expect(result.held).toEqual([QUESTION.question]);
      // A Do goes by its todo's ref (AFK-249).
      expect(result.heldFor).toBe(own.ref);
    } finally {
      sessionManager.liveSession = realFactory;
    }
  });

  it("puts a question marked ops to the ops manager, never to a filer whose own todo has closed", async () => {
    const { roleRow, finderRow, finderCli, asker, filed } = await aFinderAndItsDo("ops_manager", true);
    void asker.askQuestions({ questions: [{ ...QUESTION, kind: "ops" }], remaining_estimate: 0 } as never);
    await drain();

    expect(await until(() => asker.routedTo === roleRow.id)).toBe(true);
    expect(await payloads(roleRow.id, "questions_routed")).toMatchObject([{ todo: filed.ref, questions: [QUESTION.question] }]);
    expect(await heard(finderRow, finderCli)).toBe(false);
  });

  it("still puts the questions to a filer whose own todo is open", async () => {
    const { finderRow, finderCli, asker, filed } = await aFinderAndItsDo("product_manager");
    void asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never);
    await drain();

    expect(asker.routedTo).toBe(finderRow.id);
    expect(await payloads(finderRow.id, "questions_routed")).toMatchObject([{ todo: filed.ref, questions: [QUESTION.question] }]);
    expect(await heard(finderRow, finderCli)).toBe(true);
  });
});

/**
 * The route's third reader (AFK-339): a standing role, between the origin
 * and the user, on a product that has switched at least one on.
 *
 * `routeToRole` mirrors `routeToOrigin` almost exactly — same revive path,
 * same `revivedBy`/`wokenByRoute` put-back, same backstop — so what these
 * tests cover is what differs: which role a marked or classified question
 * reaches, and that a role with no live/revivable session has its first one
 * started where an origin with none is refused (AFK-556).
 */
describe("a role as the route's third reader", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const QUESTION = {
    question: "Cards or a list?",
    options: [{ label: "Cards", recommended: true }, { label: "A list" }],
  };
  let n = 0;

  /** A booted role session on a product with it switched on, plus a human-filed todo with a Do on it. */
  async function aRoleAndItsAsker(job: "ux_manager" | "product_manager" | "tech_lead" | "ops_manager") {
    const product = await createProduct(`A role product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, job, true);
    const roleRow = await createSession("product", product.id, "A role", job);
    const roleCli = new ScriptedCli();
    const role = new LiveSession(roleRow.id, async () => testSpec(), { query: roleCli.fn });
    live.set(roleRow.id, role);
    await running(roleCli, role);

    // Human-filed: no origin at all, so the whole routable batch is what
    // `parkAsk` hands `routeToRole` directly (AFK-339's "or the whole batch
    // where there is no origin").
    const asked = await createTodo(product.id, "Something to ask about", BY_HUMAN);
    const askerRow = await createSession("todo", asked.id, "Do");
    const askerCli = new ScriptedCli();
    const asker = new LiveSession(
      askerRow.id,
      async () => ({
        ...testSpec(),
        ...(await doRouteOf(askerRow.id, asked)),
      }),
      { query: askerCli.fn },
    );
    live.set(askerRow.id, asker);
    await running(askerCli, asker);
    return { product, roleRow, roleCli, role, askerRow, asker, asked };
  }

  afterEach(() => vi.useRealTimers());

  it("reaches the role a marked question names, and its answer lands with why", async () => {
    const { roleRow, asker, asked } = await aRoleAndItsAsker("ux_manager");
    const call = asker.askQuestions({
      questions: [{ ...QUESTION, kind: "ux" }],
      remaining_estimate: 0,
    } as never);
    await drain();

    // `routeToRole` is async even when a mark makes the decision immediate —
    // an `await` on an already-resolved promise still defers a tick, unlike
    // `routeToOrigin`'s synchronous decision.
    expect(await until(() => asker.routedTo === roleRow.id)).toBe(true);
    expect(await payloads(roleRow.id, "questions_routed")).toMatchObject([
      { todo: asked.ref, questions: ["Cards or a list?"], asker: asker.id },
    ]);
    await grillsSinceAskCarry(asker.id, roleRow.ref!);

    expect(
      await heldAnswers.answerFromOrigin(roleRow.id, asked.ref, [
        { question: "Cards or a list?", labels: ["Cards"], why: "the UX standard says cards for a set this small" },
      ]),
    ).toContain('"answered":["Cards or a list?"]');
    expect(JSON.parse(await call).answers[0]).toMatchObject({
      answer: "Cards",
      answeredBy: roleRow.ref,
      why: "the UX standard says cards for a set this small",
    });
  });

  it("lets the user override what the role answered", async () => {
    const { roleRow, asker, asked } = await aRoleAndItsAsker("ux_manager");
    const call = asker.askQuestions({
      questions: [{ ...QUESTION, kind: "ux" }],
      remaining_estimate: 0,
    } as never);
    await drain();
    expect(await until(() => asker.routedTo === roleRow.id)).toBe(true);
    await heldAnswers.answerFromOrigin(roleRow.id, asked.ref, [
      { question: "Cards or a list?", labels: ["Cards"], why: "derived" },
    ]);
    await call;

    expect(await asker.overrideOriginAnswer("Cards or a list?", ["A list"])).toBe(true);
    expect(await payloads(asker.id, "answer_overridden")).toEqual([
      { origin: roleRow.ref, originSessionId: roleRow.id, question: "Cards or a list?", answer: "A list" },
    ]);
  });

  /* Classification is stubbed to null under Vitest (`question-kind.ts`'s own
     rule, matched to `todo-kind.ts`'s and `rest-verdict.ts`'s), so an
     unmarked question always takes the one path that does not depend on a
     real CLI spawn: a failed classification goes to the product manager
     (grilled 2026-09-22). `question-kind.test.ts` covers the parsing a real
     reply would need; this covers the wiring around it. */
  it("classifies an unmarked question, and a failed classification goes to the product manager", async () => {
    const product = await createProduct(`A role product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ux_manager", true);
    await setProductRole(product.id, "product_manager", true);
    const pmRow = await createSession("product", product.id, "A role", "product_manager");
    const pmCli = new ScriptedCli();
    const pm = new LiveSession(pmRow.id, async () => testSpec(), { query: pmCli.fn });
    live.set(pmRow.id, pm);
    await running(pmCli, pm);
    // The role an unmarked question must NOT reach: only the classifier's
    // own fallback should pick the product manager over it.
    const uxRow = await createSession("product", product.id, "A role", "ux_manager");
    const uxCli = new ScriptedCli();
    const ux = new LiveSession(uxRow.id, async () => testSpec(), { query: uxCli.fn });
    live.set(uxRow.id, ux);
    await running(uxCli, ux);

    const asked = await createTodo(product.id, "Something to ask about", BY_HUMAN);
    const askerRow = await createSession("todo", asked.id, "Do");
    const askerCli = new ScriptedCli();
    const asker = new LiveSession(
      askerRow.id,
      async () => ({
        ...testSpec(),
        ...(await doRouteOf(askerRow.id, asked)),
      }),
      { query: askerCli.fn },
    );
    live.set(askerRow.id, asker);
    await running(askerCli, asker);

    void asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => asker.routedTo === pmRow.id)).toBe(true);
    expect(asker.routedTo).not.toBe(uxRow.id);
  });

  /* AFK-556. A role switched on that has never run — a client product's ops
     manager — used to be refused here, and the batch carded the user. Now
     the route starts its first session, through the manager's own factory
     (swapped below for a scripted CLI, as the backstop's tests do). */
  describe("with no session of the role to revive", () => {
    let spawned: ScriptedCli[];
    const realFactory = sessionManager.liveSession;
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

    /** A product with `job` on, and a live Do on a human-filed todo routing to it. */
    async function anAskerOn(job: "ux_manager" | "ops_manager") {
      const product = await createProduct(`A role product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      await setProductRole(product.id, job, true);
      const asked = await createTodo(product.id, "Something to ask about", BY_HUMAN);
      const askerRow = await createSession("todo", asked.id, "Do");
      const askerCli = new ScriptedCli();
      const asker = new LiveSession(
        askerRow.id,
        async () => ({
          ...testSpec(),
          ...(await doRouteOf(askerRow.id, asked)),
        }),
        { query: askerCli.fn },
      );
      live.set(askerRow.id, asker);
      await running(askerCli, asker);
      return { product, asked, asker };
    }

    const rolesOf = async (productId: string, job: string) =>
      (await listSessionsFor("product", productId)).filter((s) => s.job === job);

    it("starts the role's first session, unattended, and its answer reaches the Do", async () => {
      const { product, asked, asker } = await anAskerOn("ops_manager");
      const call = asker.askQuestions({
        questions: [{ ...QUESTION, kind: "ops" }],
        remaining_estimate: 0,
      } as never);
      await drain();

      expect(await until(async () => (await rolesOf(product.id, "ops_manager")).length === 1)).toBe(true);
      const [roleRow] = await rolesOf(product.id, "ops_manager");
      expect(await until(() => asker.routedTo === roleRow.id)).toBe(true);
      expect(roleRow.title).toMatch(new RegExp(`^Questions from ${asked.ref} · `));
      expect(await payloads(roleRow.id, "questions_routed")).toMatchObject([
        { todo: asked.ref, questions: ["Cards or a list?"], asker: asker.id },
      ]);
      // Put back exactly as a revived role is, and nobody marked present.
      const role = liveSessions.get(roleRow.id)!;
      expect(role.wokenByRoute).toBe(true);
      expect(role.revivedBy).toEqual(new Set([asker.id]));
      expect(livePresence.userPresent(roleRow.id)).toBe(false);
      // The batch is a platform message, never a prompt the human typed.
      expect(await payloads(roleRow.id, "user_input")).toEqual([]);

      await heldAnswers.answerFromOrigin(roleRow.id, asked.ref, [
        { question: "Cards or a list?", labels: ["Cards"], why: "derived" },
      ]);
      expect(JSON.parse(await call).answers[0]).toMatchObject({ answer: "Cards", answeredBy: roleRow.ref });
    });

    it("launches the newest row of the job again where it left no resume handle (AFK-560)", async () => {
      const { product, asker } = await anAskerOn("ux_manager");
      const dead = await createSession("product", product.id, "A role", "ux_manager");
      void asker.askQuestions({ questions: [{ ...QUESTION, kind: "ux" }], remaining_estimate: 0 } as never);
      await drain();
      expect(await until(() => asker.routedTo === dead.id)).toBe(true);
      expect((await rolesOf(product.id, "ux_manager")).map((s) => [s.id, s.title])).toEqual([[dead.id, "A role"]]);
      expect(await payloads(dead.id, "questions_routed")).toHaveLength(1);
    });

    it("still revives an existing session rather than starting a second", async () => {
      const { product, asker } = await anAskerOn("ux_manager");
      const dead = await createSession("product", product.id, "A role", "ux_manager");
      await setSessionCliId(dead.id, `cli-${dead.id}`);
      void asker.askQuestions({ questions: [{ ...QUESTION, kind: "ux" }], remaining_estimate: 0 } as never);
      await drain();
      expect(await until(() => asker.routedTo === dead.id)).toBe(true);
      expect(await rolesOf(product.id, "ux_manager")).toHaveLength(1);
      expect(liveSessions.get(dead.id)!.wokenByRoute).toBe(true);
    });
  });

  /* AFK-392. Since AFK-344 the product manager files most todos on a role
     product, so it is the *origin* a Do's questions go to first. The hop
     past it used to be skipped for any role-job forwarder, which caught this
     origin as well as a role the hop itself reached — and the UX manager,
     tech lead and ops manager never saw a question. The one-hop rule is now
     read off the route (`routed.hop`), and `routeToRole` is told who
     forwarded so nothing lands back on the job that just declined it. */
  describe("with the product manager as the todo's origin", () => {
    /** A product with these roles on, each with a live session, and a todo the product manager filed with a Do on it. */
    async function aProductManagerFiledDo(roles: ("ux_manager" | "product_manager")[]) {
      const product = await createProduct(`A role product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      const rows: Record<string, Awaited<ReturnType<typeof createSession>>> = {};
      for (const job of roles) {
        await setProductRole(product.id, job, true);
        const row = await createSession("product", product.id, "A role", job);
        const cli = new ScriptedCli();
        const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
        live.set(row.id, session);
        await running(cli, session);
        rows[job] = row;
      }
      const pmRow = rows.product_manager;
      const asked = await createTodo(product.id, "Something the PM filed", {
        creator: "agent",
        sessionId: pmRow.id,
      });
      const askerRow = await createSession("todo", asked.id, "Do");
      const askerCli = new ScriptedCli();
      const asker = new LiveSession(
        askerRow.id,
        async () => ({
          ...testSpec(),
          ...(await doRouteOf(askerRow.id, asked)),
        }),
        { query: askerCli.fn },
      );
      live.set(askerRow.id, asker);
      await running(askerCli, asker);
      return { pmRow, uxRow: rows.ux_manager, asker, asked };
    }

    it("hands a ux question it forwards on to the UX manager, whose forward comes back to the Do", async () => {
      const { pmRow, uxRow, asker, asked } = await aProductManagerFiledDo(["product_manager", "ux_manager"]);
      const call = asker.askQuestions({ questions: [{ ...QUESTION, kind: "ux" }], remaining_estimate: 0 } as never);
      await drain();
      expect(await until(() => asker.routedTo === pmRow.id)).toBe(true);

      await heldAnswers.answerFromOrigin(pmRow.id, asked.ref, [
        { question: "Cards or a list?", forward: true, why: "the UX manager's" },
      ]);
      expect(await until(() => asker.routedTo === uxRow.id)).toBe(true);
      expect(await payloads(uxRow.id, "questions_routed")).toMatchObject([
        { todo: asked.ref, questions: ["Cards or a list?"], asker: asker.id },
      ]);
      expect(asker.status).not.toBe("awaiting_permission");

      // One hop past the origin: the UX manager's own forward comes back to
      // the Do to ask the user itself (AFK-665), never a card as written.
      await heldAnswers.answerFromOrigin(uxRow.id, asked.ref, [
        { question: "Cards or a list?", forward: true, why: "the user's taste" },
      ]);
      expect(JSON.parse(await call).sentOn).toEqual([
        { question: "Cards or a list?", by: expect.any(String), role: "UX manager", why: "the user's taste" },
      ]);
      expect(asker.status).not.toBe("awaiting_permission");
      expect(asker.routedTo).toBeNull();
      expect(await payloads(pmRow.id, "questions_routed")).toHaveLength(1);
    });

    it("gives a product question it forwards back to the Do, not back to itself", async () => {
      const { pmRow, asker, asked } = await aProductManagerFiledDo(["product_manager", "ux_manager"]);
      const call = asker.askQuestions({ questions: [{ ...QUESTION, kind: "product" }], remaining_estimate: 0 } as never);
      await drain();
      expect(await until(() => asker.routedTo === pmRow.id)).toBe(true);
      await heldAnswers.answerFromOrigin(pmRow.id, asked.ref, [
        { question: "Cards or a list?", forward: true, why: "the user's call" },
      ]);
      // It filed the todo as a role (AFK-344), so what it sends on was
      // written for a role, and the Do asks the user itself (AFK-665).
      expect(JSON.parse(await call).sentOn).toEqual([
        { question: "Cards or a list?", by: expect.any(String), role: "product manager", why: "the user's call" },
      ]);
      expect(asker.routedTo).toBeNull();
      expect(await payloads(pmRow.id, "questions_routed")).toHaveLength(1);

      // The re-ask, marked for_user, is the user's card.
      void asker.askQuestions({ questions: [{ ...QUESTION, for_user: true }], remaining_estimate: 0 } as never);
      expect(await until(() => asker.status === "awaiting_permission")).toBe(true);
      expect(await payloads(pmRow.id, "questions_routed")).toHaveLength(1);
    });

    it("gives a ux question back to the Do when the UX manager is off, rather than falling back to itself", async () => {
      const { pmRow, asker, asked } = await aProductManagerFiledDo(["product_manager"]);
      const call = asker.askQuestions({ questions: [{ ...QUESTION, kind: "ux" }], remaining_estimate: 0 } as never);
      await drain();
      expect(await until(() => asker.routedTo === pmRow.id)).toBe(true);
      await heldAnswers.answerFromOrigin(pmRow.id, asked.ref, [
        { question: "Cards or a list?", forward: true, why: "nobody's but the user's" },
      ]);
      expect(JSON.parse(await call).sentOn).toHaveLength(1);
      expect(await payloads(pmRow.id, "questions_routed")).toHaveLength(1);
    });

    // Classification is stubbed to null under Vitest, so an unmarked
    // question takes the failed-classification fallback to the product
    // manager — the origin that just forwarded it.
    it("gives an unmarked question back to the Do when classification falls back to itself", async () => {
      const { pmRow, uxRow, asker, asked } = await aProductManagerFiledDo(["product_manager", "ux_manager"]);
      const call = asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never);
      await drain();
      expect(await until(() => asker.routedTo === pmRow.id)).toBe(true);
      await heldAnswers.answerFromOrigin(pmRow.id, asked.ref, [
        { question: "Cards or a list?", forward: true, why: "the user's call" },
      ]);
      expect(JSON.parse(await call).sentOn).toHaveLength(1);
      expect(await payloads(pmRow.id, "questions_routed")).toHaveLength(1);
      expect(await payloads(uxRow.id, "questions_routed")).toMatchObject([]);
    });
  });

  /* AFK-692. afk's ops manager files trust work on the products its plan
     touches (a client product among them), so it is the origin there. The "never
     back to who forwarded" rule compared the job alone, so its forward
     counted as that product's ops manager having had its look, and the
     question reached the user. A role with the same job on another product
     is a different role. */
  describe("with another product's ops manager as the todo's origin", () => {
    /** A live ops-manager session on a product with the ops manager on. */
    async function aLiveOpsManager(name: string) {
      const product = await createProduct(`${name} ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      await setProductRole(product.id, "ops_manager", true);
      const row = await createSession("product", product.id, "Ops", "ops_manager");
      const cli = new ScriptedCli();
      const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
      live.set(row.id, session);
      await running(cli, session);
      return { product, row };
    }

    /** A Do on a todo `filer` filed on `product`. */
    async function aDoFiledBy(productId: string, filerId: string) {
      const asked = await createTodo(productId, "Trust work the filer's plan touches", {
        creator: "agent",
        sessionId: filerId,
      });
      const askerRow = await createSession("todo", asked.id, "Do");
      const askerCli = new ScriptedCli();
      const asker = new LiveSession(
        askerRow.id,
        async () => ({
          ...testSpec(),
          ...(await doRouteOf(askerRow.id, asked)),
        }),
        { query: askerCli.fn },
      );
      live.set(askerRow.id, asker);
      await running(askerCli, asker);
      return { asked, asker };
    }

    // A question marked ops goes past the filer to this product's own ops
    // manager at once (AFK-4681), so that one has its look whoever filed.
    it("hands an ops question to this product's own ops manager, past the filer", async () => {
      const home = await aLiveOpsManager("The filer's product");
      const here = await aLiveOpsManager("The todo's product");
      const { asked, asker } = await aDoFiledBy(here.product.id, home.row.id);
      const call = asker.askQuestions({ questions: [{ ...QUESTION, kind: "ops" }], remaining_estimate: 0 } as never);
      await drain();
      expect(await until(() => asker.routedTo === here.row.id)).toBe(true);
      expect(await payloads(here.row.id, "questions_routed")).toMatchObject([
        { todo: asked.ref, questions: ["Cards or a list?"], asker: asker.id },
      ]);
      expect(asker.status).not.toBe("awaiting_permission");

      // Still one hop: this product's ops manager forwarding comes back to
      // the Do (AFK-665), never on to anyone else.
      await heldAnswers.answerFromOrigin(here.row.id, asked.ref, [
        { question: "Cards or a list?", forward: true, why: "the user's" },
      ]);
      expect(JSON.parse(await call).sentOn).toEqual([
        { question: "Cards or a list?", by: expect.any(String), role: "ops manager", why: "the user's" },
      ]);
      expect(await payloads(home.row.id, "questions_routed")).toEqual([]);
    });

    it("still gives it back to the Do where the forwarding ops manager is this product's own", async () => {
      const here = await aLiveOpsManager("The todo's product");
      const { asked, asker } = await aDoFiledBy(here.product.id, here.row.id);
      const call = asker.askQuestions({ questions: [{ ...QUESTION, kind: "ops" }], remaining_estimate: 0 } as never);
      await drain();
      expect(await until(() => asker.routedTo === here.row.id)).toBe(true);
      await heldAnswers.answerFromOrigin(here.row.id, asked.ref, [
        { question: "Cards or a list?", forward: true, why: "the user's" },
      ]);
      expect(JSON.parse(await call).sentOn).toHaveLength(1);
      expect(asker.routedTo).toBeNull();
      expect(await payloads(here.row.id, "questions_routed")).toHaveLength(1);
    });
  });
});

/* AFK-665: AFK-619's ops consent reached the user's stored card exactly as
   the Do wrote it for the ops manager, and the user read it as being asked
   to answer as one. A role's forward now resolves the Do's call with the
   forward and the role's why, parks no card, and the Do asks again
   `for_user` in words for the user — which is what is stored. */
describe("a role's forward comes back to the Do", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  let n = 0;
  const CONSENT = {
    question: "May I run probe auth? afk has no accepted Ops policy, so this needs the user's yes.",
    header: "Probe auth",
    options: [{ label: "Yes, that command", recommended: true }, { label: "No" }],
    kind: "ops" as const,
  };
  const FOR_USER = {
    question: "May I run `probe auth --token probe.token` against the staging account? The ops manager says no accepted policy covers it yet, and recommends yes once you've checked probe.token is the account you mean to bill.",
    header: "Probe auth",
    options: [{ label: "Yes, that command", recommended: true }, { label: "No" }],
    for_user: true,
  };
  const WHY = "No accepted policy covers it; I'd say yes — check probe.token is the account you mean to bill";

  /** A product with its ops manager live, and a Do on a human-filed todo routing to it, off a sitting. */
  async function anOpsRoutedDo() {
    const product = await createProduct(`An ops product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ops_manager", true);
    const opsRow = await createSession("product", product.id, "Ops manager", "ops_manager");
    const opsCli = new ScriptedCli();
    const ops = new LiveSession(opsRow.id, async () => testSpec(), { query: opsCli.fn });
    live.set(opsRow.id, ops);
    await running(opsCli, ops);
    const todo = await createTodo(product.id, "Probe the account", BY_HUMAN);
    const doRow = await createSession("todo", todo.id, "Do", "do");
    const doCli = new ScriptedCli();
    const asker = new LiveSession(
      doRow.id,
      async () => ({
        ...testSpec(),
        ...(await doRouteOf(doRow.id, todo)),
        ...storeHooks(doRow.id, todo),
      }),
      { query: doCli.fn },
    );
    live.set(doRow.id, asker);
    await running(doCli, asker);
    return { product, opsRow, opsCli, todo, doRow, doCli, asker };
  }

  it("resolves the Do's call with the forward and the why, parks no card, and stores the for_user re-ask", async () => {
    const { opsRow, todo, doRow, asker } = await anOpsRoutedDo();
    const call = asker.askQuestions({ questions: [CONSENT], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => asker.routedTo === opsRow.id)).toBe(true);
    await heldAnswers.answerFromOrigin(opsRow.id, todo.ref, [{ question: CONSENT.question, forward: true, why: WHY }]);

    const back = JSON.parse(await call);
    expect(back).toMatchObject({
      answers: [],
      sentOn: [{ question: CONSENT.question, by: expect.any(String), role: "ops manager", why: WHY }],
    });
    expect(back.note).toMatch(/^The ops manager sent these on/);
    expect(back.note).toMatch(/marked `for_user`/);
    expect((await listSessionEvents(doRow.id)).some((e) => e.type === "permission_request")).toBe(false);
    expect(await openDeferredQuestionsFor(todo.id)).toEqual([]);
    expect(asker.grillState).toBeNull();
    expect(asker.status).not.toBe("awaiting_permission");

    // The re-ask is the Do's, in words for the user, and is what is stored.
    const stored = JSON.parse(await askStoring(asker, { questions: [FOR_USER], remaining_estimate: 0 } as never));
    expect(stored.deferred).toEqual([FOR_USER.question]);
    const [q] = await openDeferredQuestionsFor(todo.id);
    expect(q.question).toBe(FOR_USER.question);
    expect(await payloads(opsRow.id, "questions_routed")).toHaveLength(1);

    // The user's answer reaches the Do as their own words.
    expect(await answerStoredCard(q.id, ["Yes, that command"], null)).not.toBeNull();
  });

  it("cards the re-ask where the user is in the Do's conversation", async () => {
    const { opsRow, todo, doRow, asker } = await anOpsRoutedDo();
    livePresence.markUserPresent(doRow.id);
    const call = asker.askQuestions({ questions: [CONSENT], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => asker.routedTo === opsRow.id)).toBe(true);
    await heldAnswers.answerFromOrigin(opsRow.id, todo.ref, [{ question: CONSENT.question, forward: true, why: WHY }]);
    expect(JSON.parse(await call).sentOn).toHaveLength(1);
    expect(asker.status).not.toBe("awaiting_permission");

    void asker.askQuestions({ questions: [FOR_USER], remaining_estimate: 0 } as never);
    expect(await until(() => asker.status === "awaiting_permission")).toBe(true);
    expect(await openDeferredQuestionsFor(todo.id)).toEqual([]);
  });

  it("sends a resend without for_user back again rather than to the user or the role", async () => {
    const { opsRow, todo, asker } = await anOpsRoutedDo();
    const call = asker.askQuestions({ questions: [CONSENT], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => asker.routedTo === opsRow.id)).toBe(true);
    await heldAnswers.answerFromOrigin(opsRow.id, todo.ref, [{ question: CONSENT.question, forward: true, why: WHY }]);
    await call;

    const again = JSON.parse(await asker.askQuestions({ questions: [CONSENT], remaining_estimate: 0 } as never));
    expect(again.sentOn).toEqual([{ question: CONSENT.question, by: expect.any(String), role: "ops manager", why: WHY }]);
    expect(await openDeferredQuestionsFor(todo.id)).toEqual([]);
    expect(await payloads(opsRow.id, "questions_routed")).toHaveLength(1);
  });

  it("sends back the remainder a role left after answering the head, when the Do's refill reaches it", async () => {
    const { opsRow, todo, asker } = await anOpsRoutedDo();
    const SECOND = { ...CONSENT, question: "And may I rotate the probe token after?", header: "Rotate" };
    const call = asker.askQuestions({ questions: [CONSENT, SECOND], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => asker.routedTo === opsRow.id)).toBe(true);
    await heldAnswers.answerFromOrigin(opsRow.id, todo.ref, [
      { question: CONSENT.question, labels: ["Yes, that command"], why: "the staging rule covers it" },
    ]);
    expect(JSON.parse(await call).answers[0]).toMatchObject({ answer: "Yes, that command", role: "ops manager" });

    const refill = JSON.parse(await asker.askQuestions({ questions: [SECOND], remaining_estimate: 0 } as never));
    expect(refill.sentOn).toEqual([
      { question: SECOND.question, by: expect.any(String), role: "ops manager", why: `${(await getSession(opsRow.id))!.ref} did not answer it` },
    ]);
    expect(await openDeferredQuestionsFor(todo.id)).toEqual([]);
  });

  it("brings a hand question the ops manager's moves as the Click ops switch reads when it is routed (AFK-11239)", async () => {
    const HAND = {
      question: "Make the GitHub App on the organisation?",
      header: "GitHub App",
      options: [{ label: "Done", recommended: true }],
      hand: { wall: "not_invited", why: "Only GitHub's dashboard makes an App", tried: "https://docs.github.com/en/rest/apps/apps" },
    };
    for (const on of [false, true]) {
      await setClickOps(on);
      try {
        const { opsCli, asker } = await anOpsRoutedDo();
        void asker.askQuestions({ questions: [HAND], remaining_estimate: 0 } as never);
        await drain();
        const moves = opsHandMoves(await clickOpsFacts());
        expect(await until(() => opsCli.prompts.some((p) => p.includes(moves)))).toBe(true);
        expect(opsCli.prompts.some((p) => p.includes("the click op is yours to file"))).toBe(on);
      } finally {
        await setClickOps(false);
      }
    }
  });

  it("keeps a hand question the ops manager forwards on its route to the user, as written", async () => {
    const { opsRow, todo, asker } = await anOpsRoutedDo();
    const HAND = {
      question: "Sign in to the registrar so I can add the DNS record?",
      header: "Registrar",
      options: [{ label: "Done", recommended: true }],
      hand: { wall: "named_person", why: "Only the account holder may sign in", tried: "No API key; no machine identity" },
    };
    const call = asker.askQuestions({ questions: [HAND], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => asker.routedTo === opsRow.id)).toBe(true);
    await heldAnswers.answerFromOrigin(opsRow.id, todo.ref, [
      { question: HAND.question, forward: true, why: "a named person's wall" },
    ]);
    // Handed back to check before it is stored (AFK-1574), as any batch is.
    const checked = JSON.parse(await call);
    expect(checked.sentOn).toBeUndefined();
    expect(checked.notStoredYet).toEqual([HAND.question]);
    // Sent again as written, it is stored, never routed back to the ops manager.
    const result = JSON.parse(await asker.askQuestions({ questions: [HAND], remaining_estimate: 0 } as never));
    expect(result.deferred).toEqual([HAND.question]);
    expect(await payloads(opsRow.id, "questions_routed")).toHaveLength(1);
    expect((await openDeferredQuestionsFor(todo.id))[0]).toMatchObject({ forwardedBy: "the ops manager", why: "a named person's wall" });
  });
});

/* AFK-2831: AFK-1907's Do asked AFK-1828, the exploration that drew it,
   whether the user's approval to copy a client's role sessions covered a
   clone of its repo too, "or does this need his word?". AFK-1828 rightly
   sent it on, and the user's stored card was that question as written: he
   was asked, in the third person, whether he needs to be asked. An origin's
   forward of a work question now comes back to the Do as a role's does
   (AFK-665), and the Do asks the user itself. */
describe("an origin's forward comes back to the Do", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  let n = 0;
  const ROUTING = {
    question: "Does the user's approval to copy the client's role sessions also cover a local clone of its repo, or does that need their word?",
    header: "Clone",
    options: [{ label: "It covers it", recommended: true }, { label: "Needs their word first" }],
  };
  const FOR_USER = {
    question: "May I make a local clone of the client's repo, beside the role sessions you approved copying? The exploration that drew this work says that widens what of the client's data is copied, so it's your call; it recommends saying yes only if the clone is deleted when the replay ends.",
    header: "Clone",
    options: [{ label: "Yes, clone it", recommended: true }, { label: "No" }],
    for_user: true,
  };
  const WHY = "His approval named the role sessions only; widening what of a client's data is copied is his call";

  /** A Do on a todo an exploration drew, with that exploration live, off a sitting. */
  async function anExplorationDrawnDo(roles: RoleJob[] = []) {
    const product = await createProduct(`An explored product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    for (const job of roles) await setProductRole(product.id, job, true);
    const roleRows: Partial<Record<RoleJob, string>> = {};
    for (const job of roles) {
      const row = await createSession("product", product.id, job, job);
      const cli = new ScriptedCli();
      const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
      live.set(row.id, session);
      await running(cli, session);
      roleRows[job] = row.id;
    }
    const exploreRow = await createSession("product", product.id, "Exploration");
    const exploreCli = new ScriptedCli();
    const exploration = new LiveSession(exploreRow.id, async () => testSpec(), { query: exploreCli.fn });
    live.set(exploreRow.id, exploration);
    await running(exploreCli, exploration);
    const todo = await createTodo(product.id, "Replay the role sessions", { creator: "agent", sessionId: exploreRow.id });
    const doRow = await createSession("todo", todo.id, "Do", "do");
    const doCli = new ScriptedCli();
    const asker = new LiveSession(
      doRow.id,
      async () => ({
        ...testSpec(),
        ...(await doRouteOf(doRow.id, todo)),
        ...storeHooks(doRow.id, todo),
      }),
      { query: doCli.fn },
    );
    live.set(doRow.id, asker);
    await running(doCli, asker);
    return { product, exploreRow, roleRows, todo, doRow, asker };
  }

  /** Put `questions` to the origin, and have it send `forwarded` on with WHY. */
  async function forwardedBy(
    world: Awaited<ReturnType<typeof anExplorationDrawnDo>>,
    questions: Record<string, unknown>[],
    forwarded = questions.map((q) => q.question as string),
  ) {
    const call = world.asker.askQuestions({ questions, remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => world.asker.routedTo === world.exploreRow.id)).toBe(true);
    await heldAnswers.answerFromOrigin(
      world.exploreRow.id,
      world.todo.ref,
      forwarded.map((question) => ({ question, forward: true, why: WHY })),
    );
    const ref = (await getSession(world.exploreRow.id))!.ref;
    return { call, ref: ref ?? "Exploration" };
  }

  it("resolves the Do's call with the forward, the origin's ref and its why, cards nothing and stores nothing", async () => {
    const world = await anExplorationDrawnDo();
    const { todo, doRow, asker } = world;
    const { call, ref } = await forwardedBy(world, [ROUTING]);
    expect(ref).toMatch(/^[A-Z]+-\d+$/);

    const back = JSON.parse(await call);
    expect(back).toMatchObject({ answers: [], sentOn: [{ question: ROUTING.question, by: ref, why: WHY }] });
    expect(back.sentOn[0].role).toBeUndefined();
    expect(back.note.startsWith(`${ref} sent these on rather than settle them`)).toBe(true);
    expect(back.note).toMatch(/marked `for_user`/);
    expect(back.note).toMatch(/the decision or the act itself, never whether the user needs to be asked/);
    expect(back.note).toContain(`Name ${ref} as who sent it on`);
    expect((await listSessionEvents(doRow.id)).some((e) => e.type === "permission_request")).toBe(false);
    expect(await openDeferredQuestionsFor(todo.id)).toEqual([]);
    expect(asker.grillState).toBeNull();
    expect(asker.status).not.toBe("awaiting_permission");
    expect(await payloads(doRow.id, "questions_sent_back")).toEqual([
      { questions: [{ question: ROUTING.question, by: ref, why: WHY }] },
    ]);

    // A resend as written comes back again, never to the origin or the user.
    const again = JSON.parse(await asker.askQuestions({ questions: [ROUTING], remaining_estimate: 0 } as never));
    expect(again.sentOn).toEqual([{ question: ROUTING.question, by: ref, why: WHY }]);
    expect(await payloads(world.exploreRow.id, "questions_routed")).toHaveLength(1);

    // The Do's re-ask, in words for the user, is what is stored.
    const stored = JSON.parse(await askStoring(asker, { questions: [FOR_USER], remaining_estimate: 0 } as never));
    expect(stored.deferred).toEqual([FOR_USER.question]);
    const [q] = await openDeferredQuestionsFor(todo.id);
    expect(q.question).toBe(FOR_USER.question);
    expect(await payloads(world.exploreRow.id, "questions_routed")).toHaveLength(1);
  });

  it("cards the for_user re-ask where the user is in the Do's conversation", async () => {
    const world = await anExplorationDrawnDo();
    livePresence.markUserPresent(world.doRow.id);
    const { call } = await forwardedBy(world, [ROUTING]);
    expect(JSON.parse(await call).sentOn).toHaveLength(1);
    expect(world.asker.status).not.toBe("awaiting_permission");

    void world.asker.askQuestions({ questions: [FOR_USER], remaining_estimate: 0 } as never);
    expect(await until(() => world.asker.status === "awaiting_permission")).toBe(true);
    expect(await openDeferredQuestionsFor(world.todo.id)).toEqual([]);
  });

  it("keeps a loose end it forwards on its route: settled not mine, never sent back", async () => {
    const world = await anExplorationDrawnDo();
    const FINDING = {
      question: "The replay script leaves its clone behind. File a todo to clean it up?",
      header: "Clone left",
      loose_end: true,
      options: [{ label: "File it", recommended: true }, { label: "Leave it" }],
    };
    const { call, ref } = await forwardedBy(world, [FINDING]);
    const back = JSON.parse(await call);
    expect(back.sentOn).toBeUndefined();
    expect(back.answers[0]).toMatchObject({ question: FINDING.question, answer: "not mine", answeredBy: ref });
    expect(await payloads(world.doRow.id, "questions_sent_back")).toEqual([]);
  });

  it("keeps a hand question it forwards on its route to the user, as written", async () => {
    const world = await anExplorationDrawnDo();
    const HAND = {
      question: "Plug the till into the Mac so I can pair it?",
      header: "Till",
      options: [{ label: "Done", recommended: true }],
      hand: { wall: "physical", why: "a hand on the device", tried: "no route reaches a hand" },
    };
    const { call } = await forwardedBy(world, [HAND]);
    const checked = JSON.parse(await call);
    expect(checked.sentOn).toBeUndefined();
    expect(checked.notStoredYet).toEqual([HAND.question]);
    const result = JSON.parse(await world.asker.askQuestions({ questions: [HAND], remaining_estimate: 0 } as never));
    expect(result.deferred).toEqual([HAND.question]);
    expect((await openDeferredQuestionsFor(world.todo.id))[0]).toMatchObject({ question: HAND.question, why: WHY });
  });

  /* AFK-2835: an origin forwards a Do's question so it reaches the role its
     kind names. That role gets its look first (adr/0022's one hop past the
     origin); only what falls past it comes back to the Do. */
  it("gives a role its kind names the look first, and sends back only what that role forwards", async () => {
    // Not ops: a question marked ops never reaches the origin (AFK-4681).
    const world = await anExplorationDrawnDo(["security_lead"]);
    const roleId = world.roleRows.security_lead!;
    const { call } = await forwardedBy(world, [{ ...ROUTING, kind: "security" }]);
    expect(await until(() => world.asker.routedTo === roleId)).toBe(true);
    expect(await payloads(roleId, "questions_routed")).toMatchObject([{ todo: world.todo.ref, questions: [ROUTING.question], asker: world.doRow.id }]);
    expect(await payloads(world.doRow.id, "questions_sent_back")).toEqual([]);
    expect(world.asker.status).not.toBe("awaiting_permission");

    await heldAnswers.answerFromOrigin(roleId, world.todo.ref, [
      { question: ROUTING.question, forward: true, why: "the Security standard doesn't cover a client's repo" },
    ]);
    expect(JSON.parse(await call).sentOn).toEqual([
      { question: ROUTING.question, by: expect.any(String), role: "security lead", why: "the Security standard doesn't cover a client's repo" },
    ]);
    expect(await openDeferredQuestionsFor(world.todo.id)).toEqual([]);
  });

  /* AFK-10926: the Do's transcript, folded from the events the route wrote,
     names the role that took the forward on, as the open question does. */
  it("names the role it went on to in the Do's transcript, in the open question's words", async () => {
    const world = await anExplorationDrawnDo(["security_lead"]);
    const roleId = world.roleRows.security_lead!;
    const { ref } = await forwardedBy(world, [{ ...ROUTING, kind: "security" }]);
    expect(await until(() => world.asker.routedTo === roleId)).toBe(true);
    const t = new Transcript();
    for (const e of await listSessionEvents(world.doRow.id)) t.apply(e);
    const holder = `the security lead (${t.grill!.routedTo})`;
    expect(t.grill!.sentOn?.by).toBe(ref);
    expect(t.items.filter((i) => i.kind === "info" && /question/.test(i.text)).map((i) => i.kind === "info" && i.text)).toContain(
      `${ref} sent 1 question on to ${holder} · ${WHY}`,
    );
    expect(t.items.some((i) => i.kind === "info" && /to you/.test(i.text))).toBe(false);
  });
});
