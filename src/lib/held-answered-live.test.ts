/**
 * A held copy of a lost ask that a later route settled (AFK-13024). A pod's
 * deletion killed a Do mid-ask and the role session holding its route; afk
 * held the lost ask again for the role's restarted session, the revived Do
 * asked the same question again, and the role answered that live route. The
 * held copy stayed unsettled, so when the role rested `settleHeldTo`
 * forwarded it as "it stopped without settling it", and with the Do's todo
 * closed it reached the user as a drafted todo nobody needed.
 *
 * The scripted CLI and the rest of the session manager's shared world live
 * in session-manager-testing.ts, which also says why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heldAnswers } from "@/lib/held-answers";
import { LiveSession } from "@/lib/live-session";
import { sessionManager } from "@/lib/session-manager";
import { getDeferredQuestion, heldQuestionsFor, openDeferredQuestionsFor } from "@/lib/store/bound/deferred-questions";
import { createProduct, setProductRole, setTodoOnActivity } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { ScriptedCli, testSpec, doRouteOf, initMessage, resultMessage, until, payloads, running } from "./session-manager-testing";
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

describe("a held copy of a lost ask that a later route settled (AFK-13024)", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
  const QUESTION = {
    question: "May the rehearsal start?",
    header: "Rehearsal",
    options: [{ label: "Start it", recommended: true }, { label: "Not yet" }],
    kind: "ops" as const,
  };
  let n = 0;
  const realFactory = sessionManager.liveSession;
  beforeEach(() => {
    sessionManager.liveSession = (id) => new LiveSession(id, async () => testSpec(), { query: new ScriptedCli().fn });
  });
  afterEach(() => {
    sessionManager.liveSession = realFactory;
    vi.useRealTimers();
  });

  /** A product with the ops manager on, a live Do on a todo of it, and a running session of the role holding the Do's lost ask. */
  async function lostAskHeld(before?: (askerId: string, holderId: string) => Promise<void>) {
    const product = await createProduct(`A lost ask product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ops_manager", true);
    const asked = await createTodo(product.id, "Something only ops can bring", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, asked.id, true);
    const askerRow = await createSession("todo", asked.id, "Do", "do");
    const askerCli = new ScriptedCli();
    // Read from the store, the held copy makes the re-ask a refill (AFK-13163),
    // so the Do here can't read it, as where that read fails, and its re-ask
    // takes a live route.
    const asker = new LiveSession(askerRow.id, async () => ({ ...testSpec(), ...(await doRouteOf(askerRow.id, asked)), heldBy: undefined }), { query: askerCli.fn });
    live.set(askerRow.id, asker);
    await running(askerCli, asker);
    const holderRow = await createSession("product", product.id, "Ops", "ops_manager");
    const holderCli = new ScriptedCli();
    const holder = new LiveSession(holderRow.id, async () => testSpec(), { query: holderCli.fn });
    live.set(holderRow.id, holder);
    await holder.start({ text: "go" });
    holderCli.push(initMessage(`cli-${holderRow.id}`));
    expect(await until(() => holder.status === "running")).toBe(true);
    await before?.(askerRow.id, holderRow.id);
    await heldAnswers.holdWith(askerRow.id, asked.id, [QUESTION], holderRow.id);
    const [row] = await heldQuestionsFor(asked.id);
    return { product, asked, askerRow, asker, holderRow, holder, holderCli, row };
  }

  /** The Do asks the lost question afresh, its live call joins the holder's route, and the role answers it there. */
  async function answeredLive(w: Awaited<ReturnType<typeof lostAskHeld>>) {
    const call = w.asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never);
    expect(await until(() => w.asker.routedTo === w.holderRow.id)).toBe(true);
    const out = JSON.parse(await heldAnswers.answerFromOrigin(w.holderRow.id, w.asked.ref, [{ question: QUESTION.question, labels: ["Start it"], why: "the policy covers it" }]));
    expect(out.answered).toEqual([QUESTION.question]);
    expect(JSON.parse(await call).answers).toMatchObject([{ answer: "Start it" }]);
  }

  /** The holder ends its turn with the held copy still out with it. */
  async function holderRests(w: Awaited<ReturnType<typeof lostAskHeld>>) {
    vi.useFakeTimers();
    w.holderCli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(0);
    expect(w.holder.status).toBe("idle");
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    expect(await until(async () => (await heldQuestionsFor(w.asked.id)).length === 0)).toBe(true);
  }

  /** An answer of the question on the Do's log, as a live route or a held settle writes it. */
  async function answeredBy(askerId: string, holderId: string, extra: Record<string, unknown> = {}) {
    await appendSessionEvent(askerId, "origin_answered", {
      origin: "the role",
      originSessionId: holderId,
      question: QUESTION,
      answer: "Start it",
      labels: ["Start it"],
      why: "the policy covers it",
      ...extra,
    });
  }

  it("drops the held copy when its role rests, rather than forwarding it to the Do", async () => {
    const w = await lostAskHeld();
    await answeredLive(w);
    await holderRests(w);
    expect(await getDeferredQuestion(w.row.id)).toMatchObject({ answeredAt: null, withdrawnReason: "a later route settled the same question" });
    expect(await payloads(w.askerRow.id, "held_answered")).toEqual([]);
    expect(await openDeferredQuestionsFor(w.asked.id)).toEqual([]);
  });

  it("drops it before making a draft of it once the Do's todo has closed", async () => {
    const w = await lostAskHeld();
    await answeredLive(w);
    live.delete(w.askerRow.id);
    await setTodoState(BY_PLATFORM, w.asked.id, "closed", "done");
    await holderRests(w);
    expect(await getDeferredQuestion(w.row.id)).toMatchObject({ answeredAt: null, card: null, withdrawnReason: "a later route settled the same question" });
    expect(await payloads(w.askerRow.id, "held_answered")).toEqual([]);
    expect(await openDeferredQuestionsFor(w.asked.id)).toEqual([]);
  });

  it("drops it where another session of the same role answered the later route", async () => {
    const w = await lostAskHeld();
    const next = await createSession("product", w.product.id, "Ops again", "ops_manager");
    await answeredBy(w.askerRow.id, next.id);
    await holderRests(w);
    expect(await getDeferredQuestion(w.row.id)).toMatchObject({ withdrawnReason: "a later route settled the same question" });
  });

  describe("still forwards it to the Do", () => {
    async function forwarded(w: Awaited<ReturnType<typeof lostAskHeld>>) {
      await holderRests(w);
      expect(await getDeferredQuestion(w.row.id)).toMatchObject({ withdrawnAt: null, why: "it stopped without settling it" });
      expect(await payloads(w.askerRow.id, "held_answered")).toMatchObject([{ answers: [{ question: QUESTION.question, forwarded: true }] }]);
    }

    it("where nothing answered it since", async () => {
      await forwarded(await lostAskHeld());
    });

    it("where only a held settle answered it", async () => {
      const w = await lostAskHeld();
      await answeredBy(w.askerRow.id, w.holderRow.id, { held: true });
      await forwarded(w);
    });

    it("where another role answered it", async () => {
      const w = await lostAskHeld();
      await setProductRole(w.product.id, "tech_lead", true);
      const lead = await createSession("product", w.product.id, "Tech lead", "tech_lead");
      await answeredBy(w.askerRow.id, lead.id);
      await forwarded(w);
    });

    it("where the answer came before the copy was held", async () => {
      // Held after that answer: the copy is the newer ask.
      await forwarded(await lostAskHeld(async (askerId, holderId) => await answeredBy(askerId, holderId)));
    });
  });
});
