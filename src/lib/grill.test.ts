import { describe, expect, it } from "vitest";
import {
  abandon,
  answer,
  answerText,
  arrive,
  emptyGrill,
  forward,
  grillView,
  routable,
  route,
  settleLooseEnds,
  type GrillState,
  type Origin,
} from "./grill";
import type { AskQuestionSpec } from "./question-types";

/**
 * The `ask_questions` queue (AFK-102), now the session's own (AFK-111). What
 * these pin is the reconciliation — the piece the whole design leans on: a
 * call resolves on the first new answer, answers given from the held tail
 * meet the refill by verbatim question text, and a spurned recommendation
 * flushes everything premised on it.
 *
 * They ran against the browser's copy of this until AFK-111 moved it; the
 * cases are the same ones, driven directly rather than through a hook.
 */

const rec = (label: string) => ({ label, recommended: true });
const opt = (label: string) => ({ label });

const CHAIN: AskQuestionSpec[] = [
  { question: "Q1", options: [rec("yes"), opt("no")] },
  { question: "Q2", options: [rec("blue"), opt("red")] },
  { question: "Q3", options: [rec("now"), opt("later")] },
];

/** A grill parked on the head of `questions`, as a call arriving leaves it. */
function parked(
  questions: AskQuestionSpec[] = CHAIN,
  requestId = "r1",
  estimate = 0,
): GrillState {
  const { state, arrival } = arrive(emptyGrill(), requestId, questions, estimate);
  expect(arrival.act).toBe("park");
  return state;
}

describe("a call arriving", () => {
  it("puts the first question up and holds the tail", () => {
    const state = parked(CHAIN, "r1", 4);
    const view = grillView(state)!;
    expect(view.current.question).toBe("Q1");
    expect(view.upcoming.map((q) => q.question)).toEqual(["Q2", "Q3"]);
    expect(view.estimate).toBe(4);
  });
});

describe("answering", () => {
  it("records who gave the user's answer, as the sign-in gate saw them (AFK-651)", () => {
    const out = answer(parked(), "Q1", ["yes"], undefined, undefined, "avery@github");
    expect(out.resolve!.resolution.answers[0]).toMatchObject({ answer: "yes", person: "avery@github" });
    expect(answer(parked(), "Q1", ["yes"]).resolve!.resolution.answers[0]).not.toHaveProperty("person");
  });

  it("keeps the person who answered on the settled row, which the grill event records (AFK-1036)", () => {
    const ada = { id: "p-ada", name: "Ada" };
    const out = answer(parked(CHAIN, "r1", 4), "Q1", ["yes"], undefined, undefined, "person:p-ada", ada);
    expect(out.state.settled[0]).toMatchObject({ question: "Q1", answerer: ada });
    expect(grillView(out.state)!.settled[0]).toMatchObject({ answerer: ada });
  });

  it("delivers a recommended pick at once and serves the next question with no wait", () => {
    const out = answer(parked(), "Q1", ["yes"]);
    expect(out.resolve).toEqual({
      requestId: "r1",
      resolution: {
        answers: [{ question: "Q1", answer: "yes", recommended: true }],
      },
    });
    // The card never went dark: Q2 is up from the held tail.
    expect(grillView(out.state)!.current.question).toBe("Q2");
  });

  it("holds answers given while no call is pending, and counts them settled", () => {
    const first = answer(parked(), "Q1", ["yes"]).state; // resolves r1
    const out = answer(first, "Q2", ["blue"]); // nothing to resolve — held
    expect(out.resolve).toBeUndefined();
    expect(out.state.settled).toEqual([
      { question: "Q1", answer: "yes", recommended: true },
      { question: "Q2", answer: "blue", recommended: true },
    ]);
    expect(grillView(out.state)!.current.question).toBe("Q3");
  });

  it("meets the refill with the held answers, matched by verbatim text", () => {
    let state = answer(parked(), "Q1", ["yes"]).state;
    state = answer(state, "Q2", ["blue"]).state;
    // The refill repeats the unanswered questions verbatim, one further.
    const { state: next, arrival } = arrive(
      state,
      "r2",
      [
        { question: "Q2", options: [rec("blue"), opt("red")] },
        { question: "Q3", options: [rec("now"), opt("later")] },
        { question: "Q4", options: [rec("ship"), opt("hold")] },
      ],
      0,
    );
    expect(arrival).toEqual({
      act: "resolve",
      resolution: {
        answers: [{ question: "Q2", answer: "blue", recommended: true }],
      },
    });
    // Q3 stays where the human already was; Q4 joins the tail.
    const view = grillView(next)!;
    expect(view.current.question).toBe("Q3");
    expect(view.upcoming.map((q) => q.question)).toEqual(["Q4"]);
  });

  /* A rephrased question is a different question: the stale answer is
     dropped rather than delivered against text nobody asked. */
  it("drops a held answer the refill no longer carries", () => {
    let state = answer(parked(), "Q1", ["yes"]).state;
    state = answer(state, "Q2", ["blue"]).state;
    const { state: next, arrival } = arrive(
      state,
      "r2",
      [{ question: "Q2 — but sharper", options: [rec("blue"), opt("red")] }],
      0,
    );
    expect(arrival.act).toBe("park");
    expect(grillView(next)!.current.question).toBe("Q2 — but sharper");
  });
});

describe("diverging", () => {
  it("flushes the tail and names the divergence to the session", () => {
    const out = answer(parked(), "Q1", ["no"]);
    expect(out.resolve!.resolution).toEqual({
      answers: [{ question: "Q1", answer: "no", recommended: false }],
      divergedAt: "Q1",
    });
    // Q2 and Q3 were premised on "yes" — gone, and the card with them.
    expect(grillView(out.state)).toBeNull();
  });

  it("free-typing is a divergence like any other", () => {
    const out = answer(parked(), "Q1", ["Other"], "something else entirely");
    expect(out.resolve!.resolution).toEqual({
      answers: [
        { question: "Q1", answer: "something else entirely", recommended: false, typed: true },
      ],
      divergedAt: "Q1",
    });
    expect(grillView(out.state)).toBeNull();
  });

  it("a divergence from the held tail reaches the session on the refill", () => {
    let state = answer(parked(), "Q1", ["yes"]).state;
    state = answer(state, "Q2", ["red"]).state; // held divergence — Q3 flushed
    expect(grillView(state)).toBeNull();
    const { state: next, arrival } = arrive(
      state,
      "r2",
      [
        { question: "Q2", options: [rec("blue"), opt("red")] },
        { question: "Q3", options: [rec("now"), opt("later")] },
      ],
      0,
    );
    expect(arrival).toEqual({
      act: "resolve",
      resolution: {
        answers: [{ question: "Q2", answer: "red", recommended: false }],
        divergedAt: "Q2",
      },
    });
    expect(grillView(next)).toBeNull();
  });

  /* No recommendation means nothing was premised: the chain ends, but the
     session hears a plain answer, not a divergence. */
  it("a go/no-go ends the chain without crying divergence", () => {
    const state = parked([{ question: "Go?", options: [opt("build"), opt("stop")] }]);
    const out = answer(state, "Go?", ["build"]);
    expect(out.resolve!.resolution).toEqual({
      answers: [{ question: "Go?", answer: "build", recommended: false }],
    });
    expect(grillView(out.state)).toBeNull();
  });
});

/* AFK-152. Typed text is the one answer that can ask something back, and the
   session only knows to reply if it can tell it apart — including where no
   divergence is reported to carry it. */
describe("typing an answer", () => {
  it("marks typed text on a go/no-go, which never diverges", () => {
    const state = parked([{ question: "Go?", options: [opt("build"), opt("stop")] }]);
    const out = answer(state, "Go?", ["Other"], "is it Account API tokens?");
    expect(out.resolve!.resolution).toEqual({
      answers: [
        { question: "Go?", answer: "is it Account API tokens?", recommended: false, typed: true },
      ],
    });
  });

  it("marks typed text alongside picks on a multiSelect", () => {
    const state = parked([
      { question: "Which?", multiSelect: true, options: [opt("a"), opt("b")] },
    ]);
    const out = answer(state, "Which?", ["a", "Other"], "and c, if it isn't already");
    expect(out.resolve!.resolution).toEqual({
      answers: [
        { question: "Which?", answer: "a, and c, if it isn't already", recommended: false, typed: true },
      ],
      // Unjoined for the classifier relay: the label and the typed words kept apart.
    });
  });

  it("keeps the mark on an answer held for the refill", () => {
    let state = answer(parked(), "Q1", ["yes"]).state;
    state = answer(state, "Q2", ["Other"], "why blue?").state;
    const { arrival } = arrive(state, "r2", [{ question: "Q2", options: [rec("blue"), opt("red")] }], 0);
    expect(arrival).toMatchObject({
      resolution: { answers: [{ question: "Q2", typed: true }] },
    });
  });
});

describe("leaving the questions", () => {
  it("abandoning a live call turns it down flat", () => {
    const out = abandon(parked());
    expect(out.decline).toEqual({ requestId: "r1" });
    expect(grillView(out.state)).toBeNull();
  });

  it("abandoning between calls turns down the refill, answers in hand", () => {
    let state = answer(parked(), "Q1", ["yes"]).state;
    state = answer(state, "Q2", ["blue"]).state; // held
    state = abandon(state).state;
    const { state: next, arrival } = arrive(
      state,
      "r2",
      [{ question: "Q2", options: [rec("blue"), opt("red")] }],
      0,
    );
    expect(arrival.act).toBe("decline");
    expect(arrival).toMatchObject({ message: expect.stringContaining('"Q2" → "blue"') });
    expect(grillView(next)).toBeNull();
  });
});

/**
 * The AFK-111 rules. One queue means every surface is looking at the same
 * question, and a press against one that has already moved on is a press on
 * a card that lost the race — dropped, never applied to whatever is up now.
 */
describe("one queue, many surfaces", () => {
  it("ignores an answer to a question that is no longer the one on offer", () => {
    const state = answer(parked(), "Q1", ["yes"]).state;
    const out = answer(state, "Q1", ["no"]);
    expect(out.state).toBe(state);
    expect(out.resolve).toBeUndefined();
    expect(grillView(out.state)!.current.question).toBe("Q2");
  });

  it("ignores an answer when there is no question up at all", () => {
    const out = answer(emptyGrill(), "Q1", ["yes"]);
    expect(out.resolve).toBeUndefined();
    expect(grillView(out.state)).toBeNull();
  });

  /* The bug this was written for: a viewer that answered nothing used to keep
     serving the first batch forever, long after the grill had moved on. There
     is only one queue now, so "what is on screen" has one answer. */
  it("a batch answered elsewhere is not still on offer", () => {
    let state = answer(parked(), "Q1", ["yes"]).state;
    state = answer(state, "Q2", ["blue"]).state;
    state = answer(state, "Q3", ["now"]).state;
    expect(grillView(state)).toBeNull();
  });
});

/* AFK-178. A Do's questions go to the exploration that filed its todo first.
   What these pin is who may answer what: the origin only what is out with it,
   the user anything on screen. A user who answers first takes the rest of the
   batch back, so a refill carrying it is not routed a second time. */
describe("routing to the origin", () => {
  const ORIGIN: Origin = { sessionId: "o1", ref: "AFK-182", label: "AFK-182" };
  const by = (why = "derived from the code") => ({ origin: ORIGIN, why });
  const routed = (questions: AskQuestionSpec[] = CHAIN) => {
    const state = parked(questions);
    return route(state, ORIGIN, routable(state));
  };

  it("routes the queue up to the first question only the user may answer", () => {
    const state = parked([CHAIN[0], { ...CHAIN[1], for_user: true }, CHAIN[2]]);
    expect(routable(state).map((q) => q.question)).toEqual(["Q1"]);
  });

  it("routes nothing when no call is parked", () => {
    expect(routable(emptyGrill())).toEqual([]);
  });

  it("shows the question on screen as out with the origin", () => {
    expect(grillView(routed())!.routedTo).toBe("AFK-182");
  });

  it("marks the origin's answer, and gives the classifier nothing of it", () => {
    const out = answer(routed(), "Q1", ["yes"], undefined, by("the slot is a todo title's"));
    expect(out.resolve!.resolution).toEqual({
      answers: [
        {
          question: "Q1",
          answer: "yes",
          recommended: true,
          answeredBy: "AFK-182",
          why: "the slot is a todo title's",
        },
      ],
    });
    expect(out.state.routed!.questions).toEqual(["Q2", "Q3"]);
  });

  /* AFK-439: a role's answer carries its role, which picks the note it gets. */
  it("marks a role's answer with the role", () => {
    const ops: Origin = { ...ORIGIN, role: "ops manager" };
    const state = parked();
    const out = answer(route(state, ops, routable(state), true), "Q1", ["yes"], undefined, { origin: ops, why: "covered" });
    expect(out.resolve!.resolution.answers[0]).toMatchObject({ answeredBy: "AFK-182", role: "ops manager" });
  });

  it("never reads an origin's own words as the user's typing", () => {
    const out = answer(routed(), "Q1", ["Other"], "neither", by());
    expect(out.resolve!.resolution.answers[0]).not.toHaveProperty("typed");
  });

  it("refuses an origin answering what is not out with it", () => {
    const state = parked();
    expect(answer(state, "Q1", ["yes"], undefined, by()).state).toBe(state);
    const r = routed();
    const stranger = { origin: { ...ORIGIN, sessionId: "o2" }, why: "x" };
    expect(answer(r, "Q1", ["yes"], undefined, stranger).state).toBe(r);
  });

  /* AFK-666. The origin forwards, the hop takes the question on to a role:
     while the role holds it, nothing has been forwarded to the user. The
     forward reads as the route it was, and the role as itself. Once the role
     forwards too, it is the role that sent it to the user. */
  describe("a question an origin sent on to a role", () => {
    const ops: Origin = { sessionId: "r1", ref: "AFK-594", label: "AFK-594", role: "ops manager" };
    const sentOn = () => {
      const first = forward(routed(), "AFK-182", "it's addressed to the ops manager").state;
      return route(first, ops, CHAIN, true);
    };

    it("reads as the route while the role holds it, never as forwarded to the user", () => {
      const view = grillView(sentOn())!;
      expect(view.routedTo).toBe("AFK-594");
      expect(view.sentOn).toEqual({ by: "AFK-182", why: "it's addressed to the ops manager" });
      expect(view.forwarded).toBeUndefined();
    });

    it("names the role holding it, and its product where it is another's", () => {
      expect(grillView(sentOn())!.routedRole).toEqual({ role: "ops manager" });
      const other = route(emptyGrill(), { ...ops, product: "Shop" }, CHAIN, true);
      expect(grillView({ ...other, queue: CHAIN })!.routedRole).toEqual({ role: "ops manager", product: "Shop" });
      // An exploration has no role, so nothing says it is one.
      expect(grillView(routed())!.routedRole).toBeUndefined();
    });

    it("says the role forwarded it once the role sends it on to the user", () => {
      const view = grillView(forward(sentOn(), "AFK-594", "consent is the user's").state)!;
      expect(view.routedTo).toBeUndefined();
      expect(view.sentOn).toBeUndefined();
      expect(view.forwarded).toEqual({ by: "AFK-594", why: "consent is the user's" });
    });
  });

  it("the user answering first takes the rest of the batch back", () => {
    const out = answer(routed(), "Q1", ["yes"]);
    expect(out.state.routed).toBeNull();
    expect(out.state.forwarded.map((f) => f.question)).toEqual(["Q2", "Q3"]);
    expect(grillView(out.state)!.routedTo).toBeUndefined();
    // Nothing on the card says the origin sent them: the user took them.
    expect(grillView(out.state)!.forwarded).toBeUndefined();
    // So a refill carrying them parks on the user rather than routing again.
    const refill = arrive(out.state, "r2", CHAIN.slice(1), 0).state;
    expect(routable(refill)).toEqual([]);
  });

  it("a forward naming nothing keeps everything still out with the user, with its reason", () => {
    const { state, kept } = forward(routed(), "AFK-182", "the plan leaves it open");
    expect(kept).toEqual([
      { question: "Q1", why: "the plan leaves it open" },
      { question: "Q2", why: "the plan leaves it open" },
      { question: "Q3", why: "the plan leaves it open" },
    ]);
    expect(state.routed).toBeNull();
    expect(grillView(state)!.forwarded).toEqual({ by: "AFK-182", why: "the plan leaves it open" });
  });

  /* AFK-229. The origin forwarded Q1 and, since answers stop at a forward,
     could not reach the rest; everything it had been sent stayed with the
     user for good, so every refill parked on them. */
  it("a forward keeps with the user only what it names, each with its own why", () => {
    const { state, kept } = forward(routed(), "AFK-182", undefined, [
      { question: "Q1", why: "the user's call" },
    ]);
    expect(kept).toEqual([{ question: "Q1", why: "the user's call" }]);
    expect(state.routed).toBeNull();
    expect(grillView(state)!.forwarded).toEqual({ by: "AFK-182", why: "the user's call" });

    // The user takes the forwarded question; the refill goes to the origin.
    const answered = answer(state, "Q1", ["yes"]).state;
    const refill = arrive(answered, "r2", CHAIN.slice(1), 0).state;
    expect(routable(refill).map((q) => q.question)).toEqual(["Q2", "Q3"]);
  });

  it("a named forward stops the route at its question on the next refill", () => {
    const { state } = forward(routed(), "AFK-182", undefined, [
      { question: "Q1", why: "a" },
      { question: "Q3", why: "c" },
      { question: "Q9", why: "never out with it" },
    ]);
    expect(state.forwarded.map((f) => [f.question, f.why])).toEqual([
      ["Q1", "a"],
      ["Q3", "c"],
    ]);
    const refill = arrive(answer(state, "Q1", ["yes"]).state, "r2", CHAIN.slice(1), 0).state;
    expect(routable(refill).map((q) => q.question)).toEqual(["Q2"]);
  });

  /* AFK-282. The card the user is left holding after a forward: the questions
     behind the forwarded one are neither `for_user` nor forwarded, so the
     refill routes them and the card folds to *Asking AFK-182* under someone
     mid-read. It says so first. */
  it("marks the upcoming questions a refill would put to the origin", () => {
    const { state } = forward(routed(), "AFK-182", undefined, [
      { question: "Q1", why: "the user's call" },
    ]);
    const view = grillView(state)!;
    expect(view.forwarded).toEqual({ by: "AFK-182", why: "the user's call" });
    expect(view.upcomingRoutedTo).toEqual({ label: "AFK-182", questions: ["Q2", "Q3"] });

    // What it marks is what routes: one prefix, asserted from both ends.
    const refill = arrive(answer(state, "Q1", ["yes"]).state, "r2", CHAIN.slice(1), 0).state;
    expect(routable(refill).map((q) => q.question)).toEqual(view.upcomingRoutedTo!.questions);
  });

  it("marks no further than the first question that stays with the user", () => {
    const { state } = forward(routed(), "AFK-182", undefined, [
      { question: "Q1", why: "a" },
      { question: "Q3", why: "c" },
    ]);
    expect(grillView(state)!.upcomingRoutedTo).toEqual({ label: "AFK-182", questions: ["Q2"] });
  });

  it("marks nothing past a question only the user may answer", () => {
    const chain = [CHAIN[0], CHAIN[1], { ...CHAIN[2], for_user: true }];
    const parkedChain = parked(chain);
    const out = route(parkedChain, ORIGIN, routable(parkedChain));
    const { state } = forward(out, "AFK-182", undefined, [{ question: "Q1", why: "a" }]);
    expect(grillView(state)!.upcomingRoutedTo).toEqual({ label: "AFK-182", questions: ["Q2"] });
  });

  /* A head can come back carrying no note of its own — the label then has to
     be read from whichever forward is still in the queue, not the head's. A
     skip no longer reaches this state: `answerFromOrigin` names the questions
     the origin passed over ahead of its forward, so they come back marked
     (AFK-286). The state is still representable, and the view still reads it.
     */
  it("marks a head that came back carrying no note of its own", () => {
    const { state } = forward(routed(), "AFK-182", undefined, [
      { question: "Q3", why: "the user's call" },
    ]);
    const view = grillView(state)!;
    expect(view.forwarded).toBeUndefined();
    expect(view.upcomingRoutedTo).toEqual({ label: "AFK-182", questions: ["Q2"] });
  });

  it("marks nothing when the user took the batch back themselves", () => {
    // Nothing sent them back, so nothing routes again and there is no label.
    expect(grillView(answer(routed(), "Q1", ["yes"]).state)!.upcomingRoutedTo).toBeUndefined();
  });

  it("marks nothing while the head is out with the origin — the card says that", () => {
    expect(grillView(routed())!.upcomingRoutedTo).toBeUndefined();
  });

  it("ends the route with the chain when the origin spurns the recommendation", () => {
    const out = answer(routed(), "Q1", ["no"], undefined, by());
    expect(out.state.routed).toBeNull();
    expect(out.state.queue).toEqual([]);
  });
});

/* AFK-311. Two loose ends went to one origin; it answered both in one call,
   and the first answer emptied the queue, so the second came back
   `notApplied` with its reasoning lost and was asked all over again. What
   fixes it is one fact — a finding is not a premise — and the same fact is
   what lets a forward settle a finding out of order below. */
describe("a loose end is not a premise", () => {
  const ORIGIN: Origin = { sessionId: "o1", ref: "AFK-182", label: "AFK-182" };
  const FINDINGS: AskQuestionSpec[] = [
    { question: "Truncation?", loose_end: true, options: [rec("File it"), opt("Leave it")] },
    { question: "The seam?", loose_end: true, options: [rec("File it"), opt("Leave it")] },
  ];
  const routedFindings = () => {
    const state = parked(FINDINGS);
    return route(state, ORIGIN, routable(state));
  };

  it("keeps the queue when the origin spurns the recommendation on one", () => {
    // `mine` arrives this way — typed text, never the recommended label — so
    // every taking of a finding was a divergence and emptied the queue.
    const out = answer(routedFindings(), "Truncation?", ["Other"], "mine now", {
      origin: ORIGIN,
      why: "the cap was my decision",
    });
    expect(out.state.queue.map((q) => q.question)).toEqual(["The seam?"]);
    // And the rest is still out with the origin, so its next item applies.
    expect(out.state.routed).toEqual({ origin: ORIGIN, questions: ["The seam?"] });
    expect(out.resolve!.resolution.divergedAt).toBeUndefined();
  });

  it("keeps the queue when the card itself could premise nothing", () => {
    const terminal: AskQuestionSpec[] = [
      { ...FINDINGS[0], options: [opt("File it"), opt("Leave it")] },
      FINDINGS[1],
    ];
    const state = parked(terminal);
    const out = answer(route(state, ORIGIN, routable(state)), "Truncation?", ["File it"], undefined, {
      origin: ORIGIN,
      why: "derived",
    });
    expect(out.state.queue.map((q) => q.question)).toEqual(["The seam?"]);
  });

  it("does not flush the refill's queue either", () => {
    const out = answer(routedFindings(), "Truncation?", ["Other"], "mine now", {
      origin: ORIGIN,
      why: "the cap was my decision",
    });
    // The answer was delivered, so it is the refill that carries the rest.
    const refill = arrive({ ...out.state, requestId: null }, "r2", FINDINGS.slice(1), 0);
    expect(refill.arrival.act).toBe("park");
    expect(refill.state.queue.map((q) => q.question)).toEqual(["The seam?"]);
  });

  it("still tells the session it diverged on an ordinary question", () => {
    const state = parked(CHAIN);
    const out = answer(route(state, ORIGIN, routable(state)), "Q1", ["no"], undefined, {
      origin: ORIGIN,
      why: "derived",
    });
    expect(out.resolve!.resolution.divergedAt).toBe("Q1");
    expect(out.state.queue).toEqual([]);
  });
});

/* AFK-311. A loose-end card's options are moves only an origin can make, so
   the user was being shown one and asked to answer as the origin. */
describe("settling the loose ends of a forward", () => {
  const ORIGIN: Origin = { sessionId: "o1", ref: "AFK-182", label: "AFK-182" };
  const MIXED: AskQuestionSpec[] = [
    CHAIN[0],
    { question: "Truncation?", loose_end: true, options: [rec("File it"), opt("Leave it")] },
    CHAIN[1],
  ];
  const forwarded = (questions: AskQuestionSpec[]) => {
    const state = parked(questions);
    const out = route(state, ORIGIN, routable(state));
    return forward(out, "AFK-182", undefined, [
      { question: "Q1", why: "the user's call" },
      { question: "Truncation?", why: "nothing to do with the plan" },
    ]);
  };

  it("takes the finding out of the queue from behind the head, and answers it", () => {
    const { state, kept } = forwarded(MIXED);
    const out = settleLooseEnds(state, kept, ORIGIN, "not mine");
    // The work question the origin sent to the user is what the card draws.
    expect(out.state.queue.map((q) => q.question)).toEqual(["Q1", "Q2"]);
    expect(grillView(out.state)!.current.question).toBe("Q1");
    expect(out.resolve!.resolution.answers).toEqual([
      {
        question: "Truncation?",
        answer: "not mine",
        recommended: false,
        answeredBy: "AFK-182",
        why: "nothing to do with the plan",
      },
    ]);
  });

  it("holds the answer for the refill when no call is parked", () => {
    const { state, kept } = forwarded(MIXED);
    // The origin answered something ahead of this one, which resolved the
    // call; what it settles now waits for the refill, as any tail answer does.
    const out = settleLooseEnds({ ...state, requestId: null }, kept, ORIGIN, "not mine");
    expect(out.resolve).toBeUndefined();
    expect(out.state.records.map((r) => r.question)).toEqual(["Truncation?"]);
    const refill = arrive(out.state, "r2", [MIXED[1]], 0);
    expect(refill.arrival).toMatchObject({ act: "resolve" });
  });

  it("settles nothing when the forward carried no findings", () => {
    const state = parked(CHAIN);
    const out = forward(route(state, ORIGIN, routable(state)), "AFK-182", "the user's call");
    const settled = settleLooseEnds(out.state, out.kept, ORIGIN, "not mine");
    expect(settled.state).toBe(out.state);
    expect(settled.resolve).toBeUndefined();
  });
});

describe("the small parts", () => {
  it("joins labels and typed text the way the extension does", () => {
    expect(answerText(["a", "b"])).toBe("a, b");
    expect(answerText(["a", "Other"], "typed")).toBe("a, typed");
    expect(answerText(["Other"], "  typed  ")).toBe("typed");
  });
});
