/**
 * What starts a turn and a session: judged turns, request_command, roles
 * reached, credentials, and a start that fails.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { ROLL_UP_RULE } from "./wakes";
import { BY_PLATFORM, bySession } from "./domain/todos";
import { platformText } from "./platform-text";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queue } from "./order-testing";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { answerDelivery } from "@/lib/answer-delivery";
import { filerReach } from "@/lib/filer-reach";
import { heldAnswers } from "@/lib/held-answers";
import { NoWaitStood } from "@/lib/first-turn";
import { LiveSession } from "@/lib/live-session";
import type { WakerFn } from "@/lib/live-session-face";
import { liveSessions } from "@/lib/live-sessions";
import { owedAnswers } from "@/lib/owed-answers";
import { peerMessages } from "@/lib/peer-messages";
import { FINISH_HOLD_MS } from "@/lib/rest-holds";
import { sessionManager } from "@/lib/session-manager";
import { sessionRevives } from "@/lib/session-revives";
import { sessionStarts } from "@/lib/session-starts";
import { ROLE_WARM_MS, UNJUDGED_LINE } from "@/lib/domain/sessions";
import { questionRoutes } from "@/lib/question-routes";
import { getRoleHold, storeRoleHold } from "@/lib/store/bound/role-holds";
import { roleWakes } from "@/lib/role-wakes";
import { sweepAlertPoll, tellOpsManager as tellAlertOpsManager, type AlertPollWorld } from "@/lib/alert-poll-sweep";
import { listAlertGroupStates, listAlertSources, markAlertGroupWoken, markAlertsRead, recordAlertReading, upsertAlertSource } from "@/lib/store/bound/alert-poll";
import { isLiveStatus } from "@/lib/domain/sessions";
import { liveRoles, ROLE_WARM_CONTEXT } from "@/lib/role-sessions";
import { PRODUCT_JOBS, drawnOrigin, TODO_MODES } from "@/lib/session-specs";
import { sessionEnv } from "@/lib/session-launch";
import { NOBODY, reached } from "@/lib/route-policy";
import { INBOX_STUCK_COOL_MS } from "@/lib/domain/activity";
import { recordStaleAsks } from "@/lib/store/bound/delivery-lead";
import { recordLostStart } from "@/lib/store/bound/products";
import { LOST_START_LINE } from "@/lib/start-failure";
import { deadFilerWhy } from "@/lib/delivery-lead";
import type { StaleAsk } from "@/lib/domain/delivery-chains";
import { Transcript } from "@/lib/transcript";
import { createCredential } from "@/lib/store/bound/credentials";
import { markSittingBriefed, createDeck as createDeckForTest } from "@/lib/store/bound/decks";
import { deferQuestion, answerDeferredQuestion, getDeferredQuestion, holdQuestion } from "@/lib/store/bound/deferred-questions";
import { untoldDoMessagesFor } from "@/lib/store/bound/do-messages";
import { createProduct, setProductRole, setTodoOnActivity, setTodoWait, getTodo, getProduct, markWaitMet } from "@/lib/store/bound/products";
import { createSession, appendSessionEvent, sessionPresence, getSession, setSessionCliId, setSessionStatus, listSessionEvents, listSessionsFor } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState, updateTodo } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { notifySessionBlocked } from "@/lib/push";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BY_HUMAN } from "@/lib/domain/todos";
import { classifyRest, classifyPeerTurn, SETTLE_MS as REST_SETTLE_MS } from "./rest-verdict";
import { notifySessionWaiting, notifyProviderStop } from "@/lib/push";
import {
  restCalls,
  waitingCalls,
  tokenAccount,
  initMessage,
  resultMessage,
  staleResumeResult,
  ScriptedCli,
  testSpec,
  makeSession,
  until,
  payloads,
  wordsOf,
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
/**
 * A failed start's words are redacted before its row is written
 * (`startErrorWords`), and gathering the rules walks afk's secrets on disk
 * (AFK-13621), which can outlast `settled`'s 20 ms while the suite runs.
 * The patterns alone, at once: the redaction itself is
 * session-manager-start-error.test.ts's.
 */
vi.mock("./redaction-rules", async (importOriginal) => {
  const real = await importOriginal<typeof import("./redaction-rules")>();
  const { makeRules } = await import("./redaction");
  return { ...real, currentRules: async () => makeRules([]) };
});
vi.mock("./rest-verdict", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rest-verdict")>()),
  SETTLE_MS: 20,
  classifyRest: vi.fn(async () => null),
  classifyPeerTurn: vi.fn(async () => null),
}));


/* ---------------------------------------------------------------------------
 * Needs you means you (AFK-457)
 *
 * Only a turn the user started, or the session's own work, decides whether a
 * session needs the user. A turn that traffic between sessions started —
 * routed questions, a work review — leaves the session standing where it
 * was, with no classifier and no push; a turn another session's message
 * started is judged only for whether it put something new to the user.
 * ------------------------------------------------------------------------- */
describe("what started a turn decides whether it is judged", () => {
  beforeEach(() => {
    vi.mocked(classifyRest).mockReset();
    vi.mocked(classifyRest).mockResolvedValue(null);
    vi.mocked(classifyPeerTurn).mockReset();
    vi.mocked(classifyPeerTurn).mockResolvedValue(null);
    vi.mocked(notifySessionWaiting).mockClear();
  });

  const peerCalls = () => vi.mocked(classifyPeerTurn).mock.calls;

  function said(text: string): SDKMessage {
    return {
      type: "assistant",
      session_id: "cli-1",
      message: { role: "assistant", content: [{ type: "text", text }] },
    } as unknown as SDKMessage;
  }

  /** A session whose self-started turns were woken by `waker`. */
  async function makeWoken(cli: ScriptedCli, waker: WakerFn = async () => null) {
    const record = await createSession("product", "prod-1", "a woken session");
    const session = new LiveSession(record.id, async () => testSpec(), { query: cli.fn, waker });
    return { id: record.id, session };
  }

  /** Run one turn the platform or the CLI has already begun, to its rest. */
  async function turn(cli: ScriptedCli, session: LiveSession, text: string) {
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(said(text));
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
  }

  /** A session at rest on the user, having been told so once. */
  async function standingOnAsk(cli: ScriptedCli, session: LiveSession) {
    vi.mocked(classifyRest).mockResolvedValueOnce({ state: "needs_you", line: "asks which layout" });
    await session.start({ text: "draw it" });
    await turn(cli, session, "Two layouts drawn. Which one?");
    expect(await until(() => session.restVerdict?.state === "needs_you")).toBe(true);
    expect(waitingCalls()).toHaveLength(1);
    expect(restCalls()).toHaveLength(1);
  }

  const routed = { type: "questions_routed", payload: { todo: "AFK-9", questions: ["which?"] } };

  it("keeps the standing ask through a routed turn, asking nothing and pushing nothing", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeWoken(cli);
    await standingOnAsk(cli, session);

    await session.sendPlatformMessage(platformText("AFK-9's Do asks: which?"), routed);
    await turn(cli, session, "Answered AFK-9's questions; open for more.");
    // Applied the moment the turn ends — no window with no verdict on it.
    expect(session.rest).toEqual({ state: "needs_you", line: "asks which layout", read: false });
    await new Promise((r) => setTimeout(r, REST_SETTLE_MS + 40));

    expect(restCalls()).toHaveLength(1);
    expect(waitingCalls()).toHaveLength(1);
    const rest = (await payloads(id, "rest")).at(-1)!;
    expect(rest).toMatchObject({
      state: "needs_you",
      line: "asks which layout",
      carried: true,
      startedBy: "questions_routed",
    });
  });

  it("reads a routed turn with nothing standing as waiting on the Do it serves", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeWoken(cli);
    // A process revived from `ended`: the routed batch is its first turn.
    await session.sendPlatformMessage(platformText("AFK-9's Do asks: which?"), routed);
    await session.start();
    await turn(cli, session, "Forwarded question: should the suite be gated in CI?");

    expect(session.rest).toMatchObject({ state: "waiting", line: "answering AFK-9's questions" });
    await new Promise((r) => setTimeout(r, REST_SETTLE_MS + 40));
    expect(restCalls()).toHaveLength(0);
    expect(waitingCalls()).toHaveLength(0);
  });

  it("carries through a work review the same way", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeWoken(cli);
    await standingOnAsk(cli, session);

    await session.sendPlatformMessage(platformText("Your todos finished."), { type: "work_review", payload: { epic: null } });
    await turn(cli, session, "Reviewed; the plan still holds.");
    await new Promise((r) => setTimeout(r, REST_SETTLE_MS + 40));

    expect(session.restVerdict).toMatchObject({ state: "needs_you", line: "asks which layout" });
    expect(restCalls()).toHaveLength(1);
    expect(waitingCalls()).toHaveLength(1);
    expect((await payloads(id, "rest")).at(-1)).toMatchObject({ carried: true, startedBy: "work_review" });
  });

  /*
   * AFK-1088's first path. A work review that revives an ended session is its
   * first turn, so nothing stands; it carried `waiting`, which no hold ends,
   * and every Do's plan announcement after carried that `waiting` again. Seven
   * explorations sat up for days that way. It was ended with nothing standing,
   * so it is `finished` again, and held as one.
   */
  it("ends a session a work review revived one hold after it rests, whatever a peer says", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeWoken(cli, async () => peer);
    await session.sendPlatformMessage(platformText("Your todos finished."), {
      type: "work_review",
      payload: { revived: true },
    });
    await session.start();
    await turn(cli, session, "Reviewed; the aim was met.");

    expect(session.rest).toEqual({ state: "finished", line: "reviewed its finished work", read: false });
    expect((await payloads(id, "rest")).at(-1)).toMatchObject({ carried: true, startedBy: "work_review" });
    expect(restCalls()).toHaveLength(0);
    expect(waitingCalls()).toHaveLength(0);

    // A Do's plan announcement inside the hold: carried, and held again.
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    vi.useFakeTimers();
    try {
      cli.push(said("Noted AFK-443's plan; it touches nothing of mine."));
      cli.push(resultMessage());
      await vi.advanceTimersByTimeAsync(5);
      expect(session.restVerdict?.state).toBe("finished");
      expect((await payloads(id, "rest")).at(-1)).toMatchObject({ carried: true, startedBy: "peer" });

      await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS);
      expect(cli.promptStreamEnded).toBe(true);
      expect(await payloads(id, "session_ended")).toEqual([{ by: "finished" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  /* A live session the review reaches has its own standing rest, or none. */
  it("still reads a review that revived nothing as waiting, with nothing standing", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeWoken(cli);
    await session.sendPlatformMessage(platformText("Your todos finished."), {
      type: "work_review",
      payload: { revived: false },
    });
    await session.start();
    await turn(cli, session, "Reviewed; the plan still holds.");
    expect(session.rest).toMatchObject({ state: "waiting", line: "reviewing finished work" });
  });

  /* The user speaking into a routed turn makes it the user's turn. */
  it("judges a turn the user spoke into, whatever else arrived in it", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeWoken(cli);
    await standingOnAsk(cli, session);

    await session.sendPlatformMessage(platformText("AFK-9's Do asks: which?"), routed);
    await session.sendUserMessage("the left one");
    await turn(cli, session, "Going with the left one. Anything else?");

    expect(await until(() => restCalls().length === 2)).toBe(true);
    expect(waitingCalls()).toHaveLength(2);
  });

  /* The user's act delivered as a platform message is the user's, and judged. */
  it("judges a turn the user's act started", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeWoken(cli);
    await standingOnAsk(cli, session);

    await session.sendPlatformMessage(platformText("The user overrode an answer."), {
      type: "answer_overridden",
      payload: {},
    });
    await turn(cli, session, "Noted the override.");

    expect(await until(() => restCalls().length === 2)).toBe(true);
    expect(waitingCalls()).toHaveLength(2);
  });

  const peer = { from: "afk/do/AFK-443", text: "AFK-443 plan: touching spend collectors." };

  /*
   * AFK-132. A turn the CLI starts for itself had nothing above it in the
   * transcript: afk writes `turn_woken` once the CLI's transcript says what
   * woke it, naming the init it heads. A turn afk sent into writes none.
   */
  it("writes what woke a turn the CLI started for itself, and nothing for a turn afk sent", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeWoken(cli, async () => peer);
    await session.start({ text: "draw it" });
    await turn(cli, session, "Drawn.");
    await session.sendPlatformMessage(platformText("AFK-9's Do asks: which?"), routed);
    await turn(cli, session, "Answered.");
    expect(await payloads(id, "turn_woken")).toEqual([]);

    await turn(cli, session, "Noted AFK-443's plan.");
    expect(await until(async () => (await payloads(id, "turn_woken")).length === 1)).toBe(true);
    const events = await listSessionEvents(id);
    const inits = events.filter((e) => e.type === "sdk" && (e.payload as { subtype?: string }).subtype === "init");
    expect((await payloads(id, "turn_woken"))[0]).toEqual({ turn: inits.at(-1)!.seq, ...peer });
    const t = new Transcript();
    for (const e of await listSessionEvents(id)) t.apply(e);
    expect(t.items.some((i) => i.kind === "info" && i.text.startsWith("message from afk/do/AFK-443"))).toBe(true);
    // A routed turn's rest stood on it, so it is asked about as a peer's: let
    // that land here, not in the next test.
    expect(await until(() => peerCalls().length === 1)).toBe(true);
  });

  /*
   * On the tier the CLI had not yet written a task's enqueue when the turn's
   * `init` came, and the turn closed its todo, so no end-of-turn reading
   * corrected "woke itself". A wake not yet on disk is read again first.
   */
  it("reads a wake again before saying the session woke itself", async () => {
    const cli = new ScriptedCli();
    let reads = 0;
    const task = { task: 'Background command "poll" completed (exit code 0)' };
    const { id, session } = await makeWoken(cli, async () => (++reads === 1 ? null : task));
    await session.start({ text: "draw it" });
    await turn(cli, session, "Drawn.");

    cli.push(initMessage("cli-1"));
    expect(await until(async () => (await payloads(id, "turn_woken")).length === 1, 3_000)).toBe(true);
    expect((await payloads(id, "turn_woken"))[0]).toMatchObject(task);
    cli.push(said("The poll finished."));
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    expect(await until(() => restCalls().length === 1)).toBe(true);
    expect(await payloads(id, "turn_woken")).toHaveLength(1);
  });

  /*
   * Words go into a running turn at once (AFK-1010), a self-started one
   * included, and what waits for a turn's end runs at its result.
   */
  it("lets words into a turn the CLI started for itself, and runs what waits at its result", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeWoken(cli, async () => ({ task: "Background command \"poll\" completed (exit code 0)" }));
    await session.start({ text: "draw it" });
    await turn(cli, session, "Drawn.");

    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    expect(session.holdsWordsForTurnEnd()).toBe(false);
    let ran = 0;
    session.whenTurnEnds("amendments", async () => void ran++);
    cli.push(said("The poll finished."));
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    expect(await until(() => ran === 1)).toBe(true);
    expect(session.holdsWordsForTurnEnd()).toBe(false);
    // Its own work, judged as any turn: let that land here, not in the next test.
    expect(await until(() => restCalls().length === 1)).toBe(true);
  });

  it("carries the standing ask through a peer's announcement that adds nothing", async () => {
    const cli = new ScriptedCli();
    const began: number[] = [];
    const { id, session } = await makeWoken(cli, async (cliId, cwd, at) => {
      began.push(at);
      expect(cliId).toBe("cli-1");
      expect(cwd).toBe("/tmp");
      return peer;
    });
    await standingOnAsk(cli, session);

    // The CLI wakes itself: nothing afk sent started this turn.
    await turn(cli, session, "That doesn't touch my files; carrying on.");
    expect(await until(async () => (await payloads(id, "rest")).length === 2)).toBe(true);
    expect(session.rest).toEqual({ state: "needs_you", line: "asks which layout", read: false });
    expect(await until(() => peerCalls().length === 1)).toBe(true);

    const [asked, standing] = peerCalls()[0];
    expect(asked.peer).toEqual(peer);
    expect(asked.text).toBe("That doesn't touch my files; carrying on.");
    expect(standing).toEqual({ state: "needs_you", line: "asks which layout" });
    // Read at its init for the transcript's marker (AFK-132), and again at
    // its end, both around the moment it began.
    expect(began).toHaveLength(2);
    expect(began[1]).toBe(began[0]);
    await new Promise((r) => setTimeout(r, 40));

    expect(restCalls()).toHaveLength(1);
    expect(waitingCalls()).toHaveLength(1);
    expect(session.restVerdict?.line).toBe("asks which layout");
    expect((await payloads(id, "rest")).at(-1)).toMatchObject({
      carried: true,
      startedBy: "peer",
      from: "afk/do/AFK-443",
    });
  });

  it("raises and pushes an ask a peer's message led to", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeWoken(cli, async () => peer);
    await standingOnAsk(cli, session);
    vi.mocked(classifyPeerTurn).mockResolvedValueOnce({
      state: "needs_you",
      line: "asks whether to rebase onto AFK-443",
    });

    await turn(cli, session, "AFK-443 collides with my change. Shall I rebase onto it?");
    expect(await until(() => session.restVerdict?.line === "asks whether to rebase onto AFK-443")).toBe(
      true,
    );
    expect(waitingCalls()).toHaveLength(2);
    expect(restCalls()).toHaveLength(1);
    expect((await payloads(id, "rest")).at(-1)).toMatchObject({
      state: "needs_you",
      startedBy: "peer",
      from: "afk/do/AFK-443",
    });
    expect((await payloads(id, "rest")).at(-1)!.carried).toBeUndefined();
  });

  /* AFK-454's answer: nothing standing is nothing to protect. */
  it("judges a peer's turn in full, naming the sender, when nothing was standing", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeWoken(cli, async () => peer);
    await session.start({ text: "draw it" });
    await turn(cli, session, "Drawn.");
    expect(await until(() => restCalls().length === 1)).toBe(true);
    // The classifier failed: this live session stands on no verdict, only
    // the unjudged rest (AFK-10855), which protects nothing.
    expect(session.restVerdict).toEqual({ state: "stalled", line: UNJUDGED_LINE });

    await turn(cli, session, "Noted AFK-443's plan. Which layout did you want?");
    expect(await until(() => restCalls().length === 2)).toBe(true);
    expect(restCalls()[1][0].peer).toEqual(peer);
    expect(peerCalls()).toHaveLength(0);
    expect(waitingCalls()).toHaveLength(2);
  });

  /* A background task or a ScheduleWakeup is the session's own work. */
  it("judges a turn the session's own work started, as before", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeWoken(cli, async () => null);
    await standingOnAsk(cli, session);

    await turn(cli, session, "The suite is green. Shall I land it?");
    expect(await until(() => restCalls().length === 2)).toBe(true);
    expect(restCalls()[1][0].peer).toBeUndefined();
    expect(waitingCalls()).toHaveLength(2);
  });

  /*
   * The ask nudge (AFK-803) stands where the session stood (AFK-998): a
   * peer's message keeps whose turn the standing rest came from, a carried
   * rest is the same rest for "at most one nudge per rest", and nothing
   * fires while the session is on screen.
   */
  describe("the ask nudge on a carried rest", () => {
    const ASKING = { state: "needs_you" as const, line: "asks which layout" };
    const nudges = async (id: string) => (await payloads(id, "ask_nudged")).length;
    afterEach(() => vi.useRealTimers());

    /** At rest on asking, in a turn the user was in or not, on fake timers from its end. */
    async function restingOnAsk(cli: ScriptedCli, session: LiveSession, users: boolean) {
      vi.mocked(classifyRest).mockResolvedValue(ASKING);
      await session.start({ text: "draw it" });
      if (users) session.markUserPresent();
      cli.push(initMessage("cli-1"));
      expect(await until(() => session.status === "running")).toBe(true);
      vi.useFakeTimers();
      cli.push(said("Two layouts drawn. Which one?"));
      cli.push(resultMessage());
      await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
      expect(session.restVerdict?.state).toBe("needs_you");
      expect(session.userTurn).toBe(users);
    }

    /** A turn the CLI begins for itself, to its rest, on fake timers. */
    async function selfTurn(cli: ScriptedCli, session: LiveSession, text: string) {
      cli.push(initMessage("cli-1"));
      await vi.advanceTimersByTimeAsync(0);
      expect(session.status).toBe("running");
      cli.push(said(text));
      cli.push(resultMessage());
      await vi.advanceTimersByTimeAsync(5);
      expect(session.status).toBe("idle");
    }

    it("keeps a conversation the user is in theirs through a peer's message, and does not nudge it", async () => {
      const cli = new ScriptedCli();
      const { id, session } = await makeWoken(cli, async () => peer);
      await restingOnAsk(cli, session, true);

      await selfTurn(cli, session, "That doesn't touch my files; carrying on.");
      await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
      expect((await payloads(id, "rest")).at(-1)).toMatchObject({ carried: true, startedBy: "peer" });
      // Explorations' to count, and off the Inbox: still the user's turn, not asked first.
      expect(session.userTurn).toBe(true);
      expect(session.asksFirst).toBe(false);
      expect((await sessionPresence(id)).lastTurnUsers).toBe(true);
      await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS * 3);
      expect(await nudges(id)).toBe(0);
    });

    it("waits while the session is on screen, and nudges a cool-down after the last viewer leaves", async () => {
      const cli = new ScriptedCli();
      const { id, session } = await makeWoken(cli);
      await restingOnAsk(cli, session, false);

      const leave = session.addViewer();
      const second = session.addViewer();
      await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS * 3);
      expect(await nudges(id)).toBe(0);
      // Still asked first, so not on the Inbox while it waits.
      expect(session.asksFirst).toBe(true);

      leave();
      await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS * 2);
      expect(await nudges(id)).toBe(0);
      second();
      await vi.advanceTimersByTimeAsync(INBOX_STUCK_COOL_MS - 1_000);
      expect(await nudges(id)).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await nudges(id)).toBe(1);
    });
  });
});

/**
 * `request_command` on the session (AFK-276): one command, one card, one
 * answer. The card is drawn elsewhere; what is pinned here is the contract
 * between the parked call and whatever resolves it — above all, the rule that
 * `ran` is true only because the card said so.
 */
describe("request_command on the session", () => {
  const CALL = {
    title: "Add the Pushover token to Key Vault",
    why: "Only you hold the token.",
    command: "az keyvault secret set --vault-name kv --name tok --value ''",
    cursor: 1,
    productId: "prod-1",
    ref: "PLAT-45",
  };

  it("parks on the permission slot under the tool's own name", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await running(cli, session);

    const call = session.requestCommand(CALL as never);
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    expect(session.pendingPermission!.toolName).toBe("mcp__harness__request_command");
    // The whole call is on the slot, because the card draws it from there.
    expect(session.pendingPermission!.input).toMatchObject({ command: CALL.command, ref: "PLAT-45" });

    await session.resolvePermission(session.pendingPermission!.requestId, true, undefined, { ran: true });
    const result = JSON.parse(await call);
    expect(result.ran).toBe(true);
    expect(session.status).toBe("running");
  });

  it("hands back the note under `said`, with the steer beside it", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await running(cli, session);

    const call = session.requestCommand(CALL as never);
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    await session.resolvePermission(session.pendingPermission!.requestId, true, undefined, {
      ran: false,
      note: "  no such vault  ",
    });
    const result = JSON.parse(await call);
    expect(result.ran).toBe(false);
    expect(result.said).toBe("no such vault");
    expect(result.note).toMatch(/Nothing changed/);
  });

  /* The rule the whole tool rests on. `resolvePermission` falls back to the
     call's own input when nothing updates it, and that input carries a
     command, a title and no `ran` at all — so anything that allows this
     without being the card reads as not run. */
  it("never reads as run without the card saying so", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await running(cli, session);

    const call = session.requestCommand(CALL as never);
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    await session.resolvePermission(session.pendingPermission!.requestId, true);
    expect(JSON.parse(await call).ran).toBe(false);
  });

  it("takes a denial as not run, carrying its reason as the human's words", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await running(cli, session);

    const call = session.requestCommand(CALL as never);
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    await session.resolvePermission(session.pendingPermission!.requestId, false, "not on this box");
    const result = JSON.parse(await call);
    expect(result.ran).toBe(false);
    expect(result.said).toBe("not on this box");
  });

  /* An interrupt takes the turn away, and with it the conversation the card
     was asked in. Leaving it up would offer a button that resolves a call
     nothing is waiting on. */
  it("comes down when the turn is interrupted", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await running(cli, session);

    const call = session.requestCommand(CALL as never);
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    await session.interrupt();
    expect(session.pendingPermission).toBeNull();
    expect(JSON.parse(await call).ran).toBe(false);
  });
});

/**
 * AFK-449: one live session per standing role on an owner. A route or a work
 * review addressed to an older session of a role reaches that role's live
 * session when one is up, and revives the older row only when none is — the
 * shape that left a client product with two product managers live at once.
 * `routeToRole`/`routeLooseEndToProductManager` read the newest row of the
 * job, so they prefer the live one where it is not the newest.
 */
describe("a role reached as the role, not as the session that filed", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const QUESTION = { question: "Cap?", options: [{ label: "40", recommended: true }, { label: "80" }] };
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

  /** A product with the product manager on, and a dead product-manager row that can be revived. */
  async function aProductWithAnOldManager() {
    const product = await createProduct(`A one-manager product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const oldRow = await createSession("product", product.id, "Demo · 25 Sep", "product_manager");
    await setSessionCliId(oldRow.id, `cli-${oldRow.id}`);
    return { product, oldRow };
  }

  async function aLiveManager(productId: string) {
    const row = await createSession("product", productId, "Assemble · 25 Sep", "product_manager");
    await setSessionCliId(row.id, `cli-${row.id}`);
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, session);
    await running(cli, session);
    return { row, cli, session };
  }

  it("routes a Do's questions for an older product manager to the live one, and revives nothing", async () => {
    const { product, oldRow } = await aProductWithAnOldManager();
    const filed = await createTodo(product.id, "Filed this morning", { creator: "agent", sessionId: oldRow.id });
    const pm = await aLiveManager(product.id);

    const origin = await questionRoutes.routeToOrigin("do-1", filed.id, [QUESTION] as never);
    expect(origin).toMatchObject({ reached: { sessionId: pm.row.id } });
    expect(spawned).toHaveLength(0);
    expect(liveSessions.get(oldRow.id)).toBeUndefined();
    expect(await payloads(pm.row.id, "questions_routed")).toMatchObject([{ todo: filed.ref, questions: ["Cap?"] }]);
    expect(await until(() => pm.cli.prompts.some((p) => p.includes("asks you first")))).toBe(true);
    const message = pm.cli.prompts.find((p) => p.includes("asks you first"))!;
    expect(message).toContain("as the live product manager");
    expect(message).toContain(`${oldRow.ref}, an earlier session of your role`);
  });

  /* AFK-10918: an exploration hears a loose end in the session that filed
     its todo, with its own words in context, so the route puts beside the
     card what a Do changed in the todo since. */
  it("tells the exploration that filed a todo what its Do changed in it, beside a loose end", async () => {
    const product = await createProduct(`An explored product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const row = await createSession("product", product.id, "Explore");
    await setSessionCliId(row.id, `cli-${row.id}`);
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, session);
    await running(cli, session);
    const filed = await createTodo(product.id, "Count the notes", { creator: "agent", sessionId: row.id }, "Read the count off the sections.");
    await updateTodo(bySession("do-1"), filed.id, { body: "Read the count off the sections.\n\nPlan terms: the cap at 20 goes too." });
    const finding = { ...QUESTION, loose_end: true };

    expect(await questionRoutes.routeToOrigin("do-1", filed.id, [finding] as never)).toMatchObject({ reached: { sessionId: row.id } });
    expect(await until(() => cli.prompts.some((p) => p.includes("asks you first")))).toBe(true);
    const message = cli.prompts.find((p) => p.includes("asks you first"))!;
    expect(message).toContain(`**${filed.ref} has changed since you last wrote it**`);
    expect(message).toContain("Its body:\n```diff\n@@ 2\n+ \n+ Plan terms: the cap at 20 goes too.\n```");

    // A question about the work carries none of it.
    await questionRoutes.routeToOrigin("do-1", filed.id, [{ ...QUESTION, question: "Cap again?" }] as never);
    expect(await until(() => cli.prompts.some((p) => p.includes("Cap again?")))).toBe(true);
    expect(cli.prompts.find((p) => p.includes("Cap again?"))).not.toContain("since you last wrote it");
  });

  it("revives the older product manager as before when none is live", async () => {
    const { product, oldRow } = await aProductWithAnOldManager();
    const filed = await createTodo(product.id, "Filed this morning", { creator: "agent", sessionId: oldRow.id });

    const origin = await questionRoutes.routeToOrigin("do-1", filed.id, [QUESTION] as never);
    expect(origin).toMatchObject({ reached: { sessionId: oldRow.id } });
    expect(spawned).toHaveLength(1);
    expect(liveSessions.get(oldRow.id)?.revivedBy).toEqual(new Set(["do-1"]));
  });

  /* AFK-14833: an exploration at client altitude that afk ended idle to make room for a landing's check comes back with its Dos' questions, as one ended idle on a product does. */
  it("revives a client's exploration afk ended to make room for a check with a Do's questions", async () => {
    const product = await createProduct(`A client's product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const row = await createSession("client", PERSONAL_CLIENT_ID, "A client exploration");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await appendSessionEvent(row.id, "session_ended", { by: "afk", idle: true, roomFor: { ref: null, job: "check" } });
    await setSessionStatus(row.id, "ended");
    const filed = await createTodo(product.id, "Filed from the client", { creator: "agent", sessionId: row.id });

    expect(await questionRoutes.routeToOrigin("do-1", filed.id, [QUESTION] as never)).toMatchObject({ reached: { sessionId: row.id } });
    expect(spawned).toHaveLength(1);
    expect(liveSessions.get(row.id)?.revivedBy).toEqual(new Set(["do-1"]));
  });

  it("gives an older product manager's work review to the live one", async () => {
    const { product, oldRow } = await aProductWithAnOldManager();
    const a = await createTodo(product.id, "One", { creator: "agent", sessionId: oldRow.id });
    const b = await createTodo(product.id, "Two", { creator: "agent", sessionId: oldRow.id });
    await setTodoState(BY_PLATFORM, a.id, "closed");
    await setTodoState(BY_PLATFORM, b.id, "closed");
    const pm = await aLiveManager(product.id);

    expect(await filerReach.reviewWork({ sessionId: oldRow.id })).toBe(true);
    expect(spawned).toHaveLength(0);
    expect(await payloads(pm.row.id, "work_review")).toEqual([{ revived: false }]);
    expect(await until(() => pm.cli.prompts.some((p) => p.includes("Everything you filed is now closed")))).toBe(true);
    expect(pm.cli.prompts.find((p) => p.includes("Everything you filed is now closed"))).toContain("as the live product manager");
  });

  it("sends a loose end to the live product manager where it is not the newest row", async () => {
    const { product } = await aProductWithAnOldManager();
    const pm = await aLiveManager(product.id);
    // A newer row, dead: the newest-row read alone would revive it beside `pm`.
    const newer = await createSession("product", product.id, "Later, ended", "product_manager");
    await setSessionCliId(newer.id, `cli-${newer.id}`);
    const asked = await createTodo(product.id, "Something to ask about", BY_HUMAN);
    const finding = { ...QUESTION, loose_end: true };

    expect(await questionRoutes.routeLooseEndToProductManager("do-1", asked.id, [finding] as never)).toMatchObject({
      reached: { sessionId: pm.row.id },
    });
    expect(spawned).toHaveLength(0);
    expect(liveSessions.get(newer.id)).toBeUndefined();
  });

  /* AFK-1892: a failed release Verify files a fix todo per finding as its own
     session, but a Verify answers nothing and ends at its verdict. Every wake
     a filer gets passes it by, and a Do's question reaches the product
     manager instead. */
  it("wakes no Verify that filed a fix todo, and its Do's question reaches the product manager", async () => {
    const { product } = await aProductWithAnOldManager();
    const pm = await aLiveManager(product.id);
    const verify = await createSession("product", product.id, "Verify the range to hub · 3 commits", "verify");
    await setSessionCliId(verify.id, `cli-${verify.id}`);
    const fix = await createTodo(product.id, "Release Verify F1: a finding", { creator: "agent", sessionId: verify.id });

    expect(await drawnOrigin(verify.id)).toBeUndefined();
    expect(await questionRoutes.routeToOrigin("do-1", fix.id, [QUESTION] as never)).toEqual(NOBODY);
    expect(await sessionRevives.surfaceStalePark(fix.id, "2026-10-22T14:06:00Z")).toBe(false);
    expect(await filerReach.askFiler(verify.id, "lead-1", [{ ref: fix.ref, title: fix.title, kind: "stale", why: "old" }], async () => {})).toBeNull();
    expect(await deadFilerWhy({ filerSessionId: verify.id, answeredAt: null, askedAt: new Date().toISOString() } as StaleAsk)).toMatch(/Verify/);
    await setTodoState(BY_PLATFORM, fix.id, "closed");
    expect(await filerReach.reviewWork({ sessionId: verify.id })).toBe(false);
    expect(spawned).toHaveLength(0);
    expect(liveSessions.get(verify.id)).toBeUndefined();

    expect(await questionRoutes.routeToRole("do-1", fix.id, "product_manager", [QUESTION] as never)).toMatchObject({
      reached: { sessionId: pm.row.id },
    });
  });
});

/*
 * AFK-700: a role is its documents, and a session a disposable reader of
 * them. A route revives the newest role session only while it is warm —
 * stopped within `ROLE_WARM_MS`, holding under `ROLE_WARM_CONTEXT` — and
 * otherwise starts its role fresh, which is what AFK-594 needed: one ops
 * manager revived for three days, to 765k tokens and $54.
 */
describe("a role reached fresh unless its newest session is warm", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const QUESTION = { question: "Cap?", options: [{ label: "40", recommended: true }, { label: "80" }] };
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
    vi.restoreAllMocks();
  });

  /** An hour and a minute from now, as far as `roleWarm` can tell. */
  const anHourLater = () => {
    const later = Date.now() + ROLE_WARM_MS + 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
  };

  /** A dead ops-manager row with a resume handle, whose last turn held `context` tokens. */
  async function anOpsManager(productId: string, context = 60_000) {
    const row = await createSession("product", productId, "Questions from AFK-1 · 8 Oct", "ops_manager");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await appendSessionEvent(row.id, "sdk", {
      type: "assistant",
      parent_tool_use_id: null,
      message: { content: [], usage: { input_tokens: 2, cache_read_input_tokens: context - 10, output_tokens: 8 } },
    });
    // A subagent's turn after it, much smaller, is not this conversation's context.
    await appendSessionEvent(row.id, "sdk", {
      type: "assistant",
      parent_tool_use_id: "toolu_sub",
      message: { content: [], usage: { input_tokens: 5_000 } },
    });
    return row;
  }

  /** A product with the ops manager on, and a human-filed todo whose Do routes an ops question to it. */
  async function anOpsProduct() {
    const product = await createProduct(`A warm role product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ops_manager", true);
    const asked = await createTodo(product.id, "Something to ask about", BY_HUMAN);
    return { product, asked };
  }

  const opsRows = async (productId: string) =>
    (await listSessionsFor("product", productId)).filter((s) => s.job === "ops_manager");

  const route = async (askedId: string) => {
    const r = await questionRoutes.routeToRole("do-1", askedId, "ops_manager", [{ ...QUESTION, kind: "ops" }] as never);
    return "reached" in r ? r.reached : null;
  };

  it("revives the newest while it is warm and small", async () => {
    const { product, asked } = await anOpsProduct();
    const row = await anOpsManager(product.id);
    expect(await route(asked.id)).toMatchObject({ sessionId: row.id });
    expect(await opsRows(product.id)).toHaveLength(1);
    expect(liveSessions.get(row.id)?.wokenByRoute).toBe(true);
  });

  it("starts a fresh row where the newest is cold", async () => {
    const { product, asked } = await anOpsProduct();
    const row = await anOpsManager(product.id);
    anHourLater();
    const reached = await route(asked.id);
    const rows = await opsRows(product.id);
    expect(rows).toHaveLength(2);
    const fresh = rows.find((r) => r.id !== row.id)!;
    expect(reached).toMatchObject({ sessionId: fresh.id });
    expect(fresh.title).toMatch(new RegExp(`^Questions from ${asked.ref} · `));
    expect(fresh.cliSessionId).toBeNull();
    expect(liveSessions.get(row.id)).toBeUndefined();
    expect(await payloads(fresh.id, "questions_routed")).toMatchObject([{ todo: asked.ref, questions: ["Cap?"], asker: "do-1" }]);
  });

  it("puts the role's stored hold for that Do's questions in front of them, once (AFK-11121)", async () => {
    const { product, asked } = await anOpsProduct();
    const hold = await storeRoleHold({ productId: product.id, job: "ops_manager", line: "Answer with the cap set on 26 Nov.", event: { kind: "question", todo: asked.ref }, cut: null, storedBy: null });
    const doRow = await createSession("todo", asked.id, `Do ${asked.ref}`, "do");
    const ask = async () => {
      const r = await questionRoutes.routeToRole(doRow.id, asked.id, "ops_manager", [{ ...QUESTION, kind: "ops" }] as never);
      return "reached" in r ? r.reached : null;
    };
    const reached = await ask();
    const [said] = await wordsOf(reached!.sessionId, "questions_routed");
    expect(String(said)).toMatch(new RegExp(`^Before these questions: you stored a hold owed when this todo's Do asks you something[\\s\\S]*- Owed when ${asked.ref} asks: Answer with the cap set on 26 Nov\\.[\\s\\S]*Cap\\?`));
    expect(await getRoleHold(hold.id)).toMatchObject({ toldAs: "due" });
    expect((await opsRows(product.id)).map((r) => r.title)).toEqual([expect.stringMatching(new RegExp(`^Questions from ${asked.ref} · `))]);
  });

  it("says so where a session of the role filed the asking todo, and not otherwise (AFK-12652)", async () => {
    const { product, asked } = await anOpsProduct();
    const filer = await anOpsManager(product.id);
    const own = await createTodo(product.id, "Rotate the rented Mac's key", { creator: "agent", sessionId: filer.id });
    const heard = async (todoId: string) => {
      const r = await questionRoutes.routeToRole("do-1", todoId, "ops_manager", [{ ...QUESTION, kind: "ops" }] as never);
      return String((await wordsOf(("reached" in r ? r.reached : null)!.sessionId, "questions_routed")).at(-1));
    };
    expect(await heard(own.id)).toContain("because they are about what you are accountable for, and you filed this todo.");
    expect(await heard(asked.id)).toContain("because they are about what you are accountable for, not because you filed this todo.");
  });

  it("starts a fresh row where the newest is warm but past the context ceiling", async () => {
    const { product, asked } = await anOpsProduct();
    const row = await anOpsManager(product.id, ROLE_WARM_CONTEXT + 1_000);
    const reached = await route(asked.id);
    expect(reached?.sessionId).not.toBe(row.id);
    expect(await opsRows(product.id)).toHaveLength(2);
    expect(liveSessions.get(row.id)).toBeUndefined();
  });

  /** `row` live in this process, as a background task keeps a role session live (AFK-1738). */
  async function keptLive(row: { id: string }) {
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, session);
    await running(cli, session);
    return cli;
  }

  /*
   * AFK-1738: a live role session stands in for its role only under the
   * context ceiling. A UX manager a background task kept live at 750–830k
   * read six Dos' routed questions at up to $1.40 a turn.
   */
  it("starts a fresh session for a routed question where the role's live session is over the ceiling", async () => {
    const { product, asked } = await anOpsProduct();
    const full = await anOpsManager(product.id, ROLE_WARM_CONTEXT + 1_000);
    const fullCli = await keptLive(full);

    const reached = await route(asked.id);
    const rows = await opsRows(product.id);
    expect(rows).toHaveLength(2);
    const fresh = rows.find((r) => r.id !== full.id)!;
    expect(reached).toMatchObject({ sessionId: fresh.id });
    expect(await payloads(fresh.id, "questions_routed")).toMatchObject([{ todo: asked.ref, questions: ["Cap?"], asker: "do-1" }]);
    expect(fullCli.prompts.some((p) => p.includes("Cap?"))).toBe(false);
    expect(liveSessions.get(full.id)?.status).toBe("running");

    // The next reach finds the fresh one, never the full one again.
    const again = await createTodo(product.id, "Something else to ask about", BY_HUMAN);
    expect(await route(again.id)).toMatchObject({ sessionId: fresh.id });
    expect(await opsRows(product.id)).toHaveLength(2);
    expect(fullCli.prompts.some((p) => p.includes("Cap?"))).toBe(false);

    // With two live, every other reader still gets the first live, full or not.
    expect((await liveRoles.liveOpsManager(product.id))?.id).toBe(full.id);
    expect(await liveRoles.opsManagerLive(product.id)).toBe(true);
    expect(await roleWakes.wakeRole({ altitude: "product", id: product.id }, "ops_manager", { label: "Sweep", task: platformText("Sweep."), attended: false })).toMatchObject({ ok: false, reason: "already-live" });
  });

  /*
   * AFK-4905: the ops manager's clocks ask the door for a session that hears
   * for the role, so their words never go into one past the ceiling; with
   * every live one full, a fresh one is woken beside it, titled by what
   * `say` found, and the next words go to it.
   */
  it("tells, through the door's hearsForRole, a fresh session beside a full live one, then that one", async () => {
    const { product } = await anOpsProduct();
    const full = await anOpsManager(product.id, ROLE_WARM_CONTEXT + 1_000);
    const fullCli = await keptLive(full);
    const tell = async (text: string) =>
      await roleWakes.tell(
        { roleOf: { productId: product.id, job: "ops_manager" } },
        async () => ({ message: platformText(text), event: { type: "ops_wake", payload: {} }, label: "Release to prepare" }),
        { key: "ops-wake", ifAway: "wake", hearsForRole: true, wake: { label: "Delivery proposed", attended: false } },
      );

    const first = await tell("First words.");
    expect("woke" in first && first.woke).toBeTruthy();
    const freshId = (first as { woke: string }).woke;
    const fresh = (await opsRows(product.id)).find((r) => r.id === freshId)!;
    expect(fresh.title).toMatch(/^Release to prepare/);
    await running(spawned[spawned.length - 1], liveSessions.get(freshId) as LiveSession);

    expect(await tell("Second words.")).toMatchObject({ told: { id: freshId } });
    expect(await opsRows(product.id)).toHaveLength(2);
    expect(fullCli.prompts.some((p) => p.includes("First words.") || p.includes("Second words."))).toBe(false);
  });

  /*
   * AFK-8902: a group's recovery goes to the session told of its bad while
   * that session is live, full or not, rather than waking a fresh one beside
   * it; once that session has ended, the role is woken as for any word. The
   * bad was told to the session, which read the alerts, clearing the wake's
   * mark, before the group read ok.
   */
  describe("the alert poll's recovery, told to the session told of the bad", () => {
    /**
     * A group told bad to an ops manager holding `context`, which read the
     * alerts, then read ok: `live` keeps that session live, else it has
     * ended, and `beside` is the context of another ops manager made live
     * first, so the live map's order would reach it ahead.
     */
    async function aRecovery(context: number, opts: { live: boolean; beside?: number }) {
      const { product } = await anOpsProduct();
      const source = await upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
      const other = opts.beside === undefined ? null : await anOpsManager(product.id, opts.beside);
      const otherCli = other ? await keptLive(other) : null;
      const told = await anOpsManager(product.id, context);
      const cli = opts.live ? await keptLive(told) : null;
      if (!opts.live) await setSessionStatus(told.id, "ended");
      await recordAlertReading(source.id, { groupKey: "gateway", label: "gateway behind", bad: true });
      const group = await recordAlertReading(source.id, { groupKey: "gateway", label: "gateway behind", bad: true });
      await markAlertGroupWoken(group.id, "bad", "2026-11-21T13:46:19.000Z", told.id);
      await markAlertsRead(product.id, told.id);
      const world: AlertPollWorld = {
        listActiveProducts: async () => [(await getProduct(product.id))!],
        listAlertSources,
        listAlertGroupStates,
        recordAlertReading,
        markAlertGroupWoken,
        sessionEnded: async (id) => {
          const row = await getSession(id);
          return !row || !isLiveStatus(row.status);
        },
        collect: async () => [{ groupKey: "gateway", label: "gateway behind", bad: false }],
        tell: tellAlertOpsManager,
      };
      await sweepAlertPoll(new Date("2026-11-21T13:51:19.000Z"), world);
      const gateway = (await listAlertGroupStates(product.id)).find((g) => g.groupKey === "gateway");
      return { product, told, cli, other, otherCli, gateway };
    }
    const heardRecovery = (cli: ScriptedCli | null) => until(() => !!cli?.prompts.some((p) => p.includes("- gateway behind: ok.")));

    it("tells the live session past the context ceiling, ahead of one under it live beside it, and wakes none", async () => {
      const { product, told, cli, other, otherCli, gateway } = await aRecovery(ROLE_WARM_CONTEXT + 32_000, { live: true, beside: ROLE_WARM_CONTEXT - 100_000 });
      expect(await heardRecovery(cli)).toBe(true);
      expect((await opsRows(product.id)).map((r) => r.id).sort()).toEqual([told.id, other!.id].sort());
      expect(otherCli?.prompts.some((p) => p.includes("- gateway behind: ok."))).toBe(false);
      expect(gateway).toMatchObject({ lastWokenState: "ok", wokenSessionId: told.id, toldSessionId: told.id });
    });

    it("tells the live session under the ceiling, as before", async () => {
      const { product, told, cli, gateway } = await aRecovery(ROLE_WARM_CONTEXT - 1_000, { live: true });
      expect(await heardRecovery(cli)).toBe(true);
      expect((await opsRows(product.id)).map((r) => r.id)).toEqual([told.id]);
      expect(gateway).toMatchObject({ lastWokenState: "ok", wokenSessionId: told.id });
    });

    it("wakes the role once the session told of the bad has ended", async () => {
      const { product, told, gateway } = await aRecovery(60_000, { live: false });
      const rows = await opsRows(product.id);
      expect(rows).toHaveLength(2);
      const fresh = rows.find((r) => r.id !== told.id)!;
      expect(gateway).toMatchObject({ lastWokenState: "ok", wokenSessionId: fresh.id, toldSessionId: fresh.id });
    });
  });

  it("still tells the role's live session a routed question while it is under the ceiling", async () => {
    const { product, asked } = await anOpsProduct();
    const row = await anOpsManager(product.id, ROLE_WARM_CONTEXT - 1_000);
    const cli = await keptLive(row);
    expect(await route(asked.id)).toMatchObject({ sessionId: row.id });
    expect(await opsRows(product.id)).toHaveLength(1);
    expect(await until(() => cli.prompts.some((p) => p.includes("Cap?")))).toBe(true);
  });

  it("passes over a full live session of the role as a filer's stand-in", async () => {
    const { product } = await anOpsProduct();
    const filer = await anOpsManager(product.id);
    const filed = await createTodo(product.id, "Filed by the ops manager", { creator: "agent", sessionId: filer.id });
    const full = await anOpsManager(product.id, ROLE_WARM_CONTEXT + 1_000);
    const fullCli = await keptLive(full);

    // Revived under itself, warm, rather than told to the full one live beside it.
    expect(await questionRoutes.routeToOrigin("do-1", filed.id, [QUESTION] as never)).toMatchObject({
      reached: { sessionId: filer.id },
    });
    expect(fullCli.prompts.some((p) => p.includes("Cap?"))).toBe(false);
  });

  it("keeps the product manager presenting the open sitting as the role's one over the ceiling", async () => {
    const product = await createProduct(`A presenting product manager ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const asked = await createTodo(product.id, "Something to ask about", BY_HUMAN);
    const pmRows = async () => (await listSessionsFor("product", product.id)).filter((s) => s.job === "product_manager");
    const ask = async () => {
      const r = await questionRoutes.routeToRole("do-1", asked.id, "product_manager", [{ ...QUESTION, kind: "product" }] as never);
      return "reached" in r ? r.reached : null;
    };
    const earlier = await createSession("product", product.id, "An earlier sitting", "product_manager");
    const presenter = await createSession("product", product.id, "Sitting", "product_manager");
    await setSessionCliId(presenter.id, `cli-${presenter.id}`);
    await appendSessionEvent(presenter.id, "sdk", {
      type: "assistant",
      parent_tool_use_id: null,
      message: { content: [], usage: { cache_read_input_tokens: ROLE_WARM_CONTEXT * 2 } },
    });
    const deck = await createDeckForTest(product.id);
    await markSittingBriefed(deck.id, presenter.id);
    await keptLive(presenter);
    expect(await ask()).toMatchObject({ sessionId: presenter.id });
    expect(await pmRows()).toHaveLength(2);

    // An assembler, or any other product manager not presenting, is passed over.
    await markSittingBriefed(deck.id, earlier.id);
    const reached = await ask();
    expect(reached?.sessionId).not.toBe(presenter.id);
    expect(reached?.sessionId).not.toBe(earlier.id);
    expect(await pmRows()).toHaveLength(3);
  });

  it("relaunches a newest row with no resume handle under itself, however old (AFK-560)", async () => {
    const { product, asked } = await anOpsProduct();
    const dead = await createSession("product", product.id, "Failed to spawn", "ops_manager");
    anHourLater();
    expect(await route(asked.id)).toMatchObject({ sessionId: dead.id });
    expect(await opsRows(product.id)).toHaveLength(1);
  });

  it("starts the role fresh for a held delivery where the newest is cold", async () => {
    const { product, asked } = await anOpsProduct();
    const row = await anOpsManager(product.id);
    await holdQuestion({
      productId: product.id,
      todoId: asked.id,
      sessionId: "do-1",
      question: "Cap?",
      options: QUESTION.options,
      heldFor: "ops_manager",
    });
    anHourLater();
    await heldAnswers.deliverHeld(Date.now());
    const rows = await opsRows(product.id);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id !== row.id)!.title).toMatch(/^Held questions · /);
  });

  it("reaches a cold role filer as a fresh session of its role, with the stand-in note", async () => {
    const { product } = await anOpsProduct();
    const filer = await anOpsManager(product.id);
    const filed = await createTodo(product.id, "Filed by the ops manager", { creator: "agent", sessionId: filer.id });
    anHourLater();

    const origin = await questionRoutes.routeToOrigin("do-1", filed.id, [QUESTION] as never);
    const fresh = (await opsRows(product.id)).find((r) => r.id !== filer.id)!;
    expect(origin).toMatchObject({ reached: { sessionId: fresh.id, filedAs: "ops manager" } });
    expect(fresh.title).toMatch(new RegExp(`^Questions from ${filed.ref} · `));
    expect(liveSessions.get(filer.id)).toBeUndefined();
    expect(liveSessions.get(fresh.id)?.revivedBy).toEqual(new Set(["do-1"]));
    expect(await until(() => spawned[0]?.prompts.some((p) => p.includes("asks you first")))).toBe(true);
    expect(spawned[0].prompts.find((p) => p.includes("asks you first"))).toContain(
      `${filer.ref}, an earlier session of your role`,
    );
  });

  it("still revives a warm role filer under itself", async () => {
    const { product } = await anOpsProduct();
    const filer = await anOpsManager(product.id);
    const filed = await createTodo(product.id, "Filed by the ops manager", { creator: "agent", sessionId: filer.id });
    expect(await questionRoutes.routeToOrigin("do-1", filed.id, [QUESTION] as never)).toMatchObject({
      reached: { sessionId: filer.id },
    });
    expect(await opsRows(product.id)).toHaveLength(1);
  });

  it("gives a cold role filer's work review to a fresh session of its role", async () => {
    const { product } = await anOpsProduct();
    const filer = await anOpsManager(product.id);
    const a = await createTodo(product.id, "One", { creator: "agent", sessionId: filer.id });
    await setTodoState(BY_PLATFORM, a.id, "closed");
    anHourLater();

    expect(await filerReach.reviewWork({ sessionId: filer.id })).toBe(true);
    const fresh = (await opsRows(product.id)).find((r) => r.id !== filer.id)!;
    expect(fresh.title).toMatch(/^Work review · /);
    expect(await payloads(fresh.id, "work_review")).toEqual([{ revived: true }]);
    // Its words are kept on the event, roll-up rule and all (AFK-10919).
    const [said] = await wordsOf(fresh.id, "work_review");
    expect(said).toContain("One");
    expect(said).toContain(ROLL_UP_RULE);
    expect(liveSessions.get(filer.id)).toBeUndefined();
  });

  it("revives an exploration that filed the work however cold", async () => {
    const { product } = await anOpsProduct();
    const explorer = await createSession("product", product.id, "An exploration");
    await setSessionCliId(explorer.id, `cli-${explorer.id}`);
    await appendSessionEvent(explorer.id, "sdk", {
      type: "assistant",
      parent_tool_use_id: null,
      message: { content: [], usage: { cache_read_input_tokens: ROLE_WARM_CONTEXT * 2 } },
    });
    const filed = await createTodo(product.id, "Drawn", { creator: "agent", sessionId: explorer.id });
    anHourLater();
    expect(await questionRoutes.routeToOrigin("do-1", filed.id, [QUESTION] as never)).toMatchObject({
      reached: { sessionId: explorer.id },
    });
    expect((await listSessionsFor("product", product.id)).map((s) => s.id)).toEqual([explorer.id]);
    expect(liveSessions.get(explorer.id)?.revivedBy).toEqual(new Set(["do-1"]));
  });
});

/*
 * AFK-438. A product's credentials reach a session's spawn as variables
 * naming their files, by job, and a missing file stops the spawn naming it.
 * The briefing names the variables and nothing else about them.
 */
describe("credentials at spawn", () => {
  let n = 0;

  async function aDoWithKubeconfig() {
    const product = await createProduct(`Fenced ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Ship it", BY_HUMAN);
    const file = path.join(mkdtempSync(path.join(tmpdir(), "afk-credential-")), "kubeconfig");
    writeFileSync(file, "apiVersion: v1\n", { mode: 0o600 });
    await createCredential({ productId: product.id }, "KUBECONFIG", ["do"], file);
    const session = await createSession("todo", todo.id, "a do", "do");
    return { product, todo, file, session };
  }

  it("hands a Do the variables its job was given", async () => {
    const { session, file } = await aDoWithKubeconfig();
    let handed: Record<string, string> | undefined;
    const live = new LiveSession(session.id, async () => testSpec(), {
      query: (params) => {
        handed = params.credentials;
        throw new Error("stop here");
      },
    });
    await live.start({ text: "go" });
    // Handed as a copy in the session's own directory, never by its path on the server (AFK-1933, AFK-2282).
    expect(handed).toEqual({ KUBECONFIG: expect.stringMatching(new RegExp(`/${session.id}/credentials/kubeconfig$`)) });
    expect(readFileSync(handed!.KUBECONFIG, "utf8")).toBe(readFileSync(file, "utf8"));
  });

  it("fails the spawn, naming the file, when a credential's file is gone", async () => {
    const { session, file } = await aDoWithKubeconfig();
    rmSync(file);
    const query = vi.fn();
    const live = new LiveSession(session.id, async () => testSpec(), { query });
    await live.start({ text: "go" });
    expect(query).not.toHaveBeenCalled();
    expect(live.status).toBe("error");
    expect((await payloads(session.id, "error")).map((p) => p.message)).toEqual([
      expect.stringContaining(`KUBECONFIG credential for Do could not be read from ${file} (ENOENT)`),
    ]);
  });

  it("records a start that failed where no wait stood as such on its error, and any other failure as before (AFK-9300)", async () => {
    const { session } = await aDoWithKubeconfig();
    const why = "it waited 3 minutes for room in Acme's cell, then its runner in Acme's cell did not say hello within 20 min";
    await new LiveSession(session.id, async () => testSpec(), { query: () => Promise.reject(new NoWaitStood(why)) }).start({ text: "go" });
    expect(await payloads(session.id, "error")).toEqual([{ message: why, noWait: true }]);
    const other = (await aDoWithKubeconfig()).session;
    await new LiveSession(other.id, async () => testSpec(), { query: () => Promise.reject(new Error("its runner in Acme's cell did not say hello within 20 min")) }).start({ text: "go" });
    expect(await payloads(other.id, "error")).toEqual([{ message: "its runner in Acme's cell did not say hello within 20 min" }]);
  });

  it("puts the credentials over the login shell's, under afk's own", async () => {
    const env = await sessionEnv(tokenAccount("sk-ant-oat01-test"), undefined, { KUBECONFIG: "/k" });
    expect(env.KUBECONFIG).toBe("/k");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-test");
  });

  it("lists afk's guard first in KUBECONFIG where no credential names one (AFK-1084)", async () => {
    const env = await sessionEnv(tokenAccount("sk-ant-oat01-test"));
    expect(env.KUBECONFIG?.split(":")[0]).toMatch(/no-default-context\.yaml$/);
  });

  it("names the variables in the briefing, never the file", async () => {
    const { todo, session, file } = await aDoWithKubeconfig();
    const spec = await TODO_MODES.do.spec(todo.id, session.id);
    expect(spec.systemPromptAppend).toContain("Your environment contains `KUBECONFIG`, set on this product or its client for Do sessions");
    expect(spec.systemPromptAppend).not.toContain(file);
    const { product } = await aDoWithKubeconfig();
    const explore = await createSession("product", product.id, "a look");
    expect((await PRODUCT_JOBS.explore(product.id, explore.id)).systemPromptAppend).not.toContain("Your environment carries");
  });
});

/**
 * AFK-548: a start or a revive whose spec or spawn throws before the process
 * is up gives back what it used up — the wait, the Ready mark, the answers
 * marked told — and leaves its failure on the todo for the card and the
 * backoff.
 */
describe("a start that fails before its process is up", () => {
  let n = 0;
  let spawned: ScriptedCli[];
  /** Whether the next spawn throws, as an unreadable account token does. */
  let spawnFails: boolean;
  /**
   * Whether the next CLI spawns and then dies before its first turn, as a
   * resume of a conversation the CLI no longer has does.
   */
  let diesBeforeInit: boolean;
  /**
   * Whether the next CLI answers with an error result of no turns and no
   * init, then sits idle, as a resume of an expired transcript did on 18 Oct
   * 2026 (AFK-1349).
   */
  let answersStale: boolean;
  /** Held spawns wait on this; null spawns at once. */
  let gate: Promise<void> | null;
  const realFactory = sessionManager.liveSession;

  beforeEach(() => {
    spawned = [];
    spawnFails = false;
    diesBeforeInit = false;
    answersStale = false;
    gate = null;
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      return new LiveSession(id, async () => testSpec(), {
        query: async (params) => {
          if (gate) await gate;
          if (spawnFails) throw new Error("Personal's Claude token could not be read from /x (EACCES).");
          spawned.push(cli);
          const q = cli.fn(params);
          if (diesBeforeInit) cli.fail(new Error("No conversation found with session ID: cli-stale"));
          else if (answersStale) cli.push(staleResumeResult());
          else cli.push(initMessage(`cli-${id}`));
          return q;
        },
      });
    };
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
  });

  /** A todo on Activity whose Do has ended with a resume handle, and its peer name. */
  async function aParkedDo() {
    const product = await createProduct(`A failing-start product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const todo = await createTodo(product.id, "Wait on dev", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const row = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    const name = `${(await getProduct(product.id))!.slug}/do/${todo.ref}`;
    return { product, todo, row, name };
  }

  /** An answered sitting question on that todo, not yet told. */
  async function anAnswer(p: { product: { id: string }; todo: { id: string }; row: { id: string } }, question: string) {
    const q = await deferQuestion({
      productId: p.product.id,
      todoId: p.todo.id,
      sessionId: p.row.id,
      question,
      options: [{ label: "Yes" }, { label: "No" }],
    });
    await answerDeferredQuestion(q.id, ["Yes"], null);
    return q;
  }

  const settled = () => new Promise((r) => setTimeout(r, 20));

  it("puts a due rest's wait back, and the card names the failure", async () => {
    const parked = await aParkedDo();
    await setTodoWait(BY_PLATFORM, parked.todo.id, {
      on: { kind: "health", url: "https://dev.example.com/health", commit: "c6fffe4" },
      why: "dev reaching c6fffe4",
    });
    await markWaitMet(parked.todo.id);
    const before = (await getTodo(parked.todo.id))!;
    spawnFails = true;

    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    await settled();

    const after = (await getTodo(parked.todo.id))!;
    expect(after).toMatchObject({
      waitOn: before.waitOn,
      restWhy: "dev reaching c6fffe4",
      waitMetAt: before.waitMetAt,
      startFailures: 1,
    });
    expect(after.startFailedWhy).toBe(
      "didn't start · Personal's Claude token could not be read from /x (EACCES).",
    );

    // Fixed, the next revive comes up and the failure is forgotten.
    spawnFails = false;
    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    expect(await until(() => spawned.length === 1)).toBe(true);
    await settled();
    expect(await getTodo(parked.todo.id)).toMatchObject({ waitOn: null, startFailedAt: null, startFailures: 0 });
  });

  it("leaves a saved message untold and the wait standing where its revive never comes up, and the retry tells it (AFK-1649)", async () => {
    const parked = await aParkedDo();
    await setTodoWait(BY_PLATFORM, parked.todo.id, {
      on: { kind: "health", url: "https://dev.example.com/health", commit: "c6fffe4" },
      why: "dev reaching c6fffe4",
    });
    expect(await peerMessages.deliverToParked("x/role/X-1", parked.name, "SHOP-403 is done; nothing of yours changes.")).toBeTruthy();
    spawnFails = true;
    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    await settled();
    expect(await untoldDoMessagesFor(parked.todo.id)).toHaveLength(1);
    expect(await getTodo(parked.todo.id)).toMatchObject({ restWhy: "dev reaching c6fffe4", startFailures: 1 });
    expect((await getTodo(parked.todo.id))!.waitOn).toMatchObject({ kind: "health" });
    expect((await getTodo(parked.todo.id))!.waitMetAt).not.toBeNull();

    spawnFails = false;
    expect(await answerDelivery.retryAnswers(parked.todo.id)).toBe(true);
    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes("SHOP-403 is done"))))).toBe(true);
    await settled();
    expect(await untoldDoMessagesFor(parked.todo.id)).toEqual([]);
  });

  it("tells a verify wait's verdict beside a peer's message saved after it, the verdict first (AFK-2570)", async () => {
    const parked = await aParkedDo();
    const verify = { kind: "verify", verificationId: "v-1", repo: "afk", branch: "fix", round: 1 } as const;
    await setTodoWait(BY_PLATFORM, parked.todo.id, { on: verify, why: "my Verify's verdict" });
    await setTodoWait(BY_PLATFORM, parked.todo.id, {
      on: { ...verify, outcome: "sent_back", said: "Your Verify sent it back: F1 \"the test never runs\"." },
      why: "my Verify's verdict",
    });
    await markWaitMet(parked.todo.id);
    expect(await peerMessages.deliverToParked("x/do/X-2", parked.name, "Landing now.")).toBeTruthy();

    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes("Landing now."))))).toBe(true);
    await settled();
    const prompts = spawned[0].prompts;
    const verdict = prompts.findIndex((p) => p.includes("F1 \"the test never runs\""));
    expect(verdict).toBeGreaterThanOrEqual(0);
    expect(verdict).toBeLessThan(prompts.findIndex((p) => p.includes("Landing now.")));
    expect(await untoldDoMessagesFor(parked.todo.id)).toEqual([]);
  });

  it("tells a landing wait's end beside a peer's message saved after it (AFK-2570)", async () => {
    const parked = await aParkedDo();
    const landing = { kind: "landing", landingId: "l-1", repo: "afk", branch: "fix" } as const;
    await setTodoWait(BY_PLATFORM, parked.todo.id, {
      on: { ...landing, outcome: "conflict", said: "Your landing on afk met a conflict in src/a.ts." },
      why: "my landing",
    });
    await markWaitMet(parked.todo.id);
    expect(await peerMessages.deliverToParked("x/do/X-2", parked.name, "Landing now.")).toBeTruthy();

    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes("Landing now."))))).toBe(true);
    await settled();
    const prompts = spawned[0].prompts;
    const ended = prompts.findIndex((p) => p.includes("met a conflict in src/a.ts"));
    expect(ended).toBeGreaterThanOrEqual(0);
    expect(ended).toBeLessThan(prompts.findIndex((p) => p.includes("Landing now.")));
  });

  it("tells only the peer's message where the verdict has not come (AFK-2570)", async () => {
    const parked = await aParkedDo();
    await setTodoWait(BY_PLATFORM, parked.todo.id, {
      on: { kind: "verify", verificationId: "v-1", repo: "afk", branch: "fix", round: 1 },
      why: "my Verify's verdict",
    });
    expect(await peerMessages.deliverToParked("x/do/X-2", parked.name, "Landing now.")).toBeTruthy();

    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes("Landing now."))))).toBe(true);
    await settled();
    expect(spawned[0].prompts.some((p) => p.includes("my Verify's verdict"))).toBe(false);
  });

  it("un-tells the sitting's answers, and the sweep's retry tells them once it comes up", async () => {
    const parked = await aParkedDo();
    await setTodoWait(BY_PLATFORM, parked.todo.id, { on: { kind: "sitting" }, why: "the sitting's answer to: Ship it?" });
    const q = await anAnswer(parked, "Ship it?");
    spawnFails = true;

    // Due, for the sweep (AFK-589), and the sweep's revive fails.
    expect(await answerDelivery.deliverSittingAnswers(parked.todo.id)).toBe(true);
    expect((await getTodo(parked.todo.id))!.waitMetAt).not.toBeNull();
    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    await settled();
    expect((await getDeferredQuestion(q.id))!.toldAt).toBeNull();
    expect(await getTodo(parked.todo.id)).toMatchObject({ waitOn: { kind: "sitting" }, startFailures: 1 });
    expect((await getTodo(parked.todo.id))!.waitMetAt).not.toBeNull();

    spawnFails = false;
    expect(await answerDelivery.retryAnswers(parked.todo.id)).toBe(true);
    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes("Ship it?"))))).toBe(true);
    await settled();
    expect((await getDeferredQuestion(q.id))!.toldAt).not.toBeNull();
    expect(await getTodo(parked.todo.id)).toMatchObject({ startFailedAt: null, waitOn: null });
    // Told once: the revive's own message, and nothing again when it came up.
    expect(spawned[0].prompts.filter((p) => p.includes("Ship it?"))).toHaveLength(1);
  });

  it("tells a second answer given in the spawn window once, and un-tells both if the spawn fails", async () => {
    const parked = await aParkedDo();
    let release!: () => void;
    gate = new Promise((r) => (release = r));
    const first = await anAnswer(parked, "First?");
    expect(await answerDelivery.deliverSittingAnswers(parked.todo.id)).toBe(true);
    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    const second = await anAnswer(parked, "Second?");
    expect(await answerDelivery.deliverSittingAnswers(parked.todo.id)).toBe(true);
    // The first told by the revive; the second, given while it starts, held
    // for the end of its first turn, and the first not told again.
    expect((await getDeferredQuestion(first.id))!.toldAt).not.toBeNull();
    expect((await getDeferredQuestion(second.id))!.toldAt).toBeNull();

    spawnFails = true;
    release();
    await settled();
    expect((await getDeferredQuestion(first.id))!.toldAt).toBeNull();
    expect((await getDeferredQuestion(second.id))!.toldAt).toBeNull();
  });

  it("hears each answer once where the spawn in that window comes up", async () => {
    const parked = await aParkedDo();
    let release!: () => void;
    gate = new Promise((r) => (release = r));
    await anAnswer(parked, "First?");
    await answerDelivery.deliverSittingAnswers(parked.todo.id);
    await sessionRevives.reviveRest(parked.todo.id);
    await anAnswer(parked, "Second?");
    await answerDelivery.deliverSittingAnswers(parked.todo.id);
    release();
    // The second opens the revive's next turn.
    expect(await until(() => spawned[0]?.prompts.some((p) => p.includes("First?")) ?? false)).toBe(true);
    spawned[0].push(resultMessage());
    expect(await until(() => spawned[0]?.prompts.some((p) => p.includes("Second?")) ?? false)).toBe(true);
    const prompts = spawned[0].prompts.join("\n");
    expect(prompts.match(/First\?/g)).toHaveLength(1);
    expect(prompts.match(/Second\?/g)).toHaveLength(1);
  });

  it("un-tells answers and puts the wait back where the CLI spawns and dies before its first turn", async () => {
    const parked = await aParkedDo();
    await setTodoWait(BY_PLATFORM, parked.todo.id, { on: { kind: "sitting" }, why: "the sitting's answer to: Ship it?" });
    const q = await anAnswer(parked, "Ship it?");
    diesBeforeInit = true;

    expect(await answerDelivery.deliverSittingAnswers(parked.todo.id)).toBe(true);
    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    expect(await until(() => spawned.length === 1)).toBe(true);
    await settled();

    expect((await getDeferredQuestion(q.id))!.toldAt).toBeNull();
    expect(await getTodo(parked.todo.id)).toMatchObject({ waitOn: { kind: "sitting" }, startFailures: 1 });
    expect((await getTodo(parked.todo.id))!.startFailedWhy).toBe(
      "didn't start · Claude Code no longer has its conversation",
    );
  });

  it("puts the wait back where the CLI answers a resume it no longer has with an error result, before any init (AFK-1349)", async () => {
    const parked = await aParkedDo();
    await setTodoWait(BY_PLATFORM, parked.todo.id, { on: { kind: "sitting" }, why: "the sitting's answer to: Ship it?" });
    await anAnswer(parked, "Ship it?");
    answersStale = true;

    expect(await answerDelivery.deliverSittingAnswers(parked.todo.id)).toBe(true);
    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    expect(await until(() => spawned.length === 1)).toBe(true);
    await settled();

    expect(await getTodo(parked.todo.id)).toMatchObject({ waitOn: { kind: "sitting" }, startFailures: 1 });
    expect((await getTodo(parked.todo.id))!.startFailedWhy).toBe(
      "didn't start · Claude Code no longer has its conversation",
    );
  });

  it("forgets a handle Claude Code says it no longer has, so the next wake finds nothing to resume (AFK-2212)", async () => {
    const parked = await aParkedDo();
    await setSessionCliId(parked.row.id, "cli-stale");
    await setTodoWait(BY_PLATFORM, parked.todo.id, { on: { kind: "sitting" }, why: "the sitting's answer to: Ship it?" });
    await markWaitMet(parked.todo.id);
    diesBeforeInit = true;

    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    expect(await until(async () => (await getSession(parked.row.id))!.cliSessionId === null)).toBe(true);
    const lost = (await listSessionEvents(parked.row.id)).filter((e) => e.type === "conversation_lost");
    expect(lost.map((e) => e.payload)).toEqual([{ handle: "cli-stale" }]);
    expect((await getTodo(parked.todo.id))!.startFailedWhy).toBe(
      "didn't start · Claude Code no longer has its conversation",
    );

    // The next wake spawns nothing: there is no conversation to resume.
    expect(await sessionRevives.reviveRest(parked.todo.id)).toBe("no Do session to resume");
    expect(spawned).toHaveLength(1);
  });

  it("keeps a handle where the conversation Claude Code could not find was another (AFK-2212)", async () => {
    const parked = await aParkedDo();
    await setTodoWait(BY_PLATFORM, parked.todo.id, { on: { kind: "sitting" }, why: "the sitting's answer to: Ship it?" });
    await markWaitMet(parked.todo.id);
    answersStale = true;

    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    expect(await until(async () => (await getTodo(parked.todo.id))!.startFailures === 1)).toBe(true);
    await settled();
    expect((await getSession(parked.row.id))!.cliSessionId).toBe(`cli-${parked.row.id}`);
    expect((await listSessionEvents(parked.row.id)).some((e) => e.type === "conversation_lost")).toBe(false);
  });

  it("ends a session whose start failed on an error result, so a message to it is refused (AFK-2265)", async () => {
    const parked = await aParkedDo();
    await setSessionCliId(parked.row.id, "cli-stale");
    await setTodoWait(BY_PLATFORM, parked.todo.id, { on: { kind: "sitting" }, why: "the sitting's answer to: Ship it?" });
    await markWaitMet(parked.todo.id);
    answersStale = true;

    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    const live = liveSessions.get(parked.row.id)!;
    expect(await live.startOutcome).toEqual({ up: false, why: "No conversation found with session ID: cli-stale" });
    expect(await until(() => live.status === "error")).toBe(true);
    // Its CLI went, and the failure is said once.
    expect(spawned[0].closes).toBeGreaterThan(0);
    expect((await payloads(parked.row.id, "error")).map((p) => p.message)).toEqual([
      "No conversation found with session ID: cli-stale",
    ]);
    expect(await until(async () => (await getSession(parked.row.id))!.cliSessionId === null)).toBe(true);
    expect((await getSession(parked.row.id))!.status).toBe("error");

    // A message goes through resume, which says why it can't.
    await expect(sessionRevives.resume(parked.row.id, { text: "Hello?" })).rejects.toThrow(/cannot be resumed/);
    expect(spawned).toHaveLength(1);
  });

  it("leaves a session up when an error result of no turns follows its init", async () => {
    const parked = await aParkedDo();
    await setTodoWait(BY_PLATFORM, parked.todo.id, { on: { kind: "sitting" }, why: "the sitting's answer to: Ship it?" });
    await markWaitMet(parked.todo.id);

    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    const live = liveSessions.get(parked.row.id)!;
    expect(await live.startOutcome).toEqual({ up: true });
    spawned[0].push(staleResumeResult());
    expect(await until(() => live.status === "idle")).toBe(true);
    expect(await payloads(parked.row.id, "error")).toEqual([]);
  });

  describe("a peer's message whose role session never comes up (AFK-5298)", () => {
    const why = "its runner in Acme's cell did not say hello within 20 min";

    async function aRole(productId: string) {
      const role = await createSession("product", productId, "Message for X", "tech_lead");
      await appendSessionEvent(role.id, "status", { status: "starting" });
      await appendSessionEvent(role.id, "cell_waiting", { line: "waiting for a node in Acme's cell" });
      return role;
    }

    it("tells the parked Do that sent it, once the start the hook gave up on fails", async () => {
      const parked = await aParkedDo();
      const role = await aRole(parked.product.id);
      let fail: ((why: string) => void | Promise<void>) | null = null;
      peerMessages.tellPeerIfLost({ id: role.id, ifStartFails: (undo) => void (fail = undo) }, parked.row.id, "shop/role/SHOP-9", "is SHOP-1 yours?");
      expect(await untoldDoMessagesFor(parked.todo.id)).toEqual([]);
      await appendSessionEvent(role.id, "error", { message: why });
      await fail!(why);
      const [said] = await untoldDoMessagesFor(parked.todo.id);
      expect(said.message).toContain("Your message to shop/role/SHOP-9 was not delivered after all");
      expect(said.message).toContain(`(${why}, while waiting for a node in Acme's cell)`);
      expect(said.message).toContain('"is SHOP-1 yours?"');
      expect((await getTodo(parked.todo.id))!.waitMetAt).not.toBeNull();
      expect(spawned).toEqual([]);
    });

    it("tells each sender whose message a restart took with a role's start, and none whose role came up", async () => {
      const { tellLostPeerMessages } = await import("./session-boot-sweep");
      const parked = await aParkedDo();
      const lost = await aRole(parked.product.id);
      await appendSessionEvent(lost.id, "peer_message_revived", { session: "SHOP-9", from: parked.name, text: "could you read those Verify sessions?" });
      await appendSessionEvent(lost.id, "error", { message: "the platform restarted before this turn finished" });
      const up = await aRole(parked.product.id);
      await appendSessionEvent(up.id, "peer_message_revived", { session: "SHOP-8", from: parked.name, text: "heard" });
      await appendSessionEvent(up.id, "sdk", { type: "system", subtype: "init" });
      await appendSessionEvent(up.id, "error", { message: "the platform restarted before this turn finished" });

      expect(await tellLostPeerMessages([lost.id, up.id])).toBe(1);
      const said = (await untoldDoMessagesFor(parked.todo.id)).map((m) => m.message);
      expect(said).toEqual([expect.stringContaining("Your message to SHOP-9 was not delivered after all")]);
      expect(said[0]).toContain("the platform restarted before this turn finished, while waiting for a node in Acme's cell");
    });

    /*
     * AFK-8353: a reply that revived an exploration, or a message that woke
     * a role's session warm, carries a handle, so the boot revives the row
     * on it rather than marking it errored, and resumes it without the
     * message. Its sender is told so; one whose revive the boot refused hears
     * that its reader never came up, in the words its reader's kind takes.
     */
    async function aCutRevive(productId: string, from: string, job?: "tech_lead") {
      const row = job ? await createSession("product", productId, "Tech lead", job) : await createSession("product", productId, "An exploration");
      await setSessionCliId(row.id, `cli-${row.id}`);
      // An earlier life that came up, and ended idle.
      await appendSessionEvent(row.id, "peer_message_revived", { session: row.ref, from, text: "heard before" });
      await appendSessionEvent(row.id, "status", { status: "starting" });
      await appendSessionEvent(row.id, "sdk", { type: "system", subtype: "init" });
      await appendSessionEvent(row.id, "session_ended", { by: "afk", idle: true });
      // The revive the restart cut, before its first turn.
      await appendSessionEvent(row.id, "peer_message_revived", { session: row.ref, from, text: "X-13 replayed, green." });
      await appendSessionEvent(row.id, "status", { status: "starting" });
      await appendSessionEvent(row.id, "cell_waiting", { line: "waiting for a node in Acme's cell" });
      return row;
    }

    /** A parked Do to hear the tells, which the boot leaves alone. */
    async function aSender() {
      const parked = await aParkedDo();
      await setSessionStatus(parked.row.id, "ended");
      return parked;
    }

    const heardBy = async (todoId: string) => (await untoldDoMessagesFor(todoId)).map((m) => m.message);

    it("tells a reply's sender where the boot revived the exploration its reply woke, without the reply", async () => {
      const { startSessionBootSweep } = await import("./session-boot-sweep");
      const parked = await aSender();
      const exploration = await aCutRevive(parked.product.id, parked.name);

      await startSessionBootSweep();
      expect(liveSessions.get(exploration.id)).toBeDefined();
      expect(await until(async () => (await heardBy(parked.todo.id)).length > 0)).toBe(true);
      expect(await heardBy(parked.todo.id)).toEqual([
        expect.stringContaining(
          `Your reply to ${exploration.ref} was not delivered after all: the platform revived that exploration to hear it, and a restart cut the revive before it read your reply. It is back, but without your reply, so nobody has read it. It began: "X-13 replayed, green.". Send it again if it still matters.`,
        ),
      ]);
    });

    it("tells a message's sender where the boot revived the role's session it woke warm, without the message", async () => {
      const { startSessionBootSweep } = await import("./session-boot-sweep");
      const parked = await aSender();
      await setProductRole(parked.product.id, "tech_lead", true);
      const role = await aCutRevive(parked.product.id, parked.name, "tech_lead");

      await startSessionBootSweep();
      expect(liveSessions.get(role.id)).toBeDefined();
      expect(await until(async () => (await heardBy(parked.todo.id)).length > 0)).toBe(true);
      expect(await heardBy(parked.todo.id)).toEqual([
        expect.stringContaining(
          `Your message to ${role.ref} was not delivered after all: a restart cut the start of the session of its role that the platform woke to hear it, before it read your message. That session is back, but without your message, so nobody has read it. It began: "X-13 replayed, green.". Send it again if it still matters.`,
        ),
      ]);
    });

    it("tells a reply's sender where the boot could not revive the exploration its reply woke, in an exploration's words", async () => {
      const { startSessionBootSweep } = await import("./session-boot-sweep");
      const parked = await aSender();
      const exploration = await aCutRevive(parked.product.id, parked.name);
      const refused = vi.spyOn(sessionRevives, "reviveLost").mockResolvedValueOnce(false);
      try {
        await startSessionBootSweep();
      } finally {
        refused.mockRestore();
      }
      expect((await getSession(exploration.id))!.status).toBe("error");
      expect(await until(async () => (await heardBy(parked.todo.id)).length > 0)).toBe(true);
      expect(await heardBy(parked.todo.id)).toEqual([
        expect.stringContaining(
          `Your reply to ${exploration.ref} was not delivered after all: the platform revived that exploration to hear it, and it never came up (the platform restarted before this turn finished, while waiting for a node in Acme's cell), so nobody read it. It began: "X-13 replayed, green.". Send it again if it still matters.`,
        ),
      ]);
    });
  });

  describe("the Delivery lead's ask of a filer (AFK-1349)", () => {
    const items = (ref: string) => [{ ref, title: "Old", kind: "stale" as const, why: "unmoved since September" }];

    async function askOf(filer: { id: string }, product: { id: string }, todo: { id: string; ref: string }) {
      const lead = await createSession("product", product.id, "Delivery lead", "delivery_lead");
      let recorded: StaleAsk | null = null;
      const reached = await filerReach.askFiler(filer.id, lead.id, items(todo.ref), async (to) => {
        [recorded] = await recordStaleAsks(product.id, lead.id, [{ todoId: todo.id, filerSessionId: to, batch: "day:x", kind: "stale", why: "old" }]);
      });
      return { reached, recorded: () => recorded };
    }

    it("saves the ask for a filer that is a parked Do, recorded as out with it (AFK-1649)", async () => {
      const parked = await aParkedDo();
      const stale = await createTodo(parked.product.id, "Old", { creator: "agent", sessionId: parked.row.id });
      const { reached, recorded } = await askOf(parked.row, parked.product, stale);
      expect(reached).toBe(parked.row.id);
      expect(recorded()!.filerSessionId).toBe(parked.row.id);
      expect(spawned).toEqual([]);
      expect((await untoldDoMessagesFor(parked.todo.id))[0].message).toContain("The Delivery lead");
    });

    it("counts a filer whose revive fails to start as dead, so its ask is the lead's to judge", async () => {
      const parked = await aParkedDo();
      // Its own todo closed: not parked, so revived as before.
      await setTodoState(BY_PLATFORM, parked.todo.id, "closed");
      const stale = await createTodo(parked.product.id, "Old", { creator: "agent", sessionId: parked.row.id });
      answersStale = true;
      const { reached, recorded } = await askOf(parked.row, parked.product, stale);
      expect(reached).toBe(parked.row.id);
      expect(await until(() => spawned.length === 1)).toBe(true);
      expect(await until(async () => (await deadFilerWhy(recorded()!)) !== null)).toBe(true);
      expect(await deadFilerWhy(recorded()!)).toBe("No conversation found with session ID: cli-stale");
      expect(await liveSessions.get(parked.row.id)!.startOutcome).toEqual({
        up: false,
        why: "No conversation found with session ID: cli-stale",
      });
    });

    it("counts one whose revive comes up as reached, not dead", async () => {
      const parked = await aParkedDo();
      await setTodoState(BY_PLATFORM, parked.todo.id, "closed");
      const stale = await createTodo(parked.product.id, "Old", { creator: "agent", sessionId: parked.row.id });
      const { reached, recorded } = await askOf(parked.row, parked.product, stale);
      expect(reached).toBe(parked.row.id);
      expect(await until(() => spawned[0]?.prompts.some((p) => p.includes("The Delivery lead")) ?? false)).toBe(true);
      await settled();
      expect(await deadFilerWhy(recorded()!)).toBeNull();
    });

    it("reaches a cold role filer as its role, fresh, and a role switched off not at all", async () => {
      const product = await createProduct(`A role filer ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      await setProductRole(product.id, "product_manager", true);
      const pm = await createSession("product", product.id, "Product manager", "product_manager");
      const stale = await createTodo(product.id, "Old", { creator: "agent", sessionId: pm.id });
      const { reached, recorded } = await askOf(pm, product, stale);
      expect(reached).not.toBeNull();
      expect(reached).not.toBe(pm.id);
      expect(recorded()!.filerSessionId).toBe(reached);
      expect((await getSession(reached!))!.job).toBe("product_manager");
      expect(await until(() => spawned[0]?.prompts.some((p) => p.includes(stale.ref)) ?? false)).toBe(true);
      await settled();
      expect(await deadFilerWhy(recorded()!)).toBeNull();

      await setProductRole(product.id, "product_manager", false);
      const off = await askOf(pm, product, await createTodo(product.id, "Older", { creator: "agent", sessionId: pm.id }));
      expect(off.reached).toBeNull();
      expect(off.recorded()).toBeNull();
    });
  });

  /**
   * AFK-625: answers due to a parked Do waited for the sweep's revive, and a
   * human's or a peer's message cleared the stamp it would have told them on
   * and revived the Do with the message alone, so it asked them again.
   */
  describe("answers owed to a parked Do, on any wake", () => {
    async function aDoOwedAnAnswer() {
      const parked = await aParkedDo();
      await setTodoWait(BY_PLATFORM, parked.todo.id, { on: { kind: "sitting" }, why: "the sitting's answer to: Ship it?" });
      const q = await anAnswer(parked, "Ship it?");
      // Due for the sweep, which the caps hold (AFK-589).
      expect(await answerDelivery.deliverSittingAnswers(parked.todo.id)).toBe(true);
      expect((await getTodo(parked.todo.id))!.waitMetAt).not.toBeNull();
      return { ...parked, q };
    }

    it("hands them to it ahead of the user's message, and nothing is left due", async () => {
      const { todo, row, q } = await aDoOwedAnAnswer();
      await sessionRevives.resume(row.id, { text: "Ask again please" });
      expect(await until(() => spawned[0]?.prompts.some((p) => p === "Ask again please") ?? false)).toBe(true);
      const prompts = spawned[0].prompts;
      const answer = prompts.findIndex((p) => p.includes("Ship it?") && p.includes("These are the user's own answers"));
      expect(answer).toBeGreaterThanOrEqual(0);
      expect(answer).toBeLessThan(prompts.indexOf("Ask again please"));
      expect((await listSessionEvents(row.id)).filter((e) => e.type === "user_input").map((e) => e.payload)).toEqual([
        { text: "Ask again please", attachments: [] },
      ]);
      await settled();
      expect((await getDeferredQuestion(q.id))!.toldAt).not.toBeNull();
      expect(await owedAnswers.owesAnswers(todo.id)).toBe(false);
      expect(await getTodo(todo.id)).toMatchObject({ waitOn: null, waitMetAt: null });
    });

    it("hands them to it ahead of a peer's message, in the sweep's one revive", async () => {
      const { todo, name, q } = await aDoOwedAnAnswer();
      expect(await peerMessages.deliverToParked("x/role/X-1", name, "SHOP-403 is done.")).toBeTruthy();
      expect(spawned).toEqual([]);
      expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
      expect(await until(() => spawned[0]?.prompts.some((p) => p.includes("SHOP-403 is done.")) ?? false)).toBe(true);
      const prompts = spawned[0].prompts;
      const answer = prompts.findIndex((p) => p.includes("Ship it?"));
      expect(answer).toBeGreaterThanOrEqual(0);
      expect(answer).toBeLessThan(prompts.findIndex((p) => p.includes("SHOP-403 is done.")));
      await settled();
      expect((await getDeferredQuestion(q.id))!.toldAt).not.toBeNull();
      expect(await getTodo(todo.id)).toMatchObject({ waitOn: null, waitMetAt: null });
    });

    it("puts back the wait and the untold answers where the user's revive never comes up", async () => {
      const { todo, row, q } = await aDoOwedAnAnswer();
      const before = (await getTodo(todo.id))!;
      spawnFails = true;
      await sessionRevives.resume(row.id, { text: "Consent to both" });
      await settled();
      expect((await getDeferredQuestion(q.id))!.toldAt).toBeNull();
      expect(await getTodo(todo.id)).toMatchObject({
        waitOn: { kind: "sitting" },
        waitMetAt: before.waitMetAt,
        startFailures: 1,
      });
      expect(await owedAnswers.owesAnswers(todo.id)).toBe(true);
    });

    it("tells the parked Do a Start revives, ahead of the Start line (AFK-2300)", async () => {
      const { todo, row, q } = await aDoOwedAnAnswer();
      const session = await sessionStarts.startTodoSession(todo.id, undefined, "do");
      expect(session.id).toBe(row.id);
      expect(await until(() => spawned[0]?.prompts.some((p) => p.includes("pressed Revive")) ?? false)).toBe(true);
      const prompts = spawned[0].prompts;
      const answer = prompts.findIndex((p) => p.includes("Ship it?"));
      expect(answer).toBeGreaterThanOrEqual(0);
      expect(answer).toBeLessThan(prompts.findIndex((p) => p.includes("pressed Revive")));
      await settled();
      expect((await getDeferredQuestion(q.id))!.toldAt).not.toBeNull();
      expect(await getTodo(todo.id)).toMatchObject({ waitOn: null, waitMetAt: null });
    });

    it("leaves a user's message to a Do owed nothing as it was", async () => {
      const { todo, row } = await aParkedDo();
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "sitting" }, why: "the sitting's answer to: Ship it?" });
      await sessionRevives.resume(row.id, { text: "Carry on" });
      expect(await until(() => spawned[0]?.prompts.length === 1)).toBe(true);
      expect(spawned[0].prompts).toEqual(["Carry on"]);
    });
  });

  it("puts a sweep's start back where the order had it, with no stop's hold (AFK-1184)", async () => {
    const product = await createProduct(`A failing-start product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Placed work", BY_HUMAN);
    await queue([todo.id]);
    spawnFails = true;

    await sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { fromSweep: true });
    expect((await getTodo(todo.id))!.onActivityAt).not.toBeNull();
    await settled();

    expect(await getTodo(todo.id)).toMatchObject({ stoppedAt: null, onActivityAt: null, startFailures: 1 });
    expect((await getTodo(todo.id))!.startFailedWhy).toMatch(/^didn't start · .*EACCES/);
  });

  it("says a failed start's session and why in the server's log, on stderr (AFK-14330)", async () => {
    const product = await createProduct(`A failing-start product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Logged failure", BY_HUMAN);
    spawnFails = true;
    const lines: string[] = [];
    const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (lines.push(String(chunk)), true));
    try {
      await sessionStarts.startTodoSession(todo.id, undefined, "do");
      await settled();
    } finally {
      err.mockRestore();
    }
    const session = (await listSessionsFor("todo", todo.id)).find((s) => s.mode === "do")!;
    expect(lines.filter((l) => l.includes(`session ${session.id} didn't start: Personal's Claude token could not be read from /x (EACCES).`))).toHaveLength(1);
  });

  it("leaves a hand Start's failure on the board, saying so, and a hand Start forgets the backoff", async () => {
    const product = await createProduct(`A failing-start product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Started by hand", BY_HUMAN);
    spawnFails = true;
    await sessionStarts.startTodoSession(todo.id, undefined, "do");
    await settled();
    await sessionStarts.startTodoSession(todo.id, undefined, "do");
    await settled();
    // Each hand Start began the count again.
    expect(await getTodo(todo.id)).toMatchObject({ stoppedAt: null, startFailures: 1 });
    expect((await getTodo(todo.id))!.onActivityAt).not.toBeNull();
    expect((await getTodo(todo.id))!.startFailedWhy).toMatch(/^didn't start/);
  });

  it("keeps a hand Start that never came up on Activity, says it can be tried again, and counts a failed retry (AFK-4262)", async () => {
    const product = await createProduct(`A failing-start product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Died on Start", BY_HUMAN);
    spawnFails = true;
    await sessionStarts.startTodoSession(todo.id, undefined, "do");
    await settled();
    expect(await sessionStarts.freshStartNeverUp(todo.id)).toBe(true);

    await sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { fromSweep: true, retry: true });
    await settled();
    // Still on the board, its backoff doubled rather than put back in the order.
    expect(await getTodo(todo.id)).toMatchObject({ stoppedAt: null, startFailures: 2 });
    expect((await getTodo(todo.id))!.onActivityAt).not.toBeNull();
  });

  it("opens a retry of a start lost to a restart with a line saying so (AFK-3841)", async () => {
    const product = await createProduct(`A failing-start product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Lost to a restart", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await recordLostStart(todo.id, LOST_START_LINE);
    spawnFails = true;

    await sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { fromSweep: true, retry: true });
    await settled();
    const fresh = (await listSessionsFor("todo", todo.id)).filter((s) => s.mode === "do").at(-1)!;
    const events = await listSessionEvents(fresh.id);
    expect(events[0]?.type).toBe("start_lost");
    const t = new Transcript();
    for (const e of events) t.apply(e);
    expect(t.items[0]).toMatchObject({
      kind: "info",
      text: "its first start was lost to a restart · afk started it again",
    });
  });

  it("calls a review's undo where its origin never comes up", async () => {
    const product = await createProduct(`A failing-start product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const origin = await createSession("product", product.id, "An exploration");
    await setSessionCliId(origin.id, `cli-${origin.id}`);
    const member = await createTodo(product.id, "Finished", { creator: "agent", sessionId: origin.id });
    await setTodoState(BY_PLATFORM, member.id, "closed");
    spawnFails = true;
    const undone: string[] = [];
    expect(await filerReach.reviewWork({ sessionId: origin.id }, (why) => { undone.push(why); })).toBe(true);
    await settled();
    expect(undone).toEqual(["Personal's Claude token could not be read from /x (EACCES)."]);
  });

  /**
   * AFK-4343. On a hub the spawn waits for room in the cell, the gateway's
   * route and the runner's hello, minutes on a busy cell, and the prompt
   * that started the session showed only once it returned.
   */
  describe("the prompt shows before the spawn returns", () => {
    let open: () => void;
    beforeEach(() => {
      gate = new Promise<void>((r) => (open = r));
    });

    it("writes the person's prompt while the spawn waits, reading starting, and the CLI hears it once", async () => {
      const parked = await aParkedDo();
      const laurence = { id: "person-laurence", name: "Laurence" };
      const session = await sessionRevives.resume(parked.row.id, { text: "Why is this slow?", speaker: laurence });
      expect(await until(async () => (await listSessionEvents(parked.row.id)).some((e) => e.type === "user_input"))).toBe(true);
      expect(spawned).toEqual([]);
      expect((await listSessionEvents(parked.row.id)).filter((e) => e.type === "user_input").map((e) => e.payload)).toEqual([
        { text: "Why is this slow?", attachments: [], person: laurence },
      ]);
      expect(session.status).toBe("starting");
      expect((await getSession(parked.row.id))!.status).toBe("starting");

      open();
      expect(await until(() => spawned[0]?.prompts.some((p) => p.includes("Why is this slow?")) ?? false)).toBe(true);
      await settled();
      expect(spawned[0].prompts.filter((p) => p.includes("Why is this slow?"))).toHaveLength(1);
      expect((await listSessionEvents(parked.row.id)).filter((e) => e.type === "user_input")).toHaveLength(1);
    });

    it("keeps the prompt above the error where the spawn then fails", async () => {
      const parked = await aParkedDo();
      spawnFails = true;
      await sessionRevives.resume(parked.row.id, { text: "Are you there?" });
      open();
      await settled();
      const types = (await listSessionEvents(parked.row.id)).map((e) => e.type);
      expect(types.filter((t) => t === "user_input")).toHaveLength(1);
      expect(types.indexOf("user_input")).toBeLessThan(types.lastIndexOf("error"));
      expect((await getSession(parked.row.id))!.status).toBe("error");
    });
  });
});

/**
 * AFK-453. A client's Do was messaged after its card left Done and reopened
 * its todo, and the board lost it while it worked: the mark is how a todo
 * is on Activity, and nothing on the way back in wrote it. A human's message
 * to a Do is what puts it back, as Start would.
 */
describe("a Do resumed by a human puts its open todo back on Activity", () => {
  let n = 0;
  const realFactory = sessionManager.liveSession;

  beforeEach(() => {
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      return new LiveSession(id, async () => testSpec(), {
        query: (params) => {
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

  async function anEndedSession(mode: "do" | "chat" = "do") {
    const product = await createProduct(`A resumed product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Redo it", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Do", mode);
    await setSessionCliId(row.id, `cli-${row.id}`);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    return { todo, row };
  }

  it("marks an open todo that is off Activity", async () => {
    const { todo, row } = await anEndedSession();
    expect((await getTodo(todo.id))!.onActivityAt).toBeNull();
    await sessionRevives.resume(row.id, { text: "Redo it, please." });
    expect((await getTodo(todo.id))!.onActivityAt).not.toBeNull();
  });

  it("marks nothing for a closed todo, or for a Chat, which it refuses (AFK-661)", async () => {
    const closed = await anEndedSession();
    await setTodoState(BY_PLATFORM, closed.todo.id, "closed");
    await sessionRevives.resume(closed.row.id, { text: "One more thing." });
    expect(await getTodo(closed.todo.id)).toMatchObject({ state: "closed", onActivityAt: null });

    const chat = await anEndedSession("chat");
    await expect(async () => await sessionRevives.resume(chat.row.id, { text: "A question." })).rejects.toThrow(/retired job/);
    expect((await getTodo(chat.todo.id))!.onActivityAt).toBeNull();
  });
});
