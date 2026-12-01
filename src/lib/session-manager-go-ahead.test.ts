/**
 * afk's go-ahead check (AFK-10942): the batch that lifts a Do's plan hold
 * goes to it first, which answers as itself or passes the batch on to the
 * filer and the role rung as though it had not seen it; a check that can't
 * start or stalls leaves the batch to climb as today, with a line saying so.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { describe, expect, it, vi } from "vitest";
import { CHECK_NOTE } from "@/lib/ask-results";
import { GO_AHEAD_CHECK, type Origin } from "@/lib/grill";
import { reached, unreachable, type Reach } from "@/lib/route-policy";
import type { AskQuestionSpec } from "@/lib/question-types";
import { Transcript } from "@/lib/transcript";
import { createSession, listSessionEvents } from "@/lib/store/bound/sessions";
import { createProduct } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { heldAnswers } from "@/lib/held-answers";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { ScriptedCli, testSpec, doSeat, makeSession, drain, payloads, running, resultMessage, until } from "./session-manager-testing";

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

const CHECK: Origin = { sessionId: "check-1", ref: null, label: GO_AHEAD_CHECK, check: true };
const FILER: Origin = { sessionId: "filer-1", ref: "AFK-182", label: "AFK-182" };
const PLAN = { question: "Build the rung so?", kind: "verification", options: [{ label: "Yes, as planned", recommended: true }, { label: "Change it" }] };
const WORDS = { question: "Which words?", options: [{ label: "The plan's", recommended: true }, { label: "Others" }] };
const ASK = { questions: [PLAN, WORDS], remaining_estimate: 0 };

/** Who each rung reached, as the test says: a check, a filer, a role, or nobody. */
interface Rungs {
  goAhead?: () => Promise<Reach>;
  role?: Origin;
  classify?: (q: AskQuestionSpec) => string | null;
  lifts?: boolean;
  /** The todo the Do works, where the test reaches it as the hub does, by its todo. */
  todoId?: string;
}

/** A Do on afk whose route is wired as `routeHooks` wires it, each transport a stand-in that records what it was handed. */
async function aDo(cli: ScriptedCli, rungs: Rungs = {}) {
  const calls = { goAhead: [] as AskQuestionSpec[][], origin: [] as unknown[][], role: [] as unknown[][], classify: [] as string[] };
  const specFactory = async () =>
      ({
        ...testSpec(),
        route: doSeat(["tech_lead", "ops_manager", "security_lead"]),
        liftsPlanHold: async () => rungs.lifts ?? true,
        // A batch out past the route's bound is held for its holder (AFK-589): never for the check.
        holdWith: async () => "held",
        reach: {
          goAhead: async (qs: AskQuestionSpec[]) => {
            calls.goAhead.push(qs);
            return await (rungs.goAhead?.() ?? Promise.resolve(reached(CHECK)));
          },
          origin: async (...a: unknown[]) => {
            calls.origin.push(a);
            return reached(FILER);
          },
          role: async (...a: unknown[]) => {
            calls.role.push(a);
            return rungs.role ? reached(rungs.role) : unreachable();
          },
          classify: async (q: AskQuestionSpec) => {
            calls.classify.push(q.question);
            return (rungs.classify?.(q) ?? "product") as never;
          },
        },
      }) as ReturnType<typeof testSpec>;
  const made = rungs.todoId ? await onTodo(cli, rungs.todoId, specFactory) : await makeSession(cli, { specFactory });
  await running(cli, made.session);
  return { ...made, calls };
}

/** A Do's live session on a todo, registered as live as the manager registers one. */
async function onTodo(cli: ScriptedCli, todoId: string, specFactory: () => Promise<ReturnType<typeof testSpec>>) {
  const record = await createSession("todo", todoId, "a Do", "do");
  const session = new LiveSession(record.id, specFactory, { query: cli.fn });
  liveSessions.set(session);
  return { id: record.id, session };
}

/** The transcript's lines and answer rows for a session, as its panel folds them. */
async function folded(id: string) {
  const t = new Transcript();
  for (const e of await listSessionEvents(id)) t.apply(e);
  return t.items;
}

describe("the batch that lifts a Do's plan hold", () => {
  // Criterion 1: it goes to the check, before the filer.
  it("goes to the go-ahead check first, and the open question says the check is answering", async () => {
    const { session, calls } = await aDo(new ScriptedCli());
    void session.askQuestions(ASK as never);
    await drain();
    expect(calls.goAhead.map((qs) => qs.map((q) => q.question))).toEqual([[PLAN.question, WORDS.question]]);
    expect(calls.origin).toEqual([]);
    expect(session.routedTo).toBe("check-1");
    expect(session.grillState).toMatchObject({ routedTo: GO_AHEAD_CHECK, routedCheck: true });
  });

  it("goes to the filer as today when an earlier batch already lifted the hold", async () => {
    const { session, calls } = await aDo(new ScriptedCli(), { lifts: false });
    void session.askQuestions(ASK as never);
    await drain();
    expect(calls.goAhead).toEqual([]);
    expect(session.routedTo).toBe("filer-1");
  });

  // Criterion 2: every unmarked question is classified first, and one a role owns keeps the batch from the check.
  it("classifies every unmarked question first, and keeps a batch with one classified security from the check", async () => {
    const { session, calls } = await aDo(new ScriptedCli(), { classify: (q) => (q.question === WORDS.question ? "security" : "product") });
    void session.askQuestions({ questions: [{ ...PLAN, kind: undefined }, WORDS], remaining_estimate: 0 } as never);
    await drain();
    expect(calls.classify).toEqual([PLAN.question, WORDS.question]);
    expect(calls.goAhead).toEqual([]);
    expect(session.routedTo).toBe("filer-1");
  });

  // Criteria 3 and 7: the check's answer is its own, with its note, and a person can override it from its row.
  it("takes the check's answer as the check's own, with its note, and lets a person override it", async () => {
    const { id, session } = await aDo(new ScriptedCli());
    const call = session.askQuestions(ASK as never);
    await drain();
    await session.answerFromOrigin({ sessionId: "check-1", ref: null, label: GO_AHEAD_CHECK }, [
      { question: PLAN.question, labels: ["Yes, as planned"], why: "Build as planned: the criteria and the plan decide it" },
      { question: WORDS.question, labels: ["The plan's"], why: "Build as planned: the plan's Words give them" },
    ]);
    // The call returns at the first answer, as an origin's does, the rest already answered for its refill.
    const result = JSON.parse(await call);
    expect(result.answers.map((a: { answeredBy: string; check?: boolean }) => [a.answeredBy, a.check])).toEqual([[GO_AHEAD_CHECK, true]]);
    expect(result.note).toContain(CHECK_NOTE);
    expect(result.note).not.toContain("came from the session that filed this todo");
    expect((await payloads(id, "origin_answered")).map((p) => p.check)).toEqual([true, true]);
    const rows = (await folded(id)).filter((i) => i.kind === "origin_answer");
    expect(rows.map((r) => (r as { check?: boolean }).check)).toEqual([true, true]);
    expect(await session.overrideOriginAnswer(PLAN.question, ["Change it"])).toBe(true);
    await drain();
    const told = (await listSessionEvents(id)).find((e) => e.type === "answer_overridden");
    expect(JSON.stringify(told)).toContain(`The user overrode an answer ${GO_AHEAD_CHECK} gave you`);
  });

  // Criterion 3: a pass-on reaches the filer, then the role, as though the check had not seen it, with its reading.
  it("passes the batch on to the filer with the check's reading, spending no hop", async () => {
    const { id, session, calls } = await aDo(new ScriptedCli());
    void session.askQuestions(ASK as never);
    await drain();
    expect(await session.passOnFromCheck({ reading: "The plan leaves the store's shape open: the filer's call" })).toEqual([PLAN.question, WORDS.question]);
    await drain();
    expect(calls.origin).toEqual([[[PLAN, WORDS], { reading: "The plan leaves the store's shape open: the filer's call" }]]);
    expect(session.routedTo).toBe("filer-1");
    expect(session.grillState?.sentOn).toEqual({ by: "The go-ahead check", why: "The plan leaves the store's shape open: the filer's call" });
    const lines = (await folded(id)).filter((i) => i.kind === "info").map((i) => (i as { text: string }).text);
    expect(lines).toContain("The go-ahead check sent 2 questions on to AFK-182 · The plan leaves the store's shape open: the filer's call");
    // The filer forwarding it still gets the role rung's look: the pass-on spent no hop.
    await session.forwardRouted("not mine to settle");
    await drain();
    expect(calls.role.length).toBe(1);
  });

  // Criterion 6: a check that stops without settling passes the batch on, saying so and naming where it went.
  it("passes the batch on when the check stops without settling it, saying so", async () => {
    const { id, session, calls } = await aDo(new ScriptedCli());
    void session.askQuestions(ASK as never);
    await drain();
    await session.forwardRouted("it stopped without settling it", true);
    await drain();
    expect(calls.origin).toEqual([[[PLAN, WORDS], { stalled: true }]]);
    const lines = (await folded(id)).filter((i) => i.kind === "info").map((i) => (i as { text: string }).text);
    expect(lines).toContain("The go-ahead check stopped without answering, so 2 questions went on to AFK-182");
  });

  it("passes the batch on when it sits with the check past the route's bound, never holding it", async () => {
    const { session, calls } = await aDo(new ScriptedCli());
    void session.askQuestions(ASK as never);
    await drain();
    expect(await session.parkStaleRoute("check-1", Date.now() + 60 * 60_000)).toBe(true);
    await drain();
    expect(calls.origin).toEqual([[[PLAN, WORDS], { stalled: true }]]);
    expect(session.routedTo).toBe("filer-1");
  });

  it("sends the batch to the filer when the check can't start, and a line says so", async () => {
    const { id, session, calls } = await aDo(new ScriptedCli(), { goAhead: async () => unreachable() });
    void session.askQuestions(ASK as never);
    await drain();
    expect(calls.goAhead.length).toBe(1);
    expect(session.routedTo).toBe("filer-1");
    const lines = (await folded(id)).filter((i) => i.kind === "info").map((i) => (i as { text: string }).text);
    expect(lines).toContain("The go-ahead check couldn't start, so 2 questions went to AFK-182");
  });
});

// Criterion 5: the CLI holds only the built-ins its list names, and no MCP server but its own.
describe("a session spawned with only some tools", () => {
  it("hands its CLI the built-ins its list names and no other MCP server", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli, {
      specFactory: async () => ({ ...testSpec(), onlyTools: ["Read", "Grep", "Glob", "mcp__harness__read_todo"] }) as ReturnType<typeof testSpec>,
    });
    await running(cli, session);
    expect(cli.options).toMatchObject({ tools: ["Read", "Grep", "Glob"], strictMcpConfig: true });
  });
});

// Criterion 3: the check's pass_on, as the hub serves it, finds the live Do whose batch is out with the check.
describe("the go-ahead check's pass_on, served by the hub", () => {
  async function aTodo() {
    const product = await createProduct(`Go-ahead pass-on ${Math.random().toString(36).slice(2, 8)}`, { clientId: PERSONAL_CLIENT_ID });
    return await createTodo(product.id, "Build the rung", BY_HUMAN);
  }

  it("passes the Do's batch on to the filer with its reading, and tells the check to end its turn", async () => {
    const todo = await aTodo();
    const { id, calls } = await aDo(new ScriptedCli(), { todoId: todo.id });
    try {
      void liveSessions.get(id)!.askQuestions(ASK as never);
      await drain();
      const answer = JSON.parse(await heldAnswers.passOnFromCheck("check-1", todo.ref, "the filer's call"));
      await drain();
      expect(answer).toEqual({
        passedOn: [PLAN.question, WORDS.question],
        note: "Passed on with your reading to whoever would have had the batch without you. That is the whole of your work: end your turn now.",
      });
      expect(calls.origin).toEqual([[[PLAN, WORDS], { reading: "the filer's call" }]]);
      const lines = (await folded(id)).filter((i) => i.kind === "info").map((i) => (i as { text: string }).text);
      expect(lines).toContain("The go-ahead check sent 2 questions on to AFK-182 · the filer's call");
    } finally {
      liveSessions.live.delete(id);
    }
  });

  it("refuses a check with nothing of the todo's out with it", async () => {
    const todo = await aTodo();
    const { id } = await aDo(new ScriptedCli(), { todoId: todo.id });
    try {
      void liveSessions.get(id)!.askQuestions(ASK as never);
      await drain();
      await expect(heldAnswers.passOnFromCheck("check-2", todo.ref, "not mine")).rejects.toThrow(
        `nothing from ${todo.ref} is out with you: the user answered first, or its Do session has ended`,
      );
    } finally {
      liveSessions.live.delete(id);
    }
  });
});

// Criterion 6: the check ends at its turn's end, which passes on what it left out with it.
describe("a go-ahead check's turn end", () => {
  async function turnEnds(job?: "go_ahead") {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli, { job });
    await running(cli, session);
    cli.push(resultMessage());
    await until(() => session.status !== "running");
    await until(async () => (await payloads(id, "session_ended")).length > 0, 500);
    return await payloads(id, "session_ended");
  }

  it("ends the check, marked as a check's end", async () => {
    expect(await turnEnds("go_ahead")).toEqual([{ by: "finished", checked: true }]);
  });

  it("leaves an exploration, another product job, as it was", async () => {
    expect(await turnEnds()).toEqual([]);
  });
});
