/**
 * A card raised in a turn the user didn't start.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { platformText } from "./platform-text";
import { rolledUp } from "./wakes";
import { CARD_HOLDER, cardClaimsInFlight } from "./card-claims";
import { withHeld } from "./stored-card";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { answerDelivery } from "@/lib/answer-delivery";
import { livePresence } from "@/lib/live-presence";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { liveStatus } from "@/lib/live-status";
import { ADOPTED_VIEWERS_BACK_MS, FINISH_HOLD_MS } from "@/lib/rest-holds";
import { ROUTE_PARK_MS } from "@/lib/session-cards";
import { sessionManager } from "@/lib/session-manager";
import { sessionRevives } from "@/lib/session-revives";
import { sessionStarts } from "@/lib/session-starts";
import { sessionStoredCards } from "@/lib/session-stored-cards";
import { ADOPTED_NUDGE_SPACING_MS } from "@/lib/session-turn-ends";
import { policyCardRefusal, storeHooks } from "@/lib/session-hooks";
import { viaCommand } from "@/lib/call-via";
import { INBOX_STUCK_COOL_MS } from "@/lib/domain/activity";
import { BY_PLATFORM } from "@/lib/domain/todos";
import { hereNow } from "@/lib/here-now";
import { DECLARED_TOOL_CARD, DELIVERY_TOOL, OPS_POLICY_TOOL, Transcript } from "@/lib/transcript";
import { productTools } from "@/lib/harness-mcp";
import { createDeck, listSlidesForDeck as listSlidesForDeckForTest } from "@/lib/store/bound/decks";
import { answerDeferredQuestion, getDeferredQuestion, claimDeferredCard, deferredQuestionsByText, spendDeferredClaim, openDeferredQuestionsFor, openDeferredQuestionsOfSession } from "@/lib/store/bound/deferred-questions";
import { putDeliveryTarget } from "@/lib/store/bound/deliveries";
import { createProduct, createProductRepo, setProductRole, setTodoOnActivity, getTodo } from "@/lib/store/bound/products";
import { createSession, appendSessionEvent, setSessionPresence, getSession, setSessionCliId, listSessionEvents } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { putDeclaredTool, getDeclaredTool } from "@/lib/store/bound/tools";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { storedCardsForSession } from "@/lib/deferred-questions";
import { answerStoredCard } from "@/lib/stored-card-answers";
import { createAccount } from "@/lib/store/bound/accounts";
import { deferQuestion } from "@/lib/store/bound/deferred-questions";
import { recordLimitReading } from "@/lib/store/bound/limit-readings";
import { setPool } from "@/lib/store/bound/pools";
import { listSessionsFor } from "@/lib/store/bound/sessions";
import { sweepOriginAnswers } from "./origin-answers-sweep";
import { leaveToSession } from "./afk-call-answers";
import { readInbox } from "@/lib/inbox";
import { notifySessionBlocked } from "@/lib/push";
import { liveTodoSessions } from "@/lib/ready";
import { openSitting } from "@/lib/sitting";
import { isLiveStatus, needsYou, UNJUDGED_LINE } from "@/lib/domain/sessions";
import { BY_HUMAN } from "@/lib/domain/todos";
import { classifyRest, classifyPeerTurn, SETTLE_MS as REST_SETTLE_MS } from "./rest-verdict";
import { notifySessionWaiting, notifyProviderStop } from "@/lib/push";
import {
  initMessage,
  resultMessage,
  ScriptedCli,
  testSpec,
  askStoring,
  drain,
  streamOn,
  until,
  payloads,
  ask,
  running,
} from "./session-manager-testing";
import { roleStartBackoffsRunForTests } from "./role-start-failures";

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


/* AFK-588: "the user is in this session" is a fact about the turn, and a
   card raised in a turn the user did not start no longer holds its session.
   On a product with no sitting it is stored, drawn as a card, and its answer
   comes back to the session that asked. */
describe("a card raised in a turn the user didn't start", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  let n = 0;
  let spawned: ScriptedCli[];
  const realFactory = sessionManager.liveSession;
  const QUESTION = {
    question: "Keep the old export, or drop it?",
    header: "Old export",
    options: [{ label: "Keep it", recommended: true }, { label: "Drop it" }],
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

  /** A product with no sitting, and a live exploration on it, mid-turn on its kickoff. */
  async function anExploration() {
    const product = await createProduct(`A cardless product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const row = await createSession("product", product.id, "Old exports");
    await setSessionCliId(row.id, `cli-${row.id}`);
    const cli = new ScriptedCli();
    const exploration = new LiveSession(
      row.id,
      async () => ({
        ...testSpec(),
        ...storeHooks(row.id, product.id),
      }),
      { query: cli.fn },
    );
    live.set(row.id, exploration);
    await running(cli, exploration);
    return { product, row, cli, exploration };
  }

  /** A product with no sitting, and a live Do on an Activity todo, mid-turn on its kickoff. */
  async function aDo() {
    const product = await createProduct(`A cardless product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Drop the old export", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const row = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(row.id, `cli-${row.id}`);
    const cli = new ScriptedCli();
    const asker = new LiveSession(
      row.id,
      async () => ({
        ...testSpec(),
        ...storeHooks(row.id, todo),
        parkOnSitting: async () => await answerDelivery.parkOnSitting(row.id, todo.id),
      }),
      { query: cli.fn },
    );
    live.set(row.id, asker);
    await running(cli, asker);
    return { product, todo, row, cli, asker };
  }

  /*
   * AFK-4688: a finding wake's words, told to a live role, start its
   * roll-up count where they arrive; other traffic leaves the count alone.
   */
  it("starts a session's roll-up count where a finding wake's words arrive, and nowhere else", async () => {
    const { cli, exploration } = await anExploration();
    cli.push(resultMessage());
    expect(await until(() => exploration.status === "idle")).toBe(true);
    expect(exploration.rollUpSince).toBeNull();
    const before = Date.now();
    await exploration.sendPlatformMessage(rolledUp("The route check found a slow route."), { type: "role_wake", payload: {} });
    const since = exploration.rollUpSince!;
    expect(since.getTime()).toBeGreaterThanOrEqual(before);
    cli.push(resultMessage());
    expect(await until(() => exploration.status === "idle")).toBe(true);
    await exploration.sendPlatformMessage(platformText("traffic"), { type: "questions_routed", payload: {} });
    expect(exploration.rollUpSince).toBe(since);
  });

  /*
   * AFK-4688: most finding wakes start their role cold, with the wake as the
   * first prompt, so that prompt starts the count; a person's first words,
   * even quoting the rule, don't.
   */
  it("starts the roll-up count from a cold wake's first prompt, and not from a person's", async () => {
    const product = await createProduct(`A cardless product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const start = async (wake: boolean) => {
      const row = await createSession("product", product.id, "Route timings");
      await setSessionCliId(row.id, `cli-${row.id}`);
      const cli = new ScriptedCli();
      const session = new LiveSession(row.id, async () => ({ ...testSpec(), ...storeHooks(row.id, product.id) }), { query: cli.fn });
      live.set(row.id, session);
      const before = Date.now();
      await session.start({ text: rolledUp("The route check found a slow route."), attachments: [], ...(wake ? { wake: {} } : {}) });
      cli.push(initMessage("cli-1"));
      expect(await until(() => session.status === "running")).toBe(true);
      return { session, before };
    };
    const woken = await start(true);
    expect(woken.session.rollUpSince!.getTime()).toBeGreaterThanOrEqual(woken.before);
    expect((await start(false)).session.rollUpSince).toBeNull();
  });

  it("counts the user in a turn they typed, interrupted or were woken for, and in no turn the platform started", async () => {
    const { row, cli, exploration } = await anExploration();
    // The kickoff prompt is the platform's.
    expect(livePresence.userPresent(row.id)).toBe(false);
    cli.push(resultMessage());
    expect(await until(() => exploration.status === "idle")).toBe(true);

    // A typed message: theirs for that turn, and gone at its end.
    await exploration.sendUserMessage("what about the export?");
    await livePresence.userJoined(row.id);
    expect(livePresence.userPresent(row.id)).toBe(true);
    cli.push(resultMessage());
    expect(await until(() => exploration.status === "idle")).toBe(true);
    expect(livePresence.userPresent(row.id)).toBe(false);

    // A routed question, a peer's message, a wake, a sweep, an answer from a
    // stored card: each is the platform's, and the user is not in its turn.
    for (const type of ["questions_routed", "peer_message", "role_wake", "work_review", "sitting_answered"]) {
      await exploration.sendPlatformMessage(platformText("traffic"), { type, payload: {} });
      expect(livePresence.userPresent(row.id)).toBe(false);
      cli.push(resultMessage());
      expect(await until(() => exploration.status === "idle")).toBe(true);
    }

    // Typed into a turn the platform started: theirs for the turn the CLI
    // answers it in too, and nobody's after that.
    await exploration.sendPlatformMessage(platformText("traffic"), { type: "questions_routed", payload: {} });
    await exploration.sendUserMessage("and the import?");
    await livePresence.userJoined(row.id);
    cli.push(resultMessage());
    expect(await until(() => exploration.status === "idle")).toBe(true);
    expect(livePresence.userPresent(row.id)).toBe(true);
    cli.push(resultMessage());
    expect(await until(() => !livePresence.userPresent(row.id))).toBe(true);

    // An attended wake, or an interrupt, is theirs.
    livePresence.markUserPresent(row.id);
    expect(livePresence.userPresent(row.id)).toBe(true);
  });

  it("stores the card an exploration raises in a turn it did not start, resolves deferred, and leaves the buzz to the Inbox", async () => {
    const { row, exploration } = await anExploration();
    vi.mocked(notifySessionBlocked).mockClear();
    const result = JSON.parse(await askStoring(exploration, { questions: [QUESTION], remaining_estimate: 0 }));
    expect(result.deferred).toEqual([QUESTION.question]);
    expect(result.note).toMatch(/stored card/);
    expect(result.note).toMatch(/end your turn/);
    expect(exploration.status).not.toBe("awaiting_permission");
    expect((await listSessionEvents(row.id)).some((e) => e.type === "permission_request")).toBe(false);
    expect(await storedCardsForSession(row.id)).toMatchObject([{ question: QUESTION.question, header: "Old export" }]);
    // The stored card is an Inbox item, and pushes as one (AFK-686).
    expect(vi.mocked(notifySessionBlocked)).not.toHaveBeenCalled();
  });

  it("carries waiting at the end of a turn that stored a card, never judging it", async () => {
    const { row, cli, exploration } = await anExploration();
    await askStoring(exploration, { questions: [QUESTION], remaining_estimate: 0 });
    cli.push(resultMessage());
    expect(await until(() => exploration.status === "idle")).toBe(true);
    expect(await until(async () => (await payloads(row.id, "rest")).length > 0)).toBe(true);
    expect((await payloads(row.id, "rest")).at(-1)).toMatchObject({
      state: "waiting",
      line: "waiting on your answer in the Inbox",
      carried: true,
      startedBy: "questions_deferred",
    });
    expect(needsYou(exploration.status, exploration.rest, (await storedCardsForSession(row.id)).length)).toBe(true);
    expect(needsYou(exploration.status, exploration.rest, 0)).toBe(false);
  });

  /* AFK-593: every session list is read through `withLiveStatus`, so the
     count rides there beside `rest` — the Explorations row and count, the
     strip, a hover card — and goes back to 0 once the card is answered. */
  it("hands the count to every list beside the rest, and takes it back once answered", async () => {
    const { row, cli, exploration } = await anExploration();
    await askStoring(exploration, { questions: [QUESTION], remaining_estimate: 0 });
    cli.push(resultMessage());
    expect(await until(() => exploration.status === "idle")).toBe(true);
    const [listed] = await liveStatus.withLiveStatus([row]);
    expect(listed.asks).toBe(1);
    expect(needsYou(listed.status, listed.rest, listed.asks)).toBe(true);
    const [q] = await openDeferredQuestionsOfSession(row.id);
    await answerStoredCard(q.id, ["Drop it"], null);
    expect((await liveStatus.withLiveStatus([row]))[0].asks).toBe(0);
  });

  it("keeps the card holding the session in a turn the user started", async () => {
    const { row, cli, exploration } = await anExploration();
    cli.push(resultMessage());
    expect(await until(() => exploration.status === "idle")).toBe(true);
    await exploration.sendUserMessage("ask me about the export");
    await livePresence.userJoined(row.id);
    void exploration.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
    await drain();
    expect(await until(() => exploration.status === "awaiting_permission")).toBe(true);
    expect(await openDeferredQuestionsOfSession(row.id)).toEqual([]);
  });

  /*
   * AFK-741: Install now under a card. The runner outlives the server and
   * retries the call, and the server that adopts it must know the user was
   * in that turn — from the row, since its memory starts empty — and must
   * close the card the log still draws, which no server holds any more.
   */
  describe("across a restart", () => {
    /** The restart: the last server's memory goes, and a fresh one adopts the runner. */
    async function adoptAfterRestart(row: { id: string }, productId: string, busy: boolean) {
      await drain();
      live.delete(row.id);
      const cli = new ScriptedCli();
      let q: Record<string, unknown> | null = null;
      const link = new Proxy({} as Record<string, unknown>, {
        get(_, key) {
          if (key === "bind" || key === "close") return () => {};
          if (key === "forward") {
            return (prompt: unknown) => {
              q = cli.fn({ prompt, options: {} } as never) as unknown as Record<string, unknown>;
            };
          }
          const value = q?.[key as string];
          return typeof value === "function" ? value.bind(q) : value;
        },
      });
      const adopted = new LiveSession(
        row.id,
        async () => ({
          ...testSpec(),
          ...storeHooks(row.id, productId),
        }),
        { query: cli.fn },
      );
      live.set(row.id, adopted);
      await adopted.adopt(link as never, busy);
      return { adopted, cli };
    }

    /** What the conversation draws now, read from the log as a viewer would. */
    async function drawn(id: string) {
      const t = new Transcript();
      for (const e of await listSessionEvents(id)) t.apply(e);
      return t.grill;
    }

    it("asks a card from a turn the user is in again on the slot, and closes the old one", async () => {
      const { product, row, cli, exploration } = await anExploration();
      cli.push(resultMessage());
      expect(await until(() => exploration.status === "idle")).toBe(true);
      await exploration.sendUserMessage("ask me about the export");
      await livePresence.userJoined(row.id);
      void exploration.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
      expect(await until(() => exploration.status === "awaiting_permission")).toBe(true);
      expect((await drawn(row.id))?.current.question).toBe(QUESTION.question);

      const { adopted } = await adoptAfterRestart(row, product.id, true);
      // The card nobody holds is gone from the log before anything asks again.
      expect(await drawn(row.id)).toBeNull();
      expect(adopted.userPresent).toBe(true);

      // The runner retries the call: on the slot, not stored.
      const answer = adopted.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
      expect(await until(() => adopted.status === "awaiting_permission")).toBe(true);
      expect(await openDeferredQuestionsOfSession(row.id)).toEqual([]);
      expect((await drawn(row.id))?.current.question).toBe(QUESTION.question);
      expect(await adopted.answerQuestion(QUESTION.question, ["Drop it"])).toBe(true);
      expect(await answer).toMatch(/Drop it/);
    });

    it("still stores a card from a turn the user is not in", async () => {
      const { product, row } = await anExploration();
      const { adopted } = await adoptAfterRestart(row, product.id, true);
      expect(adopted.userPresent).toBe(false);
      const result = JSON.parse(await askStoring(adopted, { questions: [QUESTION], remaining_estimate: 0 }));
      expect(result.deferred).toEqual([QUESTION.question]);
      expect(await storedCardsForSession(row.id)).toHaveLength(1);
    });

    it("keeps a conversation the user was in counted as theirs once it comes to rest", async () => {
      const { product, row, cli, exploration } = await anExploration();
      cli.push(resultMessage());
      expect(await until(() => exploration.status === "idle")).toBe(true);
      await exploration.sendUserMessage("what about the export?");
      await livePresence.userJoined(row.id);
      cli.push(resultMessage());
      expect(await until(() => exploration.status === "idle")).toBe(true);
      expect(exploration.userTurn).toBe(true);

      const { adopted } = await adoptAfterRestart(row, product.id, false);
      expect(adopted.status).toBe("idle");
      expect(adopted.userTurn).toBe(true);
      expect(liveSessions.listLive().find((s) => s.id === row.id)?.userTurn).toBe(true);
    });

    /*
     * AFK-752: the reading came back null, and `needsYou` reads a null
     * reading on an idle session as asking. It comes back from the `rest`
     * event, read flag and all, and arms nothing a second time.
     */
    it("comes back idle at the reading it was at, and the next routed turn carries it", async () => {
      const { product, row, cli, exploration } = await anExploration();
      await askStoring(exploration, { questions: [QUESTION], remaining_estimate: 0 });
      cli.push(resultMessage());
      expect(await until(async () => (await payloads(row.id, "rest")).length > 0)).toBe(true);

      const { adopted, cli: runner } = await adoptAfterRestart(row, product.id, false);
      expect(adopted.rest).toEqual({ state: "waiting", line: "waiting on your answer in the Inbox", read: false });
      expect(needsYou(adopted.status, adopted.rest, 0)).toBe(false);

      // Traffic between sessions carries the standing state rather than
      // reading as waiting on whoever routed it.
      await adopted.sendPlatformMessage(platformText("traffic"), { type: "questions_routed", payload: {} });
      runner.push(resultMessage());
      expect(await until(async () => (await payloads(row.id, "rest")).length === 2)).toBe(true);
      expect((await payloads(row.id, "rest")).at(-1)).toMatchObject({
        state: "waiting",
        line: "waiting on your answer in the Inbox",
        carried: true,
      });
    });

    it("brings back a read finished without pushing it, or a reading from before a turn", async () => {
      const { product, row, cli, exploration } = await anExploration();
      cli.push(resultMessage());
      expect(await until(() => exploration.status === "idle")).toBe(true);
      await drain();
      await appendSessionEvent(row.id, "rest", { state: "finished", line: "landed AFK-1", ms: 0 });
      // The verdict as the last server held it, read by a viewer.
      exploration.turnEnds.atRest.restore({ state: "finished", line: "landed AFK-1", read: false });
      exploration.addViewer()();
      vi.mocked(notifySessionWaiting).mockClear();

      const { adopted } = await adoptAfterRestart(row, product.id, false);
      expect(adopted.rest).toEqual({ state: "finished", line: "landed AFK-1", read: true });
      expect(vi.mocked(notifySessionWaiting)).not.toHaveBeenCalled();
      const { atRest } = adopted.turnEnds;
      // Held to end again (AFK-1088), below; never nudged.
      expect(atRest.armed("finish")).toBe(true);
      expect(atRest.armed("close_nudge")).toBe(false);

      // A turn began after it: that reading is over, and nothing is restored.
      // Idle with no rest, it rests unjudged (AFK-10855), so the idle hold ends it.
      await appendSessionEvent(row.id, "status", { status: "running" });
      const again = await adoptAfterRestart(row, product.id, false);
      expect(again.adopted.rest).toEqual({ state: "stalled", line: UNJUDGED_LINE, read: false });
    });

    /*
     * AFK-1088's second path. The hold lived only in the last server's
     * memory, so a client's Do, which rested `finished` five minutes before an
     * install, sat `finished` for days. It is armed again for what is left of
     * it since the session came to rest, as the park hold is.
     */
    describe("the finish hold", () => {
      afterEach(() => vi.useRealTimers());

      async function restingFinished() {
        const { product, row, cli, exploration } = await anExploration();
        cli.push(resultMessage());
        expect(await until(() => exploration.status === "idle")).toBe(true);
        await drain();
        await appendSessionEvent(row.id, "rest", { state: "finished", line: "landed AFK-1", ms: 0 });
        return { product, row };
      }

      it("ends a finished session adopted mid-hold when what is left of the hold runs out", async () => {
        const { product, row } = await restingFinished();
        vi.useFakeTimers();
        vi.setSystemTime(Date.now() + FINISH_HOLD_MS / 2);
        const { adopted, cli } = await adoptAfterRestart(row, product.id, false);
        expect(adopted.rest?.state).toBe("finished");

        await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS / 2 - 1_000);
        expect(cli.promptStreamEnded).toBe(false);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(cli.promptStreamEnded).toBe(true);
        expect(await payloads(row.id, "session_ended")).toEqual([{ by: "finished" }]);
      });

      it("ends one adopted past the hold at once", async () => {
        const { product, row } = await restingFinished();
        vi.useFakeTimers();
        vi.setSystemTime(Date.now() + FINISH_HOLD_MS * 3);
        const { cli } = await adoptAfterRestart(row, product.id, false);
        await vi.advanceTimersByTimeAsync(0);
        expect(cli.promptStreamEnded).toBe(true);
        expect(await payloads(row.id, "session_ended")).toEqual([{ by: "finished" }]);
      });

      it("leaves one adopted resting on anything else up", async () => {
        const { product, row, cli: first, exploration } = await anExploration();
        first.push(resultMessage());
        expect(await until(() => exploration.status === "idle")).toBe(true);
        await drain();
        await appendSessionEvent(row.id, "rest", { state: "stalled", line: "the build broke", ms: 0 });
        vi.useFakeTimers();
        vi.setSystemTime(Date.now() + FINISH_HOLD_MS * 3);
        const { cli } = await adoptAfterRestart(row, product.id, false);
        await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS * 2);
        expect(cli.promptStreamEnded).toBe(false);
        expect(await payloads(row.id, "session_ended")).toEqual([]);
      });
    });

    it("writes nothing for a card when the log draws none", async () => {
      const { product, row } = await anExploration();
      await adoptAfterRestart(row, product.id, true);
      expect((await listSessionEvents(row.id)).filter((e) => e.type === "grill")).toEqual([]);
    });

    /*
     * AFK-862: the ask nudge (AFK-803) lived only in memory, so an install
     * left a session resting on asking you listed without it. It is worked
     * out again from the log, and an install neither drops it nor sends it
     * twice.
     */
    describe("the ask nudge", () => {
      const asking = { state: "needs_you", line: "SHOP-688: add UptimeRobot monitors and paste read-only key" };
      const nudges = async (id: string) => (await listSessionEvents(id)).filter((e) => e.type === "ask_nudged").length;
      const spacing = (globalThis as unknown as { __afkAdoptedNudge: { at: number } }).__afkAdoptedNudge;
      const said = (text: string) =>
        ({ type: "assistant", session_id: "cli-1", message: { role: "assistant", content: [{ type: "text", text }] } }) as unknown as SDKMessage;

      beforeEach(() => {
        spacing.at = 0;
      });
      afterEach(() => vi.useRealTimers());

      /** An exploration come to rest on asking you, in a turn nobody started. */
      async function restingOnAsking() {
        const { product, row, cli, exploration } = await anExploration();
        cli.push(resultMessage());
        expect(await until(() => exploration.status === "idle")).toBe(true);
        await drain();
        await appendSessionEvent(row.id, "rest", { ...asking, ms: 0 });
        return { product, row };
      }

      it("holds a session resting on asking back, and nudges it once when the rest of its cool-down runs out", async () => {
        const { product, row } = await restingOnAsking();
        vi.useFakeTimers();
        const { adopted, cli } = await adoptAfterRestart(row, product.id, false);
        expect(adopted.rest?.state).toBe("needs_you");
        expect(adopted.asksFirst).toBe(true);
        // At rest since it came to rest, not since the restart.
        const rested = (await listSessionEvents(row.id)).find((e) => e.type === "status" && (e.payload as { status: string }).status === "idle");
        expect(adopted.statusSince).toBe(Date.parse(rested!.createdAt));

        await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS - 5_000);
        expect(await nudges(row.id)).toBe(0);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await nudges(row.id)).toBe(1);
        expect(adopted.status).toBe("running");

        // It ignores the nudge and ends on asking again: listed, never asked twice.
        cli.push(said("As I said, SHOP-688 is waiting on you."));
        cli.push(resultMessage());
        await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
        expect(adopted.status).toBe("idle");
        expect(adopted.asksFirst).toBe(false);
        await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS * 3);
        expect(await nudges(row.id)).toBe(1);
      });

      it("does not nudge again a session already nudged before the restart", async () => {
        const { product, row } = await restingOnAsking();
        // The last server nudged it, and it answered still asking.
        await appendSessionEvent(row.id, "ask_nudged", {});
        await appendSessionEvent(row.id, "status", { status: "running" });
        await appendSessionEvent(row.id, "status", { status: "idle" });
        await appendSessionEvent(row.id, "rest", { ...asking, ms: 0 });
        vi.useFakeTimers();
        const { adopted } = await adoptAfterRestart(row, product.id, false);
        expect(adopted.asksFirst).toBe(false);
        await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS * 3);
        expect(await nudges(row.id)).toBe(1);

        // Nor after a second install in a row, whose adopt wrote `idle` again.
        const again = await adoptAfterRestart(row, product.id, false);
        expect(again.adopted.asksFirst).toBe(false);
        await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS * 3);
        expect(await nudges(row.id)).toBe(1);
      });

      it("does not nudge again across carried rests after the nudge (AFK-998)", async () => {
        const { product, row } = await restingOnAsking();
        await appendSessionEvent(row.id, "ask_nudged", {});
        await appendSessionEvent(row.id, "status", { status: "running" });
        await appendSessionEvent(row.id, "status", { status: "idle" });
        await appendSessionEvent(row.id, "rest", { ...asking, ms: 0 });
        // Two peers' messages since, each carried on the rest it answered on.
        for (let i = 0; i < 2; i++) {
          await appendSessionEvent(row.id, "status", { status: "running" });
          await appendSessionEvent(row.id, "status", { status: "idle" });
          await appendSessionEvent(row.id, "rest", { ...asking, carried: true, startedBy: "peer", ms: 0 });
        }
        vi.useFakeTimers();
        const { adopted } = await adoptAfterRestart(row, product.id, false);
        expect(adopted.asksFirst).toBe(false);
        await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS * 3);
        expect(await nudges(row.id)).toBe(1);
      });

      it("nudges again where a turn since was judged a new ask", async () => {
        const { product, row } = await restingOnAsking();
        await appendSessionEvent(row.id, "ask_nudged", {});
        await appendSessionEvent(row.id, "status", { status: "running" });
        await appendSessionEvent(row.id, "status", { status: "idle" });
        await appendSessionEvent(row.id, "rest", { ...asking, ms: 0 });
        await appendSessionEvent(row.id, "status", { status: "running" });
        await appendSessionEvent(row.id, "status", { status: "idle" });
        await appendSessionEvent(row.id, "rest", { ...asking, carried: true, startedBy: "peer", ms: 0 });
        // The peer's turn's judgement: something new put to the user.
        await appendSessionEvent(row.id, "rest", { state: "needs_you", line: "asks whether to rebase", startedBy: "peer", ms: 900 });
        vi.useFakeTimers();
        vi.setSystemTime(Date.now() + INBOX_STUCK_COOL_MS * 2);
        const { adopted } = await adoptAfterRestart(row, product.id, false);
        expect(adopted.asksFirst).toBe(true);
        await vi.advanceTimersByTimeAsync(ADOPTED_VIEWERS_BACK_MS + 1_000);
        expect(await nudges(row.id)).toBe(2);
      });

      it("never re-arms the nudge's own turn, adopted midway", async () => {
        const { product, row } = await restingOnAsking();
        await appendSessionEvent(row.id, "ask_nudged", {});
        await appendSessionEvent(row.id, "status", { status: "running" });
        vi.useFakeTimers();
        const { adopted, cli } = await adoptAfterRestart(row, product.id, true);
        expect(adopted.status).toBe("running");
        cli.push(said("SHOP-688 is still waiting on you."));
        cli.push(resultMessage());
        await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
        expect(adopted.status).toBe("idle");
        expect(adopted.asksFirst).toBe(false);
        await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS * 3);
        expect(await nudges(row.id)).toBe(1);
      });

      it("does not nudge one whose last turn was the user's, or a stall", async () => {
        const first = await restingOnAsking();
        await setSessionPresence(first.row.id, { presentFor: 0, typedIntoTurn: false, lastTurnUsers: true });
        const second = await restingOnAsking();
        await appendSessionEvent(second.row.id, "rest", { state: "stalled", line: "no progress", ms: 0 });
        vi.useFakeTimers();
        const a = await adoptAfterRestart(first.row, first.product.id, false);
        const b = await adoptAfterRestart(second.row, second.product.id, false);
        expect(a.adopted.asksFirst).toBe(false);
        expect(b.adopted.asksFirst).toBe(false);
        await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS * 3);
        expect(await nudges(first.row.id)).toBe(0);
        expect(await nudges(second.row.id)).toBe(0);
      });

      it("spaces out the nudges of sessions whose cool-down ran out before the restart", async () => {
        const first = await restingOnAsking();
        const second = await restingOnAsking();
        vi.useFakeTimers();
        // Both came to rest long before this install.
        vi.setSystemTime(Date.now() + INBOX_STUCK_COOL_MS * 10);
        await adoptAfterRestart(first.row, first.product.id, false);
        await adoptAfterRestart(second.row, second.product.id, false);
        // Not before a page that had it on screen could be back (AFK-998).
        await vi.advanceTimersByTimeAsync(ADOPTED_VIEWERS_BACK_MS - 1_000);
        expect([await nudges(first.row.id), await nudges(second.row.id)]).toEqual([0, 0]);
        await vi.advanceTimersByTimeAsync(2_000);
        expect([await nudges(first.row.id), await nudges(second.row.id)]).toEqual([1, 0]);
        await vi.advanceTimersByTimeAsync(ADOPTED_NUDGE_SPACING_MS);
        expect([await nudges(first.row.id), await nudges(second.row.id)]).toEqual([1, 1]);
      });

      /* AFK-998: an install while it is on screen; the page reconnects to the new server. */
      it("waits for the viewer a page brings back after an install, and nudges a cool-down after it leaves", async () => {
        const { product, row } = await restingOnAsking();
        vi.useFakeTimers();
        vi.setSystemTime(Date.now() + INBOX_STUCK_COOL_MS * 10);
        const { adopted } = await adoptAfterRestart(row, product.id, false);
        await vi.advanceTimersByTimeAsync(3_000);
        const leave = adopted.addViewer();
        await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS * 3);
        expect(await nudges(row.id)).toBe(0);
        expect(adopted.asksFirst).toBe(true);
        leave();
        await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS - 1_000);
        expect(await nudges(row.id)).toBe(0);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(await nudges(row.id)).toBe(1);
      });
    });
  });

  it("parks a Do on its own stored card, which reads Needs you, and frees its slot", async () => {
    const { todo, row, cli, asker } = await aDo();
    const result = JSON.parse(await askStoring(asker, { questions: [{ ...QUESTION, for_user: true }], remaining_estimate: 0 }));
    expect(result.deferred).toEqual([QUESTION.question]);
    expect(result.note).toMatch(/wait_for\(\{ sitting: true \}\)/);
    expect(await storedCardsForSession(row.id)).toHaveLength(1);
    cli.push(resultMessage());
    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    expect((await getTodo(todo.id))!.waitOn).toEqual({ kind: "card" });
    expect((await getTodo(todo.id))!.restWhy).toBe("your answer to: Old export");
    // The CLI goes once its prompt stream is closed, and the Do with it.
    cli.close();
    expect(await until(() => !isLiveStatus(asker.status))).toBe(true);
    // Out of the live count the ready sweep holds the cap against.
    expect((await liveTodoSessions(liveSessions.listLive())).some((s) => s.todoId === todo.id)).toBe(false);
  });

  it("delivers the answer to a live Do, and to a parked one by its due revive", async () => {
    const first = await aDo();
    await askStoring(first.asker, { questions: [QUESTION], remaining_estimate: 0 });
    const [q] = await openDeferredQuestionsFor(first.todo.id);
    expect(await answerStoredCard(q.id, ["Keep it"], null)).not.toBeNull();
    expect(await answerDelivery.deliverSittingAnswers(first.todo.id)).toBe(true);
    first.cli.push(resultMessage());
    expect(
      await until(() => first.cli.prompts.some((p) => p.includes('The user answered on its card what you put to them') && p.includes('user picked "Keep it"'))),
    ).toBe(true);
    // Which answer it was (AFK-3594), as an exploration names it to place_item.
    expect(first.cli.prompts.some((p) => p.includes(`user picked "Keep it" (answerId ${q.id})`))).toBe(true);
    expect((await payloads(first.row.id, "sitting_answered"))[0]).toMatchObject({ card: true });
    expect((await payloads(first.row.id, "questions_deferred"))[0]).toMatchObject({ card: true });

    const second = await aDo();
    await askStoring(second.asker, { questions: [QUESTION], remaining_estimate: 0 });
    expect(await answerDelivery.parkOnSitting(second.row.id, second.todo.id)).toBe(true);
    live.delete(second.row.id);
    await appendSessionEvent(second.row.id, "session_ended", { by: "finished" });
    const [parked] = await openDeferredQuestionsFor(second.todo.id);
    expect(await answerStoredCard(parked.id, [], "drop it, nobody uses it")).not.toBeNull();
    expect(await answerDelivery.deliverSittingAnswers(second.todo.id)).toBe(true);
    expect((await getTodo(second.todo.id))!.waitMetAt).not.toBeNull();
    expect(await sessionRevives.reviveRest(second.todo.id)).toBeNull();
    expect(
      await until(() => spawned.some((c) => c.prompts.some((p) => p.includes('user typed: "drop it, nobody uses it"')))),
    ).toBe(true);
  });

  it("revives an ended exploration with the answer to its stored card", async () => {
    const { row, exploration } = await anExploration();
    await askStoring(exploration, { questions: [QUESTION], remaining_estimate: 0 });
    live.delete(row.id);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    const [q] = await openDeferredQuestionsOfSession(row.id);
    expect(await answerStoredCard(q.id, ["Nope"], null)).toBeNull();
    expect(await answerStoredCard(q.id, ["Drop it"], null)).not.toBeNull();
    expect(await answerDelivery.deliverOriginAnswers(row.id)).toBe(true);
    expect(
      await until(() => spawned.some((c) => c.prompts.some((p) => p.includes("on its card") && p.includes('user picked "Drop it"')))),
    ).toBe(true);
    expect(await storedCardsForSession(row.id)).toEqual([]);
  });

  /* AFK-1905: on a sitting product the passes', the design roles' and the
     product manager's questions are stored cards, as everyone else's are;
     AFK-687 staged them at the sitting until then. */
  it("cards a pass's, a role's and the product manager's stored question on a sitting product, and stages none", async () => {
    const product = await createProduct(`A staging product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const deck = await createDeck(product.id);
    const ops = await createSession("product", product.id, "Ops", "ops_manager");
    const pass = await createSession("product", product.id, "Codebase pass", "architecture");
    const lead = await createSession("product", product.id, "Lead", "tech_lead");
    const pm = await createSession("product", product.id, "PM", "product_manager");
    await sessionStoredCards.storeOriginQuestions(pass.id, product.id, [{ ...QUESTION, question: "The pass's?" }]);
    await sessionStoredCards.storeOriginQuestions(lead.id, product.id, [{ ...QUESTION, question: "The lead's?" }]);
    await sessionStoredCards.storeOriginQuestions(pm.id, product.id, [{ ...QUESTION, question: "The product manager's?" }]);
    await sessionStoredCards.storeOriginQuestions(ops.id, product.id, [QUESTION]);
    expect(await storedCardsForSession(ops.id)).toMatchObject([{ question: QUESTION.question }]);
    expect(await storedCardsForSession(pass.id)).toMatchObject([{ question: "The pass's?" }]);
    expect(await storedCardsForSession(lead.id)).toMatchObject([{ question: "The lead's?" }]);
    expect(await storedCardsForSession(pm.id)).toMatchObject([{ question: "The product manager's?" }]);
    await openSitting(product.id);
    expect(await listSlidesForDeckForTest(deck.id)).toEqual([]);
  });

  /* AFK-893: a live card in a turn the user started, left open past
     ROUTE_PARK_MS with nobody watching, goes as an off-turn card does. */
  describe("a live card the user walked away from", () => {
    /** A Do idle after its kickoff, then typed into: the user is in the turn that raises the card. */
    async function aDoTypedInto() {
      const made = await aDo();
      made.cli.push(resultMessage());
      expect(await until(() => made.asker.status === "idle")).toBe(true);
      await made.asker.sendUserMessage("ask me about the export");
      await livePresence.userJoined(made.row.id);
      return made;
    }

    afterEach(() => {
      delete process.env.AFK_ROUTE_PARK_MS;
    });

    it("is stored at the bound with no viewer, says the user stepped away, and its Do parks and leaves the live count", async () => {
      const { todo, row, cli, asker } = await aDoTypedInto();
      const call = asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
      expect(await until(() => asker.status === "awaiting_permission")).toBe(true);
      expect(await storedCardsForSession(row.id)).toEqual([]);
      expect(await asker.storeCardAway(Date.now() + ROUTE_PARK_MS - 60_000)).toBe(false);
      expect(await asker.storeCardAway(Date.now() + ROUTE_PARK_MS)).toBe(true);

      const result = JSON.parse(await call);
      expect(result.deferred).toEqual([QUESTION.question]);
      expect(result.steppedAway).toBe(true);
      expect(result.note).toMatch(/^The user stepped away/);
      expect(result.note).toMatch(/not declined/);
      expect(result.note).toMatch(/wait_for\(\{ sitting: true \}\)/);
      expect(asker.pendingPermission).toBeNull();
      expect(livePresence.userPresent(row.id)).toBe(false);
      expect(await storedCardsForSession(row.id)).toMatchObject([{ question: QUESTION.question, header: "Old export" }]);
      expect((await payloads(row.id, "permission_resolved")).at(-1)).toMatchObject({ gone: true, steppedAway: true });
      expect((await payloads(row.id, "questions_deferred")).at(-1)).toMatchObject({ card: true, steppedAway: true });

      // The turn ends on a stored card, and the floor parks the Do.
      cli.push(resultMessage());
      expect(await until(() => cli.promptStreamEnded)).toBe(true);
      expect((await getTodo(todo.id))!.waitOn).toEqual({ kind: "card" });
      cli.close();
      expect(await until(() => !isLiveStatus(asker.status))).toBe(true);
      expect((await liveTodoSessions(liveSessions.listLive())).some((s) => s.todoId === todo.id)).toBe(false);
    });

    it("is never stored while a viewer has it on screen, and is once the last one leaves past the bound", async () => {
      process.env.AFK_ROUTE_PARK_MS = "30";
      const { row, asker } = await aDoTypedInto();
      const first = asker.addViewer();
      const second = asker.addViewer();
      const call = asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
      expect(await until(() => asker.status === "awaiting_permission")).toBe(true);
      await new Promise((r) => setTimeout(r, 120));
      expect(await asker.storeCardAway(Date.now() + ROUTE_PARK_MS)).toBe(false);
      expect(asker.status).toBe("awaiting_permission");
      first();
      await new Promise((r) => setTimeout(r, 60));
      expect(asker.status).toBe("awaiting_permission");
      expect(await storedCardsForSession(row.id)).toEqual([]);
      // The last viewer leaving a card already past the bound stores it then.
      second();
      expect(JSON.parse(await call)).toMatchObject({ deferred: [QUESTION.question], steppedAway: true });
      expect(await storedCardsForSession(row.id)).toHaveLength(1);
    });

    it("is stored by its own clock, which AFK_ROUTE_PARK_MS shortens", async () => {
      process.env.AFK_ROUTE_PARK_MS = "30";
      const { row, asker } = await aDoTypedInto();
      const result = JSON.parse(await asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 }));
      expect(result).toMatchObject({ deferred: [QUESTION.question], steppedAway: true });
      expect(await storedCardsForSession(row.id)).toHaveLength(1);
    });

    it("brings the stored answer to the parked Do by its due revive, as any stored card's", async () => {
      const { todo, row, asker } = await aDoTypedInto();
      const call = asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
      expect(await until(() => asker.status === "awaiting_permission")).toBe(true);
      expect(await asker.storeCardAway(Date.now() + ROUTE_PARK_MS)).toBe(true);
      await call;
      expect(await answerDelivery.parkOnSitting(row.id, todo.id)).toBe(true);
      live.delete(row.id);
      await appendSessionEvent(row.id, "session_ended", { by: "finished" });
      const [q] = await openDeferredQuestionsFor(todo.id);
      expect(await answerStoredCard(q.id, ["Drop it"], null)).not.toBeNull();
      expect(await answerDelivery.deliverSittingAnswers(todo.id)).toBe(true);
      expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
      expect(
        await until(() =>
          spawned.some((c) => c.prompts.some((p) => p.includes(QUESTION.question) && p.includes("Drop it"))),
        ),
      ).toBe(true);
      expect(await storedCardsForSession(row.id)).toEqual([]);
    });

    it("stores a command card the same way, saying the user stepped away and nothing has run", async () => {
      const { row, asker } = await aDoTypedInto();
      const call = asker.requestCommand({
        title: "Generate the root token",
        why: "Only you hold the unseal keys.",
        command: "touch /tmp/placed",
        productId: "prod-1",
        ref: "AFK-1",
      });
      expect(await until(() => asker.status === "awaiting_permission")).toBe(true);
      expect(await asker.storeCardAway(Date.now() + ROUTE_PARK_MS)).toBe(true);
      const result = JSON.parse(await call);
      expect(result.stored).toBe(true);
      expect(result.note).toMatch(/^The user stepped away/);
      expect(result.note).toMatch(/not declined it, and nothing has run/);
      const [card] = await storedCardsForSession(row.id);
      expect(result.id).toBe(card.id);
      expect(card).toMatchObject({ command: { command: "touch /tmp/placed" } });
    });

    /* AFK-3107: only a page someone is using counts as watching. An idle
       page's stream (`?idle=1`) and a session's browser are relayed the
       transcript, and count as nobody: the buzz goes, the card is stored by
       its clock, the Inbox is not marked seen, and nobody is here now. */
    describe("on a stream nobody is using (AFK-3107)", () => {
      const HEADLESS = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/130.0.0.0 Safari/537.36";
      const SESSION_BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 afk-session";

      async function ada() {
        const { signInPerson } = await import("./store/bound/people");
        return await signInPerson({ issuer: "https://idp.example", subject: `ada-${crypto.randomUUID()}`, name: "Ada" });
      }

      /** A card raised in the user's turn, with its buzz's predicate. */
      async function raised(asker: LiveSession) {
        vi.mocked(notifySessionBlocked).mockClear();
        const call = asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
        expect(await until(() => asker.status === "awaiting_permission")).toBe(true);
        const warrant = vi.mocked(notifySessionBlocked).mock.calls.at(-1)![2] as () => unknown;
        return { call, warrant };
      }

      for (const [what, opts] of [
        ["an idle page", { idle: true }],
        ["a session's browser", { agent: SESSION_BROWSER }],
        ["a headless browser", { agent: HEADLESS }],
      ] as const) {
        it(`buzzes, stores the card by its clock and marks nothing seen with only ${what} on it`, async () => {
          process.env.AFK_ROUTE_PARK_MS = "30";
          const person = await ada();
          const { row, asker } = await aDoTypedInto();
          const close = await streamOn(row.id, { ...opts, personId: person.id });
          const { call, warrant } = await raised(asker);
          expect(await warrant()).toBeNull();
          expect(asker.addresseeWatching).toBe(false);
          expect(livePresence.isWatched(row.id)).toBe(false);
          expect(hereNow(row.id)).toEqual([]);
          expect(JSON.parse(await call)).toMatchObject({ deferred: [QUESTION.question], steppedAway: true });
          expect(await storedCardsForSession(row.id)).toHaveLength(1);
          await close();
        });
      }

      it("withholds the buzz and keeps the card while the page is in use, as before", async () => {
        process.env.AFK_ROUTE_PARK_MS = "30";
        const person = await ada();
        const { row, asker } = await aDoTypedInto();
        const close = await streamOn(row.id, { personId: person.id });
        const { call, warrant } = await raised(asker);
        expect(await warrant()).toBe("viewer");
        expect(livePresence.isWatched(row.id)).toBe(true);
        expect(hereNow(row.id)).toEqual([{ id: person.id, name: "Ada" }]);
        await new Promise((r) => setTimeout(r, 120));
        expect(await storedCardsForSession(row.id)).toEqual([]);
        // The page going idle is the in-use stream closing for an idle one.
        const idle = await streamOn(row.id, { idle: true, personId: person.id });
        await close();
        // Past the bound, so stored at once: the user stepped away from it.
        expect(await warrant()).not.toBe("viewer");
        expect(hereNow(row.id)).toEqual([]);
        expect(JSON.parse(await call)).toMatchObject({ deferred: [QUESTION.question], steppedAway: true });
        await idle();
      });
    });
  });

  /* AFK-890: a command handed over in a turn the user did not start is a
     stored card too — AFK-587's decision 1, which AFK-588 built for
     questions only. */
  describe("a command handed over in a turn the user didn't start", () => {
    // Off-turn, a command says why it is the user's and what was tried
    // (AFK-7220); this product has no ops manager, so it is stored as before.
    const COMMAND = {
      title: "Generate the root token",
      why: "Only you hold the unseal keys.",
      command: "touch /tmp/placed",
      productId: "prod-1",
      ref: "AFK-1",
      why_yours: "Always the user's own hand: the unseal keys",
      tried: "No session holds an unseal key, and OpenBao issues none to software",
    };

    it("keeps then and paste_back on the stored card (AFK-6414)", async () => {
      const { row, asker } = await aDo();
      await asker.requestCommand({ ...COMMAND, then: "Paste the token it prints on Settings as fixture-root", paste_back: true });
      const [card] = await storedCardsForSession(row.id);
      expect(card.command).toMatchObject({ then: "Paste the token it prints on Settings as fixture-root", pasteBack: true });
    });

    it("is refused without why_yours and tried, naming both, and stores nothing (AFK-7220)", async () => {
      const { row, asker } = await aDo();
      const { why_yours: _y, tried: _t, ...old } = COMMAND;
      await expect(asker.requestCommand(old)).rejects.toThrow(/needs why_yours and tried, and this call has no why_yours and no tried/);
      await expect(asker.requestCommand({ ...old, why_yours: COMMAND.why_yours })).rejects.toThrow(/this call has no tried\./);
      expect(await openDeferredQuestionsOfSession(row.id)).toEqual([]);
    });

    it("is stored, returns at once, and its Do parks and leaves the live count", async () => {
      const { todo, row, cli, asker } = await aDo();
      const result = JSON.parse(await asker.requestCommand(COMMAND));
      expect(result.stored).toBe(true);
      expect(result.note).toMatch(/Nothing has run/);
      expect(result.note).toMatch(/wait_for\(\{ sitting: true \}\)/);
      expect(asker.status).not.toBe("awaiting_permission");
      expect((await listSessionEvents(row.id)).some((e) => e.type === "permission_request")).toBe(false);
      const [card] = await storedCardsForSession(row.id);
      expect(card).toMatchObject({ question: COMMAND.title, command: { command: COMMAND.command, ref: "AFK-1" } });
      expect(result.id).toBe(card.id);
      expect((await payloads(row.id, "command_deferred"))[0]).toMatchObject({ id: card.id, card: true });

      // The floor parks it, as after a stored question.
      cli.push(resultMessage());
      expect(await until(() => cli.promptStreamEnded)).toBe(true);
      expect((await getTodo(todo.id))!.waitOn).toEqual({ kind: "card" });
      cli.close();
      expect(await until(() => !isLiveStatus(asker.status))).toBe(true);
      expect((await liveTodoSessions(liveSessions.listLive())).some((s) => s.todoId === todo.id)).toBe(false);
    });

    it("still parks on the slot in a turn the user started", async () => {
      const { row, cli, asker } = await aDo();
      cli.push(resultMessage());
      expect(await until(() => asker.status === "idle")).toBe(true);
      await asker.sendUserMessage("hand me the command");
      await livePresence.userJoined(row.id);
      const call = asker.requestCommand(COMMAND);
      expect(await until(() => asker.status === "awaiting_permission")).toBe(true);
      expect(asker.pendingPermission!.toolName).toBe("mcp__harness__request_command");
      expect(await openDeferredQuestionsOfSession(row.id)).toEqual([]);
      await asker.resolvePermission(asker.pendingPermission!.requestId, true, undefined, { ran: true });
      expect(JSON.parse(await call)).toMatchObject({ ran: true });
    });

    it("brings Done with a note to a parked Do by its due revive, as the live card's result reads", async () => {
      const { todo, row, asker } = await aDo();
      await asker.requestCommand(COMMAND);
      expect(await answerDelivery.parkOnSitting(row.id, todo.id)).toBe(true);
      live.delete(row.id);
      await appendSessionEvent(row.id, "session_ended", { by: "finished" });
      const [q] = await openDeferredQuestionsFor(todo.id);
      expect(await answerStoredCard(q.id, ["Done"], "it printed a token")).not.toBeNull();
      expect(await answerDelivery.deliverSittingAnswers(todo.id)).toBe(true);
      // Due, and revived by the sweep's route inside the caps, not at once.
      expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
      expect(spawned).toHaveLength(0);
      expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
      expect(
        await until(() =>
          spawned.some((c) =>
            c.prompts.some(
              (p) => p.includes('- Command: "touch /tmp/placed"') && p.includes('"ran":true') && p.includes("it printed a token"),
            ),
          ),
        ),
      ).toBe(true);
      expect(await storedCardsForSession(row.id)).toEqual([]);
    });

    it("brings Didn't with a note to a parked Do the same way", async () => {
      const { todo, row, asker } = await aDo();
      await asker.requestCommand(COMMAND);
      expect(await answerDelivery.parkOnSitting(row.id, todo.id)).toBe(true);
      live.delete(row.id);
      await appendSessionEvent(row.id, "session_ended", { by: "finished" });
      const [q] = await openDeferredQuestionsFor(todo.id);
      expect(await answerStoredCard(q.id, ["Didn't run it"], "not on a Friday")).not.toBeNull();
      expect(await answerDelivery.deliverSittingAnswers(todo.id)).toBe(true);
      expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
      expect(
        await until(() =>
          spawned.some((c) => c.prompts.some((p) => p.includes('"ran":false') && p.includes("not on a Friday"))),
        ),
      ).toBe(true);
    });

    it("brings Done and Didn't to a live session that is not a Do by message", async () => {
      const { row, cli, exploration } = await anExploration();
      const result = JSON.parse(await exploration.requestCommand(COMMAND));
      expect(result.note).toMatch(/end your turn/);
      const [q] = await openDeferredQuestionsOfSession(row.id);
      expect(await answerStoredCard(q.id, ["Done"], "done it")).not.toBeNull();
      expect(await answerDelivery.deliverOriginAnswers(row.id)).toBe(true);
      // As the turn that placed it ends, never into it (AFK-945).
      cli.push(resultMessage());
      expect(
        await until(() => cli.prompts.some((p) => p.includes('"ran":true') && p.includes("done it"))),
      ).toBe(true);

      await exploration.requestCommand({ ...COMMAND, title: "Again" });
      const [again] = await openDeferredQuestionsOfSession(row.id);
      expect(await answerStoredCard(again.id, ["Didn't run it"], "no")).not.toBeNull();
      expect(await answerDelivery.deliverOriginAnswers(row.id)).toBe(true);
      cli.push(resultMessage());
      expect(await until(() => cli.prompts.some((p) => p.includes('"ran":false') && p.includes('"Again"')))).toBe(true);
      expect(spawned).toHaveLength(0);
    });

    it("is its own Inbox item, not a stuck session, and never a slide on a sitting product", async () => {
      const { todo, row, asker } = await aDo();
      await asker.requestCommand(COMMAND);
      const inbox = await readInbox();
      const item = inbox.items.find((i) => i.key === `questions:${todo.id}`);
      expect(item).toMatchObject({ kind: "question", question: { command: { command: COMMAND.command } } });
      expect(inbox.items.some((i) => i.kind === "stuck" && i.stuck?.todoId === todo.id)).toBe(false);
      expect(await storedCardsForSession(row.id)).toHaveLength(1);

      const product = await createProduct(`A sitting product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      await setProductRole(product.id, "product_manager", true);
      const deck = await createDeck(product.id);
      const pass = await createSession("product", product.id, "Codebase pass", "architecture");
      await sessionStoredCards.deferOriginCommand(pass.id, product.id, { ...COMMAND, productId: product.id });
      await openSitting(product.id);
      expect((await listSlidesForDeckForTest(deck.id)).filter((s) => s.kind === "question")).toEqual([]);
      expect(await storedCardsForSession(pass.id)).toMatchObject([{ command: { command: COMMAND.command } }]);
    });
  });

  /* AFK-7504: a call through afk-tool runs in a shell call, which can't hold
     a live card, so what it asks is stored even in a turn the user is in,
     and they answer it in the panel's foot. */
  describe("a call through afk-tool, whoever is in the turn", () => {
    const COMMAND = {
      title: "Generate the root token",
      why: "Only you hold the unseal keys.",
      command: "touch /tmp/placed",
      productId: "prod-1",
      ref: "AFK-1",
      why_yours: "Always the user's own hand: the unseal keys",
      tried: "No session holds an unseal key, and OpenBao issues none to software",
    };
    const DELIVERY = { kind: "delivery" as const, product: "p", target: "prd", version: "abc1234def", changeSet: "[image] api sha256:1", what: "the api" };

    /** A live Do in a turn the user started and is in. */
    async function aDoTheUserIsIn() {
      const d = await aDo();
      d.cli.push(resultMessage());
      expect(await until(() => d.asker.status === "idle")).toBe(true);
      await d.asker.sendUserMessage("go on");
      await livePresence.userJoined(d.row.id);
      expect(livePresence.userPresent(d.row.id)).toBe(true);
      return d;
    }

    it("stores a question at once, says why, and brings the answer given in the panel to the live Do as a message", async () => {
      const { todo, row, cli, asker } = await aDoTheUserIsIn();
      const result = JSON.parse(await viaCommand(() => askStoring(asker, { questions: [QUESTION], remaining_estimate: 0 })));
      expect(result.deferred).toEqual([QUESTION.question]);
      expect(result.note).toMatch(/^A call through afk-tool can't hold a live card, so nobody here settled these and they wait as a stored card: a person in this conversation answers it in this session's panel/);
      expect(result.note).toContain("wait_for({ sitting: true })");
      expect(asker.status).not.toBe("awaiting_permission");
      expect(await payloads(row.id, "permission_request")).toEqual([]);
      // The panel's foot draws the stored card, which the person answers there.
      const [card] = await storedCardsForSession(row.id);
      expect(card).toMatchObject({ question: QUESTION.question });
      // Activity and the Inbox read it as they read a parked Do's stored card.
      const [listed] = await liveStatus.withLiveStatus([row]);
      expect(listed.asks).toBe(1);
      expect((await readInbox()).items.find((i) => i.key === `questions:${todo.id}`)).toMatchObject({ kind: "question" });
      expect(await answerStoredCard(card.id, ["Keep it"], null)).not.toBeNull();
      expect(await answerDelivery.deliverSittingAnswers(todo.id)).toBe(true);
      cli.push(resultMessage());
      expect(await until(() => cli.prompts.some((p) => p.includes('user picked "Keep it"')))).toBe(true);
    });

    it("leaves the same question from the engine's own MCP client on the live card", async () => {
      const { row, asker } = await aDoTheUserIsIn();
      void asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 });
      await drain();
      expect(await until(() => asker.status === "awaiting_permission")).toBe(true);
      expect(await openDeferredQuestionsOfSession(row.id)).toEqual([]);
    });

    it("stores a command at once, saying so, where the live card would have held it", async () => {
      const { row, asker } = await aDoTheUserIsIn();
      const result = JSON.parse(await viaCommand(() => asker.requestCommand(COMMAND)));
      expect(result.stored).toBe(true);
      expect(result.note).toMatch(/^A call through afk-tool can't hold a live card, so this command waits as a stored card/);
      expect(asker.status).not.toBe("awaiting_permission");
      expect(await storedCardsForSession(row.id)).toMatchObject([{ question: COMMAND.title, command: { command: COMMAND.command } }]);
    });

    it("stores a delivery's card at once, writing nothing, where the live card would have held it", async () => {
      const { row, asker } = await aDoTheUserIsIn();
      const verdict = await viaCommand(() => asker.approveProposal(DELIVERY_TOOL, DELIVERY));
      expect(verdict.approved).toBe(false);
      expect(JSON.parse(verdict.stored!).note).toMatch(/^A call through afk-tool can't hold a live card, so this waits as a stored card \("Deliver abc1234 to prd on p"\)/);
      expect(await storedCardsForSession(row.id)).toMatchObject([{ card: { tool: DELIVERY_TOOL } }]);
    });

    it("refuses a signed document's change on a Do's call too, in words true of the call, writing nothing", async () => {
      const { row } = await aDoTheUserIsIn();
      // From the engine's own client a Do's change goes to the card, as it always has.
      expect(await policyCardRefusal(row.id, "edit")).toBeNull();
      expect(await viaCommand(() => policyCardRefusal(row.id, "edit"))).toBe(
        "a call through afk-tool can't hold the live card a signed document's change needs, so nothing was written. File it as a trust todo with file_trust (or redraft one with draft_amendment): the user's Inbox shows the exact edit, and their Accept there writes it.",
      );
      expect(await viaCommand(() => policyCardRefusal(row.id, "edit", "Quality register"))).toMatch(
        /^a call through afk-tool can't hold the live card a signed document's change needs, so nothing was written\. Where this product's tech lead is on, hand it the exact wording as a loose end/,
      );
    });
  });

  describe("a delivery or a declared tool card in a turn the user didn't start (AFK-891)", () => {
    /** A Do whose product has a prd step for a tool, with its harness surface's tool card parked through the Do. */
    async function aDoWithActions() {
      const d = await aDo();
      await createProductRepo(d.product.id, "compose");
      await putDeliveryTarget(d.product.id, "prd", {
        kind: "kubernetes",
        pointer: { repo: "compose", branch: "prd" },
        sync: { by: "afk", context: "colima", namespace: "p-prd", credential: null },
        registry: null,
        config: null,
        migrations: null,
        health: null,
      });
      const tools = await productTools(d.product.id, d.row.id, d.todo.id, { approveTool: (card) => d.asker.approveProposal(DECLARED_TOOL_CARD, card) });
      const setTool = tools.find((t) => t.name === "set_tool")!;
      const declare = async () => (await setTool.run({ name: "promote", spec: toolSpec(["backup", "--now"]) } as never)) as string;
      const promote = async () => getDeclaredTool(d.product.id, "promote");
      return { ...d, declare, promote };
    }
    function toolSpec(command: string[]) {
      return {
        description: "Takes a backup of prd",
        workload: "deployment/web",
        container: null,
        command,
        args: {},
        steps: [{ step: "prd", context: null, namespace: null, credential: null, jobs: ["ops_manager"] }],
      };
    }
    const DELIVERY = { kind: "delivery" as const, product: "p", target: "prd", version: "abc1234def", changeSet: "[image] api sha256:1", what: "the api" };

    it("stores a tool's declaration, writes nothing, and its Do parks and leaves the live count", async () => {
      const { todo, row, cli, asker, declare, promote } = await aDoWithActions();
      const result = JSON.parse(await declare());
      expect(result).toMatchObject({ stored: true });
      expect(result.note).toMatch(/Nothing was written/);
      expect(result.note).toMatch(/wait_for\(\{ sitting: true \}\)/);
      expect(await promote()).toBeNull();
      expect(asker.status).not.toBe("awaiting_permission");
      expect((await listSessionEvents(row.id)).some((e) => e.type === "permission_request")).toBe(false);
      const [card] = await storedCardsForSession(row.id);
      expect(card).toMatchObject({
        id: result.id,
        question: expect.stringMatching(/^Declare the tool promote on /),
        card: { tool: DECLARED_TOOL_CARD, proposal: { kind: "declaration", action: "declare", name: "promote" } },
      });
      expect((await payloads(row.id, "card_deferred"))[0]).toMatchObject({ id: card.id, toolName: DECLARED_TOOL_CARD });
      const inbox = await readInbox();
      expect(inbox.items.find((i) => i.key === `questions:${todo.id}`)).toMatchObject({ kind: "question", question: { card: { tool: DECLARED_TOOL_CARD } } });
      expect(inbox.items.some((i) => i.kind === "stuck" && i.stuck?.todoId === todo.id)).toBe(false);

      cli.push(resultMessage());
      expect(await until(() => cli.promptStreamEnded)).toBe(true);
      expect((await getTodo(todo.id))!.waitOn).toEqual({ kind: "card" });
      cli.close();
      expect(await until(() => !isLiveStatus(asker.status))).toBe(true);
      expect((await liveTodoSessions(liveSessions.listLive())).some((s) => s.todoId === todo.id)).toBe(false);
    });

    it("still parks on the slot in a turn the user started", async () => {
      const { row, cli, asker, declare, promote } = await aDoWithActions();
      cli.push(resultMessage());
      expect(await until(() => asker.status === "idle")).toBe(true);
      await asker.sendUserMessage("declare it");
      await livePresence.userJoined(row.id);
      const call = declare();
      expect(await until(() => asker.status === "awaiting_permission")).toBe(true);
      expect(asker.pendingPermission!.toolName).toBe(DECLARED_TOOL_CARD);
      expect(await openDeferredQuestionsOfSession(row.id)).toEqual([]);
      await asker.resolvePermission(asker.pendingPermission!.requestId, true);
      await call;
      expect(await promote()).toMatchObject({ spec: { command: ["backup", "--now"] } });
    });

    it("is stored once its live card sits past the bound with nobody watching, and writes nothing (AFK-893)", async () => {
      const { row, cli, asker, declare, promote } = await aDoWithActions();
      cli.push(resultMessage());
      expect(await until(() => asker.status === "idle")).toBe(true);
      await asker.sendUserMessage("declare it");
      await livePresence.userJoined(row.id);
      const call = declare();
      expect(await until(() => asker.status === "awaiting_permission")).toBe(true);
      expect(await asker.storeCardAway(Date.now() + ROUTE_PARK_MS)).toBe(true);
      const result = JSON.parse(await call);
      expect(result).toMatchObject({ stored: true });
      expect(result.note).toMatch(/^The user stepped away/);
      expect(result.note).toMatch(/not declined it, and nothing was written/);
      expect(await promote()).toBeNull();
      const [card] = await storedCardsForSession(row.id);
      expect(card).toMatchObject({ id: result.id, card: { tool: DECLARED_TOOL_CARD } });
      expect((await payloads(row.id, "card_deferred")).at(-1)).toMatchObject({ steppedAway: true });
    });

    it("brings Accept to the parked Do by its due revive, and the identical call then writes once, without a card", async () => {
      const { todo, row, asker, declare, promote } = await aDoWithActions();
      await declare();
      expect(await answerDelivery.parkOnSitting(row.id, todo.id)).toBe(true);
      const [q] = await openDeferredQuestionsFor(todo.id);
      expect(await answerStoredCard(q.id, ["Accept"], null)).not.toBeNull();
      live.delete(row.id);
      await appendSessionEvent(row.id, "session_ended", { by: "finished" });
      expect(await answerDelivery.deliverSittingAnswers(todo.id)).toBe(true);
      expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
      expect(
        await until(() =>
          spawned.some((c) => c.prompts.some((p) => p.includes("- Card: \"Declare the tool promote") && p.includes('"approved":true') && p.includes("same call again"))),
        ),
      ).toBe(true);

      // The revived Do, still in a turn the platform started, makes the call again.
      live.set(row.id, asker);
      expect(JSON.parse(await declare())).toMatchObject({ approved: true, tool: "promote" });
      expect(await promote()).toMatchObject({ spec: { command: ["backup", "--now"] } });
      expect((await getDeferredQuestion(q.id))!.cardUsedAt).not.toBeNull();
      expect((await listSessionEvents(row.id)).some((e) => e.type === "permission_request")).toBe(false);
    });

    it("refuses the call after an Accept where what it changes moved meanwhile, writing nothing, and spends the Accept", async () => {
      const { product, todo, row, asker, declare, promote } = await aDoWithActions();
      await declare();
      const [q] = await openDeferredQuestionsFor(todo.id);
      await answerStoredCard(q.id, ["Accept"], null);
      // Someone declares it differently while the card waited.
      await putDeclaredTool(product.id, "promote", toolSpec(["backup", "--later"]));
      await expect(declare()).rejects.toThrow(/not what they accepted.*Nothing was written/);
      expect(await promote()).toMatchObject({ spec: { command: ["backup", "--later"] } });
      expect((await getDeferredQuestion(q.id))!.cardUsedAt).not.toBeNull();
      // Proposed again, it is a card of its own.
      expect(JSON.parse(await declare())).toMatchObject({ stored: true });
      expect(await openDeferredQuestionsOfSession(row.id)).toHaveLength(1);
      void asker;
    });

    it("brings Decline's reason to the session, and the identical call reads the live card's no", async () => {
      const { row, cli, exploration } = await anExploration();
      const stored = JSON.parse((await exploration.approveProposal(DELIVERY_TOOL, DELIVERY)).stored!);
      expect(stored.note).toMatch(/end your turn/);
      // No role, so the identical call follows the Accept, as before (AFK-12333).
      expect(stored.note).toMatch(/After an Accept, make this same call again/i);
      const [q] = await openDeferredQuestionsOfSession(row.id);
      expect(q.question).toBe("Deliver abc1234 to prd on p");
      expect(await answerStoredCard(q.id, ["Decline"], "not before the release notes")).not.toBeNull();
      expect(await answerDelivery.deliverOriginAnswers(row.id)).toBe(true);
      cli.push(resultMessage());
      expect(
        await until(() => cli.prompts.some((p) => p.includes('"approved":false') && p.includes("not before the release notes"))),
      ).toBe(true);
      expect(await exploration.approveProposal(DELIVERY_TOOL, DELIVERY)).toEqual({ approved: false, reason: "not before the release notes" });
      // Spent: the next identical call is a new card.
      expect((await exploration.approveProposal(DELIVERY_TOOL, DELIVERY)).stored).toBeTruthy();
    });

    it("lets a delivery through exactly once after its Accept", async () => {
      const { row, exploration } = await anExploration();
      await exploration.approveProposal(DELIVERY_TOOL, DELIVERY);
      const [q] = await openDeferredQuestionsOfSession(row.id);
      // Answered by a person, as the Inbox records one past the card's gate.
      const ada = { id: "p-ada", name: "Ada Okafor" };
      await answerDeferredQuestion(q.id, ["Accept"], null, `person:${ada.id}`, ada);
      // Key order is not what makes a proposal the same one.
      const reordered = Object.fromEntries(Object.entries(DELIVERY).reverse());
      const taken = await exploration.approveProposal(DELIVERY_TOOL, reordered as typeof DELIVERY);
      // It carries when the person said yes, and who, read from the stored answer (AFK-3125, AFK-9669).
      const answered = (await getDeferredQuestion(q.id))!;
      expect(answered.answeredBy).toEqual(ada);
      expect(taken).toMatchObject({ approved: true, acceptedAt: answered.answeredAt, by: answered.answeredBy });
      // Held, not spent, until the write it licensed (AFK-2452).
      expect(await getDeferredQuestion(q.id)).toMatchObject({ cardClaim: CARD_HOLDER });
      expect(await taken.held!.spendWith(async () => "written")).toBe("written");
      expect(await getDeferredQuestion(q.id)).toMatchObject({ cardClaim: null, cardUsedAt: expect.any(String) });
      expect((await exploration.approveProposal(DELIVERY_TOOL, DELIVERY)).stored).toBeTruthy();
    });

    it("leaves the Accept for one target standing where the session's next call is another target's, which goes on as with no card (AFK-3074)", async () => {
      const { row, exploration } = await anExploration();
      const STG = { ...DELIVERY, target: "stg", version: "fed4321abc" };
      await exploration.approveProposal(DELIVERY_TOOL, DELIVERY);
      await exploration.approveProposal(DELIVERY_TOOL, STG);
      const cards = await openDeferredQuestionsOfSession(row.id);
      const prd = cards.find((q) => q.question === "Deliver abc1234 to prd on p")!;
      expect(cards.find((q) => q.question === "Deliver fed4321 to stg on p")).toBeTruthy();
      await answerStoredCard(prd.id, ["Accept"], null);
      // The other target's confirming call is put to the user, as it would be with no Accept standing.
      expect((await exploration.approveProposal(DELIVERY_TOOL, STG)).stored).toBeTruthy();
      expect(await getDeferredQuestion(prd.id)).toMatchObject({ cardUsedAt: null });
      // The Accept is then spent by its own identical call, once.
      const taken = await exploration.approveProposal(DELIVERY_TOOL, DELIVERY);
      expect(taken).toMatchObject({ approved: true });
      await withHeld(taken, (spend) => spend(async () => null));
      expect(await getDeferredQuestion(prd.id)).toMatchObject({ cardUsedAt: expect.any(String) });
      expect((await exploration.approveProposal(DELIVERY_TOOL, DELIVERY)).stored).toBeTruthy();
    });

    it("still refuses a changed proposal for the same target, and spends its Accept (AFK-3074)", async () => {
      const { row, exploration } = await anExploration();
      await exploration.approveProposal(DELIVERY_TOOL, DELIVERY);
      const [q] = await openDeferredQuestionsOfSession(row.id);
      await answerStoredCard(q.id, ["Accept"], null);
      await expect(exploration.approveProposal(DELIVERY_TOOL, { ...DELIVERY, version: "0ff1ce0abc" })).rejects.toThrow(/not what they accepted/);
      expect(await getDeferredQuestion(q.id)).toMatchObject({ cardUsedAt: expect.any(String) });
      // Spent: the original call is a card of its own again.
      expect((await exploration.approveProposal(DELIVERY_TOOL, DELIVERY)).stored).toBeTruthy();
    });

    it("takes an Accept whose card's waiters moved since it was drawn, once, with no second card (AFK-2887)", async () => {
      const { product, row, exploration } = await anExploration();
      // Drawn with one todo waiting on the version.
      await exploration.approveProposal(DELIVERY_TOOL, { ...DELIVERY, waiting: [{ ref: "P-1", title: "a todo the version lifts" }] });
      const [q] = await openDeferredQuestionsOfSession(row.id);
      await answerStoredCard(q.id, ["Accept"], null);
      // A Do parked on the version meanwhile, and the first waiter closed: the identical call reads them afresh.
      const taken = await exploration.approveProposal(DELIVERY_TOOL, { ...DELIVERY, waiting: [{ ref: "P-2", title: "a Do parked on the delivery" }] });
      expect(taken).toMatchObject({ approved: true });
      expect(taken.stored).toBeUndefined();
      await withHeld(taken, (spend) => spend(async () => null));
      expect(await getDeferredQuestion(q.id)).toMatchObject({ cardUsedAt: expect.any(String) });
      expect(await deferredQuestionsByText(product.id, "Deliver abc1234 to prd on p")).toHaveLength(1);
    });

    it("takes an Accept drawn with no waiters once a todo waits, and one drawn with waiters once none does (AFK-2887)", async () => {
      const parked = [{ ref: "P-2", title: "a Do parked on the delivery" }];
      const lifted = [{ ref: "P-1", title: "a todo the version lifts" }];
      const pairs: [typeof lifted | undefined, typeof lifted | undefined][] = [[undefined, parked], [lifted, undefined]];
      for (const [drawn, now] of pairs) {
        const { row, exploration } = await anExploration();
        await exploration.approveProposal(DELIVERY_TOOL, { ...DELIVERY, ...(drawn ? { waiting: drawn } : {}) });
        const [q] = await openDeferredQuestionsOfSession(row.id);
        await answerStoredCard(q.id, ["Accept"], null);
        const taken = await exploration.approveProposal(DELIVERY_TOOL, { ...DELIVERY, ...(now ? { waiting: now } : {}) });
        expect(taken).toMatchObject({ approved: true });
        await withHeld(taken, (spend) => spend(async () => null));
      }
    });

    it("still refuses a moved change set or a changed what beside moved waiters, and spends the Accept (AFK-2887)", async () => {
      for (const moved of [{ changeSet: "[image] api sha256:2" }, { what: "the api, and its worker" }]) {
        const { row, exploration } = await anExploration();
        await exploration.approveProposal(DELIVERY_TOOL, DELIVERY);
        const [q] = await openDeferredQuestionsOfSession(row.id);
        await answerStoredCard(q.id, ["Accept"], null);
        await expect(exploration.approveProposal(DELIVERY_TOOL, { ...DELIVERY, ...moved, waiting: [{ ref: "P-2", title: "a Do parked on the delivery" }] })).rejects.toThrow(/not what they accepted/);
        expect(await getDeferredQuestion(q.id)).toMatchObject({ cardUsedAt: expect.any(String) });
      }
    });

    it("leaves an Accept for the identical call where the call that took it fails before its write, and stores no second card (AFK-2452)", async () => {
      const { product, row, exploration } = await anExploration();
      await exploration.approveProposal(DELIVERY_TOOL, DELIVERY);
      const [q] = await openDeferredQuestionsOfSession(row.id);
      await answerStoredCard(q.id, ["Accept"], null);
      const first = await exploration.approveProposal(DELIVERY_TOOL, DELIVERY);
      // The call fails after the take: its write throws, and rolls the spend back with it.
      await expect(withHeld(first, (spend) => spend(async () => { throw new Error("the target could not be read"); }))).rejects.toThrow(/could not be read/);
      expect(await getDeferredQuestion(q.id)).toMatchObject({ cardUsedAt: null, cardClaim: null });
      const again = await exploration.approveProposal(DELIVERY_TOOL, DELIVERY);
      expect(again).toMatchObject({ approved: true });
      expect(again.stored).toBeUndefined();
      await withHeld(again, (spend) => spend(async () => null));
      expect(await getDeferredQuestion(q.id)).toMatchObject({ cardUsedAt: expect.any(String), cardClaim: null });
      expect(await deferredQuestionsByText(product.id, "Deliver abc1234 to prd on p")).toHaveLength(1);
    });

    it("gives back an Accept a server a restart stopped was holding, at takeover, so the retried call goes through without a second card (AFK-2452)", async () => {
      const { product, row, exploration } = await anExploration();
      await exploration.approveProposal(DELIVERY_TOOL, DELIVERY);
      const [q] = await openDeferredQuestionsOfSession(row.id);
      await answerStoredCard(q.id, ["Accept"], null);
      // The old server took it, and stopped before its write.
      expect(await claimDeferredCard(q.id, "old-host/41/deadbeef")).toBe(true);
      // Its write, were it to wake, is refused: the claim isn't this server's.
      await expect((async () => await spendDeferredClaim(q.id, CARD_HOLDER, async () => "written"))()).rejects.toThrow(/put back while it ran/);
      // Until the takeover, the retried call is refused rather than stored.
      await expect(exploration.approveProposal(DELIVERY_TOOL, DELIVERY)).rejects.toThrow(/holds that acceptance right now/);
      expect(await cardClaimsInFlight.takeOver()).toEqual({ resumed: 1, lost: 0 });
      // The old server's write, were it to wake now, is refused too.
      await expect((async () => await spendDeferredClaim(q.id, "old-host/41/deadbeef", async () => "written"))()).rejects.toThrow(/put back while it ran/);
      const retried = await exploration.approveProposal(DELIVERY_TOOL, DELIVERY);
      expect(retried).toMatchObject({ approved: true });
      expect(retried.stored).toBeUndefined();
      expect(await deferredQuestionsByText(product.id, "Deliver abc1234 to prd on p")).toHaveLength(1);
      // This server's own claims are never put back by a takeover.
      expect(await cardClaimsInFlight.takeOver()).toEqual({ resumed: 0, lost: 0 });
      await retried.held!.release();
    });

    it("lets one of two calls racing on one Accept through, refuses the other, and stores no new card (AFK-2452)", async () => {
      const { product, row, exploration } = await anExploration();
      await exploration.approveProposal(DELIVERY_TOOL, DELIVERY);
      const [q] = await openDeferredQuestionsOfSession(row.id);
      await answerStoredCard(q.id, ["Accept"], null);
      const [a, b] = await Promise.allSettled([exploration.approveProposal(DELIVERY_TOOL, DELIVERY), exploration.approveProposal(DELIVERY_TOOL, DELIVERY)]);
      const through = [a, b].filter((r) => r.status === "fulfilled");
      const refused = [a, b].filter((r) => r.status === "rejected");
      expect(through).toHaveLength(1);
      expect((through[0] as PromiseFulfilledResult<{ approved: boolean }>).value).toMatchObject({ approved: true });
      expect(refused).toHaveLength(1);
      expect(String((refused[0] as PromiseRejectedResult).reason)).toMatch(/holds that acceptance right now.*stored no new card/);
      expect(await deferredQuestionsByText(product.id, "Deliver abc1234 to prd on p")).toHaveLength(1);
      expect(await openDeferredQuestionsOfSession(row.id)).toHaveLength(0);
      await (through[0] as PromiseFulfilledResult<{ held?: { release(): Promise<void> } }>).value.held!.release();
    });
    describe("a role is one asker across its sessions (AFK-2784)", () => {
      /** A live session of `job` on `product`, as a role's or a pass's wake starts one. */
      async function aRoleSession(product: { id: string }, job = "ops_manager") {
        const row = await createSession("product", product.id, `${job} wake`, job as never);
        await setSessionCliId(row.id, `cli-${row.id}`);
        const cli = new ScriptedCli();
        const session = new LiveSession(row.id, async () => ({ ...testSpec(), ...storeHooks(row.id, product.id) }), { query: cli.fn });
        live.set(row.id, session);
        await running(cli, session);
        return { row, session };
      }
      const LINE = "Deliver abc1234 to prd on p";
      /** A card for `proposal` stored by `sessionId`, as `deferCard` stores it, without a live session to make it. */
      const storedBy = (productId: string, sessionId: string, proposal: Record<string, unknown> = DELIVERY) =>
        deferQuestion({ productId, todoId: null, sessionId, question: LINE, options: [{ label: "Accept" }, { label: "Decline" }], card: { tool: DELIVERY_TOOL, proposal } });

      it("answers a later session's identical call with the card still waiting, and stores no second", async () => {
        const product = await createProduct(`A cardless product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
        const first = await aRoleSession(product);
        // A role's Delivery item says afk's tick makes its call on an Accept (AFK-12333).
        const afk = expect.stringContaining("afk's promotion tick makes this same call itself");
        expect(JSON.parse((await first.session.approveProposal(DELIVERY_TOOL, DELIVERY)).stored!)).toMatchObject({ note: afk });
        const [q] = await openDeferredQuestionsOfSession(first.row.id);
        const later = await aRoleSession(product);
        const again = await later.session.approveProposal(DELIVERY_TOOL, DELIVERY);
        expect(again.approved).toBe(false);
        expect(JSON.parse(again.stored!)).toMatchObject({ id: q.id, note: expect.stringMatching(/already waits.*No second card.*afk's promotion tick makes this same call itself/) });
        // The storing session's own repeat is answered the same way.
        expect(JSON.parse((await first.session.approveProposal(DELIVERY_TOOL, DELIVERY)).stored!)).toMatchObject({ id: q.id });
        expect(await deferredQuestionsByText(product.id, LINE)).toHaveLength(1);
      });

      it("answers an identical call whose waiters moved with the card still waiting, and stores no second (AFK-2887)", async () => {
        const product = await createProduct(`A cardless product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
        const first = await aRoleSession(product);
        expect((await first.session.approveProposal(DELIVERY_TOOL, DELIVERY)).stored).toBeTruthy();
        const [q] = await openDeferredQuestionsOfSession(first.row.id);
        const later = await aRoleSession(product);
        const again = await later.session.approveProposal(DELIVERY_TOOL, { ...DELIVERY, waiting: [{ ref: "P-2", title: "a Do parked on the delivery" }] });
        expect(JSON.parse(again.stored!)).toMatchObject({ id: q.id, note: expect.stringMatching(/already waits/) });
        expect(await deferredQuestionsByText(product.id, LINE)).toHaveLength(1);
      });

      it("lets a later session's identical call through on an earlier session's Accept, once, with no second card", async () => {
        const product = await createProduct(`A cardless product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
        const first = await aRoleSession(product);
        await first.session.approveProposal(DELIVERY_TOOL, DELIVERY);
        const [q] = await openDeferredQuestionsOfSession(first.row.id);
        await answerStoredCard(q.id, ["Accept"], null);
        const later = await aRoleSession(product);
        const taken = await later.session.approveProposal(DELIVERY_TOOL, DELIVERY);
        expect(taken).toMatchObject({ approved: true });
        expect(taken.stored).toBeUndefined();
        // A third session's identical call while it is held is refused, and stores nothing.
        const third = await aRoleSession(product);
        await expect(third.session.approveProposal(DELIVERY_TOOL, DELIVERY)).rejects.toThrow(/holds that acceptance right now/);
        await withHeld(taken, (spend) => spend(async () => null));
        expect(await getDeferredQuestion(q.id)).toMatchObject({ cardUsedAt: expect.any(String), cardClaim: null });
        expect(await deferredQuestionsByText(product.id, LINE)).toHaveLength(1);
      });

      it("never obeys an Accept a newer card on its subject has superseded, and points at the newer card", async () => {
        const product = await createProduct(`A cardless product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
        const first = await aRoleSession(product);
        const older = await storedBy(product.id, first.row.id);
        await answerStoredCard(older.id, ["Accept"], null);
        // Another session of the role put the same delivery on a card of its own after that Accept, still unanswered.
        const second = await aRoleSession(product);
        await new Promise((r) => setTimeout(r, 5));
        const newer = await storedBy(product.id, second.row.id);
        const third = await aRoleSession(product);
        const result = await third.session.approveProposal(DELIVERY_TOOL, DELIVERY);
        expect(result.approved).toBe(false);
        expect(JSON.parse(result.stored!)).toMatchObject({ id: newer.id });
        expect(await getDeferredQuestion(older.id)).toMatchObject({ cardUsedAt: null, cardClaim: null });
        expect(await deferredQuestionsByText(product.id, LINE)).toHaveLength(2);
      });

      it("leaves a voided Accept spent, and never voids a sibling's Accept for another proposal", async () => {
        const product = await createProduct(`A cardless product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
        const first = await aRoleSession(product);
        await first.session.approveProposal(DELIVERY_TOOL, DELIVERY);
        const [q] = await openDeferredQuestionsOfSession(first.row.id);
        await answerStoredCard(q.id, ["Accept"], null);
        // A later session's call for another version of the same target is no call of the earlier card's.
        const later = await aRoleSession(product);
        const moved = { ...DELIVERY, version: "0ff1ce0abc" };
        expect((await later.session.approveProposal(DELIVERY_TOOL, moved)).stored).toBeTruthy();
        expect(await getDeferredQuestion(q.id)).toMatchObject({ cardUsedAt: null });
        // Its own session's changed call voids it, as before (AFK-3074), and no later session revives it.
        await expect(first.session.approveProposal(DELIVERY_TOOL, { ...DELIVERY, changeSet: "[image] api sha256:2" })).rejects.toThrow(/not what they accepted/);
        const third = await aRoleSession(product);
        const after = await third.session.approveProposal(DELIVERY_TOOL, DELIVERY);
        expect(after.approved).toBe(false);
        expect(JSON.parse(after.stored!).id).not.toBe(q.id);
      });

      it("joins a pass to its role through the store's read, and never two explorations", async () => {
        const product = await createProduct(`A cardless product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
        const pass = await aRoleSession(product, "architecture");
        await pass.session.approveProposal(DELIVERY_TOOL, DELIVERY);
        const [q] = await openDeferredQuestionsOfSession(pass.row.id);
        const lead = await aRoleSession(product, "tech_lead");
        expect(JSON.parse((await lead.session.approveProposal(DELIVERY_TOOL, DELIVERY)).stored!)).toMatchObject({ id: q.id });
        // Another role is another asker.
        const ops = await aRoleSession(product, "ops_manager");
        expect(JSON.parse((await ops.session.approveProposal(DELIVERY_TOOL, DELIVERY)).stored!).id).not.toBe(q.id);
        const other = await createProduct(`A cardless product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
        const a = await aRoleSession(other, "explore");
        const b = await aRoleSession(other, "explore");
        await a.session.approveProposal(DELIVERY_TOOL, DELIVERY);
        await b.session.approveProposal(DELIVERY_TOOL, DELIVERY);
        expect(await deferredQuestionsByText(other.id, LINE)).toHaveLength(2);
      });
    });

    it("leaves an Ops policy write to its own refusal, never storing it", async () => {
      const { row, cli, exploration } = await anExploration();
      const call = exploration.approveProposal(OPS_POLICY_TOOL, { action: "create" } as never);
      expect(await until(() => exploration.status === "awaiting_permission")).toBe(true);
      expect(await openDeferredQuestionsOfSession(row.id)).toEqual([]);
      await exploration.resolvePermission(exploration.pendingPermission!.requestId, false);
      await call;
      void cli;
    });

    it("declines Claude Code's own prompt at once, with no card, in a turn the user started too (AFK-1010)", async () => {
      const { row, cli, exploration } = await anExploration();
      expect(await ask(cli, "Bash", { command: "kubectl delete ns x" })).toMatchObject({ behavior: "deny", message: expect.stringMatching(/^Declined without asking/) });
      expect(exploration.status).not.toBe("awaiting_permission");

      cli.push(resultMessage());
      expect(await until(() => exploration.status === "idle")).toBe(true);
      await exploration.sendUserMessage("go on");
      await livePresence.userJoined(row.id);
      expect(await ask(cli, "Bash", { command: "kubectl delete ns x" })).toMatchObject({ behavior: "deny" });
      expect(exploration.status).not.toBe("awaiting_permission");
    });
  });

  it("counts a stored card in needsYou, whatever the session is doing", () => {
    expect(needsYou("ended", null, 1)).toBe(true);
    expect(needsYou("running", null, 1)).toBe(true);
    expect(needsYou("ended", null, 0)).toBe(false);
  });
});

/*
 * AFK-3613: an answer to a role's stored card, given mid-turn, was held for
 * that turn's end in the server's memory, and the restart that followed took
 * it. The store still holds every answer untold until it is claimed, so the
 * adoption, the next start and the origin answers sweep read it from there.
 * Since AFK-1010 a mid-turn answer is told at once, and only one held for a
 * session finishing waits in memory.
 */
describe("an answer held for a role's turn end, across a restart (AFK-3613)", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  let n = 0;
  /** Every CLI a live session was made with after the restart, in order: the adopted one first. */
  let made: ScriptedCli[];
  /** Whether the next spawn throws before its process is up, as an unreadable token does. */
  let spawnFails: boolean;
  const realFactory = sessionManager.liveSession;
  const QUESTION = {
    question: "Deliver the fence now, or wait for the quiet hour?",
    header: "Fence delivery",
    options: [{ label: "Now", recommended: true }, { label: "Wait" }],
  };
  const PICKED = 'user picked "Now"';

  beforeEach(() => {
    made = [];
    spawnFails = false;
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      made.push(cli);
      return new LiveSession(id, async () => testSpec(), {
        query: (params) => {
          if (spawnFails) throw new Error("Personal's Claude token could not be read from /x (EACCES).");
          const q = cli.fn(params);
          cli.push(initMessage(`cli-${id}`));
          return q;
        },
      });
    };
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
  });

  /** A product with no sitting, and its ops manager live mid-turn, with a card of its own stored. */
  async function aRoleWithACard() {
    const product = await createProduct(`A role's product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ops_manager", true);
    const row = await createSession("product", product.id, "Delivery ready", "ops_manager");
    const cli = new ScriptedCli();
    const role = new LiveSession(row.id, async () => ({ ...testSpec(), ...storeHooks(row.id, product.id) }), { query: cli.fn });
    live.set(row.id, role);
    await running(cli, role);
    await askStoring(role, { questions: [QUESTION], remaining_estimate: 0 });
    const [card] = await openDeferredQuestionsOfSession(row.id);
    return { product, row, cli, role, card };
  }

  /** The restart: the last server's memory goes, held turn ends and all, and a fresh one adopts the runner. */
  async function restartAndAdopt(row: { id: string }, busy: boolean) {
    await drain();
    live.delete(row.id);
    let q: Record<string, unknown> | null = null;
    const link = new Proxy({} as Record<string, unknown>, {
      get(_, key) {
        if (key === "bind" || key === "close") return () => {};
        if (key === "forward") {
          return (prompt: unknown) => {
            q = made[0].fn({ prompt, options: {} } as never) as unknown as Record<string, unknown>;
          };
        }
        const value = q?.[key as string];
        return typeof value === "function" ? value.bind(q) : value;
      },
    });
    expect(await sessionStarts.adopt(row.id, link as never, busy)).toBe(true);
    const adopted = liveSessions.get(row.id)!;
    expect(await until(() => adopted.status === (busy ? "running" : "idle"))).toBe(true);
    return { adopted, cli: made[0] };
  }

  const tellings = (clis: ScriptedCli[]) => clis.flatMap((c) => c.prompts).filter((p) => p.includes(PICKED)).length;
  const answeredEvents = async (id: string) => (await payloads(id, "sitting_answered")).length;

  it("tells a live role mid-turn at once, and once only across a restart (AFK-1010)", async () => {
    const { row, cli, card } = await aRoleWithACard();
    expect(await answerStoredCard(card.id, ["Now"], null)).not.toBeNull();
    expect(await answerDelivery.deliverOriginAnswers(row.id)).toBe(true);
    expect(await until(() => tellings([cli]) === 1)).toBe(true);

    const { cli: adoptedCli } = await restartAndAdopt(row, true);
    await drain();
    adoptedCli.push(resultMessage());
    // The other replica finding it already told.
    expect(await answerDelivery.deliverOriginAnswers(row.id)).toBe(false);
    await drain();
    expect(tellings([cli, ...made])).toBe(1);
    expect(await answeredEvents(row.id)).toBe(1);
    expect(made).toHaveLength(1);
  });

  it("tells nothing again after the restart that was told before it", async () => {
    const { row, cli, card } = await aRoleWithACard();
    expect(await answerStoredCard(card.id, ["Now"], null)).not.toBeNull();
    expect(await answerDelivery.deliverOriginAnswers(row.id)).toBe(true);
    cli.push(resultMessage());
    expect(await until(() => tellings([cli]) === 1)).toBe(true);
    cli.push(resultMessage());

    const { cli: adoptedCli } = await restartAndAdopt(row, false);
    await drain();
    await new Promise((r) => setTimeout(r, 50));
    expect(tellings([adoptedCli])).toBe(0);
    expect(await sweepOriginAnswers({ settled: () => true, deliver: (id) => (id === row.id ? answerDelivery.deliverOriginAnswers(id) : Promise.resolve(false)) })).toEqual([]);
    expect(await answeredEvents(row.id)).toBe(1);
  });

  it("tells by the sweep what a revive that never came up put back, once, minting nothing on a held pool", async () => {
    const { product, row, cli, role, card } = await aRoleWithACard();
    cli.close();
    expect(await until(() => role.status === "ended")).toBe(true);
    expect(await answerStoredCard(card.id, ["Now"], null)).not.toBeNull();

    // The answer's own revive throws before its process is up: put back untold.
    spawnFails = true;
    await answerDelivery.deliverOriginAnswers(row.id).catch(() => false);
    expect(await until(async () => (await getDeferredQuestion(card.id))?.toldAt === null)).toBe(true);
    spawnFails = false;
    const revivesBefore = made.length;

    // Its pool wholly held: two ticks bring nobody up, and the answer stays untold.
    const held = await createAccount(`Held ${Math.random()}`, `/tokens/held-${Math.random()}`);
    await recordLimitReading({ accountId: held.id, window: "seven_day", resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), utilization: 1 });
    await setPool({ kind: "product", id: product.id }, [{ accountId: held.id }]);
    const tick = () =>
      sweepOriginAnswers({
        settled: () => true,
        deliver: (id) => (id === row.id ? answerDelivery.deliverOriginAnswers(id, false, { waitsForPool: true }) : Promise.resolve(false)),
      });
    for (let i = 0; i < 2; i++) expect(await tick()).toEqual([]);
    expect(made).toHaveLength(revivesBefore);
    expect((await listSessionsFor("product", product.id)).map((s) => s.id)).toEqual([row.id]);
    expect((await getDeferredQuestion(card.id))?.toldAt).toBeNull();

    // An account back: the next tick revives it with the answer, and the one after tells nothing.
    roleStartBackoffsRunForTests();
    const free = await createAccount(`Free ${Math.random()}`, `/tokens/free-${Math.random()}`);
    await setPool({ kind: "product", id: product.id }, [{ accountId: held.id }, { accountId: free.id }]);
    expect(await tick()).toEqual([row.id]);
    expect(await until(() => tellings(made) === 1)).toBe(true);
    expect(await tick()).toEqual([]);
    await drain();
    expect(tellings(made)).toBe(1);
    expect((await listSessionsFor("product", product.id)).map((s) => s.id)).toEqual([row.id]);
  });

  it("settles quietly an Accept that a newer card on the same subject has superseded, and tells one that none has", async () => {
    const product = await createProduct(`A role's product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ops_manager", true);
    const row = await createSession("product", product.id, "Delivery ready", "ops_manager");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    const delivery = (target: string) => ({
      tool: DELIVERY_TOOL,
      proposal: { kind: "delivery", product: "afk", target, version: "7938a1e" },
    });
    const stored = async (sessionId: string, target: string) =>
      await deferQuestion({
        productId: product.id,
        todoId: null,
        sessionId,
        question: `Deliver ${target}?`,
        options: [{ label: "Accept" }, { label: "Decline" }],
        card: delivery(target),
      });
    const fence = await stored(row.id, "fence");
    const hub = await stored(row.id, "hub");
    expect(await answerStoredCard(fence.id, ["Accept"], null)).not.toBeNull();
    expect(await answerStoredCard(hub.id, ["Accept"], null)).not.toBeNull();
    // A later session asks the fence again: that card is the user's word now, whatever they answer.
    await new Promise((r) => setTimeout(r, 5));
    const later = await createSession("product", product.id, "Delivery ready again", "ops_manager");
    await stored(later.id, "fence");
    // afk's tick leaves the hub's call to the role (AFK-12333): no person's Accept is recorded on it.
    leaveToSession(hub.id);

    expect(
      await sweepOriginAnswers({
        settled: () => true,
        deliver: (id) => (id === row.id ? answerDelivery.deliverOriginAnswers(id, false, { waitsForPool: true }) : Promise.resolve(false)),
      }),
    ).toEqual([row.id]);
    expect(await until(() => made.flatMap((c) => c.prompts).some((p) => p.includes("Deliver hub?")))).toBe(true);
    expect(made.flatMap((c) => c.prompts).some((p) => p.includes("Deliver fence?"))).toBe(false);
    const settled = (await getDeferredQuestion(fence.id))!;
    expect(settled.toldAt).not.toBeNull();
    expect(settled.cardUsedAt).not.toBeNull();
    expect((await getDeferredQuestion(hub.id))!.cardUsedAt).toBeNull();
  });

  /*
   * AFK-12333: an Accept of a Delivery item a role stored, whose call afk's
   * tick makes, revives no session of the role; one the tick leaves to the
   * role revives it with today's note.
   */
  it("revives no session of the role for an Accept afk's tick calls, and revives it with today's note once the tick leaves the call", async () => {
    const product = await createProduct(`A role's product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ops_manager", true);
    const row = await createSession("product", product.id, "Delivery ready", "ops_manager");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    const item = await deferQuestion({
      productId: product.id,
      todoId: null,
      sessionId: row.id,
      question: "Deliver the hub?",
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: DELIVERY_TOOL, proposal: { kind: "delivery", product: "afk", target: "hub", version: "7938a1e" } },
    });
    expect(await answerStoredCard(item.id, ["Accept"], null)).not.toBeNull();
    const tick = () => sweepOriginAnswers({ settled: () => true, deliver: (id) => (id === row.id ? answerDelivery.deliverOriginAnswers(id, false, { waitsForPool: true }) : Promise.resolve(false)) });

    expect(await answerDelivery.deliverOriginAnswers(row.id)).toBe(false);
    expect(await tick()).toEqual([]);
    await drain();
    expect(made).toHaveLength(0);
    expect((await getDeferredQuestion(item.id))!.toldAt).toBeNull();

    leaveToSession(item.id);
    expect(await tick()).toEqual([row.id]);
    expect(await until(() => made.flatMap((c) => c.prompts).some((p) => p.includes("Deliver the hub?") && p.includes("make the same call again with exactly the same input")))).toBe(true);
    expect((await listSessionsFor("product", product.id)).map((s) => s.id)).toEqual([row.id]);
  });

  it("tells at once an Accept given on the role session's own page, whose turn is the person's (AFK-12333)", async () => {
    const product = await createProduct(`A role's product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ops_manager", true);
    const row = await createSession("product", product.id, "Delivery ready", "ops_manager");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    const item = await deferQuestion({
      productId: product.id,
      todoId: null,
      sessionId: row.id,
      question: "Deliver the fence?",
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: DELIVERY_TOOL, proposal: { kind: "delivery", product: "afk", target: "fence", version: "7938a1e" } },
    });
    expect(await answerStoredCard(item.id, ["Accept"], null)).not.toBeNull();
    expect(await answerDelivery.deliverOriginAnswers(row.id, true)).toBe(true);
    expect(await until(() => made.flatMap((c) => c.prompts).some((p) => p.includes("Deliver the fence?")))).toBe(true);
  });

  it("waits out a restart's adoptions before it tells anyone", async () => {
    const deliver = vi.fn(async () => true);
    expect(await sweepOriginAnswers({ settled: () => false, deliver })).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
  });
});
