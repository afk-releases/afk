// @vitest-environment node
/*
 * AFK-11253: a Verify that files a todo answers nothing (AFK-1892), so a Do
 * on it had nobody to hear its questions but a role, and its plan reached
 * the user. The tech lead hears them in the Verify's place, as the todo's
 * filer, past the same skips as the filer rung, and what it sends on goes
 * on as a filer's forward does.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { heldAnswers } from "@/lib/held-answers";
import { LiveSession } from "@/lib/live-session";
import { questionRoutes } from "@/lib/question-routes";
import { NOBODY } from "@/lib/route-policy";
import { heldQuestionsFor, settleHeldQuestion } from "@/lib/store/bound/deferred-questions";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession, setSessionCliId } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { ROUTE_PARK_MS } from "@/lib/session-cards";
import type { RoleJob } from "@/lib/domain/jobs";
import { ScriptedCli, testSpec, doRouteOf, drain, until, payloads, running } from "./session-manager-testing";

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

describe("a todo a Verify filed, heard by the tech lead in its place", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const QUESTION = { question: "Fix it in the reader, not the writer?", options: [{ label: "The reader", recommended: true }, { label: "The writer" }] };
  let n = 0;

  afterEach(() => vi.useRealTimers());

  /** A product with `roles` on, each live; a todo a Verify filed, with a Do on it. */
  async function aVerifyFiledDo(roles: RoleJob[]) {
    const product = await createProduct(`A Verify-filed product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const rows = {} as Record<RoleJob, Awaited<ReturnType<typeof createSession>>>;
    const clis = {} as Record<RoleJob, ScriptedCli>;
    for (const job of roles) {
      await setProductRole(product.id, job, true);
      const row = await createSession("product", product.id, "A role", job);
      const cli = new ScriptedCli();
      const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
      live.set(row.id, session);
      await running(cli, session);
      rows[job] = row;
      clis[job] = cli;
    }
    const verify = await createSession("product", product.id, "Verify the change on s/AFK-1/fix", "verify");
    await setSessionCliId(verify.id, `cli-${verify.id}`);
    const filed = await createTodo(product.id, "Verify F1: the reader drops a row", { creator: "agent", sessionId: verify.id });
    const askerRow = await createSession("todo", filed.id, "Do", "do");
    const askerCli = new ScriptedCli();
    const asker = new LiveSession(
      askerRow.id,
      async () => ({
        ...testSpec(),
        ...(await doRouteOf(askerRow.id, filed)),
        // A stale route holds as the Do's own spec holds it, as the filer's where it went as the origin (AFK-4718).
        holdWith: async (qs: Parameters<typeof heldAnswers.holdWith>[2], holderId: string, images: Parameters<typeof heldAnswers.holdWith>[4], origin?: boolean) =>
          await heldAnswers.holdWith(askerRow.id, filed.id, qs, holderId, images, origin),
        parkOnHeld: async () => await heldAnswers.parkOnHeld(askerRow.id, filed.id),
      }),
      { query: askerCli.fn },
    );
    live.set(askerRow.id, asker);
    await running(askerCli, asker);
    return { product, rows, clis, verify, asker, askerRow, filed };
  }

  it("puts a Do's question to the tech lead as the filer's route, and never reaches the Verify", async () => {
    const { rows, verify, asker, filed } = await aVerifyFiledDo(["tech_lead", "product_manager"]);
    void asker.askQuestions({ questions: [{ ...QUESTION, kind: "product" }], remaining_estimate: 0 } as never);
    await drain();

    expect(await until(() => asker.routedTo === rows.tech_lead.id)).toBe(true);
    const [routed] = await payloads(rows.tech_lead.id, "questions_routed");
    expect(routed).toMatchObject({ todo: filed.ref, questions: [QUESTION.question], filer: true });
    expect(await payloads(rows.product_manager.id, "questions_routed")).toEqual([]);
    expect(await payloads(verify.id, "questions_routed")).toEqual([]);
    expect(live.has(verify.id)).toBe(false);
  });

  it("tells the tech lead it hears them in the Verify's place, and where its forward goes", async () => {
    const { rows, clis, asker } = await aVerifyFiledDo(["tech_lead"]);
    void asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => asker.routedTo === rows.tech_lead.id)).toBe(true);
    const said = () => clis.tech_lead.prompts.find((p) => p.includes(QUESTION.question));
    expect(await until(() => !!said())).toBe(true);
    expect(said()).toContain('"Verify the change on s/AFK-1/fix", the Verify that filed this todo for what it found, answers nothing, so they come to you as tech lead in its place');
    expect(said()).toContain("What you forward goes on to the role its kind names");
  });

  it("answers as the filer: the Do's answer names the tech lead's session", async () => {
    const { rows, asker, filed } = await aVerifyFiledDo(["tech_lead"]);
    const call = asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => asker.routedTo === rows.tech_lead.id)).toBe(true);
    await heldAnswers.answerFromOrigin(rows.tech_lead.id, filed.ref, [{ question: QUESTION.question, labels: ["The reader"], why: "the reader is where the row drops" }]);
    expect(JSON.parse(await call).answers[0]).toMatchObject({ answer: "The reader", answeredBy: rows.tech_lead.ref, why: "the reader is where the row drops" });
  });

  it("puts a question marked ops to the ops manager, never to the tech lead in the Verify's place", async () => {
    const { rows, asker, filed } = await aVerifyFiledDo(["tech_lead", "ops_manager"]);
    void asker.askQuestions({ questions: [{ ...QUESTION, kind: "ops" }], remaining_estimate: 0 } as never);
    await drain();

    expect(await until(() => asker.routedTo === rows.ops_manager.id)).toBe(true);
    expect(await payloads(rows.ops_manager.id, "questions_routed")).toMatchObject([{ todo: filed.ref, questions: [QUESTION.question] }]);
    expect(await payloads(rows.tech_lead.id, "questions_routed")).toEqual([]);
  });

  it("sends what the tech lead forwards on to the role its kind names, then back to the Do", async () => {
    const { rows, asker, filed } = await aVerifyFiledDo(["tech_lead", "ux_manager"]);
    const call = asker.askQuestions({ questions: [{ ...QUESTION, kind: "ux" }], remaining_estimate: 0 } as never);
    await drain();
    // Marked ux, but the filer rung comes first: the tech lead hears it in the Verify's place.
    expect(await until(() => asker.routedTo === rows.tech_lead.id)).toBe(true);

    await heldAnswers.answerFromOrigin(rows.tech_lead.id, filed.ref, [{ question: QUESTION.question, forward: true, why: "the UX manager's" }]);
    expect(await until(() => asker.routedTo === rows.ux_manager.id)).toBe(true);
    expect(await payloads(rows.ux_manager.id, "questions_routed")).toMatchObject([{ todo: filed.ref, questions: [QUESTION.question], asker: asker.id }]);
    expect(asker.status).not.toBe("awaiting_permission");

    await heldAnswers.answerFromOrigin(rows.ux_manager.id, filed.ref, [{ question: QUESTION.question, forward: true, why: "the user's taste" }]);
    expect(JSON.parse(await call).sentOn).toEqual([{ question: QUESTION.question, by: expect.any(String), role: "UX manager", why: "the user's taste" }]);
    expect(asker.routedTo).toBeNull();
    expect(await payloads(rows.tech_lead.id, "questions_routed")).toHaveLength(1);
  });

  it("gives what the tech lead forwards back to the Do where no other role takes it, never back to itself", async () => {
    const { rows, asker, filed } = await aVerifyFiledDo(["tech_lead"]);
    const call = asker.askQuestions({ questions: [{ ...QUESTION, kind: "verification" }], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => asker.routedTo === rows.tech_lead.id)).toBe(true);
    await heldAnswers.answerFromOrigin(rows.tech_lead.id, filed.ref, [{ question: QUESTION.question, forward: true, why: "the user's call" }]);
    expect(JSON.parse(await call).sentOn).toEqual([{ question: QUESTION.question, by: expect.any(String), role: "tech lead", why: "the user's call" }]);
    expect(asker.routedTo).toBeNull();
    expect(await payloads(rows.tech_lead.id, "questions_routed")).toHaveLength(1);
  });

  it("holds a stale route for the tech lead as the filer, so what it sends on goes past it when asked again (AFK-4718)", async () => {
    const { rows, asker, filed } = await aVerifyFiledDo(["tech_lead"]);
    const call = asker.askQuestions({ questions: [QUESTION], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => asker.routedTo === rows.tech_lead.id)).toBe(true);
    expect(await asker.parkStaleRoute(rows.tech_lead.id, Date.now() + ROUTE_PARK_MS)).toBe(true);
    expect(JSON.parse(await call).held).toEqual([QUESTION.question]);

    const [held] = await heldQuestionsFor(filed.id);
    expect(held).toMatchObject({ heldFor: "tech_lead", heldOrigin: true, deliveredTo: rows.tech_lead.id });
    await settleHeldQuestion(held.id, { labels: [], typed: null, by: rows.tech_lead.ref!, why: "the user's call", forwarded: true });

    expect(await questionRoutes.originPassedBy(filed.id, [QUESTION] as never)).toBe("tech_lead");
    expect(await questionRoutes.routeToOrigin(asker.id, filed.id, [QUESTION] as never)).toEqual(NOBODY);
  });

  it("falls to the role rung as before where the tech lead is off", async () => {
    const { rows, asker, filed } = await aVerifyFiledDo(["product_manager"]);
    expect(await questionRoutes.routeToOrigin(asker.id, filed.id, [QUESTION] as never)).toEqual(NOBODY);
    void asker.askQuestions({ questions: [{ ...QUESTION, kind: "product" }], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => asker.routedTo === rows.product_manager.id)).toBe(true);
    const [routed] = await payloads(rows.product_manager.id, "questions_routed");
    expect(routed).not.toHaveProperty("filer");
  });
});
