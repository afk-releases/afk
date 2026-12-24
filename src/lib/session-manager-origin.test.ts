/**
 * Questions routed to the session that filed the todo, and the work that
 * session is woken for.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { describe, expect, it, vi } from "vitest";
import { filerReach } from "@/lib/filer-reach";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { liveAnswerPayload } from "@/lib/session-asking";
import { reached } from "@/lib/route-policy";
import { routeHooks } from "@/lib/session-hooks";
import { startClock } from "./clock";
import { ROLL_UP_RULE } from "./wakes";
import { createDoc } from "@/lib/store/bound/docs";
import { offerFoundWorkNow, getEpicClaim } from "@/lib/store/bound/epic-claims";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession, getSession, setSessionCliId, listSessionEvents } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { notifySessionBlocked } from "@/lib/push";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { classifyRest, classifyPeerTurn } from "./rest-verdict";
import { notifySessionWaiting, notifyProviderStop } from "@/lib/push";
import {
  ScriptedCli,
  testSpec,
  doSeat,
  stub,
  makeSession,
  drain,
  until,
  eventTypes,
  payloads,
  wordsOf,
  running,
  postToolUse,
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


/**
 * AFK-162. A card answer came back to the auto-mode classifier as tool
 * output, which never counts as consent — so "yes, run kubectl" typed into a
 * card left the next kubectl blocked. The hook relays the user's words
 * beside the result, and only those.
 */
/* AFK-178. A Do's questions go to the exploration that filed its todo before
   the user. What these pin is the parking: out with the origin a card rings
   nothing and the session reads running; the origin's answers come back marked
   and relay nothing to the classifier; a forward moves the call onto the slot;
   and the user can still answer first. */
describe("questions routed to the origin", () => {
  const ORIGIN = { sessionId: "origin-1", ref: "AFK-182", label: "AFK-182" };
  const ASK = {
    questions: [
      { question: "Cap?", options: [{ label: "A todo title's", recommended: true }, { label: "80" }] },
      { question: "Where?", options: [{ label: "Row", recommended: true }, { label: "Card" }] },
    ],
    remaining_estimate: 0,
  };
  const text = (result: string) => [{ type: "text", text: result }];
  // A `hand` question is written for the user already, so the origin's
  // forward of one keeps its route to the card (AFK-2831): what the card
  // says of a forward is driven with these.
  const HAND = { wall: "physical", why: "a hand on the device", tried: "no route reaches a hand" };
  const HAND_ASK = { ...ASK, questions: ASK.questions.map((q) => ({ ...q, hand: HAND })) };

  async function routedSession(cli: ScriptedCli, to: typeof ORIGIN | null = ORIGIN) {
    const routeQuestions = vi.fn(async (_qs: unknown) => to);
    const made = await makeSession(cli, {
      specFactory: async () => ({ ...testSpec(), route: doSeat(), reach: { origin: stub(routeQuestions) } }) as ReturnType<typeof testSpec>,
    });
    return { ...made, routeQuestions };
  }

  it("parks out with the origin: nothing rings, and the session reads running", async () => {
    const cli = new ScriptedCli();
    const { id, session, routeQuestions } = await routedSession(cli);
    await running(cli, session);
    void session.askQuestions(ASK as never);
    await drain();

    expect(routeQuestions).toHaveBeenCalledWith(ASK.questions);
    expect(session.routedTo).toBe("origin-1");
    expect(session.status).toBe("running");
    expect(session.pendingPermission).toBeNull();
    expect(await eventTypes(id)).not.toContain("permission_request");
    expect(session.grillState?.routedTo).toBe("AFK-182");
  });

  // AFK-7439: a Verification standard edit marked so went to the ops
  // manager that filed the todo, which only forwarded it to the tech lead.
  describe("a question about a role's own document", () => {
    const LEAD = { sessionId: "lead-1", ref: "AFK-9", label: "AFK-9" };
    const EDIT = {
      question: "Will you add this sentence to Verification standard rule 1.2?",
      kind: "verification",
      options: [{ label: "Add it", recommended: true }, { label: "Reword it" }],
    };

    async function ownDocSession(cli: ScriptedCli) {
      const origin = vi.fn(async (_qs: unknown) => ORIGIN);
      const role = vi.fn(async (_job: unknown, _qs: unknown) => LEAD);
      const ownDoc = vi.fn(async (head: { question: string }, _job: unknown) => head.question.includes("Verification standard"));
      const made = await makeSession(cli, {
        specFactory: async () =>
          ({
            ...testSpec(),
            route: doSeat(["tech_lead", "ops_manager"]),
            reach: { origin: stub(origin), role: async (job: never, qs: never) => reached((await role(job, qs))!), ownDoc },
          }) as ReturnType<typeof testSpec>,
      });
      return { ...made, origin, role, ownDoc };
    }

    it("reaches the role that owns it first, past the filer", async () => {
      const cli = new ScriptedCli();
      const { session, origin, role, ownDoc } = await ownDocSession(cli);
      await running(cli, session);
      void session.askQuestions({ questions: [EDIT], remaining_estimate: 0 } as never);
      await drain();

      expect(ownDoc).toHaveBeenCalledWith(expect.objectContaining({ question: EDIT.question }), "tech_lead");
      expect(origin).not.toHaveBeenCalled();
      expect(role).toHaveBeenCalledWith("tech_lead", [EDIT]);
      expect(session.routedTo).toBe("lead-1");
    });

    it("reads the role's own documents on the product, and never skips a filer that is that role", async () => {
      const product = await createProduct(`An own-document product ${Date.now()}`, { clientId: PERSONAL_CLIENT_ID });
      const doc = await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Verification standard", "1.2 ...");
      // A tree copy carries no owner.
      await createDoc({ productId: product.id }, "Design system", "...");
      const ask = async (filerJob: "ops_manager" | "tech_lead", question: string) => {
        const filer = await createSession("product", product.id, "A role", filerJob);
        const todo = await createTodo(product.id, "Work", { creator: "agent", sessionId: filer.id });
        const doRow = await createSession("todo", todo.id, "Do");
        const { reach } = routeHooks(doRow.id, product, "do", { id: todo.id, creatorSessionId: filer.id });
        return await reach!.ownDoc!({ question, options: [] } as never, "tech_lead");
      };
      expect(await ask("ops_manager", EDIT.question)).toBe(true);
      expect(await ask("ops_manager", `Will you cut 2.33 from doc:${doc.id}?`)).toBe(true);
      expect(await ask("ops_manager", "Will you add this to the Design system?")).toBe(false);
      expect(await ask("tech_lead", EDIT.question)).toBe(false);
    });

    it("goes to the filer as ever where it is unmarked, or names no document of its role", async () => {
      for (const q of [{ ...EDIT, kind: undefined }, { ...EDIT, question: "Is 1.2's proof enough here?" }]) {
        const cli = new ScriptedCli();
        const { session, origin, role } = await ownDocSession(cli);
        await running(cli, session);
        void session.askQuestions({ questions: [q], remaining_estimate: 0 } as never);
        await drain();
        expect(origin).toHaveBeenCalled();
        expect(role).not.toHaveBeenCalled();
        expect(session.routedTo).toBe("origin-1");
      }
    });
  });

  it("hands the origin's answers back marked", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await routedSession(cli);
    await running(cli, session);
    const call = session.askQuestions(ASK as never);
    await drain();

    expect(
      await session.answerFromOrigin(ORIGIN, [
        { question: "Cap?", labels: ["A todo title's"], why: "the slot is a todo title's" },
        { question: "Where?", labels: ["Row"], why: "the transcript is where answers live" },
      ]),
    ).toEqual({ answered: ["Cap?", "Where?"], forwarded: [], notApplied: [] });
    const result = await call;
    expect(JSON.parse(result).answers).toEqual([
      {
        question: "Cap?",
        answer: "A todo title's",
        recommended: true,
        answeredBy: "AFK-182",
        why: "the slot is a todo title's",
      },
    ]);
    expect((await payloads(id, "origin_answered")).map((p) => p.answer)).toEqual(["A todo title's", "Row"]);
  });

  /* AFK-296: adr/0035's second move, taken structurally. `mine` is the whole
     answer — the Do reads the platform's own words for it rather than
     whatever prose the origin wrote — and it is what the count and the
     held-finding guard read. */
  it("takes a loose end over on `mine`, in the words adr/0035 gave it", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await routedSession(cli);
    await running(cli, session);
    const call = session.askQuestions(ASK as never);
    await drain();
    const taken: string[][] = [];

    expect(
      await session.answerFromOrigin(
        ORIGIN,
        [{ question: "Cap?", mine: true, why: "the cap was my decision and it was wrong" }],
        async (questions) => {
          taken.push(questions);
        },
      ),
    ).toMatchObject({ answered: ["Cap?"] });
    // Reported to the caller, which writes it onto the origin's own
    // transcript, and never into what the origin is handed back.
    expect(taken).toEqual([["Cap?"]]);
    expect(JSON.parse(await call).answers[0]).toMatchObject({
      answer: "mine now",
      answeredBy: "AFK-182",
      why: "the cap was my decision and it was wrong",
    });
    const answered = (await payloads(id, "origin_answered"))[0];
    expect(answered.answer).toBe("mine now");
    expect(answered.mine).toBe(true);
  });

  /* Nothing is reported where nothing was taken, so the absence of the event
     is the absence of a held finding. */
  it("reports nothing taken for an ordinary answer", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await routedSession(cli);
    await running(cli, session);
    void session.askQuestions(ASK as never);
    await drain();
    const onTaken = vi.fn();

    await session.answerFromOrigin(
      ORIGIN,
      [{ question: "Cap?", labels: ["A todo title's"], why: "derived" }],
      onTaken,
    );
    expect(onTaken).not.toHaveBeenCalled();
    expect((await payloads(id, "origin_answered"))[0]).not.toHaveProperty("mine");
  });

  /* The other half of the count: a forward says how much of what it sent back
     was findings rather than questions about the work, so the two halves of
     `read_todo`'s counts stay disjoint without a second look at the specs. */
  it("says how many of a forward's questions were loose ends", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await routedSession(cli);
    await running(cli, session);
    const marked = {
      ...ASK,
      questions: [ASK.questions[0], { ...ASK.questions[1], loose_end: true }],
    };
    void session.askQuestions(marked as never);
    await drain();

    await session.answerFromOrigin(ORIGIN, [
      { question: "Cap?", forward: true, why: "the user's call" },
      { question: "Where?", forward: true, why: "not mine either" },
    ]);
    const forwarded = (await payloads(id, "origin_forwarded"))[0];
    expect(forwarded.questions).toEqual(["Cap?", "Where?"]);
    expect(forwarded.looseEnds).toBe(1);
  });

  /* AFK-311. The defect this is all for: a client's Do put two loose ends on
     one card, its origin answered `[mine, forward]` in a single call, and
     the user was shown the second — a card written for another todo, offering
     "Mine now — <that todo> takes it over" — and had to answer as though they
     were it. Three things were wrong at once and this replays all three. */
  describe("a loose end its origin does not take", () => {
    const FINDINGS = {
      questions: [
        {
          question: "Truncation?",
          loose_end: true,
          options: [{ label: "File it", recommended: true }, { label: "Leave it" }],
        },
        {
          question: "The seam?",
          loose_end: true,
          options: [{ label: "File it", recommended: true }, { label: "Leave it" }],
        },
      ],
      remaining_estimate: 0,
    };
    const one = (i: number) => ({ ...FINDINGS, questions: [FINDINGS.questions[i]] });

    it("never puts its card on the user, and hands the Do the platform's words", async () => {
      const cli = new ScriptedCli();
      const { id, session } = await routedSession(cli);
      await running(cli, session);
      const call = session.askQuestions(one(0) as never);
      await drain();

      const outcome = await session.answerFromOrigin(ORIGIN, [
        { question: "Truncation?", forward: true, why: "the cap is nothing my plan decided" },
      ]);
      expect(outcome.forwarded).toEqual(["Truncation?"]);
      expect(JSON.parse(await call).answers).toEqual([
        {
          question: "Truncation?",
          answer: "not mine",
          recommended: false,
          answeredBy: "AFK-182",
          why: "the cap is nothing my plan decided",
        },
      ]);
      // Nothing rang, nothing was drawn, and the queue is empty: the Do is
      // free to write the user's card itself, which is its own to write.
      expect(await eventTypes(id)).not.toContain("permission_request");
      expect(session.grillState).toBeNull();
      // Still a forward, and still counted as a finding (AFK-296).
      expect((await payloads(id, "origin_forwarded"))[0]).toMatchObject({
        questions: ["Truncation?"],
        looseEnds: 1,
      });
      // And not an answer: `looseEnds.homed` counts the origin saying where a
      // finding belongs, which is not what this was.
      expect(await payloads(id, "origin_answered")).toEqual([]);
    });

    it("settles the whole batch in one call, so what follows a `mine` is not lost", async () => {
      const cli = new ScriptedCli();
      const { id, session, routeQuestions } = await routedSession(cli);
      await running(cli, session);
      const call = session.askQuestions(FINDINGS as never);
      await drain();

      expect(
        await session.answerFromOrigin(ORIGIN, [
          { question: "Truncation?", mine: true, why: "the cap was my decision and it was wrong" },
          { question: "The seam?", forward: true, why: "nothing my plan reaches" },
        ]),
      ).toEqual({
        answered: ["Truncation?"],
        forwarded: ["The seam?"],
        notApplied: [],
      });
      // One taking, and the first answer resolves the call as any does.
      expect((await payloads(id, "origin_answered")).map((p) => p.answer)).toEqual(["mine now"]);
      expect(JSON.parse(await call).answers[0]).toMatchObject({ answer: "mine now" });

      // The second is waiting for the refill rather than coming back
      // `notApplied` with its reasoning thrown away — and it is not routed a
      // second time, which is what re-asked it under the origin's own card.
      const refill = await session.askQuestions(one(1) as never);
      expect(JSON.parse(refill).answers[0]).toMatchObject({
        question: "The seam?",
        answer: "not mine",
        answeredBy: "AFK-182",
        why: "nothing my plan reaches",
      });
      expect(routeQuestions).toHaveBeenCalledTimes(1);
      expect(await eventTypes(id)).not.toContain("permission_request");
    });

    it("puts the work of a mixed forward to the user and the finding to the Do", async () => {
      const cli = new ScriptedCli();
      const { id, session } = await routedSession(cli);
      await running(cli, session);
      const MIXED = {
        ...ASK,
        questions: [ASK.questions[0], FINDINGS.questions[0]],
      };
      const call = session.askQuestions(MIXED as never);
      await drain();

      await session.answerFromOrigin(ORIGIN, [
        { question: "Cap?", forward: true, why: "the plan leaves the cap open" },
        { question: "Truncation?", forward: true, why: "nothing my plan reaches" },
      ]);
      // The finding comes back from behind the head, so the head is the work
      // question and the card the user ends up holding is that one.
      expect(JSON.parse(await call).answers[0]).toMatchObject({
        question: "Truncation?",
        answer: "not mine",
      });
      // The work question was written for the origin, so the refill
      // carrying it comes back to the Do to ask the user itself (AFK-2831).
      const refill = JSON.parse(await session.askQuestions({ ...MIXED, questions: [ASK.questions[0]] } as never));
      expect(refill.sentOn).toEqual([{ question: "Cap?", by: "AFK-182", why: "the plan leaves the cap open" }]);
      expect(session.status).not.toBe("awaiting_permission");
      expect((await payloads(id, "origin_forwarded"))[0]).toMatchObject({ looseEnds: 1 });
    });

    it("hands it on when the backstop fires, saying nothing judged it", async () => {
      const cli = new ScriptedCli();
      const { id, session } = await routedSession(cli);
      await running(cli, session);
      const call = session.askQuestions(one(0) as never);
      await drain();

      session.forwardRouted("it is waiting on the user", true);
      // The same move either way — the Do puts the finding to the user — and
      // the why is where it reads that the origin never judged it.
      expect(JSON.parse(await call).answers[0]).toMatchObject({
        answer: "not mine",
        answeredBy: "AFK-182",
        why: "it is waiting on the user",
      });
      expect(await eventTypes(id)).not.toContain("permission_request");
      expect((await payloads(id, "origin_forwarded"))[0]).toMatchObject({ backstop: true, looseEnds: 1 });
    });
  });

  /**
   * AFK-343 widens adr/0035's third move: on a product with the product
   * manager on, a *pure* batch of findings the origin did not take gets one
   * more look from it — the route's `looseEnd` rung, its transport stood
   * in here — before falling back to `settleLooseEnds`'s `NOT_MINE`. `ROLE` here is exactly
   * `ORIGIN`'s shape with a different id, since a role reached this way is
   * just another `Origin` to the grill state machine (AFK-339's own finding,
   * reused). Pure, deliberately: `answer()`'s head-check has no bypass for a
   * routed origin the way `settleLooseEnds` does for the platform's own
   * settle, so a finding behind a work question the product manager has no
   * business answering would never clear — proven by the last test below,
   * which falls back rather than stranding one there.
   */
  describe("a loose end its origin did not take, and a product manager is there for it", () => {
    const ROLE = { sessionId: "role-1", ref: "PM-1", label: "PM-1" };

    async function routedSessionWithRole(
      cli: ScriptedCli,
      {
        routeLooseEnd = () => ROLE,
      }: { routeLooseEnd?: (findings?: unknown) => typeof ROLE | null } = {},
    ) {
      const made = await makeSession(cli, {
        specFactory: async () => ({
          ...testSpec(),
          route: doSeat(["product_manager"]),
          reach: {
            origin: async () => reached(ORIGIN),
            looseEnd: stub(routeLooseEnd),
            // The product manager's own session, for "never back to who forwarded".
            jobOf: async (id: string) => (id === ROLE.sessionId ? "product_manager" : null),
          },
        }) as ReturnType<typeof testSpec>,
      });
      return made;
    }

    it("parks the finding with the product manager instead of settling it, once the origin forwards it", async () => {
      const cli = new ScriptedCli();
      const { id, session } = await routedSessionWithRole(cli);
      await running(cli, session);
      const call = session.askQuestions({
        questions: [{ question: "Truncation?", loose_end: true, options: [{ label: "File it", recommended: true }, { label: "Leave it" }] }],
        remaining_estimate: 0,
      } as never);
      await drain();

      await session.answerFromOrigin(ORIGIN, [
        { question: "Truncation?", forward: true, why: "nothing my plan reaches" },
      ]);
      // Not settled: still out with someone, and the call has not resolved.
      expect(session.grillState?.routedTo).toBe("PM-1");
      expect(await payloads(id, "origin_answered")).toEqual([]);
      expect(await eventTypes(id)).not.toContain("permission_request");

      expect(
        await session.answerFromOrigin(ROLE, [
          { question: "Truncation?", mine: true, why: "the roadmap should have covered this" },
        ]),
      ).toMatchObject({ answered: ["Truncation?"] });
      expect(JSON.parse(await call).answers[0]).toMatchObject({ answer: "mine now", answeredBy: "PM-1" });
    });

    /**
     * AFK-423: the product manager's own move 3 forwards through the same
     * `answer_questions` path its first look arrived by, and without the
     * `from` exclusion `routeLooseEndToProductManager` mirrors from
     * `routeToRole` (AFK-392), that forward would route straight back to it
     * for a second opinion rather than ever settling. The route policy
     * refuses it, reading the forwarder's job (`jobOf`), so the product
     * manager is never reached a second time.
     */
    it("settles `not mine` in the product manager's own voice when it forwards, rather than routing back to itself", async () => {
      const cli = new ScriptedCli();
      const routeLooseEnd = vi.fn((_findings?: unknown) => ROLE);
      const { id, session } = await routedSessionWithRole(cli, { routeLooseEnd });
      await running(cli, session);
      const call = session.askQuestions({
        questions: [{ question: "Truncation?", loose_end: true, options: [{ label: "File it", recommended: true }, { label: "Leave it" }] }],
        remaining_estimate: 0,
      } as never);
      await drain();

      await session.answerFromOrigin(ORIGIN, [
        { question: "Truncation?", forward: true, why: "nothing my plan reaches" },
      ]);
      expect(routeLooseEnd).toHaveBeenCalledTimes(1);

      await session.answerFromOrigin(ROLE, [
        { question: "Truncation?", forward: true, why: "not the product's business" },
      ]);
      // Settled straight through — no second route back to the role, and
      // the answer is attributed to it rather than to the drawn origin.
      expect(routeLooseEnd).toHaveBeenCalledTimes(1);
      expect(JSON.parse(await call).answers[0]).toMatchObject({
        answer: "not mine",
        answeredBy: "PM-1",
        why: "not the product's business",
      });
      expect((await payloads(id, "origin_forwarded")).at(-1)).toMatchObject({
        origin: "PM-1",
        looseEnds: 1,
      });
      expect(await eventTypes(id)).not.toContain("permission_request");
    });

    it("falls back to settling it `not mine` when the product manager cannot be reached", async () => {
      const cli = new ScriptedCli();
      const { id, session } = await routedSessionWithRole(cli, { routeLooseEnd: () => null });
      await running(cli, session);
      const call = session.askQuestions({
        questions: [{ question: "Truncation?", loose_end: true, options: [{ label: "File it", recommended: true }, { label: "Leave it" }] }],
        remaining_estimate: 0,
      } as never);
      await drain();

      await session.answerFromOrigin(ORIGIN, [
        { question: "Truncation?", forward: true, why: "nothing my plan reaches" },
      ]);
      expect(JSON.parse(await call).answers[0]).toMatchObject({ answer: "not mine", answeredBy: "AFK-182" });
      expect(await eventTypes(id)).not.toContain("permission_request");
    });

    /**
     * AFK-1116: a product manager that is on but cannot be brought up makes
     * `routeLooseEnd` throw (`reachRole`), not return null. On the backstop
     * path `settleRoutesTo` fires `forwardRouted` and forgets it, so a throw
     * there went nowhere and the Do stayed parked on nothing. It settles
     * `not mine` exactly as the null route does.
     */
    it("settles `not mine` when reaching the product manager throws, on the backstop path", async () => {
      const cli = new ScriptedCli();
      const routeLooseEnd = vi.fn(() => {
        throw new Error("the product manager could not be started");
      });
      const { id, session } = await routedSessionWithRole(cli, { routeLooseEnd });
      await running(cli, session);
      const call = session.askQuestions({
        questions: [{ question: "Truncation?", loose_end: true, options: [{ label: "File it", recommended: true }, { label: "Leave it" }] }],
        remaining_estimate: 0,
      } as never);
      await drain();

      void session.forwardRouted("it stopped without settling it", true);
      expect(JSON.parse(await call).answers[0]).toMatchObject({
        answer: "not mine",
        answeredBy: "AFK-182",
        why: "it stopped without settling it",
      });
      expect(routeLooseEnd).toHaveBeenCalledTimes(1);
      expect(await eventTypes(id)).not.toContain("permission_request");
    });

    it("settles `not mine` when reaching the product manager throws as the origin forwards", async () => {
      const cli = new ScriptedCli();
      const { session } = await routedSessionWithRole(cli, {
        routeLooseEnd: () => {
          throw new Error("the product manager could not be started");
        },
      });
      await running(cli, session);
      const call = session.askQuestions({
        questions: [{ question: "Truncation?", loose_end: true, options: [{ label: "File it", recommended: true }, { label: "Leave it" }] }],
        remaining_estimate: 0,
      } as never);
      await drain();

      await session.answerFromOrigin(ORIGIN, [
        { question: "Truncation?", forward: true, why: "nothing my plan reaches" },
      ]);
      expect(JSON.parse(await call).answers[0]).toMatchObject({ answer: "not mine", answeredBy: "AFK-182" });
    });

    /* `answer()`'s head-check is what `settleLooseEnds` exists to bypass — it
       resolves a finding wherever it sits in the queue, never mind position.
       Routing to the product manager instead reaches the finding through the
       ordinary `answer_questions` path, which has no such bypass: a finding
       parked behind a work question the product manager has no business
       answering would sit there forever, since nothing is going to clear
       the head for it. So a batch carrying anything but findings falls
       straight to the old settle, exactly as one does off a product with no
       product manager at all — proven here by the work-role route (which
       would only ever run for the leftover work question) never even being
       tried. */
    it("falls back to the old settle for a mixed batch, never routing a finding stuck behind a work question", async () => {
      const cli = new ScriptedCli();
      const routeLooseEnd = vi.fn(() => ROLE);
      const { id, session } = await routedSessionWithRole(cli, { routeLooseEnd });
      await running(cli, session);
      const MIXED = {
        questions: [
          { question: "Cap?", options: [{ label: "A todo title's", recommended: true }, { label: "80" }] },
          { question: "Truncation?", loose_end: true, options: [{ label: "File it", recommended: true }, { label: "Leave it" }] },
        ],
        remaining_estimate: 0,
      };
      const call = session.askQuestions(MIXED as never);
      await drain();

      await session.answerFromOrigin(ORIGIN, [
        { question: "Cap?", forward: true, why: "the plan leaves this open" },
        { question: "Truncation?", forward: true, why: "nothing my plan reaches" },
      ]);
      expect(JSON.parse(await call).answers[0]).toMatchObject({
        question: "Truncation?",
        answer: "not mine",
        answeredBy: "AFK-182",
      });
      expect(routeLooseEnd).not.toHaveBeenCalled();

      // The work question, now the head, comes back to the Do once a refill
      // carries it (AFK-2831), as AFK-339's "one chance" shape leaves it — no
      // `routeToRole` wired here on purpose, so a role cannot mask what this
      // test is checking.
      const refill = JSON.parse(await session.askQuestions({ ...MIXED, questions: [MIXED.questions[0]] } as never));
      expect(refill.sentOn).toEqual([{ question: "Cap?", by: "AFK-182", why: "the plan leaves this open" }]);
    });
  });

  /* AFK-2831: AFK-1907's Do asked its origin whether the user's approval
     covered a clone, and the user got that question as written, asked in
     the third person whether he needs to be asked. A forward of a work
     question was written for the origin, so it comes back to the Do. */
  it("gives a forwarded work question back to the Do, naming the origin by its ref, and parks no card", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await routedSession(cli);
    await running(cli, session);
    const call = session.askQuestions(ASK as never);
    await drain();

    const outcome = await session.answerFromOrigin(ORIGIN, [
      { question: "Cap?", forward: true, why: "the plan leaves the cap open" },
    ]);
    expect(outcome.forwarded).toEqual(["Cap?"]);
    const back = JSON.parse(await call);
    expect(back).toMatchObject({
      answers: [],
      sentOn: [{ question: "Cap?", by: "AFK-182", why: "the plan leaves the cap open" }],
      dropped: ["Where?"],
    });
    expect(back.note).toMatch(/^AFK-182 sent these on rather than settle them/);
    expect(back.note).toMatch(/marked `for_user`/);
    expect(back.note).toMatch(/never whether the user needs to be asked/);
    expect(back.note).toMatch(/never quote it/);
    expect(await eventTypes(id)).not.toContain("permission_request");
    expect(session.status).not.toBe("awaiting_permission");
    expect(session.grillState).toBeNull();
    expect(await payloads(id, "questions_sent_back")).toEqual([
      {
        questions: [{ question: "Cap?", by: "AFK-182", why: "the plan leaves the cap open" }],
        dropped: ["Where?"],
      },
    ]);

    // Asked again `for_user`, it is the user's card.
    void session.askQuestions({ ...ASK, questions: [{ ...ASK.questions[0], for_user: true }] } as never);
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    expect(await eventTypes(id)).toContain("permission_request");
  });

  it("moves a forwarded hand question onto the slot, and says why on the card", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await routedSession(cli);
    await running(cli, session);
    const call = session.askQuestions(HAND_ASK as never);
    await drain();

    const outcome = await session.answerFromOrigin(ORIGIN, [
      { question: "Cap?", forward: true, why: "the plan leaves the cap open" },
    ]);
    expect(outcome.forwarded).toEqual(["Cap?"]);
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    expect(await eventTypes(id)).toContain("permission_request");
    expect(session.grillState?.forwarded).toEqual({ by: "AFK-182", why: "the plan leaves the cap open" });

    await session.answerQuestion("Cap?", ["80"]);
    expect(JSON.parse(await call).answers[0]).toMatchObject({ answer: "80", recommended: false });
  });

  /* AFK-1323: a person's answer on the live card is written as their words,
     picks and typed words apart, and an origin's never is. */
  it("records a person's live answer as question_answered, and never an origin's", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await routedSession(cli);
    await running(cli, session);
    const call = session.askQuestions(HAND_ASK as never);
    await drain();
    await session.answerFromOrigin(ORIGIN, [{ question: "Cap?", forward: true, why: "the user's call" }]);
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    await session.answerQuestion("Cap?", ["A todo title's"]);
    const result = JSON.parse(await call);
    const answered = (await listSessionEvents(id)).filter((e) => e.type === "question_answered");
    expect(answered.map((e) => e.payload)).toEqual([{ question: "Cap?", labels: ["A todo title's"], recommended: true }]);
    // The asker hears which answer it was (AFK-3594): the event it is recorded as.
    expect(result.answers[0].answerId).toBe(`event:${answered[0].seq}`);
  });

  it("splits picks from typed words, and marks only a pick-one recommendation (AFK-1323)", () => {
    const any = { question: "Which?", header: "Which", multiSelect: true, options: [{ label: "A" }, { label: "B" }] };
    expect(liveAnswerPayload(any as never, ["A", "B", "Other"], " and C ")).toEqual({
      question: "Which?",
      header: "Which",
      labels: ["A", "B"],
      typed: "and C",
    });
    const one = ASK.questions[0];
    expect(liveAnswerPayload(one as never, ["80"])).toEqual({ question: "Cap?", labels: ["80"] });
    expect(liveAnswerPayload(one as never, ["Other"], "my own")).toEqual({ question: "Cap?", labels: [], typed: "my own" });
  });

  /* AFK-229: a forward used to keep the whole batch with the user, so every
     question after it parked on them too. */
  it("keeps only what the origin forwarded with the user, and routes the rest again", async () => {
    const cli = new ScriptedCli();
    const { session, routeQuestions } = await routedSession(cli);
    await running(cli, session);
    const call = session.askQuestions(ASK as never);
    await drain();

    const outcome = await session.answerFromOrigin(ORIGIN, [
      { question: "Cap?", forward: true, why: "the user's call" },
      { question: "Where?", labels: ["Row"], why: "derived" },
    ]);
    expect(outcome.forwarded).toEqual(["Cap?"]);
    expect(outcome.notApplied).toEqual([
      { question: "Where?", reason: expect.stringMatching(/past a forward/) },
    ]);
    // Only the forward comes back to the Do (AFK-2831); what was past it is
    // dropped, and a refill carrying it goes to the origin again.
    expect(JSON.parse(await call)).toMatchObject({ sentOn: [{ question: "Cap?" }], dropped: ["Where?"] });
    void session.askQuestions({ ...ASK, questions: ASK.questions.slice(1) } as never);
    await drain();
    expect(routeQuestions).toHaveBeenLastCalledWith(ASK.questions.slice(1));
    expect(session.routedTo).toBe("origin-1");
  });

  /* AFK-282. The card AFK-229 leaves: a forwarded head the user is reading,
     with questions behind it that the refill will route. On AFK-273's Do it
     turned into *Asking AFK-259* 33 seconds into that reading. */
  it("says which questions behind the head are the origin's before the card folds", async () => {
    const cli = new ScriptedCli();
    // A hand head, since only that is carded as written (AFK-2831).
    const THREE = {
      ...ASK,
      questions: [
        HAND_ASK.questions[0],
        ASK.questions[1],
        { question: "When?", options: [{ label: "Now", recommended: true }, { label: "Later" }] },
      ],
    };
    const { session, routeQuestions } = await routedSession(cli);
    await running(cli, session);
    const call = session.askQuestions(THREE as never);
    await drain();

    await session.answerFromOrigin(ORIGIN, [
      { question: "Cap?", forward: true, why: "the user's call" },
    ]);
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    expect(session.grillState?.forwarded).toEqual({ by: "AFK-182", why: "the user's call" });
    expect(session.grillState?.upcomingRoutedTo).toEqual({
      label: "AFK-182",
      questions: ["Where?", "When?"],
    });

    // And that is where they go, so the fold holds no surprise.
    await session.answerQuestion("Cap?", ["A todo title's"]);
    await call;
    void session.askQuestions({ ...THREE, questions: THREE.questions.slice(1) } as never);
    await drain();
    expect(routeQuestions).toHaveBeenLastCalledWith(THREE.questions.slice(1));
    expect(session.routedTo).toBe("origin-1");
  });

  it("keeps every question the origin forwarded from going to it again", async () => {
    const cli = new ScriptedCli();
    const { session, routeQuestions } = await routedSession(cli);
    await running(cli, session);
    const call = session.askQuestions(ASK as never);
    await drain();

    await session.answerFromOrigin(ORIGIN, [
      { question: "Cap?", forward: true, why: "a" },
      { question: "Where?", forward: true, why: "b" },
    ]);
    expect(JSON.parse(await call).sentOn).toEqual([
      { question: "Cap?", by: "AFK-182", why: "a" },
      { question: "Where?", by: "AFK-182", why: "b" },
    ]);
    // A resend without `for_user` comes back again, never to the origin.
    const again = JSON.parse(await session.askQuestions({ ...ASK, questions: ASK.questions.slice(1) } as never));
    expect(again.sentOn).toEqual([{ question: "Where?", by: "AFK-182", why: "b" }]);
    expect(routeQuestions).toHaveBeenCalledTimes(1);
  });

  /* AFK-286. A forward need not be the question on offer, so the origin can
     send Q3 back with Q1 unanswered — and Q1 then drew with nothing on it at
     all, the card explaining the questions the user was not being asked and
     saying nothing about the one they were. */
  it("says who left the head unanswered when the origin forwards one further down", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await routedSession(cli);
    await running(cli, session);
    const call = session.askQuestions(ASK as never);
    await drain();

    const outcome = await session.answerFromOrigin(ORIGIN, [
      { question: "Where?", forward: true, why: "the user's call" },
    ]);
    expect(outcome).toMatchObject({ forwarded: ["Cap?", "Where?"], answered: [] });
    // Both come back to the Do (AFK-2831), the head saying it was passed over.
    expect(JSON.parse(await call).sentOn).toEqual([
      { question: "Cap?", by: "AFK-182", why: "AFK-182 did not answer it" },
      { question: "Where?", by: "AFK-182", why: "the user's call" },
    ]);
    // The transcript line still carries the origin's own reason for the
    // question it did send on, not the account given for the ones it skipped.
    expect((await payloads(id, "origin_forwarded"))[0]).toMatchObject({ why: "the user's call" });
  });

  it("keeps a question the origin passed over with the user, rather than routing it again", async () => {
    const cli = new ScriptedCli();
    const THREE = {
      ...ASK,
      questions: [
        ...ASK.questions,
        { question: "When?", options: [{ label: "Now", recommended: true }, { label: "Later" }] },
      ],
    };
    const { session, routeQuestions } = await routedSession(cli);
    await running(cli, session);
    const call = session.askQuestions(THREE as never);
    await drain();

    await session.answerFromOrigin(ORIGIN, [{ question: "When?", forward: true, why: "the user's call" }]);
    // Everything up to the forward comes back to the Do (AFK-2831).
    expect(JSON.parse(await call).sentOn.map((q: { question: string }) => q.question)).toEqual(["Cap?", "Where?", "When?"]);

    const refill = JSON.parse(await session.askQuestions({ ...THREE, questions: THREE.questions.slice(1) } as never));
    expect(routeQuestions).toHaveBeenCalledTimes(1);
    expect(refill.sentOn[0]).toEqual({ question: "Where?", by: "AFK-182", why: "AFK-182 did not answer it" });
  });

  it("forwards what the origin left out of an answer", async () => {
    const cli = new ScriptedCli();
    const { session } = await routedSession(cli);
    await running(cli, session);
    void session.askQuestions(ASK as never);
    await drain();

    const outcome = await session.answerFromOrigin(ORIGIN, [
      { question: "Cap?", labels: ["A todo title's"], why: "derived" },
    ]);
    expect(outcome).toMatchObject({ answered: ["Cap?"], forwarded: ["Where?"] });
    expect(session.routedTo).toBeNull();
  });

  it("lets the user answer first, and turns the origin's late answer away", async () => {
    const cli = new ScriptedCli();
    const { session } = await routedSession(cli);
    await running(cli, session);
    const call = session.askQuestions(ASK as never);
    await drain();

    expect(await session.answerQuestion("Cap?", ["A todo title's"])).toBe(true);
    expect(JSON.parse(await call).answers[0]).not.toHaveProperty("answeredBy");
    expect(session.routedTo).toBeNull();
    const late = await session.answerFromOrigin(ORIGIN, [{ question: "Where?", labels: ["Row"], why: "w" }]);
    expect(late.answered).toEqual([]);
    expect(late.notApplied[0].reason).toMatch(/not out with you/);
  });

  /* AFK-285. A label no option carries used to skip its item and break, which
     swept every item behind it into `notApplied` and left the questions to
     reach the user by the backstop, indistinguishable from a forward. It is
     checked ahead of the loop now, and fails the whole call: the first answer
     that applies resolves the Do's parked call, so a bad label found part way
     down the loop is found after the Do has already moved. */
  describe("a label no option carries", () => {
    it("fails the whole call, and the batch stays out with the origin", async () => {
      const cli = new ScriptedCli();
      const { session } = await routedSession(cli);
      await running(cli, session);
      void session.askQuestions(ASK as never);
      await drain();

      await expect(
        session.answerFromOrigin(ORIGIN, [{ question: "Cap?", labels: ["40"], why: "w" }]),
      ).rejects.toThrow(/no option labelled "40"/);
      expect(session.routedTo).toBe("origin-1");
    });

    it("applies nothing ahead of it, so the Do is not resumed on half a batch", async () => {
      const cli = new ScriptedCli();
      const { id, session } = await routedSession(cli);
      await running(cli, session);
      const call = session.askQuestions(ASK as never);
      await drain();

      await expect(
        session.answerFromOrigin(ORIGIN, [
          { question: "Cap?", labels: ["A todo title's"], why: "good" },
          { question: "Where?", labels: ["Sidebar"], why: "bad" },
        ]),
      ).rejects.toThrow(/no option labelled "Sidebar"/);
      expect(await payloads(id, "origin_answered")).toEqual([]);
      expect(session.grillState?.current?.question).toBe("Cap?");
      expect(session.routedTo).toBe("origin-1");

      // And the whole batch sent again lands, since nothing was spent.
      expect(
        (
          await session.answerFromOrigin(ORIGIN, [
            { question: "Cap?", labels: ["A todo title's"], why: "good" },
            { question: "Where?", labels: ["Card"], why: "good" },
          ])
        ).answered,
      ).toEqual(["Cap?", "Where?"]);
      expect(JSON.parse(await call).answers[0].question).toBe("Cap?");
    });

    it("says which question it was, and names `other` when the label was \"Other\"", async () => {
      const cli = new ScriptedCli();
      const { session } = await routedSession(cli);
      await running(cli, session);
      void session.askQuestions(ASK as never);
      await drain();

      // Without `other` there are no words to take it as, so it is a label
      // that means nothing — and the message says where the words go.
      await expect(
        session.answerFromOrigin(ORIGIN, [{ question: "Cap?", labels: ["Other"], why: "w" }]),
      ).rejects.toThrow(/"Other" is the card's button for typed words/);
    });

    it("leaves an item behind a forward alone: it was never going to apply", async () => {
      const cli = new ScriptedCli();
      const { session } = await routedSession(cli);
      await running(cli, session);
      void session.askQuestions(ASK as never);
      await drain();

      const outcome = await session.answerFromOrigin(ORIGIN, [
        { question: "Cap?", forward: true, why: "the user's call" },
        { question: "Where?", labels: ["Sidebar"], why: "never reached" },
      ]);
      expect(outcome.forwarded).toEqual(["Cap?"]);
      expect(outcome.notApplied[0].reason).toMatch(/past a forward/);
    });

    it("leaves an item whose name went stale to the skip path, not the throw", async () => {
      const cli = new ScriptedCli();
      const { session } = await routedSession(cli);
      await running(cli, session);
      void session.askQuestions(ASK as never);
      await drain();

      // "Cadence" resolves to nothing, so there is no spec to check "Always"
      // against — and a name can go stale on a race the origin could not have
      // known about, which is not its call to be refused for.
      const outcome = await session.answerFromOrigin(ORIGIN, [
        { question: "Cadence", labels: ["Always"], why: "w" },
      ]);
      expect(outcome.answered).toEqual([]);
      expect(outcome.notApplied[0].reason).toMatch(/no routed question reads "Cadence"/);
      expect(session.routedTo).toBe("origin-1");
    });
  });

  /* AFK-285: `"Other"` is not an option — `answer` appends it itself when there
     is typed text and `answerText` filters it back out — so it is a real label
     everywhere an origin reads the protocol, and origins name it beside the
     words. It says what `other` already says. */
  it("takes \"Other\" beside `other` as the typed answer it means", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await routedSession(cli);
    await running(cli, session);
    const call = session.askQuestions(ASK as never);
    await drain();

    expect(
      await session.answerFromOrigin(ORIGIN, [
        { question: "Cap?", labels: ["Other"], other: "a sentence, trimmed", why: "derived" },
      ]),
    ).toMatchObject({ answered: ["Cap?"] });
    expect((await payloads(id, "origin_answered")).map((p) => p.answer)).toEqual(["a sentence, trimmed"]);
    expect(JSON.parse(await call).answers[0]).toMatchObject({
      answer: "a sentence, trimmed",
      answeredBy: "AFK-182",
    });
    // The origin's words are not the user's, so nothing is marked `typed`.
    expect(JSON.parse(await call).answers[0]).not.toHaveProperty("typed");
  });

  /* AFK-285: the reason belongs to the item it is about. A tail used to be
     told the offending item's reason as if it were its own. */
  it("tells an item behind a failure that it was behind one, not that it was one", async () => {
    const cli = new ScriptedCli();
    const { session } = await routedSession(cli);
    await running(cli, session);
    void session.askQuestions(ASK as never);
    await drain();

    const outcome = await session.answerFromOrigin(ORIGIN, [
      { question: "Where?", labels: ["Row"], why: "out of order" },
      { question: "Cap?", labels: ["A todo title's"], why: "fine on its own" },
    ]);
    expect(outcome.answered).toEqual([]);
    expect(outcome.notApplied).toEqual([
      { question: "Where?", reason: expect.stringContaining("answer in the order given") },
      { question: "Cap?", reason: 'behind an item that did not apply: "Where?"' },
    ]);
  });

  /* AFK-271: the message an origin reads carries a short header beside the long
     question, and origins named the header. Every item came back "not out with
     you", they believed it, and the backstop forwarded the batch as a stall. */
  describe("a question named by its header", () => {
    const AMBIENT = "Should the sweep run while a session is live?";
    const GRACE = "How long is the grace before the bell?";
    const HEADED = {
      questions: [
        {
          question: AMBIENT,
          header: "Ambient",
          options: [{ label: "Only when idle", recommended: true }, { label: "Always" }],
        },
        {
          question: GRACE,
          header: "Grace",
          options: [{ label: "30s", recommended: true }, { label: "2m" }],
        },
      ],
      remaining_estimate: 0,
    };

    it("applies, and what it answered reads as the question's text", async () => {
      const cli = new ScriptedCli();
      const { session } = await routedSession(cli);
      await running(cli, session);
      const call = session.askQuestions(HEADED as never);
      await drain();

      // Folded: what the origin read was a chip on a card, not a key.
      expect(
        await session.answerFromOrigin(ORIGIN, [
          { question: "ambient", labels: ["Only when idle"], why: "the sweep reads no live state" },
          { question: "Grace", labels: ["30s"], why: "the bell's own grace is 30s" },
        ]),
      ).toEqual({ answered: [AMBIENT, GRACE], forwarded: [], notApplied: [] });
      expect(JSON.parse(await call).answers[0].question).toBe(AMBIENT);
    });

    it("keeps a header-named forward in the tail with the user", async () => {
      const cli = new ScriptedCli();
      const { session } = await routedSession(cli);
      await running(cli, session);
      const call = session.askQuestions(HEADED as never);
      await drain();

      // The second never passes the loop: `forwardRouted` matches it by text.
      const outcome = await session.answerFromOrigin(ORIGIN, [
        { question: "Ambient", forward: true, why: "a running sweep is the user's call" },
        { question: "Grace", forward: true, why: "theirs to set" },
      ]);
      expect(outcome.forwarded).toEqual([AMBIENT, GRACE]);
      expect(JSON.parse(await call).sentOn.map((q: { question: string }) => q.question)).toEqual([AMBIENT, GRACE]);
    });

    it("names what is out when nothing reads as the name given", async () => {
      const cli = new ScriptedCli();
      const { session } = await routedSession(cli);
      await running(cli, session);
      void session.askQuestions(HEADED as never);
      await drain();

      const outcome = await session.answerFromOrigin(ORIGIN, [
        { question: "Cadence", labels: ["Always"], why: "w" },
      ]);
      expect(outcome.answered).toEqual([]);
      expect(outcome.notApplied).toEqual([
        { question: "Cadence", reason: expect.stringContaining('no routed question reads "Cadence"') },
      ]);
      expect(outcome.notApplied[0].reason).toContain(`"Ambient" (${JSON.stringify(AMBIENT)})`);
      // Nothing applied, so the batch stays out with the origin for another try.
      expect(session.routedTo).toBe("origin-1");
    });

    it("refuses a header two questions in the batch share, naming both", async () => {
      const cli = new ScriptedCli();
      const { session } = await routedSession(cli);
      await running(cli, session);
      void session.askQuestions({
        ...HEADED,
        questions: HEADED.questions.map((q) => ({ ...q, header: "Grace" })),
      } as never);
      await drain();

      const outcome = await session.answerFromOrigin(ORIGIN, [
        { question: "Grace", labels: ["30s"], why: "w" },
      ]);
      expect(outcome.answered).toEqual([]);
      expect(outcome.notApplied[0].reason).toMatch(/2 questions out with you are headed "Grace"/);
      expect(outcome.notApplied[0].reason).toContain(JSON.stringify(AMBIENT));
      expect(outcome.notApplied[0].reason).toContain(JSON.stringify(GRACE));
      expect(session.routedTo).toBe("origin-1");
    });

    it("names the header of the question on offer when one is answered early", async () => {
      const cli = new ScriptedCli();
      const { session } = await routedSession(cli);
      await running(cli, session);
      void session.askQuestions(HEADED as never);
      await drain();

      const outcome = await session.answerFromOrigin(ORIGIN, [
        { question: "Grace", labels: ["30s"], why: "w" },
      ]);
      expect(outcome.notApplied[0].reason).toContain(
        `answer in the order given, from "Ambient" (${JSON.stringify(AMBIENT)})`,
      );
    });
  });

  /* AFK-331: a question quoting a mock-up carried two em spaces, which render
     as plain ones. The origin sent back what it read, twice, and was refused
     with a text printed identical to its own. */
  describe("a question an origin cannot retype exactly", () => {
    const MOCKUP = "The card reads:\n\n> **$212** today · 6%  **$3,174** this week\n\nThose words?";
    const QUOTED = "Is ‘Build it’ the label?";
    const ODD = {
      questions: [
        { question: MOCKUP, options: [{ label: "Those words", recommended: true }, { label: "Others" }] },
        { question: QUOTED, options: [{ label: "Yes", recommended: true }, { label: "No" }] },
      ],
      remaining_estimate: 0,
    };

    it("matches with the spacing set aside, and answers the question as it was asked", async () => {
      const cli = new ScriptedCli();
      const { session } = await routedSession(cli);
      await running(cli, session);
      const call = session.askQuestions(ODD as never);
      await drain();

      const retyped = "The card reads:\n\n> **$212** today · 6%  **$3,174** this week\n\nThose words? ";
      expect(
        await session.answerFromOrigin(ORIGIN, [
          { question: retyped, labels: ["Those words"], why: "w" },
          { question: QUOTED, labels: ["Yes"], why: "w" },
        ]),
      ).toEqual({ answered: [MOCKUP, QUOTED], forwarded: [], notApplied: [] });
      expect(JSON.parse(await call).answers[0].question).toBe(MOCKUP);
    });

    it("names the first character that differs where it cannot be seen", async () => {
      const cli = new ScriptedCli();
      const { session } = await routedSession(cli);
      await running(cli, session);
      void session.askQuestions(ODD as never);
      await drain();

      const outcome = await session.answerFromOrigin(ORIGIN, [
        { question: MOCKUP, labels: ["Those words"], why: "w" },
        { question: "Is 'Build it' the label?", labels: ["Yes"], why: "w" },
      ]);
      expect(outcome.answered).toEqual([MOCKUP]);
      expect(outcome.notApplied[0].reason).toContain(
        `differs after "Is ": you sent U+0027 "'", it reads U+2018 "‘"`,
      );
    });

    it("names no difference for a name that was never an attempt at one", async () => {
      const cli = new ScriptedCli();
      const { session } = await routedSession(cli);
      await running(cli, session);
      void session.askQuestions(ODD as never);
      await drain();

      const outcome = await session.answerFromOrigin(ORIGIN, [
        { question: "Cadence", labels: ["Always"], why: "w" },
      ]);
      expect(outcome.notApplied[0].reason).toMatch(/no routed question reads "Cadence"/);
      expect(outcome.notApplied[0].reason).not.toContain("differs");
    });

    it("refuses two questions that differ only in their spacing", async () => {
      const cli = new ScriptedCli();
      const { session } = await routedSession(cli);
      await running(cli, session);
      void session.askQuestions({
        ...ODD,
        questions: [ODD.questions[1], { ...ODD.questions[1], question: QUOTED.replace(" ", " ") }],
      } as never);
      await drain();

      const outcome = await session.answerFromOrigin(ORIGIN, [
        { question: QUOTED.replace(" ", "  "), labels: ["Yes"], why: "w" },
      ]);
      expect(outcome.answered).toEqual([]);
      expect(outcome.notApplied[0].reason).toMatch(/2 questions out with you differ only in their spacing/);
    });
  });

  it("parks on the user when there is no origin to take it", async () => {
    const cli = new ScriptedCli();
    const { session } = await routedSession(cli, null);
    await running(cli, session);
    void session.askQuestions(ASK as never);
    await drain();
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
  });

  it("never routes a question only the user may answer", async () => {
    const cli = new ScriptedCli();
    const { session, routeQuestions } = await routedSession(cli);
    await running(cli, session);
    void session.askQuestions({
      ...ASK,
      questions: [{ ...ASK.questions[0], for_user: true }],
    } as never);
    await drain();
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    expect(routeQuestions).not.toHaveBeenCalled();
  });

  /* AFK-283. A for_user question at the head parks the whole batch on the
     user, because `routable` stops at it — so the questions behind it reach
     nobody who could have answered them, and nothing in the result says so.
     AFK-277's Do lost ten minutes to it and found the fix by accident; the
     batch is refused now, and the refusal says what to do. */
  const consenting = (order: ("plain" | "for_user")[]) => ({
    ...ASK,
    questions: order.map((kind, i) => ({
      ...ASK.questions[0],
      question: `Q${i + 1}`,
      ...(kind === "for_user" ? { for_user: true } : {}),
    })),
  });

  it("refuses a batch whose for_user question has a routable one behind it", async () => {
    const cli = new ScriptedCli();
    const { session, routeQuestions } = await routedSession(cli);
    await running(cli, session);
    await expect(session.askQuestions(consenting(["for_user", "plain"]) as never)).rejects.toThrow(
      /question 1 is marked for_user but question 2 behind it is not/,
    );
    expect(routeQuestions).not.toHaveBeenCalled();
    // Refused before the queue was touched, so nothing is on offer and no
    // answer already held has been consumed.
    expect(session.grillState).toBeNull();
    expect(session.status).toBe("running");
  });

  it("serves the orders that cost the origin nothing", async () => {
    const cli = new ScriptedCli();
    const { session } = await routedSession(cli);
    await running(cli, session);
    void session.askQuestions(consenting(["plain", "for_user"]) as never);
    await drain();
    expect(await until(() => session.grillState !== null)).toBe(true);
    await session.declineQuestions();

    void session.askQuestions(consenting(["for_user"]) as never);
    await drain();
    expect(await until(() => session.grillState !== null)).toBe(true);
  });

  /* The order costs a session with no origin nothing, so it is not held to
     it — the hook's absence is how the session knows (`todoSpec`). */
  it("does not refuse a session whose todo nobody filed", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await running(cli, session);
    void session.askQuestions(consenting(["for_user", "plain"]) as never);
    await drain();
    expect(await until(() => session.grillState !== null)).toBe(true);
  });

  it("sends an override as a platform message carrying only the user's pick", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await routedSession(cli);
    await running(cli, session);
    const call = session.askQuestions(ASK as never);
    await drain();
    await session.answerFromOrigin(ORIGIN, [
      { question: "Cap?", labels: ["A todo title's"], why: "derived" },
      { question: "Where?", labels: ["Row"], why: "derived" },
    ]);
    await call;
    const typedBefore = (await payloads(id, "user_input")).length;

    expect(await session.overrideOriginAnswer("Cap?", ["80"])).toBe(true);
    expect(await payloads(id, "answer_overridden")).toEqual([
      { origin: "AFK-182", originSessionId: "origin-1", question: "Cap?", answer: "80" },
    ]);
    expect(await payloads(id, "user_input")).toHaveLength(typedBefore);
    expect(await until(() => cli.prompts.at(-1)?.includes('user picked "80"') ?? false)).toBe(true);
    expect(cli.prompts.at(-1)).not.toContain("derived");
    // The same answer cannot be overridden twice.
    expect(await session.overrideOriginAnswer("Cap?", ["A todo title's"])).toBe(false);
  });
});

/* AFK-9601: Proof session, a proof's steps on a staging board's fixture
   items, answers a session's Question and messages it. Told and recorded as
   a session's answer and a peer's message, never a person's. */
describe("Proof session's answer and message", () => {
  const ASK = {
    questions: [
      { question: "Cap?", options: [{ label: "A todo title's", recommended: true }, { label: "80" }] },
      { question: "Where?", options: [{ label: "Row", recommended: true }, { label: "Card" }] },
    ],
    remaining_estimate: 0,
  };

  it("tells its answer as no person's, marks the event with the pressing ref, and is overridden as an origin's", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);
    const call = session.askQuestions(ASK as never);
    await drain();
    expect(await session.answerQuestion("Cap?", ["80"], undefined, undefined, "AFK-9601")).toBe(true);
    const result = JSON.parse(await call);
    expect(result.answers[0]).toMatchObject({ question: "Cap?", pressedBy: "AFK-9601" });
    expect(result.note).toMatch(/An answer marked pressedBy came from Proof session/);
    expect(await payloads(id, "question_answered")).toEqual([
      { question: "Cap?", labels: ["80"], pressedBy: "AFK-9601", options: ASK.questions[0].options },
    ]);

    expect(await session.overrideOriginAnswer("Cap?", ["A todo title's"])).toBe(true);
    expect(await payloads(id, "answer_overridden")).toEqual([{ origin: "Proof session", question: "Cap?", answer: "A todo title's" }]);
    expect(await until(() => cli.prompts.at(-1)?.includes("overrode an answer Proof session gave you") ?? false)).toBe(true);
    expect(await session.overrideOriginAnswer("Cap?", ["80"])).toBe(false);
  });

  it("puts its message in as a peer's, never a person's, with the pressing ref on the record", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);
    const typedBefore = (await payloads(id, "user_input")).length;
    await session.receiveProofSessionMessage("Carry on with the fixture", "AFK-9601");
    expect(await payloads(id, "peer_message_relayed")).toEqual([{ from: "Proof session", text: "Carry on with the fixture", pressedBy: "AFK-9601" }]);
    expect(await payloads(id, "user_input")).toHaveLength(typedBefore);
    expect(await until(() => cli.prompts.at(-1)?.includes('<cross-session-message from="Proof session">') ?? false)).toBe(true);
    expect(cli.prompts.at(-1)).not.toContain("<afk-message");
  });
});

/* AFK-289, AFK-305, AFK-1319: the review's wake, at the manager. What the origin is
   told is `preambles-exploration.test.ts`'s and when it is told is the sweep's; this is
   who hears it, and what happens when there is nobody to hear. */
describe("waking the session whose filed work has finished", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  let n = 0;

  /** A live exploration whose finished todos span two epics and none, with a plan. */
  async function aFinishedGroup(creator: "live" | "dead" = "live") {
    const product = await createProduct(`A review product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const originRow = await createSession("product", product.id, "An exploration");
    const originCli = new ScriptedCli();
    const origin = new LiveSession(originRow.id, async () => testSpec(), { query: originCli.fn });
    if (creator === "live") {
      live.set(originRow.id, origin);
      await running(originCli, origin);
    }
    const epic = await createEpic({
      productId: product.id,
      title: "In-app terminal",
      body: "The plan, as written.",
      creatorSessionId: originRow.id,
    });
    const member = await createTodo(product.id, "request_command", {
      creator: "agent",
      sessionId: originRow.id,
    });
    await setTodoEpic(BY_PLATFORM, member.id, epic.id);
    // Another session's member of the same epic — the shape AFK-305 exists
    // for, since AFK-272 held work two explorations drew.
    const otherRow = await createSession("product", product.id, "Another exploration");
    const theirs = await createTodo(product.id, "A member somebody else filed", {
      creator: "agent",
      sessionId: otherRow.id,
    });
    await setTodoEpic(BY_PLATFORM, theirs.id, epic.id);
    // The rest of this session's yield: one todo in no epic, and one in a
    // second epic another exploration made, beside a todo of theirs.
    const loose = await createTodo(product.id, "Filed outside any epic", {
      creator: "agent",
      sessionId: originRow.id,
    });
    const second = await createEpic({ productId: product.id, title: "Somebody else's", creatorSessionId: otherRow.id });
    const joined = await createTodo(product.id, "Filed into their epic", { creator: "agent", sessionId: originRow.id });
    await setTodoEpic(BY_PLATFORM, joined.id, second.id);
    const after = await createTodo(product.id, "What came after", { creator: "agent", sessionId: otherRow.id });
    await setTodoEpic(BY_PLATFORM, after.id, second.id);
    // The member's own Do, and the defect it filed outside the epic.
    const doRow = await createSession("todo", member.id, "Do", "do");
    const stray = await createTodo(product.id, "Done comes too early", {
      creator: "agent",
      sessionId: doRow.id,
    });
    const plan = await createDoc({ sessionId: originRow.id, plan: true }, "The terminal plan", "What it set out to do.");
    for (const t of [member, loose, joined]) await setTodoState(BY_PLATFORM, t.id, "closed");
    return { epic, second, member, theirs, loose, joined, after, stray, plan, originRow, originCli, origin };
  }

  const group = (sessionId: string) => ({ sessionId });

  /* AFK-1319: one wake for the whole yield, whatever epics it is in, with
     the plan and each epic's other todos. */
  it("tells the filer its work is finished, with its plan, every todo and each epic's other todos", async () => {
    const { epic, second, member, theirs, loose, joined, after, stray, plan, originRow, originCli, origin } = await aFinishedGroup();
    expect(await filerReach.reviewWork(group(originRow.id))).toBe(true);
    expect(
      await until(() => originCli.prompts.some((p) => p.includes("nobody has asked whether it worked"))),
    ).toBe(true);
    const message = originCli.prompts.find((p) => p.includes("nobody has asked whether it worked"))!;
    expect(message).toContain("Everything you filed is now closed");
    // AFK-1315: the epic's body is notes for people, never the plan.
    expect(message).not.toContain("The plan, as written.");
    expect(message).toContain(`"The terminal plan" (doc_id: ${plan.id})`);
    expect(message).toContain(`${member.ref} — done — in ${epic.ref}`);
    expect(message).toContain(`${loose.ref} — done — in no epic`);
    expect(message).toContain(`${joined.ref} — done — in ${second.ref}`);
    // The signal that named AFK-288: its Do filed a defect that never joined.
    expect(message).toContain(`filed ${stray.ref} (open)`);
    expect(message).toContain(`**outside ${epic.ref}**`);
    expect(message).toContain("Say whether the aim was met");
    // Each epic's other todos, named as somebody else's, open or not.
    expect(message).toContain(`## The rest of ${epic.ref}`);
    expect(message).toContain(`${theirs.ref} (open)`);
    expect(message).toContain(`## The rest of ${second.ref}`);
    expect(message).toContain(`${after.ref} (open)`);
    expect(message).toContain("which you did not file");
    // AFK-7703: the review is a finding wake, so the filer's roll-up count starts.
    expect(message.endsWith(ROLL_UP_RULE)).toBe(true);
    expect(origin.rollUpSince).not.toBeNull();
  });

  it("says where the plan is when the session made none", async () => {
    const product = await createProduct(`A review product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const originRow = await createSession("product", product.id, "An exploration");
    const originCli = new ScriptedCli();
    const origin = new LiveSession(originRow.id, async () => testSpec(), { query: originCli.fn });
    live.set(originRow.id, origin);
    await running(originCli, origin);
    for (const title of ["one", "two"]) {
      const t = await createTodo(product.id, title, { creator: "agent", sessionId: originRow.id });
      await setTodoState(BY_PLATFORM, t.id, "closed");
    }
    expect(await filerReach.reviewWork(group(originRow.id))).toBe(true);
    expect(await until(() => originCli.prompts.some((p) => p.includes("You made no document or design your plan")))).toBe(
      true,
    );
    const message = originCli.prompts.find((p) => p.includes("You made no document"))!;
    expect(message).not.toContain("## The rest of");
    expect(message).not.toContain("**outside");
  });

  /* AFK-296: the wake says whether it revived the session or found it live,
     because a card an origin raises afterwards is how the review's outcome is
     counted and one that was already mid-grill raises cards for its own
     reasons. Nothing else records it. */
  it("records whether the wake revived the session", async () => {
    const { originRow } = await aFinishedGroup();
    await filerReach.reviewWork(group(originRow.id));
    expect(await until(async () => (await payloads(originRow.id, "work_review")).length > 0)).toBe(true);
    expect((await payloads(originRow.id, "work_review"))[0]).toEqual({ revived: false });
    // A live origin's review keeps the words it heard too (AFK-10919).
    const [said] = await wordsOf(originRow.id, "work_review");
    expect(said).toContain(ROLL_UP_RULE);
  });

  it("refuses a session that cannot be reached, without waking anything", async () => {
    const { originRow, originCli } = await aFinishedGroup("dead");
    expect(await filerReach.reviewWork(group(originRow.id))).toBe(false);
    expect(originCli.prompts.some((p) => p.includes("nobody has asked"))).toBe(false);
  });

  it("refuses a session that is not there", async () => {
    expect(await filerReach.reviewWork(group("nope"))).toBe(false);
  });
});

/**
 * AFK-2929: the found work Dos and roles filed into an epic is offered once
 * to the epic's creator, through `reviewWork`'s reach. What is offered and
 * when is `epic-claim-sweep.test.ts`'s; this is who hears it and what.
 */
describe("the found-work offer", () => {
  const live = (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> })
    .__harnessLiveSessions;
  let n = 0;

  async function anOffer(creator: "live" | "dead" = "live") {
    const product = await createProduct(`An offer product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "delivery_lead", true);
    const originRow = await createSession("product", product.id, "Drew the epic");
    const originCli = new ScriptedCli();
    const origin = new LiveSession(originRow.id, async () => testSpec(), { query: originCli.fn });
    if (creator === "live") {
      live.set(originRow.id, origin);
      await running(originCli, origin);
    }
    const epic = await createEpic({ productId: product.id, title: "Faster imports", creatorSessionId: originRow.id });
    const on = await createTodo(product.id, "The Do's own", BY_HUMAN);
    const doRow = await createSession("todo", on.id, "Do", "do");
    const found = await createTodo(product.id, "A loose end it filed", { creator: "agent", sessionId: doRow.id });
    await setTodoEpic(BY_PLATFORM, found.id, epic.id);
    await offerFoundWorkNow();
    return { epic, found, originRow, originCli, claim: (await getEpicClaim(epic.id))! };
  }

  it("tells a live creator what is offered, the test and the one call that settles it", async () => {
    const { epic, found, originRow, originCli, claim } = await anOffer();
    expect(await filerReach.offerFoundWork(claim)).toBe(true);
    expect(await until(() => originCli.prompts.some((p) => p.includes(`## Found work in ${epic.ref}`)))).toBe(true);
    const message = originCli.prompts.find((p) => p.includes(`## Found work in ${epic.ref}`))!;
    expect(message).toContain(`- ${found.ref} "A loose end it filed" — filed by Do`);
    expect(message).toContain(`would ${epic.ref} be undelivered without it?`);
    expect(message).toContain("`claim_found_work`");
    expect(message).toContain("within 24 hours");
    expect(await until(async () => (await payloads(originRow.id, "found_work_offered")).length > 0)).toBe(true);
    expect((await payloads(originRow.id, "found_work_offered"))[0]).toEqual({ epic: epic.ref, todos: [found.ref], revived: false });
    live.delete(originRow.id);
  });

  /* AFK-2459: on the tier a clock's tick starts nobody, so the offer counts as told, quietly. */
  it("starts nobody on the tier from a clock's tick, and counts the creator told", async () => {
    const env = { tier: process.env.AFK_TIER, wakes: process.env.AFK_TIER_WAKES };
    process.env.AFK_TIER = "1";
    delete process.env.AFK_TIER_WAKES;
    try {
      const { originRow, claim } = await anOffer("dead");
      await setSessionCliId(originRow.id, `cli-${originRow.id}`);
      const reached = await new Promise<boolean>((resolve, reject) => {
        const handle = startClock({
          name: `AFK-2929 offer clock ${++n}`,
          everyMs: 3_600_000,
          first: "now",
          tick: async () => {
            try {
              resolve(await filerReach.offerFoundWork(claim));
            } catch (e) {
              reject(e);
            } finally {
              handle.stop();
            }
          },
        });
      });
      expect(reached).toBe(true);
      expect(liveSessions.get(originRow.id)).toBeUndefined();
    } finally {
      if (env.tier === undefined) delete process.env.AFK_TIER;
      else process.env.AFK_TIER = env.tier;
      if (env.wakes !== undefined) process.env.AFK_TIER_WAKES = env.wakes;
    }
  });

  it("refuses a creator that cannot be reached, or none", async () => {
    const { originCli, claim } = await anOffer("dead");
    expect(await filerReach.offerFoundWork(claim)).toBe(false);
    expect(originCli.prompts.some((p) => p.includes("## Found work"))).toBe(false);
    expect(await filerReach.offerFoundWork({ ...claim, creatorSessionId: null })).toBe(false);
  });
});
