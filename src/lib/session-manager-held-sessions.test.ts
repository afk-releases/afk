/**
 * A routed batch held for its holder at once, from a session on no todo
 * (AFK-7627): an exploration, a pass or a role asking through `afk-tool`.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { viaCommand } from "@/lib/call-via";
import { heldAnswers } from "@/lib/held-answers";
import { answerDelivery } from "@/lib/answer-delivery";
import { LiveSession } from "@/lib/live-session";
import { sessionManager } from "@/lib/session-manager";
import { routeHooks } from "@/lib/session-hooks";
import { sweepOriginAnswers } from "@/lib/origin-answers-sweep";
import { heldAnswersMessage } from "@/lib/wakes";
import type { Asker } from "@/lib/route-policy";
import type { RoleJob } from "@/lib/domain/jobs";
import { createProduct, getProduct, setProductRole } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, getSession, setSessionCliId } from "@/lib/store/bound/sessions";
import { heldQuestionsDeliveredTo, heldQuestionsOfSession, sessionsOwedAnswers, untoldHeldAnswersOfSession } from "@/lib/store/bound/deferred-questions";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { resultMessage, ScriptedCli, testSpec, drain, until, payloads, running } from "./session-manager-testing";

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

describe("a routed batch from a session on no todo, asked through afk-tool (AFK-7627)", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  const QUESTION = {
    question: "May the nightly backup move to 03:00?",
    header: "Backup hour",
    kind: "ops" as const,
    options: [{ label: "Yes", recommended: true }, { label: "No" }],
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

  /** Each kind of asker on no todo, as its row is made and the route seat its spec gives it. */
  const ASKERS: { kind: string; job: "explore" | "architecture" | RoleJob; asker: Asker }[] = [
    { kind: "an exploration", job: "explore", asker: "attended" },
    { kind: "a pass", job: "architecture", asker: "attended" },
    { kind: "a role", job: "product_manager", asker: "product_manager" },
  ];

  /** A product with its ops manager live, and a live asker of `kind` on it, mid-turn. */
  async function anAskerAndItsHolder(of: (typeof ASKERS)[number]) {
    const made = await createProduct(`A held product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(made.id, "product_manager", true);
    await setProductRole(made.id, "ops_manager", true);
    const product = (await getProduct(made.id))!;
    const opsRow = await createSession("product", product.id, "Ops", "ops_manager");
    const opsCli = new ScriptedCli();
    const ops = new LiveSession(opsRow.id, async () => testSpec(), { query: opsCli.fn });
    live.set(opsRow.id, ops);
    await running(opsCli, ops);
    // An exploration's row carries no mode.
    const row = await createSession("product", product.id, `Asker ${n}`, of.job === "explore" ? undefined : of.job);
    await setSessionCliId(row.id, `cli-${row.id}`);
    const cli = new ScriptedCli();
    const asker = new LiveSession(row.id, async () => ({ ...testSpec(), ...routeHooks(row.id, product, of.asker) }), { query: cli.fn });
    live.set(row.id, asker);
    await running(cli, asker);
    const ref = (await getSession(row.id))!.ref!;
    return { product, opsRow, row, cli, asker, ref };
  }

  describe.each(ASKERS)("from $kind", (of) => {
    it("is held for the role at once, keyed on the session, and the call returns at once saying so", async () => {
      const { opsRow, row, asker, ref } = await anAskerAndItsHolder(of);
      const result = JSON.parse(await viaCommand(() => asker.askQuestions(ASK as never)));
      expect(result.held).toEqual([QUESTION.question]);
      expect(result.heldFor).toBe("the ops manager");
      expect(result.note).toMatch(/^These questions went to the ops manager, and a call through afk-tool can't wait on its answer, so they are held for it/);
      expect(result.note).toContain("then end your turn");
      expect(result.note).not.toContain("wait_for");
      expect((await heldQuestionsOfSession(row.id)).map((q) => [q.todoId, q.heldFor, q.deliveredTo])).toEqual([
        [null, "ops_manager", opsRow.id],
      ]);
      // The holder already has the routed message, naming the asker's own ref.
      expect(await payloads(opsRow.id, "questions_routed")).toMatchObject([{ todo: ref, questions: [QUESTION.question] }]);
      expect(asker.routedTo).toBeNull();
      expect(await payloads(row.id, "questions_held")).toEqual([{ role: "the ops manager", questions: [QUESTION.question], stale: true, command: true }]);
    });

    it("tells a live asker the role's answer as a message in its next turn", async () => {
      const { opsRow, row, cli, asker, ref } = await anAskerAndItsHolder(of);
      await viaCommand(() => asker.askQuestions(ASK as never));
      const outcome = JSON.parse(
        await heldAnswers.answerFromOrigin(opsRow.id, ref, [{ question: QUESTION.question, labels: ["Yes"], why: "the window is quiet then" }]),
      );
      expect(outcome.answered).toEqual([QUESTION.question]);
      // Held for the turn now running, never put into it.
      cli.push(resultMessage());
      expect(
        await until(() => cli.prompts.some((p) => p.includes(`The ops manager has settled what was held for it on ${ref}.`) && p.includes('picked "Yes"'))),
      ).toBe(true);
      expect(await payloads(row.id, "held_answered")).toMatchObject([{ todo: ref, role: "ops manager", answers: [{ question: QUESTION.question, labels: ["Yes"] }] }]);
      expect(await untoldHeldAnswersOfSession(row.id)).toEqual([]);
    });

    it("revives an asker that has ended with the role's answer", async () => {
      const { opsRow, row, asker, ref } = await anAskerAndItsHolder(of);
      await viaCommand(() => asker.askQuestions(ASK as never));
      live.delete(row.id);
      await appendSessionEvent(row.id, "session_ended", { by: "finished" });
      await heldAnswers.answerFromOrigin(opsRow.id, ref, [{ question: QUESTION.question, labels: ["No"], why: "backups run then" }]);
      expect(
        await until(() => spawned.some((c) => c.prompts.some((p) => p.includes(`settled what was held for it on ${ref}`) && p.includes('picked "No"')))),
      ).toBe(true);
    });

    it("waits on the route exactly as now without the mark", async () => {
      const { opsRow, row, asker } = await anAskerAndItsHolder(of);
      void asker.askQuestions(ASK as never);
      await drain();
      expect(await until(() => asker.routedTo === opsRow.id)).toBe(true);
      expect(await heldQuestionsOfSession(row.id)).toEqual([]);
      // Nor does its holder's usage window hold it (AFK-1962's hold is a Do's).
      expect(await asker.holdOnWindow(opsRow.id, "rests until 18:00")).toBe(false);
      expect(asker.routedTo).toBe(opsRow.id);
    });
  });

  it("goes back to the asker as not answered when the role rests without settling it", async () => {
    const { opsRow, row, cli, asker, ref } = await anAskerAndItsHolder(ASKERS[0]);
    await viaCommand(() => asker.askQuestions(ASK as never));
    cli.push(resultMessage());
    await heldAnswers.settleHeldTo(opsRow.id);
    expect(await heldQuestionsDeliveredTo(opsRow.id)).toEqual([]);
    expect(
      await until(() => cli.prompts.some((p) => p.includes(`settled what was held for it on ${ref}`) && p.includes("It sent these on"))),
    ).toBe(true);
    expect(await heldQuestionsOfSession(row.id)).toEqual([]);
  });

  it("is told again by the origin answers sweep where its telling never reached the session", async () => {
    const { opsRow, row, asker, ref } = await anAskerAndItsHolder(ASKERS[1]);
    await viaCommand(() => asker.askQuestions(ASK as never));
    live.delete(row.id);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    // The revive the answer asked for never comes up.
    sessionManager.liveSession = () => {
      throw new Error("no room");
    };
    await heldAnswers.answerFromOrigin(opsRow.id, ref, [{ question: QUESTION.question, labels: ["Yes"], why: "quiet" }]).catch(() => null);
    await drain();
    expect((await untoldHeldAnswersOfSession(row.id)).map((q) => q.question)).toEqual([QUESTION.question]);
    expect(await sessionsOwedAnswers(new Date(Date.now() - 60_000).toISOString())).toContain(row.id);
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(id, async () => testSpec(), { query: cli.fn });
    };
    expect(await sweepOriginAnswers()).toContain(row.id);
    expect(await until(() => spawned.some((c) => c.prompts.some((p) => p.includes('picked "Yes"'))))).toBe(true);
  });

  it("withdraws an exploration's held batch when a person ends it by hand, and keeps a role's", async () => {
    const exploration = await anAskerAndItsHolder(ASKERS[0]);
    await viaCommand(() => exploration.asker.askQuestions(ASK as never));
    await exploration.asker.endByHand();
    expect(await heldQuestionsOfSession(exploration.row.id)).toEqual([]);
    expect(await heldQuestionsDeliveredTo(exploration.opsRow.id)).toEqual([]);
    await expect(
      heldAnswers.answerFromOrigin(exploration.opsRow.id, exploration.ref, [{ question: QUESTION.question, labels: ["Yes"], why: "quiet" }]),
    ).rejects.toThrow(/nothing from .* is out with you/);

    const role = await anAskerAndItsHolder(ASKERS[2]);
    await viaCommand(() => role.asker.askQuestions(ASK as never));
    await role.asker.endByHand();
    expect((await heldQuestionsOfSession(role.row.id)).map((q) => q.question)).toEqual([QUESTION.question]);
  });

  /** The holder dies unread, so what it held waits for its role, and a next session of it comes up on `on`. */
  async function diesThenNext(opsRow: { id: string }, row: { id: string }, on: string) {
    const ops = live.get(opsRow.id)!;
    // Died before it rested: never read them, so they wait for the role again.
    await ops.setStatus("ended");
    await heldAnswers.settleHeldTo(opsRow.id);
    const [waiting] = await heldQuestionsOfSession(row.id);
    expect(waiting.deliveredTo).toBeNull();
    const nextRow = await createSession("product", on, "Ops again", "ops_manager");
    const nextCli = new ScriptedCli();
    const next = new LiveSession(nextRow.id, async () => testSpec(), { query: nextCli.fn });
    live.set(nextRow.id, next);
    await running(nextCli, next);
    nextCli.push(resultMessage());
    expect(await until(() => next.status === "idle")).toBe(true);
    await heldAnswers.deliverHeldTo(next);
    return { nextRow, nextCli };
  }

  it.each([
    [ASKERS[0], (title: string) => `The exploration ${JSON.stringify(title)},`],
    [ASKERS[1], (title: string) => `The pass ${JSON.stringify(title)},`],
    [ASKERS[2], () => "This product's product manager"],
  ])("is handed again from $kind to the role's next session after the one it reached died unread", async (of, who) => {
    const { opsRow, row, asker, ref, product } = await anAskerAndItsHolder(of);
    await viaCommand(() => asker.askQuestions(ASK as never));
    const { nextRow, nextCli } = await diesThenNext(opsRow, row, product.id);
    expect(await payloads(nextRow.id, "questions_routed")).toMatchObject([{ todo: ref, questions: [QUESTION.question], held: true }]);
    expect((await heldQuestionsOfSession(row.id))[0].deliveredTo).toBe(nextRow.id);
    const title = (await getSession(row.id))!.title;
    expect(
      await until(() => nextCli.prompts.some((p) => p.includes(`**${ref} asks you.** ${who(title)} put these questions to you as ops manager`) && p.includes(`(todo: ${ref})`))),
    ).toBe(true);
  });

  it.each([
    [ASKERS[0], (title: string) => `The session ${JSON.stringify(title)}`],
    [ASKERS[2], () => "Its product manager"],
  ])("is held for another product's role from $kind, and handed again there as that product's", async (of, who) => {
    const { opsRow: homeOps, row, asker, ref, product: home } = await anAskerAndItsHolder(of);
    live.delete(homeOps.id);
    const made = await createProduct(`Another held product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(made.id, "ops_manager", true);
    const opsRow = await createSession("product", made.id, "Their ops", "ops_manager");
    const opsCli = new ScriptedCli();
    const ops = new LiveSession(opsRow.id, async () => testSpec(), { query: opsCli.fn });
    live.set(opsRow.id, ops);
    await running(opsCli, ops);
    const across = { ...QUESTION, product: made.name };
    const result = JSON.parse(await viaCommand(() => asker.askQuestions({ questions: [across], remaining_estimate: 0 } as never)));
    expect(result.held).toEqual([QUESTION.question]);
    expect((await heldQuestionsOfSession(row.id)).map((q) => [q.productId, q.heldOn, q.deliveredTo])).toEqual([[home.id, made.id, opsRow.id]]);
    const { nextCli } = await diesThenNext(opsRow, row, made.id);
    const title = (await getSession(row.id))!.title;
    expect(
      await until(() => nextCli.prompts.some((p) => p.includes(`**${ref} asks you, from ${home.name}.** ${who(title)} on ${home.name}, another product,`))),
    ).toBe(true);
  });

  it("tells a session what is still held for a role without asking it to park", () => {
    const settled = [{ question: QUESTION.question, labels: ["Yes"], typed: null, why: "quiet", roleForwarded: false }];
    const session = String(heldAnswersMessage("AFK-1", "ops manager", settled, 2, false, false));
    expect(session).toContain("2 more of your questions are still held for the ops manager: carry on with what these settle, and end your turn when you need the rest, which reaches you the same way.");
    expect(session).not.toContain("wait_for");
    expect(String(heldAnswersMessage("AFK-1", "ops manager", settled, 2))).toContain("park again with wait_for({ role: true }) when you need the rest");
  });
});
