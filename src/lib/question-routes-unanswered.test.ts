/**
 * A Do's question routed to a role that ends without answering it, on a
 * one-node cell where the role's start preempts the Do (AFK-11024). The Do's
 * revive is a new life with a fresh grill, so no rest of the role settles
 * what the last life routed, and each new life routed it to the role again:
 * the two traded the node for good. Once the role has ended twice without
 * settling it, the question goes on to the user, saying so, rather than to
 * the role a third time.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { sessionManager } from "@/lib/session-manager";
import { sessionRevives } from "@/lib/session-revives";
import { routeHooks, storeHooks } from "@/lib/session-hooks";
import { UNANSWERED_WHY } from "@/lib/grill";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { openDeferredQuestionsFor } from "@/lib/store/bound/deferred-questions";
import { createProduct, getProduct, setProductRole } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { questionRoutes } from "@/lib/question-routes";
import { originRef } from "@/lib/session-rows";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { isLiveStatus } from "@/lib/domain/sessions";
import { BY_HUMAN } from "@/lib/domain/todos";
import { ScriptedCli, drain, initMessage, payloads, resultMessage, running, testSpec, until } from "./session-manager-testing";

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

describe("a role that ends without answering the Do whose node it took", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
  const realFactory = sessionManager.liveSession;
  const QUESTION = "Which column width?";
  const ASK = {
    questions: [{ question: QUESTION, header: "Width", kind: "product", options: [{ label: "40", recommended: true }, { label: "80" }] }],
    remaining_estimate: 0,
  } as never;
  let spawned: { id: string; cli: ScriptedCli }[];
  let n = 0;

  beforeEach(() => {
    spawned = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push({ id, cli });
      return new LiveSession(id, async () => testSpec(), { query: cli.fn });
    };
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
  });

  /** A product with its product manager on, and a todo a person filed, so a Do's question goes to the role. */
  async function aTodo() {
    const made = await createProduct(`An unanswered product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(made.id, "product_manager", true);
    const product = (await getProduct(made.id))!;
    const todo = await createTodo(product.id, "The work", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Do");
    return { product, todo, row };
  }

  /** The Do's first life, up and working. */
  async function aFirstLife(on: Awaited<ReturnType<typeof aTodo>>) {
    const first = aLife(on);
    await running(first.cli, first.session);
    return first;
  }

  /** One life of the Do under its row, as production builds it: a revive is a new one, with a fresh grill. */
  function aLife(on: Awaited<ReturnType<typeof aTodo>>) {
    const cli = new ScriptedCli();
    const session = new LiveSession(
      on.row.id,
      async () => ({ ...testSpec(), ...routeHooks(on.row.id, on.product, "do", on.todo), ...storeHooks(on.row.id, on.todo) }),
      { query: cli.fn },
    );
    live.set(on.row.id, session);
    return { session, cli };
  }

  /** The cell's word that the Do's pod was preempted for the role's, as `recordPodEnds` hands it on. */
  async function preempted(id: string) {
    const at = new Date().toISOString();
    await sessionRevives.podEnded(
      { key: `${id}/preempted/${at}`, session: id, reason: "preempted", at, limitBytes: null, message: null },
      {
        sessionId: id,
        reason: "preempted",
        message: null,
        asksBytes: 7 * 2 ** 30,
        never: null,
        line: "moved: preempted for higher-priority work · back asking 7.0 GiB · the command that was running was lost",
      },
    );
  }

  /**
   * One round of the trade: the Do's life asks, the role comes up and takes
   * the node, rests without answering and is ended, and the Do's next life
   * is placed. Returns that next life.
   */
  async function aRound(on: Awaited<ReturnType<typeof aTodo>>, life: ReturnType<typeof aLife>, ask = ASK) {
    const before = spawned.length;
    void life.session.askQuestions(ask);
    await drain();
    expect(await until(() => spawned.length === before + 1)).toBe(true);
    const role = { session: liveSessions.get(spawned[before].id)!, cli: spawned[before].cli };
    role.cli.push(initMessage(`cli-role-${before}`));
    expect(await until(() => role.session.status === "running")).toBe(true);
    // Its script fails before it answers, and it rests.
    role.cli.push(resultMessage());
    expect(await until(() => role.session.status === "idle")).toBe(true);
    // The role's pod took the Do's node: the Do's runner is lost, and its revive is a new life.
    const next = aLife(on);
    await preempted(on.row.id);
    expect(await until(() => role.cli.promptStreamEnded)).toBe(true);
    role.cli.close();
    expect(await until(() => !isLiveStatus(role.session.status))).toBe(true);
    await drain();
    await running(next.cli, next.session);
    return next;
  }

  it("sends the question on to the user at the role's second unanswered end, and wakes it no third time", async () => {
    const on = await aTodo();
    const second = await aRound(on, await aFirstLife(on));
    expect(await openDeferredQuestionsFor(on.todo.id)).toEqual([]);
    const third = await aRound(on, second);
    expect(spawned).toHaveLength(2);

    // Asked a third time: not routed to the role again, but handed back once to check, as any batch bound for the Inbox is.
    const checked = third.session.askQuestions(ASK);
    await drain();
    expect(await until(() => spawned.length > 2, 200)).toBe(false);
    expect(JSON.parse(await checked).notStoredYet).toBeDefined();
    const stored = JSON.parse(await third.session.askQuestions(ASK));
    expect(stored.deferred).toEqual([QUESTION]);
    expect(spawned).toHaveLength(2);

    // In the Inbox, saying the product manager couldn't answer it.
    expect(await openDeferredQuestionsFor(on.todo.id)).toMatchObject([
      { question: QUESTION, forwardedBy: "the product manager", why: UNANSWERED_WHY },
    ]);
    expect(await payloads(on.row.id, "questions_deferred")).toMatchObject([{ questions: [QUESTION] }]);
  });

  it("sends a question put across to another product's role on to the user at that role's second unanswered end (AFK-11083)", async () => {
    const on = await aTodo();
    const made = await createProduct(`An unanswered product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(made.id, "product_manager", true);
    const there = (await getProduct(made.id))!;
    const across = {
      questions: [{ question: QUESTION, header: "Width", kind: "product", product: there.name, options: [{ label: "40", recommended: true }, { label: "80" }] }],
      remaining_estimate: 0,
    } as never;
    const second = await aRound(on, await aFirstLife(on), across);
    const third = await aRound(on, second, across);
    expect(spawned).toHaveLength(2);

    // Asked a third time: not put across to the role again, but on to the user.
    expect(JSON.parse(await third.session.askQuestions(across)).notStoredYet).toBeDefined();
    expect(JSON.parse(await third.session.askQuestions(across)).deferred).toEqual([QUESTION]);
    expect(spawned).toHaveLength(2);
    expect(await openDeferredQuestionsFor(on.todo.id)).toMatchObject([
      { question: QUESTION, forwardedBy: `${there.name}'s product manager`, why: UNANSWERED_WHY },
    ]);
  });

  /* Read off the store, so a revive, a fresh session of the role or a restart loses none of the count. */
  describe("the count", () => {
    const spec = { question: QUESTION, options: [{ label: "40" }, { label: "80" }] };

    it("counts the role's routes whichever of its sessions heard them, and none another life of the todo took off", async () => {
      const on = await aTodo();
      const [a, b] = [await createSession("product", on.product.id, "PM", "product_manager"), await createSession("product", on.product.id, "PM", "product_manager")];
      await appendSessionEvent(a.id, "questions_routed", { todo: on.todo.ref, questions: [QUESTION] });
      expect(await questionRoutes.unansweredBy(on.todo.id, [spec])).toBeNull();
      await appendSessionEvent(b.id, "questions_routed", { todo: on.todo.ref, questions: [QUESTION] });
      expect(await questionRoutes.unansweredBy(on.todo.id, [spec])).toBe("the product manager");
      // Another question, or another todo's, counts nothing.
      expect(await questionRoutes.unansweredBy(on.todo.id, [{ ...spec, question: "Another?" }])).toBeNull();

      // An answer on a later Do row of the todo takes the newer route off; one route left is under the cap.
      const later = await createSession("todo", on.todo.id, "Do");
      await appendSessionEvent(later.id, "origin_answered", { originSessionId: b.id, question: { question: QUESTION } });
      expect(await questionRoutes.unansweredBy(on.todo.id, [spec])).toBeNull();
    });

    it("keeps two products' roles of one job apart, and names another product's by that product (AFK-11083)", async () => {
      const on = await aTodo();
      const there = await createProduct(`An unanswered product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      const ours = await createSession("product", on.product.id, "PM", "product_manager");
      const theirs = await createSession("product", there.id, "PM", "product_manager");
      await appendSessionEvent(ours.id, "questions_routed", { todo: on.todo.ref, questions: [QUESTION] });
      await appendSessionEvent(theirs.id, "questions_routed", { todo: on.todo.ref, questions: [QUESTION], from: on.product.name });
      expect(await questionRoutes.unansweredBy(on.todo.id, [spec])).toBeNull();
      const again = await createSession("product", there.id, "PM", "product_manager");
      await appendSessionEvent(again.id, "questions_routed", { todo: on.todo.ref, questions: [QUESTION], from: on.product.name });
      expect(await questionRoutes.unansweredBy(on.todo.id, [spec])).toBe(`${there.name}'s product manager`);
    });

    it("counts a filer that is no role by itself, and not while one of its holder's sessions is live", async () => {
      const made = await createProduct(`An unanswered product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      const exploration = await createSession("product", made.id, "An exploration");
      const todo = await createTodo(made.id, "The work", { creator: "agent", sessionId: exploration.id });
      await createSession("todo", todo.id, "Do");
      for (let i = 0; i < 2; i++) await appendSessionEvent(exploration.id, "questions_routed", { todo: todo.ref, questions: [QUESTION], filer: true });
      expect(await questionRoutes.unansweredBy(todo.id, [spec])).toBe((await originRef(exploration)) ?? exploration.title);

      const cli = new ScriptedCli();
      const session = new LiveSession(exploration.id, async () => testSpec(), { query: cli.fn });
      live.set(exploration.id, session);
      await running(cli, session);
      expect(await questionRoutes.unansweredBy(todo.id, [spec])).toBeNull();
    });
  });

  it("still routes to the role after one unanswered end", async () => {
    const on = await aTodo();
    const second = await aRound(on, await aFirstLife(on));
    void second.session.askQuestions(ASK);
    await drain();
    expect(await until(() => spawned.length === 2)).toBe(true);
    expect(await openDeferredQuestionsFor(on.todo.id)).toEqual([]);
  });
});
