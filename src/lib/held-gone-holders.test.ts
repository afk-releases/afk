/**
 * What a holder held when a hub takeover ended it (AFK-12334). The watcher
 * that settles a held question once its role session stops lives in the
 * memory of the leader that handed it over, and dies with it; the next
 * leader's boot marks the session `error` and settled nothing, so the row
 * stayed with a dead session. The park sweep's tick now settles it.
 *
 * The scripted CLI and the rest of the session manager's shared world live
 * in session-manager-testing.ts, which also says why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HELD_RETRY_MS, heldAnswers } from "@/lib/held-answers";
import { LiveSession } from "@/lib/live-session";
import { sessionManager } from "@/lib/session-manager";
import { startSessionBootSweep } from "@/lib/session-boot-sweep";
import { heldQuestionsFor, markHeldDelivered, openDeferredQuestionsFor } from "@/lib/store/bound/deferred-questions";
import { createProduct, setProductRole, setTodoOnActivity } from "@/lib/store/bound/products";
import { createSession, getSession, listSessionsFor } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { ScriptedCli, testSpec, until, payloads, running } from "./session-manager-testing";
import "./session-wire";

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

describe("what a holder held when a hub takeover ended it (AFK-12334)", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
  const QUESTION = {
    question: "May the rehearsal start?",
    header: "Rehearsal",
    options: [{ label: "Start it", recommended: true }, { label: "Not yet" }],
    kind: "ops" as const,
  };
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

  /** A product with the ops manager on, a live Do on a todo of it, and a session of `job` it held a question with. */
  async function heldWith(job: "ops_manager" | "do") {
    const product = await createProduct(`A takeover product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ops_manager", true);
    const asked = await createTodo(product.id, "Something only ops can bring", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, asked.id, true);
    const askerRow = await createSession("todo", asked.id, "Do", "do");
    const askerCli = new ScriptedCli();
    const asker = new LiveSession(askerRow.id, async () => testSpec(), { query: askerCli.fn });
    live.set(askerRow.id, asker);
    await running(askerCli, asker);
    // An origin is the Do that filed the todo, on a todo of its own.
    const holderRow =
      job === "do"
        ? await createSession("todo", (await createTodo(product.id, "The filer's own work", BY_HUMAN)).id, "Filer", "do")
        : await createSession("product", product.id, "Ops", "ops_manager");
    // Started, and handed the question before its first turn: no init, so no resume handle.
    const holderCli = new ScriptedCli();
    const holder = new LiveSession(holderRow.id, async () => testSpec(), { query: holderCli.fn });
    live.set(holderRow.id, holder);
    await holder.start({ text: "go" });
    await heldAnswers.holdWith(askerRow.id, asked.id, [QUESTION], holderRow.id);
    return { product, asked, askerRow, holderRow, holder };
  }

  const opsRows = async (productId: string) => (await listSessionsFor("product", productId)).filter((s) => s.job === "ops_manager");

  /** Every session of the product's ops manager that was handed the question, once per hand-over. */
  async function handedTo(productId: string): Promise<string[]> {
    const to: string[] = [];
    for (const row of await opsRows(productId)) {
      for (const p of await payloads(row.id, "questions_routed")) if ((p.questions as string[]).includes(QUESTION.question)) to.push(row.id);
    }
    return to;
  }

  it("hands a question a role held when its leader ended to the role's next session, once", async () => {
    const { product, asked, holderRow } = await heldWith("ops_manager");
    expect((await heldQuestionsFor(asked.id)).map((q) => q.deliveredTo)).toEqual([holderRow.id]);

    // The leader goes with the role's watcher, and a new one boots: the role's row reads error, and nothing is live in it.
    live.delete(holderRow.id);
    await startSessionBootSweep();
    expect((await getSession(holderRow.id))!.status).toBe("error");
    expect((await heldQuestionsFor(asked.id)).map((q) => q.deliveredTo)).toEqual([holderRow.id]);

    // The new leader's park sweep ticks: held again, and handed to the role's next session.
    await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);
    expect(await until(async () => (await handedTo(product.id)).length === 1)).toBe(true);
    const [next] = await handedTo(product.id);
    expect(live.get(next)).toBeDefined();
    expect((await heldQuestionsFor(asked.id)).map((q) => [q.deliveredTo, q.answeredAt])).toEqual([[next, null]]);

    // A later tick hands nothing again.
    await heldAnswers.deliverHeld(Date.now() + 2 * HELD_RETRY_MS);
    expect(await handedTo(product.id)).toEqual([next]);
  });

  it("leaves a holder this leader still holds a face for to its own watcher", async () => {
    const { asked, holderRow } = await heldWith("ops_manager");
    await startSessionBootSweep();
    expect((await getSession(holderRow.id))!.status).not.toBe("error");
    await heldAnswers.settleGoneHolders();
    expect((await heldQuestionsFor(asked.id)).map((q) => q.deliveredTo)).toEqual([holderRow.id]);
  });

  it("leaves a row with the session it went to when two settles of its dead holder race a delivery", async () => {
    const { product, asked, holderRow } = await heldWith("ops_manager");
    live.delete(holderRow.id);
    await startSessionBootSweep();
    const other = await createSession("product", product.id, "Ops again", "ops_manager");
    expect(await heldAnswers.settleHeldTo(holderRow.id)).toEqual({ held: 1, forwarded: 0, kept: 0, dropped: 0 });
    const [row] = await heldQuestionsFor(asked.id);
    expect(await markHeldDelivered(row.id, other.id)).toBe(true);
    expect(await heldAnswers.settleHeldTo(holderRow.id)).toBeNull();
    expect((await heldQuestionsFor(asked.id)).map((q) => [q.deliveredTo, q.answeredAt])).toEqual([[other.id, null]]);
  });

  it("holds a row again once when the departing leader's own watcher settles its holder beside the tick", async () => {
    const { product, asked, holderRow } = await heldWith("ops_manager");
    live.delete(holderRow.id);
    await startSessionBootSweep();
    // The old leader's watcher, draining, and the new leader's tick settle the same dead holder at once.
    const settled = await Promise.all([heldAnswers.settleHeldTo(holderRow.id), heldAnswers.settleHeldTo(holderRow.id)]);
    expect(settled.map((s) => s?.held ?? 0).sort()).toEqual([0, 1]);
    await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);
    expect(await until(async () => (await handedTo(product.id)).length === 1)).toBe(true);
  });

  it("forwards an origin's row on an open todo once, and its Do hears it to ask again past it", async () => {
    const { asked, askerRow, holderRow } = await heldWith("do");
    live.delete(holderRow.id);
    await startSessionBootSweep();
    await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);
    await heldAnswers.deliverHeld(Date.now() + 2 * HELD_RETRY_MS);
    expect(await heldQuestionsFor(asked.id)).toEqual([]);
    expect(await until(async () => (await payloads(askerRow.id, "held_answered")).length === 1)).toBe(true);
    expect((await payloads(askerRow.id, "held_answered"))[0]).toMatchObject({
      answers: [{ question: QUESTION.question, forwarded: true, why: "it stopped without settling it" }],
    });
  });

  it("puts the draft made from an origin's question on a closed todo in the Inbox once when two settles race", async () => {
    const { asked, holderRow } = await heldWith("do");
    live.delete(holderRow.id);
    await startSessionBootSweep();
    await setTodoState(BY_PLATFORM, asked.id, "closed");
    const settled = await Promise.all([heldAnswers.settleHeldTo(holderRow.id), heldAnswers.settleHeldTo(holderRow.id)]);
    expect(settled.map((s) => s?.forwarded ?? 0).sort()).toEqual([0, 1]);
    expect(await openDeferredQuestionsFor(asked.id)).toHaveLength(1);
    // The tick after finds nothing out with it.
    await heldAnswers.deliverHeld(Date.now() + HELD_RETRY_MS);
    expect(await openDeferredQuestionsFor(asked.id)).toHaveLength(1);
  });
});
