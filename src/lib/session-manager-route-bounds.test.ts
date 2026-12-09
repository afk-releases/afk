/**
 * The route's bounds: a role that can't be reached, an ask past the bound,
 * the backstop and the put-back.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { platformText } from "./platform-text";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HELD_RETRY_MS, HELD_TWIN, heldAnswers } from "@/lib/held-answers";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { owedAnswers } from "@/lib/owed-answers";
import { appendEvent } from "@/lib/session-events";
import { sessionManager } from "@/lib/session-manager";
import { TODO_MODES } from "@/lib/session-specs";
import { sessionRevives } from "@/lib/session-revives";
import { sessionStarts } from "@/lib/session-starts";
import { ROUTE_PARK_MS } from "@/lib/session-cards";
import { viaCommand } from "@/lib/call-via";
import { questionRoutes } from "@/lib/question-routes";
import { reachRun } from "@/lib/reach-run";
import { roleWakes } from "@/lib/role-wakes";
import { resolveAcross } from "@/lib/session-hooks";
import { NOBODY, headOf, nextHop, reached, roleFor } from "@/lib/route-policy";
import { createAccount } from "@/lib/store/bound/accounts";
import { createClient } from "@/lib/store/bound/clients";
import { heldQuestionsFor, holdQuestion, getDeferredQuestion, originForwardedQuestions, untoldHeldAnswersFor, openDeferredQuestionsFor } from "@/lib/store/bound/deferred-questions";
import { createDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { setPool } from "@/lib/store/bound/pools";
import { createProduct, setProductRole, setTodoOnActivity, setTodoWait, getTodo, getProduct } from "@/lib/store/bound/products";
import { markSessionLimited, createSession, appendSessionEvent, getSession, setSessionCliId, listSessionEvents, listLimitedSessions, listSessionsFor } from "@/lib/store/bound/sessions";
import { sessionAccounts } from "@/lib/session-accounts";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { notifySessionBlocked } from "@/lib/push";
import { rehold } from "@/lib/store/bound/deferred-questions";
import { spareForAdoption } from "./session-boot-sweep";
import { routeHeard } from "@/lib/adoption-grace";
import { recordLimitReading } from "@/lib/store/bound/limit-readings";
import { resetWords } from "./usage-limit";
import { liveTodoSessions } from "@/lib/ready";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SessionEvent } from "@/lib/domain/chrome-status";
import type { RoleJob } from "@/lib/domain/jobs";
import { ARCHITECTURE_TITLE, isMidTurn, isLiveStatus } from "@/lib/domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { classifyRest, classifyPeerTurn } from "./rest-verdict";
import { notifySessionWaiting, notifyProviderStop } from "@/lib/push";
import {
  initMessage,
  resultMessage,
  building,
  ScriptedCli,
  testSpec,
  doRouteOf,
  doSeat,
  makeSession,
  drain,
  until,
  payloads,
  running,
  postToolUse,
  requestBegins,
} from "./session-manager-testing";
import { roleStartBackoffsRunForTests } from "./role-start-failures";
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
 * A role that couldn't be reached (AFK-555). A client's Do asked its ops
 * manager "Will you bring it?"; the role couldn't be reached, the question
 * carded the user, and the Do took the user's pick for the role's. Now a
 * role that is on, and not the forwarder's own, but couldn't be put in front
 * of the batch is waited for: the batch is held for it, the Do is told so
 * and parks, and the role's answer — whenever it is reached — revives it.
 *
 * "Couldn't be reached" is made here by the manager's own factory throwing
 * (a revival or first start that fails) and, for a role reached and then
 * lost, by its CLI dying before it rests.
 */
describe("a role that couldn't be reached", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const QUESTION = {
    question: "Will you bring it?",
    header: "Bring it",
    options: [{ label: "I'll bring it", recommended: true }, { label: "Not as asked" }],
    kind: "ops",
  };
  const ASK = { questions: [QUESTION], remaining_estimate: 0 };
  let n = 0;
  let spawned: ScriptedCli[];
  let failing: boolean;
  // A factory that builds the session but whose spawn fails — an unreadable
  // token (AFK-428), a missing credential file (AFK-438) — so the row errors
  // without ever recording a resume handle (AFK-560).
  let spawnFails: boolean;
  const spawnedFor = new Map<string, ScriptedCli>();
  const realFactory = sessionManager.liveSession;
  beforeEach(() => {
    spawned = [];
    failing = true;
    spawnFails = false;
    sessionManager.liveSession = (id) => {
      if (failing) throw new Error("the CLI could not be spawned");
      if (spawnFails) {
        return new LiveSession(id, async () => testSpec(), {
          // At once, before the asker has recorded its route: the route is
          // settled when it is recorded, not left waiting on a status that
          // has already come and gone (AFK-560).
          query: () => {
            throw new Error("the account's token could not be read");
          },
        });
      }
      const cli = new ScriptedCli();
      spawned.push(cli);
      spawnedFor.set(id, cli);
      return new LiveSession(id, async () => testSpec(), { query: cli.fn });
    };
  });
  afterEach(() => {
    sessionManager.liveSession = realFactory;
    vi.useRealTimers();
  });

  /** A product with the ops manager on and a revivable session of it, and a live Do on a human-filed todo. */
  async function anAsker({ revivable = true } = {}) {
    const product = await createProduct(`An unreachable role product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ops_manager", true);
    const roleRow = revivable ? await createSession("product", product.id, "Ops", "ops_manager") : null!;
    if (revivable) await setSessionCliId(roleRow.id, `cli-${roleRow.id}`);
    const asked = await createTodo(product.id, "Something only ops can bring", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, asked.id, true);
    const askerRow = await createSession("todo", asked.id, "Do", "do");
    const askerCli = new ScriptedCli();
    const asker = new LiveSession(
      askerRow.id,
      async () => ({
        ...testSpec(),
        ...(await doRouteOf(askerRow.id, asked)),
        parkOnHeld: async () => await heldAnswers.parkOnHeld(askerRow.id, asked.id),
      }),
      { query: askerCli.fn },
    );
    live.set(askerRow.id, asker);
    await running(askerCli, asker);
    return { product, roleRow, asked, askerRow, asker, askerCli };
  }

  it("holds the batch rather than carding it, and tells the Do so", async () => {
    const { asked, asker, askerRow } = await anAsker();
    const result = JSON.parse(await asker.askQuestions(ASK as never));

    expect(result.held).toEqual(["Will you bring it?"]);
    expect(result.heldFor).toBe("ops manager");
    expect(result.answers).toEqual([]);
    expect(result.note).toContain("Nothing you asked of the ops manager has been taken on");
    expect(result.note).toContain("wait_for({ role: true })");
    expect(asker.status).not.toBe("awaiting_permission");
    expect(await payloads(askerRow.id, "permission_request")).toEqual([]);
    expect(await payloads(askerRow.id, "questions_held")).toEqual([
      { role: "ops manager", questions: ["Will you bring it?"] },
    ]);
    expect((await heldQuestionsFor(asked.id)).map((q) => [q.question, q.heldFor, q.deliveredTo])).toEqual([
      ["Will you bring it?", "ops_manager", null],
    ]);
    // Never a sitting's question either.
    expect(await openDeferredQuestionsFor(asked.id)).toEqual([]);

    // A refill resending it hears it is held again, and nothing is written twice.
    expect(JSON.parse(await asker.askQuestions(ASK as never)).held).toEqual(["Will you bring it?"]);
    expect(await heldQuestionsFor(asked.id)).toHaveLength(1);
  });

  /* AFK-13163: a Do moved to another pod lost what it held in memory. */
  it("tells a moved Do asking again that the batch is still held for the role it couldn't reach", async () => {
    const { asked, asker, askerCli, askerRow } = await anAsker();
    expect(JSON.parse(await asker.askQuestions(ASK as never)).held).toEqual(["Will you bring it?"]);
    askerCli.close();
    expect(await until(() => !isLiveStatus(asker.status))).toBe(true);
    live.delete(askerRow.id);
    const movedCli = new ScriptedCli();
    const moved = new LiveSession(
      askerRow.id,
      async () => ({
        ...testSpec(),
        ...(await doRouteOf(askerRow.id, asked)),
        parkOnHeld: async () => await heldAnswers.parkOnHeld(askerRow.id, asked.id),
      }),
      { query: movedCli.fn },
    );
    live.set(askerRow.id, moved);
    await running(movedCli, moved);
    const again = JSON.parse(await moved.askQuestions(ASK as never));
    expect(again).toMatchObject({ held: ["Will you bring it?"], heldFor: "ops manager" });
    expect(again.note).toContain("Nothing you asked of the ops manager has been taken on");
    expect(await payloads(askerRow.id, "questions_held")).toHaveLength(1);
    expect(await heldQuestionsFor(asked.id)).toHaveLength(1);
  });

  const opsRows = async (productId: string) =>
    (await listSessionsFor("product", productId)).filter((s) => s.job === "ops_manager");

  it("hands a held batch over once when two deliveries reach the role together (AFK-654)", async () => {
    const { asked, asker, roleRow } = await anAsker();
    expect(JSON.parse(await asker.askQuestions(ASK as never)).held).toEqual(["Will you bring it?"]);
    const roleCli = new ScriptedCli();
    const role = new LiveSession(roleRow.id, async () => testSpec(), { query: roleCli.fn });
    live.set(roleRow.id, role);
    await running(roleCli, role);
    await Promise.all([heldAnswers.deliverHeldTo(role), heldAnswers.deliverHeldTo(role)]);
    expect(await payloads(roleRow.id, "questions_routed")).toHaveLength(1);
    expect((await heldQuestionsFor(asked.id)).map((q) => q.deliveredTo)).toEqual([roleRow.id]);
    roleCli.close();
  });

  it("settles what it handed a role that ended before its delivery was watched (AFK-654)", async () => {
    const { asked, asker, roleRow } = await anAsker();
    expect(JSON.parse(await asker.askQuestions(ASK as never)).held).toEqual(["Will you bring it?"]);
    const roleCli = new ScriptedCli();
    const role = new LiveSession(roleRow.id, async () => testSpec(), { query: roleCli.fn });
    live.set(roleRow.id, role);
    await running(roleCli, role);
    // Rests between the hand-over and the watch, so no status reaches the watch.
    const send = role.sendPlatformMessage.bind(role);
    role.sendPlatformMessage = async (...args: Parameters<LiveSession["sendPlatformMessage"]>) => {
      await send(...args);
      roleCli.push(resultMessage());
      await until(() => role.status === "idle");
      roleCli.close();
      await until(() => role.status === "ended");
    };
    await heldAnswers.deliverHeldTo(role);
    expect(await until(async () => (await heldQuestionsFor(asked.id)).length === 0)).toBe(true);
  });

  /* AFK-4494: a restarted server's live map lacks the runners it spared
     until their hello, so a role holding a Do's question read as away: its
     rows were held again for the next start, and the park sweep revived or
     started the role beside the live one. Inside the grace neither door
     moves them; after the hello they stay with it; past the grace with no
     hello they go to the next start as before. */
  it("leaves what a spared role holds with it until it is adopted or its grace is out (AFK-4494)", async () => {
    const { product, asked, asker, roleRow } = await anAsker();
    await asker.askQuestions(ASK as never);
    failing = false;
    await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);
    expect((await heldQuestionsFor(asked.id)).map((q) => q.deliveredTo)).toEqual([roleRow.id]);
    const role = liveSessions.get(roleRow.id) as LiveSession;
    expect(isLiveStatus(role.status)).toBe(true);
    const before = spawned.length;

    // The restart: its runner outlived the server, which spared it at boot.
    live.delete(roleRow.id);
    spareForAdoption([roleRow.id]);
    routeHeard();
    try {
      await heldAnswers.settleHeldTo(roleRow.id);
      expect((await heldQuestionsFor(asked.id)).map((q) => q.deliveredTo)).toEqual([roleRow.id]);
      // A row waiting for delivery meanwhile reaches nobody.
      const [row] = await heldQuestionsFor(asked.id);
      await rehold(row.id, roleRow.id);
      await heldAnswers.deliverHeld(Date.now() + 2 * HELD_RETRY_MS);
      expect(spawned.length).toBe(before);
      expect(await opsRows(product.id)).toHaveLength(1);
      expect((await heldQuestionsFor(asked.id)).map((q) => q.deliveredTo)).toEqual([null]);

      // Its hello: adopted, and handed the row again by the next tick.
      live.set(roleRow.id, role);
      await heldAnswers.deliverHeld(Date.now() + 3 * HELD_RETRY_MS);
      expect((await heldQuestionsFor(asked.id)).map((q) => q.deliveredTo)).toEqual([roleRow.id]);
      await new Promise((r) => setTimeout(r, 600));
      expect((await heldQuestionsFor(asked.id)).map((q) => [q.deliveredTo, q.answeredAt])).toEqual([[roleRow.id, null]]);
      expect(spawned.length).toBe(before);
      expect(await opsRows(product.id)).toHaveLength(1);

      // A second restart, and no hello inside the grace: held for the next start.
      live.delete(roleRow.id);
      spareForAdoption([roleRow.id], Date.now() - 31_000);
      routeHeard(Date.now() - 31_000);
      await heldAnswers.settleHeldTo(roleRow.id);
      expect((await heldQuestionsFor(asked.id)).map((q) => q.deliveredTo)).toEqual([null]);
    } finally {
      spareForAdoption([]);
      live.set(roleRow.id, role);
    }
  });

  /* AFK-4494: `reach` waits out adoption as `wakeRole` does, so a Do's
     question to a role spared at boot reaches that session once adopted,
     rather than reviving its row beside the runner that still holds it. */
  it("routes a question to a spared role once it is adopted, reviving nothing meanwhile (AFK-4494)", async () => {
    const { product, asker, roleRow } = await anAsker();
    failing = false;
    const roleCli = new ScriptedCli();
    const role = new LiveSession(roleRow.id, async () => testSpec(), { query: roleCli.fn });
    live.set(roleRow.id, role);
    await running(roleCli, role);
    const before = spawned.length;
    live.delete(roleRow.id);
    spareForAdoption([roleRow.id]);
    routeHeard();
    try {
      const call = asker.askQuestions(ASK as never);
      await new Promise((r) => setTimeout(r, 600));
      expect(spawned.length).toBe(before);
      expect(await payloads(roleRow.id, "questions_routed")).toMatchObject([]);
      live.set(roleRow.id, role);
      expect(await until(async () => (await payloads(roleRow.id, "questions_routed")).length === 1)).toBe(true);
      void call;
    } finally {
      spareForAdoption([]);
      live.set(roleRow.id, role);
    }
    expect(spawned.length).toBe(before);
    expect(await opsRows(product.id)).toHaveLength(1);
    roleCli.close();
  });

  it("relaunches one row while the role's spawn keeps failing, and that row takes the batch once it succeeds (AFK-560)", async () => {
    const { product, asked, asker } = await anAsker({ revivable: false });
    failing = false;
    spawnFails = true;
    expect(JSON.parse(await asker.askQuestions(ASK as never)).held).toEqual(["Will you bring it?"]);
    expect(await opsRows(product.id)).toHaveLength(1);
    const [roleRow] = await opsRows(product.id);
    expect(roleRow.cliSessionId).toBeNull();

    // Each retry relaunches that row, errors, and holds the batch again.
    for (let i = 1; i <= 3; i++) {
      roleStartBackoffsRunForTests();
      await heldAnswers.deliverHeld(Date.now() + i * HELD_RETRY_MS);
      expect(await until(() => liveSessions.get(roleRow.id)?.status === "error")).toBe(true);
      expect(await until(async () => (await heldQuestionsFor(asked.id))[0]?.deliveredTo === null)).toBe(true);
    }
    expect((await opsRows(product.id)).map((s) => s.id)).toEqual([roleRow.id]);

    // A second routed question to the role reuses it too.
    const SECOND = { ...QUESTION, question: "And the other one?", header: "Other" };
    const second = JSON.parse(await asker.askQuestions({ questions: [SECOND], remaining_estimate: 0 } as never));
    expect(second.held).toEqual(["And the other one?"]);
    expect((await opsRows(product.id)).map((s) => s.id)).toEqual([roleRow.id]);

    // Once the spawn succeeds, the same row runs and is handed what is held.
    spawnFails = false;
    roleStartBackoffsRunForTests();
    await heldAnswers.deliverHeld(Date.now() + 10 * HELD_RETRY_MS);
    const cli = spawnedFor.get(roleRow.id)!;
    expect(await until(() => cli.prompts.some((p) => p.includes("Will you bring it?") && p.includes("And the other one?")))).toBe(true);
    expect(isLiveStatus(liveSessions.get(roleRow.id)!.status)).toBe(true);
    expect((await opsRows(product.id)).map((s) => [s.id, s.title])).toEqual([[roleRow.id, roleRow.title]]);
    expect((await heldQuestionsFor(asked.id)).map((q) => q.deliveredTo)).toEqual([roleRow.id, roleRow.id]);
  });

  it("holds an origin's forward to a role whose spawn fails before the route is recorded (AFK-560)", async () => {
    const product = await createProduct(`An unreachable role product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    // Not ops: a question marked ops never reaches the origin (AFK-4681).
    await setProductRole(product.id, "tech_lead", true);
    const asked = await createTodo(product.id, "Something only the tech lead can bring", BY_HUMAN);
    const ORIGIN = { sessionId: `origin-${n}`, ref: "EX-1", label: "EX-1" };
    const askerRow = await createSession("todo", asked.id, "Do", "do");
    const hooks = await doRouteOf(askerRow.id, asked);
    const askerCli = new ScriptedCli();
    const asker = new LiveSession(
      askerRow.id,
      async () => ({
        ...testSpec(),
        ...hooks,
        route: { ...hooks.route!, origin: true },
        reach: { ...hooks.reach, origin: async () => reached(ORIGIN) },
      }),
      { query: askerCli.fn },
    );
    live.set(askerRow.id, asker);
    await running(askerCli, asker);
    failing = false;
    spawnFails = true;

    const call = asker.askQuestions({ ...ASK, questions: [{ ...QUESTION, kind: "verification" }] } as never);
    await drain();
    expect(await until(() => asker.routedTo === ORIGIN.sessionId)).toBe(true);
    await asker.answerFromOrigin(ORIGIN, [{ question: "Will you bring it?", forward: true, why: "the tech lead's" }]);
    expect(JSON.parse(await call).held).toEqual(["Will you bring it?"]);
    expect((await heldQuestionsFor(asked.id)).map((q) => q.heldFor)).toEqual(["tech_lead"]);
    expect(await payloads(askerRow.id, "permission_request")).toEqual([]);
  });

  /* AFK-3605: a Do asked another product's role, whose fresh session errored
     at spawn on a wholly held pool. The batch was held with only the Do's
     product, delivered to the Do's own product's role of that job seconds
     later, and the Do was told it was for "this product's" role. */
  describe("on another product whose pool is wholly held", () => {
    /** The asker, and another product with the ops manager on whose pool is one subscription at its weekly limit. */
    async function anAskerAcross() {
      const env = await anAsker();
      const other = await createProduct(`A held pool product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      await setProductRole(other.id, "ops_manager", true);
      const held = await createAccount(`Held ${n}`, `/tokens/held-${n}`);
      const resetsAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
      await recordLimitReading({ accountId: held.id, window: "seven_day", resetsAt, utilization: 1 });
      await setPool({ kind: "product", id: other.id }, [{ accountId: held.id }]);
      const free = async () => {
        const account = await createAccount(`Free ${n}`, `/tokens/free-${n}`);
        await setPool({ kind: "product", id: other.id }, [{ accountId: held.id }, { accountId: account.id }]);
      };
      return { ...env, other, held, resetsAt, free };
    }
    const ACROSS = (productId: string) => ({ questions: [{ ...QUESTION, product: productId }], remaining_estimate: 0 });

    it("is held for that product's role, names it and its pool's hold, and reaches it only once an account there frees", async () => {
      const { product, roleRow, asked, asker, askerRow, other, held, resetsAt, free } = await anAskerAcross();
      // The other product's role is minted, and errors at spawn.
      failing = false;
      spawnFails = true;
      const started: string[] = [];
      const factory = sessionManager.liveSession;
      sessionManager.liveSession = (id, ...rest) => {
        started.push(id);
        return factory(id, ...rest);
      };

      const result = JSON.parse(await asker.askQuestions(ACROSS(other.id) as never));
      expect(result.held).toEqual([QUESTION.question]);
      expect(result.heldFor).toBe("ops manager");
      expect(result.heldForProduct).toBe(other.name);
      expect(result.note).toContain(`These questions are for ${other.name}'s ops manager, which can't start just now: every model account in its pool is held`);
      expect(result.note).toContain(`once an account in its pool frees, at ${resetWords(resetsAt)} at the earliest`);
      expect(result.note).not.toContain("this product's");
      expect(result.note).not.toContain(held.name);
      expect(await payloads(askerRow.id, "questions_held")).toEqual([
        { role: "ops manager", product: other.name, questions: [QUESTION.question] },
      ]);
      expect((await heldQuestionsFor(asked.id)).map((q) => [q.productId, q.heldOn, q.heldFor, q.deliveredTo])).toEqual([
        [product.id, other.id, "ops_manager", null],
      ]);

      // The park sweep, while the pool is held: nothing is started for the
      // asker's own product, no fresh session of the other's role is minted,
      // and the row stays undelivered. Only these products' sessions are
      // read: the factory sees every start in the process, and a late one
      // left by an earlier test, or the route's own relaunch of the row that
      // failed (AFK-560), is no hand-over (AFK-3619).
      const otherRows = (await opsRows(other.id)).length;
      await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);
      await drain();
      const ownStarted = (await Promise.all(started.map(getSession))).filter((r) => r?.attachId === product.id);
      expect(ownStarted).toEqual([]);
      expect(await opsRows(other.id)).toHaveLength(otherRows);
      expect((await heldQuestionsFor(asked.id)).map((q) => q.deliveredTo)).toEqual([null]);

      // An account frees: the next tick hands it to the other product's ops manager.
      await free();
      spawnFails = false;
      roleStartBackoffsRunForTests();
      await heldAnswers.deliverHeld(Date.now() + 2 * HELD_RETRY_MS);
      expect(await until(async () => (await heldQuestionsFor(asked.id))[0]?.deliveredTo !== null)).toBe(true);
      const to = (await getSession((await heldQuestionsFor(asked.id))[0].deliveredTo!))!;
      expect([to.altitude, to.attachId, to.job]).toEqual(["product", other.id, "ops_manager"]);
      expect(started).not.toContain(roleRow.id);
      const cli = spawnedFor.get(to.id)!;
      expect(await until(() => cli.prompts.some((p) => p.includes(QUESTION.question)))).toBe(true);
      expect(cli.prompts.find((p) => p.includes(QUESTION.question))).toContain(`**${asked.ref} asks you, from ${product.name}.**`);
    });

    it("says where nothing says when its pool frees that it goes once an account there does", async () => {
      const { asked, asker, other } = await anAskerAcross();
      failing = false;
      spawnFails = true;
      // A pool read that says nothing of when it frees.
      const read = vi.spyOn(roleWakes as unknown as { wakeHeld: (...a: unknown[]) => Promise<unknown> }, "wakeHeld").mockResolvedValue({ ok: false, reason: "held", why: "every model account in its pool is held", backAt: null });
      try {
        const result = JSON.parse(await asker.askQuestions(ACROSS(other.id) as never));
        expect(result.held).toEqual([QUESTION.question]);
        expect(result.note).toContain("They are handed to it once an account in its pool frees. ");
        expect(result.note).not.toContain("at the earliest");
        expect(result.note).not.toContain("this product's");
        expect((await heldQuestionsFor(asked.id)).map((q) => q.heldOn)).toEqual([other.id]);
      } finally {
        read.mockRestore();
      }
    });
  });

  it("parks a Do that ends its turn on what is held, naming the role", async () => {
    const { asked, asker, askerCli } = await anAsker();
    await asker.askQuestions(ASK as never);
    askerCli.push(resultMessage());
    expect(await until(async () => (await getTodo(asked.id))!.waitOn !== null)).toBe(true);
    expect((await getTodo(asked.id))!.waitOn).toEqual({ kind: "role", role: "ops manager" });
    expect((await getTodo(asked.id))!.restWhy).toBe("the ops manager's answer to: Bring it");
  });

  /* AFK-1106: the held rows go through the same plan as a live card, so a
     bad label is refused in the same words, AFK-285's hint and all, with
     nothing written. */
  it("refuses a bad label on what is held as a live card does, writing nothing", async () => {
    const { roleRow, asked, asker } = await anAsker();
    await asker.askQuestions(ASK as never);
    failing = false;
    await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);

    await expect(
      heldAnswers.answerFromOrigin(roleRow.id, asked.ref, [
        { question: "Bring it", labels: ["Other"], why: "meant the words" },
      ]),
    ).rejects.toThrow(
      /no option labelled "Other" — "Other" is the card's button for typed words.*every question is still out with you, so send the whole batch again\.$/,
    );
    expect((await heldQuestionsFor(asked.id)).map((q) => q.answeredAt)).toEqual([null]);
  });

  it("delivers it on a later try, and the role's answer reaches the Do as the role's", async () => {
    const { roleRow, asked, asker, askerRow } = await anAsker();
    await asker.askQuestions(ASK as never);

    failing = false;
    await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);
    expect(await payloads(roleRow.id, "questions_routed")).toMatchObject([
      { todo: asked.ref, questions: ["Will you bring it?"], held: true },
    ]);
    expect((await heldQuestionsFor(asked.id))[0].deliveredTo).toBe(roleRow.id);
    // Tried once: the next tick inside the retry window leaves it be.
    await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS + 1);
    expect(await payloads(roleRow.id, "questions_routed")).toHaveLength(1);

    const outcome = JSON.parse(
      await heldAnswers.answerFromOrigin(roleRow.id, asked.ref, [
        { question: "Bring it", labels: ["I'll bring it"], why: "the policy covers it" },
      ]),
    );
    expect(outcome.answered).toEqual(["Will you bring it?"]);
    expect(await heldQuestionsFor(asked.id)).toEqual([]);
    const [told] = await payloads(askerRow.id, "held_answered");
    expect(told).toEqual({
      todo: asked.ref,
      role: "ops manager",
      answers: [{ question: "Will you bring it?", labels: ["I'll bring it"], why: "the policy covers it" }],
    });
    expect(await payloads(askerRow.id, "origin_answered")).toHaveLength(1);
  });

  /* AFK-5298: a question held for a role used to be withdrawn once its todo
     closed, so a role whose start failed while it was held never saw it,
     and the next session of the role was refused its answer. */
  describe("once its todo closes before the role answers (AFK-5298)", () => {
    async function closedWhileHeld() {
      const w = await anAsker();
      await w.asker.askQuestions(ASK as never);
      live.delete(w.askerRow.id);
      await setTodoState(BY_PLATFORM, w.asked.id, "closed", "done");
      // The role's first start fails: the question is carried on, not withdrawn.
      await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);
      const [row] = await heldQuestionsFor(w.asked.id);
      expect(row).toMatchObject({ question: "Will you bring it?", deliveredTo: null, withdrawnAt: null });
      expect(row.card).toMatchObject({ proposal: { title: "Answer a closed Do's question: Will you bring it?", from: w.asked.ref, made: true } });
      failing = false;
      await heldAnswers.deliverHeld(Date.now() + 2 * HELD_RETRY_MS);
      expect((await heldQuestionsFor(w.asked.id))[0].deliveredTo).toBe(w.roleRow.id);
      expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes(`**${w.asked.ref} asked you, and has closed since.**`))))).toBe(true);
      return w;
    }

    it("reaches the next session of the role as a loose end, and its answer is written into the closed body", async () => {
      const { roleRow, asked } = await closedWhileHeld();
      const outcome = JSON.parse(
        await heldAnswers.answerFromOrigin(roleRow.id, asked.ref, [{ question: "Bring it", labels: ["I'll bring it"], why: "the policy covers it" }]),
      );
      expect(outcome.answered).toEqual(["Will you bring it?"]);
      expect(await heldQuestionsFor(asked.id)).toEqual([]);
      expect((await getTodo(asked.id))!.body).toMatch(/After close, .*"Answer a closed Do's question: Will you bring it\?" — .* says it already has a home: I'll bring it \(the policy covers it\)\. Nothing was filed\./);
      expect(await openDeferredQuestionsFor(asked.id)).toEqual([]);
    });

    it("goes to the user as a card to file or decline where the role sends it on, and is never filed by itself", async () => {
      const { roleRow, asked } = await closedWhileHeld();
      await heldAnswers.answerFromOrigin(roleRow.id, asked.ref, [{ question: "Bring it", forward: true, why: "the user's call" }]);
      const [card] = await openDeferredQuestionsFor(asked.id);
      expect(card).toMatchObject({ question: `${asked.ref} found this. File it as a todo on ${(await getProduct(asked.productId))!.name}?`, why: "the user's call" });
      expect((await getTodo(asked.id))!.body).not.toMatch(/filed as/);
    });

    it("goes to the user too where the role rests without settling it", async () => {
      const { roleRow, asked } = await closedWhileHeld();
      const roleCli = spawnedFor.get(roleRow.id)!;
      const role = liveSessions.get(roleRow.id)!;
      roleCli.push(initMessage(`cli-${roleRow.id}`));
      expect(await until(() => role.status === "running")).toBe(true);
      vi.useFakeTimers();
      roleCli.push(resultMessage());
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5_000);
      vi.useRealTimers();
      expect(await until(async () => (await openDeferredQuestionsFor(asked.id)).length === 1)).toBe(true);
      expect((await openDeferredQuestionsFor(asked.id))[0].why).toBe("it stopped without settling it");
      expect((await getTodo(asked.id))!.body).not.toMatch(/filed as/);
    });
  });

  /* AFK-1013: only the user's answers wait for a Do's turn to end; a role's
     carry none of the user's words, so they reach it mid-turn at once. */
  it("hands a mid-turn Do the role's answer at once, never holding it for the turn's end", async () => {
    const { roleRow, asked, asker, askerRow, askerCli } = await anAsker();
    await asker.askQuestions(ASK as never);
    failing = false;
    await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);
    expect(isMidTurn(asker.status)).toBe(true);
    await heldAnswers.answerFromOrigin(roleRow.id, asked.ref, [
      { question: "Bring it", labels: ["I'll bring it"], why: "the policy covers it" },
    ]);
    expect(await until(() => askerCli.prompts.some((p) => p.includes("I'll bring it")))).toBe(true);
    expect(isMidTurn(asker.status)).toBe(true);
    expect(await payloads(askerRow.id, "held_answered")).toHaveLength(1);
  });

  it("revives a parked Do with the role's answer, and a forward asks it to put the question to the user", async () => {
    const { roleRow, asked, asker, askerRow, askerCli } = await anAsker();
    await setSessionCliId(askerRow.id, `cli-${askerRow.id}`);
    await asker.askQuestions(ASK as never);
    askerCli.push(resultMessage());
    expect(await until(async () => (await getTodo(asked.id))!.waitOn !== null)).toBe(true);
    askerCli.close();
    expect(await until(() => !isLiveStatus(asker.status))).toBe(true);
    live.delete(askerRow.id);

    failing = false;
    await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);
    await heldAnswers.answerFromOrigin(roleRow.id, asked.ref, [
      { question: "Will you bring it?", forward: true, why: "the user's own act" },
    ]);
    // Due, not revived (AFK-589): the sweep revives it inside the caps.
    expect(liveSessions.get(askerRow.id)).toBeUndefined();
    expect((await getTodo(asked.id))!.waitMetAt).not.toBeNull();
    expect(await sessionRevives.reviveRest(asked.id)).toBeNull();
    const revived = liveSessions.get(askerRow.id);
    expect(revived).toBeDefined();
    const doCli = spawned[spawned.length - 1];
    expect(await until(() => doCli.prompts.some((p) => p.includes("sent these on")))).toBe(true);
    const message = doCli.prompts.find((p) => p.includes("sent these on"))!;
    expect(message).toContain("The ops manager has settled what was held for it");
    expect(message).toContain("marked `for_user`");
    // Reached by the role rung, not as the filer (AFK-4718): asked again, it is the user's.
    expect(await originForwardedQuestions(asked.id)).toEqual(new Map());
    expect((await getTodo(asked.id))!.waitOn).toBeNull();
  });

  it("hands what is held to a session of the role that starts, whoever starts it", async () => {
    const { product, asked, asker } = await anAsker();
    await asker.askQuestions(ASK as never);
    failing = false;
    const woke = await roleWakes.wakeRole({ altitude: "product", id: product.id }, "ops_manager", {
      label: "A cadence",
      task: platformText("Look around."),
      attended: false,
    });
    expect(woke.ok).toBe(true);
    const sessionId = (woke as { sessionId: string }).sessionId;
    expect(await payloads(sessionId, "questions_routed")).toMatchObject([
      { todo: asked.ref, questions: ["Will you bring it?"], held: true },
    ]);
  });

  it("forwards to the Do what a reached role rests on without settling", async () => {
    const { roleRow, asked, asker, askerRow } = await anAsker();
    await asker.askQuestions(ASK as never);
    failing = false;
    await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);
    const roleCli = spawned[spawned.length - 1];
    const role = liveSessions.get(roleRow.id)!;
    roleCli.push(initMessage(`cli-${roleRow.id}`));
    expect(await until(() => role.status === "running")).toBe(true);

    vi.useFakeTimers();
    roleCli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(0);
    expect(role.status).toBe("idle");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await heldQuestionsFor(asked.id)).toEqual([]);
    expect(await payloads(askerRow.id, "held_answered")).toEqual([
      {
        todo: asked.ref,
        role: "ops manager",
        answers: [{ question: "Will you bring it?", forwarded: true, why: "it stopped without settling it" }],
      },
    ]);
  });

  it("holds again what a reached role died on before it rested", async () => {
    const { roleRow, asked, asker } = await anAsker();
    await asker.askQuestions(ASK as never);
    failing = false;
    await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);
    const roleCli = spawned[spawned.length - 1];
    const role = liveSessions.get(roleRow.id)!;
    roleCli.fail(new Error("the CLI died"));
    expect(await until(() => !isLiveStatus(role.status))).toBe(true);
    expect(await until(async () => (await heldQuestionsFor(asked.id))[0]?.deliveredTo === null)).toBe(true);
    expect(await heldQuestionsFor(asked.id)).toHaveLength(1);
  });

  it("holds a live route's batch when the role it reached dies before it rests", async () => {
    const { roleRow, asked, asker, askerRow } = await anAsker();
    failing = false;
    const call = asker.askQuestions(ASK as never);
    await drain();
    expect(await until(() => asker.routedTo === roleRow.id)).toBe(true);
    const roleCli = spawned[spawned.length - 1];
    roleCli.fail(new Error("the CLI died"));

    const result = JSON.parse(await call);
    expect(result.held).toEqual(["Will you bring it?"]);
    expect(await payloads(askerRow.id, "permission_request")).toEqual([]);
    expect(await payloads(askerRow.id, "origin_forwarded")).toEqual([]);
    expect(await heldQuestionsFor(asked.id)).toHaveLength(1);
  });

  it("still cards the user where the forwarder holds the job itself", async () => {
    const product = await createProduct(`An unreachable role product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ops_manager", true);
    const opsRow = await createSession("product", product.id, "Ops", "ops_manager");
    const asked = await createTodo(product.id, "Ops filed this", { creator: "agent", sessionId: opsRow.id });
    // The forwarder's job, read off its row, is the one this batch wants:
    // the policy sends it on to the store and the card, never back.
    const { route, reach } = await doRouteOf("no-do", asked);
    const forwarderJob = await reach!.jobOf!(opsRow.id);
    expect(forwarderJob).toBe("ops_manager");
    expect(nextHop({ seat: route!, leg: "forward", sentBack: false, head: headOf(QUESTION), forwarderJob, findings: "none", parked: true })).toEqual({ to: "store" });
    expect(await heldQuestionsFor(asked.id)).toEqual([]);
  });

  it("still cards the user where no role is on for the kind and there is no product manager", async () => {
    const product = await createProduct(`An unreachable role product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ux_manager", true);
    const asked = await createTodo(product.id, "Nobody's", BY_HUMAN);
    const { route } = await doRouteOf("no-do", asked);
    expect(roleFor({ seat: route!, head: headOf(QUESTION) })).toBeNull();
    expect(await questionRoutes.routeToRole("no-do", asked.id, "product_manager", [QUESTION as never])).toEqual(NOBODY);
  });

  it("sends a kind architecture question to the product manager while the architect's Architecture isn't accepted, as though it were off (AFK-2427)", async () => {
    const product = await createProduct(`An unsigned architect ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    await setProductRole(product.id, "architect", true);
    const draft = await createDoc({ productId: product.id, roleJob: "architect" }, ARCHITECTURE_TITLE, "A draft nobody has accepted.");
    const asked = await createTodo(product.id, "Nobody's", BY_HUMAN);
    const kinded = { ...QUESTION, kind: "architecture" } as never;
    const head = headOf(kinded);
    // A Do's seat: the role it asks is the product manager, as with the architect off.
    expect(roleFor({ seat: (await doRouteOf("no-do", asked)).route!, head })).toBe("product_manager");
    expect(await questionRoutes.routeToRole("no-do", asked.id, "architect", [kinded])).toEqual(NOBODY);
    const asker = await createSession("product", product.id, "Exploration");
    expect(await questionRoutes.routeFromRole(asker.id, null, "architect", [kinded])).toEqual(NOBODY);
    // Across products: the product manager there, not the user here.
    const home = await createProduct(`An asking product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const across = [{ ...QUESTION, kind: "architecture", product: product.id }] as never;
    expect(await resolveAcross(home.id, across)).toEqual({ productId: product.id, job: "product_manager" });
    // Accepted, the architect takes them.
    await setDocAccepted(draft.id, true);
    expect(roleFor({ seat: (await doRouteOf("no-do", asked)).route!, head })).toBe("architect");
    expect(await resolveAcross(home.id, across)).toEqual({ productId: product.id, job: "architect" });
  });

  /*
   * AFK-5294: a batch that reached a role as the todo's filer — the origin
   * rung, not the hop — was forwarded to the user when the role's session
   * died before its first turn, so the Do built on without the role's answer.
   */
  describe("reached as the todo's filer", () => {
    const UNMARKED = { questions: [{ ...QUESTION, kind: undefined }], remaining_estimate: 0 };

    /** A Do on a todo filed by `filer`, a revivable session of the product. */
    async function aDoOnFiled(job?: "ops_manager") {
      const product = await createProduct(`A filing role product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      await setProductRole(product.id, "ops_manager", true);
      const filerRow = await createSession("product", product.id, job ? "Ops" : "Explore", job);
      await setSessionCliId(filerRow.id, `cli-${filerRow.id}`);
      const asked = await createTodo(product.id, "Filed by a session", { creator: "agent", sessionId: filerRow.id });
      await setTodoOnActivity(BY_PLATFORM, asked.id, true);
      const askerRow = await createSession("todo", asked.id, "Do", "do");
      const askerCli = new ScriptedCli();
      const asker = new LiveSession(
        askerRow.id,
        async () => ({
          ...testSpec(),
          ...(await doRouteOf(askerRow.id, asked)),
          parkOnHeld: async () => await heldAnswers.parkOnHeld(askerRow.id, asked.id),
        }),
        { query: askerCli.fn },
      );
      live.set(askerRow.id, asker);
      await running(askerCli, asker);
      failing = false;
      const call = asker.askQuestions(UNMARKED as never);
      await drain();
      expect(await until(() => asker.routedTo === filerRow.id)).toBe(true);
      // Reached by the origin rung: no hop, so a forward from it still gets its role look.
      expect(await payloads(askerRow.id, "questions_routed")).toEqual([]);
      const filerCli = spawnedFor.get(filerRow.id)!;
      return { product, filerRow, filerCli, filer: liveSessions.get(filerRow.id)!, asked, askerRow, asker, call };
    }

    it("holds the batch for the role when its session dies before its first turn, and the role's next session gets it", async () => {
      const { filerRow, filerCli, filer, asked, askerRow, call } = await aDoOnFiled("ops_manager");
      filerCli.fail(new Error("its runner died"));
      expect(await until(() => !isLiveStatus(filer.status))).toBe(true);

      const result = JSON.parse(await call);
      expect(result.held).toEqual([QUESTION.question]);
      expect(result.heldFor).toBe("ops manager");
      expect(await payloads(askerRow.id, "questions_held")).toEqual([{ role: "ops manager", questions: [QUESTION.question] }]);
      expect(await payloads(askerRow.id, "origin_forwarded")).toEqual([]);
      expect(await payloads(askerRow.id, "permission_request")).toEqual([]);
      expect(await openDeferredQuestionsFor(asked.id)).toEqual([]);
      expect((await heldQuestionsFor(asked.id)).map((q) => q.heldFor)).toEqual(["ops_manager"]);

      // The role's next session is handed it.
      roleStartBackoffsRunForTests();
      await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);
      // The first is the route that woke it; the second the held batch.
      expect(await until(async () => (await payloads(filerRow.id, "questions_routed")).length > 1)).toBe(true);
      expect((await payloads(filerRow.id, "questions_routed")).at(-1)).toMatchObject({
        todo: asked.ref,
        questions: [QUESTION.question],
        held: true,
      });
    });

    it("still forwards where the filer is an exploration, which no role waits on", async () => {
      const { filerCli, filer, asked, askerRow, call } = await aDoOnFiled();
      void call;
      filerCli.fail(new Error("its runner died"));
      expect(await until(() => !isLiveStatus(filer.status))).toBe(true);
      expect(await until(async () => (await payloads(askerRow.id, "origin_forwarded")).length > 0)).toBe(true);
      expect((await payloads(askerRow.id, "origin_forwarded"))[0]).toMatchObject({
        questions: [QUESTION.question],
        why: "it stopped without settling it",
        backstop: true,
      });
      expect(await payloads(askerRow.id, "questions_held")).toEqual([]);
      expect(await heldQuestionsFor(asked.id)).toEqual([]);
    });

    it("still forwards what a filing role rested on after the route, and so read, and left unsettled", async () => {
      const { filerRow, filerCli, filer, asked, askerRow, call } = await aDoOnFiled("ops_manager");
      void call;
      filerCli.push(initMessage(`cli-${filerRow.id}`));
      expect(await until(() => filer.status === "running")).toBe(true);
      vi.useFakeTimers();
      filerCli.push(resultMessage());
      await vi.advanceTimersByTimeAsync(0);
      expect(filer.status).toBe("idle");
      await vi.advanceTimersByTimeAsync(5_000);
      vi.useRealTimers();
      expect(await until(async () => (await payloads(askerRow.id, "origin_forwarded")).length > 0)).toBe(true);
      expect((await payloads(askerRow.id, "origin_forwarded"))[0]).toMatchObject({
        questions: [QUESTION.question],
        why: "it stopped without settling it",
      });
      expect(await payloads(askerRow.id, "questions_held")).toEqual([]);
      expect(await heldQuestionsFor(asked.id)).toEqual([]);
    });

    it("holds a loose end for the product manager the origin's forward reached, when it dies before it rests again", async () => {
      const product = await createProduct(`A filing role product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      await setProductRole(product.id, "product_manager", true);
      const filerRow = await createSession("product", product.id, "Explore");
      await setSessionCliId(filerRow.id, `cli-${filerRow.id}`);
      const asked = await createTodo(product.id, "Filed by an exploration", { creator: "agent", sessionId: filerRow.id });
      await setTodoOnActivity(BY_PLATFORM, asked.id, true);
      const askerRow = await createSession("todo", asked.id, "Do", "do");
      const askerCli = new ScriptedCli();
      const asker = new LiveSession(
        askerRow.id,
        async () => ({
          ...testSpec(),
          ...(await doRouteOf(askerRow.id, asked)),
          parkOnHeld: async () => await heldAnswers.parkOnHeld(askerRow.id, asked.id),
        }),
        { query: askerCli.fn },
      );
      live.set(askerRow.id, asker);
      await running(askerCli, asker);
      failing = false;
      const call = asker.askQuestions({
        questions: [{ question: "Truncation?", loose_end: true, options: [{ label: "File it", recommended: true }, { label: "Leave it" }] }],
        remaining_estimate: 0,
      } as never);
      void call;
      await drain();
      expect(await until(() => asker.routedTo === filerRow.id)).toBe(true);

      // The product manager rested after the batch went to the origin, and
      // before the origin's forward reached it: what it then holds is unread.
      const pmRow = await createSession("product", product.id, "A role", "product_manager");
      const pmCli = new ScriptedCli();
      const pm = new LiveSession(pmRow.id, async () => testSpec(), { query: pmCli.fn });
      live.set(pmRow.id, pm);
      await running(pmCli, pm);
      pmCli.push(resultMessage());
      expect(await until(() => pm.status === "idle")).toBe(true);
      await new Promise((r) => setTimeout(r, 5));

      const ref = (await getSession(filerRow.id))!.ref!;
      await asker.answerFromOrigin({ sessionId: filerRow.id, ref, label: ref }, [
        { question: "Truncation?", forward: true, why: "nothing my plan reaches" },
      ]);
      expect(await until(() => asker.routedTo === pmRow.id)).toBe(true);
      pmCli.fail(new Error("its runner died"));
      expect(await until(() => !isLiveStatus(pm.status))).toBe(true);

      expect(await until(async () => (await payloads(askerRow.id, "questions_held")).length > 0)).toBe(true);
      expect(await payloads(askerRow.id, "questions_held")).toEqual([{ role: "product manager", questions: ["Truncation?"] }]);
      expect((await heldQuestionsFor(asked.id)).map((q) => q.heldFor)).toEqual(["product_manager"]);
    });
  });

  /* AFK-4718: a question held for the ops manager that filed the todo, and
     forwarded by it to the Security lead, reached no Security lead: the Do
     was told it was the user's, and an ask in other words went back to the
     ops manager. Held for a filing role, it goes on past it as an origin's
     does, to the role its kind names. */
  describe("held for the role that filed the todo, and sent on", () => {
    const SECURITY = {
      question: "May the role take the card back?",
      header: "Take back",
      options: [{ label: "Yes", recommended: true }, { label: "No" }],
      kind: "security",
    };

    /**
     * A Do on a todo `filerJob` filed, whose question sat with the filer past
     * the bound and is held for it, then parked; or, with `park: false`,
     * left mid-turn in the life that held it (AFK-10633).
     */
    async function heldForFiler(filerJob: "ops_manager" | "product_manager", rolesOn: RoleJob[], question: typeof SECURITY | typeof QUESTION, { park = true, stillHeld, also }: { park?: boolean; stillHeld?: () => Promise<Set<string>>; also?: typeof SECURITY } = {}) {
      const product = await createProduct(`A held filer product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      for (const job of rolesOn) await setProductRole(product.id, job, true);
      const filerRow = await createSession("product", product.id, "A role", filerJob);
      await setSessionCliId(filerRow.id, `cli-${filerRow.id}`);
      const asked = await createTodo(product.id, "Filed by a role", { creator: "agent", sessionId: filerRow.id });
      await setTodoOnActivity(BY_PLATFORM, asked.id, true);
      const askerRow = await createSession("todo", asked.id, "Do", "do");
      await setSessionCliId(askerRow.id, `cli-${askerRow.id}`);
      const doSpec = async () => ({
        ...testSpec(),
        ...(await doRouteOf(askerRow.id, asked)),
        holdWith: async (qs: Parameters<typeof heldAnswers.holdWith>[2], holderId: string, images: Parameters<typeof heldAnswers.holdWith>[4], origin?: boolean) =>
          await heldAnswers.holdWith(askerRow.id, asked.id, qs, holderId, images, origin),
        parkOnHeld: async () => await heldAnswers.parkOnHeld(askerRow.id, asked.id),
        ...(stillHeld ? { stillHeld } : {}),
      });
      const askerCli = new ScriptedCli();
      const asker = new LiveSession(askerRow.id, doSpec, { query: askerCli.fn });
      live.set(askerRow.id, asker);
      await running(askerCli, asker);
      failing = false;
      const ask = { questions: also ? [question, also] : [question], remaining_estimate: 0 };
      const call = asker.askQuestions(ask as never);
      await drain();
      expect(await until(() => asker.routedTo === filerRow.id)).toBe(true);
      expect(await asker.parkStaleRoute(filerRow.id, Date.now() + ROUTE_PARK_MS)).toBe(true);
      expect(JSON.parse(await call).held).toEqual(ask.questions.map((q) => q.question));
      if (!park) return { product, filerRow, asked, askerRow, doSpec, ask, asker, askerCli };
      askerCli.push(resultMessage());
      expect(await until(async () => (await getTodo(asked.id))!.waitOn !== null)).toBe(true);
      askerCli.close();
      expect(await until(() => !isLiveStatus(asker.status))).toBe(true);
      live.delete(askerRow.id);
      return { product, filerRow, asked, askerRow, doSpec, ask, asker, askerCli };
    }

    /** The filer sends the held question on while the Do is still mid-turn in the life that held it, and the Do is told so (AFK-10633). */
    async function forwardedMidTurn(env: Awaited<ReturnType<typeof heldForFiler>>, header: string) {
      expect(isMidTurn(env.asker.status)).toBe(true);
      await heldAnswers.answerFromOrigin(env.filerRow.id, env.asked.ref, [{ question: header, forward: true, why: "not mine to settle" }]);
      expect(await until(async () => (await payloads(env.askerRow.id, "held_answered")).length === 1)).toBe(true);
      // Its line names no reader until the route says where it goes (AFK-11193).
      expect((await payloads(env.askerRow.id, "origin_forwarded")).at(-1)).toMatchObject({ held: true, askAgain: true });
      expect(isMidTurn(env.asker.status)).toBe(true);
      // Its next request, with the forward in hand, marks it heard (AFK-9860).
      await requestBegins(env.askerCli, env.askerRow.id, env.ask.questions[0].question);
      const call = env.asker.askQuestions(env.ask as never);
      await drain();
      // Wrapped, so awaiting this never awaits the call, which a route parks.
      return { call };
    }

    /** The parked Do revived by the sweep with what its filer settled, then back asking the same words. */
    async function toldAndAskingAgain(env: Awaited<ReturnType<typeof heldForFiler>>) {
      expect(await sessionRevives.reviveRest(env.asked.id)).toBeNull();
      const revivedCli = spawned[spawned.length - 1];
      expect(await until(() => revivedCli.prompts.some((p) => p.includes("has settled what was held for it")))).toBe(true);
      const told = { message: revivedCli.prompts.find((p) => p.includes("has settled what was held for it"))! };
      // The revive's own spec is the test's bare one: the Do asks again on one built with its route.
      const revived = liveSessions.get(env.askerRow.id)!;
      // It takes its turn on them, so they are told, then the test's own session stands in for it.
      revivedCli.push(initMessage(`cli-${env.askerRow.id}`));
      expect(await until(() => revived.status === "running")).toBe(true);
      // Its request, with them in hand, marks them heard (AFK-9860).
      await requestBegins(revivedCli, env.askerRow.id);
      revivedCli.push(resultMessage());
      expect(await until(() => !isMidTurn(revived.status))).toBe(true);
      revivedCli.close();
      expect(await until(() => !isLiveStatus(revived.status))).toBe(true);
      live.delete(env.askerRow.id);
      const cli = new ScriptedCli();
      const asker = new LiveSession(env.askerRow.id, env.doSpec, { query: cli.fn });
      live.set(env.askerRow.id, asker);
      await running(cli, asker);
      const call = asker.askQuestions(env.ask as never);
      await drain();
      return { told, asker, call };
    }

    it("goes on past the filing role to the Security lead its kind names, and to neither the user nor the filer again", async () => {
      const env = await heldForFiler("ops_manager", ["ops_manager", "security_lead"], SECURITY);
      const { filerRow, asked, askerRow } = env;
      expect((await heldQuestionsFor(asked.id)).map((q) => [q.heldFor, q.heldOrigin, q.deliveredTo])).toEqual([["ops_manager", true, filerRow.id]]);

      await heldAnswers.answerFromOrigin(filerRow.id, asked.ref, [
        { question: "Take back", forward: true, why: "the Security lead's to settle" },
      ]);
      expect(await originForwardedQuestions(asked.id)).toEqual(new Map([[SECURITY.question, "ops_manager"]]));

      const { told, asker, call } = await toldAndAskingAgain(env);
      expect(told.message).toContain("word for word and with the same `kind`");
      expect(told.message).toContain("they go on past the ops manager");
      expect(told.message).not.toContain("for_user");

      expect(await until(() => asker.routedTo !== null)).toBe(true);
      const holder = (await getSession(asker.routedTo!))!;
      expect(holder.job).toBe("security_lead");
      expect(holder.id).not.toBe(filerRow.id);
      // The filer heard it once, on the first route, and nothing reached the user.
      expect(await payloads(filerRow.id, "questions_routed")).toHaveLength(1);
      expect(await payloads(askerRow.id, "permission_request")).toEqual([]);
      expect(await openDeferredQuestionsFor(asked.id)).toEqual([]);
      void call;
    });

    /* AFK-13476: the filer names whose call it is, and the Do asking again reaches that role, over its own mark. */
    it("goes on to the role the filer's forward names, over the Do's own mark", async () => {
      const PLAN = { ...SECURITY, question: "Replay the roll on a real scheduler?", header: "Proof venue", kind: "product" };
      const env = await heldForFiler("ops_manager", ["ops_manager", "tech_lead"], PLAN);
      await heldAnswers.answerFromOrigin(env.filerRow.id, env.asked.ref, [
        { question: "Proof venue", forward: true, kind: "verification", why: "a proof's venue is the tech lead's" },
      ]);
      expect((await payloads(env.askerRow.id, "origin_forwarded")).at(-1)).toMatchObject({ held: true, kinds: { [PLAN.question]: "verification" } });

      const { asker, call } = await toldAndAskingAgain(env);
      expect(await until(() => asker.routedTo !== null)).toBe(true);
      expect((await getSession(asker.routedTo!))!.job).toBe("tech_lead");
      expect(await payloads(env.askerRow.id, "permission_request")).toEqual([]);
      void call;
    });

    /* AFK-11193: one the filer left unanswered goes back to be asked again, as its forward does. */
    it("marks a held question the filer left unanswered to be asked again", async () => {
      const LATER = { ...SECURITY, question: "And may it keep the card after?", header: "Keep it" };
      const env = await heldForFiler("ops_manager", ["ops_manager", "security_lead"], SECURITY, { also: LATER });
      await heldAnswers.answerFromOrigin(env.filerRow.id, env.asked.ref, [
        { question: "Take back", forward: true, why: "the Security lead's to settle" },
      ]);
      const sent = (await payloads(env.askerRow.id, "origin_forwarded")) as { questions: string[] }[];
      expect(sent.find((p) => p.questions[0] === LATER.question)).toMatchObject({
        held: true,
        askAgain: true,
        why: expect.stringContaining("did not answer it"),
      });
    });

    it("goes to the user where its kind names the filing role itself, never back to it", async () => {
      const PRODUCT = { ...QUESTION, question: "Which scope?", header: "Scope", kind: "product" };
      const env = await heldForFiler("product_manager", ["product_manager"], PRODUCT);
      const { filerRow, asked, askerRow } = env;
      await heldAnswers.answerFromOrigin(filerRow.id, asked.ref, [{ question: "Scope", forward: true, why: "the user's call" }]);

      const { asker, call } = await toldAndAskingAgain(env);
      expect(await until(async () => (await payloads(askerRow.id, "permission_request")).length > 0)).toBe(true);
      expect(asker.routedTo).toBeNull();
      expect(await payloads(filerRow.id, "questions_routed")).toHaveLength(1);
      expect((await listSessionsFor("product", env.product.id)).filter((s) => s.job === "product_manager")).toHaveLength(1);
      void call;
    });

    /* AFK-10633: the Do asked again in the life that held it, as the tell
       says to, and heard it was held for the filer that had just sent it on. */
    it("goes on past the filing role to the Security lead when asked again in the life that held it", async () => {
      const env = await heldForFiler("ops_manager", ["ops_manager", "security_lead"], SECURITY, { park: false });
      const { call } = await forwardedMidTurn(env, "Take back");
      expect(await until(() => env.asker.routedTo !== null && env.asker.routedTo !== env.filerRow.id)).toBe(true);
      expect((await getSession(env.asker.routedTo!))!.job).toBe("security_lead");
      expect(await payloads(env.asker.routedTo!, "questions_routed")).toHaveLength(1);
      expect(await payloads(env.filerRow.id, "questions_routed")).toHaveLength(1);
      expect(await payloads(env.askerRow.id, "permission_request")).toEqual([]);
      void call;
    });

    it("goes to the user when asked again in the life that held it, where its kind names the filing role", async () => {
      const PRODUCT = { ...QUESTION, question: "Which scope?", header: "Scope", kind: "product" };
      const env = await heldForFiler("product_manager", ["product_manager"], PRODUCT, { park: false });
      const { call } = await forwardedMidTurn(env, "Scope");
      expect(await until(async () => (await payloads(env.askerRow.id, "permission_request")).length > 0)).toBe(true);
      expect(env.asker.routedTo).toBeNull();
      expect(await payloads(env.filerRow.id, "questions_routed")).toHaveLength(1);
      void call;
    });

    it("still answers held, writing nothing, where what is still held can't be read", async () => {
      const env = await heldForFiler("ops_manager", ["ops_manager", "security_lead"], SECURITY, {
        park: false,
        stillHeld: async () => {
          throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
        },
      });
      const result = JSON.parse(await (await forwardedMidTurn(env, "Take back")).call);
      expect(result.held).toEqual([SECURITY.question]);
      expect(result.heldFor).toBe("the ops manager");
      expect(env.asker.routedTo).toBeNull();
      expect(await heldQuestionsFor(env.asked.id)).toEqual([]);
      expect(await openDeferredQuestionsFor(env.asked.id)).toEqual([]);
      expect(await payloads(env.filerRow.id, "questions_routed")).toHaveLength(1);
    });

    it("marks the hold of a filing role that died unread as the filer's, so its forward goes on past it too", async () => {
      const product = await createProduct(`A held filer product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      await setProductRole(product.id, "ops_manager", true);
      const filerRow = await createSession("product", product.id, "Ops", "ops_manager");
      await setSessionCliId(filerRow.id, `cli-${filerRow.id}`);
      const asked = await createTodo(product.id, "Filed by a role", { creator: "agent", sessionId: filerRow.id });
      await setTodoOnActivity(BY_PLATFORM, asked.id, true);
      const askerRow = await createSession("todo", asked.id, "Do", "do");
      const askerCli = new ScriptedCli();
      const asker = new LiveSession(askerRow.id, async () => ({ ...testSpec(), ...(await doRouteOf(askerRow.id, asked)) }), { query: askerCli.fn });
      live.set(askerRow.id, asker);
      await running(askerCli, asker);
      failing = false;
      // Unmarked, so it goes to the filer first, where one marked ops goes past it to the ops manager.
      const call = asker.askQuestions({ questions: [{ ...QUESTION, kind: undefined }], remaining_estimate: 0 } as never);
      await drain();
      expect(await until(() => asker.routedTo === filerRow.id)).toBe(true);
      spawnedFor.get(filerRow.id)!.fail(new Error("its runner died"));
      expect(JSON.parse(await call).heldFor).toBe("ops manager");
      expect((await heldQuestionsFor(asked.id)).map((q) => [q.heldFor, q.heldOrigin])).toEqual([["ops_manager", true]]);
    });
  });
});

/**
 * `SessionManager.routeLooseEndToProductManager` (AFK-343): `routeToRole`'s
 * shape with one difference — always the product manager, never
 * kind-classified — so what these cover is that difference and its own
 * refusals, calling it directly rather than rebuilding the whole
 * origin-forwards-it fixture: `forwardRouted`'s own decision to call it (and
 * only for a pure batch) is `session-manager.test.ts`'s "a loose end its
 * origin did not take" describe block above, against a stub; this is the
 * method that stub stands in for, reaching a real live-map session.
 */
/**
 * AFK-589: a Do whose routed questions sit with its origin past
 * `ROUTE_PARK_MS` holds them for it and parks, giving its slot back; the
 * origin still answers, and the answer is due for the ready sweep.
 */
/**
 * AFK-726. An event about a session written from outside it — an origin's
 * answer to a held question, a role readying a todo — goes through the live
 * session where there is one, so an open transcript is sent it then.
 */
describe("an event written from outside a live session", () => {
  it("reaches its viewers at once, and the store where nothing is live", async () => {
    const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
      .__harnessLiveSessions;
    const product = await createProduct(`Fanned out ${Math.random().toString(36).slice(2)}`);
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli, { attachId: product.id });
    live.set(id, session);
    await running(cli, session);
    const heard: SessionEvent[] = [];
    session.emitter.on("event", (e: SessionEvent) => heard.push(e));
    const event = await appendEvent(id, "origin_answered", { held: true });
    expect(heard).toContainEqual(event);
    live.delete(id);

    const quiet = await createSession("product", product.id, "not live");
    const stored = await appendEvent(quiet.id, "origin_answered", { held: true });
    expect((await listSessionEvents(quiet.id)).map((e) => e.seq)).toContain(stored.seq);
  });
});

describe("a routed ask that sits past the bound", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const QUESTION = {
    question: "Which scope?",
    header: "Scope",
    options: [{ label: "Narrow", recommended: true }, { label: "Wide" }],
  };
  const ASK = { questions: [QUESTION], remaining_estimate: 0 };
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
    vi.useRealTimers();
    delete process.env.AFK_ROUTE_PARK_MS;
  });

  /**
   * A live exploration that filed a todo, and a live Do on it whose questions
   * route there. `fromStore` reads what is held from the store too, as the
   * real Do's spec does (AFK-13163).
   */
  async function aDoAndItsOrigin({ job, elsewhere, clientId = PERSONAL_CLIENT_ID, fromStore }: { job?: "ops_manager"; elsewhere?: boolean; clientId?: string; fromStore?: boolean } = {}) {
    const product = await createProduct(`A slow origin product ${++n}`, { clientId });
    // A role on another product, as `routeAcross` reaches one (AFK-2383).
    const home = elsewhere ? await createProduct(`A role's own product ${++n}`, { clientId }) : product;
    const originRow = await createSession("product", home.id, "Explore", job);
    await setSessionCliId(originRow.id, `cli-${originRow.id}`);
    const originCli = new ScriptedCli();
    const origin = new LiveSession(originRow.id, async () => testSpec(), { query: originCli.fn });
    live.set(originRow.id, origin);
    await running(originCli, origin);
    const ref = (await getSession(originRow.id))!.ref!;
    const todo = await createTodo(product.id, "Asked of its origin", { creator: "agent", sessionId: originRow.id });
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const askerRow = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(askerRow.id, `cli-${askerRow.id}`);
    // Whether its hold waits for afk-tool, as the real Do's spec has it (AFK-7627).
    const { holdsOnlyByCommand, stillHeld, heldBy } = await TODO_MODES.do.spec(todo.id, askerRow.id);
    const spec = async () => ({
      ...testSpec(),
      holdsOnlyByCommand,
      ...(fromStore ? { stillHeld, heldBy } : {}),
      route: doSeat(),
      reach: { origin: async () => reached({ sessionId: originRow.id, ref, label: ref }) },
      holdWith: async (qs: Parameters<typeof heldAnswers.holdWith>[2], holderId: string, images: Parameters<typeof heldAnswers.holdWith>[4], origin?: boolean) =>
        await heldAnswers.holdWith(askerRow.id, todo.id, qs, holderId, images, origin),
      parkOnHeld: async () => await heldAnswers.parkOnHeld(askerRow.id, todo.id),
    });
    const askerCli = new ScriptedCli();
    const asker = new LiveSession(askerRow.id, spec, { query: askerCli.fn });
    live.set(askerRow.id, asker);
    await running(askerCli, asker);
    return { product, home, originRow, origin, originCli, ref, todo, askerRow, asker, askerCli, spec };
  }

  /** The Do asks, the bound runs, and it parks at its turn's end. */
  async function parked() {
    const env = await aDoAndItsOrigin();
    const call = env.asker.askQuestions(ASK as never);
    await drain();
    expect(await until(() => env.asker.routedTo === env.originRow.id)).toBe(true);
    expect(await env.asker.parkStaleRoute(env.originRow.id, Date.now() + ROUTE_PARK_MS)).toBe(true);
    const result = JSON.parse(await call);
    env.askerCli.push(resultMessage());
    expect(await until(async () => (await getTodo(env.todo.id))!.waitOn !== null)).toBe(true);
    env.askerCli.close();
    expect(await until(() => !isLiveStatus(env.asker.status))).toBe(true);
    live.delete(env.askerRow.id);
    return { ...env, result };
  }

  it("leaves it out with the origin until the bound has run", async () => {
    const { originRow, asker } = await aDoAndItsOrigin();
    void asker.askQuestions(ASK as never);
    await drain();
    expect(await until(() => asker.routedTo === originRow.id)).toBe(true);
    expect(await asker.parkStaleRoute(originRow.id, Date.now() + ROUTE_PARK_MS - 60_000)).toBe(false);
    expect(asker.routedTo).toBe(originRow.id);
  });

  it("holds it for the origin, resolves held, and parks the Do on the origin", async () => {
    const { result, originRow, ref, todo, askerRow } = await parked();
    expect(result.held).toEqual([QUESTION.question]);
    expect(result.heldFor).toBe(ref);
    expect(result.note).toContain("you give your slot back");
    expect(result.note).toContain("wait_for({ role: true })");
    expect((await heldQuestionsFor(todo.id)).map((q) => [q.heldFor, q.deliveredTo])).toEqual([["origin", originRow.id]]);
    expect((await heldQuestionsFor(todo.id))[0].deliveredAt).not.toBeNull();
    expect(await payloads(askerRow.id, "questions_held")).toEqual([{ role: ref, questions: [QUESTION.question], stale: true }]);
    expect(await payloads(askerRow.id, "permission_request")).toEqual([]);
    expect((await getTodo(todo.id))!.waitOn).toEqual({ kind: "origin", sessionId: originRow.id, name: ref });
    expect((await getTodo(todo.id))!.restWhy).toBe(`${ref}'s answer to: Scope`);
    expect(await heldAnswers.heldWait(todo.id)).toEqual({ kind: "origin", sessionId: originRow.id, name: ref });
  });

  it("parks by its own clock, which AFK_ROUTE_PARK_MS shortens", async () => {
    process.env.AFK_ROUTE_PARK_MS = "30";
    const { asker, originRow, todo } = await aDoAndItsOrigin();
    const result = JSON.parse(await asker.askQuestions(ASK as never));
    expect(result.held).toEqual([QUESTION.question]);
    expect((await heldQuestionsFor(todo.id))[0].deliveredTo).toBe(originRow.id);
  });

  /* AFK-7504: a call through afk-tool runs in a shell call, which can't wait on the route. */
  it("holds a call through afk-tool for the origin at once, never waiting out the bound", async () => {
    const { asker, originRow, ref, todo, askerRow } = await aDoAndItsOrigin();
    const result = JSON.parse(await viaCommand(() => asker.askQuestions(ASK as never)));
    expect(result.held).toEqual([QUESTION.question]);
    expect(result.heldFor).toBe(ref);
    expect(result.note).toMatch(/^These questions went to .*, and a call through afk-tool can't wait on its answer, so they are held for it/);
    expect(result.note).toContain("wait_for({ role: true })");
    expect((await heldQuestionsFor(todo.id)).map((q) => [q.heldFor, q.deliveredTo])).toEqual([["origin", originRow.id]]);
    expect(await payloads(askerRow.id, "permission_request")).toEqual([]);
    // Without the mark, the same ask waits on the route as it always has.
    const unmarked = await aDoAndItsOrigin();
    void unmarked.asker.askQuestions(ASK as never);
    await drain();
    expect(await until(() => unmarked.asker.routedTo === unmarked.originRow.id)).toBe(true);
    expect(await heldQuestionsFor(unmarked.todo.id)).toEqual([]);
  });

  it("lands the origin's later answer in the rows, due for the sweep, which revives the Do with it", async () => {
    const { originRow, ref, todo, askerRow } = await parked();
    const outcome = JSON.parse(
      await heldAnswers.answerFromOrigin(originRow.id, todo.ref, [
        { question: "Scope", labels: ["Narrow"], why: "the plan says so" },
      ]),
    );
    expect(outcome.answered).toEqual([QUESTION.question]);
    expect(liveSessions.get(askerRow.id)).toBeUndefined();
    expect(spawned).toHaveLength(0);
    expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
    expect(await owedAnswers.owesAnswers(todo.id)).toBe(true);

    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    const doCli = spawned[0];
    expect(await until(() => doCli.prompts.some((p) => p.includes("has settled what was held for it")))).toBe(true);
    const message = doCli.prompts.find((p) => p.includes("has settled"))!;
    expect(message).toContain(`${ref} has settled what was held for it on ${todo.ref}.`);
    expect(message).toContain('picked "Narrow"');
    expect(message).toContain("as the session that filed this todo");
    expect((await payloads(askerRow.id, "held_answered"))[0]).toMatchObject({ role: ref, origin: true });
    expect(await getTodo(todo.id)).toMatchObject({ waitOn: null, waitMetAt: null });
    expect(await owedAnswers.owesAnswers(todo.id)).toBe(false);
  });

  it("forwards what an origin rests on without settling, and asking again goes past it", async () => {
    const { originRow, originCli, origin, todo, askerRow } = await parked();
    vi.useFakeTimers();
    originCli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(0);
    expect(origin.status).toBe("idle");
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    expect(await heldQuestionsFor(todo.id)).toEqual([]);
    // Told at the sweep's revive, not here: the Do has parked.
    expect(await payloads(askerRow.id, "held_answered")).toEqual([]);
    expect((await untoldHeldAnswersFor(todo.id)).map((q) => [q.roleForwarded, q.why])).toEqual([
      [true, "it stopped without settling it"],
    ]);
    expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
    expect(await originForwardedQuestions(todo.id)).toEqual(new Map([[QUESTION.question, null]]));
    // Asked again, it does not go back to the origin it sat with; a new question still does.
    expect(await questionRoutes.routeToOrigin(askerRow.id, todo.id, [QUESTION as never])).toEqual(NOBODY);
    const fresh = { ...QUESTION, question: "And the name?", header: "Name" };
    expect(await questionRoutes.routeToOrigin(askerRow.id, todo.id, [fresh as never])).toMatchObject({ reached: { sessionId: originRow.id } });
  });

  it("never holds again for another session what an origin that died had", async () => {
    const { originCli, origin, todo } = await parked();
    originCli.fail(new Error("the CLI died"));
    expect(await until(() => !isLiveStatus(origin.status))).toBe(true);
    expect(await until(async () => (await heldQuestionsFor(todo.id)).length === 0)).toBe(true);
    expect((await untoldHeldAnswersFor(todo.id)).map((q) => q.roleForwarded)).toEqual([true]);
  });

  it("marks what sat with a role for the role's job, so a role that dies unread is waited for again", async () => {
    const { originRow, asker, todo } = await aDoAndItsOrigin({ job: "ops_manager" });
    void asker.askQuestions(ASK as never);
    await drain();
    expect(await until(() => asker.routedTo === originRow.id)).toBe(true);
    expect(await asker.parkStaleRoute(originRow.id, Date.now() + ROUTE_PARK_MS)).toBe(true);
    expect((await heldQuestionsFor(todo.id)).map((q) => [q.heldFor, q.heldOn, q.heldOrigin, q.deliveredTo])).toEqual([["ops_manager", null, true, originRow.id]]);
    expect(await heldAnswers.heldWait(todo.id)).toEqual({ kind: "role", role: "ops manager" });
  });

  /* AFK-13163: a Do's pod was preempted while its question was held for the
     ops manager, and the Do, back in a new pod, asked it again. It was
     held a second time, the ops manager's answer by header matched both
     copies and applied to neither, and both went back to the Do as the
     user's. */
  it("keeps one copy of a question a moved Do asks again while held, which one answer by header settles", async () => {
    const { originRow, asker, askerCli, askerRow, todo, spec } = await aDoAndItsOrigin({ job: "ops_manager", fromStore: true });
    const call = asker.askQuestions(ASK as never);
    await drain();
    expect(await until(() => asker.routedTo === originRow.id)).toBe(true);
    expect(await asker.parkStaleRoute(originRow.id, Date.now() + ROUTE_PARK_MS)).toBe(true);
    expect(JSON.parse(await call).held).toEqual([QUESTION.question]);
    // The pod goes, and what this life held in memory with it.
    askerCli.close();
    expect(await until(() => !isLiveStatus(asker.status))).toBe(true);
    live.delete(askerRow.id);

    const movedCli = new ScriptedCli();
    const moved = new LiveSession(askerRow.id, spec, { query: movedCli.fn });
    live.set(askerRow.id, moved);
    await running(movedCli, moved);
    // A route it took again would be held at once.
    process.env.AFK_ROUTE_PARK_MS = "30";
    const again = JSON.parse(await moved.askQuestions(ASK as never));
    expect(again).toMatchObject({ held: [QUESTION.question], heldFor: "the ops manager" });
    expect((await heldQuestionsFor(todo.id)).map((q) => q.deliveredTo)).toEqual([originRow.id]);
    // A refill: held as it was, and never routed or held again.
    expect(await payloads(askerRow.id, "questions_held")).toHaveLength(1);

    const outcome = JSON.parse(
      await heldAnswers.answerFromOrigin(originRow.id, todo.ref, [{ question: "Scope", labels: ["Narrow"], why: "the plan says so" }]),
    );
    expect(outcome).toMatchObject({ answered: [QUESTION.question], forwarded: [], notApplied: [] });
    expect(await heldQuestionsFor(todo.id)).toEqual([]);
    expect((await payloads(askerRow.id, "origin_answered")).map((p) => p.answer)).toEqual(["Narrow"]);
    expect(await payloads(askerRow.id, "origin_forwarded")).toEqual([]);
  });

  it("routes a moved Do's re-ask as before where what is held can't be read, holding no second copy", async () => {
    const { originRow, asker, askerCli, askerRow, todo, spec } = await aDoAndItsOrigin({ job: "ops_manager", fromStore: true });
    const call = asker.askQuestions(ASK as never);
    await drain();
    expect(await until(() => asker.routedTo === originRow.id)).toBe(true);
    expect(await asker.parkStaleRoute(originRow.id, Date.now() + ROUTE_PARK_MS)).toBe(true);
    await call;
    askerCli.close();
    expect(await until(() => !isLiveStatus(asker.status))).toBe(true);
    live.delete(askerRow.id);

    const movedCli = new ScriptedCli();
    const unread = async () => ({
      ...(await spec()),
      heldBy: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
      },
    });
    const moved = new LiveSession(askerRow.id, unread, { query: movedCli.fn });
    live.set(askerRow.id, moved);
    await running(movedCli, moved);
    process.env.AFK_ROUTE_PARK_MS = "30";
    expect(JSON.parse(await moved.askQuestions(ASK as never)).held).toEqual([QUESTION.question]);
    expect(await payloads(askerRow.id, "questions_held")).toHaveLength(2);
    expect(await heldQuestionsFor(todo.id)).toHaveLength(1);
  });

  /* AFK-13163: two holds racing still write a copy beside the first, as
     every held row written before the holds kept one copy is. */
  it("withdraws the copy beside a held question its holder settles, never forwarding it", async () => {
    const { originRow, todo, askerRow, product } = await parked();
    const [first] = await heldQuestionsFor(todo.id);
    const twin = await holdQuestion({
      productId: product.id,
      todoId: todo.id,
      sessionId: askerRow.id,
      question: QUESTION.question,
      header: "Scope again",
      options: QUESTION.options,
      heldFor: "origin",
      deliveredTo: originRow.id,
    });
    expect(twin.id).not.toBe(first.id);
    const outcome = JSON.parse(
      await heldAnswers.answerFromOrigin(originRow.id, todo.ref, [{ question: QUESTION.question, labels: ["Narrow"], why: "the plan says so" }]),
    );
    expect(outcome).toMatchObject({ answered: [QUESTION.question], forwarded: [], notApplied: [] });
    expect(await getDeferredQuestion(twin.id)).toMatchObject({ answeredAt: null, withdrawnReason: HELD_TWIN });
    expect(await payloads(askerRow.id, "origin_forwarded")).toEqual([]);
  });

  /* AFK-2383: a batch that sat with another product's role was held with
     only the Do's product, so a role that died unread had it re-held for
     the Do's own product's role of that job. */
  it("waits again for another product's role, not its own product's, when that role dies unread", async () => {
    const { product, home, originRow, originCli, origin, asker, todo } = await aDoAndItsOrigin({ job: "ops_manager", elsewhere: true });
    await setProductRole(product.id, "ops_manager", true);
    await setProductRole(home.id, "ops_manager", true);
    void asker.askQuestions(ASK as never);
    await drain();
    expect(await until(() => asker.routedTo === originRow.id)).toBe(true);
    expect(await asker.parkStaleRoute(originRow.id, Date.now() + ROUTE_PARK_MS)).toBe(true);
    expect((await heldQuestionsFor(todo.id)).map((q) => [q.productId, q.heldOn, q.heldFor])).toEqual([
      [product.id, home.id, "ops_manager"],
    ]);

    originCli.fail(new Error("the CLI died"));
    expect(await until(() => !isLiveStatus(origin.status))).toBe(true);
    expect(await until(async () => (await heldQuestionsFor(todo.id))[0]?.deliveredTo === null)).toBe(true);

    await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);
    expect(await until(async () => (await heldQuestionsFor(todo.id))[0]?.deliveredTo === originRow.id)).toBe(true);
    const cli = spawned[spawned.length - 1];
    expect(await until(() => cli.prompts.some((p) => p.includes(QUESTION.question)))).toBe(true);
    const message = cli.prompts.find((p) => p.includes(QUESTION.question))!;
    expect(message).toContain(`**${todo.ref} asks you, from ${product.name}.**`);
    expect(message).not.toContain("read_auto_mode");
    // Nothing went to, or was started for, the Do's own product's ops manager.
    expect((await listSessionsFor("product", product.id)).filter((s) => s.job === "ops_manager")).toEqual([]);
  });

  /* AFK-1962: a role woken for a routed batch met its account's usage
     window two seconds in, rested waiting on it, and the backstop sent the
     batch back as "it stopped without settling it", steering the Do to put
     an ops call to the user. It waits for the window instead. */
  describe("with a role waiting on its account's usage window", () => {
    async function anAccount(name: string) {
      const dir = mkdtempSync(path.join(tmpdir(), "afk-window-"));
      writeFileSync(path.join(dir, "test.token"), "sk-ant-oat01-test\n", { mode: 0o600 });
      return await createAccount(`${name} ${++n}`, path.join(dir, "test.token"));
    }
    async function aLimitedRole() {
      // Its client runs on the account it is marked on (AFK-2657): marked on
      // another, nothing would hold it.
      const account = await anAccount("Windowed");
      const client = await createClient(`Windowed ${n}`);
      await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
      const env = await aDoAndItsOrigin({ job: "ops_manager", clientId: client.id });
      const until = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
      const call = env.asker.askQuestions(ASK as never);
      await drain();
      expect(await until_(() => env.asker.routedTo === env.originRow.id)).toBe(true);
      // Its turn on them meets the window, and it rests waiting on it: the
      // mark that turn writes as it ends.
      env.originCli.push(resultMessage());
      expect(await until_(() => env.origin.status === "idle")).toBe(true);
      await markSessionLimited(env.originRow.id, account.id, until);
      return { ...env, account, client, until, call };
    }
    const until_ = until;

    it("holds what is out with it, saying it waits on the window, rather than forwarding it", async () => {
      const { originRow, asker, askerRow, todo, account, call } = await aLimitedRole();
      reachRun.settleRoutesTo(originRow.id);
      const result = JSON.parse(await call);
      expect(result.held).toEqual([QUESTION.question]);
      expect(result.answers).toEqual([]);
      expect(result.sentOn).toBeUndefined();
      expect(result.note).toContain(`waits on ${account.name}'s usage window, until`);
      expect(result.note).toContain("not a forward");
      expect(result.note).toContain("wait_for({ role: true })");
      expect(asker.routedTo).toBeNull();
      expect(await payloads(askerRow.id, "origin_forwarded")).toEqual([]);
      expect((await heldQuestionsFor(todo.id)).map((q) => [q.heldFor, q.deliveredTo])).toEqual([["ops_manager", originRow.id]]);
    });

    it("keeps what is held with it through its rest, and forwards it only once a woken turn rests unsettled", async () => {
      const { originRow, originCli, origin, todo, askerRow, account, call } = await aLimitedRole();
      reachRun.settleRoutesTo(originRow.id);
      await call;
      // At rest on the window: the held rows' backstop leaves them be.
      await heldAnswers.settleHeldTo(originRow.id);
      expect((await heldQuestionsFor(todo.id)).map((q) => q.deliveredTo)).toEqual([originRow.id]);
      expect(await untoldHeldAnswersFor(todo.id)).toEqual([]);

      // The window resets: the sweep wakes it, and its mark is lifted.
      expect(await sessionRevives.wakeAfterLimit(originRow.id, account.name)).toBe(true);
      expect(await until(() => originCli.prompts.some((p) => p.includes("usage window has reset")))).toBe(true);
      // That turn rests without settling them: now they are sent back.
      vi.useFakeTimers();
      originCli.push(resultMessage());
      await vi.advanceTimersByTimeAsync(0);
      expect(origin.status).toBe("idle");
      await vi.advanceTimersByTimeAsync(5_000);
      vi.useRealTimers();
      expect(await until(async () => (await heldQuestionsFor(todo.id)).length === 0)).toBe(true);
      // The Do is still live here, so it hears it at once.
      expect(await until(async () => (await payloads(askerRow.id, "held_answered")).length === 1)).toBe(true);
      expect((await payloads(askerRow.id, "held_answered"))[0]).toMatchObject({
        answers: [{ question: QUESTION.question, forwarded: true, why: "it stopped without settling it" }],
      });
    });

    it("lands the role's answer after the reset in the held rows", async () => {
      const { originRow, todo, askerRow, account, call } = await aLimitedRole();
      reachRun.settleRoutesTo(originRow.id);
      await call;
      expect(await sessionRevives.wakeAfterLimit(originRow.id, account.name)).toBe(true);
      const outcome = JSON.parse(
        await heldAnswers.answerFromOrigin(originRow.id, todo.ref, [{ question: "Scope", labels: ["Narrow"], why: "the policy covers it" }]),
      );
      expect(outcome.answered).toEqual([QUESTION.question]);
      expect(await heldQuestionsFor(todo.id)).toEqual([]);
      expect(await until(async () => (await payloads(askerRow.id, "held_answered")).length === 1)).toBe(true);
      expect((await payloads(askerRow.id, "held_answered"))[0]).toMatchObject({
        answers: [{ question: QUESTION.question, labels: ["Narrow"], why: "the policy covers it" }],
      });
    });

    /* AFK-2657: the client moved to an account with room while the role
       waited on the old one's window, and the role went on waiting, live on
       the old account, holding the Do's questions until the old reset. */
    it("is woken on its client's new account, keeping what is held with it and parking the Do on its answer", async () => {
      const { originRow, origin, originCli, todo, asker, askerCli, askerRow, account, client, call } = await aLimitedRole();
      reachRun.settleRoutesTo(originRow.id);
      expect(JSON.parse(await call).held).toEqual([QUESTION.question]);
      // The Do parks on the role, in the words `heldWindow` gave it.
      askerCli.push(resultMessage());
      expect(await until(async () => (await getTodo(todo.id))!.waitOn !== null)).toBe(true);
      const on = (await getTodo(todo.id))!.waitOn!;
      await setTodoWait(BY_PLATFORM, todo.id, { on, why: "held until its account's window resets, 17:00 UTC" });
      askerCli.close();
      expect(await until(() => !isLiveStatus(asker.status))).toBe(true);
      live.delete(askerRow.id);
      expect(origin.runningAccountId).toBe(account.id);

      const fresh = await anAccount("Roomy");
      await setPool({ kind: "client", id: client.id }, [{ accountId: fresh.id }]);
      expect(await sessionRevives.wakeAfterLimit(originRow.id, account.name, fresh.name)).toBe(true);
      // The old process is taken rather than told in place, and a new one
      // comes up on the new account to hear it.
      expect(isLiveStatus(origin.status)).toBe(false);
      expect(originCli.prompts.some((p) => p.includes("now runs on"))).toBe(false);
      const revived = live.get(originRow.id)!;
      expect(revived).not.toBe(origin);
      expect(await until(() => spawned.at(-1)?.prompts.some((p) => p.includes(`now runs on ${fresh.name}`)) ?? false)).toBe(true);
      expect(revived.runningAccountId).toBe(fresh.id);
      expect((await listLimitedSessions()).filter((s) => s.id === originRow.id)).toEqual([]);
      // Nothing held was settled by the stop: the role still has the
      // questions, and the Do still waits on its answer, now in the
      // platform's words rather than the window's.
      await drain();
      expect((await heldQuestionsFor(todo.id)).map((q) => [q.heldFor, q.deliveredTo])).toEqual([["ops_manager", originRow.id]]);
      expect(await untoldHeldAnswersFor(todo.id)).toEqual([]);
      const parked = (await getTodo(todo.id))!;
      expect(parked.waitOn).toEqual(on);
      expect(parked.restWhy).toBe("the ops manager's answer to: Scope");
    });

    /* AFK-7497: the pool had room on another account, so the mark no
       longer held, and the 5-second settle forwarded the held rows in the
       seconds before the sweep's move, which then replayed the batch to a
       role with nothing out with it. */
    it("keeps what is held with it while its pool has room elsewhere, until the sweep moves it", async () => {
      const { originRow, origin, todo, account, client, call } = await aLimitedRole();
      reachRun.settleRoutesTo(originRow.id);
      await call;
      const fresh = await anAccount("Roomy");
      await setPool({ kind: "client", id: client.id }, [{ accountId: fresh.id }]);
      expect(origin.runningAccountId).toBe(account.id);
      expect(await sessionAccounts.windowHolding(originRow.id)).toContain(account.name);
      await heldAnswers.settleHeldTo(originRow.id);
      expect((await heldQuestionsFor(todo.id)).map((q) => q.deliveredTo)).toEqual([originRow.id]);
      expect(await untoldHeldAnswersFor(todo.id)).toEqual([]);
    });

    /* AFK-10014: the sweep moved a role cut off by its window to another
       account, and the held rows' settle, read as the new process started,
       found the role alive and forwarded rows it never had a turn on. */
    it("keeps what is held with a role the sweep moved until the new process rests", async () => {
      const { originRow, origin, todo, askerRow, account, client, call } = await aLimitedRole();
      reachRun.settleRoutesTo(originRow.id);
      await call;
      const fresh = await anAccount("Roomy");
      await setPool({ kind: "client", id: client.id }, [{ accountId: fresh.id }]);
      expect(await sessionRevives.wakeAfterLimit(originRow.id, account.name, fresh.name)).toBe(true);
      const revived = live.get(originRow.id)!;
      expect(revived).not.toBe(origin);
      expect(isLiveStatus(revived.status) && revived.status !== "idle").toBe(true);
      // The settle the old process's rest armed lands now: the mark is lifted.
      await heldAnswers.settleHeldTo(originRow.id);
      expect((await heldQuestionsFor(todo.id)).map((q) => q.deliveredTo)).toEqual([originRow.id]);
      expect(await payloads(askerRow.id, "held_answered")).toEqual([]);
      // The new process's own rest, unsettled, sends them back.
      vi.useFakeTimers();
      spawned.at(-1)!.push(resultMessage());
      await vi.advanceTimersByTimeAsync(0);
      expect(revived.status).toBe("idle");
      await vi.advanceTimersByTimeAsync(5_000);
      vi.useRealTimers();
      expect(await until(async () => (await payloads(askerRow.id, "held_answered")).length === 1)).toBe(true);
    });

    /* AFK-10014: rows held with a role mid-turn, whose turn its window then
       cut, were forwarded when the platform ended it before the sweep moved
       it: its pool had room elsewhere, so the mark no longer held, and the
       cut rest read as its look. */
    it("holds again for its next session what a role ended on its window never read", async () => {
      process.env.AFK_ROUTE_PARK_MS = "30";
      const account = await anAccount("Windowed");
      const client = await createClient(`Windowed ${n}`);
      await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
      const { originRow, originCli, origin, asker, askerRow, todo } = await aDoAndItsOrigin({ job: "ops_manager", clientId: client.id });
      // Held with it while it is mid-turn.
      expect(JSON.parse(await asker.askQuestions(ASK as never)).held).toEqual([QUESTION.question]);
      expect((await heldQuestionsFor(todo.id)).map((q) => q.deliveredTo)).toEqual([originRow.id]);
      // That turn meets the window, and the pool has room on another account.
      originCli.push(resultMessage());
      expect(await until(() => origin.status === "idle")).toBe(true);
      await markSessionLimited(originRow.id, account.id, new Date(Date.now() + 3 * 60 * 60_000).toISOString());
      const fresh = await anAccount("Roomy");
      await setPool({ kind: "client", id: client.id }, [{ accountId: fresh.id }]);
      originCli.close();
      expect(await until(() => !isLiveStatus(origin.status))).toBe(true);
      expect(await until(async () => (await heldQuestionsFor(todo.id))[0]?.deliveredTo === null)).toBe(true);
      expect((await heldQuestionsFor(todo.id)).map((q) => q.heldFor)).toEqual(["ops_manager"]);
      expect(await payloads(askerRow.id, "held_answered")).toEqual([]);
    });

    it("forwards what is held with it once it runs on another account than its mark names", async () => {
      const { originRow, todo, askerRow, call } = await aLimitedRole();
      reachRun.settleRoutesTo(originRow.id);
      await call;
      // Marked on an account it no longer runs on, while its own has room.
      const other = await anAccount("Elsewhere");
      await markSessionLimited(originRow.id, other.id, new Date(Date.now() + 60 * 60_000).toISOString());
      expect(await sessionAccounts.windowHolding(originRow.id)).toBeNull();
      await heldAnswers.settleHeldTo(originRow.id);
      expect(await until(async () => (await heldQuestionsFor(todo.id)).length === 0)).toBe(true);
      expect(await until(async () => (await payloads(askerRow.id, "held_answered")).length === 1)).toBe(true);
    });

    it("leaves a role on the account it was marked on waiting, whatever else the client does", async () => {
      const { originRow, todo, call } = await aLimitedRole();
      reachRun.settleRoutesTo(originRow.id);
      await call;
      await heldAnswers.settleHeldTo(originRow.id);
      expect((await heldQuestionsFor(todo.id)).map((q) => q.deliveredTo)).toEqual([originRow.id]);
      expect(await untoldHeldAnswersFor(todo.id)).toEqual([]);
    });

    it("forwards as before once nothing holds it", async () => {
      const { originRow, asker, askerRow, todo } = await aLimitedRole();
      const { clearSessionLimited } = await import("@/lib/store/bound/sessions");
      await clearSessionLimited(originRow.id);
      reachRun.settleRoutesTo(originRow.id);
      expect(await until(() => asker.routedTo === null)).toBe(true);
      expect((await payloads(askerRow.id, "origin_forwarded")).map((p) => (p as { why: string }).why)).toEqual(["it stopped without settling it"]);
      expect(await heldQuestionsFor(todo.id)).toEqual([]);
    });
  });
});

describe("routeLooseEndToProductManager", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const FINDING = {
    question: "Truncation?",
    loose_end: true,
    options: [{ label: "File it", recommended: true }, { label: "Leave it" }],
  };
  let n = 0;

  it("reaches a booted product manager with the finding's own message", async () => {
    const product = await createProduct(`A PM product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const pmRow = await createSession("product", product.id, "A role", "product_manager");
    const pmCli = new ScriptedCli();
    const pm = new LiveSession(pmRow.id, async () => testSpec(), { query: pmCli.fn });
    live.set(pmRow.id, pm);
    await running(pmCli, pm);
    const asked = await createTodo(product.id, "Something to ask about", BY_HUMAN);

    const origin = await questionRoutes.routeLooseEndToProductManager("do-1", asked.id, [FINDING] as never);
    expect(origin).toMatchObject({ reached: { sessionId: pmRow.id, ref: pmRow.ref } });
    expect(await payloads(pmRow.id, "questions_routed")).toMatchObject([
      { todo: asked.ref, questions: ["Truncation?"], looseEnd: true },
    ]);
  });

  /**
   * AFK-423: the product manager's own move 3 ("not the product's work")
   * forwards through the very call this method answers, so without this
   * refusal a role would route its own decline back to itself rather than
   * settling `NOT_MINE` — "never back to who forwarded" (AFK-392), by job
   * rather than by session id. The route policy refuses it on the job its
   * `jobOf` transport reads off the forwarder's row (AFK-1105).
   */
  it("refuses to route back to the product manager that is itself forwarding", async () => {
    const product = await createProduct(`A PM product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const pmRow = await createSession("product", product.id, "A role", "product_manager");
    const pmCli = new ScriptedCli();
    const pm = new LiveSession(pmRow.id, async () => testSpec(), { query: pmCli.fn });
    live.set(pmRow.id, pm);
    await running(pmCli, pm);
    const asked = await createTodo(product.id, "Something to ask about", BY_HUMAN);

    const { route, reach } = await doRouteOf("do-1", asked);
    const facts = { seat: route!, leg: "forward" as const, sentBack: false, head: null, findings: "pure" as const, parked: true };
    expect(nextHop({ ...facts, forwarderJob: await reach!.jobOf!(pmRow.id) })).toEqual({ to: "settle" });
    // Unaffected where the forwarder is something other than the product
    // manager itself — an ordinary origin forwarding it for the first time.
    expect(nextHop({ ...facts, forwarderJob: await reach!.jobOf!("origin-1") })).toEqual({ to: "looseEnd" });
  });

  // AFK-692: another product's product manager filed the todo and forwards
  // the finding; this product's product manager has not had its look.
  it("reaches this product's product manager where another product's is forwarding", async () => {
    const elsewhere = await createProduct(`A PM product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(elsewhere.id, "product_manager", true);
    const theirs = await createSession("product", elsewhere.id, "A role", "product_manager");
    const product = await createProduct(`A PM product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const pmRow = await createSession("product", product.id, "A role", "product_manager");
    const pmCli = new ScriptedCli();
    const pm = new LiveSession(pmRow.id, async () => testSpec(), { query: pmCli.fn });
    live.set(pmRow.id, pm);
    await running(pmCli, pm);
    const asked = await createTodo(product.id, "Something theirs filed", { creator: "agent", sessionId: theirs.id });

    const { reach } = await doRouteOf("do-1", asked);
    expect(await reach!.jobOf!(theirs.id)).toBeNull();
    expect(await reach!.looseEnd!([FINDING] as never)).toMatchObject({ reached: { sessionId: pmRow.id } });
  });

  it("refuses off a product with no product manager", async () => {
    const off = await createProduct(`A PM product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const askedOff = await createTodo(off.id, "Something to ask about", BY_HUMAN);
    expect(await questionRoutes.routeLooseEndToProductManager("do-1", askedOff.id, [FINDING] as never)).toEqual(NOBODY);
  });

  /* AFK-556: `routeToRole`'s first start, for a loose end. */
  it("starts the product manager's first session where none has ever run", async () => {
    const realFactory = sessionManager.liveSession;
    sessionManager.liveSession = (id) => new LiveSession(id, async () => testSpec(), { query: new ScriptedCli().fn });
    try {
      const on = await createProduct(`A PM product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
      await setProductRole(on.id, "product_manager", true);
      const askedOn = await createTodo(on.id, "Something to ask about", BY_HUMAN);
      const origin = await questionRoutes.routeLooseEndToProductManager("do-1", askedOn.id, [FINDING] as never);
      const rows = (await listSessionsFor("product", on.id)).filter((s) => s.job === "product_manager");
      expect(rows).toHaveLength(1);
      expect(origin).toMatchObject({ reached: { sessionId: rows[0].id, ref: rows[0].ref, role: "product manager" } });
      expect(rows[0].title).toMatch(new RegExp(`^Loose ends from ${askedOn.ref} · `));
      expect(await payloads(rows[0].id, "questions_routed")).toMatchObject([
        { todo: askedOn.ref, questions: ["Truncation?"], looseEnd: true },
      ]);
      expect(liveSessions.get(rows[0].id)!.revivedBy).toEqual(new Set(["do-1"]));
    } finally {
      sessionManager.liveSession = realFactory;
    }
  });
});

/**
 * The manager's half of the route (AFK-178, tested at AFK-183).
 *
 * `watchRoute` arms two listener-and-timer machines that nothing above the
 * manager can reach: the **backstop**, which brings questions back to the user
 * when an origin stops answering them, and the **put-back**, which ends an
 * origin the route woke once nothing holds it awake. Neither ran live — the
 * scratch origin AFK-178 verified against ended itself before either could
 * fire — and the put-back's one action is `endAfterTurn` on a conversation a
 * human may be sitting in.
 *
 * Driven through `sessionManager.liveSession`, the factory `launch` and
 * `revive` build through, because a revival is where `revivedBy` is set and
 * revivals are the manager's to make. The store underneath is the real one:
 * the todo, the origin's row and its resume handle are written, and
 * `routeToOrigin` reads them rather than a mock.
 */
describe("the route's backstop and put-back", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const QUESTION = { question: "Cap?", options: [{ label: "40", recommended: true }, { label: "80" }] };
  const ASK = { questions: [QUESTION], remaining_estimate: 0 };
  /** `ROUTE_SETTLE_MS`, which the module keeps to itself. */
  const SETTLE_MS = 5_000;
  let n = 0;

  /** The CLIs the manager's factory has handed out, oldest first. */
  let spawned: ScriptedCli[];
  const realFactory = sessionManager.liveSession;

  beforeEach(() => {
    spawned = [];
    // The spec factory the manager hands over is dropped: a revived todo
    // session's builds a whole product spec off disk, and nothing here is
    // about what a revival is briefed with.
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(id, async () => testSpec(), { query: cli.fn });
    };
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
    vi.useRealTimers();
  });

  /**
   * A product, and a dead session on a todo of its own — the origin. Its
   * resume handle is written, because without one the route refuses a dead
   * origin outright and the card parks on the user.
   *
   * `anOrigin("architecture")` puts a dead codebase pass there instead
   * (AFK-284) — a product row, minted a ref of its own at birth. The `own`
   * todo comes back either way and nothing on the pass's path reads it.
   */
  async function anOrigin(job?: "architecture") {
    const product = await createProduct(`A routed product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const own = await createTodo(product.id, "Where the work was drawn", BY_HUMAN);
    const row = job
      ? await createSession("product", product.id, "Codebase pass", job)
      : await createSession("todo", own.id, "Do");
    await setSessionCliId(row.id, "cli-origin");
    return { product, own, row };
  }

  /** A todo that origin filed, and a live Do grilling on it. */
  async function aDoOn(origin: Awaited<ReturnType<typeof anOrigin>>) {
    const filed = await createTodo(origin.product.id, `The work ${++n}`, {
      creator: "agent",
      sessionId: origin.row.id,
    });
    const row = await createSession("todo", filed.id, "Do");
    const cli = new ScriptedCli();
    const session = new LiveSession(
      row.id,
      async () => ({
        ...testSpec(),
        ...(await doRouteOf(row.id, filed)),
      }),
      { query: cli.fn },
    );
    live.set(row.id, session);
    await running(cli, session);
    return { filed, session, cli };
  }

  /** The origin the last route revived, and the CLI it came up on. */
  function revived(origin: Awaited<ReturnType<typeof anOrigin>>) {
    const session = liveSessions.get(origin.row.id)!;
    return { session, cli: spawned[spawned.length - 1] };
  }

  describe("the backstop", () => {
    /* The ordinary shape: the origin's turn ends without it answering, so it
       is a session waiting on a human with someone else's questions in its
       queue. They come back — but only once the settle is up. */
    it("brings the questions back when the origin comes to rest, once the settle is up", async () => {
      const origin = await anOrigin();
      const originCli = new ScriptedCli();
      const originSession = new LiveSession(origin.row.id, async () => testSpec(), {
        query: originCli.fn,
      });
      live.set(origin.row.id, originSession);
      await running(originCli, originSession);
      const asker = await aDoOn(origin);

      vi.useFakeTimers();
      const call = asker.session.askQuestions(ASK as never);
      await drain();
      expect(asker.session.routedTo).toBe(origin.row.id);

      originCli.push(resultMessage());
      await vi.advanceTimersByTimeAsync(0);
      expect(originSession.status).toBe("idle");
      // Not yet: the settle is the whole point.
      expect(asker.session.routedTo).toBe(origin.row.id);
      expect(asker.session.status).toBe("running");

      await vi.advanceTimersByTimeAsync(SETTLE_MS);
      expect(asker.session.routedTo).toBeNull();
      // Written for the origin, so it comes back to the Do (AFK-2831).
      expect(JSON.parse(await call).sentOn).toEqual([
        { question: "Cap?", by: origin.own.ref, why: "it stopped without settling it" },
      ]);
      expect(asker.session.status).toBe("running");
      expect(await payloads(asker.session.id, "origin_forwarded")).toEqual([
        {
          origin: origin.own.ref,
          originSessionId: origin.row.id,
          questions: ["Cap?"],
          why: "it stopped without settling it",
          backstop: true,
        },
      ]);
    });

    /* AFK-366, reversing AFK-311's read of this. The old backstop fired on
       any `atRest`, and a session parked on a card of its own — exactly what
       an origin answering `mine` is obliged to raise — counted. That forward
       reaches the same human the card is already blocked on, so it never
       unblocked anything sooner: it just turned one card into two on the
       user's slate. The backstop's own test now excludes `awaiting_permission`
       outright, so the questions wait with the origin instead. */
    it("holds the questions rather than forwarding them while the origin is on its own card", async () => {
      const origin = await anOrigin();
      const originCli = new ScriptedCli();
      const originSession = new LiveSession(origin.row.id, async () => testSpec(), {
        query: originCli.fn,
      });
      live.set(origin.row.id, originSession);
      await running(originCli, originSession);
      const asker = await aDoOn(origin);

      vi.useFakeTimers();
      void originSession.askQuestions({
        questions: [{ ...QUESTION, for_user: true }],
        remaining_estimate: 0,
      } as never);
      await drain();
      await vi.advanceTimersByTimeAsync(0);
      expect(originSession.status).toBe("awaiting_permission");

      // At rest by the old rule, but `backstopRest` is not, so nothing is armed.
      void asker.session.askQuestions(ASK as never);
      await drain();
      expect(asker.session.routedTo).toBe(origin.row.id);
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
      expect(asker.session.routedTo).toBe(origin.row.id);
      expect(await payloads(asker.session.id, "origin_forwarded")).toEqual([]);
    });

    /* The moment the settle exists for: an origin rests between the turns
       that answer two Do sessions' batches, so a second batch pushed while it
       answered the first starts its own turn a beat after the first one's
       result lands. Forwarding in that gap rings the user for questions that
       are about to be answered. */
    it("forwards nothing when the origin rests and runs again inside the settle", async () => {
      const origin = await anOrigin();
      const originCli = new ScriptedCli();
      const originSession = new LiveSession(origin.row.id, async () => testSpec(), {
        query: originCli.fn,
      });
      live.set(origin.row.id, originSession);
      await running(originCli, originSession);
      const asker = await aDoOn(origin);

      vi.useFakeTimers();
      void asker.session.askQuestions(ASK as never);
      await drain();

      originCli.push(resultMessage());
      await vi.advanceTimersByTimeAsync(0);
      expect(originSession.status).toBe("idle");

      // A second Do's batch lands: the CLI starts a turn of its own.
      await vi.advanceTimersByTimeAsync(SETTLE_MS - 1);
      originCli.push(initMessage("cli-origin"));
      await vi.advanceTimersByTimeAsync(0);
      expect(originSession.status).toBe("running");

      // The armed settle fires and finds the origin working again.
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
      expect(asker.session.routedTo).toBe(origin.row.id);
      expect(asker.session.status).toBe("running");
      expect(await payloads(asker.session.id, "origin_forwarded")).toEqual([]);
    });

    /* A revival that never gets a process — a spec that cannot be built, a
       repo that moved. There is no rest to wait out here: the origin is over,
       so the questions come back on the status change itself. */
    it("brings them back at once when the revived origin never boots", async () => {
      const origin = await anOrigin();
      sessionManager.liveSession = (id) =>
        new LiveSession(
          id,
          async () => {
            throw new Error("no repo with id r-1");
          },
          { query: new ScriptedCli().fn },
        );
      const asker = await aDoOn(origin);

      vi.useFakeTimers();
      const call = asker.session.askQuestions(ASK as never);
      await drain();

      // No timer advanced past the spec factory's own rejection. That the
      // forward is the backstop's says it did route first: the row was
      // revivable, so the card went out with it.
      await vi.waitFor(() => expect(asker.session.routedTo).toBeNull());
      expect(liveSessions.get(origin.row.id)!.status).toBe("error");
      expect(JSON.parse(await call).sentOn).toHaveLength(1);
      expect(asker.session.status).not.toBe("awaiting_permission");
      expect((await payloads(asker.session.id, "origin_forwarded"))[0]).toMatchObject({ backstop: true });
    });

    /* Two Dos out with one origin share a rest, and the WeakSet is what
       makes it one settle rather than one per route. Counted rather than
       asserted on what it emits: `forwardRouted` returns early when nothing
       is routed, so a second settle leaves nothing behind to see. */
    it("settles once when an origin two Dos are out with comes to rest", async () => {
      const origin = await anOrigin();
      const first = await aDoOn(origin);
      const second = await aDoOn(origin);
      const settle = vi.spyOn(reachRun, "settleRoutesTo");

      vi.useFakeTimers();
      void first.session.askQuestions(ASK as never);
      await drain();
      const woken = revived(origin);
      // The second batch finds it live, and is added to what holds it awake.
      void second.session.askQuestions(ASK as never);
      await drain();
      expect(woken.session.revivedBy).toEqual(new Set([first.session.id, second.session.id]));

      woken.cli.push(initMessage("cli-origin"));
      woken.cli.push(resultMessage());
      await vi.advanceTimersByTimeAsync(0);
      expect(woken.session.status).toBe("idle");

      await vi.advanceTimersByTimeAsync(SETTLE_MS);
      expect(settle).toHaveBeenCalledTimes(1);
      // And the one settle served both.
      expect(first.session.routedTo).toBeNull();
      expect(second.session.routedTo).toBeNull();
      settle.mockRestore();
    });

    /* `watchedOrigins` is a WeakSet keyed on the LiveSession, and `revive`
       builds a new one under the same row — so an origin woken, ended and
       woken again is a fresh object with a listener of its own. Keyed on the
       session id instead, the second revival would go unwatched and its
       questions would never come back. */
    it("watches a re-revived origin again, on the object the revival built", async () => {
      const origin = await anOrigin();
      const first = await aDoOn(origin);

      void first.session.askQuestions(ASK as never);
      await drain();
      const once = revived(origin);
      once.cli.push(initMessage("cli-origin"));
      expect(await until(() => once.session.status === "running")).toBe(true);
      once.cli.close();
      expect(await until(() => once.session.status === "ended")).toBe(true);
      // The first Do's questions came back when it stopped being live.
      expect(first.session.routedTo).toBeNull();

      // A second Do asks, months of transcript later: the row is dead again,
      // so the route revives it a second time.
      const second = await aDoOn(origin);
      vi.useFakeTimers();
      void second.session.askQuestions(ASK as never);
      await drain();
      const twice = revived(origin);
      expect(twice.session).not.toBe(once.session);

      twice.cli.push(initMessage("cli-origin"));
      twice.cli.push(resultMessage());
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
      expect(second.session.routedTo).toBeNull();
    });
  });

  describe("the put-back", () => {
    /** Wake the origin with a batch, let it boot, answer and come to rest. */
    async function wokenAndAnswered(origin: Awaited<ReturnType<typeof anOrigin>>, asker: Awaited<ReturnType<typeof aDoOn>>) {
      const call = asker.session.askQuestions(ASK as never);
      await drain();
      const woken = revived(origin);
      expect(woken.session.revivedBy).toEqual(new Set([asker.session.id]));

      woken.cli.push(initMessage("cli-origin"));
      expect(await until(() => woken.session.status === "running")).toBe(true);
      await heldAnswers.answerFromOrigin(origin.row.id, asker.filed.ref, [
        { question: "Cap?", labels: ["40"], why: "the column is 40 wide" },
      ]);
      await call;
      woken.cli.push(resultMessage());
      expect(await until(() => woken.session.status === "idle")).toBe(true);
      return woken;
    }

    /* The Do is still grilling, so the origin stays up for the next batch —
       and then the Do's turn ends and nothing holds it. */
    it("ends the origin it woke once the Do that woke it comes to rest", async () => {
      const origin = await anOrigin();
      const asker = await aDoOn(origin);
      const woken = await wokenAndAnswered(origin, asker);

      expect(await until(() => woken.cli.promptStreamEnded, 50)).toBe(false);

      asker.cli.push(resultMessage());
      expect(await until(() => asker.session.status === "idle")).toBe(true);
      expect(woken.session.revivedBy!.size).toBe(0);
      expect(await until(() => woken.cli.promptStreamEnded)).toBe(true);
    });

    /* AFK-284's own path, which nothing had exercised: the origin is an
       codebase pass that has ended. The revival writes the routed batch
       onto its input and nothing else — no prompt of its own, so nothing
       re-runs the pass's skill — and the put-back ends it again exactly as it
       ends an exploration. (The staleness stamp is `record_architecture_pass`
       alone, so a pass that only answers never touches it.) */
    it("wakes an ended codebase pass with the questions alone, and puts it back", async () => {
      const origin = await anOrigin("architecture");
      const asker = await aDoOn(origin);
      const woken = await wokenAndAnswered(origin, asker);

      expect(woken.cli.prompts).toHaveLength(1);
      expect(woken.cli.prompts[0]).toContain("asks you first");

      asker.cli.push(resultMessage());
      expect(await until(() => asker.session.status === "idle")).toBe(true);
      expect(woken.session.revivedBy!.size).toBe(0);
      expect(await until(() => woken.cli.promptStreamEnded)).toBe(true);
    });

    /* The other arm (AFK-574): the Do's first Edit, Write or commit says
       the grill is over, now that no `set_stage` call does. The Do is still
       mid-turn, so nothing about its status says so. */
    it("ends it when the Do starts building, mid-turn", async () => {
      const origin = await anOrigin();
      const asker = await aDoOn(origin);
      const woken = await wokenAndAnswered(origin, asker);

      expect(asker.session.status).toBe("running");
      asker.cli.push(building({ name: "Bash", input: { command: "git -C afk fetch origin" } }));
      expect(await until(() => woken.cli.promptStreamEnded, 50)).toBe(false);
      expect(woken.session.revivedBy!.has(asker.session.id)).toBe(true);

      asker.cli.push(building({ name: "Edit", input: { file_path: "src/sections.js" } }));
      expect(await until(() => woken.cli.promptStreamEnded)).toBe(true);
      expect(asker.session.status).toBe("running");
    });

    /* The Do lets go while the origin is mid-turn. Ending it there marks it
       finishing at once, so a batch from a third Do arriving during that turn
       would be answered into a session already on its way out. It waits for
       the origin's own rest instead, where the settle asks again. */
    it("waits for the origin's own rest when the Do lets go mid-turn", async () => {
      const origin = await anOrigin();
      const asker = await aDoOn(origin);

      const call = asker.session.askQuestions(ASK as never);
      await drain();
      const woken = revived(origin);
      woken.cli.push(initMessage("cli-origin"));
      expect(await until(() => woken.session.status === "running")).toBe(true);
      await heldAnswers.answerFromOrigin(origin.row.id, asker.filed.ref, [
        { question: "Cap?", labels: ["40"], why: "the column is 40 wide" },
      ]);
      await call;

      // Still writing whatever it does after answering.
      expect(woken.session.status).toBe("running");
      reachRun.releaseOrigins(asker.session.id);
      expect(woken.session.revivedBy!.size).toBe(0);
      expect(await until(() => woken.cli.promptStreamEnded, 50)).toBe(false);

      vi.useFakeTimers();
      woken.cli.push(resultMessage());
      await vi.advanceTimersByTimeAsync(0);
      expect(woken.session.status).toBe("idle");
      // Nothing marked it finishing while it worked, so the turn's result did
      // not take it with it — this is what the rest guard buys.
      expect(woken.cli.promptStreamEnded).toBe(false);
      // Now it is at rest, and the settle that rest armed asks again.
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
      expect(woken.cli.promptStreamEnded).toBe(true);
    });

    /* Two Dos woke it; one leaving is not nothing holding it. */
    it("keeps it awake while a second Do is still out with it", async () => {
      const origin = await anOrigin();
      const first = await aDoOn(origin);
      const woken = await wokenAndAnswered(origin, first);

      const second = await aDoOn(origin);
      const call = second.session.askQuestions(ASK as never);
      await drain();
      expect(woken.session.revivedBy).toEqual(new Set([first.session.id, second.session.id]));
      // Back to rest with the second Do's batch answered.
      expect(await until(() => woken.session.status === "running")).toBe(true);
      await heldAnswers.answerFromOrigin(origin.row.id, second.filed.ref, [
        { question: "Cap?", labels: ["40"], why: "the column is 40 wide" },
      ]);
      await call;
      woken.cli.push(resultMessage());
      expect(await until(() => woken.session.status === "idle")).toBe(true);

      reachRun.releaseOrigins(first.session.id);
      expect(woken.session.revivedBy).toEqual(new Set([second.session.id]));
      expect(await until(() => woken.cli.promptStreamEnded, 50)).toBe(false);

      reachRun.releaseOrigins(second.session.id);
      expect(await until(() => woken.cli.promptStreamEnded)).toBe(true);
    });

    /* AFK-304: the Do closed on the origin's `mine`, so ending the origin
       now would take the finding with it before its card. It is left to
       the rest verdict, whose guard reads it as needing you; and once it has
       filed the finding, the same release ends it. */
    it("keeps one holding a finding it took over, until it settles it", async () => {
      const origin = await anOrigin();
      const asker = await aDoOn(origin);
      const woken = await wokenAndAnswered(origin, asker);
      await appendSessionEvent(origin.row.id, "finding_taken", { todo: asker.filed.ref, questions: ["a finding"] });
      woken.cli.push(resultMessage());
      expect(await until(() => woken.session.status === "idle")).toBe(true);

      reachRun.releaseOrigins(asker.session.id);
      expect(woken.session.revivedBy!.size).toBe(0);
      expect(await until(() => woken.cli.promptStreamEnded, 100)).toBe(false);
      expect(woken.session.status).toBe("idle");

      await appendSessionEvent(origin.row.id, "finding_discharged", { tool: "mcp__harness__add_todo" });
      reachRun.settleRoutesTo(origin.row.id);
      expect(await until(() => woken.cli.promptStreamEnded)).toBe(true);
    });

    /**
     * The guard the whole put-back rests on. `sendUserMessage` clears
     * `revivedBy`, so an origin the user has spoken to is theirs again — and
     * the platform never ends a conversation a human is in, however plainly
     * the Do that woke it has finished.
     *
     * Asserted with the origin back at rest, which is the state that would
     * otherwise end it: every other condition for the end is met.
     */
    it("never ends one the user has spoken to", async () => {
      const origin = await anOrigin();
      const asker = await aDoOn(origin);
      const woken = await wokenAndAnswered(origin, asker);

      await woken.session.sendUserMessage("actually, while you are up — what did you mean here?");
      // Both halves: the set empties, and the session stops being one the
      // platform woke. AFK-265 split them so the set could also answer "is a
      // Do still asking this one", which it has to answer for every origin.
      expect(woken.session.revivedBy).toEqual(new Set());
      expect(woken.session.wokenByRoute).toBe(false);
      woken.cli.push(resultMessage());
      expect(await until(() => woken.session.status === "idle")).toBe(true);

      reachRun.releaseOrigins(asker.session.id);
      asker.cli.push(resultMessage());
      expect(await until(() => asker.session.status === "idle")).toBe(true);
      expect(await until(() => woken.cli.promptStreamEnded, 50)).toBe(false);
    });

    /**
     * A Do that lost its pod waits for another (AFK-10854). On a one-node
     * cell whose pool can't grow, the origin's own pod is room the Do
     * waits for, so a Do waiting holds nothing awake: the origin is let go
     * as though the Do had rested. The cell's word of the move lets go at
     * once; the Do's new life `starting` lets go too, whichever comes first.
     */
    describe("a Do waiting for its pod", () => {
      /** The cell's word that the asker's pod was preempted, as `recordPodEnds` hands it on. */
      async function preempted(asker: Awaited<ReturnType<typeof aDoOn>>) {
        const at = new Date().toISOString();
        await sessionRevives.podEnded(
          { key: `${asker.session.id}/preempted/${at}`, session: asker.session.id, reason: "preempted", at, limitBytes: null, message: null },
          {
            sessionId: asker.session.id,
            reason: "preempted",
            message: null,
            asksBytes: 7 * 2 ** 30,
            never: null,
            line: "moved: preempted for higher-priority work · back asking 7.0 GiB · the command that was running was lost",
          },
        );
      }

      it("lets a role go once the Do that asked it is preempted, on a one-node cell", async () => {
        const origin = await anOrigin("architecture");
        const asker = await aDoOn(origin);
        const woken = await wokenAndAnswered(origin, asker);
        expect(await until(() => woken.cli.promptStreamEnded, 50)).toBe(false);

        await preempted(asker);
        expect(woken.session.revivedBy.size).toBe(0);
        expect(await until(() => woken.cli.promptStreamEnded)).toBe(true);
      });

      it("lets the origin go once the Do's new life is starting, waiting for room", async () => {
        const origin = await anOrigin();
        const asker = await aDoOn(origin);
        const woken = await wokenAndAnswered(origin, asker);
        expect(await until(() => woken.cli.promptStreamEnded, 50)).toBe(false);

        await asker.session.setStatus("starting");
        expect(await until(() => woken.session.revivedBy.size === 0)).toBe(true);
        expect(await until(() => woken.cli.promptStreamEnded)).toBe(true);
      });

      it("wakes the origin again once the Do is back on a node and asks, and the Do gets its answer", async () => {
        const origin = await anOrigin("architecture");
        const asker = await aDoOn(origin);
        const first = await wokenAndAnswered(origin, asker);
        await preempted(asker);
        expect(await until(() => first.cli.promptStreamEnded)).toBe(true);
        // Its input closed, the CLI exits, and the origin is over.
        first.cli.close();
        expect(await until(() => !isLiveStatus(first.session.status))).toBe(true);

        // Placed again: its new life is up and asks once more.
        await asker.session.setStatus("starting");
        await asker.session.setStatus("running");
        const before = spawned.length;
        const call = asker.session.askQuestions({ questions: [{ question: "Width?", options: [{ label: "40", recommended: true }, { label: "80" }] }], remaining_estimate: 0 } as never);
        await drain();
        expect(await until(() => spawned.length > before)).toBe(true);
        const again = revived(origin);
        expect(again.session).not.toBe(first.session);
        expect(again.session.revivedBy).toEqual(new Set([asker.session.id]));
        again.cli.push(initMessage("cli-origin"));
        expect(await until(() => again.session.status === "running")).toBe(true);
        await heldAnswers.answerFromOrigin(origin.row.id, asker.filed.ref, [
          { question: "Width?", labels: ["40"], why: "the column is 40 wide" },
        ]);
        expect(JSON.stringify(await call)).toContain("the column is 40 wide");
      });
    });

    /**
     * A restart between the route and the put-back (AFK-673). The runner
     * carries the origin's CLI through it, and the server that adopts it has
     * none of the last one's memory: what the route woke, and who still holds
     * it, are read back off the origin's own events.
     */
    describe("across a restart", () => {
      /** `ADOPT_SETTLE_MS`, which the module keeps to itself. */
      const ADOPT_SETTLE_MS = 10_000;

      /** The restart: the server's memory of the origin goes, and its runner says hello. */
      async function adoptAfterRestart(origin: Awaited<ReturnType<typeof anOrigin>>) {
        live.delete(origin.row.id);
        const cli = new ScriptedCli();
        let q: Record<string, unknown> | null = null;
        // Enough of a `RunnerLink` for `adopt`: it binds, forwards the prompt,
        // and is then read as the session's query — the scripted CLI's.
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
        expect(await sessionStarts.adopt(origin.row.id, link as never, false)).toBe(true);
        return { session: liveSessions.get(origin.row.id)!, cli };
      }

      it("is still only answering, holds no Do slot, and is ended once its asker rests", async () => {
        const origin = await anOrigin();
        const asker = await aDoOn(origin);
        const woken = await wokenAndAnswered(origin, asker);
        // What the ready sweep reads: the live map, as `listLive` hands it over.
        const answering = async () =>
          (await liveTodoSessions(liveSessions.listLive())).find((s) => s.sessionId === origin.row.id)?.answering;
        expect(await answering()).toBe(true);

        vi.useFakeTimers();
        const adopted = await adoptAfterRestart(origin);
        expect(adopted.session).not.toBe(woken.session);
        expect(adopted.session.wokenByRoute).toBe(true);
        expect(await answering()).toBe(true);

        // The asker is still grilling once the restart's runners are all back,
        // so it holds the origin again rather than the origin ending at once.
        await vi.advanceTimersByTimeAsync(ADOPT_SETTLE_MS);
        expect(adopted.session.revivedBy).toEqual(new Set([asker.session.id]));
        vi.useRealTimers();
        expect(await until(() => adopted.cli.promptStreamEnded, 50)).toBe(false);

        asker.cli.push(resultMessage());
        expect(await until(() => asker.session.status === "idle")).toBe(true);
        expect(await until(() => adopted.cli.promptStreamEnded)).toBe(true);
      });

      /* AFK-10854: the Do was preempted before the restart and is still
         waiting for room in its cell after it. It asks nothing until it is
         placed, so it holds nothing awake, and the origin ends at its rest. */
      it("is not held awake by an asker still waiting for its pod", async () => {
        const origin = await anOrigin("architecture");
        const asker = await aDoOn(origin);
        await wokenAndAnswered(origin, asker);
        await asker.session.setStatus("starting");

        vi.useFakeTimers();
        const adopted = await adoptAfterRestart(origin);
        expect(adopted.session.wokenByRoute).toBe(true);
        await vi.advanceTimersByTimeAsync(ADOPT_SETTLE_MS);
        vi.useRealTimers();
        expect(adopted.session.revivedBy).toEqual(new Set());
        expect(await until(() => adopted.cli.promptStreamEnded)).toBe(true);
      });

      it("is ended at once where its asker did not come back", async () => {
        const origin = await anOrigin();
        const asker = await aDoOn(origin);
        await wokenAndAnswered(origin, asker);
        live.delete(asker.session.id);

        vi.useFakeTimers();
        const adopted = await adoptAfterRestart(origin);
        await vi.advanceTimersByTimeAsync(ADOPT_SETTLE_MS);
        vi.useRealTimers();
        expect(adopted.session.revivedBy).toEqual(new Set());
        expect(await until(() => adopted.cli.promptStreamEnded)).toBe(true);
      });

      it("is the user's after a restart too, once they have spoken to it", async () => {
        const origin = await anOrigin();
        const asker = await aDoOn(origin);
        const woken = await wokenAndAnswered(origin, asker);
        await woken.session.sendUserMessage("while you are up — what did you mean here?");
        woken.cli.push(resultMessage());
        expect(await until(() => woken.session.status === "idle")).toBe(true);

        const adopted = await adoptAfterRestart(origin);
        expect(adopted.session.wokenByRoute).toBe(false);
        expect(
          (await liveTodoSessions(liveSessions.listLive())).find((s) => s.sessionId === origin.row.id)?.answering,
        ).toBe(false);
      });
    });
  });
});
