import { describe, expect, it } from "vitest";
import { createProduct } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { createVerification, verificationsOf } from "@/lib/store/bound/verifications";
import { type SessionEvent, type VerifyFinding } from "./domain/chrome-status";
import { BY_HUMAN } from "./domain/todos";
import { answersOf, namesFinding, raisedAt, resolveRulings, rulingsFromStore, sameQuestion, type RulingRound } from "./verify-rulings";

/* AFK-2104: a ruling binds a Verify only as the recorded answer to the question its asker named. */

const ev = (seq: number, type: string, payload: unknown, at = `2026-10-23T10:00:${String(seq).padStart(2, "0")}.000Z`): SessionEvent => ({ seq, sessionId: "do", type, payload, createdAt: at });
const finding = (id: string, arguedTwice = false): VerifyFinding =>
  ({ id, kind: "verification", severity: "major", rule: "r", where: "w", why: "y", fix: "f", ...(arguedTwice ? { arguedTwice } : {}) }) as VerifyFinding;
const round = (n: number, state: string, findings: VerifyFinding[], endedAt: string): RulingRound => ({ round: n, state, findings, endedAt });

describe("answersOf", () => {
  it("reads each kind of answer event, with who gave it, and skips a forward", () => {
    const answers = answersOf([
      ev(1, "question_answered", { question: "F1 live?", labels: ["Yes", "Other"], typed: "and more", by: { id: "p", name: "Laurence" } }),
      ev(2, "origin_answered", { origin: "AFK-7", originSessionId: "o", role: "tech lead", question: { question: "F2 role?" }, answer: "No", why: "because" }),
      ev(3, "origin_answered", { origin: "AFK-7", originSessionId: "o", question: { question: "F3 origin?" }, answer: "Maybe" }),
      ev(4, "held_answered", { role: "ops manager", answers: [{ question: "F4 held?", labels: ["Go"] }, { question: "F5 forwarded?", forwarded: true }] }),
      ev(5, "sitting_answered", { answers: [{ question: "F6 stored?", labels: ["Keep"] }] }),
      ev(6, "answer_overridden", { origin: "AFK-7", originSessionId: "o", question: "F3 origin?", answer: "Never", byPerson: { id: "p", name: "Laurence" } }),
    ]);
    expect(answers.map(({ question, answer, by, person }) => ({ question, answer, by, person }))).toEqual([
      { question: "F1 live?", answer: "Yes, and more", by: "Laurence", person: true },
      { question: "F2 role?", answer: "No", by: "the tech lead (AFK-7)", person: false },
      { question: "F3 origin?", answer: "Maybe", by: "AFK-7", person: false },
      { question: "F4 held?", answer: "Go", by: "ops manager", person: false },
      { question: "F6 stored?", answer: "Keep", by: "the user", person: true },
      { question: "F3 origin?", answer: "Never", by: "Laurence", person: true },
    ]);
    expect(answers[1].why).toBe("because");
  });
});

describe("matching a question to its finding", () => {
  it("names a finding as a whole token, and compares questions with whitespace collapsed", () => {
    expect(namesFinding("about F1, the test", "F1")).toBe(true);
    expect(namesFinding("about F12", "F1")).toBe(false);
    expect(namesFinding("xF1", "F1")).toBe(false);
    expect(sameQuestion(" a\n b  c ", "a b c")).toBe(true);
  });

  it("counts from the first send-back raising the id since the last pass", () => {
    const rounds = [
      round(1, "sent_back", [finding("F1")], "2026-10-23T09:00:00.000Z"),
      round(2, "passed", [], "2026-10-23T09:10:00.000Z"),
      round(3, "sent_back", [finding("F2")], "2026-10-23T09:20:00.000Z"),
      round(4, "sent_back", [finding("F1")], "2026-10-23T09:30:00.000Z"),
    ];
    expect(raisedAt(rounds, "F1")).toBe("2026-10-23T09:30:00.000Z");
    expect(raisedAt(rounds, "F2")).toBe("2026-10-23T09:20:00.000Z");
  });
});

describe("resolveRulings", () => {
  const argued = [round(1, "sent_back", [finding("F1")], "2026-10-23T10:00:00.000Z"), round(2, "sent_back", [finding("F1", true), finding("F2")], "2026-10-23T10:00:05.000Z")];

  it("binds the latest answer to the named question, and refuses one answered before the finding was raised", () => {
    const answers = answersOf([
      ev(1, "question_answered", { question: "F1 early?", labels: ["Yes"] }, "2026-10-23T09:59:00.000Z"),
      ev(7, "origin_answered", { origin: "AFK-7", question: { question: "F1 enough?" }, answer: "No" }),
      ev(8, "answer_overridden", { question: "F1 enough?", answer: "Yes", byPerson: { id: "p", name: "Laurence" } }),
    ]);
    expect(resolveRulings([{ finding: "F1", question: "F1 enough?" }], argued, answers, { kind: "change" })).toMatchObject([{ finding: "F1", ruling: "Yes", by: "Laurence" }]);
    expect(resolveRulings([{ finding: "F1", question: "F1 early?" }], argued, answers, { kind: "change" })).toMatch(/no answer is recorded/);
  });

  it("refuses a change's ruling on a finding not argued twice, until it is sent back three times (AFK-1754)", () => {
    const answers = answersOf([ev(9, "question_answered", { question: "F2 fine?", labels: ["Yes"] })]);
    expect(resolveRulings([{ finding: "F2", question: "F2 fine?" }], argued, answers, { kind: "change" })).toMatch(/F2 hasn't been argued twice/);
    const twice = [...argued, round(3, "sent_back", [finding("F2")], "2026-10-23T10:00:06.000Z")];
    expect(resolveRulings([{ finding: "F2", question: "F2 fine?" }], twice, answers, { kind: "change" })).toMatch(/F2 hasn't been argued twice/);
    const capped = [...twice, round(4, "sent_back", [finding("F2")], "2026-10-23T10:00:07.000Z")];
    expect(resolveRulings([{ finding: "F2", question: "F2 fine?" }], capped, answers, { kind: "change" })).toMatchObject([{ finding: "F2", ruling: "Yes" }]);
  });

  it("takes a plan's ruling only from a person", () => {
    const plan = [round(1, "sent_back", [finding("F1")], "2026-10-23T10:00:00.000Z")];
    const answers = answersOf([ev(9, "origin_answered", { origin: "AFK-7", question: { question: "F1?" }, answer: "Yes" })]);
    expect(resolveRulings([{ finding: "F1", question: "F1?" }], plan, answers, { kind: "plan" })).toMatch(/not a person/);
  });
});

describe("the store", () => {
  it("reads answers on every Do session on the todo, and still reads a ruling row written before AFK-2104", async () => {
    const product = await createProduct(`Rulings ${Math.random()}`);
    const todo = await createTodo(product.id, "a change", BY_HUMAN);
    const first = await createSession("todo", todo.id, "Do", "do");
    const second = await createSession("todo", todo.id, "Do again", "do");
    const old = { finding: "F1", ruling: "out of scope", by: "Laurence" };
    await createVerification({
      productId: product.id,
      todoId: todo.id,
      doSessionId: first.id,
      repoName: "afk",
      branch: "b",
      headSha: "a".repeat(40),
      patchId: "p".repeat(40),
      messagesId: "m".repeat(64),
      round: 1,
      proof: "p",
      disputes: [],
      rulings: [old],
    });
    expect((await verificationsOf(todo.id))[0].rulings).toEqual([old]);

    await appendSessionEvent(first.id, "question_answered", { question: "F1 on the first?", labels: ["Yes"] });
    const rounds = [round(1, "sent_back", [finding("F1", true)], "2000-01-01T00:00:00.000Z")];
    const r = await rulingsFromStore({ todoId: todo.id }, [{ finding: "F1", question: "F1 on the first?" }], rounds, { kind: "change" });
    expect(r).toMatchObject([{ finding: "F1", ruling: "Yes", answer: { sessionId: first.id } }]);
    expect(second.id).not.toBe(first.id);
  });
});
