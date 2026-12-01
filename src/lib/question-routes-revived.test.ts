/**
 * Questions asked again by a Do revived after its runner was lost
 * (AFK-7438): kept with the role session already holding them, as after a
 * restart (`question-routes-kept.test.ts`), and an answer that holder gave
 * while the Do was away settles the call asked again.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334, AFK-5221). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heldAnswers } from "@/lib/held-answers";
import { LiveSession } from "@/lib/live-session";
import { sessionManager } from "@/lib/session-manager";
import { sessionRevives } from "@/lib/session-revives";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, setSessionCliId, setSessionStatus, listSessionsFor } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { ScriptedCli, testSpec, doRouteOf, drain, initMessage, until, payloads, running } from "./session-manager-testing";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));
// Holds the write of a kept answer while a test lets the Do ask again (AFK-7438).
const keptGate = vi.hoisted(() => ({ hold: null as Promise<void> | null, reached: () => {} }));
vi.mock("./store/bound/sessions", async (real) => {
  const db = await real<typeof import("./store/bound/sessions")>();
  return {
    ...db,
    appendSessionEvent: async (...args: Parameters<typeof db.appendSessionEvent>) => {
      if (args[1] === "origin_answer_kept" && keptGate.hold) {
        keptGate.reached();
        await keptGate.hold;
      }
      return await db.appendSessionEvent(...args);
    },
  };
});
vi.mock("./rest-verdict", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rest-verdict")>()),
  SETTLE_MS: 20,
  classifyRest: vi.fn(async () => null),
  classifyPeerTurn: vi.fn(async () => null),
}));

/* AFK-7438. A Do's pod was taken mid-turn while its question was out with a
   role session; revived on a new runner, it asked the call again, and the
   question was routed from the start: the same session told it twice, or a
   fresh one beside it. Only a Do the server adopted read its holder back. */
describe("a question out with a role session when its Do's runner is lost", () => {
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
  let doOf: { askerId: string; todo: { id: string; productId: string; creatorSessionId: string | null } } | null;
  const realFactory = sessionManager.liveSession;

  // A revive builds the Do as a server would, route and all; any other
  // session it starts is a role.
  beforeEach(() => {
    doOf = null;
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      return new LiveSession(
        id,
        async () => (doOf?.askerId === id ? { ...testSpec(), ...(await doRouteOf(id, doOf.todo)) } : testSpec()),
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

  async function booted(row: { id: string }) {
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, session);
    await running(cli, session);
    return session;
  }

  /** The UX manager on and live, and a Do on a todo nobody filed, its question out with the UX manager. */
  async function outWithTheRole() {
    const product = await createProduct(`A product whose Do is moved ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ux_manager", true);
    const uxRow = await createSession("product", product.id, "A role", "ux_manager");
    await setSessionCliId(uxRow.id, `cli-${uxRow.id}`);
    const holder = await booted(uxRow);
    const todo = await createTodo(product.id, "Asked of a role", BY_HUMAN);
    const askerRow = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(askerRow.id, `cli-${askerRow.id}`);
    doOf = { askerId: askerRow.id, todo };
    const cli = new ScriptedCli();
    const before = new LiveSession(askerRow.id, async () => ({ ...testSpec(), ...(await doRouteOf(askerRow.id, todo)) }), {
      query: cli.fn,
    });
    live.set(askerRow.id, before);
    await running(cli, before);
    void before.askQuestions(ASK as never);
    await drain();
    expect(await until(() => before.routedTo === uxRow.id)).toBe(true);
    const uxRows = async () => (await listSessionsFor("product", product.id)).filter((s) => s.job === "ux_manager").map((s) => s.id);
    return { uxRow, holder, todo, askerRow, before, uxRows };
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
    expect(after.cameBack).toBe(true);
    expect(await until(() => after.status === "running")).toBe(true);
    return after;
  }

  it("parks the call asked again on the holder, which is not told it twice, and its answer applies", async () => {
    const world = await outWithTheRole();
    await lost(world.before, world.askerRow.id);
    const after = await revived(world.askerRow.id, world.before);

    const answered = after.askQuestions(ASK as never);
    await drain();
    expect(await until(() => after.routedTo === world.uxRow.id)).toBe(true);
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(1);
    expect(await world.uxRows()).toEqual([world.uxRow.id]);

    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    expect(JSON.stringify(await answered)).toContain("Columns");
  });

  it("settles the call asked again with what the holder answered while the Do was away", async () => {
    const world = await outWithTheRole();
    await lost(world.before, world.askerRow.id);
    // The holder answers while the Do is down, then rests: its answer is kept
    // for the Do rather than applied to the dead session or refused.
    const said = JSON.parse(await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER));
    expect(said.answered).toEqual([QUESTION.question]);
    expect(said.kept).toContain("kept");
    expect(await payloads(world.askerRow.id, "origin_answered")).toEqual([]);
    (world.holder as unknown as { status: string }).status = "idle";

    const after = await revived(world.askerRow.id, world.before);
    const answered = await after.askQuestions(ASK as never);
    expect(JSON.stringify(answered)).toContain("Columns");
    // Not asked again, though at rest, and nobody else asked it.
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(1);
    expect(await world.uxRows()).toEqual([world.uxRow.id]);
    expect(await payloads(world.askerRow.id, "origin_answered")).toHaveLength(1);
  });

  it("settles the call with an answer kept only after the Do asked again and parked", async () => {
    const world = await outWithTheRole();
    await lost(world.before, world.askerRow.id);
    // The holder's answer is judged away, then its write waits while the Do
    // comes back, asks again and parks, its park reading nothing kept yet.
    let release!: () => void;
    keptGate.hold = new Promise<void>((r) => (release = r));
    const reached = new Promise<void>((r) => (keptGate.reached = r));
    const said = heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    await reached;
    const after = await revived(world.askerRow.id, world.before);
    let settled: string | null = null;
    void after.askQuestions(ASK as never).then((r) => (settled = r));
    await drain();
    expect(await until(() => after.routedTo === world.uxRow.id)).toBe(true);
    expect(settled).toBeNull();

    keptGate.hold = null;
    release();
    expect(JSON.parse(await said).kept).toBeDefined();
    expect(await until(() => settled !== null)).toBe(true);
    expect(settled).toContain("Columns");
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(1);
    expect(await payloads(world.askerRow.id, "origin_answered")).toHaveLength(1);
    // Asked of the holder once more, it is spent: nothing applies twice.
    await after.keptFrom(world.uxRow.id);
    expect(await payloads(world.askerRow.id, "origin_answered")).toHaveLength(1);
  });

  it("keeps an answer that names the question by its header while the Do is away", async () => {
    const world = await outWithTheRole();
    await lost(world.before, world.askerRow.id);
    const said = JSON.parse(
      await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, [{ ...ANSWER[0], question: "layout" }]),
    );
    expect(said.answered).toEqual([QUESTION.question]);
    expect(said.kept).toContain("kept");
    (world.holder as unknown as { status: string }).status = "idle";

    const after = await revived(world.askerRow.id, world.before);
    expect(JSON.stringify(await after.askQuestions(ASK as never))).toContain("Columns");
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(1);
  });

  it("refuses an answer naming nothing out with the holder while the Do is away, saying what is out", async () => {
    const world = await outWithTheRole();
    await lost(world.before, world.askerRow.id);
    await expect(
      heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, [{ ...ANSWER[0], question: "Grid?" }]),
    ).rejects.toThrow(/no routed question reads "Grid\?".*Layout/);
    expect(await payloads(world.askerRow.id, "origin_answer_kept")).toEqual([]);
  });

  it("reads a route recorded before headers were, keeping an answer by its text and refusing one by a header", async () => {
    const world = await outWithTheRole();
    await lost(world.before, world.askerRow.id);
    // A route as written before AFK-7496: texts alone, no `headers`.
    const OLD = "Tabs or a list?";
    await appendSessionEvent(world.uxRow.id, "questions_routed", { todo: world.todo.ref, questions: [OLD] });
    await expect(
      heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, [{ question: "Nav", labels: ["Tabs"], why: "fewer taps" }]),
    ).rejects.toThrow(/no routed question reads "Nav".*Tabs or a list\?/);
    const said = JSON.parse(
      await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, [{ question: OLD, labels: ["Tabs"], why: "fewer taps" }]),
    );
    expect(said.kept).toContain("kept");
    expect(await payloads(world.askerRow.id, "origin_answer_kept")).toMatchObject([{ items: [{ question: OLD }] }]);
  });

  // What a holder that has gone answered first comes back from the call
  // instead (AFK-7558, `session-asking-settled.test.ts`).
  it("routes as before where the holder is gone without answering", async () => {
    const world = await outWithTheRole();
    await lost(world.before, world.askerRow.id);
    // The holder's own runner never came back either.
    live.delete(world.uxRow.id);
    await setSessionStatus(world.uxRow.id, "ended");

    const after = await revived(world.askerRow.id, world.before);
    let settled = false;
    void after.askQuestions(ASK as never).then(() => (settled = true));
    await drain();
    expect(await until(() => !!after.routedTo)).toBe(true);
    // Routed from the start, as today: the role told it afresh, whichever
    // session of it hears it.
    const told = await Promise.all((await world.uxRows()).map((id) => payloads(id, "questions_routed")));
    expect(told.flat()).toHaveLength(2);
    await drain();
    expect(settled).toBe(false);
    expect(await payloads(world.askerRow.id, "origin_answered")).toEqual([]);
  });

  it("refuses an answer once nothing is out with the holder", async () => {
    const world = await outWithTheRole();
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    expect(await until(() => world.before.routedTo === null)).toBe(true);
    await lost(world.before, world.askerRow.id);
    await expect(heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER)).rejects.toThrow(/nothing from/);
  });
});
