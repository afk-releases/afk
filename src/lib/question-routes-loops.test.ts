/**
 * Two sessions whose questions are routed to each other (AFK-10277): a
 * route never tells a session whose own open question waits on the asker,
 * directly or through others. A session addressed as itself, a Do's origin
 * or a subject's filer, falls to the next rung; a role's seat passes it over
 * as a full one, to another session of the role or a fresh one. A loop that
 * stood anyway is broken by the park sweep (`breakRouteLoops`).
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSession } from "@/lib/live-session";
import { sessionManager } from "@/lib/session-manager";
import { questionRoutes } from "@/lib/question-routes";
import { roleCardRefusal } from "@/lib/session-specs";
import { routeHooks, storeHooks } from "@/lib/session-hooks";
import { breakRouteLoops, routeLoops, waitsOn } from "@/lib/route-loops";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { createProduct, getProduct, setProductRole } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, getSession, setSessionCliId } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import type { RoleJob } from "@/lib/domain/jobs";
import { ScriptedCli, drain, payloads, running, testSpec, until } from "./session-manager-testing";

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
// The check the routes read, switched off while a test builds a loop the way
// a race or a restart left one standing before it. The sweep reads its own.
const check = vi.hoisted(() => ({ on: true }));
vi.mock("./route-loops", async (real) => {
  const loops = await real<typeof import("./route-loops")>();
  return { ...loops, waitsOnAsker: (holderId: string, askerId: string) => check.on && loops.waitsOnAsker(holderId, askerId) };
});

describe("the loop check", () => {
  const chain = (links: Record<string, string>) => (id: string) => links[id] ?? null;

  it("reads a holder that waits on the asker, directly or through others", () => {
    expect(waitsOn("b", "a", chain({ b: "a" }))).toBe(true);
    expect(waitsOn("b", "a", chain({ b: "c", c: "a" }))).toBe(true);
    expect(waitsOn("a", "a", chain({}))).toBe(true);
    expect(waitsOn("b", "a", chain({ b: "c" }))).toBe(false);
    // A loop the asker isn't in ends the walk.
    expect(waitsOn("b", "a", chain({ b: "c", c: "d", d: "c" }))).toBe(false);
  });

  it("finds each loop once, and no chain that only runs into one", () => {
    const routed = chain({ a: "b", b: "a", c: "d", d: "e", e: "c", x: "a", y: "z" });
    expect(routeLoops(["x", "a", "b", "c", "d", "e", "y"], routed)).toEqual([
      ["a", "b"],
      ["c", "d", "e"],
    ]);
  });
});

describe("a route to a session that waits on the asker", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
  const realFactory = sessionManager.liveSession;
  let spawned: { id: string; cli: ScriptedCli }[];
  let n = 0;

  beforeEach(() => {
    check.on = true;
    spawned = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push({ id, cli });
      return new LiveSession(id, async () => testSpec(), { query: cli.fn });
    };
  });

  afterEach(() => {
    check.on = true;
    sessionManager.liveSession = realFactory;
  });

  const ask = (question: string, more: Record<string, unknown> = {}) => ({
    questions: [{ question, header: "Loop", options: [{ label: "Yes", recommended: true }, { label: "No" }], ...more }],
    remaining_estimate: 0,
  }) as never;

  async function aProduct() {
    const product = await createProduct(`A looped product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    for (const job of ["ops_manager", "security_lead", "ux_manager", "tech_lead"] as RoleJob[]) await setProductRole(product.id, job, true);
    return (await getProduct(product.id))!;
  }

  type Product = Awaited<ReturnType<typeof aProduct>>;

  /** A live session as production builds one: a role by its job, or an exploration, with its route and stores. */
  async function aSession(product: Product, job: RoleJob | "explore") {
    const row = job === "explore" ? await createSession("product", product.id, "An exploration") : await createSession("product", product.id, job, job);
    await setSessionCliId(row.id, `cli-${row.id}`);
    const cli = new ScriptedCli();
    const session = new LiveSession(
      row.id,
      async () => ({
        ...testSpec(),
        ...(job === "explore" ? {} : { cardRefusal: async (input: Parameters<typeof roleCardRefusal>[2]) => await roleCardRefusal(row.id, job, input) }),
        ...routeHooks(row.id, product, job === "explore" ? "attended" : job),
        ...storeHooks(row.id, product.id),
      }),
      { query: cli.fn },
    );
    live.set(row.id, session);
    await running(cli, session);
    return { row, cli, session, ref: (await getSession(row.id))!.ref ?? row.title };
  }

  /** The exploration's batch about the todo it filed, out with the ops manager, as on 25 Nov. */
  async function explorationAsksOps(product: Product) {
    const explore = await aSession(product, "explore");
    const todo = await createTodo(product.id, "The App's live check", { creator: "agent", sessionId: explore.row.id });
    const ops = await aSession(product, "ops_manager");
    void explore.session.askQuestions(ask("App live check?", { kind: "ops", subject: { ref: todo.ref } }));
    await drain();
    expect(await until(() => explore.session.routedTo === ops.row.id)).toBe(true);
    return { explore, todo, ops };
  }

  it("goes past the exploration that filed its subject to the role its kind names, as on 25 Nov", async () => {
    const product = await aProduct();
    const security = await aSession(product, "security_lead");
    const { explore, todo, ops } = await explorationAsksOps(product);

    void ops.session.askQuestions(ask("Staging's afk App?", { kind: "security", subject: { ref: todo.ref } }));
    await drain();
    expect(await until(() => ops.session.routedTo === security.row.id)).toBe(true);
    expect(await payloads(explore.row.id, "questions_routed")).toEqual([]);
    expect(await payloads(security.row.id, "questions_routed")).toMatchObject([{ questions: ["Staging's afk App?"] }]);
    expect(explore.session.routedTo).toBe(ops.row.id);
    expect(spawned).toEqual([]);
  });

  it("goes past a session whose question waits on the asker through a third", async () => {
    const product = await aProduct();
    const security = await aSession(product, "security_lead");
    const ux = await aSession(product, "ux_manager");
    const { explore, todo, ops } = await explorationAsksOps(product);
    void ops.session.askQuestions(ask("Does the card read right?", { kind: "ux" }));
    await drain();
    expect(await until(() => ops.session.routedTo === ux.row.id)).toBe(true);

    // The exploration waits on the ops manager, which waits on the UX manager.
    void ux.session.askQuestions(ask("Is the App's key exposed?", { kind: "security", subject: { ref: todo.ref } }));
    await drain();
    expect(await until(() => ux.session.routedTo === security.row.id)).toBe(true);
    expect(await payloads(explore.row.id, "questions_routed")).toEqual([]);
  });

  it("passes over a session of the role that waits on the asker, to another live one or a fresh one", async () => {
    const product = await aProduct();
    const older = await aSession(product, "ops_manager");
    const security = await aSession(product, "security_lead");
    const ops = await aSession(product, "ops_manager");
    void ops.session.askQuestions(ask("May the key leave the vault?", { kind: "security" }));
    await drain();
    expect(await until(() => ops.session.routedTo === security.row.id)).toBe(true);

    // The newest session of the role waits on the asker; the older one doesn't.
    void security.session.askQuestions(ask("Who rotates it?", { kind: "ops" }));
    await drain();
    expect(await until(() => security.session.routedTo === older.row.id)).toBe(true);
    expect(spawned).toEqual([]);

    // With only the looped one live, a fresh session of the role hears it.
    const product2 = await aProduct();
    const security2 = await aSession(product2, "security_lead");
    const ops2 = await aSession(product2, "ops_manager");
    void ops2.session.askQuestions(ask("May the key leave the vault?", { kind: "security" }));
    await drain();
    expect(await until(() => ops2.session.routedTo === security2.row.id)).toBe(true);
    void security2.session.askQuestions(ask("Who rotates it?", { kind: "ops" }));
    await drain();
    expect(await until(() => spawned.length === 1)).toBe(true);
    expect((await getSession(spawned[0].id))!.job).toBe("ops_manager");
    expect(security2.session.routedTo).toBe(spawned[0].id);
  });

  it("keeps no route after a restart with a holder that waits on the asker", async () => {
    const product = await aProduct();
    const { explore, ops } = await explorationAsksOps(product);
    const other = await aSession(product, "explore");
    const question = "Staging's afk App?";
    // Each held the ops manager's batch before the restart.
    for (const holder of [explore, other]) await appendSessionEvent(holder.row.id, "questions_routed", { todo: ops.ref, questions: [question] });
    ops.session.cameBack = true;

    expect(await questionRoutes.keptRoute(ops.row.id, ops.ref, [question], (s) => s.id === explore.row.id)).toBeNull();
    expect((await questionRoutes.keptRoute(ops.row.id, ops.ref, [question], (s) => s.id === other.row.id))?.record.id).toBe(other.row.id);
  });

  it("breaks a loop that stood, sending on the route that first went to its holder latest", async () => {
    const product = await aProduct();
    const security = await aSession(product, "security_lead");
    const explore = await aSession(product, "explore");
    const todo = await createTodo(product.id, "The App's live check", { creator: "agent", sessionId: explore.row.id });
    const ops = await aSession(product, "ops_manager");

    // Built as a restart left it: the ops manager's batch went to the
    // exploration first, then the exploration's to the ops manager, so the
    // exploration's re-ask is the later `routedAt`.
    check.on = false;
    void ops.session.askQuestions(ask("Staging's afk App?", { kind: "security", subject: { ref: todo.ref } }));
    await drain();
    expect(await until(() => ops.session.routedTo === explore.row.id)).toBe(true);
    void explore.session.askQuestions(ask("App live check?", { kind: "ops", subject: { ref: todo.ref } }));
    await drain();
    expect(await until(() => explore.session.routedTo === ops.row.id)).toBe(true);
    check.on = true;
    // The exploration first heard the ops manager's batch latest, as a kept route's `since` reads it.
    await new Promise((r) => setTimeout(r, 5));
    await appendSessionEvent(explore.row.id, "questions_routed", { todo: ops.ref, questions: ["Staging's afk App?"] });

    const holder = ops.session.grillState!.routedTo!;
    expect(await breakRouteLoops()).toEqual([ops.row.id]);
    expect(await until(() => ops.session.routedTo === security.row.id)).toBe(true);
    // Named as the open question names it, never by its session id (AFK-10926).
    expect((await payloads(ops.row.id, "origin_forwarded")).map((p) => (p as { why?: string }).why)).toEqual([
      `${holder} waits on this session's own question`,
    ]);
    expect(holder).not.toBe(explore.row.id);
    expect(explore.session.routedTo).toBe(ops.row.id);
    expect(await breakRouteLoops()).toEqual([]);
  });
});
