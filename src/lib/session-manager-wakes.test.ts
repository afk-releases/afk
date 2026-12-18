/**
 * Parked Dos reached and woken, and roles woken.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { BY_PLATFORM, byPerson, bySession, type TodoWait } from "./domain/todos";
import { platformText } from "./platform-text";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerDelivery } from "@/lib/answer-delivery";
import { filerReach } from "@/lib/filer-reach";
import { scheduledPassGuarded } from "@/lib/guardrails/approval";
import { HELD_RETRY_MS, heldAnswers } from "@/lib/held-answers";
import { livePresence } from "@/lib/live-presence";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { owedAnswers } from "@/lib/owed-answers";
import { peerMessages } from "@/lib/peer-messages";
import { sessionLauncher } from "@/lib/session-launcher";
import { sessionManager } from "@/lib/session-manager";
import { sessionRevives } from "@/lib/session-revives";
import { sessionStarts } from "@/lib/session-starts";
import { sessionTells, TODO_EDIT_QUIET_MS, todoEditsInFlight } from "@/lib/session-tells";
import { roleWakes } from "@/lib/role-wakes";
import { PRODUCT_JOBS } from "@/lib/session-specs";
import { SCHEDULED_PASS_TASK } from "@/lib/wakes";
import { productTools } from "@/lib/harness-mcp";
import { createClient } from "@/lib/store/bound/clients";
import { createDeck as createDeckForTest, addSlide as addSlideForTest, answerSlide as answerSlideForTest, getDeck as getDeckForTest } from "@/lib/store/bound/decks";
import { untoldDoMessagesFor } from "@/lib/store/bound/do-messages";
import { createProduct, setProductRole, setProductStatus, setTodoOnActivity, setTodoWait, setTodoRest, getTodo, getProduct } from "@/lib/store/bound/products";
import { connection } from "@/lib/store/bound/connection";
import { createSession, appendSessionEvent, getSession, setSessionCliId, listSessionEvents, listSessionsFor } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { createAccount } from "@/lib/store/bound/accounts";
import { recordLimitReading } from "@/lib/store/bound/limit-readings";
import { setTodoNeeds } from "@/lib/store/bound/needs";
import { setPool } from "@/lib/store/bound/pools";
import { setSpendCeilingCap, setSpendCeilingReading } from "@/lib/store/bound/spend-ceilings";
import { updateTodo, appendTodoBody } from "@/lib/store/bound/todo-writes";
import { deferQuestion, answerDeferredQuestion } from "@/lib/store/bound/deferred-questions";
import { markWaitMet } from "@/lib/store/bound/products";
import { heldQuestionsFor, holdQuestion } from "@/lib/store/bound/deferred-questions";
import { createDoc } from "@/lib/store/bound/docs";
import { getEpicClaim, offerFoundWorkNow } from "@/lib/store/bound/epic-claims";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { listWorkToReview } from "@/lib/store/bound/reviews";
import { HELD_FINDING_CLOSERS } from "@/lib/filing-floor";
import { sweepCeilingNotify } from "./ceiling-notify-sweep";
import { reviewFinishedWork } from "./work-review-sweep";
import { sweepEpicClaims } from "./epic-claim-sweep";
import { notifySessionBlocked } from "@/lib/push";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spareForAdoption } from "./session-boot-sweep";
import { routeHeard } from "@/lib/adoption-grace";
import { POST as postStart } from "@/app/api/todos/[id]/sessions/route";
import { setOpenBaoFetchForTests } from "./openbao";
import { readOpenBao, resetOpenBaoWatchForTests } from "./openbao-watch";
import { BY_HUMAN } from "@/lib/domain/todos";
import { peerSavedReason } from "@/lib/rest";
import { createVerification, endVerification, getVerification, startVerification } from "@/lib/store/bound/verifications";
import { listDueRests } from "@/lib/store/bound/products";
import { conditionWorld } from "./condition-world.fixture";
import { parkSweep, type ParkWorld } from "./park-sweep";
import { waitsOnItsOwnEnd } from "./session-reach";
import { ENDED_ROUND_GRACE_MS, meetEndedVerifyWaits } from "./verify";
import { verifySaid } from "./wakes";
import { classifyRest, classifyPeerTurn } from "./rest-verdict";
import { notifySessionWaiting, notifyProviderStop } from "@/lib/push";
import {
  initMessage,
  resultMessage,
  ScriptedCli,
  testSpec,
  makeSession,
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


/**
 * AFK-472. A parked Do was out of every peer's reach: an ended session has
 * left the CLI's registry, so a SendMessage to it went nowhere and the Do
 * waited on it forever. The hook delivers it by reviving the Do; and a Do
 * parked a day is put to whoever filed its todo.
 */
describe("a parked Do reached by a peer, and a stale park put to its filer", () => {
  let n = 0;
  let spawned: ScriptedCli[];
  const realFactory = sessionManager.liveSession;

  beforeEach(() => {
    spawned = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      // Its first turn begins, as a real CLI's does: the hook waits for that
      // before telling the sender it landed (AFK-548).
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

  /** A todo on Activity whose Do has ended, however it ended, and its peer name. */
  async function aParkedDo(by: "finished" | "you" = "finished") {
    const product = await createProduct(`A parked product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const filer = await createSession("product", product.id, "An exploration");
    await setSessionCliId(filer.id, `cli-${filer.id}`);
    const todo = await createTodo(product.id, "Revert stg", { creator: "agent", sessionId: filer.id });
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const row = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await appendSessionEvent(row.id, "session_ended", { by });
    const name = `${(await getProduct(product.id))!.slug}/do/${todo.ref}`;
    return { product, filer, todo, row, name };
  }

  it("saves a parked Do's message and stamps it due, reviving nothing, and the hook tells the sender at once (AFK-1649)", async () => {
    const { todo, name } = await aParkedDo();
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "the all-clear" });

    const sender = new ScriptedCli();
    const { session } = await makeSession(sender);
    await running(sender, session);
    const hook = sender.options.hooks!.PreToolUse!.find((m) => m.matcher === "SendMessage")!;
    const out = await hook.hooks[0](
      {
        hook_event_name: "PreToolUse",
        tool_name: "SendMessage",
        tool_input: { to: `${name} [ab12cd]`, message: "The sitting is over: revert stg." },
        tool_use_id: "tu-1",
        cwd: "/tmp",
        session_id: "s-1",
        transcript_path: "",
      } as never,
      "tu-1",
      { signal: new AbortController().signal },
    );
    const verdict = (out as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } })
      .hookSpecificOutput;
    expect(verdict?.permissionDecision).toBe("deny");
    expect(verdict?.permissionDecisionReason).toMatch(/^Saved — not an error/);
    // Nothing holds it, so the sender hears today's words (AFK-2862).
    expect(verdict?.permissionDecisionReason).toBe(peerSavedReason(`${name} [ab12cd]`, false));
    // The sender is no Do, so it is not told to wait_for: only a Do can.
    expect(verdict?.permissionDecisionReason).not.toContain("wait_for");
    expect(spawned).toEqual([]);
    const saved = await untoldDoMessagesFor(todo.id);
    expect(saved.map((m) => m.sender)).toEqual(["widget/TODO-1"]);
    expect(saved[0].message).toContain("The sitting is over: revert stg.");
    const due = (await getTodo(todo.id))!;
    expect(due.waitMetAt).not.toBeNull();
    expect(due.waitOn).toMatchObject({ kind: "session" });

    // The sweep's revive hears it, and its wait goes.
    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    expect(
      await until(() => spawned.some((c) => c.prompts.some((p) => p.includes("The sitting is over: revert stg.")))),
    ).toBe(true);
    expect(await untoldDoMessagesFor(todo.id)).toEqual([]);
    expect(await getTodo(todo.id)).toMatchObject({ waitOn: null, restWhy: null });
    // Only the message: its rest's own revival line is not said beside it.
    expect(spawned[0].prompts.some((p) => p.includes("the all-clear"))).toBe(false);
  });

  it("leaves a Do the user ended at its rest's hour, and says so on the card (AFK-1611)", async () => {
    const { todo } = await aParkedDo("you");
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "the all-clear" });
    expect(await sessionRevives.reviveRest(todo.id)).toBe("its Do was ended by hand");
    expect(spawned).toEqual([]);
  });

  it("tells the sender which open needs hold a parked Do's revive, and how it lifts (AFK-2862)", async () => {
    const { todo, name } = await aParkedDo();
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "the all-clear" });
    const first = await createTodo(todo.productId, "The release", { creator: "agent" });
    const second = await createTodo(todo.productId, "The rehearsal", { creator: "agent" });
    await setTodoNeeds(BY_PLATFORM, todo.id, [first.id, second.id]);

    const sender = new ScriptedCli();
    const { session } = await makeSession(sender);
    await running(sender, session);
    const hook = sender.options.hooks!.PreToolUse!.find((m) => m.matcher === "SendMessage")!;
    const send = async (message: string) =>
      (
        (await hook.hooks[0](
          {
            hook_event_name: "PreToolUse",
            tool_name: "SendMessage",
            tool_input: { to: `${name} [ab12cd]`, message },
            tool_use_id: "tu-1",
            cwd: "/tmp",
            session_id: "s-1",
            transcript_path: "",
          } as never,
          "tu-1",
          { signal: new AbortController().signal },
        )) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }
      ).hookSpecificOutput;

    const held = await send("The slot is yours.");
    expect(held?.permissionDecision).toBe("deny");
    const words = held?.permissionDecisionReason ?? "";
    expect(words).toContain(`${first.ref} and ${second.ref}, which ${todo.ref} needs done, hold its revive`);
    expect(words).toContain(`only once ${first.ref} and ${second.ref} close as done`);
    expect(words).toContain(`read_todo ${todo.ref}, then update_todo ${todo.ref} with needs set to every need it keeps`);
    expect(words).not.toContain("when a slot is free");
    expect(await untoldDoMessagesFor(todo.id)).toHaveLength(1);

    // A Do parked on its own needs is held the same way.
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "needs" }, why: "Needs the release" });
    expect(await peerMessages.deliverToParked("x/do/X-2", name, "Still yours.")).toEqual({ holding: [first.ref, second.ref] });

    // Once one closes as done, only the other is named; once both have, nothing holds it.
    await setTodoState(BY_PLATFORM, first.id, "closed");
    expect(await peerMessages.deliverToParked("x/do/X-2", name, "Nearly.")).toEqual({ holding: [second.ref] });
    await setTodoState(BY_PLATFORM, second.id, "closed");
    expect(await peerMessages.deliverToParked("x/do/X-2", name, "Free.")).toEqual({ holding: [] });
    expect(spawned).toEqual([]);
  });

  it("names nothing holding a parked Do whose newest need closed as won't do, since that revives it (AFK-2862)", async () => {
    const { todo, name } = await aParkedDo();
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "the all-clear" });
    const open = await createTodo(todo.productId, "Open need", { creator: "agent" });
    const dropped = await createTodo(todo.productId, "Dropped need", { creator: "agent" });
    await setTodoNeeds(BY_PLATFORM, todo.id, [open.id, dropped.id]);
    await setTodoState(BY_PLATFORM, dropped.id, "closed", "wont_do");
    expect(await peerMessages.deliverToParked("x/do/X-2", name, "hi")).toEqual({ holding: [] });
  });

  it("tells every saved message in one revive, in the order they were sent, each naming its sender", async () => {
    const { todo, name } = await aParkedDo();
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "the all-clear" });
    expect(await peerMessages.deliverToParked("afk/do/AFK-1384", name, "First: it's live.")).toBeTruthy();
    expect(await peerMessages.deliverToParked("afk/do/AFK-1063", name, "Second: slot is yours.")).toBeTruthy();
    expect(spawned).toEqual([]);
    expect(await owedAnswers.owesAnswers(todo.id)).toBe(true);
    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    expect(await until(() => spawned[0]?.prompts.some((p) => p.includes("Second: slot is yours.")) ?? false)).toBe(true);
    const prompts = spawned[0].prompts;
    const first = prompts.findIndex((p) => p.includes("First: it's live.") && p.includes('"afk/do/AFK-1384"'));
    const second = prompts.findIndex((p) => p.includes("Second: slot is yours.") && p.includes('"afk/do/AFK-1063"'));
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(second);
    expect(spawned).toHaveLength(1);
  });

  it("leaves the CLI to it for a Do the user ended, a stopped card, a closed todo, and anything not a Do", async () => {
    const byHand = await aParkedDo("you");
    expect(await peerMessages.deliverToParked("a", byHand.name, "hi")).toBe(false);

    const stopped = await aParkedDo();
    await setTodoOnActivity(BY_PLATFORM, stopped.todo.id, false);
    expect(await peerMessages.deliverToParked("a", stopped.name, "hi")).toBe(false);

    const closed = await aParkedDo();
    await setTodoState(BY_PLATFORM, closed.todo.id, "closed");
    expect(await peerMessages.deliverToParked("a", closed.name, "hi")).toBe(false);

    const other = await aParkedDo();
    expect(await peerMessages.deliverToParked("a", other.name.replace("/do/", "/chat/"), "hi")).toBe(false);
    expect(await peerMessages.deliverToParked("a", `elsewhere/do/${other.todo.ref}`, "hi")).toBe(false);
    expect(spawned).toEqual([]);
  });

  /**
   * AFK-5119: a Do asleep on its own landing or Verify waits on what the
   * platform ends by itself, so a peer's message, or an agent's edit, is
   * saved for the revive that end brings and stamps nothing due: a due turn
   * after hours in the queue came cold, only to park again.
   */
  describe("a Do asleep on its own landing or Verify (AFK-5119)", () => {
    const LANDING = { kind: "landing", landingId: "l-5119", repo: "afk", branch: "fix" } as const;
    const VERIFY = { kind: "verify", verificationId: "v-5119", repo: "afk", branch: "fix", round: 2 } as const;

    async function asleepOn(wait: typeof LANDING | typeof VERIFY) {
      const parked = await aParkedDo();
      await setTodoWait(BY_PLATFORM, parked.todo.id, { on: wait, why: wait.kind === "landing" ? "my landing" : "my Verify's verdict" });
      return parked;
    }

    /** The SendMessage hook a running sender's CLI calls, and what it answers. */
    async function hookSend(to: string, message: string) {
      const sender = new ScriptedCli();
      const { session } = await makeSession(sender);
      await running(sender, session);
      const hook = sender.options.hooks!.PreToolUse!.find((m) => m.matcher === "SendMessage")!;
      const out = await hook.hooks[0](
        {
          hook_event_name: "PreToolUse",
          tool_name: "SendMessage",
          tool_input: { to, message },
          tool_use_id: "tu-1",
          cwd: "/tmp",
          session_id: "s-1",
          transcript_path: "",
        } as never,
        "tu-1",
        { signal: new AbortController().signal },
      );
      return (out as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }).hookSpecificOutput;
    }

    it.each([
      ["landing", LANDING],
      ["Verify", VERIFY],
    ] as const)("saves a peer's message to a Do asleep on its %s, stamps nothing due, and tells the sender so", async (_, wait) => {
      const { todo, name } = await asleepOn(wait);
      const verdict = await hookSend(name, "Landing now: we both touch src/a.ts.");
      expect(verdict?.permissionDecision).toBe("deny");
      expect(verdict?.permissionDecisionReason).toBe(peerSavedReason(name, false, [], wait.kind));
      expect(verdict?.permissionDecisionReason).toContain("its next wake");
      expect(spawned).toEqual([]);
      expect(await untoldDoMessagesFor(todo.id)).toHaveLength(1);
      expect((await getTodo(todo.id))!.waitMetAt).toBeNull();
      expect(await peerMessages.deliverToParked("afk/do/AFK-1063", name, "Second.")).toEqual({ holding: [], until: wait.kind });
      expect((await getTodo(todo.id))!.waitMetAt).toBeNull();
      // The sweep's retry of a failed revive leaves it asleep too.
      expect(await answerDelivery.retryAnswers(todo.id)).toBe(false);
      expect((await getTodo(todo.id))!.waitMetAt).toBeNull();
      expect(spawned).toEqual([]);
    });

    it("leaves it asleep when an agent edits its todo, and says so at the wake its landing's end brings", async () => {
      const { todo, filer } = await asleepOn(LANDING);
      await updateTodo(bySession(filer.id), todo.id, { body: "Revert stg, and prd after it." });
      expect((await getTodo(todo.id))!.waitMetAt).toBeNull();
      expect(spawned).toEqual([]);
    });

    it.each([
      ["landing", LANDING, { outcome: "landed", landed: "9d41c7b0", said: "Your landing on afk landed 9d41c7b." }, "landed 9d41c7b"],
      ["Verify", VERIFY, { outcome: "passed", said: "Your Verify passed round 2." }, "passed round 2"],
    ] as const)("revives once its %s ends, telling how it ended before every saved message, oldest first", async (_, wait, end, marker) => {
      const { todo, name } = await asleepOn(wait);
      expect(await peerMessages.deliverToParked("afk/do/AFK-1384", name, "First: plan note.")).toBeTruthy();
      expect(await peerMessages.deliverToParked("afk/do/AFK-1063", name, "Second: landing now.")).toBeTruthy();
      expect(spawned).toEqual([]);
      await setTodoWait(BY_PLATFORM, todo.id, { on: { ...wait, ...end } as TodoWait, why: "the end" });
      await markWaitMet(todo.id);
      expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
      expect(await until(() => spawned[0]?.prompts.some((p) => p.includes("Second: landing now.")) ?? false)).toBe(true);
      const prompts = spawned[0].prompts;
      const ended = prompts.findIndex((p) => p.includes(marker));
      const first = prompts.findIndex((p) => p.includes("First: plan note."));
      const second = prompts.findIndex((p) => p.includes("Second: landing now."));
      expect(ended).toBeGreaterThanOrEqual(0);
      expect(ended).toBeLessThan(first);
      expect(first).toBeLessThan(second);
      expect(prompts[first]).toContain("after how it ended");
      expect(await untoldDoMessagesFor(todo.id)).toEqual([]);
      expect(spawned).toHaveLength(1);
    });

    it("is still stamped due at once by the platform's word, and by its own question's answer", async () => {
      const word = await asleepOn(LANDING);
      expect(await sessionTells.tellDoOnTodo(word.todo.id, platformText("Your held change was approved."), { type: "guardrail_settled", payload: {} })).toBe(true);
      expect((await getTodo(word.todo.id))!.waitMetAt).not.toBeNull();

      const asked = await asleepOn(VERIFY);
      const q = await deferQuestion({ productId: asked.product.id, todoId: asked.todo.id, sessionId: asked.row.id, question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] });
      await answerDeferredQuestion(q.id, ["Yes"], null);
      expect(await answerDelivery.deliverSittingAnswers(asked.todo.id)).toBe(true);
      expect((await getTodo(asked.todo.id))!.waitMetAt).not.toBeNull();
      expect(spawned).toEqual([]);
    });

    it("is revived at once by a Start on its card", async () => {
      const { todo, row } = await asleepOn(LANDING);
      expect(await peerMessages.deliverToParked("afk/do/AFK-1384", `x/do/${todo.ref}`, "ignored")).toBe(false);
      const session = await sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { by: { id: "person-ada", name: "Ada" } });
      expect(session.id).toBe(row.id);
      expect(await until(() => spawned[0]?.prompts.some((p) => p.includes("pressed Revive")) ?? false)).toBe(true);
    });

    /**
     * AFK-8526: a server that stopped between `endVerification` and
     * `tellDo` left the round ended and its Do's wait unmet, so nothing
     * revived the Do and a peer's message was saved for an end that had
     * already come. The park sweep's backstop meets the wait.
     */
    describe("whose round ended without its tell (AFK-8526)", () => {
      const LATER = () => Date.now() + ENDED_ROUND_GRACE_MS + 1_000;

      /** A Do parked on its own round, the round in `state` as a stop between the two writes leaves it. */
      async function onRound(state: "queued" | "running" | "passed" | "sent_back") {
        const parked = await aParkedDo();
        const v = await createVerification({
          productId: parked.product.id,
          todoId: parked.todo.id,
          doSessionId: parked.row.id,
          repoName: "afk",
          branch: "fix",
          headSha: "6ae8fb7".padEnd(40, "0"),
          patchId: "p".repeat(40),
          messagesId: "m".repeat(64),
          round: 1,
          proof: "ran it",
          disputes: [],
          rulings: [],
        });
        await setTodoWait(BY_PLATFORM, parked.todo.id, { on: { kind: "verify", verificationId: v.id, repo: "afk", branch: "fix", round: 1 }, why: "my Verify's verdict" });
        if (state !== "queued") {
          const verify = await createSession("product", parked.product.id, "Verify", "verify");
          expect(await startVerification(v.id, verify.id)).toBe(true);
        }
        if (state === "passed") expect(await endVerification(v.id, "passed", [], null)).toBe(true);
        if (state === "sent_back") expect(await endVerification(v.id, "sent_back", [FINDING], null)).toBe(true);
        return { ...parked, v: (await getVerification(v.id))! };
      }

      const FINDING = { id: "F1", kind: "verification" as const, severity: "major" as const, rule: "1.1", where: "a.ts", why: "no test", fix: "add one" };

      function sweepWorld(): ParkWorld {
        return {
          liveTodoIds: async () => new Set(),
          healthRead: async () => ({ read: { state: "unanswered" as const, why: "unread" }, environment: null }),
          healthCarries: async () => false,
          conditions: conditionWorld(),
          surface: async () => true,
          nudge: () => {},
          deliverHeld: () => {},
          meetEndedVerifies: async (parked, now) => await meetEndedVerifyWaits(parked, now),
        };
      }

      it("meets a passed round's wait and a sent-back one's in one tick, with tellDo's words, and leaves a queued or running round alone", async () => {
        const passed = await onRound("passed");
        const sentBack = await onRound("sent_back");
        const queued = await onRound("queued");
        const running = await onRound("running");
        // Nothing met them at the verdict: the wait still names the round, unmet.
        expect((await getTodo(passed.todo.id))!.waitMetAt).toBeNull();

        // Within the grace a live server's tellDo may still be writing, so the sweep leaves it.
        expect((await parkSweep(sweepWorld())).met).not.toContain(passed.todo.id);

        const { met } = await parkSweep(sweepWorld(), LATER());
        expect(met).toEqual(expect.arrayContaining([passed.todo.id, sentBack.todo.id]));
        expect(met).not.toContain(queued.todo.id);
        expect(met).not.toContain(running.todo.id);
        for (const [{ todo, v }, outcome] of [
          [passed, "passed"],
          [sentBack, "sent_back"],
        ] as const) {
          const after = (await getTodo(todo.id))!;
          expect(after.waitMetAt).not.toBeNull();
          expect(after.waitOn).toEqual({
            kind: "verify",
            verificationId: v.id,
            repo: "afk",
            branch: "fix",
            round: 1,
            outcome,
            said: verifySaid(todo.ref, v, outcome, [v]),
          });
          // Due: the ready sweep revives it.
          expect((await listDueRests(new Date().toISOString())).map((d) => d.id)).toContain(todo.id);
        }
        expect((await getTodo(passed.todo.id))!.waitOn).toMatchObject({ said: expect.stringContaining("your Verify passed round 1") });
        for (const { todo } of [queued, running]) {
          const after = (await getTodo(todo.id))!;
          expect(after.waitMetAt).toBeNull();
          expect(after.waitOn).not.toHaveProperty("outcome");
        }
        // Nothing told it twice: the wait carries the verdict, so no message was saved beside it.
        expect(await untoldDoMessagesFor(passed.todo.id)).toEqual([]);
        expect(spawned).toEqual([]);
      });

      it("writes nothing to a wait a Start cleared, or that tellDo met, before the tick", async () => {
        const cleared = await onRound("passed");
        await setTodoRest(BY_PLATFORM, cleared.todo.id, null);
        const told = await onRound("passed");
        await setTodoWait(BY_PLATFORM, told.todo.id, { on: { ...(await getTodo(told.todo.id))!.waitOn!, outcome: "passed", said: "told at the verdict" } as TodoWait, why: "my Verify's verdict" });
        await markWaitMet(told.todo.id);
        const toldBefore = (await getTodo(told.todo.id))!;
        expect(toldBefore.waitOn).toMatchObject({ kind: "verify", verificationId: told.v.id, outcome: "passed" });
        expect(toldBefore.waitMetAt).not.toBeNull();

        // The sweep read both as parked on an unmet wait, as a tick's list taken before the Start or the tell would.
        const stale = [cleared, told].map(({ todo }) => ({ ...todo, waitOn: { kind: "verify", verificationId: (todo.id === cleared.todo.id ? cleared : told).v.id, repo: "afk", branch: "fix", round: 1 } as TodoWait, waitMetAt: null }));
        expect(await meetEndedVerifyWaits(stale, LATER())).toEqual([]);
        expect((await getTodo(cleared.todo.id))!.waitOn).toBeNull();
        expect((await getTodo(cleared.todo.id))!.waitMetAt).toBeNull();
        expect((await getTodo(told.todo.id))!.waitOn).toEqual(toldBefore.waitOn);
        expect((await getTodo(told.todo.id))!.waitMetAt).toBe(toldBefore.waitMetAt);
      });

      it("meets a wait whose outcome was written but never stamped met", async () => {
        const half = await onRound("passed");
        await setTodoWait(BY_PLATFORM, half.todo.id, { on: { ...(await getTodo(half.todo.id))!.waitOn!, outcome: "passed", said: "half told" } as TodoWait, why: "my Verify's verdict" });
        expect((await parkSweep(sweepWorld(), LATER())).met).toContain(half.todo.id);
        expect((await getTodo(half.todo.id))!.waitMetAt).not.toBeNull();
      });

      it("stamps it due at a peer's message once the sweep has met the wait, where before it saved the message for an end that had come", async () => {
        const { todo, name } = await onRound("passed");
        expect(await peerMessages.deliverToParked("afk/do/AFK-1063", name, "Before the sweep.")).toEqual({ holding: [], until: "verify" });
        expect((await getTodo(todo.id))!.waitMetAt).toBeNull();

        await parkSweep(sweepWorld(), LATER());
        expect(waitsOnItsOwnEnd((await getTodo(todo.id))!)).toBe(false);
        expect(await peerMessages.deliverToParked("afk/do/AFK-1384", name, "After the sweep.")).toEqual({ holding: [] });
        expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
        expect(await owedAnswers.owesAnswers(todo.id)).toBe(true);
        expect(spawned).toEqual([]);
      });
    });
  });

  describe("Start on a parked card (AFK-2300)", () => {
    const ada = { id: "person-ada", name: "Ada" };

    it("revives the Do that parked on a need, with its history, and says who pressed Revive", async () => {
      const { todo, row } = await aParkedDo();
      const need = await createTodo(todo.productId, "The need", { creator: "agent" });
      await setTodoNeeds(BY_PLATFORM, todo.id, [need.id]);
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "needs" }, why: "Needs the need" });

      const session = await sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { by: ada });
      expect(session.id).toBe(row.id);
      expect(await until(() => spawned[0]?.prompts.some((p) => p.includes("pressed Revive")) ?? false)).toBe(true);
      expect(spawned).toHaveLength(1);
      // The same conversation: the CLI resumes the parked Do's handle.
      expect(spawned[0].options.resume).toBe(`cli-${row.id}`);
      const said = spawned[0].prompts.find((p) => p.includes("pressed Revive"))!;
      expect(said).toContain(`"Ada" pressed Revive on ${todo.ref}, so`);
      expect(said).toContain('"Needs the need"');
      expect(said).toContain(`still needs ${need.ref} done`);
      // No second Do row, and its wait is over.
      expect((await listSessionsFor("todo", todo.id)).filter((s) => s.mode === "do").map((s) => s.id)).toEqual([row.id]);
      expect(await getTodo(todo.id)).toMatchObject({ waitOn: null, restWhy: null });
    });

    it("revives a Do a person ended by hand, since Start is their later act", async () => {
      const { todo, row } = await aParkedDo("you");
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "the all-clear" });
      const session = await sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { by: ada });
      expect(session.id).toBe(row.id);
      expect(await until(() => spawned[0]?.prompts.some((p) => p.includes('"the all-clear"')) ?? false)).toBe(true);
    });

    /* AFK-4494's F1: `reach` waits out adoption only where its own target
       was spared, or for a role, so a person's Start inside the grace,
       with another session's runner spared and never saying hello, answers
       at once rather than waiting the grace out past the door's cut. */
    it("revives at once inside the adoption grace when only another session's runner was spared (AFK-4494)", async () => {
      const { todo, row } = await aParkedDo();
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "the all-clear" });
      spareForAdoption(["a-runner-that-died-in-the-restart"]);
      routeHeard();
      try {
        const began = Date.now();
        const session = await sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { by: ada });
        expect(Date.now() - began).toBeLessThan(2_000);
        expect(session.id).toBe(row.id);
      } finally {
        spareForAdoption([]);
      }
    });

    /* AFK-4709: a Start on a card whose own runner was spared at boot and
       never says hello waits for it no longer than the person's bound,
       inside the door's cut, and answers in words, starting nothing. */
    it("answers a Start in words inside the cut where its own spared runner never says hello (AFK-4709)", async () => {
      const { todo, row } = await aParkedDo();
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "the all-clear" });
      const realWait = sessionLauncher.personWaitMs;
      sessionLauncher.personWaitMs = 200;
      spareForAdoption([row.id]);
      routeHeard();
      try {
        const began = Date.now();
        const res = await postStart(
          new Request(`http://x/api/todos/${todo.ref}/sessions`, { method: "POST", body: "{}" }),
          { params: Promise.resolve({ id: todo.ref }) },
        );
        expect(Date.now() - began).toBeLessThan(15_000);
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({
          error: `${todo.ref}'s Do may still be running from before afk restarted, so nothing was started. Try again in a minute`,
        });
        expect(spawned).toEqual([]);
        expect((await listSessionsFor("todo", todo.id)).filter((s) => s.mode === "do").map((s) => s.id)).toEqual([row.id]);
        expect(await getTodo(todo.id)).toMatchObject({ waitOn: { kind: "session", name: "x/role/X-1" } });
      } finally {
        sessionLauncher.personWaitMs = realWait;
        spareForAdoption([]);
      }
    });

    it("revives on Start once its own spared runner's grace runs out inside the bound (AFK-4709)", async () => {
      const { todo, row } = await aParkedDo();
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "the all-clear" });
      // Spared at boot almost a whole grace ago: it runs out in 300 ms.
      spareForAdoption([row.id], Date.now() - 30_000 + 300);
      routeHeard(Date.now() - 30_000 + 300);
      try {
        const res = await postStart(
          new Request(`http://x/api/todos/${todo.ref}/sessions`, { method: "POST", body: "{}" }),
          { params: Promise.resolve({ id: todo.ref }) },
        );
        expect(res.status).toBe(201);
        expect(await res.json()).toEqual({ id: row.id });
        expect(await until(() => spawned.length === 1)).toBe(true);
      } finally {
        spareForAdoption([]);
      }
    });

    it("starts a fresh Do where the parked one cannot be resumed", async () => {
      const { todo } = await aParkedDo();
      // A newer Do row that never recorded a conversation is the one Start would resume.
      const row = await createSession("todo", todo.id, "Do", "do");
      await appendSessionEvent(row.id, "session_ended", { by: "finished" });
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "the all-clear" });
      const session = await sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { by: ada });
      expect(session.id).not.toBe(row.id);
      expect(await until(() => !!spawned[0]?.options)).toBe(true);
      expect(spawned[0].options.resume).toBeUndefined();
      expect(spawned[0].prompts.some((p) => p.includes("pressed Revive"))).toBe(false);
    });

    /* AFK-11146: on a todo on Activity, Start revives the newest Do wherever
       it can be resumed, with no wait or rest standing: afk's park, a
       person's End. */
    it("revives a Do afk parked as stalled, with no wait or rest, and tells it why it parked (AFK-11146)", async () => {
      const { todo, row } = await aParkedDo();
      await appendSessionEvent(row.id, "session_ended", { by: "afk", parked: "stalled" });
      const session = await sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { by: ada });
      expect(session.id).toBe(row.id);
      expect(await until(() => spawned[0]?.prompts.some((p) => p.includes("pressed Revive")) ?? false)).toBe(true);
      expect(spawned[0].options.resume).toBe(`cli-${row.id}`);
      const said = spawned[0].prompts.find((p) => p.includes("pressed Revive"))!;
      expect(said).toContain(`"Ada" pressed Revive on ${todo.ref}, so the platform has revived you. afk parked you after ten minutes stalled.`);
      expect((await listSessionsFor("todo", todo.id)).filter((s) => s.mode === "do").map((s) => s.id)).toEqual([row.id]);
    });

    it("revives a Do a person ended with no wait or rest standing (AFK-11146)", async () => {
      const { todo, row } = await aParkedDo();
      await appendSessionEvent(row.id, "session_ended", { by: "you", byPerson: { id: "person-bo", name: "Bo" } });
      const session = await sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { by: ada });
      expect(session.id).toBe(row.id);
      expect(await until(() => spawned[0]?.prompts.some((p) => p.includes('"Bo" had ended you with End.')) ?? false)).toBe(true);
    });

    it("starts a fresh Do from Start a fresh Do, and never revives the parked one (AFK-11146)", async () => {
      const { todo, row } = await aParkedDo();
      await appendSessionEvent(row.id, "session_ended", { by: "afk", parked: "stalled" });
      const session = await sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { by: ada, fresh: true });
      expect(session.id).not.toBe(row.id);
      expect(await until(() => !!spawned[0]?.options)).toBe(true);
      expect(spawned[0].options.resume).toBeUndefined();
    });

    it("starts a fresh Do on a todo off Activity, as one closed and reopened is (AFK-11146)", async () => {
      const { todo, row } = await aParkedDo();
      await appendSessionEvent(row.id, "session_ended", { by: "afk", parked: "stalled" });
      await setTodoOnActivity(BY_PLATFORM, todo.id, false);
      const session = await sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { by: ada });
      expect(session.id).not.toBe(row.id);
      expect(await until(() => !!spawned[0]?.options)).toBe(true);
      expect(spawned[0].options.resume).toBeUndefined();
    });

    it("refuses a pressed Revive past unmet needs where the todo left Activity since the page read it (AFK-11146)", async () => {
      const { todo, row } = await aParkedDo();
      await appendSessionEvent(row.id, "session_ended", { by: "afk", parked: "stalled" });
      await setTodoOnActivity(BY_PLATFORM, todo.id, false);
      const need = await createTodo(todo.productId, "The need", { creator: "agent" });
      await setTodoNeeds(BY_PLATFORM, todo.id, [need.id]);
      const told = vi.fn();
      await expect(sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { by: ada, ifUnresumed: told })).rejects.toThrow(
        `The parked Do couldn't be resumed, and ${todo.ref} needs ${need.ref} (open) done first`,
      );
      expect(spawned).toEqual([]);
      // Past the needs by choice, it starts fresh and says why.
      const session = await sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { by: ada, ifUnresumed: told, despiteNeeds: true });
      expect(session.id).not.toBe(row.id);
      expect(told).toHaveBeenCalledTimes(1);
      expect((await listSessionEvents(session.id)).map((e) => e.type)).toContain("start_unresumed");
    });

    it("starts a fresh Do saying so where a pressed Revive finds its Do can't be resumed, and refuses past unmet needs (AFK-11146)", async () => {
      const { todo } = await aParkedDo();
      // A newer Do row with no conversation: the one Revive would have resumed.
      const lost = await createSession("todo", todo.id, "Do", "do");
      await appendSessionEvent(lost.id, "session_ended", { by: "afk", parked: "stalled" });
      const need = await createTodo(todo.productId, "The need", { creator: "agent" });
      await setTodoNeeds(BY_PLATFORM, todo.id, [need.id]);
      const told = vi.fn();
      await expect(sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { by: ada, ifUnresumed: told })).rejects.toThrow(
        `The parked Do couldn't be resumed, and ${todo.ref} needs ${need.ref} (open) done first`,
      );
      expect(told).not.toHaveBeenCalled();
      expect(spawned).toEqual([]);

      await setTodoNeeds(BY_PLATFORM, todo.id, []);
      const session = await sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { by: ada, ifUnresumed: told });
      expect(session.id).not.toBe(lost.id);
      expect(told).toHaveBeenCalledTimes(1);
      expect((await listSessionEvents(session.id)).map((e) => e.type)).toContain("start_unresumed");
    });
  });

  /*
   * AFK-2590: a revived Do keeps the briefing that quoted its todo at its
   * start, so whatever revives it says where the title or body was edited
   * after its session last stopped. `rest_until`, `wait_for` and
   * `end_session` stop it with a `status` of `ended` alone.
   */
  describe("a todo edited while its Do was parked (AFK-2590)", () => {
    const EDITED = /title or body was edited at .* after this session last stopped at/;
    const later = () => new Promise((r) => setTimeout(r, 5));

    /** A parked Do whose session stopped as a park does, then whose body someone edited, or not. */
    async function parkedThenEdited(edit: boolean) {
      const parked = await aParkedDo();
      await appendSessionEvent(parked.row.id, "status", { status: "ended" });
      if (edit) {
        await later();
        await updateTodo(BY_PLATFORM, parked.todo.id, { body: "Revert stg.\n\n25 Oct: read the third figure too." });
      }
      return parked;
    }

    /** The prompts the one revived CLI heard, once it has heard `marker`. */
    async function heard(marker: string): Promise<string[]> {
      expect(await until(() => spawned[0]?.prompts.some((p) => p.includes(marker)) ?? false)).toBe(true);
      return spawned[0].prompts;
    }

    it("says so when its clock revives it, after the revival's own words, and tells it to read_todo", async () => {
      const { todo } = await parkedThenEdited(true);
      await setTodoRest(BY_PLATFORM, todo.id, { at: "2026-10-25T07:45:00Z", why: "the morning's figures", for: "proving" });
      expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
      const prompts = await heard("was edited at");
      const told = prompts.findIndex((p) => EDITED.test(p));
      expect(prompts[told]).toContain(`read_todo ${todo.ref} before you carry on`);
      expect(prompts.findIndex((p) => p.includes("The hour you rested"))).toBeLessThan(told);
      expect(prompts.filter((p) => EDITED.test(p))).toHaveLength(1);
    });

    it("says so when the wait it parked on is met", async () => {
      const { todo } = await parkedThenEdited(true);
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "the all-clear" });
      expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
      const prompts = await heard("was edited at");
      expect(prompts.findIndex((p) => p.includes("has happened"))).toBeLessThan(prompts.findIndex((p) => EDITED.test(p)));
    });

    it("says so when a person presses Start on its card", async () => {
      const { todo } = await parkedThenEdited(true);
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "the all-clear" });
      await sessionStarts.startTodoSession(todo.id, undefined, "do", undefined, { by: { id: "person-ada", name: "Ada" } });
      const prompts = await heard("was edited at");
      expect(prompts.findIndex((p) => p.includes("pressed Revive"))).toBeLessThan(prompts.findIndex((p) => EDITED.test(p)));
    });

    it("says so when a peer's saved message revives it", async () => {
      const { todo, name } = await parkedThenEdited(true);
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "the all-clear" });
      expect(await peerMessages.deliverToParked("afk/do/AFK-1384", name, "Third figure added.")).toBeTruthy();
      expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
      const prompts = await heard("was edited at");
      expect(prompts.findIndex((p) => p.includes("Third figure added."))).toBeLessThan(prompts.findIndex((p) => EDITED.test(p)));
    });

    it("says so ahead of a person's own words when they message it", async () => {
      const { row } = await parkedThenEdited(true);
      await sessionRevives.resume(row.id, { text: "Where are we?" });
      const prompts = await heard("Where are we?");
      const told = prompts.findIndex((p) => EDITED.test(p));
      expect(told).toBeGreaterThanOrEqual(0);
      expect(told).toBeLessThan(prompts.findIndex((p) => p.includes("Where are we?")));
    });

    it("says nothing about edits where the todo was edited only before its Do stopped", async () => {
      const { todo, row } = await aParkedDo();
      await updateTodo(BY_PLATFORM, todo.id, { body: "Edited while the Do still ran." });
      await later();
      await appendSessionEvent(row.id, "status", { status: "ended" });
      await setTodoRest(BY_PLATFORM, todo.id, { at: "2026-10-25T07:45:00Z", why: "the morning's figures", for: "proving" });
      expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
      const prompts = await heard("The hour you rested");
      expect(prompts.some((p) => p.includes("was edited"))).toBe(false);
    });

    it("says it once: a re-rest after the revival that told it says nothing more", async () => {
      const { todo, row } = await parkedThenEdited(true);
      await setTodoRest(BY_PLATFORM, todo.id, { at: "2026-10-25T07:45:00Z", why: "the morning's figures", for: "proving" });
      expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
      await heard("was edited at");
      // It parks again as rest_until does, which writes only its status.
      const first = liveSessions.get(row.id)!;
      first.endAfterTurn();
      for (let i = 0; i < 10 && !spawned[0].promptStreamEnded; i++) {
        spawned[0].push(resultMessage());
        await until(() => spawned[0].promptStreamEnded, 50);
      }
      spawned[0].close();
      expect(await until(() => first.status === "ended")).toBe(true);
      await later();
      await setTodoRest(BY_PLATFORM, todo.id, { at: "2026-10-25T09:00:00Z", why: "the next figures", for: "proving" });
      expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
      expect(await until(() => spawned[1]?.prompts.some((p) => p.includes('"the next figures"')) ?? false)).toBe(true);
      expect(spawned[1].prompts.some((p) => p.includes("was edited"))).toBe(false);
    });
  });

  /*
   * AFK-2732: an edit someone else makes to a live Do's todo is saved for it
   * at once and told once its burst goes quiet, naming who edited; what the
   * window misses, its next revive tells. Its own edits, and a parked Do's
   * todo, are AFK-2590's or nobody's.
   */
  describe("a todo edited while its Do runs (AFK-2732)", () => {
    const BY = /edited .*'s title or body, last at .* after you started on it/;
    const quiet = TODO_EDIT_QUIET_MS.ms;
    beforeEach(() => {
      TODO_EDIT_QUIET_MS.ms = 20;
    });
    afterEach(() => {
      TODO_EDIT_QUIET_MS.ms = quiet;
    });
    const past = () => new Promise((r) => setTimeout(r, 120));

    /** A live Do on a todo, and a tech lead's session on its product with its tools. */
    async function aLiveDo() {
      const product = await createProduct(`A live product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      const todo = await createTodo(product.id, "Revert stg", BY_HUMAN);
      await setTodoOnActivity(BY_PLATFORM, todo.id, true);
      const session = await sessionStarts.startTodoSession(todo.id, undefined, "do");
      expect(await until(() => spawned[0]?.prompts.length > 0)).toBe(true);
      const lead = await createSession("product", product.id, "Tech lead", "tech_lead");
      const leadTools = await productTools(product.id, lead.id);
      const named = await getSession(lead.id);
      const leadSaid = JSON.stringify(named!.ref ?? named!.title);
      const edit = (tools: typeof leadTools, old_string: string, new_string: string) =>
        tools.find((t) => t.name === "edit_todo")!.run({ todo_id: todo.ref, old_string, new_string } as never);
      return { product, todo, session, lead, leadSaid, leadTools, edit };
    }
    const told = () => spawned[0].prompts.filter((p) => BY.test(p));

    it("tells it once for a burst of another session's edits, naming the editor", async () => {
      const { todo, leadSaid, leadTools, edit } = await aLiveDo();
      await updateTodo(BY_PLATFORM, todo.id, { body: "Revert stg." });
      await past();
      spawned[0].prompts.length = 0;
      await edit(leadTools, "Revert stg.", "Revert stg.\n\nAt landing, tell AFK-1.");
      await edit(leadTools, "tell AFK-1.", "tell AFK-1 and AFK-2.");
      expect(told()).toEqual([]);
      expect(await until(() => told().length > 0)).toBe(true);
      await past();
      expect(told()).toHaveLength(1);
      expect(told()[0].startsWith(`${leadSaid} edited ${todo.ref}'s`)).toBe(true);
      expect(told()[0]).toContain(`read_todo ${todo.ref} before you carry on`);
      expect(await untoldDoMessagesFor(todo.id)).toEqual([]);
    });

    it("tells a person's edit by their name, and a platform line as the platform's", async () => {
      const { todo } = await aLiveDo();
      await updateTodo(byPerson({ id: "p-ada", name: "Ada" }), todo.id, { body: "Revert stg, says Ada." });
      expect(await until(() => told().length > 0)).toBe(true);
      expect(told()[0]).toMatch(/^"Ada" edited /);
      await past();
      await appendTodoBody(BY_PLATFORM, todo.id, "25 Oct: deferred until AFK-1 lands.");
      expect(await until(() => told().length > 1)).toBe(true);
      expect(told()[1]).toMatch(/^The platform edited /);
    });

    it("tells it nothing of its own edits", async () => {
      const { product, todo, session, edit } = await aLiveDo();
      await updateTodo(bySession(session.id), todo.id, { body: "Revert stg." });
      const own = await productTools(product.id, session.id, todo.id);
      await edit(own, "Revert stg.", "Revert stg, then prod.");
      await past();
      expect(told()).toEqual([]);
      expect(await untoldDoMessagesFor(todo.id)).toEqual([]);
    });

    it("tells a parked Do nothing, leaving the edit to its revival's notice", async () => {
      const { todo } = await aParkedDo();
      await updateTodo(byPerson({ id: "p-ada", name: "Ada" }), todo.id, { body: "Edited while it was parked." });
      await past();
      expect(spawned).toHaveLength(0);
      expect(await untoldDoMessagesFor(todo.id)).toEqual([]);
    });

    it("tells its next revive an edit made as it stopped, inside the window", async () => {
      const { todo, session, leadSaid, leadTools, edit } = await aLiveDo();
      await updateTodo(bySession(session.id), todo.id, { body: "Revert stg." });
      TODO_EDIT_QUIET_MS.ms = 60_000;
      await edit(leadTools, "Revert stg.", "Revert stg.\n\nAt landing, tell AFK-1.");
      // It parks as rest_until does, before the window runs out.
      session.endAfterTurn();
      for (let i = 0; i < 10 && !spawned[0].promptStreamEnded; i++) {
        spawned[0].push(resultMessage());
        await until(() => spawned[0].promptStreamEnded, 50);
      }
      spawned[0].close();
      expect(await until(() => session.status === "ended")).toBe(true);
      await appendSessionEvent(session.id, "status", { status: "ended" });
      expect(await sessionTells.tellDoOfEdits(todo.id)).toBe(false);
      expect(await untoldDoMessagesFor(todo.id)).toHaveLength(1);

      await setTodoRest(BY_PLATFORM, todo.id, { at: "2026-10-25T07:45:00Z", why: "the morning's figures", for: "proving" });
      expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
      expect(await until(() => spawned[1]?.prompts.some((p) => BY.test(p)) ?? false)).toBe(true);
      const heard = spawned[1].prompts.filter((p) => BY.test(p) || p.includes("was edited at"));
      expect(heard).toHaveLength(1);
      expect(heard[0].startsWith(`${leadSaid} edited ${todo.ref}'s`)).toBe(true);
      expect(await untoldDoMessagesFor(todo.id)).toEqual([]);
    });

    it("tells a live Do the edits a server restart cut its window off from", async () => {
      const { todo, leadTools, edit } = await aLiveDo();
      await updateTodo(BY_PLATFORM, todo.id, { body: "Revert stg." });
      await past();
      spawned[0].prompts.length = 0;
      TODO_EDIT_QUIET_MS.ms = 60_000;
      await edit(leadTools, "Revert stg.", "Revert stg.\n\nAt landing, tell AFK-1.");
      // The restart drops the window; the saved edit stays.
      const windows = (globalThis as unknown as { __afkTodoEditWindows: Map<string, ReturnType<typeof setTimeout>> }).__afkTodoEditWindows;
      clearTimeout(windows.get(todo.id));
      windows.delete(todo.id);
      TODO_EDIT_QUIET_MS.ms = 20;
      expect((await todoEditsInFlight.takeOver()).resumed).toBeGreaterThanOrEqual(1);
      expect(await until(() => told().length > 0)).toBe(true);
      expect(told()).toHaveLength(1);
    });
  });

  /*
   * AFK-1644: the CLI tells a session to reply to a message's `from`, its
   * sender's socket, which is gone once that sender parks. The reply goes to
   * the name the sender's own transcript says wrote from it.
   */
  describe("a reply to a parked Do's old address", () => {
    const socks = mkdtempSync(path.join(tmpdir(), "cc-socks-"));
    /** A sender holding a message from `name` at a socket of its own, and its hook's answer to `to`. */
    async function reply(name: string, to: (socket: string) => string, opts: { live?: boolean } = {}) {
      const socket = path.join(socks, `${++n}.sock`);
      if (opts.live) writeFileSync(socket, "");
      const transcript = path.join(socks, `${n}.jsonl`);
      const tag = `<cross-session-message from="uds:${socket}" from-name="${name}" from-mode="prompting">\nCleared?\n</cross-session-message>`;
      writeFileSync(transcript, JSON.stringify({ type: "user", message: { role: "user", content: `Another Claude session sent a message:\n${tag}` } }) + "\n");
      const sender = new ScriptedCli();
      const { session } = await makeSession(sender);
      await running(sender, session);
      const hook = sender.options.hooks!.PreToolUse!.find((m) => m.matcher === "SendMessage")!;
      const out = await hook.hooks[0](
        {
          hook_event_name: "PreToolUse",
          tool_name: "SendMessage",
          tool_input: { to: to(socket), message: "Range cleared: deliver." },
          tool_use_id: "tu-1",
          cwd: "/tmp",
          session_id: "s-1",
          transcript_path: transcript,
        } as never,
        "tu-1",
        { signal: new AbortController().signal },
      );
      return (out as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: Record<string, unknown> } })
        .hookSpecificOutput;
    }

    it("saves it for the Do that wrote from it, and tells the sender it was saved", async () => {
      const { todo, name } = await aParkedDo();
      await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name: "x/role/X-1" }, why: "the range's verdict" });
      const verdict = await reply(name, (socket) => `uds:${socket}`);
      expect(verdict?.permissionDecision).toBe("deny");
      expect(verdict?.permissionDecisionReason).toMatch(/^Saved — not an error/);
      expect(verdict?.permissionDecisionReason).toContain(name);
      expect(spawned).toEqual([]);
      expect((await untoldDoMessagesFor(todo.id))[0].message).toContain("Range cleared: deliver.");
      expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
    });

    it("leaves a socket still there, and one nobody wrote from, to the CLI", async () => {
      const { name } = await aParkedDo();
      expect(await reply(name, (socket) => `uds:${socket}`, { live: true })).toBeUndefined();
      expect(await reply(name, () => `uds:${path.join(socks, "never.sock")}`)).toBeUndefined();
      expect(spawned).toEqual([]);
    });

    it("sends by name to a writer that is live again", async () => {
      const verdict = await reply("x/do/X-404", (socket) => `uds:${socket}`);
      expect(verdict?.permissionDecision).toBeUndefined();
      expect(verdict?.updatedInput).toEqual({ to: "x/do/X-404", message: "Range cleared: deliver." });
      expect(spawned).toEqual([]);
    });
  });

  it("tells an asker of the one-off rewrite as an answer would reach it, and never one ended by hand (AFK-764)", async () => {
    const event = { type: "stored_card_rewrite", payload: {} };
    const say = (ref: string) => platformText(`Rewrite your cards, ${ref}.`);

    // A parked Do has it saved for the sweep's revive (AFK-1649).
    const parked = await aParkedDo();
    await setTodoWait(BY_PLATFORM, parked.todo.id, { on: { kind: "card" }, why: "your answer to: Split?" });
    const woken = await sessionTells.tellAsker({ todoId: parked.todo.id, sessionId: parked.row.id }, say, event);
    expect(woken).toBe("saved");
    expect(spawned).toEqual([]);
    expect((await untoldDoMessagesFor(parked.todo.id)).map((m) => [m.sender, m.message])).toEqual([
      [null, `Rewrite your cards, ${parked.todo.ref}.`],
    ]);
    expect((await getTodo(parked.todo.id))!.waitMetAt).not.toBeNull();

    // An exploration is revived as itself.
    await appendSessionEvent(parked.filer.id, "session_ended", { by: "finished" });
    expect(await sessionTells.tellAsker({ todoId: null, sessionId: parked.filer.id }, say, event)).not.toBe("gone");

    const byHand = await aParkedDo("you");
    await appendSessionEvent(byHand.filer.id, "session_ended", { by: "you" });
    const before = spawned.length;
    expect(await sessionTells.tellAsker({ todoId: byHand.todo.id, sessionId: byHand.row.id }, say, event)).toBe("gone");
    expect(await sessionTells.tellAsker({ todoId: null, sessionId: byHand.filer.id }, say, event)).toBe("gone");
    const closed = await aParkedDo();
    await setTodoState(BY_PLATFORM, closed.todo.id, "closed");
    expect(await sessionTells.tellAsker({ todoId: closed.todo.id, sessionId: closed.row.id }, say, event)).toBe("gone");
    expect(spawned.length).toBe(before);
  });

  it("puts a stale park to its filer, naming what it waits on", async () => {
    const { todo, filer, product } = await aParkedDo();
    const role = await createSession("product", product.id, "Tech lead", "tech_lead");
    const name = `${(await getProduct(product.id))!.slug}/role/${role.ref}`;
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "session", name }, why: "the all-clear" });
    expect(await sessionRevives.surfaceStalePark(todo.id, "2026-09-27T11:54:00Z")).toBe(true);
    expect(
      await until(() =>
        spawned.some((c) => c.prompts.some((p) => p.includes(`${todo.ref}`) && p.includes(`a message from ${name}`))),
      ),
    ).toBe(true);
    expect(await getSession(filer.id)).toBeTruthy();
  });

  it("puts a stale park on a card to its filer in the card's words (AFK-7215)", async () => {
    const { todo } = await aParkedDo();
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "card" }, why: "Laurence's call" });
    expect(await sessionRevives.surfaceStalePark(todo.id, "2026-09-27T11:54:00Z")).toBe(true);
    expect(
      await until(() => spawned.some((c) => c.prompts.some((p) => p.includes(todo.ref) && p.includes('waiting on "your answer in the Inbox"')))),
    ).toBe(true);
  });

  it("saves a stale park for a filer that is itself a parked Do, and revives nothing (AFK-1649)", async () => {
    const filerDo = await aParkedDo();
    const todo = await createTodo(filerDo.product.id, "Found on the way", { creator: "agent", sessionId: filerDo.row.id });
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    expect(await sessionRevives.surfaceStalePark(todo.id, "2026-09-27T11:54:00Z")).toBe(true);
    expect(spawned).toEqual([]);
    expect((await untoldDoMessagesFor(filerDo.todo.id))[0].message).toContain(todo.ref);
    expect((await getTodo(filerDo.todo.id))!.waitMetAt).not.toBeNull();
  });
});

/**
 * `SessionManager.notifyProductManagerOfReview` (AFK-343, widening ADR
 * 0036): the second reader `work-review-sweep.ts` offers every finished
 * group beside `reviewWork` above — through `wakeRole` (AFK-341), so a
 * product manager already live for something else is simply skipped rather
 * than double-woken (`wakeRole`'s own guard, not re-derived here).
 */
describe("notifyProductManagerOfReview", () => {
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

  it("wakes a fresh product manager session on the group's product, whoever filed it", async () => {
    const product = await createProduct(`A PM review product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);

    // A group in no epic needs two members (ADR 0036's floor) — filed by
    // some *other* session, since the point is the product manager hears
    // about work whether or not it drew it itself.
    const filerRow = await createSession("product", product.id, "An exploration");
    const a = await createTodo(product.id, "One", { creator: "agent", sessionId: filerRow.id });
    const b = await createTodo(product.id, "Two", { creator: "agent", sessionId: filerRow.id });
    await setTodoState(BY_PLATFORM, a.id, "closed");
    await setTodoState(BY_PLATFORM, b.id, "closed");

    await filerReach.notifyProductManagerOfReview({ sessionId: filerRow.id });
    expect(
      await until(() => spawned.length > 0 && spawned[0].prompts.some((p) => p.includes(filerRow.ref!))),
    ).toBe(true);
  });

  /* AFK-2030: the sweep stamps the group before this and never offers it
     again, so a notice in the seconds after a restart waits out adoption
     rather than being refused and lost. */
  it("waits out a restart's adoption, then wakes the product manager", async () => {
    const product = await createProduct(`A PM review product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const filerRow = await createSession("product", product.id, "An exploration");
    const a = await createTodo(product.id, "One", { creator: "agent", sessionId: filerRow.id });
    const b = await createTodo(product.id, "Two", { creator: "agent", sessionId: filerRow.id });
    await setTodoState(BY_PLATFORM, a.id, "closed");
    await setTodoState(BY_PLATFORM, b.id, "closed");
    // A runner of another session, spared at boot, whose grace runs out in a moment.
    spareForAdoption(["a-runner-not-yet-adopted"], Date.now() - 29_000);
    routeHeard(Date.now() - 29_000);
    try {
      const notified = filerReach.notifyProductManagerOfReview({ sessionId: filerRow.id });
      await new Promise((r) => setTimeout(r, 300));
      expect(spawned).toHaveLength(0);
      await notified;
    } finally {
      spareForAdoption([]);
    }
    expect(
      await until(() => spawned.length > 0 && spawned[0].prompts.some((p) => p.includes(filerRow.ref!))),
    ).toBe(true);
  });

  it("does nothing off a product with no product manager, or a group with no members left in the store", async () => {
    const off = await createProduct(`A PM review product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const filerRow = await createSession("product", off.id, "An exploration");
    const a = await createTodo(off.id, "One", { creator: "agent", sessionId: filerRow.id });
    await setTodoState(BY_PLATFORM, a.id, "closed");
    // No throw is the whole of the assertion: nothing wired to wake anyone.
    expect(async () =>
      await filerReach.notifyProductManagerOfReview({ sessionId: filerRow.id }),
    ).not.toThrow();
    await filerReach.notifyProductManagerOfReview({ sessionId: "nope" });
  });
});

/**
 * A demo pass's subagent guard (AFK-747): read off the session's first
 * prompt, so the spawn its wake starts and every revive its answers bring
 * both build a spec without the Agent tool, and nothing else does.
 */
describe("a demo pass's subagent guard", () => {
  let n = 0;
  let factories: (() => Promise<unknown>)[];
  const realFactory = sessionManager.liveSession;

  beforeEach(() => {
    factories = [];
    sessionManager.liveSession = (id, specFactory) => {
      factories.push(specFactory);
      return new LiveSession(id, async () => testSpec(), { query: new ScriptedCli().fn });
    };
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
  });

  async function withheld(factory: () => Promise<unknown>) {
    return ((await factory()) as { disallowedTools?: readonly string[] }).disallowedTools;
  }

  it("leaves a spec alone unless its first prompt is a demo pass's wake", () => {
    const spec = testSpec();
    expect(scheduledPassGuarded(spec, undefined)).toBe(spec);
    expect(scheduledPassGuarded(spec, "Use the afk:improve-ux skill to run a UX pass on this product.")).toBe(spec);
    expect(scheduledPassGuarded(spec, `${SCHEDULED_PASS_TASK.ux} Nobody is watching.`).disallowedTools).toEqual([
      "Agent",
      "Task",
      "Workflow",
    ]);
  });

  it("starts a demo-woken pass without the Agent tool, and a scheduled one with it", async () => {
    const product = await createProduct(`A guarded product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "tech_lead", true);
    await setProductRole(product.id, "ux_manager", true);
    const owner = { altitude: "product" as const, id: product.id };

    expect(
      (await roleWakes.wakeRole(owner, "tech_lead", { label: "Codebase pass", task: SCHEDULED_PASS_TASK.architecture, attended: false })).ok,
    ).toBe(true);
    expect(
      (await roleWakes.wakeRole(owner, "ux_manager", { label: "UX pass", task: platformText("Use the afk:improve-ux skill to run a UX pass on this product."), attended: false })).ok,
    ).toBe(true);

    expect(await withheld(factories[0])).toEqual(["Agent", "Task", "Workflow"]);
    expect(await withheld(factories[1])).toBeUndefined();
  });

  it("keeps a demo pass guarded when its answers revive it", async () => {
    const product = await createProduct(`A guarded product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ux_manager", true);
    const row = await createSession("product", product.id, "UX pass", "ux_manager");
    await appendSessionEvent(row.id, "user_input", { text: `${SCHEDULED_PASS_TASK.ux} Nobody is watching.`, attachments: [] });
    await setSessionCliId(row.id, `cli-${row.id}`);

    await sessionRevives.resume(row.id, { text: "Take" });

    expect(await withheld(factories[0])).toEqual(["Agent", "Task", "Workflow"]);
  });
});

/**
 * No session is offered `AskUserQuestion` (AFK-1120): it goes straight to
 * the user, past routing and the Inbox, so every question is an
 * `ask_questions` card. Each kind's own spec is spawned, on the tier and off
 * it, and the demo pass keeps what it withholds beside it.
 */
describe("every session kind is spawned without AskUserQuestion", () => {
  let n = 0;
  let factories: (() => Promise<unknown>)[];
  const realFactory = sessionManager.liveSession;

  beforeEach(() => {
    factories = [];
    sessionManager.liveSession = (id, specFactory) => {
      factories.push(specFactory);
      return new LiveSession(id, async () => testSpec(), { query: new ScriptedCli().fn });
    };
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
    vi.unstubAllEnvs();
  });

  async function spawnedWithout(factory: () => Promise<unknown>) {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli, { specFactory: factory as () => Promise<ReturnType<typeof testSpec>> });
    await session.start({ text: "go" });
    return cli.options.disallowedTools;
  }

  it("withholds it from a Do, an exploration at either altitude, each pass and each standing role", async () => {
    for (const tier of ["", "1"]) {
      vi.stubEnv("AFK_TIER", tier);
      factories = [];
      const client = await createClient(`A withheld client ${++n}`);
      const product = await createProduct(`A withheld product ${n}`, { clientId: PERSONAL_CLIENT_ID });
      const todo = await createTodo(product.id, "Withheld", BY_HUMAN);
      const kinds: string[] = [];

      await sessionStarts.startTodoSession(todo.id, undefined, "do");
      kinds.push("do");
      for (const job of Object.keys(PRODUCT_JOBS) as (keyof typeof PRODUCT_JOBS)[]) {
        // A click op's driver starts only for its run, which `click-op-spec.test.ts` holds to its refused tools (AFK-10220);
        // afk's go-ahead check only on its wake, which `question-routes-go-ahead.test.ts` holds to its tools (AFK-10942);
        // a conversation's reader only at a client, on its filed conversation, whose only tools are its own two (AFK-14297).
        if (["click_op", "go_ahead", "conversation"].includes(job)) continue;
        await sessionStarts.startProductSession(product.id, { text: "go" }, undefined, undefined, job);
        kinds.push(job);
      }
      await sessionStarts.startProductSession(product.id, { text: `${SCHEDULED_PASS_TASK.ux} Nobody is watching.` }, undefined, undefined, "ux_manager");
      kinds.push("demo pass");
      await sessionStarts.startClientDocsSession(client.id, { text: "go" });
      kinds.push("client exploration");

      expect(factories).toHaveLength(kinds.length);
      for (const [i, kind] of kinds.entries()) {
        const withheld = await spawnedWithout(factories[i]);
        expect(withheld, `${kind}${tier ? " on the tier" : ""}`).toContain("AskUserQuestion");
        if (kind === "demo pass") expect(withheld).toEqual(["Agent", "Task", "Workflow", "AskUserQuestion"]);
      }
    }
  });
});

/**
 * `wakeRole` (AFK-341, AFK-335's shared primitive): the one path a pass
 * schedule, Run now and — once it lands — every wake AFK-343 adds starts a
 * role session through. The prompt and title composition themselves
 * (`wakePrompt`, `wakeTitle`) are `domain.test.ts`'s; this is about when the
 * wake fires at all, and what it starts.
 */
describe("wakeRole", () => {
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

  // A skill every product job may run: a wake naming one its job may not is
  // refused (AFK-1103), below.
  const TASK = platformText("Use the afk:design skill.");

  it("refuses a wake whose task names a skill its job may not run, starting nothing (AFK-1103)", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ux_manager", true);
    const result = await roleWakes.wakeRole(
      { altitude: "product", id: product.id },
      "ux_manager",
      { label: "Thing", task: platformText("Use the afk:commit-review skill."), attended: false },
    );
    expect(result).toEqual({ ok: false, reason: "skill-off", skills: ["afk:commit-review"] });
    expect(spawned).toHaveLength(0);
  });

  it("refuses a product role that is not switched on, starting nothing", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const result = await roleWakes.wakeRole(
      { altitude: "product", id: product.id },
      "tech_lead",
      { label: "Thing", task: TASK, attended: true },
    );
    expect(result).toEqual({ ok: false, reason: "role-off" });
    expect(spawned).toHaveLength(0);
  });

  it("refuses a role on an archived product, starting nothing (AFK-10741)", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "architect", true);
    await setProductStatus(product.id, "archived");
    const result = await roleWakes.wakeRole(
      { altitude: "product", id: product.id },
      "architect",
      { label: "Drawing the product as it stands", task: TASK, attended: false },
    );
    expect(result).toEqual({ ok: false, reason: "product-off", why: `${product.name} is archived` });
    expect(spawned).toHaveLength(0);
  });

  it("refuses a role on a product whose slug no cell runs, starting nothing (AFK-10741)", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "architect", true);
    // A slug made before productSlug kept to a cell's grammar.
    const slug = `matrix-v1.36.${n}`;
    await connection.db.prepare("UPDATE products SET slug = ? WHERE id = ?").run(slug, product.id);
    const result = await roleWakes.wakeRole(
      { altitude: "product", id: product.id },
      "architect",
      { label: "Drawing the product as it stands", task: TASK, attended: false },
    );
    expect(result).toEqual({ ok: false, reason: "product-off", why: `${product.name}'s slug ${slug} is not one a cell runs` });
    expect(spawned).toHaveLength(0);
  });

  it("wakes a product role that is on, titled by the label and the date, prompted attended", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "tech_lead", true);
    const result = await roleWakes.wakeRole(
      { altitude: "product", id: product.id },
      "tech_lead",
      { label: "Thing", task: TASK, attended: true },
    );
    expect(result.ok).toBe(true);
    if (!result.ok || !result.sessionId) return;
    expect(await until(() => spawned.length > 0 && spawned[0].prompts.length > 0)).toBe(true);
    expect(spawned[0].prompts[0]).toBe(TASK);
    const row = (await getSession(result.sessionId))!;
    expect(row.title).toMatch(/^Thing · /);
    expect(row.job).toBe("tech_lead");
  });

  it("adds the unattended clause, and nothing else, when nobody is watching", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ux_manager", true);
    await roleWakes.wakeRole(
      { altitude: "product", id: product.id },
      "ux_manager",
      { label: "Thing", task: TASK, attended: false },
    );
    expect(await until(() => spawned.length > 0 && spawned[0].prompts.length > 0)).toBe(true);
    expect(spawned[0].prompts[0]).not.toBe(TASK);
    expect(spawned[0].prompts[0].startsWith(TASK)).toBe(true);
    expect(spawned[0].prompts[0]).toContain("Nobody is watching this session");
  });

  /** A product whose own pool is one subscription at its weekly limit (AFK-3440). */
  async function heldPool(productId: string) {
    const held = await createAccount(`Held ${Math.random()}`, `/tokens/held-${Math.random()}`);
    const resetsAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
    await recordLimitReading({ accountId: held.id, window: "seven_day", resetsAt, utilization: 1 });
    await setPool({ kind: "product", id: productId }, [{ accountId: held.id }]);
    return { held, resetsAt };
  }

  it("refuses a wake while every account in its pool is held, minting no session, attended or not (AFK-3440)", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "tech_lead", true);
    const { resetsAt } = await heldPool(product.id);
    for (const attended of [false, true]) {
      const result = await roleWakes.wakeRole(
        { altitude: "product", id: product.id },
        "tech_lead",
        { label: "Thing", task: TASK, attended, scheduled: !attended },
      );
      expect(result).toEqual({ ok: false, reason: "held", why: expect.stringMatching(/^every model account in its pool is held until /), backAt: resetsAt });
    }
    expect(spawned).toHaveLength(0);
    expect(await listSessionsFor("product", product.id)).toEqual([]);
  });

  it("wakes as before once one account in the pool is free (AFK-3440)", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "tech_lead", true);
    const { held } = await heldPool(product.id);
    const free = await createAccount(`Free ${Math.random()}`, `/tokens/free-${Math.random()}`);
    await setPool({ kind: "product", id: product.id }, [{ accountId: held.id }, { accountId: free.id }]);
    const result = await roleWakes.wakeRole({ altitude: "product", id: product.id }, "tech_lead", { label: "Thing", task: TASK, attended: false, scheduled: true });
    expect(result.ok).toBe(true);
    expect(await listSessionsFor("product", product.id)).toHaveLength(1);
  });

  it("leaves a live session in place where a replacing wake meets a held pool (AFK-3440)", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "tech_lead", true);
    const owner = { altitude: "product" as const, id: product.id };
    const first = await roleWakes.wakeRole(owner, "tech_lead", { label: "Thing", task: TASK, attended: false });
    if (!first.ok || !first.sessionId) throw new Error("not woken");
    expect(await until(() => spawned.length > 0 && spawned[0].prompts.length > 0)).toBe(true);
    spawned[0].push(initMessage("cli-held"));
    spawned[0].push(resultMessage());
    expect(await until(() => live.get(first.sessionId!)?.status === "idle")).toBe(true);
    await heldPool(product.id);
    const again = await roleWakes.wakeRole(owner, "tech_lead", { label: "Thing", task: TASK, attended: false, replaceIfLive: true });
    expect(again).toMatchObject({ ok: false, reason: "held" });
    expect(live.get(first.sessionId)?.status).toBe("idle");
  });

  /** Every timer a wake kept through a held pool sets (AFK-3462), fired by hand rather than waited for. */
  function poolTimers() {
    const timers: { fire: () => void; ms: number; cancelled: boolean }[] = [];
    const real = roleWakes.poolWakeTimer;
    roleWakes.poolWakeTimer = (fire, ms) => {
      const timer = { fire, ms, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    };
    return {
      waiting: () => timers.filter((t) => !t.cancelled),
      fireAll: () => {
        const due = timers.filter((t) => !t.cancelled);
        for (const t of due) t.cancelled = true;
        for (const t of due) t.fire();
      },
      restore: () => { roleWakes.poolWakeTimer = real; },
    };
  }

  async function freePool(productId: string, held: { id: string }) {
    const free = await createAccount(`Free ${Math.random()}`, `/tokens/free-${Math.random()}`);
    await setPool({ kind: "product", id: productId }, [{ accountId: held.id }, { accountId: free.id }]);
  }

  async function jobsWoken(productId: string) {
    return (await listSessionsFor("product", productId)).map((s) => s.job).filter((j) => j !== "explore").sort();
  }

  it("wakes each role once about a ceiling crossed on a wholly held pool, once an account is back (AFK-3462)", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    await setProductRole(product.id, "ops_manager", true);
    const { held, resetsAt } = await heldPool(product.id);
    const timers = poolTimers();
    try {
      await setSpendCeilingCap(product.id, 10);
      await setSpendCeilingReading(product.id, 10, new Date().toISOString());
      await sweepCeilingNotify();
      expect(await jobsWoken(product.id)).toEqual([]);
      // One kept wake per role, due at most five minutes on though its pool's account is back in two days.
      expect(timers.waiting().map((t) => t.ms)).toEqual([300_000, 300_000]);
      expect(Date.parse(resetsAt) - Date.now()).toBeGreaterThan(300_000);

      // Still held when they come due: kept again, and nothing starts.
      timers.fireAll();
      expect(await until(() => timers.waiting().length === 2)).toBe(true);
      expect(await jobsWoken(product.id)).toEqual([]);

      await freePool(product.id, held);
      timers.fireAll();
      expect(await until(async () => (await jobsWoken(product.id)).length === 2)).toBe(true);
      expect(await jobsWoken(product.id)).toEqual(["ops_manager", "product_manager"]);
      // Still over its ceiling: the next tick wakes nobody, and nothing is kept.
      await sweepCeilingNotify();
      await new Promise((r) => setTimeout(r, 50));
      expect(timers.waiting()).toEqual([]);
      expect(await jobsWoken(product.id)).toEqual(["ops_manager", "product_manager"]);
    } finally {
      timers.restore();
    }
  });

  it("wakes the product manager once about a work review met on a wholly held pool, once an account is back (AFK-3462)", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const filerRow = await createSession("product", product.id, "An exploration");
    for (const title of ["One", "Two"]) {
      const t = await createTodo(product.id, title, { creator: "agent", sessionId: filerRow.id });
      await setTodoState(BY_PLATFORM, t.id, "closed");
    }
    const { held } = await heldPool(product.id);
    const timers = poolTimers();
    try {
      await filerReach.notifyProductManagerOfReview({ sessionId: filerRow.id });
      expect(timers.waiting()).toHaveLength(1);
      // The sweep offers the group again, as it does one whose filer never came up: it settles the kept wake and keeps one in its place.
      await filerReach.notifyProductManagerOfReview({ sessionId: filerRow.id });
      expect(timers.waiting()).toHaveLength(1);
      expect(spawned).toHaveLength(0);

      await freePool(product.id, held);
      timers.fireAll();
      expect(await until(() => spawned.length > 0 && spawned[0].prompts.some((p) => p.includes(filerRow.ref!)))).toBe(true);
      await new Promise((r) => setTimeout(r, 50));
      expect(await jobsWoken(product.id)).toEqual(["product_manager"]);
      expect(timers.waiting()).toEqual([]);
    } finally {
      timers.restore();
    }
  });

  it("keeps a review's notice and a ceiling's apart, and keeps one again that comes due on the role live (AFK-3462)", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const filerRow = await createSession("product", product.id, "An exploration");
    for (const title of ["One", "Two"]) {
      const t = await createTodo(product.id, title, { creator: "agent", sessionId: filerRow.id });
      await setTodoState(BY_PLATFORM, t.id, "closed");
    }
    const { held } = await heldPool(product.id);
    const timers = poolTimers();
    try {
      await filerReach.notifyProductManagerOfReview({ sessionId: filerRow.id });
      await setSpendCeilingCap(product.id, 10);
      await setSpendCeilingReading(product.id, 10, new Date().toISOString());
      await sweepCeilingNotify();
      expect(timers.waiting()).toHaveLength(2);

      await freePool(product.id, held);
      timers.fireAll();
      // One wakes the product manager; the other meets it live and is kept again.
      expect(await until(async () => (await jobsWoken(product.id)).length === 1 && timers.waiting().length === 1)).toBe(true);
      expect(timers.waiting()[0].ms).toBe(300_000);
    } finally {
      timers.restore();
    }
  });

  it("tells no product manager of a review of its own work, which reviewWork already brings it (AFK-3462)", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const filerRow = await createSession("product", product.id, "Product manager", "product_manager");
    for (const title of ["One", "Two"]) {
      const t = await createTodo(product.id, title, { creator: "agent", sessionId: filerRow.id });
      await setTodoState(BY_PLATFORM, t.id, "closed");
    }
    await filerReach.notifyProductManagerOfReview({ sessionId: filerRow.id });
    await new Promise((r) => setTimeout(r, 50));
    expect(spawned).toHaveLength(0);
    expect(await jobsWoken(product.id)).toEqual(["product_manager"]);
  });

  it("wakes again once OpenBao is back, where the wake's spawn met it out (AFK-768)", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ops_manager", true);
    resetOpenBaoWatchForTests();
    let out = true;
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(
        id,
        async () => {
          if (out) throw new Error("OpenBao at http://127.0.0.1:8200 is unreachable. Its unsealer unseals it within ten seconds.");
          return testSpec();
        },
        { query: cli.fn },
      );
    };
    const owner = { altitude: "product" as const, id: product.id };
    const first = await roleWakes.wakeRole(owner, "ops_manager", { label: "Alert", task: TASK, attended: false });
    expect(first.ok).toBe(true);
    if (!first.ok || !first.sessionId) return;
    expect(await until(async () => (await getSession(first.sessionId!))?.status === "error")).toBe(true);
    expect(spawned).toHaveLength(1);

    out = false;
    const config = { addr: "http://bao.test", scope: "board", key: "/nowhere" };
    setOpenBaoFetchForTests(async () => new Response(JSON.stringify({ initialized: true, sealed: false })));
    try {
      await readOpenBao(new Date(), config);
    } finally {
      setOpenBaoFetchForTests(null);
    }
    expect(await until(() => spawned.length === 2 && spawned[1].prompts.length > 0)).toBe(true);
    expect(spawned[1].prompts[0].startsWith(TASK)).toBe(true);
    resetOpenBaoWatchForTests();
  });

  it("does not wake again where the spawn failed for anything but OpenBao", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ops_manager", true);
    resetOpenBaoWatchForTests();
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(id, async () => { throw new Error("Personal's Claude token could not be read from /x (EACCES)."); }, { query: cli.fn });
    };
    const result = await roleWakes.wakeRole({ altitude: "product", id: product.id }, "ops_manager", { label: "Alert", task: TASK, attended: false });
    if (!result.ok || !result.sessionId) throw new Error("not woken");
    expect(await until(async () => (await getSession(result.sessionId!))?.status === "error")).toBe(true);
    setOpenBaoFetchForTests(async () => new Response(JSON.stringify({ initialized: true, sealed: false })));
    try {
      await readOpenBao(new Date(), { addr: "http://bao.test", scope: "board", key: "/nowhere" });
    } finally {
      setOpenBaoFetchForTests(null);
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(spawned).toHaveLength(1);
  });

  it("refuses when that job is already live for the owner, starting no second session", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "tech_lead", true);
    const row = await createSession("product", product.id, "Tech lead", "tech_lead");
    const cli = new ScriptedCli();
    const already = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, already);
    await running(cli, already);

    const result = await roleWakes.wakeRole(
      { altitude: "product", id: product.id },
      "tech_lead",
      { label: "Thing", task: TASK, attended: true },
    );
    expect(result).toMatchObject({ ok: false, reason: "already-live" });
    expect(spawned).toHaveLength(0);
  });

  // AFK-1117: instrumentation's copy of this module runs the sweeps that
  // wake roles, and a route's copy runs Run now. Each has its own manager,
  // so a claim on the manager let both start the role.
  it("starts one session when two copies of the manager wake the same role at once", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "tech_lead", true);
    // The route's copy: a second load of the module, as a separate bundle
    // holds one, sharing only what is on `globalThis`.
    vi.resetModules();
    const other = (await import("@/lib/session-manager")).sessionManager;
    other.liveSession = sessionManager.liveSession;
    const otherWakes = (await import("@/lib/role-wakes")).roleWakes;
    const owner = { altitude: "product" as const, id: product.id };
    const results = await Promise.all([
      roleWakes.wakeRole(owner, "tech_lead", { label: "Sweep", task: TASK, attended: false }),
      otherWakes.wakeRole(owner, "tech_lead", { label: "Run now", task: TASK, attended: true }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: "already-live" }]);
    expect(spawned).toHaveLength(1);
    expect((await listSessionsFor("product", product.id)).filter((s) => s.job === "tech_lead")).toHaveLength(1);
  });

  it("replaceIfLive ends a live session at rest and starts a fresh one (AFK-380)", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "tech_lead", true);
    const row = await createSession("product", product.id, "Tech lead", "tech_lead");
    const cli = new ScriptedCli();
    const already = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, already);
    await running(cli, already);
    cli.push(resultMessage());
    expect(await until(() => already.status === "idle")).toBe(true);

    const result = await roleWakes.wakeRole(
      { altitude: "product", id: product.id },
      "tech_lead",
      { label: "Thing", task: TASK, attended: false, replaceIfLive: true },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sessionId).not.toBe(row.id);
    expect(await until(() => already.status === "ended")).toBe(true);
    expect(await until(() => spawned.length > 0 && spawned[0].prompts.length > 0)).toBe(true);
    // The platform's replace, never a person's End (AFK-1040).
    expect(await payloads(row.id, "session_ended")).toEqual([{ by: "replaced" }]);
  });

  /* AFK-382: a replacement is nobody's attendance. It holds the deck the
     replaced product manager was presenting only where a slide on it was
     answered for real, and a deck nobody sat stays unheld. */
  async function replacedProductManager(answer: "accepted" | "noted") {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const row = await createSession("product", product.id, "Product manager", "product_manager");
    const deck = await createDeckForTest(product.id);
    const slide = await addSlideForTest(deck.id, { kind: answer === "noted" ? "note" : "journey", title: "x", line: "y" });
    await addSlideForTest(deck.id, { kind: "proposal", title: "p", line: "q" });
    await answerSlideForTest(slide.id, answer, null);
    const cli = new ScriptedCli();
    const already = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, already);
    await running(cli, already);
    cli.push(resultMessage());
    expect(await until(() => already.status === "idle")).toBe(true);
    const result = await roleWakes.wakeRole(
      { altitude: "product", id: product.id },
      "product_manager",
      { label: "Demo", task: TASK, attended: false, replaceIfLive: true },
    );
    expect(result.ok).toBe(true);
    return (await getDeckForTest(deck.id))!;
  }

  it("replaceIfLive holds an attended deck on its way out (AFK-382)", async () => {
    expect((await replacedProductManager("accepted")).heldAt).not.toBeNull();
  });

  it("replaceIfLive leaves a deck nobody sat unheld (AFK-382)", async () => {
    expect((await replacedProductManager("noted")).heldAt).toBeNull();
  });

  it("ending an assembly before it settles fails its deck rather than holding it (AFK-382)", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const row = await createSession("product", product.id, "Demo", "product_manager");
    const deck = await createDeckForTest(product.id, { sessionId: row.id });
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, session);
    await running(cli, session);
    await session.endByHand();
    const after = (await getDeckForTest(deck.id))!;
    expect(after.heldAt).toBeNull();
    expect(after.assemblyFailedReason).toMatch(/ended before/);
  });

  it("the user stepping in stamps the preparation joined and says so, once (AFK-448)", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const row = await createSession("product", product.id, "Demo", "product_manager");
    const deck = await createDeckForTest(product.id, { sessionId: row.id });
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, session);
    await running(cli, session);
    await livePresence.userJoined(row.id);
    await livePresence.userJoined(row.id);
    expect((await getDeckForTest(deck.id))!.joinedAt).not.toBeNull();
    expect((await listSessionEvents(row.id)).filter((e) => e.type === "demo_joined")).toHaveLength(1);
  });

  it("ending a joined assembly by hand settles it by its slides, unheld where nothing was answered (AFK-448)", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const row = await createSession("product", product.id, "Demo", "product_manager");
    const deck = await createDeckForTest(product.id, { sessionId: row.id });
    await addSlideForTest(deck.id, { kind: "journey", title: "x", line: "y" });
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, session);
    await running(cli, session);
    await livePresence.userJoined(row.id);
    await session.endByHand();
    const after = (await getDeckForTest(deck.id))!;
    expect(after.assemblyFailedAt).toBeNull();
    expect(after.assembledAt).not.toBeNull();
    expect(after.heldAt).toBeNull();
  });

  it("replaceIfLive still refuses a session that is mid-turn, ending nothing (AFK-380)", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "tech_lead", true);
    const row = await createSession("product", product.id, "Tech lead", "tech_lead");
    const cli = new ScriptedCli();
    const already = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, already);
    await running(cli, already);

    const result = await roleWakes.wakeRole(
      { altitude: "product", id: product.id },
      "tech_lead",
      { label: "Thing", task: TASK, attended: false, replaceIfLive: true },
    );
    expect(result).toMatchObject({ ok: false, reason: "already-live" });
    expect(spawned).toHaveLength(0);
    expect(already.status).toBe("running");
  });

  it("a publication's wake replaces an idle Security lead, never one mid-turn or one owing a taken finding (AFK-1627, AFK-1751)", async () => {
    const { wakePublish } = await import("@/lib/release-review-sweep");
    const wakeReview = (productId: string, _role: "security_lead") => wakePublish(productId);
    const liveLead = async (product: { id: string }) => {
      const row = await createSession("product", product.id, "Security lead", "security_lead");
      const cli = new ScriptedCli();
      const already = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
      live.set(row.id, already);
      await running(cli, already);
      return { row, cli, already };
    };
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "security_lead", true);

    // Mid-turn: refused, nothing ended, so the delivery's wake is owed.
    const busy = await liveLead(product);
    expect(await wakeReview(product.id, "security_lead")).toMatchObject({ ok: false, reason: "already-live" });
    expect(busy.already.status).toBe("running");

    // Idle, holding a finding it took and still owes a card for: refused too.
    busy.cli.push(resultMessage());
    expect(await until(() => busy.already.status === "idle")).toBe(true);
    await appendSessionEvent(busy.row.id, "finding_taken", { todo: "AFK-1", questions: ["a finding"] });
    expect(await wakeReview(product.id, "security_lead")).toMatchObject({ ok: false, reason: "already-live" });
    expect(busy.already.status).toBe("idle");

    // Idle with nothing owed: replaced by a fresh review.
    await appendSessionEvent(busy.row.id, "finding_discharged", { tool: "mcp__harness__add_todo" });
    const result = await wakeReview(product.id, "security_lead");
    expect(result.ok).toBe(true);
    expect(await until(() => busy.already.status === "ended")).toBe(true);
    expect(await payloads(busy.row.id, "session_ended")).toEqual([{ by: "replaced" }]);
  });

  it("does not refuse for a live session on the same product under a different job", async () => {
    const product = await createProduct(`A wake product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "tech_lead", true);
    await setProductRole(product.id, "ux_manager", true);
    const row = await createSession("product", product.id, "UX manager", "ux_manager");
    const cli = new ScriptedCli();
    const already = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, already);
    await running(cli, already);

    const result = await roleWakes.wakeRole(
      { altitude: "product", id: product.id },
      "tech_lead",
      { label: "Thing", task: TASK, attended: true },
    );
    expect(result.ok).toBe(true);
  });
});

/**
 * A sweep's reach to a role on a wholly held pool (AFK-3510): the work
 * review, the found-work offer and the park sweep's held questions each
 * reach again on their next tick, so a role that would only fail its start
 * is brought up by nobody, and what was to reach it stays due.
 */
describe("a sweep's reach to a role on a wholly held pool (AFK-3510)", () => {
  let n = 0;
  let spawned: ScriptedCli[];
  const realFactory = sessionManager.liveSession;

  beforeEach(() => {
    spawned = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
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

  /** A product whose pool is one subscription at its weekly limit, and the way to free it. */
  async function heldProduct() {
    const product = await createProduct(`A held product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const held = await createAccount(`Held ${Math.random()}`, `/tokens/held-${Math.random()}`);
    await recordLimitReading({ accountId: held.id, window: "seven_day", resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), utilization: 1 });
    await setPool({ kind: "product", id: product.id }, [{ accountId: held.id }]);
    const free = async () => {
      const account = await createAccount(`Free ${Math.random()}`, `/tokens/free-${Math.random()}`);
      await setPool({ kind: "product", id: product.id }, [{ accountId: held.id }, { accountId: account.id }]);
    };
    return { product, free };
  }

  const opsSessions = async (productId: string) => (await listSessionsFor("product", productId)).filter((s) => s.job === "ops_manager");

  /** A cold ops manager row (no handle, so never revived) whose two todos have all closed. */
  async function finishedGroup(productId: string) {
    const filer = await createSession("product", productId, "Ops", "ops_manager");
    await createDoc({ sessionId: filer.id, plan: true }, "The plan", "what it set out to do");
    for (const title of ["One", "Two"]) {
      const t = await createTodo(productId, title, { creator: "agent", sessionId: filer.id });
      await setTodoState(BY_PLATFORM, t.id, "closed");
    }
    await new Promise((r) => setTimeout(r, 2));
    return filer;
  }

  /** The review sweep, reaching only this suite's group: the store holds every other suite's leavings. */
  const reviewTick = (filerId: string) =>
    reviewFinishedWork({
      reviewWork: async (g, onNotStarted) => (g.sessionId === filerId ? await filerReach.reviewWork(g, onNotStarted) : true),
      notifyProductManager: () => {},
    });

  it("mints no session for a cold role's finished work on two ticks of the work review, and keeps the group due", async () => {
    const { product, free } = await heldProduct();
    const filer = await finishedGroup(product.id);
    for (let tick = 0; tick < 2; tick++) {
      await reviewTick(filer.id);
      expect((await listWorkToReview(HELD_FINDING_CLOSERS)).map((g) => g.sessionId)).toContain(filer.id);
    }
    expect(await opsSessions(product.id)).toHaveLength(1);
    expect(spawned).toHaveLength(0);

    // With one account free, the tick reaches the role as before: a fresh session of it, and the group stamped.
    await free();
    await reviewTick(filer.id);
    expect(await until(() => spawned.length === 1)).toBe(true);
    expect(await opsSessions(product.id)).toHaveLength(2);
    expect((await listWorkToReview(HELD_FINDING_CLOSERS)).map((g) => g.sessionId)).not.toContain(filer.id);
  });

  it("revives nothing for a warm role's finished work, and keeps the group due", async () => {
    const { product } = await heldProduct();
    const filer = await finishedGroup(product.id);
    // Warm: it left a handle, and its newest word is moments old.
    await setSessionCliId(filer.id, `cli-${filer.id}`);
    const notStarted: string[] = [];
    expect(await filerReach.reviewWork({ sessionId: filer.id }, (why) => { notStarted.push(why); })).toBe(true);
    expect(notStarted).toEqual([expect.stringMatching(/^every model account in its pool is held until /)]);
    expect(spawned).toHaveLength(0);
    expect(await opsSessions(product.id)).toHaveLength(1);
  });

  it("mints no session for a cold role's found-work offer on two ticks of the claim sweep, and keeps it untold", async () => {
    const { product, free } = await heldProduct();
    await setProductRole(product.id, "delivery_lead", true);
    const creator = await createSession("product", product.id, "Ops", "ops_manager");
    const epic = await createEpic({ productId: product.id, title: "The deliverable", creatorSessionId: creator.id });
    const elsewhere = await createTodo(product.id, "Where a Do was started", BY_HUMAN);
    const doSession = await createSession("todo", elsewhere.id, "Do", "do");
    const found = await createTodo(product.id, "a Do's loose end", { creator: "agent", sessionId: doSession.id });
    await setTodoEpic(BY_PLATFORM, found.id, epic.id);
    await offerFoundWorkNow();
    const tick = () =>
      sweepEpicClaims({ offer: async (claim, onNotStarted) => (claim.epicId === epic.id ? await filerReach.offerFoundWork(claim, onNotStarted) : true) });
    for (let i = 0; i < 2; i++) {
      await tick();
      expect((await getEpicClaim(epic.id))!.toldAt).toBeNull();
    }
    expect(await opsSessions(product.id)).toHaveLength(1);
    expect(spawned).toHaveLength(0);

    await free();
    await tick();
    expect(await until(() => spawned.length === 1)).toBe(true);
    expect(await opsSessions(product.id)).toHaveLength(2);
    expect((await getEpicClaim(epic.id))!.toldAt).not.toBeNull();
  });

  it("mints no session for a cold role's held questions on a park sweep tick, and keeps them held", async () => {
    const { product } = await heldProduct();
    await setProductRole(product.id, "ops_manager", true);
    const todo = await createTodo(product.id, "Something only ops can bring", BY_HUMAN);
    const asker = await createSession("todo", todo.id, "Do", "do");
    await holdQuestion({ productId: product.id, todoId: todo.id, sessionId: asker.id, question: "Will you bring it?", options: [{ label: "Yes" }, { label: "No" }], heldFor: "ops_manager" });
    for (let i = 1; i <= 2; i++) await heldAnswers.deliverHeld(Date.now() + i * HELD_RETRY_MS);
    expect(await opsSessions(product.id)).toEqual([]);
    expect(spawned).toHaveLength(0);
    expect((await heldQuestionsFor(todo.id)).map((q) => [q.heldFor, q.deliveredTo])).toEqual([["ops_manager", null]]);
  });
});
