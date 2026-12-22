import { describe, expect, it } from "vitest";
import { z } from "zod";
import { answerQuestionsSchema, askQuestionsSchema, askQuestionsTool, HEADER_MAX, QUESTION_MAX, validateAskQuestions, validateOriginAnswers } from "./questions";
import { formatAskAnswers, formatAskDeclined, formatAskStoreCheck, validateAskOrder, handsAsOps } from "../ask-results";
import type { AskQuestionsInput } from "../question-types";
import { overrideMessage } from "../wakes";
import { viaCommand } from "../call-via";

/**
 * The `ask_questions` contract, at the two seams the tool owns: which batches
 * are coherent enough to serve, and what the session reads back. The queue
 * that serves them is the session's own (`grill.ts`) with tests of its own;
 * these pin the halves that meet the agent.
 */

const rec = (label: string) => ({ label, recommended: true });
const opt = (label: string) => ({ label });

function chain(): AskQuestionsInput {
  return {
    questions: [
      { question: "Q1", options: [rec("yes"), opt("no")] },
      { question: "Q2", options: [rec("blue"), opt("red")] },
      { question: "Q3", options: [rec("now"), opt("later")] },
    ],
    remaining_estimate: 2,
  };
}

describe("validateAskQuestions", () => {
  it("accepts a chain of recommended premises", () => {
    expect(() => validateAskQuestions(chain())).not.toThrow();
  });

  // AFK-13842: a chain is answered by one person, live or stored as a whole.
  it("accepts a batch naming one person in every question, whatever the case, or nobody", () => {
    const to = (names: (string | undefined)[]): AskQuestionsInput => ({ questions: chain().questions.map((q, i) => ({ ...q, ...(names[i] ? { to: names[i] } : {}) })) });
    expect(() => validateAskQuestions(to(["Bo Lind", "bo lind", "Bo Lind"]))).not.toThrow();
    expect(() => validateAskQuestions(to([undefined, undefined, undefined]))).not.toThrow();
  });

  it("refuses a batch naming two people, or one and nobody, telling the agent to ask each in a call of its own", () => {
    const to = (names: (string | undefined)[]): AskQuestionsInput => ({ questions: chain().questions.map((q, i) => ({ ...q, ...(names[i] ? { to: names[i] } : {}) })) });
    expect(() => validateAskQuestions(to(["Bo Lind", "Ana Ruiz", "Bo Lind"]))).toThrow(
      "question 2 names Ana Ruiz in `to` and question 1 names Bo Lind: one call asks one person, or nobody, since its chain is answered by one person. Ask each person in a call of their own",
    );
    expect(() => validateAskQuestions(to([undefined, undefined, "Bo Lind"]))).toThrow(/^question 3 names Bo Lind in `to` and question 1 names nobody: .*Ask each person in a call of their own$/);
    expect(() => validateAskQuestions(to(["Bo Lind", undefined, undefined]))).toThrow(/^question 2 names nobody in `to` and question 1 names Bo Lind/);
  });

  it("takes `to` in the schema, trimmed", () => {
    const parsed = z.object(askQuestionsSchema).parse({ questions: [{ question: "Q", options: [rec("a"), opt("b")], to: "  Bo Lind " }] });
    expect(parsed.questions?.[0].to).toBe("Bo Lind");
  });

  it("refuses two recommendations on one question", () => {
    expect(() =>
      validateAskQuestions({
        questions: [{ question: "Q", options: [rec("a"), rec("b")] }],
      }),
    ).toThrow(/at most one/);
  });

  /* A recommended *set* is no premise: the successors would be written
     against a pick the human composes rather than takes. */
  it("refuses a recommended flag on a multiSelect", () => {
    expect(() =>
      validateAskQuestions({
        questions: [{ question: "Q", multiSelect: true, options: [rec("a"), opt("b")] }],
      }),
    ).toThrow(/multiSelect/);
  });

  /* Nothing can be premised on a go/no-go, so one inside a batch means the
     questions after it were written against an answer nobody predicted. */
  it("refuses a question with no recommendation anywhere but last", () => {
    expect(() =>
      validateAskQuestions({
        questions: [
          { question: "Go?", options: [opt("build"), opt("stop")] },
          { question: "Q2", options: [rec("a"), opt("b")] },
        ],
      }),
    ).toThrow(/only close a batch/);
    expect(() =>
      validateAskQuestions({
        questions: [
          { question: "Q1", options: [rec("a"), opt("b")] },
          { question: "Go?", options: [opt("build"), opt("stop")] },
        ],
      }),
    ).not.toThrow();
  });
});

/* Only a session whose questions can be routed is held to this — the manager
   decides that and calls in; the rule itself only reads the order. */
describe("validateAskOrder", () => {
  const consent = { question: "Run it?", for_user: true, options: [rec("yes"), opt("no")] };
  const plain = { question: "Q", options: [rec("a"), opt("b")] };

  it("refuses a routable question behind a for_user one", () => {
    expect(() => validateAskOrder({ questions: [consent, plain] })).toThrow(
      /question 1 is marked for_user but question 2 behind it is not/,
    );
  });

  /* The order the refusal asks for, and the batch it is happy to serve: the
     origin gets the head, the user gets the consent question after it. */
  it("accepts a for_user question after the rest", () => {
    expect(() => validateAskOrder({ questions: [plain, consent] })).not.toThrow();
  });

  it("accepts a for_user question alone", () => {
    expect(() => validateAskOrder({ questions: [consent] })).not.toThrow();
  });

  /* Nothing is held back by a question that is itself never routed, so a
     batch of consent questions is well-formed however long it is. */
  it("accepts consecutive for_user questions", () => {
    expect(() =>
      validateAskOrder({ questions: [consent, { ...consent, question: "And this?" }] }),
    ).not.toThrow();
  });

  /* It names the first offence, not the last: question 3 is what the session
     has to move, and question 4 moves with it. */
  it("names the first for_user question and the first question behind it", () => {
    expect(() =>
      validateAskOrder({
        questions: [plain, { ...plain, question: "Q2" }, consent, { ...plain, question: "Q4" }],
      }),
    ).toThrow(/question 3 is marked for_user but question 4 behind it is not/);
  });

  it("says what to do, refill included", () => {
    const order = () => validateAskOrder({ questions: [consent, plain] });
    expect(order).toThrow(/Put it after the others, or send it alone first/);
    expect(order).toThrow(/on a refill, resend it alone/);
  });

  /* AFK-296. The two flags say opposite things: `loose_end` says this is the
     origin's to own, `for_user` is what keeps it from the origin. Not a
     hypothetical pairing — every loose-end card of 2026-09-18 carried
     `for_user`, because "shall I file this?" reads as consent, which is the
     whole of adr/0035's evidence. */
  it("refuses a card marked both loose_end and for_user", () => {
    const both = { ...plain, for_user: true, loose_end: true };
    expect(() => validateAskOrder({ questions: [both] })).toThrow(
      /question 1 is marked both loose_end and for_user/,
    );
    expect(() => validateAskOrder({ questions: [plain, both] })).toThrow(/question 2/);
    // It says which way out is the likely one.
    expect(() => validateAskOrder({ questions: [both] })).toThrow(/Drop for_user/);
  });

  it("is happy with either flag on its own", () => {
    expect(() =>
      validateAskOrder({ questions: [{ ...plain, loose_end: true }, consent] }),
    ).not.toThrow();
  });
});

describe("formatAskAnswers", () => {
  it("tells a Proof session answer as a proof's steps', never the user's (AFK-9601)", () => {
    const result = JSON.parse(
      formatAskAnswers(chain(), {
        answers: [{ question: "Q1", answer: "yes", recommended: true, person: "person:p-proof", answerer: { id: "p-proof", name: "Proof session" }, pressedBy: "AFK-9601" }],
      }),
    );
    expect(result.note).toMatch(/^An answer marked pressedBy came from Proof session, the fixture identity a proof's steps answer as/);
    expect(result.note).toMatch(/not the user/);
    // A person's answer carries no such note.
    expect(JSON.parse(formatAskAnswers(chain(), { answers: [{ question: "Q1", answer: "yes", recommended: true }] })).note).not.toMatch(/pressedBy/);
  });

  it("hands back the recommended pick with what is still on screen", () => {
    const result = JSON.parse(
      formatAskAnswers(chain(), {
        answers: [{ question: "Q1", answer: "yes", recommended: true }],
      }),
    );
    expect(result.answers).toEqual([{ question: "Q1", answer: "yes", recommended: true }]);
    expect(result.onScreen).toEqual(["Q2", "Q3"]);
    // The one steering line a session that skipped the skill still needs:
    // repeat them unchanged, because the text is the join key.
    expect(result.note).toMatch(/VERBATIM/);
    expect(result).not.toHaveProperty("divergedAt");
  });

  it("reports a divergence with everything discarded past it", () => {
    const result = JSON.parse(
      formatAskAnswers(chain(), {
        answers: [
          { question: "Q1", answer: "yes", recommended: true },
          { question: "Q2", answer: "red", recommended: false },
        ],
        divergedAt: "Q2",
      }),
    );
    expect(result.divergedAt).toBe("Q2");
    expect(result.dropped).toEqual(["Q3"]);
    expect(result).not.toHaveProperty("onScreen");
  });

  it("is bare when the batch is fully answered", () => {
    const result = JSON.parse(
      formatAskAnswers(
        { questions: [{ question: "Q1", options: [rec("yes"), opt("no")] }] },
        { answers: [{ question: "Q1", answer: "yes", recommended: true }] },
      ),
    );
    expect(result).toEqual({
      answers: [{ question: "Q1", answer: "yes", recommended: true }],
    });
  });

  /* AFK-152: typed text asked questions that went unanswered, because the
     only steering said "re-plan" and the skill forbade the prose a reply
     needs. The line is keyed off the flag, so it reaches every branch. */
  describe("a typed answer", () => {
    const REPLY_FIRST = /reply to it in prose BEFORE your next ask_questions call/;

    it("asks for a prose reply on a divergence, before the re-plan", () => {
      const result = JSON.parse(
        formatAskAnswers(chain(), {
          answers: [{ question: "Q1", answer: "is it already a PR model?", recommended: false, typed: true }],
          divergedAt: "Q1",
        }),
      );
      expect(result.note).toMatch(REPLY_FIRST);
      expect(result.note).toMatch(/may ask a question, request clarification or changes/);
      expect(result.note).toMatch(/Re-plan from the answers as given/);
      expect(result.note.indexOf("prose")).toBeLessThan(result.note.indexOf("Re-plan"));
    });

    it("asks for it on a go/no-go, whose result is otherwise bare", () => {
      const result = JSON.parse(
        formatAskAnswers(
          { questions: [{ question: "Go?", options: [opt("build"), opt("stop")] }] },
          { answers: [{ question: "Go?", answer: "is it Account API tokens?", recommended: false, typed: true }] },
        ),
      );
      expect(result.note).toMatch(REPLY_FIRST);
      expect(result).not.toHaveProperty("divergedAt");
    });

    it("asks for it on a multiSelect", () => {
      const result = JSON.parse(
        formatAskAnswers(
          { questions: [{ question: "Which?", multiSelect: true, options: [opt("a"), opt("b")] }] },
          { answers: [{ question: "Which?", answer: "a, and why not c?", recommended: false, typed: true }] },
        ),
      );
      expect(result.note).toMatch(REPLY_FIRST);
    });

    it("keeps the verbatim refill steering when questions are still on screen", () => {
      const result = JSON.parse(
        formatAskAnswers(chain(), {
          answers: [{ question: "Q1", answer: "yes", recommended: true, typed: true }],
        }),
      );
      expect(result.note).toMatch(REPLY_FIRST);
      expect(result.note).toMatch(/VERBATIM/);
    });

    it("is absent when nothing was typed", () => {
      const result = JSON.parse(
        formatAskAnswers(chain(), {
          answers: [{ question: "Q1", answer: "no", recommended: false }],
          divergedAt: "Q1",
        }),
      );
      expect(result.note).not.toMatch(/prose/);
    });
  });

  /* AFK-7627: a session on no todo never parks, so what is held for a role
     tells it to end its turn; a Do's still parks with wait_for. */
  describe("held for a role", () => {
    const held = { answers: [], held: ["Q1"], heldFor: "the ops manager", dropped: ["Q2"] };
    const window = { ...held, heldWindow: "waits on Acme's usage window, until 18:00" };
    const stale = { ...held, heldStale: true };
    const ENDS = "Carry on with whatever is not premised on their answers, then end your turn, free to answer whatever reaches you next: whatever comes of them reaches this session as a message, reviving it if it has ended.";
    const PARKS = "then park with wait_for({ role: true }), and its answer revives you with it once a slot is free. A turn that ends without parking is parked for you.";

    it.each([
      ["a usage window", window, /^These questions reached the ops manager, but it waits on Acme's usage window, until 18:00/],
      ["a route past its bound", stale, /^These questions have been with the ops manager for a while with no answer yet/],
    ])("tells a session that never parks to end its turn, on %s", (_, resolution, lead) => {
      const note = JSON.parse(formatAskAnswers(chain(), resolution, { heldParks: false })).note as string;
      expect(note).toMatch(lead);
      expect(note).toContain(ENDS);
      expect(note).not.toContain("wait_for");
      expect(note).toMatch(/Anything listed as dropped was premised on a held answer/);
    });

    it.each([
      ["a usage window", window],
      ["a route past its bound", stale],
    ])("tells a Do to park, on %s", (_, resolution) => {
      const note = JSON.parse(formatAskAnswers(chain(), resolution)).note as string;
      expect(note).toContain(PARKS);
      expect(note).not.toContain(ENDS);
    });

    it("leads a call through afk-tool with why it was held at once, ending its turn", () => {
      const note = JSON.parse(viaCommand(() => formatAskAnswers(chain(), stale, { heldParks: false }))).note as string;
      expect(note).toBe(
        `These questions went to the ops manager, and a call through afk-tool can't wait on its answer, so they are held for it and you give your slot back — never put to the user. the ops manager still has them and answers them as it would; nothing has been answered for it. ${ENDS} Anything listed as dropped was premised on a held answer: ask it again once you have that answer.`,
      );
    });
  });
});

/* AFK-178: an answer the todo's origin gave is marked, and the session is told
   it is not the user's. */
describe("an origin's answer", () => {
  it("is marked in the result and explained in the note", () => {
    const result = JSON.parse(
      formatAskAnswers(chain(), {
        answers: [{ question: "Q1", answer: "yes", recommended: true, answeredBy: "AFK-182", why: "derived" }],
      }),
    );
    expect(result.answers[0]).toMatchObject({ answeredBy: "AFK-182", why: "derived" });
    expect(result.note).toMatch(/not from the user/);
    expect(result.note).toMatch(/VERBATIM/);
  });

  it("says nothing of an origin when the user answered", () => {
    const result = JSON.parse(
      formatAskAnswers(chain(), { answers: [{ question: "Q1", answer: "yes", recommended: true }] }),
    );
    expect(result.note).not.toMatch(/answeredBy/);
  });
});

/* AFK-439: a standing role's answer is not an origin's, and the ops
   manager's yes to covered consent says the act may go ahead. */
describe("a role's answer", () => {
  const answer = (role: string) =>
    JSON.parse(
      formatAskAnswers(chain(), {
        answers: [{ question: "Q1", answer: "yes", recommended: true, answeredBy: "SHOP-9", role, why: "covered" }],
      }),
    );

  it("names the role and drops the origin's note", () => {
    const result = answer("UX manager");
    expect(result.answers[0]).toMatchObject({ answeredBy: "SHOP-9", role: "UX manager" });
    expect(result.note).toMatch(/this product's UX manager/);
    expect(result.note).not.toMatch(/filed this todo, not from the user/);
    expect(result.note).not.toMatch(/proceed/);
  });

  it("tells the session an ops manager's yes covers the act, with nothing to wait for (AFK-1010)", () => {
    const result = answer("ops manager");
    expect(result.note).toMatch(/accepted Ops policy covers it: proceed/);
    expect(result.note).not.toMatch(/rest_until|auto-mode|classifier|marked `for_user`/);
  });

  it("keeps the origin's note beside a role's when both answered", () => {
    const result = JSON.parse(
      formatAskAnswers(chain(), {
        answers: [
          { question: "Q1", answer: "yes", recommended: true, answeredBy: "AFK-182", why: "derived" },
          { question: "Q2", answer: "yes", recommended: true, answeredBy: "SHOP-9", role: "ops manager", why: "covered" },
        ],
      }),
    );
    expect(result.note).toMatch(/with no role came from the session that filed this todo/);
    expect(result.note).toMatch(/proceed/);
  });
});

describe("validateOriginAnswers", () => {
  it("takes an answer or a forward, never both or neither", () => {
    expect(() => validateOriginAnswers([{ question: "Q1", labels: ["yes"], why: "w" }])).not.toThrow();
    expect(() => validateOriginAnswers([{ question: "Q1", forward: true, why: "w" }])).not.toThrow();
    expect(() =>
      validateOriginAnswers([{ question: "Q1", labels: ["yes"], forward: true, why: "w" }]),
    ).toThrow(/both/);
    expect(() => validateOriginAnswers([{ question: "Q1", why: "w" }])).toThrow(/neither/);
  });

  /* AFK-13476: a forward names whose call it is; an answer sends nothing on, so it names nobody. */
  it("takes a kind only with a forward", () => {
    expect(() => validateOriginAnswers([{ question: "Q1", forward: true, kind: "verification", why: "w" }])).not.toThrow();
    expect(() => validateOriginAnswers([{ question: "Q1", labels: ["yes"], kind: "verification", why: "w" }])).toThrow(/names a kind without forwarding/);
    expect(() => validateOriginAnswers([{ question: "Q1", mine: true, kind: "security", why: "w" }])).toThrow(/names a kind without forwarding/);
    const items = z.object(answerQuestionsSchema).shape.answers;
    expect(items.safeParse([{ question: "Q1", forward: true, kind: "verification", why: "w" }]).success).toBe(true);
    expect(items.safeParse([{ question: "Q1", forward: true, kind: "delivery", why: "w" }]).success).toBe(false);
  });

  /* AFK-296: taking a loose end over is adr/0035's second move, and it is an
     answer — so it satisfies "neither", collides with a forward, and
     collides with words of its own, since the reasoning belongs in `why` and
     an item carrying both would record two answers to one question. */
  it("takes `mine` as an answer, and only as the whole of one", () => {
    expect(() => validateOriginAnswers([{ question: "Q1", mine: true, why: "w" }])).not.toThrow();
    expect(() =>
      validateOriginAnswers([{ question: "Q1", mine: true, forward: true, why: "w" }]),
    ).toThrow(/both/);
    expect(() =>
      validateOriginAnswers([{ question: "Q1", mine: true, other: "and also this", why: "w" }]),
    ).toThrow(/taking the finding over is the answer/);
  });
});

/* It reaches the CLI as a user turn, so only the user's own act is in it. */
describe("overrideMessage", () => {
  it("carries only the user's pick and its question, quoted", () => {
    expect(overrideMessage("AFK-182", 'Cap "set_title"?', ["40"], 'no, "80"')).toBe(
      'The user overrode an answer AFK-182 gave you. Q: "Cap \\"set_title\\"?" → user picked "40"; user typed: "no, \\"80\\"". This replaces that answer: re-plan from it.',
    );
  });
});

describe("formatAskDeclined", () => {
  it("carries a typed reason through to the session", () => {
    const result = JSON.parse(formatAskDeclined("wrong tree entirely"));
    expect(result.declined).toBe(true);
    expect(result.message).toBe("wrong tree entirely");
  });

  /* No reason means the reply is coming as a message: the session must end
     its turn rather than re-ask, or the two would talk over each other. */
  it("tells a bare decline to end the turn", () => {
    const result = JSON.parse(formatAskDeclined(""));
    expect(result.declined).toBe(true);
    expect(result).not.toHaveProperty("message");
    expect(result.note).toMatch(/[Ee]nd your turn/);
  });
});

/**
 * Where the caps sit, and what a session is told when it passes one (AFK-105).
 * The numbers themselves are measured — the reasoning is on the constants —
 * so what is worth pinning here is that the schema enforces them at all and
 * that a refusal names the overshoot, which is the only thing that lets a
 * rejected batch be fixed in one retry rather than converged on by feel.
 */
describe("the length caps", () => {
  const schema = z.object(askQuestionsSchema);
  const batch = (header: string, question = "Q") => ({
    questions: [{ question, header, options: [{ label: "a" }, { label: "b" }] }],
  });

  it("takes a header and a question right up to the cap", () => {
    expect(schema.safeParse(batch("h".repeat(HEADER_MAX), "q".repeat(QUESTION_MAX))).success).toBe(true);
  });

  /* The header AFK-104 was rejected on. Thirteen characters is an ordinary
     chip label, and the cap it hit was inherited from AskUserQuestion's
     documented 12 — which that tool never actually enforced. */
  it("takes the header that used to be refused", () => {
    expect(schema.safeParse(batch("Disabled look")).success).toBe(true);
  });

  it("names the overshoot when a header is too long", () => {
    const result = schema.safeParse(batch("h".repeat(HEADER_MAX + 3)));
    expect(result.success).toBe(false);
    expect(result.error!.issues[0].message).toBe(
      `a header is ${HEADER_MAX + 3} characters, max ${HEADER_MAX} — trim 3`,
    );
  });

  it("names the overshoot when a question is too long", () => {
    const result = schema.safeParse(batch("h", "q".repeat(QUESTION_MAX + 50)));
    expect(result.success).toBe(false);
    expect(result.error!.issues[0].message).toBe(
      `a question is ${QUESTION_MAX + 50} characters, max ${QUESTION_MAX} — trim 50`,
    );
  });
});


/* AFK-528, AFK-588, AFK-687: a stored batch returns at once, saying how to park or end. */
describe("a deferred batch", () => {
  const input: AskQuestionsInput = {
    questions: [
      { question: "One?", options: [{ label: "a", recommended: true }, { label: "b" }] },
      { question: "Two?", options: [{ label: "c", recommended: true }, { label: "d" }] },
    ],
  };

  it("names a pass's stored questions and what was dropped, and has it end its turn (AFK-687, AFK-1905)", () => {
    const out = JSON.parse(formatAskAnswers(input, { answers: [], deferred: ["One?"], dropped: ["Two?"] }, { parks: false }));
    expect(out).toMatchObject({ answers: [], deferred: ["One?"], dropped: ["Two?"] });
    expect(out.note).toMatch(/Inbox/);
    expect(out.note).not.toMatch(/sitting|slide/);
    expect(out.note).toMatch(/end your turn/);
    expect(out.note).not.toMatch(/wait_for/);
  });

  it("says a stored card waits in the Inbox without holding the session (AFK-588, AFK-687)", () => {
    const resolution = { answers: [], deferred: ["One?"] };
    for (const out of [JSON.parse(formatAskAnswers(input, resolution))]) {
      expect(out.note).toMatch(/the user's Inbox as a stored card rather than blocking this session/);
      expect(out.note).toMatch(/wait_for\(\{ sitting: true \}\)/);
      expect(out.note).not.toMatch(/sitting as question slides/);
    }
    const exploration = JSON.parse(formatAskAnswers(input, resolution, { parks: false }));
    expect(exploration.note).toMatch(/stored card/);
    expect(exploration.note).toMatch(/end your turn/);
    expect(exploration.note).not.toMatch(/wait_for/);
  });

  it("gives the ops manager's yes one note, sitting or not, naming an ask's wait (AFK-687)", () => {
    const resolution = {
      answers: [{ question: "One?", answer: "a", recommended: true, answeredBy: "SHOP-9", role: "ops manager", why: "covered" }],
    };
    const note = JSON.parse(formatAskAnswers(input, resolution)).note;
    expect(note).not.toMatch(/rest_until|marked `for_user`/);
    expect(note).toMatch(/Where its answer names an ask, a wall stands: wait_for that todo/);
    expect(note).not.toMatch(/sitting/);
  });

  it("has no interrupt any more (AFK-687): every Inbox item pushes", () => {
    expect(Object.keys(askQuestionsSchema)).not.toContain("interrupt");
  });
});

/* AFK-535: a question may carry a picture and a canvas link; the link must be one a card can follow. */
describe("a question's picture and canvas link", () => {
  const schema = z.object(askQuestionsSchema);
  const batch = (extra: Record<string, string>) => ({
    questions: [{ question: "Q", options: [{ label: "a" }, { label: "b" }], ...extra }],
  });

  it("takes an image path and an http(s) canvas link", () => {
    expect(schema.safeParse(batch({ image: "/tmp/shot.png", canvas_url: "https://claude.ai/design/p/1" })).success).toBe(true);
  });

  it("refuses a canvas link that is not http(s)", () => {
    expect(schema.safeParse(batch({ canvas_url: "javascript:alert(1)" })).success).toBe(false);
    expect(schema.safeParse(batch({ canvas_url: "not a url" })).success).toBe(false);
  });
});

/* AFK-566: a question that hands the user an act carries its wall, why and
   tried, and its route is the mark's. */
describe("hand", () => {
  const hand = { wall: "not_invited", why: "only a Stripe administrator can create a restricted key", tried: "no key held; no machine identity; https://docs.stripe.com/api/restricted_keys takes a secret key" };
  const ask = (q: Record<string, unknown>): AskQuestionsInput =>
    ({ questions: [{ question: "Create a Stripe test key?", options: [rec("Created"), opt("Not now")], ...q }] }) as never;

  it("is refused without each of wall, why and tried", () => {
    expect(() => validateAskQuestions(ask({ hand: { ...hand, wall: undefined } }))).toThrow(/needs the wall/);
    expect(() => validateAskQuestions(ask({ hand: { ...hand, wall: "a dashboard" } }))).toThrow(/needs the wall/);
    expect(() => validateAskQuestions(ask({ hand: { ...hand, why: undefined } }))).toThrow(/without why/);
    expect(() => validateAskQuestions(ask({ hand: { ...hand, tried: " " } }))).toThrow(/without tried/);
    expect(() => validateAskQuestions(ask({ hand }))).not.toThrow();
  });

  /* AFK-7278: No machine access is judged per act, whichever route carries it. */
  it("on wall not_invited, is refused without a link to the API reference page read for the act", () => {
    expect(() => validateAskQuestions(ask({ hand: { ...hand, tried: "no key held; Stripe has no API for it" } }))).toThrow(
      /question 1's hand on wall not_invited needs tried to link, as an http\(s\) URL, the platform's API reference page/,
    );
    expect(() => validateAskQuestions(ask({ hand: { ...hand, wall: "physical", tried: "nothing can carry a till" } }))).not.toThrow();
  });

  it("is refused beside for_user or another kind, and takes four options of its own", () => {
    expect(() => validateAskQuestions(ask({ hand, for_user: true }))).toThrow(/hand and for_user/);
    expect(() => validateAskQuestions(ask({ hand, kind: "product" }))).toThrow(/always kind ops/);
    expect(() => validateAskQuestions(ask({ hand, kind: "ops" }))).not.toThrow();
    expect(() => validateAskQuestions(ask({ hand, options: [rec("a"), opt("b"), opt("c"), opt("d")] }))).not.toThrow();
  });

  it("takes the schema's shape, with the fields loose so the refusal is the tool's", () => {
    const schema = z.object(askQuestionsSchema);
    expect(schema.safeParse(ask({ hand: { wall: "physical" } })).success).toBe(true);
  });

  it("is kind ops, with only its own options: no one-click sign-in reply (AFK-682)", () => {
    const once = handsAsOps(ask({ hand }));
    expect(once.questions[0].options.map((o: { label: string }) => o.label)).toEqual(["Created", "Not now"]);
    expect(once.questions[0].kind).toBe("ops");
    expect(handsAsOps(once)).toEqual(once);
    const plain = ask({});
    expect(handsAsOps(plain)).toBe(plain);
  });
});

/* An option is a button, so its text can't be selected: on 3 Nov 2026 the
   ops manager put three kubectl commands in a recommended option during
   incident AFK-4764, and Laurence couldn't copy them (AFK-4799). */
describe("ask_questions' description on what a person copies", () => {
  it("sends a command to the question as a code block, never to an option", () => {
    const description = askQuestionsTool(async () => "").description;
    expect(description).toContain(
      "A command or value the person must copy goes in the question as a fenced code block, or in your own text, and never in an option's label or description",
    );
    expect(description).toContain(`Where the question's ${QUESTION_MAX} characters can't hold it, place it with \`request_command\``);
  });
});

/* AFK-8175: the tech lead's question about a todo an exploration filed
   reached Laurence, and the exploration only heard it hours later. */
describe("ask_questions' description on a role's question about a todo an exploration filed", () => {
  it("says it goes to that exploration first, and to ask a filer in a call of its own", () => {
    const description = askQuestionsTool(async () => "").description;
    expect(description).toContain(
      "From a standing role, a question whose `subject` names a todo an exploration filed goes to that exploration first, as a Do's goes to its filer, unless it is marked ops while the ops manager is on, hands an act over, or names a document your role owns; what the exploration forwards goes on by its `kind`.",
    );
    expect(description).toContain("Put questions about a todo to its filer in a call of their own");
  });
});

/* AFK-10442: the voice warning on a question said not to reword the batch
   even at the hand-back before storing, where nothing has reached anyone and
   a changed batch is only checked once more, so chains were stored as written. */
describe("ask_questions' voice warning, before and after the batch is stored", () => {
  const chained = (question: string): AskQuestionsInput => ({ questions: [{ question, options: [rec("yes"), opt("no")] }] });
  const handBack = formatAskStoreCheck({ answers: [], storeCheck: { asks: [], stored: [], storedMore: 0, named: [], questions: ["Q"] } });
  const live = formatAskAnswers(chained("Q"), { answers: [{ question: "Q", answer: "yes", recommended: true }] });
  const ask = (answer: string) => askQuestionsTool(async () => answer) as unknown as { run(args: AskQuestionsInput): Promise<string> };

  it("says to reword a chain before sending the batch again at the hand-back", async () => {
    const answer = JSON.parse(await ask(handBack).run(chained("Is the cell's Zot's mirror up?")));
    expect(answer.notStoredYet).toEqual(["Q"]);
    expect(answer.voice.chains).toHaveLength(1);
    expect(answer.voice.rewrite).toContain("Nothing of this batch is stored yet, so reword each before you send the batch again");
    expect(answer.voice.rewrite).not.toContain("Don't reword");
  });

  it("says not to reword a live question, whose refill repeats it word for word", async () => {
    const answer = JSON.parse(await ask(live).run(chained("Is the cell's Zot's mirror up?")));
    expect(answer.voice.rewrite).toContain("Don't reword this batch: a refill repeats it word for word");
  });

  it("warns a reworded batch of a new chain, since its text is new, and the batch sent again unchanged of nothing", async () => {
    const tool = askQuestionsTool(async (input) => (input.questions[0].question.startsWith("Is") ? handBack : live)) as unknown as { run(args: AskQuestionsInput): Promise<string> };
    expect(JSON.parse(await tool.run(chained("Is the cell's Zot's mirror up?"))).voice.chains).toHaveLength(1);
    const reworded = JSON.parse(await tool.run(chained("Was the hub's cell's Zot reachable?")));
    expect(reworded.voice.chains).toHaveLength(1);
    expect(reworded.voice.rewrite).toContain("Don't reword this batch");
    expect(JSON.parse(await tool.run(chained("Was the hub's cell's Zot reachable?"))).voice).toBeUndefined();
  });

  it("gives the hand-back its own line for the word card and a backslash too", async () => {
    const answer = JSON.parse(await ask(handBack).run(chained('Did the card say \\"done\\"?')));
    expect(answer.voice.cardRewrite).toContain("Nothing of this batch is stored yet");
    expect(answer.voice.backslashRewrite).toContain("Nothing of this batch is stored yet");
  });
});
