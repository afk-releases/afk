/**
 * What a Do's pod took with it as it went (AFK-9958): an answer given live
 * whose call never got its result back to the CLI, and answers and saved
 * words told by message that no turn read. The revived Do gets the first
 * back from the call it asks again, and hears the rest again at its start.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334, AFK-5221). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerDelivery } from "@/lib/answer-delivery";
import { heldAnswers } from "@/lib/held-answers";
import { LiveSession } from "@/lib/live-session";
import { sessionManager } from "@/lib/session-manager";
import { sessionRevives } from "@/lib/session-revives";
import { sessionStarts } from "@/lib/session-starts";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { answerDeferredQuestion, deferQuestion, getDeferredQuestion, untoldDeferredAnswersFor } from "@/lib/store/bound/deferred-questions";
import { saveDoMessage, untoldDoMessagesFor } from "@/lib/store/bound/do-messages";
import { createProduct, setProductRole, setTodoOnActivity, setTodoWait } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, listSessionsFor, setSessionCliId, setSessionStatus } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { CUT_OFF_CALL } from "@/lib/wakes";
import { ScriptedCli, testSpec, doRouteOf, drain, initMessage, until, payloads, requestBegins, running } from "./session-manager-testing";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));
vi.mock("./rest-verdict", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rest-verdict")>()),
  SETTLE_MS: 20,
  classifyRest: vi.fn(async () => null),
  classifyPeerTurn: vi.fn(async () => null),
}));

describe("what a Do's pod took with it as it went (AFK-9958)", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const QUESTION = {
    question: "Columns or stacks?",
    header: "Layout",
    kind: "ux",
    options: [{ label: "Columns", recommended: true }, { label: "Stacks" }],
  };
  const ASK = { questions: [QUESTION], remaining_estimate: 0 };
  const ANSWER = [{ question: QUESTION.question, labels: ["Columns"], why: "columns compare better" }];
  const USE = "toolu_cut_off";
  let n = 0;
  const doSpec = async (id: string, todo: { id: string; productId: string; creatorSessionId: string | null }) => ({
    ...testSpec(),
    ...(await doRouteOf(id, todo)),
  });
  let doOf: { askerId: string; todo: { id: string; productId: string; creatorSessionId: string | null } } | null;
  /** The CLIs of each revived life, in order. */
  let clis: ScriptedCli[] = [];
  /** Every CLI started, by its session. */
  const clisOf = new Map<string, ScriptedCli>();
  const realFactory = sessionManager.liveSession;

  beforeEach(() => {
    doOf = null;
    clis = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      if (doOf?.askerId === id) clis.push(cli);
      clisOf.set(id, cli);
      return new LiveSession(
        id,
        async () => (doOf?.askerId === id ? await doSpec(id, doOf.todo) : testSpec()),
        {
          query: (params) => {
            const q = cli.fn(params);
            cli.push(initMessage(`cli-${id}`));
            return q;
          },
        },
      );
    };
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
  });

  /** The UX manager on and live, and a Do on a todo nobody filed, its batch out with the UX manager through the CLI's call `USE`. */
  async function outWithTheRole() {
    const product = await createProduct(`A product whose Do's pod goes ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ux_manager", true);
    const uxRow = await createSession("product", product.id, "A role", "ux_manager");
    await setSessionCliId(uxRow.id, `cli-${uxRow.id}`);
    const uxCli = new ScriptedCli();
    const holder = new LiveSession(uxRow.id, async () => testSpec(), { query: uxCli.fn });
    live.set(uxRow.id, holder);
    await running(uxCli, holder);
    const todo = await createTodo(product.id, "Asked of a role", BY_HUMAN);
    const askerRow = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(askerRow.id, `cli-${askerRow.id}`);
    doOf = { askerId: askerRow.id, todo };
    const cli = new ScriptedCli();
    const before = new LiveSession(askerRow.id, async () => await doSpec(askerRow.id, todo), { query: cli.fn });
    live.set(askerRow.id, before);
    await running(cli, before);
    // The CLI's own call, as the runner hands its message up.
    await appendSessionEvent(askerRow.id, "sdk", {
      type: "assistant",
      parent_tool_use_id: null,
      message: { content: [{ type: "tool_use", id: USE, name: "mcp__harness__ask_questions", input: ASK }] },
    });
    const call = before.askQuestions(ASK as never);
    await drain();
    expect(await until(() => before.routedTo === uxRow.id)).toBe(true);
    return { uxRow, todo, askerRow, before, call, cli };
  }

  /** What the CLI wrote back for the call `USE`, where its result reached it. */
  async function resultReached(askerId: string, isError: boolean) {
    await appendSessionEvent(askerId, "sdk", {
      type: "user",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: USE, is_error: isError, content: isError ? "[Request interrupted by user for tool use]" : "{}" }] },
    });
  }

  /** The Do's runner lost: dead here until it is revived. */
  async function lost(before: LiveSession, askerId: string) {
    (before as unknown as { status: string }).status = "error";
    await setSessionStatus(askerId, "running");
  }

  async function revived(askerId: string, before: LiveSession): Promise<LiveSession> {
    expect(await sessionRevives.reviveLost(askerId, "mid_turn")).toBe(true);
    const after = live.get(askerId)!;
    expect(after).not.toBe(before);
    expect(await until(() => after.status === "running")).toBe(true);
    return after;
  }

  it("returns an answer that landed after the Do's pod was told to stop, routing nothing", async () => {
    const world = await outWithTheRole();
    // Its cell says the pod went; its runner is not yet heard lost, so the Do still reads live.
    await appendSessionEvent(world.askerRow.id, "pod_ended", { reason: "preempted", at: new Date().toISOString(), limitBytes: null });
    expect(JSON.parse(await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER)).answered).toEqual([QUESTION.question]);
    // The call settled here, its result going to a CLI that had gone.
    expect(await world.call).toContain("Columns");
    await lost(world.before, world.askerRow.id);

    const after = await revived(world.askerRow.id, world.before);
    const answered = await after.askQuestions(ASK as never);
    expect(answered).toContain("Columns");
    expect(answered).toContain("columns compare better");
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(1);
    expect(after.routedTo).toBeNull();
    expect(await payloads(world.askerRow.id, "settled_answers_returned")).toMatchObject([{ originSessionId: world.uxRow.id, questions: [QUESTION.question] }]);
  });

  it("returns a live answer whose call the CLI got back only as an interrupted result, once", async () => {
    const world = await outWithTheRole();
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    await world.call;
    // The runner interrupted the CLI as its pod went, so the call's result is the interruption's.
    await resultReached(world.askerRow.id, true);
    await lost(world.before, world.askerRow.id);

    const after = await revived(world.askerRow.id, world.before);
    expect(await after.askQuestions(ASK as never)).toContain("Columns");
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(1);
    // Returned in this life, it is spent: asked again now, the role hears it afresh.
    const again = after.askQuestions(ASK as never);
    await drain();
    expect(await until(() => after.routedTo === world.uxRow.id)).toBe(true);
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(2);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, [{ question: QUESTION.question, labels: ["Stacks"], why: "asked afresh" }]);
    expect(await again).toContain("Stacks");
  });

  it("routes afresh where the live answer's call got its result back to the CLI", async () => {
    const world = await outWithTheRole();
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    await world.call;
    await resultReached(world.askerRow.id, false);
    // With the result in hand, the CLI began its next request (AFK-9860).
    await requestBegins(world.cli, world.askerRow.id);
    await lost(world.before, world.askerRow.id);

    const after = await revived(world.askerRow.id, world.before);
    void after.askQuestions(ASK as never);
    await drain();
    expect(await until(() => after.routedTo === world.uxRow.id)).toBe(true);
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(2);
    expect(await payloads(world.askerRow.id, "settled_answers_returned")).toEqual([]);
  });

  // Written before AFK-9958, an answer records no picks, so it reads as returned.
  it("routes afresh where the live answer was written with no labels", async () => {
    const world = await outWithTheRole();
    await lost(world.before, world.askerRow.id);
    await appendSessionEvent(world.askerRow.id, "origin_answered", {
      origin: "a role",
      originSessionId: world.uxRow.id,
      question: QUESTION,
      answer: "Columns",
      why: "columns compare better",
    });

    const after = await revived(world.askerRow.id, world.before);
    void after.askQuestions(ASK as never);
    await drain();
    expect(await until(() => after.routedTo === world.uxRow.id)).toBe(true);
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(2);
  });

  /** The sitting's answer to a question the Do stored, told to it by message while it runs. */
  async function sittingAnswerTold(world: Awaited<ReturnType<typeof outWithTheRole>>) {
    const q = await deferQuestion({ productId: world.todo.productId, todoId: world.todo.id, sessionId: world.askerRow.id, question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] });
    await answerDeferredQuestion(q.id, ["Yes"], null);
    expect(await answerDelivery.deliverSittingAnswers(world.todo.id)).toBe(true);
    expect(await until(() => world.cli.prompts.some((p) => p.includes("Ship it?")))).toBe(true);
    expect(await untoldDeferredAnswersFor(world.todo.id)).toEqual([]);
    return q;
  }

  /** The CLI began a request with the sitting's answer in hand (AFK-9860), and the store marked it heard. */
  async function heardBy(world: Awaited<ReturnType<typeof outWithTheRole>>, id: string) {
    await requestBegins(world.cli, world.askerRow.id, "Ship it?");
    expect((await getDeferredQuestion(id))?.heardAt).toBeTruthy();
  }

  const heardIn = (cli: ScriptedCli | undefined, words: string) => (cli?.prompts ?? []).filter((p) => p.includes(words)).length;

  it("tells an answer told by message again at the revive, where the pod went before a turn read it", async () => {
    const world = await outWithTheRole();
    await sittingAnswerTold(world);
    await lost(world.before, world.askerRow.id);

    await revived(world.askerRow.id, world.before);
    expect(await until(() => heardIn(clis.at(-1), "Ship it?") === 1)).toBe(true);
    expect(await untoldDeferredAnswersFor(world.todo.id)).toEqual([]);
  });

  it("tells nothing again where a turn began after the answer was told", async () => {
    const world = await outWithTheRole();
    const q = await sittingAnswerTold(world);
    // The CLI began a request with it.
    await heardBy(world, q.id);
    await lost(world.before, world.askerRow.id);

    await revived(world.askerRow.id, world.before);
    expect(await until(() => (clis.at(-1)?.prompts.length ?? 0) > 0)).toBe(true);
    await drain();
    expect(heardIn(clis.at(-1), "Ship it?")).toBe(0);
  });

  it("tells saved words again at the next revive, where the pod went again before a turn read them", async () => {
    const world = await outWithTheRole();
    await lost(world.before, world.askerRow.id);
    await saveDoMessage(world.todo.id, null, "Plan: files a and b.", { type: "peer_message_revived", payload: { from: "afk/do/AFK-1" } });

    // Told at the revive, and the new pod goes too before its first turn.
    const first = await revived(world.askerRow.id, world.before);
    expect(await until(() => heardIn(clis.at(-1), "Plan: files a and b.") === 1)).toBe(true);
    expect(await untoldDoMessagesFor(world.todo.id)).toEqual([]);
    await lost(first, world.askerRow.id);

    await revived(world.askerRow.id, first);
    expect(clis).toHaveLength(2);
    expect(await until(() => heardIn(clis[1], "Plan: files a and b.") === 1)).toBe(true);
    expect(await untoldDoMessagesFor(world.todo.id)).toEqual([]);
  });

  // What a revived Do is told of a re-ask says no more than the tests above drive.
  it("tells a revived Do that a re-ask gets back only what never reached it, and that told words come again", () => {
    expect(CUT_OFF_CALL).toContain("A question asked again in the same words gets back what a role, or the session that filed your todo, already answered of it that never reached you; anything else is asked afresh.");
    expect(CUT_OFF_CALL).toContain("As a Do, answers and words saved for you that the lost session was told and never read come again with this start.");
    expect(CUT_OFF_CALL).not.toContain("meets the answer kept for it");
  });

  /** The Do lost after it was told the sitting's answer, and gone from this server: no revive of its loss under way. */
  async function goneUnheard(world: Awaited<ReturnType<typeof outWithTheRole>>, heard = false) {
    const q = await sittingAnswerTold(world);
    if (heard) await heardBy(world, q.id);
    live.delete(world.askerRow.id);
    await setSessionStatus(world.askerRow.id, "ended");
  }

  it("tells an answer its lost Do never read to the Do a fresh Start puts in its place", async () => {
    const world = await outWithTheRole();
    await goneUnheard(world);

    await sessionStarts.startTodoSession(world.todo.id, undefined, "do");
    const fresh = (await listSessionsFor("todo", world.todo.id)).filter((s) => s.mode === "do").at(-1)!;
    expect(fresh.id).not.toBe(world.askerRow.id);
    expect(await until(() => heardIn(clisOf.get(fresh.id), "Ship it?") === 1)).toBe(true);
    expect(await untoldDeferredAnswersFor(world.todo.id)).toEqual([]);
  });

  it("tells the fresh Start's Do nothing again where a turn began after the answer was told", async () => {
    const world = await outWithTheRole();
    await goneUnheard(world, true);

    await sessionStarts.startTodoSession(world.todo.id, undefined, "do");
    const fresh = (await listSessionsFor("todo", world.todo.id)).filter((s) => s.mode === "do").at(-1)!;
    expect(await until(() => (clisOf.get(fresh.id)?.prompts.length ?? 0) > 0)).toBe(true);
    await drain();
    expect(heardIn(clisOf.get(fresh.id), "Ship it?")).toBe(0);
  });

  it("tells an answer its lost Do never read when Start revives the parked Do", async () => {
    const world = await outWithTheRole();
    await goneUnheard(world);
    // Parked on Activity, so Start revives it through its reach rather than starting another.
    await setTodoOnActivity(BY_PLATFORM, world.todo.id, true);
    await setTodoWait(BY_PLATFORM, world.todo.id, { on: { kind: "needs" }, why: "its needs" });

    const back = await sessionStarts.startTodoSession(world.todo.id, undefined, "do");
    expect(back.id).toBe(world.askerRow.id);
    expect(await until(() => heardIn(clis.at(-1), "Ship it?") === 1)).toBe(true);
    expect(await untoldDeferredAnswersFor(world.todo.id)).toEqual([]);
  });

  it("tells an answer its lost Do never read when a person's message revives it", async () => {
    const world = await outWithTheRole();
    await goneUnheard(world);

    await sessionRevives.resume(world.askerRow.id, { text: "Carry on.", speaker: null });
    expect(await until(() => heardIn(clis.at(-1), "Ship it?") === 1)).toBe(true);
    expect(await until(() => heardIn(clis.at(-1), "Carry on.") === 1)).toBe(true);
    expect(await untoldDeferredAnswersFor(world.todo.id)).toEqual([]);
  });
});
