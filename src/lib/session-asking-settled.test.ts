/**
 * A batch asked again by a Do revived after its runner was lost (AFK-7558):
 * what its holder already settled comes back from the call, with no route
 * and no role session started, and the lost runner's old session parks,
 * holds and forwards nothing of the call that died with it.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334, AFK-5221). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heldAnswers } from "@/lib/held-answers";
import { LiveSession } from "@/lib/live-session";
import { reachRun } from "@/lib/reach-run";
import { ROUTE_PARK_MS } from "@/lib/session-cards";
import { sessionManager } from "@/lib/session-manager";
import { sessionRevives } from "@/lib/session-revives";
import { sessionStarts } from "@/lib/session-starts";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { heldQuestionsFor, heldSettledOfSession, settleHeldQuestion } from "@/lib/store/bound/deferred-questions";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, getSession, setSessionCliId, setSessionStatus, listSessionsFor } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { NOTHING_HELD, WAIT_INPUTS } from "@/lib/tools/wait-inputs";
import { hasUnreadAnswer } from "@/lib/unread-answers";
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

/* AFK-7558. A Do's pod was taken with its batch out to a role. The dead
   session's park held the batch for the role 15 minutes on, while the Do
   was away or after it had moved on, and the role settled it into held
   rows; the revived Do asked the same batch again and afk routed it as new,
   to a fresh role session where the holder had ended. */
describe("a batch asked again after the Do's runner was lost", () => {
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
  // A Do's spec as a server builds it: its route, and the park on a route that sat too long (AFK-589).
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

  async function booted(row: { id: string }) {
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, session);
    await running(cli, session);
    return session;
  }

  /** The UX manager on and live, and a Do on a todo nobody filed, its batch out with the UX manager. */
  async function outWithTheRole(ask: object = ASK) {
    const product = await createProduct(`A product whose Do asks again ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ux_manager", true);
    const uxRow = await createSession("product", product.id, "A role", "ux_manager");
    await setSessionCliId(uxRow.id, `cli-${uxRow.id}`);
    const holder = await booted(uxRow);
    const todo = await createTodo(product.id, "Asked of a role", BY_HUMAN);
    const askerRow = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(askerRow.id, `cli-${askerRow.id}`);
    doOf = { askerId: askerRow.id, todo };
    const cli = new ScriptedCli();
    const before = new LiveSession(askerRow.id, async () => await doSpec(askerRow.id, todo), { query: cli.fn });
    live.set(askerRow.id, before);
    await running(cli, before);
    const call = before.askQuestions(ask as never);
    await drain();
    expect(await until(() => before.routedTo === uxRow.id)).toBe(true);
    const uxRows = async () => (await listSessionsFor("product", product.id)).filter((s) => s.job === "ux_manager").map((s) => s.id);
    return { uxRow, holder, todo, askerRow, before, call, uxRows };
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

  /** The holder's runner gone too: ended, and nothing of it live. */
  async function ended(uxRowId: string) {
    live.delete(uxRowId);
    await setSessionStatus(uxRowId, "ended");
  }

  /** The bound run on what the live Do has out: held for the role, as in the incident AFK-7558 records. */
  async function heldWhileLive(world: Awaited<ReturnType<typeof outWithTheRole>>, asked = [QUESTION.question]) {
    expect(await world.before.parkStaleRoute(world.uxRow.id, Date.now() + ROUTE_PARK_MS)).toBe(true);
    expect(JSON.parse(await world.call).held).toEqual(asked);
    expect((await heldQuestionsFor(world.todo.id)).map((q) => q.deliveredTo)).toEqual(asked.map(() => world.uxRow.id));
  }

  it("returns what the role settled of the held batch once its holder has ended, starting nobody", async () => {
    const world = await outWithTheRole();
    await heldWhileLive(world);
    await lost(world.before, world.askerRow.id);
    const said = JSON.parse(await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER));
    expect(said.answered).toEqual([QUESTION.question]);
    await ended(world.uxRow.id);

    const after = await revived(world.askerRow.id, world.before);
    const answered = await after.askQuestions(ASK as never);
    expect(answered).toContain("Columns");
    expect(answered).toContain("columns compare better");
    // No route, and no role session beside the one that settled it.
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(1);
    expect(await world.uxRows()).toEqual([world.uxRow.id]);
    expect(after.routedTo).toBeNull();
    expect(await payloads(world.askerRow.id, "settled_answers_returned")).toEqual([
      { origin: (await getSession(world.uxRow.id))!.ref, originSessionId: world.uxRow.id, questions: [QUESTION.question] },
    ]);
    // Told now, so no revive tells it again.
    expect((await heldSettledOfSession(world.askerRow.id)).map((q) => q.toldAt !== null)).toEqual([true]);
  });

  it("returns it without routing again where the holder is still live", async () => {
    const world = await outWithTheRole();
    await heldWhileLive(world);
    await lost(world.before, world.askerRow.id);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);

    const after = await revived(world.askerRow.id, world.before);
    expect(await after.askQuestions(ASK as never)).toContain("Columns");
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(1);
    expect(await world.uxRows()).toEqual([world.uxRow.id]);
  });

  it("returns it once, and the same batch asked after that goes to the role again", async () => {
    const world = await outWithTheRole();
    await heldWhileLive(world);
    await lost(world.before, world.askerRow.id);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);

    const after = await revived(world.askerRow.id, world.before);
    expect(await after.askQuestions(ASK as never)).toContain("Columns");
    await requestBegins(clisOf.get(world.askerRow.id)!, world.askerRow.id);
    // Asked again on purpose, say after reworking what it asks about: the role hears it afresh.
    const again = after.askQuestions(ASK as never);
    await drain();
    expect(await until(() => after.routedTo === world.uxRow.id)).toBe(true);
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(2);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, [{ question: QUESTION.question, labels: ["Stacks"], why: "the rework reads better stacked" }]);
    expect(await again).toContain("Stacks");
    expect(await payloads(world.askerRow.id, "settled_answers_returned")).toHaveLength(1);
  });

  it("routes the batch afresh where the revived Do was told the held answer once it was going", async () => {
    const world = await outWithTheRole();
    await heldWhileLive(world);
    await lost(world.before, world.askerRow.id);
    const after = await revived(world.askerRow.id, world.before);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    // Told by message to the revived runner, which had begun its turns: it heard it.
    expect(await until(async () => (await heldSettledOfSession(world.askerRow.id)).every((q) => q.toldAt !== null))).toBe(true);
    await requestBegins(clisOf.get(world.askerRow.id)!, world.askerRow.id, ANSWER[0].why);

    const again = after.askQuestions(ASK as never);
    await drain();
    expect(await until(() => after.routedTo === world.uxRow.id)).toBe(true);
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(2);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, [{ question: QUESTION.question, labels: ["Stacks"], why: "asked afresh" }]);
    expect(await again).toContain("Stacks");
    expect(await payloads(world.askerRow.id, "settled_answers_returned")).toEqual([]);
  });

  it("routes the batch afresh where a Do adopted idle across a restart was told the held answer", async () => {
    const world = await outWithTheRole();
    await heldWhileLive(world);
    await lost(world.before, world.askerRow.id);
    // The restart: a server with none of the last one's memory adopts the runner, idle.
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
    const after = live.get(world.askerRow.id)!;
    expect(await until(() => after.status === "idle")).toBe(true);
    expect(after.cameBack).toBe(true);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    expect(await until(async () => (await heldSettledOfSession(world.askerRow.id)).every((r) => r.toldAt !== null))).toBe(true);
    await requestBegins(cli, world.askerRow.id, ANSWER[0].why);

    const again = after.askQuestions(ASK as never);
    await drain();
    expect(await until(() => after.routedTo === world.uxRow.id)).toBe(true);
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(2);
    expect(await payloads(world.askerRow.id, "settled_answers_returned")).toEqual([]);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, [{ question: QUESTION.question, labels: ["Stacks"], why: "asked afresh" }]);
    expect(await again).toContain("Stacks");
  });

  it("returns a held answer told to the revived runner before it began a turn", async () => {
    const world = await outWithTheRole();
    await heldWhileLive(world);
    await lost(world.before, world.askerRow.id);
    const after = await revived(world.askerRow.id, world.before);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    expect(await until(async () => (await heldSettledOfSession(world.askerRow.id)).every((q) => q.toldAt !== null))).toBe(true);
    // As the incident had it: told while the revive waited for room, and no request begun after the tell.

    expect(await after.askQuestions(ASK as never)).toContain("Columns");
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(1);
    expect(await payloads(world.askerRow.id, "settled_answers_returned")).toHaveLength(1);
  });

  /* AFK-15354. These calls name no id, as a Kiro session's never do, so what
     one returned stays unheard in the store until the next turn. */
  describe("and what wait_for({ role: true }) then says", () => {
    const SECOND = { question: "Wide or narrow?", header: "Width", kind: "ux", options: [{ label: "Wide", recommended: true }, { label: "Narrow" }] };
    const PAIR = { questions: [QUESTION, SECOND], remaining_estimate: 0 };
    const WIDE = { question: SECOND.question, labels: ["Wide"], why: "room to read" };
    const waits = async (world: Awaited<ReturnType<typeof outWithTheRole>>) =>
      await WAIT_INPUTS.role
        .read(true, { productId: world.todo.productId, sessionId: world.askerRow.id, todoId: world.todo.id, self: null, recheckOn: undefined, args: {} })
        .then(() => "waits", (e: Error) => e.message);
    const unread = async (world: Awaited<ReturnType<typeof outWithTheRole>>) => await hasUnreadAnswer(world.todo.id, world.askerRow.id);
    const unheard = async (world: Awaited<ReturnType<typeof outWithTheRole>>) =>
      (await heldSettledOfSession(world.askerRow.id)).filter((q) => q.toldAt && !q.heardAt).map((q) => q.question);

    /** What the wait says, and whether a turn's end would be held for an answer. */
    const reads = async (world: Awaited<ReturnType<typeof outWithTheRole>>) => ({ says: await waits(world), unread: await unread(world) });
    const askSecond = { questions: [SECOND], remaining_estimate: 0 } as never;

    /** The batch held, its runner lost, and `items` given either before the revive, for the call asked again to claim, or after it, in a message. */
    async function settledFor(ask: typeof PAIR, items: object[], how: "claimed" | "message") {
      const world = await outWithTheRole(ask);
      await heldWhileLive(world, ask.questions.map((q) => q.question));
      await lost(world.before, world.askerRow.id);
      const settle = async () => await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, items as never);
      if (how === "claimed") await settle();
      const after = await revived(world.askerRow.id, world.before);
      if (how === "message") {
        await settle();
        expect(await until(async () => (await heldSettledOfSession(world.askerRow.id)).every((q) => q.toldAt !== null))).toBe(true);
      }
      return { ...world, after };
    }

    for (const how of ["claimed", "message"] as const) {
      it(`says nothing is on its way once the call returned the answer, ${how === "claimed" ? "which no message has" : "which a message has too"}`, async () => {
        const world = await settledFor(ASK as typeof PAIR, ANSWER, how);
        if (how === "message") expect(await waits(world)).toContain('has been settled ("Layout"), and you have not read');
        expect(await world.after.askQuestions(ASK as never)).toContain("Columns");
        expect({ ...(await reads(world)), unheard: await unheard(world) }).toEqual({ says: NOTHING_HELD, unread: false, unheard: [QUESTION.question] });
      });
    }

    it("sends the Do back to ask_questions for a second answer the call kept and no message has", async () => {
      const world = await settledFor(PAIR, [...ANSWER, WIDE], "claimed");
      const first = await world.after.askQuestions(PAIR as never);
      expect(JSON.parse(first).answers.map((a: { question: string }) => a.question)).toEqual([QUESTION.question]);
      expect(await reads(world)).toEqual({
        says: 'what came of "Wide or narrow?" is settled, and no message brings it: your next ask_questions call returns it at once. Call ask_questions again now with the questions you have left, word for word. Don\'t wait, and don\'t go on with a pick of your own.',
        unread: false,
      });
      const second = await world.after.askQuestions(askSecond);
      expect(second).toContain("room to read");
      expect(await waits(world)).toBe(NOTHING_HELD);
    });

    it("says a second answer the call kept is on its way where a message has it", async () => {
      const world = await settledFor(PAIR, [...ANSWER, WIDE], "message");
      expect(await world.after.askQuestions(PAIR as never)).toContain("Columns");
      // The second alone is named: the first came back from the call.
      expect(await reads(world)).toEqual({ says: expect.stringContaining('has been settled ("Width"), and you have not read'), unread: true });
    });

    it("sends the Do back to ask_questions for a second question the role sent on", async () => {
      const world = await settledFor(PAIR, [...ANSWER, { question: SECOND.question, forward: true, why: "the user's taste" }], "claimed");
      expect(await world.after.askQuestions(PAIR as never)).toContain("Columns");
      expect(await waits(world)).toContain('what came of "Wide or narrow?" is settled, and no message brings it');
      const second = JSON.parse(await world.after.askQuestions(askSecond));
      expect(second.sentOn).toMatchObject([{ question: SECOND.question }]);
      expect(await waits(world)).toBe(NOTHING_HELD);
    });

    it("tells a live Do what was settled and never told, rather than parking it", async () => {
      const world = await outWithTheRole();
      await heldWhileLive(world);
      const [q] = await heldQuestionsFor(world.todo.id);
      await settleHeldQuestion(q.id, { labels: ["Columns"], typed: null, by: "the UX manager", why: "columns compare better", forwarded: false });
      expect(await waits(world)).toContain('has been settled ("Layout"), and you have not read');
      expect(await unheard(world)).toEqual([QUESTION.question]);
    });
  });

  it("returns a role's forward of a held question as its forward, for the Do to ask the user", async () => {
    const world = await outWithTheRole();
    await heldWhileLive(world);
    await lost(world.before, world.askerRow.id);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, [{ question: QUESTION.question, forward: true, why: "the user's taste" }]);
    await ended(world.uxRow.id);

    const after = await revived(world.askerRow.id, world.before);
    const result = JSON.parse(await after.askQuestions(ASK as never));
    expect(result.sentOn).toMatchObject([{ question: QUESTION.question, role: "UX manager", why: "the user's taste" }]);
    expect(await world.uxRows()).toEqual([world.uxRow.id]);
  });

  it("returns what the holder answered while the Do was away, once that holder has ended", async () => {
    const world = await outWithTheRole();
    await lost(world.before, world.askerRow.id);
    expect(JSON.parse(await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER)).kept).toContain("kept");
    await ended(world.uxRow.id);

    const after = await revived(world.askerRow.id, world.before);
    expect(await after.askQuestions(ASK as never)).toContain("Columns");
    expect(await world.uxRows()).toEqual([world.uxRow.id]);
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(1);
    // Spent: written as the holder's answer, so it applies once.
    expect(await payloads(world.askerRow.id, "origin_answered")).toHaveLength(1);
  });

  it("holds nothing of the lost call when its bound runs, though the holder kept an answer", async () => {
    const world = await outWithTheRole();
    await lost(world.before, world.askerRow.id);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    // The revived Do read the answer elsewhere and never asks again.
    await revived(world.askerRow.id, world.before);

    expect(await world.before.parkStaleRoute(world.uxRow.id, Date.now() + ROUTE_PARK_MS)).toBe(false);
    expect(await payloads(world.askerRow.id, "questions_held")).toEqual([]);
    expect(await heldQuestionsFor(world.todo.id)).toEqual([]);
  });

  it("holds nothing of the lost call after the call asked again was answered live", async () => {
    const world = await outWithTheRole();
    await lost(world.before, world.askerRow.id);
    const after = await revived(world.askerRow.id, world.before);
    const call = after.askQuestions(ASK as never);
    await drain();
    expect(await until(() => after.routedTo === world.uxRow.id)).toBe(true);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, ANSWER);
    expect(await call).toContain("Columns");
    await ended(world.uxRow.id);

    expect(await world.before.parkStaleRoute(world.uxRow.id, Date.now() + ROUTE_PARK_MS)).toBe(false);
    expect(await world.before.holdRouted()).toBe(false);
    expect(await heldQuestionsFor(world.todo.id)).toEqual([]);
    expect(await world.uxRows()).toEqual([world.uxRow.id]);
  });

  it("forwards nothing of the lost call when its holder stops before the Do is back", async () => {
    const world = await outWithTheRole();
    await lost(world.before, world.askerRow.id);
    (world.holder as unknown as { status: string }).status = "idle";
    reachRun.settleRoutesTo(world.uxRow.id);
    await drain();
    expect(await payloads(world.askerRow.id, "origin_forwarded")).toEqual([]);
    expect(await payloads(world.askerRow.id, "questions_held")).toEqual([]);
    expect(world.before.routedTo).toBe(world.uxRow.id);
  });
});

/* AFK-9211. A Do put security questions to the ops manager that filed its
   todo, and its pod was preempted. The ops manager forwarded them while the
   Do was away; the revived Do asked again, and the kept forward came back as
   a hopped role's, the user's, where the live forward climbs to the security
   lead. A role reached as the filer answers as the origin on every path. */
describe("a forward kept or held from a role that filed the todo", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const QUESTION = {
    question: "May the Do read the cluster's Secrets?",
    header: "Secrets",
    kind: "security",
    options: [{ label: "No", recommended: true }, { label: "Yes" }],
  };
  const OPS = { ...QUESTION, question: "May the Do restart staging?", header: "Restart", kind: "ops" };
  const FORWARD = (q: { question: string }) => [{ question: q.question, forward: true, why: "the security lead's call" }];
  let n = 0;
  const doSpec = async (id: string, todo: { id: string; productId: string; creatorSessionId: string | null }) => ({
    ...testSpec(),
    ...(await doRouteOf(id, todo)),
    // As session-specs.ts builds it: a filer's hold is marked as the origin's (AFK-4718).
    holdWith: async (qs: Parameters<typeof heldAnswers.holdWith>[2], holderId: string, images: Parameters<typeof heldAnswers.holdWith>[4], origin?: boolean) =>
      await heldAnswers.holdWith(id, todo.id, qs, holderId, images, origin),
    parkOnHeld: async () => await heldAnswers.parkOnHeld(id, todo.id),
  });
  let doOf: { askerId: string; todo: { id: string; productId: string; creatorSessionId: string | null } } | null;
  const realFactory = sessionManager.liveSession;

  beforeEach(() => {
    doOf = null;
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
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

  async function booted(row: { id: string }) {
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, session);
    await running(cli, session);
    return session;
  }

  /** The ops manager and the security lead on and live, and a Do on a todo the ops manager filed, `ask` out with the ops manager. */
  async function outWithTheFiler(ask: typeof QUESTION) {
    const product = await createProduct(`A product whose ops manager filed the todo ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ops_manager", true);
    await setProductRole(product.id, "security_lead", true);
    const opsRow = await createSession("product", product.id, "Ops", "ops_manager");
    await setSessionCliId(opsRow.id, `cli-${opsRow.id}`);
    await booted(opsRow);
    const secRow = await createSession("product", product.id, "Security", "security_lead");
    await setSessionCliId(secRow.id, `cli-${secRow.id}`);
    await booted(secRow);
    const todo = await createTodo(product.id, "Filed by the ops manager", { creator: "agent", sessionId: opsRow.id });
    const askerRow = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(askerRow.id, `cli-${askerRow.id}`);
    doOf = { askerId: askerRow.id, todo };
    const cli = new ScriptedCli();
    const before = new LiveSession(askerRow.id, async () => await doSpec(askerRow.id, todo), { query: cli.fn });
    live.set(askerRow.id, before);
    await running(cli, before);
    const call = before.askQuestions({ questions: [ask], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => before.routedTo === opsRow.id)).toBe(true);
    return { opsRow, secRow, todo, askerRow, before, call };
  }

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

  /** The newest `origin_answer_kept` on the Do's log. */
  async function keptPayload(askerId: string) {
    return (await payloads(askerId, "origin_answer_kept")).at(-1);
  }

  it("marks the filer's route and keeps its forward as the filer's", async () => {
    const world = await outWithTheFiler(QUESTION);
    expect(await payloads(world.opsRow.id, "questions_routed")).toMatchObject([{ todo: world.todo.ref, filer: true }]);
    await lost(world.before, world.askerRow.id);
    expect(JSON.parse(await heldAnswers.answerFromOrigin(world.opsRow.id, world.todo.ref, FORWARD(QUESTION))).kept).toContain("kept");
    expect(await keptPayload(world.askerRow.id)).toMatchObject({ originSessionId: world.opsRow.id, filedAs: "ops manager" });
  });

  it("climbs a kept forward from the filer to the role its kind names, telling the Do nothing", async () => {
    const world = await outWithTheFiler(QUESTION);
    await lost(world.before, world.askerRow.id);
    await heldAnswers.answerFromOrigin(world.opsRow.id, world.todo.ref, FORWARD(QUESTION));

    const after = await revived(world.askerRow.id, world.before);
    const call = after.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never);
    await drain();
    // Parked on the security lead, as the live forward would be, and nothing sent back.
    expect(await until(() => after.routedTo === world.secRow.id)).toBe(true);
    expect(await payloads(world.secRow.id, "questions_routed")).toMatchObject([{ todo: world.todo.ref, questions: [QUESTION.question] }]);
    expect(await payloads(world.askerRow.id, "questions_sent_back")).toEqual([]);
    expect(after.status).not.toBe("awaiting_permission");
    await heldAnswers.answerFromOrigin(world.secRow.id, world.todo.ref, [{ question: QUESTION.question, labels: ["No"], why: "Secrets stay fenced" }]);
    expect(await call).toContain("Secrets stay fenced");
  });

  it("writes a kept answer from the filer as the origin's, with no role", async () => {
    const world = await outWithTheFiler(QUESTION);
    await lost(world.before, world.askerRow.id);
    await heldAnswers.answerFromOrigin(world.opsRow.id, world.todo.ref, [{ question: QUESTION.question, labels: ["No"], why: "not needed" }]);

    const after = await revived(world.askerRow.id, world.before);
    expect(await after.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never)).toContain("not needed");
    const answered = await payloads(world.askerRow.id, "origin_answered");
    expect(answered).toHaveLength(1);
    expect(answered[0]).not.toHaveProperty("role");
  });

  it("climbs a held forward from the filer the Do never heard to the role its kind names", async () => {
    const world = await outWithTheFiler(QUESTION);
    expect(await world.before.parkStaleRoute(world.opsRow.id, Date.now() + ROUTE_PARK_MS)).toBe(true);
    expect(JSON.parse(await world.call).held).toEqual([QUESTION.question]);
    expect((await heldQuestionsFor(world.todo.id)).map((q) => q.heldOrigin)).toEqual([true]);
    await lost(world.before, world.askerRow.id);
    await heldAnswers.answerFromOrigin(world.opsRow.id, world.todo.ref, FORWARD(QUESTION));

    const after = await revived(world.askerRow.id, world.before);
    void after.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => after.routedTo === world.secRow.id)).toBe(true);
    expect(await payloads(world.askerRow.id, "questions_sent_back")).toEqual([]);
  });

  it("leaves the role rung's route to the filer's own job unmarked, so its kept yes keeps the role and its forward goes back", async () => {
    // An ops question goes past the filer to the ops manager by the role rung (AFK-4681): the same session, reached by the hop.
    const world = await outWithTheFiler(OPS);
    expect(await payloads(world.opsRow.id, "questions_routed")).toMatchObject([{ todo: world.todo.ref, asker: world.askerRow.id }]);
    expect((await payloads(world.opsRow.id, "questions_routed"))[0]).not.toHaveProperty("filer");
    await lost(world.before, world.askerRow.id);
    await heldAnswers.answerFromOrigin(world.opsRow.id, world.todo.ref, [{ question: OPS.question, labels: ["No"], why: "not now" }]);
    expect(await keptPayload(world.askerRow.id)).not.toHaveProperty("filedAs");

    const after = await revived(world.askerRow.id, world.before);
    expect(await after.askQuestions({ questions: [OPS], remaining_estimate: 0 } as never)).toContain("not now");
    expect(await payloads(world.askerRow.id, "origin_answered")).toMatchObject([{ role: "ops manager" }]);
  });

  it("sends a kept forward from a role reached by the hop back to the Do (AFK-665)", async () => {
    const world = await outWithTheFiler(OPS);
    await lost(world.before, world.askerRow.id);
    await heldAnswers.answerFromOrigin(world.opsRow.id, world.todo.ref, FORWARD(OPS));

    const after = await revived(world.askerRow.id, world.before);
    const result = JSON.parse(await after.askQuestions({ questions: [OPS], remaining_estimate: 0 } as never));
    expect(result.sentOn).toMatchObject([{ question: OPS.question, role: "ops manager" }]);
    expect(await payloads(world.secRow.id, "questions_routed")).toEqual([]);
  });

  // Written before AFK-9211: a route with no mark, and a kept answer with no
  // `filedAs`, act as they did, a forward going back to the Do.
  it("reads an unmarked route and a kept answer without filedAs as today", async () => {
    const world = await outWithTheFiler(QUESTION);
    await lost(world.before, world.askerRow.id);
    await appendSessionEvent(world.opsRow.id, "questions_routed", { todo: world.todo.ref, questions: [QUESTION.question] });
    await heldAnswers.answerFromOrigin(world.opsRow.id, world.todo.ref, FORWARD(QUESTION));
    expect(await keptPayload(world.askerRow.id)).not.toHaveProperty("filedAs");

    const after = await revived(world.askerRow.id, world.before);
    const result = JSON.parse(await after.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never));
    expect(result.sentOn).toMatchObject([{ question: QUESTION.question, role: "ops manager" }]);
    expect(await payloads(world.secRow.id, "questions_routed")).toEqual([]);
  });
});
