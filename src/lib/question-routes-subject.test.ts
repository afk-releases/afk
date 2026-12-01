/**
 * A standing role's question about a todo an exploration filed (AFK-8175):
 * named as its `subject`, it goes to that exploration first, as a Do's goes
 * to its filer, told where the exploration is live and revived where it has
 * ended; its answer reaches the role as another role's does, and what it
 * forwards goes on by its `kind`.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heldAnswers } from "@/lib/held-answers";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { sessionManager } from "@/lib/session-manager";
import { questionRoutes } from "@/lib/question-routes";
import { roleCardRefusal } from "@/lib/session-specs";
import { routeHooks, storeHooks } from "@/lib/session-hooks";
import { NOBODY } from "@/lib/route-policy";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { createDoc } from "@/lib/store/bound/docs";
import { openDeferredQuestionsOfSession } from "@/lib/store/bound/deferred-questions";
import { createProduct, getProduct, setProductRole } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, getSession, setSessionCliId } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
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

describe("a role's question about a todo an exploration filed", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
  const realFactory = sessionManager.liveSession;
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

  const QUESTION = {
    question: "Should AFK-5517's Journey line stop naming the retired journey?",
    header: "Journey line",
    options: [{ label: "Drop it", recommended: true }, { label: "Keep it" }],
  };

  async function aProduct(roles: RoleJob[] = ["tech_lead", "ops_manager", "ux_manager"]) {
    const product = await createProduct(`A subject product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    for (const job of roles) await setProductRole(product.id, job, true);
    return (await getProduct(product.id))!;
  }

  /** An exploration that filed a todo and has ended, as a person's End leaves it. */
  async function anEndedExploration(productId: string, by = "you") {
    const row = await createSession("product", productId, "Why the journey line held a release");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await appendSessionEvent(row.id, "session_ended", { by });
    const todo = await createTodo(productId, "The journey line names a retired journey", { creator: "agent", sessionId: row.id });
    return { row, todo };
  }

  async function aLiveSession(productId: string, job: RoleJob | "explore", title: string = job) {
    const row = job === "explore" ? await createSession("product", productId, title) : await createSession("product", productId, title, job);
    await setSessionCliId(row.id, `cli-${row.id}`);
    const cli = new ScriptedCli();
    const session = new LiveSession(row.id, async () => testSpec(), { query: cli.fn });
    live.set(row.id, session);
    await running(cli, session);
    return { row, cli, session };
  }

  /** The tech lead, live, its route and its stores as production builds them. */
  async function aTechLead(product: Awaited<ReturnType<typeof aProduct>>) {
    const row = await createSession("product", product.id, "Tech lead", "tech_lead");
    const cli = new ScriptedCli();
    const session = new LiveSession(
      row.id,
      async () => ({
        ...testSpec(),
        cardRefusal: async (input: Parameters<typeof roleCardRefusal>[2]) => await roleCardRefusal(row.id, "tech_lead", input),
        ...routeHooks(row.id, product, "tech_lead"),
        ...storeHooks(row.id, product.id),
      }),
      { query: cli.fn },
    );
    live.set(row.id, session);
    await running(cli, session);
    return { row, cli, session, ref: (await getSession(row.id))!.ref! };
  }

  it("revives the ended exploration with the question, and its answer reaches the role with nothing in the Inbox", async () => {
    const product = await aProduct();
    const { row: explore, todo } = await anEndedExploration(product.id);
    const lead = await aTechLead(product);

    const call = lead.session.askQuestions({ questions: [{ ...QUESTION, subject: { ref: todo.ref } }], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => lead.session.routedTo === explore.id)).toBe(true);
    expect(spawned.map((s) => s.id)).toEqual([explore.id]);
    expect(liveSessions.get(explore.id)?.revivedBy).toEqual(new Set([lead.row.id]));
    expect(await payloads(explore.id, "questions_routed")).toMatchObject([{ todo: lead.ref, subject: todo.ref, questions: [QUESTION.question] }]);
    const words = spawned[0].cli;
    expect(await until(() => words.prompts.some((p) => p.includes(`${lead.ref} asks you first`)))).toBe(true);
    const message = words.prompts.find((p) => p.includes(`${lead.ref} asks you first`))!;
    expect(message).toContain(`about ${todo.ref}`);
    expect(message).toContain(`(todo: ${lead.ref}, the tech lead's own ref, not ${todo.ref})`);

    expect(
      await heldAnswers.answerFromOrigin(explore.id, lead.ref, [{ question: QUESTION.question, labels: ["Drop it"], why: "the journey was retired" }]),
    ).toContain(`"answered":[${JSON.stringify(QUESTION.question)}]`);
    expect(JSON.parse(await call).answers[0]).toMatchObject({ answer: "Drop it", answeredBy: (await getSession(explore.id))!.ref });
    expect(await openDeferredQuestionsOfSession(lead.row.id)).toEqual([]);
  });

  it("tells a live exploration, and starts nothing", async () => {
    const product = await aProduct();
    const explore = await aLiveSession(product.id, "explore", "A live exploration");
    const todo = await createTodo(product.id, "Filed while live", { creator: "agent", sessionId: explore.row.id });
    const lead = await aTechLead(product);

    void lead.session.askQuestions({ questions: [{ ...QUESTION, subject: { ref: todo.ref } }], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => lead.session.routedTo === explore.row.id)).toBe(true);
    expect(spawned).toEqual([]);
    expect(await until(() => explore.cli.prompts.some((p) => p.includes(`${lead.ref} asks you first`)))).toBe(true);
  });

  it("puts what the exploration forwards to the role its kind names, and an unmarked forward in the person's Inbox", async () => {
    const product = await aProduct();
    const ux = await aLiveSession(product.id, "ux_manager");
    const { row: explore, todo } = await anEndedExploration(product.id);
    const lead = await aTechLead(product);
    const subject = { ref: todo.ref };

    void lead.session.askQuestions({ questions: [{ ...QUESTION, kind: "ux", subject }], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => lead.session.routedTo === explore.id)).toBe(true);
    await heldAnswers.answerFromOrigin(explore.id, lead.ref, [{ question: QUESTION.question, forward: true, why: "the wording is the UX manager's" }]);
    expect(await until(() => lead.session.routedTo === ux.row.id)).toBe(true);
    expect(await payloads(ux.row.id, "questions_routed")).toMatchObject([{ todo: lead.ref, questions: [QUESTION.question] }]);

    // Unmarked, the forward goes where the question went on main, the person,
    // as an origin's forward reaches a Do's (AFK-2831): back to the role, which
    // asks it again for the person, and it is stored in their Inbox.
    const other = await anEndedExploration(product.id);
    const lead2 = await aTechLead(product);
    const unmarked = { ...QUESTION, question: "Is the retired journey still wanted anywhere?", subject: { ref: other.todo.ref } };
    const call = lead2.session.askQuestions({ questions: [unmarked], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => lead2.session.routedTo === other.row.id)).toBe(true);
    await heldAnswers.answerFromOrigin(other.row.id, lead2.ref, [{ question: unmarked.question, forward: true, why: "the person holds that" }]);
    expect(JSON.parse(await call).sentOn).toMatchObject([{ question: unmarked.question, by: (await getSession(other.row.id))!.ref }]);
    const again = { questions: [{ ...unmarked, for_user: true }], remaining_estimate: 0 } as never;
    expect(JSON.parse(await lead2.session.askQuestions(again)).notStoredYet).toBeDefined();
    await lead2.session.askQuestions(again);
    expect((await openDeferredQuestionsOfSession(lead2.row.id)).map((q) => q.question)).toEqual([unmarked.question]);
    expect(await payloads(other.row.id, "questions_routed")).toHaveLength(1);
  });

  it("skips the exploration for consent marked ops, for a hand-over, and for a document the role owns", async () => {
    const product = await aProduct();
    const { todo } = await anEndedExploration(product.id);
    const lead = await createSession("product", product.id, "Tech lead", "tech_lead");
    const { route } = routeHooks(lead.id, product, "tech_lead");
    const { reach } = routeHooks(lead.id, product, "tech_lead");
    expect(route).toMatchObject({ asker: "tech_lead", origin: false });
    expect(await reach!.subjectFiled!([{ ...QUESTION, subject: { ref: todo.ref } }] as never)).toBe(true);

    // The role's own document, by title or by id, is the role's to settle.
    const doc = await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Verification standard", "1.2 ...");
    await createDoc({ productId: product.id, roleJob: "ux_manager" }, "UX standard", "...");
    expect(await reach!.ownDoc!({ question: "Does the Verification standard cover it?", options: [] } as never, "tech_lead")).toBe(true);
    expect(await reach!.ownDoc!({ question: `Does doc:${doc.id} cover it?`, options: [] } as never, "tech_lead")).toBe(true);
    expect(await reach!.ownDoc!({ question: "Does the UX standard cover it?", options: [] } as never, "tech_lead")).toBe(false);

    // Driven end to end: none of the three reaches the exploration.
    const ops = await aLiveSession(product.id, "ops_manager");
    const asking = await aTechLead(product);
    void asking.session.askQuestions({ questions: [{ ...QUESTION, kind: "ops", subject: { ref: todo.ref } }], remaining_estimate: 0 } as never);
    await drain();
    expect(await until(() => asking.session.routedTo === ops.row.id)).toBe(true);
    const owning = await aTechLead(product);
    void owning.session.askQuestions({
      questions: [{ ...QUESTION, question: "Should the Verification standard name this?", subject: { ref: todo.ref } }],
      remaining_estimate: 0,
    } as never);
    await drain();
    expect(owning.session.routedTo).toBeNull();
    expect(spawned).toEqual([]);
  });

  it("reaches no filer but an exploration's, on the role's own product, for a batch about that one todo", async () => {
    const product = await aProduct();
    const { todo, row: explore } = await anEndedExploration(product.id);
    const lead = await createSession("product", product.id, "Tech lead", "tech_lead");
    const asked = (ref: string) => [{ ...QUESTION, subject: { ref } }] as never;
    const filedBy = async (job: string, altitude: "product" | "todo" = "product") => {
      const filer = await createSession(altitude, altitude === "todo" ? (await createTodo(product.id, "Its own", BY_HUMAN)).id : product.id, job, job as never);
      await setSessionCliId(filer.id, `cli-${filer.id}`);
      return (await createTodo(product.id, `Filed by ${job}`, { creator: "agent", sessionId: filer.id })).ref;
    };

    expect(await questionRoutes.subjectFiler(product.id, asked(todo.ref))).toMatchObject({ filer: { id: explore.id } });
    // A part of afk, a role, a Verify, a Do and a Chat route as before.
    expect(await questionRoutes.subjectFiler(product.id, asked((await createTodo(product.id, "By a part", BY_HUMAN)).ref))).toBeNull();
    for (const job of ["product_manager", "verify"]) expect(await questionRoutes.subjectFiler(product.id, asked(await filedBy(job)))).toBeNull();
    for (const job of ["do", "chat"]) expect(await questionRoutes.subjectFiler(product.id, asked(await filedBy(job, "todo")))).toBeNull();
    // No subject, a todo on another product, or a batch naming two.
    expect(await questionRoutes.subjectFiler(product.id, [QUESTION] as never)).toBeNull();
    expect(await questionRoutes.subjectFiler((await aProduct()).id, asked(todo.ref))).toBeNull();
    const second = await anEndedExploration(product.id);
    const two = [{ ...QUESTION, subject: { ref: todo.ref } }, { ...QUESTION, question: "And?", subject: { ref: second.todo.ref } }];
    expect(await questionRoutes.subjectFiler(product.id, two as never)).toBeNull();
    // A successor naming no subject is the head's.
    expect(await questionRoutes.subjectFiler(product.id, [{ ...QUESTION, subject: { ref: todo.ref } }, { ...QUESTION, question: "And?" }] as never)).not.toBeNull();
    expect(await questionRoutes.routeToSubjectFiler(lead.id, "tech_lead", two as never)).toEqual(NOBODY);
    expect(spawned).toEqual([]);
  });

  it("gives an exploration and a Do no new rung", async () => {
    const product = await aProduct();
    const explore = await createSession("product", product.id, "An exploration");
    const hooks = routeHooks(explore.id, product, "attended");
    expect(hooks.reach!.subjectFiled).toBeUndefined();
    expect(hooks.reach!.origin).toBeUndefined();
  });
});
