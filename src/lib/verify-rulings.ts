import { answerEventsOf } from "./store/bound/sessions";
import type { RulingAsk, SessionEvent, VerifyFinding, VerifyRuling } from "./domain/chrome-status";
import type { Actor } from "./domain/jobs";
import { owedRulings, standing, type RoundLike } from "./verify-rounds";

/**
 * What a ruling binds a Verify to (AFK-2104), resolved from the store and
 * never taken as the asker's words. A ruling binds the next round, and only
 * a pass opens `land`, so this decides what may pass a change.
 *
 * - **A ruling names a question, not an answer.** The asker hands over the
 *   finding and the question it put through ask_questions on it, verbatim;
 *   the answer and who gave it are read from the answer's event on the
 *   asker's own sessions: a person's card, a role's or the origin's answer,
 *   a stored card's, or a person's override of one. A forward is no answer,
 *   and where a question has several answers, the latest rules.
 * - **The question names the finding,** by its id as a whole token, so F1
 *   never stands for F12, and it was answered after the first send-back
 *   since the last pass that raised that id: a Verify may number afresh
 *   after a pass.
 * - **A change's ruling needs the finding argued twice** (Verification
 *   standard 1.3), or the cap to owe one on it: a finding sent back three
 *   times, or every finding still standing past the backstop (AFK-1754).
 * - **A plan's ruling needs a person's answer.** A plan has no dispute
 *   step, and the user rules there, in the exploration's own conversation.
 */

/** One answer an event records: to which question, in what words, and by whom. */
export interface RecordedAnswer {
  question: string;
  answer: string;
  by: string;
  /** Whether a person gave it, rather than a role or the origin. */
  person: boolean;
  why?: string;
  sessionId: string;
  seq: number;
  at: string;
}

/** Whose answers a ruling may name: every Do session on a todo, or one exploration. */
export type Asker = { todoId: string } | { sessionId: string };

/** Whitespace collapsed, so a question re-sent with its lines rewrapped still matches. */
export function sameQuestion(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  return norm(a) === norm(b);
}

/** Whether a question's text names a finding by its id, as a whole token. */
export function namesFinding(text: string, id: string): boolean {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`).test(text);
}

const joined = (labels: unknown, typed: unknown): string =>
  [...(Array.isArray(labels) ? labels.filter((l): l is string => typeof l === "string" && l !== "Other") : []), ...(typeof typed === "string" && typed.trim() ? [typed.trim()] : [])].join(", ");

const personOf = (a: unknown): string => {
  const name = (a as Actor | undefined)?.name;
  return typeof name === "string" && name ? name : "the user";
};

/** The answers a run of answer events records, oldest first. */
export function answersOf(events: readonly SessionEvent[]): RecordedAnswer[] {
  const out: RecordedAnswer[] = [];
  for (const e of events) {
    const p = (e.payload ?? {}) as Record<string, unknown>;
    const at = { sessionId: e.sessionId, seq: e.seq, at: e.createdAt };
    switch (e.type) {
      case "question_answered":
        if (typeof p.question === "string") out.push({ question: p.question, answer: joined(p.labels, p.typed), by: personOf(p.by), person: true, ...at });
        break;
      case "origin_answered": {
        const q = (p.question as { question?: unknown } | undefined)?.question;
        if (typeof q !== "string" || typeof p.answer !== "string") break;
        const origin = typeof p.origin === "string" ? p.origin : "the session that drew this todo";
        const by = typeof p.role === "string" ? `the ${p.role} (${origin})` : origin;
        out.push({ question: q, answer: p.answer, by, person: false, ...(typeof p.why === "string" && p.why ? { why: p.why } : {}), ...at });
        break;
      }
      case "held_answered":
      case "sitting_answered": {
        const held = e.type === "held_answered";
        for (const a of Array.isArray(p.answers) ? (p.answers as Record<string, unknown>[]) : []) {
          if (typeof a.question !== "string" || a.forwarded) continue;
          const by = held ? (typeof p.role === "string" ? p.role : "the session that drew this todo") : personOf(a.by);
          out.push({ question: a.question, answer: joined(a.labels, a.typed), by, person: !held, ...(typeof a.why === "string" && a.why ? { why: a.why } : {}), ...at });
        }
        break;
      }
      case "answer_overridden":
        if (typeof p.question === "string" && typeof p.answer === "string") out.push({ question: p.question, answer: p.answer, by: personOf(p.byPerson), person: true, ...at });
        break;
    }
  }
  return out.filter((a) => a.answer);
}

/** A round as rulings read it: the round rules' fields, and when it ended. */
export type RulingRound = RoundLike & { endedAt: string | null };

/**
 * When the finding `id` was first raised since the last pass: the end of the
 * first send-back after it carrying that id. Null where none did.
 */
export function raisedAt(rounds: readonly RulingRound[], id: string): string | null {
  const lastPass = rounds.reduce((at, r, i) => (r.state === "passed" ? i : at), -1);
  const first = rounds.slice(lastPass + 1).find((r) => r.state === "sent_back" && r.findings.some((f) => f.id === id));
  return first?.endedAt ?? null;
}

/**
 * The rulings these asks come to, given every round so far and the answers
 * recorded since the earliest of them: each resolved to its answer, or the
 * reason one can't be, naming what to do instead.
 */
export function resolveRulings(
  asks: readonly RulingAsk[],
  rounds: readonly RulingRound[],
  answers: readonly RecordedAnswer[],
  rule: { kind: "change" | "plan" },
): VerifyRuling[] | string {
  const still: VerifyFinding[] = standing(rounds);
  const owed = owedRulings(rounds);
  const out: VerifyRuling[] = [];
  for (const ask of asks) {
    const { finding } = ask;
    if (!ask.question) {
      return `a ruling on ${finding} names no question: a ruling is no longer your words. Pass { finding: "${finding}", question } with the question exactly as you put it through ask_questions, and the platform reads its answer, and who gave it, from what was recorded.`;
    }
    if (rule.kind === "change" && !owed.some((f) => f.id === finding) && !still.find((f) => f.id === finding)?.arguedTwice) {
      return `${finding} hasn't been argued twice: a ruling binds a Verify only on a finding you disputed that the next round raised again, one sent back three times under its id, or any finding still standing past the backstop. Fix it, or dispute it on your next wait_for.`;
    }
    if (!namesFinding(ask.question, finding)) {
      return `the question you named for ${finding} doesn't name ${finding}: a ruling's question says which finding it is about, by its id. Ask it again naming ${finding}, and pass that question.`;
    }
    const since = raisedAt(rounds, finding);
    const after = answers.filter((a) => since === null || Date.parse(a.at) >= Date.parse(since));
    const onIt = after.filter((a) => namesFinding(a.question, finding));
    const matched = onIt.filter((a) => sameQuestion(a.question, ask.question!));
    const answer = matched.at(-1);
    if (!answer) {
      const listed = onIt.length
        ? ` The answered questions naming ${finding} since that round, verbatim: ${JSON.stringify([...new Set(onIt.map((a) => a.question))])}.`
        : ` None naming ${finding} has been answered since that round.`;
      return `no answer is recorded to that question on ${finding} since the round that raised it: ask it with ask_questions (kind as the finding names it), then pass the question exactly as you asked it.${listed}`;
    }
    if (rule.kind === "plan" && !answer.person) {
      return `${finding}'s answer came from ${answer.by}, not a person: a plan's ruling is the user's. Put it to the user in this conversation, then pass that question.`;
    }
    out.push({
      finding,
      ruling: answer.answer,
      by: answer.by,
      question: answer.question,
      ...(answer.why ? { why: answer.why } : {}),
      answer: { sessionId: answer.sessionId, seq: answer.seq, at: answer.at },
      person: answer.person,
    });
  }
  return out;
}

/** `resolveRulings` over the answers recorded on the asker's own sessions. */
export async function rulingsFromStore(
  asker: Asker,
  asks: readonly RulingAsk[],
  rounds: readonly RulingRound[],
  rule: { kind: "change" | "plan" },
): Promise<VerifyRuling[] | string> {
  if (asks.length === 0) return [];
  const since = rounds.map((r) => r.endedAt).filter((t): t is string => !!t).sort()[0];
  const answers = since ? answersOf(await answerEventsOf(asker, since)) : [];
  return resolveRulings(asks, rounds, answers, rule);
}
