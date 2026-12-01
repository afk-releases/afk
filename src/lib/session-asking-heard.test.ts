/**
 * Whether a Do heard an answer, read from the one record of it (AFK-9860):
 * each case a Verify round found on the chain (AFK-7438, AFK-7496, AFK-7558's
 * three), through a real re-ask, with what the record holds at each step. A
 * request the told session's runner begins after the tell marks it heard; a
 * loss before one puts it back, and the call asked again gets it.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334, AFK-5221). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heldAnswers } from "@/lib/held-answers";
import { LiveSession } from "@/lib/live-session";
import { ROUTE_PARK_MS } from "@/lib/session-cards";
import { sessionManager } from "@/lib/session-manager";
import { sessionRevives } from "@/lib/session-revives";
import { sessionStarts } from "@/lib/session-starts";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { connection } from "@/lib/store/bound/connection";
import { heldQuestionsFor, heldSettledOfSession } from "@/lib/store/bound/deferred-questions";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, setSessionCliId, setSessionStatus } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { withCallId } from "@/lib/call-id";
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

describe("whether a Do heard an answer, read from one record (AFK-9860)", () => {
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
  let n = 0;
  const doSpec = async (id: string, todo: { id: string; productId: string; creatorSessionId: string | null }) => ({
    ...testSpec(),
    ...(await doRouteOf(id, todo)),
    holdWith: async (qs: Parameters<typeof heldAnswers.holdWith>[2], holderId: string, images: Parameters<typeof heldAnswers.holdWith>[4]) =>
      await heldAnswers.holdWith(id, todo.id, qs, holderId, images),
    parkOnHeld: async () => await heldAnswers.parkOnHeld(id, todo.id),
  });
  let doOf: { askerId: string; todo: { id: string; productId: string; creatorSessionId: string | null } } | null;
  const realFactory = sessionManager.liveSession;
  /** The CLI each session the factory made last started, by its session. */
  const clisOf = new Map<string, ScriptedCli>();

  beforeEach(() => {
    doOf = null;
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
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

  /** The UX manager on and live, and a Do on a todo nobody filed, its batch out with the UX manager. */
  async function outWithTheRole(callId: string | null = null, ask: unknown = ASK) {
    const product = await createProduct(`A product whose Do is heard ${++n}`, { clientId: PERSONAL_CLIENT_ID });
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
    // Asked as the CLI asks it, naming its own id of the call where one is given (AFK-10649).
    const call = withCallId(callId, () => before.askQuestions(ask as never));
    await drain();
    expect(await until(() => before.routedTo === uxRow.id)).toBe(true);
    return { uxRow, todo, askerRow, before, cli, call };
  }

  /** The Do's pod is taken: its runner lost, the session dead here until it is revived. */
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

  /** The bound run on what the live Do has out: held for the role. */
  async function heldWhileLive(world: Awaited<ReturnType<typeof outWithTheRole>>) {
    expect(await world.before.parkStaleRoute(world.uxRow.id, Date.now() + ROUTE_PARK_MS)).toBe(true);
    expect(JSON.parse(await world.call).held).toEqual([QUESTION.question]);
    expect((await heldQuestionsFor(world.todo.id)).map((q) => q.deliveredTo)).toEqual([world.uxRow.id]);
  }

  /** The asker's tells into its calls, oldest first: whether each was heard, and whether lost. */
  async function callTells(askerId: string) {
    return (await connection.db
      .prepare("SELECT heard_at IS NOT NULL AS heard, lost_at IS NOT NULL AS lost FROM call_tells WHERE session_id = ? ORDER BY seq")
      .all(askerId)) as { heard: boolean; lost: boolean }[];
  }

  /** Asked again, routed afresh to the role: the Do had heard what it had. */
  async function routesAfresh(after: LiveSession, world: Awaited<ReturnType<typeof outWithTheRole>>, routed: number) {
    void after.askQuestions(ASK as never);
    await drain();
    expect(await until(() => after.routedTo === world.uxRow.id)).toBe(true);
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(routed);
  }

  // AFK-7438, round 1: a kept answer applied by the re-ask reaches the Do only through that call.
  it("returns a kept answer again where the runner went before a request read its call, and not once one did", async () => {
    const world = await outWithTheRole();
    await lost(world.before, world.askerRow.id);
    expect(JSON.parse(await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER)).kept).toContain("kept");

    const first = await revived(world.askerRow.id, world.before);
    expect(await first.askQuestions(ASK as never)).toContain("Columns");
    expect(await callTells(world.askerRow.id)).toEqual([{ heard: false, lost: false }]);
    // Lost again before the CLI began a request with the call's result.
    await lost(first, world.askerRow.id);
    const second = await revived(world.askerRow.id, first);
    expect(await callTells(world.askerRow.id)).toMatchObject([{ heard: false, lost: true }]);
    expect(await second.askQuestions(ASK as never)).toContain("Columns");
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(1);

    await requestBegins(clisOf.get(world.askerRow.id)!, world.askerRow.id);
    expect((await callTells(world.askerRow.id)).at(-1)).toEqual({ heard: true, lost: false });
    await routesAfresh(second, world, 2);
  });

  // AFK-7496, round 1: the away path on a route stored before headers.
  it("records the tell of an answer kept on a route stored before headers, applied by the re-ask", async () => {
    const world = await outWithTheRole();
    const OLD = { ...QUESTION, question: "Tabs or a list?", header: undefined, options: [{ label: "Tabs", recommended: true }, { label: "A list" }] };
    await lost(world.before, world.askerRow.id);
    await appendSessionEvent(world.uxRow.id, "questions_routed", { todo: world.todo.ref, questions: [OLD.question] });
    expect(JSON.parse(await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, [{ question: OLD.question, labels: ["Tabs"], why: "fewer taps" }])).kept).toContain("kept");

    const after = await revived(world.askerRow.id, world.before);
    expect(await after.askQuestions({ questions: [OLD], remaining_estimate: 0 } as never)).toContain("Tabs");
    expect(await callTells(world.askerRow.id)).toEqual([{ heard: false, lost: false }]);
  });

  // AFK-7558, round 1: a held row never spent.
  it("spends a held row once its call returned it, by that call's tell, before any request", async () => {
    const world = await outWithTheRole();
    await heldWhileLive(world);
    await lost(world.before, world.askerRow.id);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);

    const after = await revived(world.askerRow.id, world.before);
    expect(await after.askQuestions(ASK as never)).toContain("Columns");
    const [row] = await heldSettledOfSession(world.askerRow.id);
    expect(row).toMatchObject({ toldTo: world.askerRow.id, heardAt: null });
    expect(await callTells(world.askerRow.id)).toEqual([{ heard: false, lost: false }]);
    await routesAfresh(after, world, 2);
  });

  // AFK-7558, round 2: a held row told by message.
  it("puts back a held answer told by message to a runner lost before a request, and the re-ask returns it", async () => {
    const world = await outWithTheRole();
    await heldWhileLive(world);
    await lost(world.before, world.askerRow.id);
    const first = await revived(world.askerRow.id, world.before);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    expect(await until(() => (clisOf.get(world.askerRow.id)?.prompts ?? []).some((p) => p.includes(ANSWER[0].why)))).toBe(true);
    expect(await heldSettledOfSession(world.askerRow.id)).toMatchObject([{ toldTo: world.askerRow.id, heardAt: null }]);

    await lost(first, world.askerRow.id);
    const second = await revived(world.askerRow.id, first);
    expect(await heldSettledOfSession(world.askerRow.id)).toMatchObject([{ toldAt: null, heardAt: null }]);
    expect(await second.askQuestions(ASK as never)).toContain("Columns");
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(1);
  });

  it("routes afresh once a request began after a held answer was told by message", async () => {
    const world = await outWithTheRole();
    await heldWhileLive(world);
    await lost(world.before, world.askerRow.id);
    const after = await revived(world.askerRow.id, world.before);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    await requestBegins(clisOf.get(world.askerRow.id)!, world.askerRow.id, ANSWER[0].why);
    expect((await heldSettledOfSession(world.askerRow.id))[0].heardAt).not.toBeNull();
    // Heard: the next loss puts nothing back.
    await lost(after, world.askerRow.id);
    const second = await revived(world.askerRow.id, after);
    expect((await heldSettledOfSession(world.askerRow.id))[0].toldAt).not.toBeNull();
    await routesAfresh(second, world, 2);
  });

  // The windows stored times still misread (AFK-10649 decides them in the runner's own order).
  it("leaves unheard an answer told after the request was stored, which a loss then puts back", async () => {
    const world = await outWithTheRole();
    await heldWhileLive(world);
    await lost(world.before, world.askerRow.id);
    const first = await revived(world.askerRow.id, world.before);
    // The request began, and was stored, before the answer was told.
    await requestBegins(clisOf.get(world.askerRow.id)!, world.askerRow.id);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    expect(await until(async () => (await heldSettledOfSession(world.askerRow.id)).every((r) => r.toldAt !== null))).toBe(true);
    expect((await heldSettledOfSession(world.askerRow.id))[0].heardAt).toBeNull();

    await lost(first, world.askerRow.id);
    const second = await revived(world.askerRow.id, first);
    expect(await second.askQuestions(ASK as never)).toContain("Columns");
  });

  // AFK-7558, round 3: a runner the server adopted idle.
  it("hears through an adopted runner's own request, and puts back what it was told where it went before one", async () => {
    const world = await outWithTheRole();
    await heldWhileLive(world);
    await lost(world.before, world.askerRow.id);
    const cli = new ScriptedCli();
    let q: Record<string, unknown> | null = null;
    const link = new Proxy({} as Record<string, unknown>, {
      get(target, key) {
        if (key in target) return target[key as string];
        if (key === "bind" || key === "close") return () => {};
        if (key === "forward") return (prompt: unknown) => { q = cli.fn({ prompt, options: {} } as never) as unknown as Record<string, unknown>; };
        const value = q?.[key as string];
        return typeof value === "function" ? value.bind(q) : value;
      },
    });
    expect(await sessionStarts.adopt(world.askerRow.id, link as never, false)).toBe(true);
    const adopted = live.get(world.askerRow.id)!;
    expect(await until(() => adopted.status === "idle")).toBe(true);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    expect(await until(() => cli.prompts.some((p) => p.includes(ANSWER[0].why)))).toBe(true);
    expect((await heldSettledOfSession(world.askerRow.id))[0]).toMatchObject({ toldTo: world.askerRow.id, heardAt: null });

    // Adopted, and lost before its first request.
    await lost(adopted, world.askerRow.id);
    const after = await revived(world.askerRow.id, adopted);
    expect(await after.askQuestions(ASK as never)).toContain("Columns");
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(1);
  });

  // Rule 2.4: a row the release before told names no session, and is read by when the Do last began a turn.
  it("reads a held row the release before told by the Do's last turn, routing afresh where told before it", async () => {
    const world = await outWithTheRole();
    await heldWhileLive(world);
    await lost(world.before, world.askerRow.id);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    const [row] = await heldSettledOfSession(world.askerRow.id);
    // Told, as the release before wrote it, an hour ago; the Do's last turn began since.
    await connection.db.prepare("UPDATE deferred_questions SET told_at = statement_timestamp() - interval '1 hour', told_to = NULL WHERE id = ?").run(row.id);

    const after = await revived(world.askerRow.id, world.before);
    expect((await heldSettledOfSession(world.askerRow.id))[0].toldAt).not.toBeNull();
    await routesAfresh(after, world, 2);
  });

  it("returns a held row the release before told after the Do last began a turn", async () => {
    const world = await outWithTheRole();
    await heldWhileLive(world);
    await lost(world.before, world.askerRow.id);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    const [row] = await heldSettledOfSession(world.askerRow.id);
    // Told as the release before wrote it, after the lost life's last request.
    await appendSessionEvent(world.askerRow.id, "sdk", { type: "system", subtype: "status", status: "requesting" });
    await new Promise((r) => setTimeout(r, 5));
    await connection.db.prepare("UPDATE deferred_questions SET told_at = statement_timestamp(), told_to = NULL WHERE id = ?").run(row.id);

    const after = await revived(world.askerRow.id, world.before);
    // Put back at the revive, as that release's untell would have.
    expect((await heldSettledOfSession(world.askerRow.id))[0].toldAt).toBeNull();
    expect(await after.askQuestions(ASK as never)).toContain("Columns");
  });

  // Whether a call is away is not a read of heard: `keepAway` keeps its `cameBack`.
  it("keeps nothing of a role's answer once a person answered the routed question first", async () => {
    const world = await outWithTheRole();
    expect(await world.before.answerQuestion(QUESTION.question, ["Stacks"])).toBe(true);
    expect(await world.call).toContain("Stacks");
    await expect(heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER)).rejects.toThrow(/the user answered first/);
    expect(await payloads(world.askerRow.id, "origin_answer_kept")).toEqual([]);
  });

  /** The asker's tells into its calls, oldest first, with the call each names (AFK-10649). */
  async function namedTells(askerId: string) {
    return (await connection.db
      .prepare("SELECT tool_use_id AS call, heard_at IS NOT NULL AS heard FROM call_tells WHERE session_id = ? ORDER BY seq")
      .all(askerId)) as { call: string | null; heard: boolean }[];
  }

  /** The CLI's result of a call, as its runner stores it. */
  async function resultOf(sessionId: string, toolUseId: string, isError = false) {
    await appendSessionEvent(sessionId, "sdk", {
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: "returned", ...(isError ? { is_error: true } : {}) }] },
      parent_tool_use_id: null,
    });
  }

  // AFK-10649: a call's answer is heard at the CLI's own result for that call.
  it("hears an answer told into a call at that call's result, never at a request or an error", async () => {
    const world = await outWithTheRole("toolu_parked");
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    expect(await world.call).toContain("Columns");
    expect(await namedTells(world.askerRow.id)).toEqual([{ call: "toolu_parked", heard: false }]);
    await requestBegins(world.cli, world.askerRow.id);
    expect(await namedTells(world.askerRow.id)).toEqual([{ call: "toolu_parked", heard: false }]);
    // Declined or failed, the call returned nothing of it.
    await resultOf(world.askerRow.id, "toolu_parked", true);
    expect(await namedTells(world.askerRow.id)).toEqual([{ call: "toolu_parked", heard: false }]);
    await resultOf(world.askerRow.id, "toolu_parked");
    expect(await namedTells(world.askerRow.id)).toEqual([{ call: "toolu_parked", heard: true }]);
  });

  it("names the next call for answers 2 to n, which return through it", async () => {
    const SECOND = { ...QUESTION, question: "Dark or light?", header: "Theme", options: [{ label: "Dark", recommended: true }, { label: "Light" }] };
    const world = await outWithTheRole("toolu_first", { questions: [QUESTION, SECOND], remaining_estimate: 0 });
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, [...ANSWER, { question: SECOND.question, labels: ["Dark"], why: "the screens are dark" }]);
    expect(await world.call).toContain("Columns");
    // The second answer waits for the refill, which returns it at once.
    expect(await namedTells(world.askerRow.id)).toEqual([
      { call: "toolu_first", heard: false },
      { call: null, heard: false },
    ]);
    expect(await withCallId("toolu_refill", () => world.before.askQuestions({ questions: [SECOND], remaining_estimate: 0 } as never))).toContain("Dark");
    expect(await namedTells(world.askerRow.id)).toEqual([
      { call: "toolu_first", heard: false },
      { call: "toolu_refill", heard: false },
    ]);
    await resultOf(world.askerRow.id, "toolu_refill");
    expect((await namedTells(world.askerRow.id)).map((t) => t.heard)).toEqual([false, true]);
  });

  it("gives a call asked again under its own id after an adoption the answer whose result never reached the CLI", async () => {
    const world = await outWithTheRole("toolu_cut");
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    expect(await world.call).toContain("Columns");
    // The server goes before the result reaches the CLI, which asks again under the same id.
    (world.before as unknown as { status: string }).status = "ended";
    live.delete(world.askerRow.id);
    const cli = new ScriptedCli();
    let q: Record<string, unknown> | null = null;
    const link = new Proxy({} as Record<string, unknown>, {
      get(target, key) {
        if (key in target) return target[key as string];
        if (key === "bind" || key === "close") return () => {};
        if (key === "forward") return (prompt: unknown) => { q = cli.fn({ prompt, options: {} } as never) as unknown as Record<string, unknown>; };
        const value = q?.[key as string];
        return typeof value === "function" ? value.bind(q) : value;
      },
    });
    expect(await sessionStarts.adopt(world.askerRow.id, link as never, true)).toBe(true);
    const adopted = live.get(world.askerRow.id)!;
    expect(await withCallId("toolu_cut", () => adopted.askQuestions(ASK as never))).toContain("Columns");
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(1);
    // Under another id, once its result was stored, it routes afresh.
    await resultOf(world.askerRow.id, "toolu_cut");
    void withCallId("toolu_new", () => adopted.askQuestions(ASK as never));
    await drain();
    expect(await until(() => adopted.routedTo === world.uxRow.id)).toBe(true);
  });
});
