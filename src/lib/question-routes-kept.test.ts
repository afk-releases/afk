/**
 * Questions asked again after a restart (AFK-4388, AFK-4499): kept with the
 * session already holding them (`keptRoute`, `keepRoute`).
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334, AFK-5221). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heldAnswers } from "@/lib/held-answers";
import { LiveSession } from "@/lib/live-session";
import { sessionManager } from "@/lib/session-manager";
import { ROLE_WARM_CONTEXT } from "@/lib/role-sessions";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession, appendSessionEvent, getSession, setSessionCliId, listSessionsFor } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { notifySessionBlocked } from "@/lib/push";
import { classifyRest, classifyPeerTurn } from "./rest-verdict";
import { notifySessionWaiting, notifyProviderStop } from "@/lib/push";
import {
  ScriptedCli,
  testSpec,
  doRouteOf,
  drain,
  until,
  payloads,
  running,
} from "./session-manager-testing";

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

/* AFK-4388. A live forward was kept only on the asking Do's grill, which an
   adoption clears (`grill: null`), so the call the runner asks again after a
   restart climbed from the origin rung and the origin was asked a second
   time. `routeToOrigin` now reads the Do's own `origin_forwarded` events
   beside the held rows, and the retried call runs the forward leg's role
   rung again. A fresh `LiveSession` on the Do's row stands for the new
   server's: its grill starts empty, exactly as an adopted one's does. */
describe("a forwarded question asked again after a restart", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const QUESTION = {
    question: "Cards or a list?",
    kind: "ux",
    options: [{ label: "Cards", recommended: true }, { label: "A list" }],
  };
  const ASK = { questions: [QUESTION], remaining_estimate: 0 };
  let n = 0;

  async function booted(row: { id: string }) {
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, session);
    await running(cli, session);
  }

  /** An exploration that filed a todo, the UX manager on, and a Do on the todo — the Do built as a server builds it. */
  async function aForwardingOrigin() {
    const product = await createProduct(`A restarting product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ux_manager", true);
    const uxRow = await createSession("product", product.id, "A role", "ux_manager");
    await booted(uxRow);
    const originRow = await createSession("product", product.id, "Explore");
    await setSessionCliId(originRow.id, `cli-${originRow.id}`);
    await booted(originRow);
    const todo = await createTodo(product.id, "Asked of its origin", { creator: "agent", sessionId: originRow.id });
    const askerRow = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(askerRow.id, `cli-${askerRow.id}`);
    // `adopted` is the new server's: it took the runner over (AFK-4499).
    const server = async (adopted = false) => {
      const cli = new ScriptedCli();
      const asker = new LiveSession(askerRow.id, async () => ({ ...testSpec(), ...(await doRouteOf(askerRow.id, todo)) }), {
        query: cli.fn,
      });
      asker.cameBack = adopted;
      live.set(askerRow.id, asker);
      await running(cli, asker);
      return asker;
    };
    return { uxRow, originRow, todo, askerRow, server };
  }

  it("goes on to the role the origin's forward reached, not back to the origin", async () => {
    const { uxRow, originRow, todo, server } = await aForwardingOrigin();
    const before = await server();
    void before.askQuestions(ASK as never);
    await drain();
    expect(await until(() => before.routedTo === originRow.id)).toBe(true);
    await heldAnswers.answerFromOrigin(originRow.id, todo.ref, [
      { question: QUESTION.question, forward: true, why: "the UX manager's" },
    ]);
    expect(await until(() => before.routedTo === uxRow.id)).toBe(true);

    // The server restarts: the runner asks the parked call again of a new one.
    const after = await server(true);
    void after.askQuestions(ASK as never);
    await drain();
    expect(await until(() => after.routedTo === uxRow.id)).toBe(true);
    expect(await payloads(originRow.id, "questions_routed")).toHaveLength(1);
    // Still working it, under the ceiling: not told it a second time (AFK-4499).
    expect(await payloads(uxRow.id, "questions_routed")).toHaveLength(1);
  });

  it("still goes to the origin where the origin had not settled it", async () => {
    const { uxRow, originRow, server } = await aForwardingOrigin();
    const before = await server();
    void before.askQuestions(ASK as never);
    await drain();
    expect(await until(() => before.routedTo === originRow.id)).toBe(true);

    const after = await server(true);
    void after.askQuestions(ASK as never);
    await drain();
    expect(await until(() => after.routedTo === originRow.id)).toBe(true);
    // The origin still holds it, so it is not told it again (AFK-4499).
    expect(await payloads(originRow.id, "questions_routed")).toHaveLength(1);
    expect(await payloads(uxRow.id, "questions_routed")).toEqual([]);
  });

  it("goes to the origin again where it was not adopted", async () => {
    const { uxRow, originRow, server } = await aForwardingOrigin();
    const before = await server();
    void before.askQuestions(ASK as never);
    await drain();
    expect(await until(() => before.routedTo === originRow.id)).toBe(true);

    const after = await server();
    void after.askQuestions(ASK as never);
    await drain();
    expect(await until(() => after.routedTo === originRow.id)).toBe(true);
    expect(await payloads(originRow.id, "questions_routed")).toHaveLength(2);
    expect(await payloads(uxRow.id, "questions_routed")).toEqual([]);
  });
});

/* AFK-4499. A question out with a role session when the server restarts
   stays with that session once the runner asks the call again, whatever
   context it holds: past `ROLE_WARM_CONTEXT` the role's reach passed it over
   and started a fresh session beside it, whose answer then won while the
   first's was refused. `keptRoute` reads the holder back off its own
   `questions_routed`. A fresh `LiveSession` marked `cameBack` stands for the
   adopted Do, its grill empty as `adopt()` leaves it. */
describe("a question out with a role session across a restart", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const QUESTION = {
    question: "Rows or tiles?",
    kind: "ux",
    options: [{ label: "Rows", recommended: true }, { label: "Tiles" }],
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
  });

  async function booted(row: { id: string }) {
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, session);
    await running(cli, session);
    return session;
  }

  /** Past the ceiling, as `hearsForRole` reads it off the newest assistant turn. */
  async function full(row: { id: string }) {
    await appendSessionEvent(row.id, "sdk", {
      type: "assistant",
      parent_tool_use_id: null,
      message: { content: [], usage: { cache_read_input_tokens: ROLE_WARM_CONTEXT * 2 } },
    });
  }

  /** The UX manager on, live, and a Do on a todo nobody filed, or one an exploration filed. */
  async function aRoleProduct(opts: { origin: boolean }) {
    const product = await createProduct(`A product whose role holds it ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ux_manager", true);
    const uxRow = await createSession("product", product.id, "A role", "ux_manager");
    await setSessionCliId(uxRow.id, `cli-${uxRow.id}`);
    await booted(uxRow);
    let originRow: { id: string } | null = null;
    if (opts.origin) {
      originRow = await createSession("product", product.id, "Explore");
      await setSessionCliId(originRow.id, `cli-${originRow.id}`);
      await booted(originRow);
    }
    const todo = await createTodo(product.id, "Asked of a role", { creator: "agent", ...(originRow ? { sessionId: originRow.id } : {}) });
    const askerRow = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(askerRow.id, `cli-${askerRow.id}`);
    const server = async (adopted: boolean) => {
      const cli = new ScriptedCli();
      const asker = new LiveSession(askerRow.id, async () => ({ ...testSpec(), ...(await doRouteOf(askerRow.id, todo)) }), {
        query: cli.fn,
      });
      asker.cameBack = adopted;
      live.set(askerRow.id, asker);
      await running(cli, asker);
      return asker;
    };
    const uxRows = async () => (await listSessionsFor("product", product.id)).filter((s) => s.job === "ux_manager");
    return { product, uxRow, originRow, todo, askerRow, server, uxRows };
  }

  /** The Do's question with the UX manager, before the restart: straight there, or through the origin's forward. */
  async function outWithTheRole(world: Awaited<ReturnType<typeof aRoleProduct>>) {
    const before = await world.server(false);
    void before.askQuestions(ASK as never);
    await drain();
    if (world.originRow) {
      expect(await until(() => before.routedTo === world.originRow!.id)).toBe(true);
      await heldAnswers.answerFromOrigin(world.originRow.id, world.todo.ref, [
        { question: QUESTION.question, forward: true, why: "the UX manager's" },
      ]);
    }
    expect(await until(() => before.routedTo === world.uxRow.id)).toBe(true);
    return before;
  }

  for (const origin of [true, false]) {
    for (const ceiling of ["past", "under"] as const) {
      it(`stays with a holder ${ceiling} the ceiling, ${origin ? "through the origin's forward" : "with no origin"}, and its answer applies`, async () => {
        const world = await aRoleProduct({ origin });
        await outWithTheRole(world);
        if (ceiling === "past") await full(world.uxRow);

        // The server restarts and adopts both; the runner asks the call again.
        const after = await world.server(true);
        const answered = after.askQuestions(ASK as never);
        await drain();
        expect(await until(() => after.routedTo === world.uxRow.id)).toBe(true);
        expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(1);
        expect((await world.uxRows()).map((s) => s.id)).toEqual([world.uxRow.id]);
        expect(spawned).toEqual([]);
        if (world.originRow) expect(await payloads(world.originRow.id, "questions_routed")).toHaveLength(1);

        await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, [
          { question: QUESTION.question, labels: ["Rows"], why: "rows scan faster" },
        ]);
        expect(JSON.stringify(await answered)).toContain("Rows");
      });
    }
  }

  it("tells a holder at rest again, itself, rather than a fresh session", async () => {
    const world = await aRoleProduct({ origin: false });
    await outWithTheRole(world);
    await full(world.uxRow);
    // Idle when the call is asked again: the input may have died with the last server.
    const holder = live.get(world.uxRow.id)!;
    (holder as unknown as { status: string }).status = "idle";

    const after = await world.server(true);
    void after.askQuestions(ASK as never);
    await drain();
    expect(await until(() => after.routedTo === world.uxRow.id)).toBe(true);
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(2);
    expect((await world.uxRows()).map((s) => s.id)).toEqual([world.uxRow.id]);
  });

  it("routes as before where the holder was not adopted", async () => {
    const world = await aRoleProduct({ origin: false });
    await outWithTheRole(world);
    await full(world.uxRow);
    // Its runner never said hello to the new server: gone from the live map.
    live.delete(world.uxRow.id);

    const after = await world.server(true);
    void after.askQuestions(ASK as never);
    await drain();
    expect(await until(() => !!after.routedTo && after.routedTo !== world.uxRow.id)).toBe(true);
    const fresh = (await world.uxRows()).map((s) => s.id).filter((id) => id !== world.uxRow.id);
    expect(fresh).toEqual([after.routedTo]);
    expect(await payloads(after.routedTo!, "questions_routed")).toHaveLength(1);
  });

  it("is not kept by a holder that already answered it", async () => {
    const world = await aRoleProduct({ origin: false });
    const before = await outWithTheRole(world);
    await heldAnswers.answerFromOrigin(world.uxRow.id, world.todo.ref, [
      { question: QUESTION.question, labels: ["Rows"], why: "rows scan faster" },
    ]);
    expect(await until(() => before.routedTo === null)).toBe(true);

    // The same words asked again in a later call reach the role afresh.
    const after = await world.server(true);
    void after.askQuestions(ASK as never);
    await drain();
    expect(await until(() => after.routedTo === world.uxRow.id)).toBe(true);
    expect(await payloads(world.uxRow.id, "questions_routed")).toHaveLength(2);
  });
});
