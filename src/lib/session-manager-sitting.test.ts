/**
 * The sitting, Ops policy amendments answered in the Inbox, and a Do's
 * question on a sitting product.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { bytesOf } from "../../cell-agent/agent.mts";
import { doRoomKept } from "./cells/session-queue";
import type { SessionSize } from "./cells/types";
import { sweepPassSchedules } from "./pass-schedule-sweep";
import { platformText } from "./platform-text";
import { checkRoutes, type RouteCheckWorld } from "./route-check-sweep";
import { findingTell } from "./findings";
import { BUCKETS, bucketOf } from "./route-timings";
import { carryRouteFlag, claimRouteFlags, clearRouteFlags, noteRouteFlag, openRouteFlags, unclaimRouteFlags } from "@/lib/store/bound/route-readings";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "./log";
import { queue } from "./order-testing";
import { answerDelivery, SCREEN_KEEP_MS } from "@/lib/answer-delivery";
import { closeScreen, notePodPages } from "@/lib/screens";
import { filerReach } from "@/lib/filer-reach";
import { heldAnswers } from "@/lib/held-answers";
import { livePresence } from "@/lib/live-presence";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { owedAnswers } from "@/lib/owed-answers";
import { sessionManager } from "@/lib/session-manager";
import { QUEUE_CLOSED } from "@/lib/session-messages";
import { sessionRevives } from "@/lib/session-revives";
import { sessionStoredCards } from "@/lib/session-stored-cards";
import { sessionTells } from "@/lib/session-tells";
import { roleWakes } from "@/lib/role-wakes";
import { liveRoles } from "@/lib/role-sessions";
import { policyCardRefusal, storeHooks } from "@/lib/session-hooks";
import { roleCardRefusal } from "@/lib/session-specs";
import { reached, routes } from "@/lib/route-policy";
import { startedKickOffTitle } from "@/lib/domain/demo-deck";
import { currentPlaceNext, getPlaceNext, preparePlaceNext, requestPlaceNext } from "@/lib/store/bound/place-next";
import { KICK_OFF_WITHDRAW_NOTE } from "@/lib/place-next-withdraw";
import { BY_PLATFORM } from "@/lib/domain/todos";
import type { A11yCheck, A11yFinding, BoardFlag, RouteReading, StallSpell } from "@/lib/domain/delivery-chains";
import type { Product } from "@/lib/domain/products";
import { startClock } from "./clock";
import { checkStalls, type StallCheckWorld } from "./stall-check";
import { checkAccessibility, type A11yCheckWorld } from "./a11y-check";
import { checkBoardSize, type BoardSizeWorld } from "./board-size";
import { askForReadiness, READINESS_RETRY_MS } from "./readiness";
import { a11yWords } from "./wakes";
import { publishDesign } from "@/lib/store/bound/designs";
import { askReadiness } from "@/lib/store/bound/products";
import { createProposal, getProposal, setProposalArchitecture, showProposalOnSlide } from "@/lib/store/bound/proposals";
import { getAmendment } from "@/lib/store/bound/amendments";
import { signInPerson } from "@/lib/store/bound/people";
import { PROOF_SESSION_ISSUER, PROOF_SESSION_NAME, PROOF_SESSION_SUBJECT } from "@/lib/proof-session";
import { addSlide, answerOpenSlide, answerSlide, holdCurrentDeck, withdrawSlide, createDeck, currentDeckForProduct, getSlide, listSlidesForDeck as listSlidesForDeckForTest, listDeckFeedback, placeInSitting, markSittingBriefed, getDeck as getDeckForTest } from "@/lib/store/bound/decks";
import { getDeferredQuestion, openDeferredQuestionsFor, untoldDeferredAnswersFor } from "@/lib/store/bound/deferred-questions";
import { getDoc, setDocAccepted, updateDoc, createDoc } from "@/lib/store/bound/docs";
import { updateProduct, createProduct, setProductRole, setTodoOnActivity, setTodoWait, getTodo, getProduct } from "@/lib/store/bound/products";
import { createSession, appendSessionEvent, getSession, setSessionCliId, listSessionEvents, listSessionsFor } from "@/lib/store/bound/sessions";
import { fileHold, createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { journeysAddedOnYes, journeysOnProduct } from "@/lib/store/bound/journeys";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { storedCardsForSession, withdrawUnwaitedCards } from "@/lib/deferred-questions";
import { answerStoredCard } from "@/lib/stored-card-answers";
import { notifySessionBlocked } from "@/lib/push";
import { sendBack } from "@/lib/ask-send-back";
import { ROLE_WORDS_SETTLE_MS, sweepRoleWords, tellRole } from "@/lib/role-words";
import { roleWordsDue } from "@/lib/store/bound/do-messages";
import { draftOnTrust, settlePendingAmendment } from "@/lib/amendments";
import { answerInSitting, briefBeforeMessage, endSitting, feedbackInSitting, finishSitting, messageInSitting, moveInSitting, openSitting, tellOpsOfAmendments, tellOwnerOfAmendments } from "@/lib/sitting";
import { sweepAmendmentRetries } from "@/lib/amendment-retry-sweep";
import { spareForAdoption } from "./session-boot-sweep";
import { routeHeard } from "@/lib/adoption-grace";
import { isLiveStatus } from "@/lib/domain/sessions";
import { BY_HUMAN } from "@/lib/domain/todos";
import { isPlatformPrompt, PROOF_SESSION_AT_SITTING, SITTING_OPENING } from "@/lib/wakes";
import { classifyRest, classifyPeerTurn } from "./rest-verdict";
import { notifySessionWaiting, notifyProviderStop } from "@/lib/push";
import {
  initMessage,
  resultMessage,
  ScriptedCli,
  testSpec,
  doRouteOf,
  askStoring,
  presentIn,
  drain,
  until,
  eventTypes,
  payloads,
  ask,
  running,
  boardClaims,
} from "./session-manager-testing";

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


/**
 * The self-serve sitting (AFK-521, adr/0051): Start wakes nobody, every input
 * is stored first and then delivered — to the live product manager, or to
 * one woken for it — and the sitting's rules reach each session once,
 * tracked on the deck.
 */
describe("the self-serve sitting", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  let n = 0;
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

  /** A product with the product manager on and a deck ready to sit: a note, two journeys and a closing note. */
  async function aDeck() {
    const product = await createProduct(`A self-serve product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const deck = await createDeck(product.id);
    const opening = await addSlide(deck.id, { kind: "note", title: "What this covers", line: "Two journeys." });
    const first = await addSlide(deck.id, { kind: "journey", title: "A note reaches the kitchen", line: "l" });
    const second = await addSlide(deck.id, { kind: "journey", title: "An order survives a dead printer", line: "l" });
    const closing = await addSlide(deck.id, { kind: "note", title: "What comes next", line: "l" });
    return { product, deck, opening, first, second, closing };
  }

  async function aLiveManager(productId: string) {
    const row = await createSession("product", productId, "Sitting", "product_manager");
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, session);
    await running(cli, session);
    return { row, cli, session };
  }

  it("delivers both of two inputs that land together with no product manager live, to the one it wakes (AFK-654)", async () => {
    const { product } = await aDeck();
    await openSitting(product.id);
    // Both find none live, so both wake: the second is refused `already-live`.
    const real = liveRoles.liveProductManager;
    let asked = 0;
    liveRoles.liveProductManager = async (id: string) => (++asked <= 2 ? undefined : await real.call(liveRoles, id));
    try {
      const [a, b] = await Promise.all([
        feedbackInSitting(product.id, "Slower, please"),
        feedbackInSitting(product.id, "Bigger text"),
      ]);
      expect(a.ok && b.ok).toBe(true);
    } finally {
      liveRoles.liveProductManager = real;
    }
    expect(spawned).toHaveLength(1);
    const woken = (await listSessionsFor("product", product.id)).filter((s) => s.job === "product_manager");
    expect(woken).toHaveLength(1);
    // The refused one reached the woken session as its own input, not
    // dropped, and the wake records its own input as a told session does
    // (AFK-1945): each once.
    expect(await until(async () => (await payloads(woken[0].id, "demo_feedback")).length === 2)).toBe(true);
    const lines = (await payloads(woken[0].id, "demo_feedback")).map((p) => (p as { line?: string }).line).sort();
    expect(lines).toEqual(["Bigger text", "Slower, please"]);
  });

  it("refuses where product_manager is not switched on", async () => {
    const product = await createProduct(`A self-serve product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    expect(await openSitting(product.id)).toEqual({ ok: false, reason: "role-off" });
    expect(spawned).toHaveLength(0);
  });

  it("opens on the first unanswered slide and wakes nobody", async () => {
    const { product, deck, opening } = await aDeck();
    expect(await openSitting(product.id)).toEqual({ ok: true, sessionId: null });
    expect(spawned).toHaveLength(0);
    expect((await currentDeckForProduct(product.id))!.currentSlideId).toBe(opening.id);
    expect((await currentDeckForProduct(product.id))!.id).toBe(deck.id);
  });

  it("notes the start on a live product manager's transcript, and sends it no turn", async () => {
    const { product, first, opening } = await aDeck();
    await answerSlide(opening.id, "noted", null);
    const { row, cli } = await aLiveManager(product.id);
    const before = cli.prompts.length;
    expect(await openSitting(product.id)).toEqual({ ok: true, sessionId: row.id });
    expect((await currentDeckForProduct(product.id))!.currentSlideId).toBe(first.id);
    expect(await payloads(row.id, "sitting_opened")).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(cli.prompts.length).toBe(before);
  });

  it("keeps the user's place on Rejoin", async () => {
    const { product, deck, second } = await aDeck();
    await openSitting(product.id);
    await placeInSitting(deck.id, second.id);
    await openSitting(product.id);
    expect((await currentDeckForProduct(product.id))!.currentSlideId).toBe(second.id);
  });

  it("stores answers given fast with nobody live, waking one product manager for the first with the rules", async () => {
    const { product, deck, first, second, opening } = await aDeck();
    await openSitting(product.id);
    expect((await answerInSitting(product.id, first.id, "accepted", "Nice")).ok).toBe(true);
    expect((await answerInSitting(product.id, second.id, "rejected", null)).ok).toBe(true);
    expect((await getSlide(first.id))!.outcome).toBe("accepted");
    expect((await getSlide(second.id))!.outcome).toBe("rejected");

    // One wake, briefed, and the second answer reached the same session.
    expect(spawned).toHaveLength(1);
    const woken = (await currentDeckForProduct(product.id))!.presentingSessionId!;
    expect((await getSession(woken))!.job).toBe("product_manager");
    // Named by the demo it serves (AFK-455).
    expect((await getSession(woken))!.title).toBe(startedKickOffTitle(deck));
    expect(await until(() => spawned[0].prompts.length >= 2)).toBe(true);
    const [wake, next] = spawned[0].prompts;
    expect(wake.startsWith(SITTING_OPENING)).toBe(true);
    expect(wake).toContain('accepted slide 2, "A note reaches the kitchen"');
    expect(wake).toContain("Nice");
    expect(next).toContain('rejected slide 3, "An order survives a dead printer"');
    expect(next).not.toContain(SITTING_OPENING);
    expect(await answerInSitting(product.id, first.id, "rejected", null)).toEqual({ ok: false, reason: "already-answered" });
    expect((await getSlide(opening.id))!.outcome).toBeNull();
    expect(deck.id).toBe((await currentDeckForProduct(product.id))!.id);
  });

  it("briefs a live product manager that has not been told, once", async () => {
    const { product, first, second } = await aDeck();
    const { row, cli } = await aLiveManager(product.id);
    await openSitting(product.id);
    await answerInSitting(product.id, first.id, "accepted", null);
    expect(await until(() => cli.prompts.some((p) => p.includes('accepted slide 2')))).toBe(true);
    expect(cli.prompts.at(-1)!.startsWith(SITTING_OPENING)).toBe(true);
    expect((await currentDeckForProduct(product.id))!.presentingSessionId).toBe(row.id);
    expect(await payloads(row.id, "slide_answered")).toEqual([
      { slide: first.id, n: 2, outcome: "accepted", note: null },
    ]);

    await answerInSitting(product.id, second.id, "redirected", "Show it on the phone");
    expect(await until(() => cli.prompts.some((p) => p.includes("redirected slide 3")))).toBe(true);
    expect(cli.prompts.at(-1)!.startsWith(SITTING_OPENING)).toBe(false);
    expect(spawned).toHaveLength(0);
  });

  /* AFK-515's answer to the grilling: a fresh session searches before filing
     from what an earlier one already handled. */
  it("tells a fresh session that an earlier one already handled the answers so far", async () => {
    const { product, deck, first, second } = await aDeck();
    const earlier = await createSession("product", product.id, "Sitting", "product_manager");
    await markSittingBriefed(deck.id, earlier.id);
    await answerSlide(first.id, "accepted", "Keep the tab");
    await answerInSitting(product.id, second.id, "accepted", null);
    expect(await until(() => spawned.length === 1 && spawned[0].prompts.length > 0)).toBe(true);
    const wake = spawned[0].prompts[0];
    expect(wake).toContain("An earlier session of yours was already handed these");
    expect(wake).toContain("Keep the tab");
    expect(wake.indexOf("Keep the tab")).toBeLessThan(wake.indexOf('accepted slide 3'));
  });

  it("records a note noted as the user moves past it, and tells the product manager the end once, on Finish", async () => {
    const { product, deck, opening, first, closing } = await aDeck();
    const { row, cli } = await aLiveManager(product.id);
    await openSitting(product.id);
    expect((await moveInSitting(product.id, first.id)).ok).toBe(true);
    expect((await getSlide(opening.id))!.outcome).toBe("noted");
    await new Promise((r) => setTimeout(r, 20));
    expect(cli.prompts.some((p) => p.includes("moved past"))).toBe(false);

    // Arriving at the last slide is not the end (AFK-541): Finish is.
    await moveInSitting(product.id, closing.id);
    await new Promise((r) => setTimeout(r, 20));
    expect((await getDeckForTest(deck.id))!.endReachedAt).toBeNull();
    expect(await payloads(row.id, "sitting_end")).toHaveLength(0);

    expect((await finishSitting(product.id, closing.id)).ok).toBe(true);
    expect((await getSlide(closing.id))!.outcome).toBe("noted");
    expect(await until(() => cli.prompts.some((p) => p.includes("has reached the end")))).toBe(true);
    expect(cli.prompts.at(-1)).toContain('Still unanswered: slide 2, "A note reaches the kitchen"');
    expect((await getDeckForTest(deck.id))!.endReachedAt).not.toBeNull();
    expect(await payloads(row.id, "sitting_end")).toHaveLength(1);

    await moveInSitting(product.id, first.id);
    await moveInSitting(product.id, closing.id);
    expect((await finishSitting(product.id, closing.id)).ok).toBe(true);
    expect(await payloads(row.id, "sitting_end")).toHaveLength(1);
  });

  it("withdraws an open What to place next as the end is reached and asks for it again, for the close to prepare (AFK-12526)", async () => {
    const { product, closing } = await aDeck();
    const { row, cli } = await aLiveManager(product.id);
    const asked = (await requestPlaceNext(product.id, "2026-12-08T12:00:00.000Z", 40))!;
    const open = (await preparePlaceNext(asked.id, { rows: [], runOutAt: asked.runOutAt, perDay: 40, sessionId: null }))!;
    await openSitting(product.id);
    expect((await finishSitting(product.id, closing.id)).ok).toBe(true);
    expect(await until(() => cli.prompts.some((p) => p.includes("has reached the end")))).toBe(true);
    const after = { withdrawn: await getPlaceNext(open.id), asked: await currentPlaceNext(product.id), told: cli.prompts.at(-1), ends: await payloads(row.id, "sitting_end") };
    expect(after).toMatchObject({
      withdrawn: { state: "withdrawn", settledNote: KICK_OFF_WITHDRAW_NOTE },
      asked: { state: "preparing", runOutAt: open.runOutAt, perDay: 40 },
      told: expect.stringContaining("This kick-off wins over the What to place next that was open on this product, so afk withdrew it and asked for it again."),
      ends: [expect.objectContaining({ placeNextAgain: true })],
    });
  });

  it("leaves a What to place next still preparing as the end is reached, and says nothing of it (AFK-12526)", async () => {
    const { product, closing } = await aDeck();
    const { cli } = await aLiveManager(product.id);
    const asked = (await requestPlaceNext(product.id, null, null))!;
    await openSitting(product.id);
    expect((await finishSitting(product.id, closing.id)).ok).toBe(true);
    expect(await until(() => cli.prompts.some((p) => p.includes("has reached the end")))).toBe(true);
    const after = { kept: await currentPlaceNext(product.id), told: cli.prompts.at(-1)!.includes("afk withdrew it and asked for it again") };
    expect(after).toMatchObject({ kept: { id: asked.id, state: "preparing" }, told: false });
  });

  it("refuses Finish anywhere but a last slide that asks nothing (AFK-541)", async () => {
    const { product, deck, first } = await aDeck();
    await openSitting(product.id);
    expect(await finishSitting(product.id, first.id)).toEqual({ ok: false, reason: "not-last" });
    const asking = await addSlide(deck.id, { kind: "journey", title: "A last journey", line: "l" });
    expect(await finishSitting(product.id, asking.id)).toEqual({ ok: false, reason: "still-asks" });
    expect((await getDeckForTest(deck.id))!.endReachedAt).toBeNull();
    expect(spawned).toHaveLength(0);
  });

  it("reaches the end when the last slide asks something and is answered (AFK-541)", async () => {
    const { product, deck } = await aDeck();
    const asking = await addSlide(deck.id, { kind: "journey", title: "A last journey", line: "l" });
    const { row, cli } = await aLiveManager(product.id);
    await openSitting(product.id);
    await moveInSitting(product.id, asking.id);
    expect((await getDeckForTest(deck.id))!.endReachedAt).toBeNull();
    expect((await answerInSitting(product.id, asking.id, "accepted", null)).ok).toBe(true);
    expect(await until(() => cli.prompts.some((p) => p.includes("has reached the end")))).toBe(true);
    expect(await payloads(row.id, "slide_answered")).toHaveLength(1);
    expect(await payloads(row.id, "sitting_end")).toHaveLength(1);
  });

  /* AFK-598: a client product's 8 Oct deck. Answering the last open slide
     holds the deck, and the end was refused on a held deck, so neither that
     answer nor Finish after it reached the end. Held-over slides sat in the
     middle and a withdrawn one before the last, as there. */
  it("reaches the end when the last slide's answer is the one that holds the deck (AFK-598)", async () => {
    const { product, deck, opening, first, second, closing } = await aDeck();
    const held = await addSlide(deck.id, { kind: "journey", title: "Held over", line: "l" });
    await answerSlide(held.id, "waiting", "did not fit the hour");
    const gone = await addSlide(deck.id, { kind: "amendment", title: "Withdrawn", line: "l" });
    const last = await addSlide(deck.id, { kind: "amendment", title: "The last amendment", line: "l" });
    const { row, cli } = await aLiveManager(product.id);
    await openSitting(product.id);
    await withdrawSlide(deck.id, gone.id, "settled");
    for (const s of [opening, closing]) await answerSlide(s.id, "noted", null);
    for (const s of [first, second]) await answerSlide(s.id, "accepted", null);
    await moveInSitting(product.id, last.id);
    expect((await answerInSitting(product.id, last.id, "accepted", null)).ok).toBe(true);
    expect((await getDeckForTest(deck.id))!.heldAt).not.toBeNull();
    expect((await getDeckForTest(deck.id))!.endReachedAt).not.toBeNull();
    expect(await until(() => cli.prompts.some((p) => p.includes("has reached the end")))).toBe(true);
    expect(await payloads(row.id, "sitting_end")).toHaveLength(1);
    expect((await finishSitting(product.id, last.id)).ok).toBe(true);
    expect(await payloads(row.id, "sitting_end")).toHaveLength(1);
  });

  it("reaches the end on Finish where the deck was held before it was reached (AFK-598)", async () => {
    const { product, deck, opening, first, second, closing } = await aDeck();
    const { row, cli } = await aLiveManager(product.id);
    await openSitting(product.id);
    // Answered outside the stage (`record_demo_outcome`), which holds the
    // deck and reaches no end: the state the 8 Oct deck was left in.
    for (const s of [opening, closing]) await answerSlide(s.id, "noted", null);
    for (const s of [first, second]) await answerSlide(s.id, "accepted", null);
    expect((await getDeckForTest(deck.id))!.heldAt).not.toBeNull();
    expect((await getDeckForTest(deck.id))!.endReachedAt).toBeNull();
    const finished = await finishSitting(product.id, closing.id);
    expect(finished.ok && finished.deck.endReachedAt).toBeTruthy();
    expect(await until(() => cli.prompts.some((p) => p.includes("has reached the end")))).toBe(true);
    expect(await payloads(row.id, "sitting_end")).toHaveLength(1);
  });

  it("records feedback on the deck and delivers it like an answer", async () => {
    const { product, deck } = await aDeck();
    const { row, cli } = await aLiveManager(product.id);
    await openSitting(product.id);
    const result = await feedbackInSitting(product.id, "Too many slides before the first journey");
    expect(result.ok).toBe(true);
    expect((await listDeckFeedback(deck.id)).map((f) => f.line)).toEqual(["Too many slides before the first journey"]);
    expect(await payloads(row.id, "demo_feedback")).toEqual([{ deck: deck.id, line: "Too many slides before the first journey" }]);
    expect(await until(() => cli.prompts.some((p) => p.includes("feedback about the kick-off itself")))).toBe(true);
    // Its own line is the input, so the preface does not list it twice.
    expect(cli.prompts.at(-1)!.split("Too many slides before the first journey")).toHaveLength(2);
  });

  /* AFK-1955: a kick-off's proposal slide shows a proposal record, and the
     stage's answer settles it as its Inbox item's press would. */
  it("writes a proposal slide's answer on its proposal too, and tells the product manager what that asks", async () => {
    const { product, deck } = await aDeck();
    const { design } = await publishDesign({
      owner: { productId: product.id },
      manifest: { title: "Account", boards: [{ file: "a.html", title: "A", frame: "desk", w: 1440, h: 900 }], notes: [] },
      files: [],
      note: "v1",
      sessionId: null,
    });
    const proposal = await createProposal({ productId: product.id, title: "Account", line: "A venue sees what it pays", points: [], designId: design.id, version: 1, sessionId: null });
    const slide = await addSlide(deck.id, { kind: "proposal", title: proposal.title, line: proposal.line });
    await showProposalOnSlide(proposal.id, slide.id);
    const { row, cli } = await aLiveManager(product.id);
    await openSitting(product.id);
    expect((await answerInSitting(product.id, slide.id, "accepted", null, "loopback")).ok).toBe(true);
    expect(await getProposal(proposal.id)).toMatchObject({ state: "accepted", versions: [{ version: 1, answer: "accepted" }] });
    expect(await until(() => cli.prompts.some((p) => p.includes(`It shows`) && p.includes(proposal.id)))).toBe(true);
    expect(await payloads(row.id, "slide_answered")).toHaveLength(1);

    // A redirect leaves the proposal open, for the redraw.
    const other = await createProposal({ productId: product.id, title: "Tabs", line: "l", points: [], designId: (await publishDesign({ owner: { productId: product.id }, manifest: { title: "Tabs", boards: [{ file: "a.html", title: "A", frame: "desk", w: 1440, h: 900 }], notes: [] }, files: [], note: "v1", sessionId: null })).design.id, version: 1, sessionId: null });
    const second = await addSlide(deck.id, { kind: "proposal", title: other.title, line: other.line });
    await showProposalOnSlide(other.id, second.id);
    expect((await answerInSitting(product.id, second.id, "redirected", "Smaller", "loopback")).ok).toBe(true);
    expect(await getProposal(other.id)).toMatchObject({ state: "open", versions: [{ answer: "redirected", note: "Smaller" }] });

    // One carrying an Architecture change (AFK-2432) is answered only in the
    // Inbox, through that change's gate: the stage leaves its record open.
    const shaped = await createProposal({ productId: product.id, title: "Guests", line: "l", points: [], designId: (await publishDesign({ owner: { productId: product.id }, manifest: { title: "Guests", boards: [{ file: "a.html", title: "A", frame: "desk", w: 1440, h: 900 }], notes: [] }, files: [], note: "v1", sessionId: null })).design.id, version: 1, sessionId: null });
    const trust = await createTodo(product.id, "Guests order from their phones", BY_HUMAN);
    await setProposalArchitecture(shaped.id, trust.id);
    const third = await addSlide(deck.id, { kind: "proposal", title: shaped.title, line: shaped.line });
    await showProposalOnSlide(shaped.id, third.id);
    expect((await answerInSitting(product.id, third.id, "accepted", null, "loopback")).ok).toBe(true);
    expect(await getProposal(shaped.id)).toMatchObject({ state: "open", versions: [{ answer: null }] });
  });

  it("briefs a product manager before the user's first typed words, once (the message route)", async () => {
    const { product } = await aDeck();
    const { row, cli } = await aLiveManager(product.id);
    await openSitting(product.id);
    await briefBeforeMessage(row.id);
    expect(await until(() => cli.prompts.some((p) => p.startsWith(SITTING_OPENING)))).toBe(true);
    expect(await payloads(row.id, "sitting_briefed")).toHaveLength(1);
    await briefBeforeMessage(row.id);
    expect(await payloads(row.id, "sitting_briefed")).toHaveLength(1);
  });

  it("does not brief a product manager whose deck is still being prepared", async () => {
    const product = await createProduct(`A self-serve product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const { row } = await aLiveManager(product.id);
    const deck = await createDeck(product.id, { sessionId: row.id });
    await addSlide(deck.id, { kind: "journey", title: "J", line: "l" });
    await briefBeforeMessage(row.id);
    expect(await payloads(row.id, "sitting_briefed")).toHaveLength(0);
  });

  it("wakes one for words typed with nobody live, and holds the deck on End", async () => {
    const { product } = await aDeck();
    await openSitting(product.id);
    const sent = await messageInSitting(product.id, "Can we start with the printer one?", null, (sessionId, input) => sessionRevives.resume(sessionId, input));
    expect(sent.ok && sent.sessionId).toBeTruthy();
    expect(await until(() => spawned.length === 1 && spawned[0].prompts.length > 0)).toBe(true);
    expect(spawned[0].prompts[0]).toContain('The user writes: "Can we start with the printer one?"');

    const ended = await endSitting(product.id);
    expect(ended.ok && ended.deck.heldAt).toBeTruthy();
  });

  /* AFK-12525: a milestone's slide carries its journeys, and a person's
     Accept on the stage adds them with the answer; a Reject adds none. */
  it("adds a milestone slide's journeys on a person's Accept, naming them to the product manager, and none on a Reject", async () => {
    const { product, deck } = await aDeck();
    const person = await signInPerson({ issuer: "https://issuer.example", subject: `sam-${++n}`, name: "Sam Okafor" });
    const brings = [{ title: "A member books a class and pays", roles: ["Member"], why: "Paying as they book fills a class." }];
    const kept = await addSlide(deck.id, { kind: "roadmap", title: "Members book online", line: "l", journeys: brings, sessionId: "pm-prepared" });
    const dropped = await addSlide(deck.id, { kind: "roadmap", title: "Payments at the door", line: "l", journeys: [{ ...brings[0], title: "A walk-in pays at the desk" }] });
    const { cli } = await aLiveManager(product.id);
    await openSitting(product.id);
    expect((await answerInSitting(product.id, dropped.id, "rejected", "Not yet", `person:${person.id}`)).ok).toBe(true);
    expect(await until(() => cli.prompts.some((p) => p.includes("rejected the milestone on slide 6")))).toBe(true);
    expect(cli.prompts.find((p) => p.includes("rejected the milestone on slide 6"))).toContain("No journey is added.");
    expect(await journeysOnProduct(product.id)).toEqual([]);

    expect((await answerInSitting(product.id, kept.id, "accepted", null, `person:${person.id}`)).ok).toBe(true);
    const [added] = await journeysOnProduct(product.id);
    expect(added).toMatchObject({ title: brings[0].title, state: "being_built", creatorSessionId: "pm-prepared" });
    expect(await journeysAddedOnYes(product.id, null)).toMatchObject([{ ref: added.ref }]);
    expect(await until(() => cli.prompts.some((p) => p.includes(`Its new journeys are added, being built: ${added.ref}`)))).toBe(true);
    expect((await getSlide(kept.id))!.journeysAddedAt).not.toBeNull();
  });

  it("puts a person's typed message to a product manager in a block naming its event, and to no other session (AFK-12525)", async () => {
    const { product } = await aDeck();
    const sam = { id: `p-sam-${++n}`, name: "Sam Okafor" };
    const { row, cli } = await aLiveManager(product.id);
    await sessionRevives.resume(row.id, { text: "Accept slide 2", attachments: [], speaker: sam });
    expect(await until(() => cli.prompts.some((p) => p.includes("Accept slide 2")))).toBe(true);
    const seq = (await listSessionEvents(row.id)).filter((e) => e.type === "user_input").at(-1)!.seq;
    expect(cli.prompts.find((p) => p.includes("Accept slide 2"))).toMatch(new RegExp(`<afk-message from="Sam Okafor"[^>]* event="${seq}">\\nAccept slide 2`));

    const chat = await createSession("product", product.id, "A chat");
    const chatCli = new ScriptedCli();
    const chatSession = new LiveSession(chat.id, async () => testSpec(), { query: chatCli.fn });
    live.set(chat.id, chatSession);
    await running(chatCli, chatSession);
    await sessionRevives.resume(chat.id, { text: "Accept slide 2", attachments: [], speaker: sam });
    expect(await until(() => chatCli.prompts.some((p) => p.includes("Accept slide 2")))).toBe(true);
    expect(chatCli.prompts.find((p) => p.includes("Accept slide 2"))).not.toContain(" event=");
  });

  /**
   * Proof session on a fixture board (AFK-9887): its presses at a sitting
   * reach the product manager named as its own, never as the user's, and
   * the pressing session's ref goes on the record and never into the words.
   */
  describe("pressed by Proof session", () => {
    const proofSession = () => signInPerson({ issuer: PROOF_SESSION_ISSUER, subject: PROOF_SESSION_SUBJECT, name: PROOF_SESSION_NAME });
    const told = (text: string) => [text.includes(`${PROOF_SESSION_NAME}, the fixture identity`), text.includes("The user "), text.includes("AFK-4242")];

    it("notes the start as its own on a live product manager's transcript", async () => {
      const { product } = await aDeck();
      const { row } = await aLiveManager(product.id);
      await openSitting(product.id, "AFK-4242");
      expect(await payloads(row.id, "sitting_opened")).toEqual([{ deck: (await currentDeckForProduct(product.id))!.id, pressedBy: "AFK-4242" }]);
    });

    it("tells its answer as Proof session's, and records the ref on the event alone", async () => {
      const { product, first } = await aDeck();
      const proof = await proofSession();
      const { row, cli } = await aLiveManager(product.id);
      await openSitting(product.id);
      expect((await answerInSitting(product.id, first.id, "accepted", "Nice", `person:${proof.id}`, "AFK-4242")).ok).toBe(true);
      expect(await until(() => cli.prompts.some((p) => p.includes("accepted slide 2")))).toBe(true);
      const said = cli.prompts.find((p) => p.includes("accepted slide 2"))!;
      expect(told(said.slice(said.indexOf("accepted slide 2") - 200))).toEqual([true, false, false]);
      expect(said).toContain('It said: "Nice"');
      expect(await payloads(row.id, "slide_answered")).toMatchObject([{ slide: first.id, outcome: "accepted", pressedBy: "AFK-4242" }]);
    });

    it("names its earlier answers in a fresh session's preface, beside the user's", async () => {
      const { product, deck, first, second } = await aDeck();
      const proof = await proofSession();
      const earlier = await createSession("product", product.id, "Sitting", "product_manager");
      await markSittingBriefed(deck.id, earlier.id);
      await answerOpenSlide(first.id, "accepted", "Keep the tab", { id: proof.id, name: PROOF_SESSION_NAME });
      await answerInSitting(product.id, second.id, "accepted", null);
      expect(await until(() => spawned.length === 1 && spawned[0].prompts.length > 0)).toBe(true);
      const wake = spawned[0].prompts[0];
      expect(wake).toContain(`What has been answered on this deck so far, by ${PROOF_SESSION_NAME}, the fixture identity`);
      expect(wake).toContain(`"Keep the tab". Answered by ${PROOF_SESSION_NAME}, not the user.`);
      // The user's own answer stays the user's.
      expect(wake).toContain('The user accepted slide 3');
    });

    it("tells Finish as Proof session's reaching the end", async () => {
      const { product, closing } = await aDeck();
      const { row, cli } = await aLiveManager(product.id);
      await openSitting(product.id);
      await moveInSitting(product.id, closing.id);
      expect((await finishSitting(product.id, closing.id, "AFK-4242")).ok).toBe(true);
      expect(await until(() => cli.prompts.some((p) => p.includes("has reached the end")))).toBe(true);
      const end = cli.prompts.at(-1)!;
      // The input itself, beneath the note and the rules a first input carries.
      expect(told(end.slice(end.lastIndexOf(`${PROOF_SESSION_NAME}, the fixture identity`)))).toEqual([true, false, false]);
      expect(await payloads(row.id, "sitting_end")).toMatchObject([{ pressedBy: "AFK-4242" }]);
    });

    it("hands its words to a live product manager as a peer's message, never a person's", async () => {
      const { product } = await aDeck();
      const { row, cli } = await aLiveManager(product.id);
      await openSitting(product.id);
      const resume = vi.fn();
      const sent = await messageInSitting(product.id, "Start with the printer one", null, resume, "AFK-4242");
      expect(sent).toEqual({ ok: true, sessionId: row.id });
      expect(resume).not.toHaveBeenCalled();
      expect(await until(() => cli.prompts.some((p) => p.includes("Start with the printer one")))).toBe(true);
      const said = cli.prompts.find((p) => p.includes("Start with the printer one"))!;
      expect(said).toContain(`<cross-session-message from="${PROOF_SESSION_NAME}">`);
      expect(said).not.toContain("AFK-4242");
    });

    it("puts its note ahead of the sitting's rules where its input wakes one, and none where a person's does", async () => {
      const { product, first } = await aDeck();
      const proof = await proofSession();
      await openSitting(product.id);
      await answerInSitting(product.id, first.id, "accepted", null, `person:${proof.id}`, "AFK-4242");
      expect(await until(() => spawned.length === 1 && spawned[0].prompts.length > 0)).toBe(true);
      const wake = spawned[0].prompts[0];
      expect(wake.startsWith(PROOF_SESSION_AT_SITTING)).toBe(true);
      // Still known as the platform's, never drawn as typed beneath the session's name.
      expect(isPlatformPrompt(wake)).toBe(true);
      expect(wake.indexOf(PROOF_SESSION_AT_SITTING)).toBeLessThan(wake.indexOf(SITTING_OPENING));
      expect(wake).not.toContain("AFK-4242");

      const other = await aDeck();
      await openSitting(other.product.id);
      await answerInSitting(other.product.id, other.first.id, "accepted", null);
      expect(await until(() => spawned.length === 2 && spawned[1].prompts.length > 0)).toBe(true);
      expect(spawned[1].prompts[0].startsWith(SITTING_OPENING)).toBe(true);
      expect(spawned[1].prompts[0]).not.toContain(PROOF_SESSION_AT_SITTING);
    });

    it("briefs a live product manager beneath its note before its words", async () => {
      const { product } = await aDeck();
      const { cli } = await aLiveManager(product.id);
      await openSitting(product.id);
      await messageInSitting(product.id, "Start with the printer one", null, vi.fn(), "AFK-4242");
      expect(await until(() => cli.prompts.some((p) => p.startsWith(PROOF_SESSION_AT_SITTING)))).toBe(true);
    });

    it("wakes one for its words with nobody live, named as its own", async () => {
      const { product } = await aDeck();
      await openSitting(product.id);
      const sent = await messageInSitting(product.id, "Can we start with the printer one?", null, vi.fn(), "AFK-4242");
      expect(sent.ok && sent.sessionId).toBeTruthy();
      expect(await until(() => spawned.length === 1 && spawned[0].prompts.length > 0)).toBe(true);
      const said = spawned[0].prompts[0];
      expect(said).toContain(`${PROOF_SESSION_NAME}, the fixture identity a proof's steps answer as on this staging board (no person, and not the user), writes: "Can we start with the printer one?"`);
      expect(said).not.toContain("The user writes");
      expect(said).not.toContain("AFK-4242");
    });
  });
});

/**
 * Ops policy amendments are accepted on the stage (AFK-526, adr/0046 as
 * amended): a drafted amendment waits on its trust todo and goes on the deck
 * as a slide, Accept there writes it word for word, and the ops manager is
 * handed every answer.
 */
describe("Ops policy amendments, answered in the Inbox", () => {
  let n = 0;
  let spawned: ScriptedCli[];
  const realFactory = sessionManager.liveSession;
  const POLICY = "## Allowed\n\nOn stg: kubectl logs and get.\n";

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

  /** A sitting product with an accepted Ops policy, a work todo, and a trust todo holding it. */
  async function aProduct() {
    const product = await createProduct(`An amending product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    await setProductRole(product.id, "ops_manager", true);
    const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", POLICY);
    await setDocAccepted(policy.id, true);
    const ops = await createSession("product", product.id, "Readiness", "ops_manager");
    const work = await createTodo(product.id, "Read the event log", BY_HUMAN);
    const { hold: trust } = await fileHold({
      productId: product.id,
      hold: "trust",
      title: "Read stg's event log",
      body: "Let sessions read stg's event log.",
      action: null,
      check: null,
      filedBy: { creator: "agent", sessionId: ops.id },
      forTodos: [work.ref],
    });
    return { product, policy, ops, work, trust };
  }

  const EDIT = { oldString: "kubectl logs and get.", newString: "kubectl logs and get, and read the event log.", replaceAll: false };

  /** The prompts of the one ops manager woken, once it has one. */
  async function opsPrompts(productId: string): Promise<string[]> {
    expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes("Ops policy amendments"))))).toBe(true);
    return spawned.flatMap((c) => c.prompts).filter((p) => p.includes("Ops policy amendments"));
  }

  /** An amendment slide as a deck from before AFK-687 carries one. */
  async function pastSlide(deckId: string, amendmentId: string) {
    return await addSlide(deckId, { kind: "amendment", title: "Ops policy: Read stg's event log", line: "", points: [], amendmentId });
  }

  /** The Inbox's answer (AFK-685's route): settle it, then hand the ops manager the answer. */
  async function answerInInbox(productId: string, id: string, outcome: "accepted" | "rejected" | "redirected", note: string | null) {
    const settled = await settlePendingAmendment(id, outcome, note);
    await tellOpsOfAmendments(productId);
    return settled;
  }

  it("drafts an amendment for the Inbox and never the deck, and Accept there writes it word for word (AFK-687)", async () => {
    const { product, policy, ops, trust } = await aProduct();
    const deck = await createDeck(product.id);
    const amendment = await draftOnTrust(product.id, trust, ops.id, EDIT);
    expect(await listSlidesForDeckForTest(deck.id)).toEqual([]);

    expect(await answerInInbox(product.id, amendment.id, "accepted", null)).toMatchObject({ outcome: "accepted" });
    const written = (await getDoc(policy.id))!;
    expect(written.content).toBe("## Allowed\n\nOn stg: kubectl logs and get, and read the event log.\n");
    expect(written.acceptedAt! >= amendment.createdAt).toBe(true);

    const [task] = await opsPrompts(product.id);
    expect(task).toContain(`${trust.ref} ("Read stg's event log"): accepted`);
    expect(task).not.toContain("at the sitting");
    expect(task).not.toMatch(/auto-mode|set_auto_mode/);
    expect(task).toContain(`Close ${trust.ref} with close_todo (outcome done)`);
    expect((await getAmendment(amendment.id))!.toldAt).not.toBeNull();
  });

  /* AFK-13648: an Ops policy notice a person undid reaches the ops manager as their reason, never as an Accept to close. */
  it("tells the ops manager a notice a person undid, with their reason, and asks it to close nothing", async () => {
    const { product, policy } = await aProduct();
    const { fileNarrowing, undoNoticeBy } = await import("@/lib/notices");
    const ops = await createSession("product", product.id, "Ops", "ops_manager");
    const filed = await fileNarrowing({ productId: product.id, sessionId: ops.id, title: "Prevent sessions running kubectl get on stg", body: "why", forTodos: [], edit: { oldString: "kubectl logs and get.", newString: "kubectl logs.", replaceAll: false }, document: "ops_manager", judge: async () => "It takes get away.\nVERDICT: NARROWS" });
    expect(filed.written).toBe(true);
    const undone = await undoNoticeBy(filed.amendment.id, { id: "person-1", name: "Ada Lovelace" } as never, "Sessions still need get.");
    expect("error" in undone).toBe(false);
    expect((await getDoc(policy.id))!.content).toBe(POLICY);
    await tellOpsOfAmendments(product.id);
    const [task] = await opsPrompts(product.id);
    expect(task).toContain(`${filed.trust.ref} ("Prevent sessions running kubectl get on stg"): afk's judge wrote it as a notice, and Ada Lovelace undid it, so its old lines are back in the Ops policy. Their reason: "Sessions still need get."`);
    expect(task).not.toContain(`Close ${filed.trust.ref}`);
  });

  /* AFK-1906: an answer whose telling never reached the ops manager rode on
     the next deck's start; the amendment retry sweep takes it up on every
     product, a cadence or none. */
  it("tells an untold answer on a product with no cadence from the amendment retry sweep", async () => {
    const { product, ops, trust } = await aProduct();
    await setProductRole(product.id, "product_manager", false);
    const amendment = await draftOnTrust(product.id, trust, ops.id, EDIT);
    await settlePendingAmendment(amendment.id, "accepted", null);
    expect((await getAmendment(amendment.id))!.toldAt).toBeNull();
    await sweepAmendmentRetries({ tell: async (id, whose) => (id === product.id ? await tellOwnerOfAmendments(id, whose) : undefined) });
    const [task] = await opsPrompts(product.id);
    expect(task).toContain(`${trust.ref} ("Read stg's event log"): accepted`);
    expect((await getAmendment(amendment.id))!.toldAt).not.toBeNull();
  });

  it("drafts one on a product with no sitting too (AFK-687)", async () => {
    const { product, ops, trust } = await aProduct();
    await setProductRole(product.id, "product_manager", false);
    const amendment = await draftOnTrust(product.id, trust, ops.id, EDIT);
    expect(await getAmendment(amendment.id)).toMatchObject({ outcome: null });
  });

  it("returns a reject to the ops manager with the user's line, and writes nothing", async () => {
    const { product, policy, ops, trust } = await aProduct();
    const amendment = await draftOnTrust(product.id, trust, ops.id, EDIT);
    await answerInInbox(product.id, amendment.id, "rejected", "Too broad — only the audit table");
    expect((await getDoc(policy.id))!.content).toBe(POLICY);
    expect(await getAmendment(amendment.id)).toMatchObject({ outcome: "rejected", note: "Too broad — only the audit table" });
    const [task] = await opsPrompts(product.id);
    expect(task).toContain('rejected. They said: "Too broad — only the audit table".');
    expect(task).toContain(`draft_amendment on ${trust.ref}, which reaches the user's Inbox`);
    expect(task).not.toContain("auto-mode entries");
  });

  it("refuses an Accept on a policy that moved, writing nothing", async () => {
    const { product, policy, ops, trust } = await aProduct();
    const amendment = await draftOnTrust(product.id, trust, ops.id, EDIT);
    await updateDoc(policy.id, { content: "## Allowed\n\nOn stg: kubectl logs only.\n" });
    await answerInInbox(product.id, amendment.id, "accepted", null);
    expect((await getDoc(policy.id))!.content).toBe("## Allowed\n\nOn stg: kubectl logs only.\n");
    expect(await getAmendment(amendment.id)).toMatchObject({ outcome: "refused" });
    const [task] = await opsPrompts(product.id);
    expect(task).toContain("nothing was written, because the Ops policy had moved");
  });

  it("never carries a past deck's amendment slide, and a redraft takes one still asking off (AFK-687)", async () => {
    const { product, ops, trust } = await aProduct();
    const first = await createDeck(product.id);
    const amendment = await draftOnTrust(product.id, trust, ops.id, EDIT);
    const old = await pastSlide(first.id, amendment.id);

    // Unanswered, it stays on its own deck: the Inbox is its home now.
    const second = await createDeck(product.id);
    expect((await listSlidesForDeckForTest(second.id)).filter((s) => s.kind === "amendment")).toEqual([]);

    // On an open deck, a redraft takes the old text off; the new one goes nowhere near a deck.
    const third = await createDeck(product.id);
    const asking = await pastSlide(third.id, amendment.id);
    const redraft = await draftOnTrust(product.id, trust, ops.id, { ...EDIT, newString: "kubectl logs and get, and read the audit table." });
    expect(await getSlide(asking.id)).toMatchObject({ outcome: "withdrawn" });
    expect(await getAmendment(amendment.id)).toMatchObject({ outcome: "superseded" });
    expect(redraft.newString).toBe("kubectl logs and get, and read the audit table.");
    expect((await listSlidesForDeckForTest(third.id)).filter((s) => s.kind === "amendment")).toHaveLength(1);
    expect(old.id).not.toBe(asking.id);
  });

  it("settles a past amendment slide pressed twice at once by one answer, and tells the ops manager once (AFK-654)", async () => {
    const { product, policy, ops, trust } = await aProduct();
    const deck = await createDeck(product.id);
    const amendment = await draftOnTrust(product.id, trust, ops.id, EDIT);
    const slide = await pastSlide(deck.id, amendment.id);
    const results = await Promise.all([
      answerInSitting(product.id, slide.id, "accepted", null),
      answerInSitting(product.id, slide.id, "rejected", "No"),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: "already-answered" }]);
    const settled = (await getAmendment(amendment.id))!;
    expect((await getSlide(slide.id))!.outcome).toBe(settled.outcome);
    expect((await getDoc(policy.id))!.content).toBe(
      settled.outcome === "accepted" ? "## Allowed\n\nOn stg: kubectl logs and get, and read the event log.\n" : POLICY,
    );
    await opsPrompts(product.id);
    expect(spawned.flatMap((c) => c.prompts).filter((p) => p.includes("Ops policy amendments"))).toHaveLength(1);
  });

  it("keeps both edits when two amendments are accepted together (AFK-654)", async () => {
    const { product, policy, ops, work, trust } = await aProduct();
    const { hold: other } = await fileHold({
      productId: product.id,
      hold: "trust",
      title: "Name the section",
      body: "Say what the list allows.",
      action: null,
      check: null,
      filedBy: { creator: "agent", sessionId: ops.id },
      forTodos: [work.ref],
    });
    const first = await draftOnTrust(product.id, trust, ops.id, EDIT);
    const second = await draftOnTrust(product.id, other, ops.id, { oldString: "## Allowed", newString: "## Allowed on stg", replaceAll: false });
    const results = await Promise.all([
      settlePendingAmendment(first.id, "accepted", null),
      settlePendingAmendment(second.id, "accepted", null),
    ]);
    expect(results.every((r) => r?.outcome === "accepted")).toBe(true);
    expect((await getDoc(policy.id))!.content).toBe("## Allowed on stg\n\nOn stg: kubectl logs and get, and read the event log.\n");
  });

  /* AFK-1010: with no classifier to credit them, Accepts go into a running
     turn at once rather than waiting for its end (AFK-945). */
  it("tells Accepts answered while the ops manager is mid-turn into that turn at once", async () => {
    const { product, ops, work, trust } = await aProduct();
    const another = async (title: string) =>
      (await fileHold({
        productId: product.id,
        hold: "trust",
        title,
        body: "Say what the list allows.",
        action: null,
        check: null,
        filedBy: { creator: "agent", sessionId: ops.id },
        forTodos: [work.ref],
      })).hold;
    const second = await another("Name the section");
    const third = await another("Say it is stg");
    const a = await draftOnTrust(product.id, trust, ops.id, EDIT);
    const b = await draftOnTrust(product.id, second, ops.id, { oldString: "## Allowed", newString: "## Allowed on stg", replaceAll: false });
    const c = await draftOnTrust(product.id, third, ops.id, { oldString: "On stg:", newString: "On stg only:", replaceAll: false });

    await answerInInbox(product.id, a.id, "accepted", null);
    expect(await until(() => spawned.length === 1 && spawned[0].prompts.length === 1)).toBe(true);
    const [cli] = spawned;
    cli.push(initMessage("cli-ops"));
    const woken = (await liveRoles.liveOpsManager(product.id))!;
    expect(await until(() => woken.status === "running")).toBe(true);

    await answerInInbox(product.id, b.id, "accepted", null);
    expect(await until(() => cli.prompts.length === 2)).toBe(true);
    expect(cli.prompts[1]).toContain(`${second.ref} ("Name the section"): accepted`);
    expect(cli.prompts[1]).not.toContain(`${trust.ref} (`);
    await answerInInbox(product.id, c.id, "accepted", null);
    expect(await until(() => cli.prompts.length === 3)).toBe(true);
    expect(cli.prompts[2]).toContain(`${third.ref} ("Say it is stg"): accepted`);
    // Nothing else is woken.
    expect(spawned).toHaveLength(1);
    expect((await getAmendment(b.id))!.toldAt).not.toBeNull();
    expect((await getAmendment(c.id))!.toldAt).not.toBeNull();
  });

  it("tells an idle ops manager at once (AFK-945)", async () => {
    const { product, ops, work, trust } = await aProduct();
    const { hold: second } = await fileHold({
      productId: product.id,
      hold: "trust",
      title: "Name the section",
      body: "Say what the list allows.",
      action: null,
      check: null,
      filedBy: { creator: "agent", sessionId: ops.id },
      forTodos: [work.ref],
    });
    const a = await draftOnTrust(product.id, trust, ops.id, EDIT);
    const b = await draftOnTrust(product.id, second, ops.id, { oldString: "## Allowed", newString: "## Allowed on stg", replaceAll: false });
    await answerInInbox(product.id, a.id, "accepted", null);
    expect(await until(() => spawned.length === 1 && spawned[0].prompts.length === 1)).toBe(true);
    const [cli] = spawned;
    cli.push(initMessage("cli-ops"));
    cli.push(resultMessage());
    const woken = (await liveRoles.liveOpsManager(product.id))!;
    expect(await until(() => woken.status === "idle")).toBe(true);

    await answerInInbox(product.id, b.id, "accepted", null);
    expect(await until(() => cli.prompts.length === 2)).toBe(true);
    expect(cli.prompts[1]).toContain(`${second.ref} ("Name the section"): accepted`);
  });

  /* AFK-687: on every product, an unattended policy write is refused toward
     file_trust, so it holds nothing; a turn the user started keeps its card. */
  it("keeps the card only where the user is in the conversation, on every product", async () => {
    const { product, ops } = await aProduct();
    expect(await policyCardRefusal(ops.id, "edit")).toMatch(/file_trust/);
    expect(await policyCardRefusal(ops.id, "edit")).toMatch(/Inbox/);
    const away = presentIn(ops.id);
    expect(await policyCardRefusal(ops.id, "update")).toBeNull();
    away();

    await setProductRole(product.id, "product_manager", false);
    const other = await createSession("product", product.id, "Platform-like", "ops_manager");
    expect(await policyCardRefusal(other.id, "edit")).toMatch(/file_trust/);
  });
});

/* AFK-528, AFK-687: on a product that holds a sitting, a question a Do
   routes to a role never becomes a card on the Do's session for a user who
   is not in its conversation. What no role settles is a stored card in the
   Inbox, never a slide; the Do parks, and the user's answer revives it. */
describe("a Do's question on a sitting product", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  let n = 0;
  let spawned: ScriptedCli[];
  const realFactory = sessionManager.liveSession;
  const QUESTION = {
    question: "Seat the late table, or turn them away?",
    header: "Late table",
    options: [{ label: "Seat them", recommended: true }, { label: "Turn them away" }],
    kind: "product" as const,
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

  /**
   * A sitting product with a live product manager, an open deck, and a live
   * Do on a todo on Activity — `checked`, it is handed a store check before
   * anything is stored (AFK-1574).
   */
  async function aSittingDo() {
    const product = await createProduct(`A sitting product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const pmRow = await createSession("product", product.id, "Product manager", "product_manager");
    await setSessionCliId(pmRow.id, `cli-${pmRow.id}`);
    const pmCli = new ScriptedCli();
    const pm = new LiveSession(pmRow.id, async () => testSpec(), { query: pmCli.fn });
    live.set(pmRow.id, pm);
    await running(pmCli, pm);
    const deck = await createDeck(product.id);
    const todo = await createTodo(product.id, "Late arrivals", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const doRow = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(doRow.id, `cli-${doRow.id}`);
    const doCli = new ScriptedCli();
    const asker = new LiveSession(
      doRow.id,
      async () => ({
        ...testSpec(),
        holdsSitting: true,
        ...(await doRouteOf(doRow.id, todo)),
        ...storeHooks(doRow.id, todo),
        parkOnSitting: async () => await answerDelivery.parkOnSitting(doRow.id, todo.id),
      }),
      { query: doCli.fn },
    );
    live.set(doRow.id, asker);
    await running(doCli, asker);
    return { product, pmRow, pm, pmCli, deck, todo, doRow, doCli, asker };
  }

  /* AFK-665: what the role sends on comes back to the Do, which asks it
     again `for_user`; that re-ask is what reaches the deck. */
  it("gives what the role forwards back to the Do, whose for_user re-ask is a stored card in the Inbox, never a slide", async () => {
    const { product, pmRow, deck, todo, doRow, asker } = await aSittingDo();
    const call = asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
    await drain();
    expect(await until(() => asker.routedTo === pmRow.id)).toBe(true);
    await heldAnswers.answerFromOrigin(pmRow.id, todo.ref, [
      { question: QUESTION.question, forward: true, why: "the user's call: it is the venue's policy" },
    ]);
    const back = JSON.parse(await call);
    expect(back.sentOn).toEqual([
      { question: QUESTION.question, by: expect.any(String), role: "product manager", why: "the user's call: it is the venue's policy" },
    ]);
    expect(back.note).toMatch(/marked `for_user`/);
    expect(back.deferred).toBeUndefined();
    expect(await openDeferredQuestionsFor(todo.id)).toEqual([]);
    expect(asker.grillState).toBeNull();
    expect(await payloads(doRow.id, "questions_sent_back")).toEqual([
      { questions: [{ question: QUESTION.question, by: expect.any(String), role: "product manager", why: "the user's call: it is the venue's policy" }] },
    ]);

    // Asked again verbatim, the forward's why still rides with it.
    const result = JSON.parse(
      await askStoring(asker, { questions: [{ ...QUESTION, for_user: true }], remaining_estimate: 0 }),
    );
    expect(result.deferred).toEqual([QUESTION.question]);
    expect(result.note).toMatch(/wait_for\(\{ sitting: true \}\)/);
    expect(result.note).toMatch(/user.s Inbox as a stored card/);
    expect((await listSessionEvents(doRow.id)).some((e) => e.type === "permission_request")).toBe(false);
    expect(asker.grillState).toBeNull();
    expect(await payloads(doRow.id, "questions_deferred")).toEqual([{ questions: [QUESTION.question], card: true }]);

    const [q] = await openDeferredQuestionsFor(todo.id);
    expect(q).toMatchObject({
      sessionId: doRow.id,
      header: "Late table",
      forwardedBy: "the product manager",
      why: "the user's call: it is the venue's policy",
    });
    expect((await storedCardsForSession(doRow.id)).map((c) => c.id)).toEqual([q.id]);
    expect(await listSlidesForDeckForTest(deck.id)).toEqual([]);
    expect(q.handedAt).toBeNull();
  });

  /* AFK-1574: a batch about to be stored is handed back once, with what it
     would meet in the Inbox, and stored only when it comes back unchanged. */
  it("hands a batch back to check before storing it, and stores it when it is sent again unchanged", async () => {
    const { pmRow, todo, doRow, asker } = await aSittingDo();
    const named = { ...QUESTION, question: `${QUESTION.question} (${todo.ref} is where it was raised)` };
    const call = asker.askQuestions({ questions: [named], remaining_estimate: 0 });
    await drain();
    expect(await until(() => asker.routedTo === pmRow.id)).toBe(true);
    await heldAnswers.answerFromOrigin(pmRow.id, todo.ref, [{ question: named.question, forward: true, why: "not mine" }]);
    expect(JSON.parse(await call).sentOn).toHaveLength(1);

    const mine = { ...named, for_user: true };
    const checked = JSON.parse(await asker.askQuestions({ questions: [mine], remaining_estimate: 0 }));
    expect(checked.notStoredYet).toEqual([named.question]);
    expect(checked.deferred).toBeUndefined();
    expect(checked.openAsks).toEqual([]);
    expect(checked.waitingInInbox).toEqual([]);
    expect(checked.namedTodos).toEqual([{ ref: todo.ref, title: "Late arrivals", state: "open", outcome: null }]);
    expect(checked.note).toMatch(/nothing has been stored yet/);
    expect(await openDeferredQuestionsFor(todo.id)).toEqual([]);
    expect(asker.grillState).toBeNull();
    expect(await payloads(doRow.id, "questions_store_checked")).toEqual([{ questions: [named.question] }]);

    // Reworded, it is a new batch, and checked once more.
    const reworded = { ...mine, question: `${mine.question}?` };
    expect(JSON.parse(await asker.askQuestions({ questions: [reworded], remaining_estimate: 0 })).notStoredYet).toEqual([reworded.question]);

    // Sent again unchanged, it is stored.
    const stored = JSON.parse(await asker.askQuestions({ questions: [reworded], remaining_estimate: 0 }));
    expect(stored.deferred).toEqual([reworded.question]);
    expect((await openDeferredQuestionsFor(todo.id)).map((q) => q.question)).toEqual([reworded.question]);

    // And the next batch is checked against it, as the asker's own.
    const next = { ...mine, question: "Hold a table for walk-ins?" };
    const again = JSON.parse(await asker.askQuestions({ questions: [next], remaining_estimate: 0 }));
    expect(again.waitingInInbox).toEqual([
      { header: "Late table", question: reworded.question, asker: todo.ref, yours: true },
    ]);
  });

  it("delivers the Inbox's answer to the live Do, in the stored card's words", async () => {
    const { pmRow, todo, doCli, asker } = await aSittingDo();
    const call = asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
    await drain();
    expect(await until(() => asker.routedTo === pmRow.id)).toBe(true);
    await heldAnswers.answerFromOrigin(pmRow.id, todo.ref, [{ question: QUESTION.question, forward: true, why: "not mine" }]);
    expect(JSON.parse(await call).sentOn).toHaveLength(1);
    await askStoring(asker, { questions: [{ ...QUESTION, for_user: true }], remaining_estimate: 0 });
    const [q] = await openDeferredQuestionsFor(todo.id);

    // AFK-685's route: the card's own options, then the delivery.
    expect(await answerStoredCard(q.id, ["Neither"], null)).toBeNull();
    expect(await answerStoredCard(q.id, ["Seat them", "Turn them away"], null)).toBeNull();
    expect(await answerStoredCard(q.id, ["Turn them away"], "after ten only")).toMatchObject({ labels: ["Turn them away"] });
    expect(await answerDelivery.deliverSittingAnswers(todo.id)).toBe(true);
    // Told into the turn that asked, at once (AFK-1010).
    expect(await until(async () => (await getDeferredQuestion(q.id))!.toldAt !== null)).toBe(true);
    // In the stored card's shape (AFK-578).
    expect(
      await until(() =>
        doCli.prompts.some(
          (p) =>
            p.includes(`The user answered on its card what you put to them on ${todo.ref}:`) &&
            p.includes('user picked "Turn them away"; user typed: "after ten only"'),
        ),
      ),
    ).toBe(true);
  });

  /* AFK-886: an answer on the Do's own page is the user's act in it, where
     it is delivered at once; one that waits for the sweep is a card's. */
  it("makes the live Do's turn the user's when its card is answered on its own page, and its next card holds live", async () => {
    const { todo, doRow, doCli } = await aSittingDo();
    expect(await sessionStoredCards.storeQuestions(doRow.id, todo.id, [QUESTION], [])).toEqual([QUESTION.question]);
    expect(livePresence.userPresent(doRow.id)).toBe(false);
    const [q] = await openDeferredQuestionsFor(todo.id);
    expect(await answerStoredCard(q.id, ["Seat them"], null)).not.toBeNull();
    expect(await answerDelivery.deliverSittingAnswers(todo.id, true)).toBe(true);
    expect(
      await until(() =>
        doCli.prompts.some((p) => p.includes(`The user answered here, on this session's own page, what you put to them on ${todo.ref}:`)),
      ),
    ).toBe(true);
    expect(livePresence.userPresent(doRow.id)).toBe(true);
    expect(await payloads(doRow.id, "sitting_answered")).toMatchObject([{ card: true, here: true }]);
    expect(await sessionStoredCards.storeQuestions(doRow.id, todo.id, [NEXT], [])).toBeNull();
  });

  it("leaves the live Do's turn the platform's when its card is answered in the Inbox", async () => {
    const { todo, doRow, doCli } = await aSittingDo();
    await sessionStoredCards.storeQuestions(doRow.id, todo.id, [QUESTION], []);
    const [q] = await openDeferredQuestionsFor(todo.id);
    expect(await answerStoredCard(q.id, ["Seat them"], null)).not.toBeNull();
    expect(await answerDelivery.deliverSittingAnswers(todo.id)).toBe(true);
    expect(
      await until(() => doCli.prompts.some((p) => p.includes(`The user answered on its card what you put to them on ${todo.ref}:`))),
    ).toBe(true);
    expect(livePresence.userPresent(doRow.id)).toBe(false);
    expect(await payloads(doRow.id, "sitting_answered")).toEqual([expect.not.objectContaining({ here: true })]);
  });

  /* AFK-1137: a yes given in the second a parking Do is idle — its turn
     over, its process not yet gone — is held for its end, never pushed into
     a stream that is closing; the sweep's revive opens with it. */
  it("holds an Inbox answer that lands as a parking Do ends, and makes it due for the revive", async () => {
    const { todo, doRow, doCli, asker } = await aSittingDo();
    await sessionStoredCards.storeQuestions(doRow.id, todo.id, [QUESTION], []);
    const [q] = await openDeferredQuestionsFor(todo.id);
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "card" }, why: "your answer to: Late arrivals" });
    doCli.push(resultMessage());
    expect(await until(() => asker.status === "idle")).toBe(true);
    // Parked as its turn ended: the input closes, the process is still going.
    asker.endAfterTurn();
    expect(await until(() => doCli.promptStreamEnded)).toBe(true);
    expect(asker.status).toBe("idle");

    expect(await answerStoredCard(q.id, ["Seat them"], null)).not.toBeNull();
    expect(await answerDelivery.deliverSittingAnswers(todo.id)).toBe(true);
    expect((await getDeferredQuestion(q.id))!.toldAt).toBeNull();

    doCli.close();
    expect(await until(async () => (await getTodo(todo.id))!.waitMetAt !== null)).toBe(true);
    expect(doCli.prompts.some((p) => p.includes("The user answered on its card"))).toBe(false);
    expect(await untoldDeferredAnswersFor(todo.id)).toHaveLength(1);

    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    expect(
      await until(() =>
        spawned.some((c) => c.prompts.some((p) => p.includes(`The user answered on its card what you put to them on ${todo.ref}:`))),
      ),
    ).toBe(true);
  });

  /* AFK-2018: the platform's word to a Do that is parking (a role's answer,
     a settled guardrail hold) went into the stream `endAfterTurn` had closed
     and read as told. Through the door it is held for the Do's end, saved
     for the revive, and heard there. */
  it("holds the platform's word to a Do that is parking, and the revive hears it", async () => {
    const { todo, doCli, asker } = await aSittingDo();
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "card" }, why: "your answer to: Late arrivals" });
    doCli.push(resultMessage());
    expect(await until(() => asker.status === "idle")).toBe(true);
    asker.endAfterTurn();
    expect(await until(() => doCli.promptStreamEnded)).toBe(true);
    expect(asker.status).toBe("idle");

    const word = "Your guardrail change was approved, so land it again.";
    expect(await sessionTells.tellDoOnTodo(todo.id, platformText(word), { type: "guardrail_settled", payload: {} })).toBe(true);
    expect(doCli.prompts.some((p) => p.includes(word))).toBe(false);
    expect(await eventTypes(asker.id)).not.toContain("guardrail_settled");

    doCli.close();
    expect(await until(async () => (await getTodo(todo.id))!.waitMetAt !== null)).toBe(true);
    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes(word))))).toBe(true);
  });

  /* AFK-2018: a role finishing holds a word told it, and once it has gone
     the door wakes the role with it. */
  it("holds a word for a role that is finishing, and wakes the role with it once it has gone", async () => {
    const { product, pm, pmCli } = await aSittingDo();
    pmCli.push(resultMessage());
    expect(await until(() => pm.status === "idle")).toBe(true);
    pm.endAfterTurn();
    expect(await until(() => pmCli.promptStreamEnded)).toBe(true);

    const word = "A release Verify failed its range.";
    const settled: string[] = [];
    const told = await roleWakes.tell(
      { roleOf: { productId: product.id, job: "product_manager" } },
      async (live) => ({ message: platformText(word), event: { type: "range_review_failed", payload: { to: live?.id ?? null } } }),
      { ifAway: "wake", wake: { label: "Told", attended: false }, settled: async (r) => void settled.push(Object.keys(r)[0]) },
    );
    expect("held" in told).toBe(true);
    expect(pmCli.prompts.some((p) => p.includes(word))).toBe(false);

    const before = spawned.length;
    pmCli.close();
    expect(await until(() => spawned.length > before && spawned.at(-1)!.prompts.some((p) => p.includes(word)))).toBe(true);
    expect(settled).toEqual(["woke"]);
  });

  /* AFK-2018, the Verify's F1: words held under different keys for one
     finishing role all run at its end, and only the first wakes it; the
     rest reach the session that wake brings up rather than being refused. */
  it("brings every word held for a finishing role to the one session woken once it has gone", async () => {
    const { product, pm, pmCli } = await aSittingDo();
    pmCli.push(resultMessage());
    expect(await until(() => pm.status === "idle")).toBe(true);
    pm.endAfterTurn();
    expect(await until(() => pmCli.promptStreamEnded)).toBe(true);

    const settled: string[] = [];
    const tellOf = (word: string, key: string) =>
      roleWakes.tell(
        { roleOf: { productId: product.id, job: "product_manager" } },
        async () => ({ message: platformText(word), event: { type: key, payload: {} } }),
        { key, ifAway: "wake", wake: { label: "Told", attended: false }, settled: async (r) => void settled.push(Object.keys(r)[0]) },
      );
    expect("held" in (await tellOf("First word.", "first"))).toBe(true);
    expect("held" in (await tellOf("Second word.", "second"))).toBe(true);

    const before = spawned.length;
    pmCli.close();
    expect(await until(() => settled.length === 2, 10_000)).toBe(true);
    expect(settled.sort()).toEqual(["told", "woke"]);
    expect(spawned.length).toBe(before + 1);
    const woken = spawned.at(-1)!;
    expect(await until(() => ["First word.", "Second word."].every((w) => woken.prompts.some((p) => p.includes(w))))).toBe(true);
  });

  /* AFK-2070: a send-back held for a finishing ops manager whose wake is
     then refused (the kill switch engaged) is kept, and the next tick of
     the owed words sweep wakes the role with it. */
  it("keeps a send-back held for a finishing ops manager whose wake is refused paused, and the next tick delivers it", async () => {
    const { product } = await aSittingDo();
    await setProductRole(product.id, "ops_manager", true);
    const opsRow = await createSession("product", product.id, "Ops manager", "ops_manager");
    await setSessionCliId(opsRow.id, `cli-${opsRow.id}`);
    const opsCli = new ScriptedCli();
    const ops = new LiveSession(opsRow.id, async () => testSpec(), { query: opsCli.fn });
    live.set(opsRow.id, ops);
    await running(opsCli, ops);
    const { hold: ask } = await fileHold({
      productId: product.id,
      hold: "ask",
      title: "Take a test tap",
      body: "The till's card reader needs a real tap.",
      action: null,
      steps: [{ text: "Tap the test card" }],
      check: null,
      working: { wall: "physical", platform: "The spare iPhone", why: "a hand on the device", tried: "no route reaches a hand" },
      filedBy: { creator: "agent", sessionId: opsRow.id },
      forTodos: [],
    });
    opsCli.push(resultMessage());
    expect(await until(() => ops.status === "idle")).toBe(true);
    ops.endAfterTurn();
    expect(await until(() => opsCli.promptStreamEnded)).toBe(true);

    const reason = "The spare iPhone is not in the drawer";
    expect((await sendBack(ask.ref, reason)).opsTold).toBe("message");
    expect(opsCli.prompts.some((p) => p.includes(reason))).toBe(false);

    const refused = vi.spyOn(roleWakes, "wakeRole").mockResolvedValueOnce({ ok: false, reason: "paused" });
    const before = spawned.length;
    try {
      opsCli.close();
      expect(await until(() => refused.mock.calls.length === 1)).toBe(true);
      // Put back unclaimed, for the sweep, rather than only logged.
      const far = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      expect(await until(async () => (await roleWordsDue(far, far)).some((w) => w.productId === product.id && w.toldAt === null))).toBe(true);
      expect(spawned.length).toBe(before);
    } finally {
      refused.mockRestore();
    }

    expect(await sweepRoleWords(Date.now() + ROLE_WORDS_SETTLE_MS + 1)).toBeGreaterThanOrEqual(1);
    expect(await until(() => spawned.length > before && spawned.at(-1)!.prompts.some((p) => p.includes(reason)))).toBe(true);
    const far = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    expect((await roleWordsDue(far, far)).some((w) => w.productId === product.id)).toBe(false);
  });

  /* AFK-2030: a restarted server's live map lacks every runner it spared
     until that runner's hello, so a role live in one read as away, and a
     clock's wake started a second session of it, which then took a Do's
     routed question from the first. A wake in that window is refused
     `adopting`; once the runner is adopted it is refused as live, and once
     the grace is out with no hello the wake starts. */
  it("refuses a role wake while a spared runner may hold the role, and starts one once the grace is out (AFK-2030)", async () => {
    const { product, pm, pmCli } = await aSittingDo();
    // A turn that says something: one that said nothing rests stalled, which a wake replaces (AFK-9176).
    pmCli.push({ type: "assistant", session_id: "cli-1", message: { role: "assistant", content: [{ type: "text", text: "Read it." }] } } as unknown as SDKMessage);
    pmCli.push(resultMessage());
    expect(await until(() => pm.status === "idle")).toBe(true);
    const owner = { altitude: "product" as const, id: product.id };
    const wake = () => roleWakes.wakeRole(owner, "product_manager", { label: "Scheduled", task: platformText("Read the board."), attended: false, scheduled: true });
    const before = spawned.length;
    // The restart: the runner outlived the server, which spared it at boot.
    live.delete(pm.id);
    spareForAdoption([pm.id]);
    routeHeard();
    try {
      expect(await wake()).toEqual({ ok: false, reason: "adopting" });
      expect(spawned.length).toBe(before);
      // Its hello: adopted, and so live.
      live.set(pm.id, pm);
      expect(await wake()).toMatchObject({ ok: false, reason: "already-live" });
      expect(spawned.length).toBe(before);
      // No hello inside the grace: the wake starts.
      live.delete(pm.id);
      spareForAdoption([pm.id], Date.now() - 31_000);
      routeHeard(Date.now() - 31_000);
      const woke = await wake();
      expect(woke.ok).toBe(true);
      expect(spawned.length).toBe(before + 1);
    } finally {
      spareForAdoption([]);
      live.set(pm.id, pm);
    }
  });

  /* AFK-2030, 24 Oct: a reading's word to a role in that window woke a
     second session, which took the Do's routed question from the first.
     The words wait out adoption and reach the adopted session; they stay
     saved until then; and the question stays with it. */
  it("tells the role adopted after a restart rather than waking another, and its routed question stays with it (AFK-2030)", async () => {
    const { product, pm, pmCli, pmRow, todo, asker } = await aSittingDo();
    const call = asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
    await drain();
    expect(await until(() => asker.routedTo === pmRow.id)).toBe(true);
    pmCli.push(resultMessage());
    expect(await until(() => pm.status === "idle")).toBe(true);

    const before = spawned.length;
    live.delete(pm.id);
    spareForAdoption([pm.id]);
    routeHeard();
    const word = "Landing speed read slow this hour.";
    const far = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const owed = async () => (await roleWordsDue(far, far)).filter((w) => w.productId === product.id);
    try {
      const told = tellRole(
        { productId: product.id, job: "product_manager" },
        "landing-speed:adoption",
        { message: platformText(word), event: { type: "likelihood_amendment", payload: {} } },
        { wakeLabel: "Landing speed" },
      );
      await new Promise((r) => setTimeout(r, 600));
      // Inside the window: nobody woken, and the words still owed.
      expect(spawned.length).toBe(before);
      expect(await owed()).toHaveLength(1);
      live.set(pm.id, pm);
      expect(((await told) as { told?: LiveSession }).told).toBe(pm);
    } finally {
      spareForAdoption([]);
      live.set(pm.id, pm);
    }
    expect(spawned.length).toBe(before);
    expect(await until(() => pmCli.prompts.some((p) => p.includes(word)))).toBe(true);
    expect(await owed()).toEqual([]);
    expect((await listSessionsFor("product", product.id)).filter((s) => s.job === "product_manager").map((s) => s.id)).toEqual([pmRow.id]);

    expect(asker.routedTo).toBe(pmRow.id);
    await heldAnswers.answerFromOrigin(pmRow.id, todo.ref, [{ question: QUESTION.question, labels: ["Seat them"], why: "w" }]);
    expect(JSON.parse(await call).answers).toEqual([expect.objectContaining({ question: QUESTION.question, answer: "Seat them" })]);
  });

  /* AFK-2106: the route check speaks through the door. A live owner is told
     at once and stamped, and nobody is woken for that row once it ends; an
     owner finishing hears at its end, as one fresh session woken once with
     every row, however many checks came while it finished. */
  describe("the route check through the door", () => {
    async function anOpsManager() {
      const product = await createProduct(`A route product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      await setProductRole(product.id, "ops_manager", true);
      const opsRow = await createSession("product", product.id, "Ops manager", "ops_manager");
      await setSessionCliId(opsRow.id, `cli-${opsRow.id}`);
      const opsCli = new ScriptedCli();
      const ops = new LiveSession(opsRow.id, async () => testSpec(), { query: opsCli.fn });
      live.set(opsRow.id, ops);
      await running(opsCli, ops);
      return { product, ops, opsCli };
    }

    /** The check's world on the store, its readings `routes` each over Q1's target under an install of this test's own. */
    function routeWorld(productId: string, version: string, routes: string[]): RouteCheckWorld {
      const timed = 40;
      const histogram = new Array<number>(BUCKETS).fill(0);
      histogram[bucketOf(1800)] = timed;
      const readings: RouteReading[] = routes.map((route) => ({
        version, method: "GET", route, hour: "2026-10-22T10:00:00.000Z", warm: false,
        requests: timed, errors: 0, timed, counted: 0, statements: 0, statementsMax: 0, bytes: 0, bytesMax: 0, histogram,
      }));
      const mine = async () => (await openRouteFlags()).filter((f) => f.version === version);
      return {
        version: () => version,
        started: () => "2026-10-22T00:00:00.000Z",
        routeInstalls: async () => [{ version, first: "2026-10-22T00:00:00.000Z", last: "2026-10-22T10:00:00.000Z" }],
        routeReadingsOf: async () => readings,
        routeReadingsBetween: async (from, to) => readings.filter((r) => r.hour >= from && r.hour < to),
        doorReadingsSince: async () => [],
        openRouteFlags: mine,
        noteRouteFlag,
        routeHolds: async () => [],
        liftRouteHold: async () => false,
        carries: async () => false,
        carryRouteFlag,
        clearRouteFlags,
        claimRouteFlags,
        unclaimRouteFlags,
        pruneRouteReadings: async () => {},
        afkProduct: async () => (await getProduct(productId))!,
        qualityTargets: async () => ({ ok: false, why: "the product has no Quality register" }),
        tell: findingTell(roleWakes, "route"),
      };
    }
    const at = new Date("2026-10-22T10:01:00.000Z");

    it("tells a live owner at once and stamps the row, and wakes nobody for it once that session ends", async () => {
      const { product, ops, opsCli } = await anOpsManager();
      const version = `route-live-${n}`;
      const w = routeWorld(product.id, version, ["/api/releases"]);
      expect(await checkRoutes(w, at)).toEqual({ standing: 1, reached: 1 });
      expect(await until(() => opsCli.prompts.some((p) => p.includes("GET /api/releases (Q1): over its target")))).toBe(true);
      expect(await w.openRouteFlags()).toEqual([expect.objectContaining({ route: "/api/releases", wokenRole: "ops_manager" })]);

      opsCli.push(resultMessage());
      expect(await until(() => ops.status === "idle")).toBe(true);
      const before = spawned.length;
      ops.endAfterTurn();
      opsCli.close();
      expect(await until(() => !live.has(ops.id) || ops.status !== "idle")).toBe(true);
      expect(await checkRoutes(w, at)).toEqual({ standing: 1, reached: 0 });
      expect(spawned.length).toBe(before);
    });

    it("holds the rows for a finishing owner, and its end wakes one fresh session naming every row, stamped once", async () => {
      const { product, ops, opsCli } = await anOpsManager();
      opsCli.push(resultMessage());
      expect(await until(() => ops.status === "idle")).toBe(true);
      ops.endAfterTurn();
      expect(await until(() => opsCli.promptStreamEnded)).toBe(true);

      const version = `route-finishing-${n}`;
      const routes = ["/api/overview", "/api/status", "/api/releases"];
      expect(await checkRoutes(routeWorld(product.id, version, routes.slice(0, 2)), at)).toEqual({ standing: 2, reached: 0 });
      // A check while it finishes keeps the one held run, and adds its row.
      const w = routeWorld(product.id, version, routes);
      expect(await checkRoutes(w, at)).toEqual({ standing: 3, reached: 0 });
      expect((await w.openRouteFlags()).every((f) => f.wokenAt === null)).toBe(true);

      const before = spawned.length;
      opsCli.close();
      expect(await until(async () => (await w.openRouteFlags()).every((f) => f.wokenRole === "ops_manager"), 10_000)).toBe(true);
      expect(await until(() => spawned.length === before + 1 && routes.every((r) => spawned.at(-1)!.prompts.some((p) => p.includes(`GET ${r} (Q1)`))))).toBe(true);
      expect(await checkRoutes(w, at)).toEqual({ standing: 3, reached: 0 });
      expect(spawned.length).toBe(before + 1);
    });
  });

  /* AFK-2459: on the integration tier nothing starts a session by itself. A
     wake a clock's tick makes is recorded, and its caller stamps it as for a
     session, so the next tick tries nothing again; a person's or a Do's act,
     a clock that only carries one forward, and a tier with waking switched on
     (AFK_TIER_WAKES=1) still start one. */
  describe("the tier's clocks start no role session by themselves", () => {
    // A counter of its own, so the block's names never shift the sitting products' (`n`).
    let k = 0;
    const env = { tier: process.env.AFK_TIER, wakes: process.env.AFK_TIER_WAKES };
    beforeEach(() => {
      process.env.AFK_TIER = "1";
      delete process.env.AFK_TIER_WAKES;
    });
    afterEach(() => {
      if (env.tier === undefined) delete process.env.AFK_TIER;
      else process.env.AFK_TIER = env.tier;
      if (env.wakes === undefined) delete process.env.AFK_TIER_WAKES;
      else process.env.AFK_TIER_WAKES = env.wakes;
    });

    /** `fn` run as one tick of a clock of this test's own, as a sweep's tick runs. */
    async function onClock<T>(fn: () => Promise<T>, opts: { carriesActs?: boolean } = {}): Promise<T> {
      return await new Promise<T>((resolve, reject) => {
        const handle = startClock({
          name: `AFK-2459 clock ${++k}`,
          everyMs: 3_600_000,
          first: "now",
          carriesActs: opts.carriesActs,
          tick: async () => {
            try {
              resolve(await fn());
            } catch (e) {
              reject(e);
            } finally {
              handle.stop();
            }
          },
        });
      });
    }

    async function aStandIn() {
      const product = await createProduct(`A tier stand-in ${++k}`, { clientId: PERSONAL_CLIENT_ID });
      await setProductRole(product.id, "tech_lead", true);
      return (await getProduct(product.id))!;
    }

    function stallWorld(product: Product): StallCheckWorld {
      const spells: StallSpell[] = [{
        holder: "none", since: "2026-10-24T17:00:00.000Z", lastAt: "2026-10-24T17:00:05.000Z", lastMs: 6_000, longestMs: 6_000,
        stalls: 1, version: "tier-abc", role: "", wokenRole: null, wokenAt: null,
      }];
      return {
        untoldStallSpells: async () => spells.filter((s) => s.wokenAt === null),
        claimStallSpells: async (holders, role, at) => spells.filter((s) => s.wokenAt === null && holders.includes(s.holder)).map((s) => Object.assign(s, { wokenRole: role, wokenAt: at })),
        unclaimStallSpells: async (holders, _role, at) => {
          for (const s of spells) if (holders.includes(s.holder) && s.wokenAt === at) Object.assign(s, { wokenRole: null, wokenAt: null });
        },
        pruneStallReadings: async () => {},
        afkProduct: async () => product,
        tell: findingTell(roleWakes, "stall"),
      };
    }

    function a11yWorld(product: Product): A11yCheckWorld & { checks: A11yCheck[] } {
      const finding: A11yFinding = { rule: "color-contrast", impact: "serious", help: "Contrast", page: "/", width: 390, nodes: 1, sample: [] };
      const read = (version: string, checkedAt: string, findings: A11yFinding[]): A11yCheck =>
        ({ version, checkedAt, outcome: "read", detail: null, findings, unsettled: [], undrawn: [], left: [], wokenRole: null, wokenAt: null, tries: 1 });
      const checks = [read("tier-old", "2026-10-24T16:00:00.000Z", []), read("tier-new", "2026-10-24T17:00:00.000Z", [finding])];
      return {
        checks,
        version: () => "tier-new",
        warm: () => true,
        browser: () => null,
        origin: () => "http://127.0.0.1:9",
        readPages: async () => ({ findings: [], unsettled: [], undrawn: [], left: [], failed: [] }),
        a11yCheckOf: async (version) => checks.find((c) => c.version === version) ?? null,
        latestA11yChecks: async () => [...checks].reverse(),
        recordA11yCheck: async () => {},
        claimA11yCheck: async (version, role, at) => {
          const c = checks.find((c) => c.version === version && c.wokenAt === null);
          if (c) Object.assign(c, { wokenRole: role, wokenAt: at });
          return !!c;
        },
        unclaimA11yCheck: async (version, role, at) => {
          const c = checks.find((c) => c.version === version && c.wokenRole === role && c.wokenAt === at);
          if (c) Object.assign(c, { wokenRole: null, wokenAt: null });
        },
        pruneA11yChecks: async () => {},
        afkProduct: async () => product,
        thingsOf: async () => ({ client: null, todo: null, session: null, design: null, designBoard: null, landing: null, doc: null, epic: null, card: null, attached: null, attachedTo: null, journey: null, exploration: null, kept: null, keptBy: null, unmanaged: null, team: null, inbox: {} }),
        tell: findingTell(roleWakes, "a11y"),
        words: a11yWords,
      };
    }

    function routeCheckWorld(product: Product, version: string): RouteCheckWorld {
      const histogram = new Array<number>(BUCKETS).fill(0);
      histogram[bucketOf(1800)] = 40;
      const readings: RouteReading[] = [{
        version, method: "GET", route: "/api/releases", hour: "2026-10-24T17:00:00.000Z", warm: false,
        requests: 40, errors: 0, timed: 40, counted: 0, statements: 0, statementsMax: 0, bytes: 0, bytesMax: 0, histogram,
      }];
      return {
        version: () => version,
        started: () => "2026-10-24T16:00:00.000Z",
        routeInstalls: async () => [{ version, first: "2026-10-24T16:00:00.000Z", last: "2026-10-24T17:00:00.000Z" }],
        routeReadingsOf: async () => readings,
        routeReadingsBetween: async (from, to) => readings.filter((r) => r.hour >= from && r.hour < to),
        doorReadingsSince: async () => [],
        openRouteFlags: async () => (await openRouteFlags()).filter((f) => f.version === version),
        noteRouteFlag,
        routeHolds: async () => [],
        liftRouteHold: async () => false,
        carries: async () => false,
        carryRouteFlag,
        clearRouteFlags,
        claimRouteFlags,
        unclaimRouteFlags,
        pruneRouteReadings: async () => {},
        afkProduct: async () => product,
        qualityTargets: async () => ({ ok: false, why: "the product has no Quality register" }),
        tell: findingTell(roleWakes, "route"),
      };
    }

    function boardWorld(product: Product): BoardSizeWorld & { flags: BoardFlag[] } {
      const flags: BoardFlag[] = [];
      const key = (f: Pick<BoardFlag, "count" | "real">) => `${f.count} ${f.real}`;
      return {
        flags,
        counts: async () => ({ openTodos: 10 }),
        openBoardFlags: async () => flags.filter((f) => f.clearedAt === null),
        noteBoardFlag: async (f, at) => {
          const had = flags.find((g) => key(g) === key(f));
          if (had) Object.assign(had, { held: f.held, seenAt: at, clearedAt: null });
          else flags.push({ ...f, since: at, seenAt: at, clearedAt: null, wokenRole: null, wokenAt: null });
        },
        clearBoardFlags: async (fs, at) => {
          for (const f of fs) {
            const had = flags.find((g) => key(g) === key(f));
            if (had) had.clearedAt = at;
          }
        },
        ...boardClaims(flags),
        afkProduct: async () => product,
        tell: findingTell(roleWakes, "board"),
      };
    }

    const at = new Date("2026-10-24T17:05:00.000Z");
    const real = { openTodos: 5 };

    it("records the stall check's, the accessibility check's, the route check's and the board-size reading's wakes once, starting nothing", async () => {
      const product = await aStandIn();
      const logged = vi.spyOn(log, "info");
      const before = spawned.length;

      const stalls = stallWorld(product);
      expect(await onClock(() => checkStalls(stalls, at))).toEqual({ reached: 1 });
      expect(await onClock(() => checkStalls(stalls, at))).toEqual({ reached: 0 });

      const a11y = a11yWorld(product);
      expect(await onClock(() => checkAccessibility(a11y, at))).toEqual({ read: false, woken: true });
      expect(a11y.checks[1]).toMatchObject({ wokenRole: "tech_lead" });
      expect(await onClock(() => checkAccessibility(a11y, at))).toEqual({ read: false, woken: false });

      const routes = routeCheckWorld(product, `tier-route-${n}`);
      expect(await onClock(() => checkRoutes(routes, at))).toEqual({ standing: 1, reached: 1 });
      expect(await routes.openRouteFlags()).toEqual([expect.objectContaining({ route: "/api/releases", wokenRole: "tech_lead" })]);
      expect(await onClock(() => checkRoutes(routes, at))).toEqual({ standing: 1, reached: 0 });

      const board = boardWorld(product);
      expect(await onClock(() => checkBoardSize(board, at, real))).toEqual({ outgrown: 1, told: 1 });
      expect(board.flags).toEqual([expect.objectContaining({ count: "openTodos", wokenRole: "tech_lead", clearedAt: null })]);
      expect(await onClock(() => checkBoardSize(board, at, real))).toEqual({ outgrown: 1, told: 0 });

      expect(spawned.length).toBe(before);
      expect(await listSessionsFor("product", product.id)).toEqual([]);
      const said = logged.mock.calls.map((c) => String(c[1])).filter((l) => l.includes("the tier starts no session by itself") && l.includes(product.name));
      expect(said).toHaveLength(4);
      expect(said[0]).toContain("Stall wake would have started");
      expect(said[1]).toContain("Accessibility wake would have started");
      expect(said[2]).toContain("Route wake would have started");
      expect(said[3]).toContain("Board size wake would have started");
      logged.mockRestore();
    });

    it("records a held word's wake at the owner's turn end as its clock's, starting nothing", async () => {
      const product = await aStandIn();
      const row = await createSession("product", product.id, "Tech lead", "tech_lead");
      await setSessionCliId(row.id, `cli-${row.id}`);
      const cli = new ScriptedCli();
      const lead = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
      live.set(row.id, lead);
      await running(cli, lead);
      cli.push(resultMessage());
      expect(await until(() => lead.status === "idle")).toBe(true);
      lead.endAfterTurn();
      expect(await until(() => cli.promptStreamEnded)).toBe(true);

      const stalls = stallWorld(product);
      expect(await onClock(() => checkStalls(stalls, at))).toEqual({ reached: 0 });
      const before = spawned.length;
      cli.close();
      expect(await until(async () => (await stalls.untoldStallSpells()).length === 0, 10_000)).toBe(true);
      expect(spawned.length).toBe(before);
    });

    it("still starts a person's wake, and one from a clock that only carries a person's or a Do's act forward", async () => {
      const product = await aStandIn();
      const owner = { altitude: "product" as const, id: product.id };
      const task = platformText("Use the afk:design skill.");
      const person = await roleWakes.wakeRole(owner, "tech_lead", { label: "Run now", task, attended: true });
      expect(person).toMatchObject({ ok: true, sessionId: expect.any(String) });
      await liveSessions.get((person as { sessionId: string }).sessionId)?.endByHand();
      expect(await until(() => liveSessions.listLive().every((s) => s.id !== (person as { sessionId: string }).sessionId || !isLiveStatus(s.status)))).toBe(true);

      const carried = await onClock(() => roleWakes.wakeRole(owner, "tech_lead", { label: "Owed words", task, attended: false }), { carriesActs: true });
      expect(carried).toMatchObject({ ok: true, sessionId: expect.any(String) });
      await liveSessions.get((carried as { sessionId: string }).sessionId)?.endByHand();
    });

    it("revives no filer for a work review a clock found, and stamps it as reached", async () => {
      const product = await createProduct(`A tier review ${++k}`, { clientId: PERSONAL_CLIENT_ID });
      const originRow = await createSession("product", product.id, "An exploration");
      await setSessionCliId(originRow.id, `cli-${originRow.id}`);
      for (const title of ["one", "two"]) {
        const t = await createTodo(product.id, title, { creator: "agent", sessionId: originRow.id });
        await setTodoState(BY_PLATFORM, t.id, "closed");
      }
      const before = spawned.length;
      expect(await onClock(() => filerReach.reviewWork({ sessionId: originRow.id }))).toBe(true);
      expect(spawned.length).toBe(before);
      expect(live.has(originRow.id)).toBe(false);
    });

    it("asks for a todo's first readiness check from inside another clock's tick, and keeps its retry quiet", async () => {
      const product = await createProduct(`A tier fixture ${++k}`, { clientId: PERSONAL_CLIENT_ID });
      await setProductRole(product.id, "product_manager", true);
      await setProductRole(product.id, "ops_manager", true);
      const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", "On stg: logs and get.");
      await setDocAccepted(policy.id, true);
      const work = await createTodo(product.id, "Placed by a person", BY_HUMAN);
      await queue([work.id]);
      await askReadiness([work.id]);
      const before = spawned.length;
      const t0 = Date.now();
      // As the park sweep's tick runs the ready sweep's.
      expect(await onClock(() => askForReadiness(t0))).toContain(product.id);
      expect(await until(() => spawned.length === before + 1)).toBe(true);
      const [ops] = (await listSessionsFor("product", product.id)).filter((s) => s.job === "ops_manager");
      await liveSessions.get(ops.id)?.endByHand();
      expect(await until(() => !liveSessions.listLive().some((s) => s.id === ops.id && isLiveStatus(s.status)))).toBe(true);

      expect(await onClock(() => askForReadiness(t0 + READINESS_RETRY_MS))).toContain(product.id);
      expect((await getTodo(work.id))!.readinessWokenAt).toBe(new Date(t0 + READINESS_RETRY_MS).toISOString());
      expect(spawned.length).toBe(before + 1);
    });

    it("starts the clock's wake once on a tier with waking switched on", async () => {
      process.env.AFK_TIER_WAKES = "1";
      const product = await aStandIn();
      const before = spawned.length;
      const stalls = stallWorld(product);
      expect(await onClock(() => checkStalls(stalls, at))).toEqual({ reached: 1 });
      expect(await until(() => spawned.length === before + 1 && spawned.at(-1)!.prompts.length > 0)).toBe(true);
      expect(await onClock(() => checkStalls(stalls, at))).toEqual({ reached: 0 });
      expect(spawned.length).toBe(before + 1);
      const [lead] = await listSessionsFor("product", product.id);
      expect(lead).toMatchObject({ job: "tech_lead", title: expect.stringMatching(/^Stall · /) });
      await liveSessions.get(lead.id)?.endByHand();
    });

    /* AFK-3694: afk-integration on a hub runs with its chart's env, and its
       slim cell keeps its Dos within one budget less its reserve (AFK-10246),
       so a role conversation nobody started would hold a Do's room for good.
       Read as text, since the lander's container has no helm. */
    it("starts no role on afk-integration's chart env at a pass's or the place-next sweep's tick, so its cell holds two fixture Dos", async () => {
      const chart = path.join(__dirname, "../../deploy/integration/chart");
      const helpers = readFileSync(path.join(chart, "templates/_helpers.tpl"), "utf8");
      const env = new Map([...helpers.matchAll(/^- \{ name: (\w+), value: "([^"]*)" \}$/gm)].map((m) => [m[1], m[2]]));
      for (const name of ["AFK_TIER", "AFK_TIER_WAKES"]) {
        if (env.has(name)) process.env[name] = env.get(name);
        else delete process.env[name];
      }
      const product = await createProduct(`An integration fixture ${++k}`, { clientId: PERSONAL_CLIENT_ID });
      await setProductRole(product.id, "security_lead", true);
      await setProductRole(product.id, "product_manager", true);
      await updateProduct(product.id, { securityPassIntervalDays: 7 });
      const logged = vi.spyOn(log, "info");
      const before = spawned.length;

      await onClock(() => sweepPassSchedules(new Date()));
      // As the place-next sweep tells its product manager (place-next.ts).
      await onClock(() =>
        roleWakes.tell({ roleOf: { productId: product.id, job: "product_manager" } }, async () => ({ message: platformText("Prepare What to place next."), event: { type: "place_next_asked", payload: {} } }), {
          ifAway: "wake",
          wake: { label: "What to place next", title: "What to place next", attended: false },
        }),
      );

      expect(await listSessionsFor("product", product.id)).toEqual([]);
      expect(spawned.length).toBe(before);
      const said = logged.mock.calls.map((c) => String(c[1])).filter((l) => l.includes("the tier starts no session by itself") && l.includes(product.name));
      expect(said).toEqual([expect.stringContaining("security_lead"), expect.stringContaining("product_manager")]);
      logged.mockRestore();

      const { sessions, sessionSizes } = parse(readFileSync(path.join(chart, "values.yaml"), "utf8")).cell;
      const budget = { memoryBytes: bytesOf(sessions.memory), reserveBytes: bytesOf(sessions.reserve) };
      const fixtureDo = sessionSizes.fixture.do as SessionSize;
      expect(2 * fixtureDo.memoryBytes).toBeLessThanOrEqual(doRoomKept({ budget, server: "", sandboxes: [] })!);
    });

    /* AFK-3863: a quiet pass wake stamps nothing, since only record_*_pass
       says a pass ran, so the sweep holds it for itself and wakes nothing
       again until the pass's stamp moves; and it says `woke` only where a
       session started. */
    it("records a due pass's wake once over two of the sweep's ticks, and says no role woke", async () => {
      const product = await createProduct(`A tier pass ${++k}`, { clientId: PERSONAL_CLIENT_ID });
      await setProductRole(product.id, "security_lead", true);
      await updateProduct(product.id, { securityPassIntervalDays: 7 });
      const logged = vi.spyOn(log, "info");
      const said: string[] = [];
      const before = spawned.length;

      for (const tick of [0, 1]) await onClock(() => sweepPassSchedules(new Date(Date.now() + tick * 5 * 60_000), undefined, (l) => said.push(l)));

      expect(spawned.length).toBe(before);
      expect(await listSessionsFor("product", product.id)).toEqual([]);
      expect((await getProduct(product.id))!.lastSecurityPassAt).toBeNull();
      const quiet = logged.mock.calls.map((c) => String(c[1])).filter((l) => l.includes("the tier starts no session by itself") && l.includes(product.name));
      expect(quiet).toEqual([expect.stringContaining("security_lead")]);
      expect(said.filter((l) => l.includes(product.name))).toEqual([]);
      logged.mockRestore();
    });
  });

  /* AFK-2018: a word into a closed input is refused, never recorded as told. */
  it("refuses a platform word once the input has closed, and writes nothing", async () => {
    const { pm } = await aSittingDo();
    pm.end();
    await expect(pm.sendPlatformMessage(platformText("Too late."), { type: "too_late", payload: {} })).rejects.toThrow(QUEUE_CLOSED);
    expect(await eventTypes(pm.id)).not.toContain("too_late");
  });

  it("tells a parked Do's page answer as a card's when the sweep revives it later, and leaves the user out of that turn", async () => {
    const { todo, doRow } = await aSittingDo();
    await sessionStoredCards.storeQuestions(doRow.id, todo.id, [QUESTION], []);
    expect(await answerDelivery.parkOnSitting(doRow.id, todo.id)).toBe(true);
    live.delete(doRow.id);
    await appendSessionEvent(doRow.id, "session_ended", { by: "finished" });
    const [q] = await openDeferredQuestionsFor(todo.id);
    expect(await answerStoredCard(q.id, ["Seat them"], null)).not.toBeNull();
    expect(await answerDelivery.deliverSittingAnswers(todo.id, true)).toBe(true);
    expect(await untoldDeferredAnswersFor(todo.id)).toHaveLength(1);

    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    expect(
      await until(() =>
        spawned.some((c) => c.prompts.some((p) => p.includes(`The user answered on its card what you put to them on ${todo.ref}:`))),
      ),
    ).toBe(true);
    expect(spawned.some((c) => c.prompts.some((p) => p.includes("answered here")))).toBe(false);
    expect(livePresence.userPresent(doRow.id)).toBe(false);
  });

  it("parks a Do that ends its turn with a deferral open, and the answer is due for the sweep to revive it with (AFK-589)", async () => {
    const { todo, doRow } = await aSittingDo();
    await sessionStoredCards.storeQuestions(doRow.id, todo.id, [QUESTION], []);
    expect(await answerDelivery.parkOnSitting(doRow.id, todo.id)).toBe(true);
    expect((await getTodo(todo.id))!.waitOn).toEqual({ kind: "card" });
    // A wait already written is not overwritten.
    expect(await answerDelivery.parkOnSitting(doRow.id, todo.id)).toBe(false);

    // The Do's process goes, as a park's does.
    live.delete(doRow.id);
    await appendSessionEvent(doRow.id, "session_ended", { by: "finished" });

    const [q] = await openDeferredQuestionsFor(todo.id);
    const before = spawned.length;
    expect(await answerStoredCard(q.id, ["Seat them"], null)).not.toBeNull();
    await answerDelivery.deliverSittingAnswers(todo.id);
    // Not revived here: stamped due, and untold until the sweep's revive.
    expect(spawned.length).toBe(before);
    expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
    expect(await untoldDeferredAnswersFor(todo.id)).toHaveLength(1);
    expect(await owedAnswers.owesAnswers(todo.id)).toBe(true);

    // The sweep's due-rest pass revives it with the sitting's own message.
    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    expect(
      await until(() => spawned.some((c) => c.prompts.some((p) => p.includes('user picked "Seat them"')))),
    ).toBe(true);
    expect(spawned.some((c) => c.prompts.some((p) => p.includes("the platform has revived you")))).toBe(false);
    expect(await getTodo(todo.id)).toMatchObject({ waitOn: null, waitMetAt: null });
    expect(await untoldDeferredAnswersFor(todo.id)).toEqual([]);
  });

  // AFK-761: the Do's stored batch is a chain too, and it resumes once per batch.
  const NEXT = {
    question: "Seat them inside, or on the terrace?",
    header: "Where",
    options: [{ label: "Inside", recommended: true }, { label: "Terrace" }],
  };

  async function aParkedBatch() {
    const { todo, doRow } = await aSittingDo();
    await sessionStoredCards.storeQuestions(doRow.id, todo.id, [QUESTION, NEXT], []);
    expect(await answerDelivery.parkOnSitting(doRow.id, todo.id)).toBe(true);
    live.delete(doRow.id);
    await appendSessionEvent(doRow.id, "session_ended", { by: "finished" });
    const [first, second] = await openDeferredQuestionsFor(todo.id);
    return { todo, doRow, first, second };
  }

  it("holds the Do's answer while its batch is open, and makes it due once the batch is answered", async () => {
    const { todo, doRow, first, second } = await aParkedBatch();
    expect(second).toMatchObject({ batchId: first.batchId, position: 1 });

    expect(await answerStoredCard(first.id, ["Seat them"], null)).not.toBeNull();
    expect(await answerDelivery.deliverSittingAnswers(todo.id)).toBe(false);
    expect(await untoldDeferredAnswersFor(todo.id)).toEqual([]);
    expect(await owedAnswers.owesAnswers(todo.id)).toBe(false);
    expect((await getTodo(todo.id))!.waitMetAt).toBeNull();
    expect((await storedCardsForSession(doRow.id)).map((c) => c.id)).toEqual([second.id]);

    expect(await answerStoredCard(second.id, ["Terrace"], null)).not.toBeNull();
    expect(await answerDelivery.deliverSittingAnswers(todo.id)).toBe(true);
    expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
    expect((await untoldDeferredAnswersFor(todo.id)).map((q) => q.id)).toEqual([first.id, second.id]);
  });

  it("drops the Do's follow-up on an answer against the recommendation, and makes the answer due at once", async () => {
    const { todo, doRow, first, second } = await aParkedBatch();
    expect(await answerStoredCard(first.id, ["Turn them away"], null)).not.toBeNull();
    expect(await getDeferredQuestion(second.id)).toMatchObject({
      answeredAt: null,
      withdrawnReason: "it assumed Seat them, and you answered Turn them away",
    });
    expect(await storedCardsForSession(doRow.id)).toEqual([]);
    expect(await answerDelivery.deliverSittingAnswers(todo.id)).toBe(true);
    expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
    expect((await untoldDeferredAnswersFor(todo.id)).map((q) => q.id)).toEqual([first.id]);

    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    expect(
      await until(() =>
        spawned.some((c) =>
          c.prompts.some(
            (p) =>
              p.includes('user picked "Turn them away"') &&
              p.includes(`- Q: ${JSON.stringify(NEXT.question)} (it assumed Seat them, and the user answered Turn them away)`),
          ),
        ),
      ),
    ).toBe(true);
  });

  it("parks the Do at its turn's end when it did not park itself", async () => {
    const { todo, doCli, asker } = await aSittingDo();
    const result = JSON.parse(
      await askStoring(asker, { questions: [{ ...QUESTION, kind: undefined, for_user: true }], remaining_estimate: 0 }),
    );
    expect(result.deferred).toHaveLength(1);
    doCli.push(resultMessage());
    expect(await until(() => doCli.promptStreamEnded)).toBe(true);
    expect((await getTodo(todo.id))!.waitOn).toEqual({ kind: "card" });
    expect((await getTodo(todo.id))!.restWhy).toBe("your answer to: Late table");
  });

  /* AFK-10488: a park ends the pod, and the browser with it, so a Do whose
     browser Screens offers stays running on its stored Question. */
  it("keeps a Do whose browser shows a page running at its turn's end, and tells it the answer live", async () => {
    const { todo, doRow, doCli, asker } = await aSittingDo();
    notePodPages(doRow.id, [{ id: "p1", type: "page", url: "https://example.test/sign-in", title: "Sign in" }]);
    try {
      const result = JSON.parse(
        await askStoring(asker, { questions: [{ ...QUESTION, kind: undefined, for_user: true }], remaining_estimate: 0 }),
      );
      expect(result.deferred).toHaveLength(1);
      doCli.push(resultMessage());
      expect(await until(() => asker.status === "idle")).toBe(true);
      await drain();
      expect(doCli.promptStreamEnded).toBe(false);
      expect((await getTodo(todo.id))!.waitOn).toBeNull();
      expect(await answerDelivery.parkOnSitting(doRow.id, todo.id)).toBe(false);

      const [q] = await openDeferredQuestionsFor(todo.id);
      expect(await answerStoredCard(q.id, ["Seat them"], null)).not.toBeNull();
      expect(await answerDelivery.deliverSittingAnswers(todo.id)).toBe(true);
      expect(await until(() => doCli.prompts.some((p) => p.includes('user picked "Seat them"')))).toBe(true);
    } finally {
      closeScreen(doRow.id);
    }
  });

  /* AFK-10488's end for the kept rest: the keep's check parks it. */
  async function aKeptDo() {
    const made = await aSittingDo();
    const at = Date.now();
    notePodPages(made.doRow.id, [{ id: "p1", type: "page", url: "https://example.test/sign-in", title: "Sign in" }]);
    await sessionStoredCards.storeQuestions(made.doRow.id, made.todo.id, [QUESTION], []);
    expect(await answerDelivery.parkOnSitting(made.doRow.id, made.todo.id)).toBe(false);
    await made.asker.setStatus("idle");
    return { ...made, at };
  }

  it("parks a Do kept for its browser once it has sat unwatched and uncontrolled past SCREEN_KEEP_MS", async () => {
    const { todo, doRow, doCli, at } = await aKeptDo();
    try {
      expect(await answerDelivery.checkScreenKeep(doRow.id, at + SCREEN_KEEP_MS - 1)).toBe("kept");
      expect((await getTodo(todo.id))!.waitOn).toBeNull();
      expect(await answerDelivery.checkScreenKeep(doRow.id, Date.now() + SCREEN_KEEP_MS)).toBe("parked");
      expect((await getTodo(todo.id))!.waitOn).toEqual({ kind: "card" });
      expect(await until(() => doCli.promptStreamEnded)).toBe(true);
    } finally {
      closeScreen(doRow.id);
    }
  });

  it("counts a kept Do's quiet from the last time someone watched it or held control", async () => {
    const { todo, doRow, asker, at } = await aKeptDo();
    try {
      const leave = asker.addViewer(null);
      expect(await answerDelivery.checkScreenKeep(doRow.id, at + SCREEN_KEEP_MS)).toBe("kept");
      leave();
      expect(await answerDelivery.checkScreenKeep(doRow.id, at + 2 * SCREEN_KEEP_MS - 1)).toBe("kept");
      expect(await asker.takeScreenControl()).toBe(true);
      expect(await answerDelivery.checkScreenKeep(doRow.id, at + 3 * SCREEN_KEEP_MS)).toBe("kept");
      expect((await getTodo(todo.id))!.waitOn).toBeNull();
    } finally {
      closeScreen(doRow.id);
    }
  });

  it("starts a kept Do's quiet afresh when a later turn ends kept again", async () => {
    const { todo, doRow, at } = await aKeptDo();
    try {
      answerDelivery.keepForScreens(doRow.id, todo.id, at + SCREEN_KEEP_MS);
      expect(await answerDelivery.checkScreenKeep(doRow.id, at + 2 * SCREEN_KEEP_MS - 1)).toBe("kept");
      expect((await getTodo(todo.id))!.waitOn).toBeNull();
    } finally {
      closeScreen(doRow.id);
    }
  });

  it("parks a kept Do at the next check once its browser shows no page", async () => {
    const { todo, doRow, doCli } = await aKeptDo();
    try {
      notePodPages(doRow.id, []);
      expect(await answerDelivery.checkScreenKeep(doRow.id)).toBe("parked");
      expect((await getTodo(todo.id))!.waitOn).toEqual({ kind: "card" });
      expect(await until(() => doCli.promptStreamEnded)).toBe(true);
    } finally {
      closeScreen(doRow.id);
    }
  });

  it("drops a kept Do's keep, parking nothing, once its Question is answered", async () => {
    const { todo, doRow } = await aKeptDo();
    try {
      const [q] = await openDeferredQuestionsFor(todo.id);
      expect(await answerStoredCard(q.id, ["Seat them"], null)).not.toBeNull();
      expect(await answerDelivery.checkScreenKeep(doRow.id, Date.now() + SCREEN_KEEP_MS)).toBe("dropped");
      expect((await getTodo(todo.id))!.waitOn).toBeNull();
    } finally {
      closeScreen(doRow.id);
    }
  });

  it("parks a Do whose browser shows no page, as before", async () => {
    const { todo, doRow } = await aSittingDo();
    notePodPages(doRow.id, []);
    try {
      await sessionStoredCards.storeQuestions(doRow.id, todo.id, [QUESTION], []);
      expect(await answerDelivery.parkOnSitting(doRow.id, todo.id)).toBe(true);
    } finally {
      closeScreen(doRow.id);
    }
  });

  it("keeps the card where the user is in the Do's conversation", async () => {
    const { todo, doRow, asker } = await aSittingDo();
    livePresence.markUserPresent(doRow.id);
    expect(await sessionStoredCards.storeQuestions(doRow.id, todo.id, [QUESTION], [])).toBeNull();
    void asker.askQuestions({ questions: [{ ...QUESTION, kind: undefined, for_user: true }], remaining_estimate: 0 });
    await drain();
    expect(await until(() => asker.status === "awaiting_permission")).toBe(true);
    expect(await answerDelivery.parkOnSitting(doRow.id, todo.id)).toBe(false);
  });

  it("stores a for_user question as a card too", async () => {
    const { todo, asker } = await aSittingDo();
    const result = JSON.parse(
      await askStoring(asker, { questions: [{ ...QUESTION, kind: undefined, for_user: true }], remaining_estimate: 0 }),
    );
    expect(result.deferred).toEqual([QUESTION.question]);
    expect(await openDeferredQuestionsFor(todo.id)).toHaveLength(1);
  });

  it("withdraws a question whose todo closed before the user answered it", async () => {
    const { todo, doRow } = await aSittingDo();
    await sessionStoredCards.storeQuestions(doRow.id, todo.id, [QUESTION], []);
    const [q] = await openDeferredQuestionsFor(todo.id);
    await setTodoState(BY_PLATFORM, todo.id, "closed");
    expect(await storedCardsForSession(doRow.id)).toEqual([]);
    // Reading the cards leaves it out and writes nothing (AFK-721); the park
    // sweep withdraws it.
    expect((await getDeferredQuestion(q.id))!.withdrawnAt).toBeNull();
    expect(await withdrawUnwaitedCards()).toBe(1);
    expect((await getDeferredQuestion(q.id))!.withdrawnAt).not.toBeNull();
  });

  it("never reaches a deck, the next one included", async () => {
    const { product, todo, doRow } = await aSittingDo();
    await holdCurrentDeck(product.id);
    await sessionStoredCards.storeQuestions(doRow.id, todo.id, [QUESTION], []);
    const next = await createDeck(product.id);
    await openSitting(product.id);
    expect(await listSlidesForDeckForTest(next.id)).toEqual([]);
    expect((await openDeferredQuestionsFor(todo.id))[0].handedAt).toBeNull();
  });

  it("asks every unattended subject asker on a sitting product for a subject, the product manager included (AFK-1905)", async () => {
    const product = await createProduct(`A sitting product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    await setProductRole(product.id, "ops_manager", true);
    const pm = await createSession("product", product.id, "PM", "product_manager");
    const ops = await createSession("product", product.id, "Ops", "ops_manager");
    const ask = { questions: [QUESTION] };
    const subject = { ref: (await createTodo(product.id, "Late arrivals", BY_HUMAN)).ref };
    const named = { questions: [{ ...QUESTION, subject }] };
    // Its own card is stored in the Inbox now, not refused for the deck:
    // it names its subject, as every subject asker's does.
    expect(await roleCardRefusal(pm.id, "product_manager", ask)).toMatch(/names no subject/);
    expect(await roleCardRefusal(pm.id, "product_manager", ask)).toMatch(/waits for them as a card in their Inbox/);
    expect(await roleCardRefusal(pm.id, "product_manager", named)).toBeNull();
    // The ops manager's product question goes to the product manager (AFK-595),
    // and its own is a stored card in the Inbox with no subject asked of it.
    expect(await roleCardRefusal(ops.id, "ops_manager", ask)).toBeNull();
    expect(await roleCardRefusal(ops.id, "ops_manager", { questions: [{ ...QUESTION, kind: "ops" as const }] })).toBeNull();
    // The tech lead and the UX manager store theirs in the Inbox too (AFK-535),
    // each naming its subject (AFK-1231).
    for (const job of ["tech_lead", "ux_manager"] as const) {
      const role = await createSession("product", product.id, job, job);
      expect(await roleCardRefusal(role.id, job, ask)).toMatch(/names no subject/);
      expect(await roleCardRefusal(role.id, job, named)).toBeNull();
    }
    const away = presentIn(pm.id);
    expect(await roleCardRefusal(pm.id, "product_manager", ask)).toBeNull();
    away();

    await setProductRole(product.id, "product_manager", false);
    expect(await roleCardRefusal(pm.id, "product_manager", ask)).toBeNull();
    expect(await roleCardRefusal(ops.id, "ops_manager", ask)).toBeNull();
  });
});
