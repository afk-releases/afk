import type { QuestionKind } from "./domain/sessions";
import type { AskQuestionSpec, OriginAnswerItem } from "./question-types";

/** What a `mine` answer reaches the Do as — adr/0035's own words for it. */
export const MINE_NOW = "mine now";

/**
 * How an origin's `answer_questions` settles what is out with it (AFK-1106),
 * as one plan, whichever engine writes it.
 *
 * There were two engines: `LiveSession.answerFromOrigin` applied the answers
 * to a live card, and `SessionManager.answerHeld` wrote them to the rows held
 * while the Do had parked (AFK-555). Each resolved names, checked labels and
 * decided what forwarded on its own, and they drifted: the held engine's
 * label refusal lost AFK-285's hint about `"Other"`, and nobody could see the
 * two forward behaviours side by side. So the decisions are made here, from
 * the questions and the items alone, and each engine is left as an adapter
 * that writes the plan and rechecks only what depends on state at write time
 * — a batch an earlier answer ended, a row settled under it.
 *
 * `mode` keeps the two forward behaviours exactly as they were. Live stops at
 * the first forward: what follows assumed a pick the user has yet to make, so
 * one forward sends on everything the origin passed over and everything it
 * marked, and answers nothing after it. Held settles item by item in any
 * order, each forward sending its own question on. Making them one is a
 * behaviour change, and not this module's to make.
 */
export type SettleMode = "live" | "held";

/** A question as the plan reads it: the spec a card was drawn from, or a held row's. */
export type SettleSpec = Pick<AskQuestionSpec, "question" | "header" | "options" | "for_user" | "loose_end">;

/** An answer the plan applies: the options picked, and the words typed, `mine now` included. */
export interface SettleApply {
  at: number;
  question: string;
  labels: string[];
  typed?: string;
  mine: boolean;
  why: string;
}

/**
 * A question the plan sends on to the user. Live, one forward carries them
 * all, under `forwardWhy`, and those the origin held in front of the one it
 * sent on and did not answer are `passedOver` (AFK-286), with no `at` of
 * their own. Held, each is an item's own.
 */
export interface SettleForward {
  at?: number;
  question: string;
  why?: string;
  passedOver?: true;
  /** The kind of the role whose call the origin said it is (AFK-13476), which gets the one look. */
  kind?: QuestionKind;
}

export interface SettleNotApplied {
  at: number;
  question: string;
  reason: string;
}

export interface SettlePlan {
  /** What each item resolved to, where it resolved (`resolveRoutedName`). */
  questions: (string | undefined)[];
  /** What each item is called in what the origin is told: what it resolved to, or what it sent. */
  named: string[];
  apply: SettleApply[];
  forward: SettleForward[];
  notApplied: SettleNotApplied[];
  /**
   * Live only: the item the plan stopped at, by forwarding or refusing it —
   * which the adapter rechecks, since an answer before it may have ended the
   * batch, and that reason wins over the plan's.
   */
  stoppedAt?: number;
  /** Live only: why the one forward sends its questions on — the first forward's. */
  forwardWhy?: string;
}

/**
 * What a `questions_routed` records of a batch: each question's text, and
 * its header beside it, null where it has none (AFK-7496), so an answer
 * while the asker is away can name a question by either.
 */
export function routedNames(questions: readonly Pick<AskQuestionSpec, "question" | "header">[]) {
  return { questions: questions.map((q) => q.question), headers: questions.map((q) => q.header ?? null) };
}

/** Live, before anything has applied: the questions are not the origin's at all. */
export const NOT_OUT = "not out with you: the user answered first, it was sent on, or it was never routed to you";
/** Live, after something applied: an answer before this one ended the batch. */
export const ENDED = "no longer out with you: an answer before it ended the batch";
/** Held: the row is not this origin's, or the call already settled it. */
export const NOT_HELD = "not held for you on this todo, or already settled in this call";

/**
 * Plan an origin's answers against the questions out with it, in `out`'s
 * order (live, the routed prefix of the queue; held, the rows). Throws, with
 * nothing applied, on a label no option carries (AFK-285) and on a question
 * only the user may answer; both read the same from either engine.
 */
export function planSettle(out: SettleSpec[], items: OriginAnswerItem[], mode: SettleMode): SettlePlan {
  const resolved = items.map((item) => resolveRoutedName(item.question, out));
  const questions = resolved.map((r) => r.question);
  const named = items.map((item, i) => questions[i] ?? item.question);
  checkLabels(out, items, questions, mode);
  checkKinds(out, items, questions);
  const plan: SettlePlan = { questions, named, apply: [], forward: [], notApplied: [] };
  const answer = (at: number, question: string): SettleApply => {
    const item = items[at];
    const typed = item.mine ? MINE_NOW : item.other;
    return { at, question, labels: originLabels(item), ...(typed ? { typed } : {}), mine: !!item.mine, why: item.why };
  };
  if (mode === "held") {
    const settled = new Set<string>();
    items.forEach((item, at) => {
      const question = questions[at];
      if (!question || settled.has(question)) {
        plan.notApplied.push({ at, question: named[at], reason: resolved[at].reason ?? NOT_HELD });
        return;
      }
      settled.add(question);
      if (item.forward) plan.forward.push({ at, question, ...(item.why ? { why: item.why } : {}), ...(item.kind ? { kind: item.kind } : {}) });
      else plan.apply.push(answer(at, question));
    });
    return plan;
  }
  // Live: the answers apply to the head of the queue as presses would, so the
  // plan walks `out` as the head will move.
  // The reason belongs to the item it is about (AFK-285): the items behind
  // it are only behind it.
  const stop = (from: number, reason: string) => {
    plan.stoppedAt = from;
    plan.notApplied.push(...behind(from, reason, named));
  };
  let head = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const question = questions[i];
    const at = question === undefined ? -1 : out.findIndex((q) => q.question === question);
    if (question === undefined || at < head) {
      stop(i, resolved[i].reason ?? (head > 0 ? ENDED : NOT_OUT));
      return plan;
    }
    if (item.forward) {
      // Only what the origin itself sent on stays with the user; the rest
      // comes back to it when a refill carries it (AFK-229).
      const rest = items.slice(i);
      const sentOn = rest.flatMap((r, j) => (r.forward ? [{ question: named[i + j], why: r.why, ...(r.kind ? { kind: r.kind } : {}) }] : []));
      // Those it had in front of the one it sent on and passed over stay
      // with the user too, and the head says why it is theirs (AFK-286).
      const passedOver = out
        .slice(head, at)
        .filter((q) => !sentOn.some((s) => s.question === q.question))
        .map((q) => ({ question: q.question, passedOver: true as const }));
      plan.stoppedAt = i;
      plan.forwardWhy = item.why;
      plan.forward.push(...passedOver, ...sentOn);
      rest.forEach((r, j) => {
        if (!r.forward) {
          plan.notApplied.push({
            at: i + j,
            question: named[i + j],
            reason: "past a forward: it comes back to you once the user has answered what you forwarded",
          });
        }
      });
      return plan;
    }
    if (at !== head) {
      stop(i, notOnOffer(out[head]));
      return plan;
    }
    plan.apply.push(answer(i, question));
    head++;
  }
  return plan;
}

/** The refusal for an answer out of order, naming the question on offer. */
export function notOnOffer(head: Pick<AskQuestionSpec, "question" | "header"> | undefined): string {
  return `not the question on offer: answer in the order given, from ${head ? questionName(head) : "nothing"}`;
}

/** An item that did not apply, and every item behind it, each with a reason of its own. */
export function behind(from: number, reason: string, named: string[]): SettleNotApplied[] {
  return named.slice(from).map((question, j) => ({
    at: from + j,
    question,
    reason: j === 0 ? reason : `behind an item that did not apply: ${JSON.stringify(named[from])}`,
  }));
}

/**
 * Every label the call could apply, checked before any of it does (AFK-285).
 *
 * It used to be checked inside the loop, one item at a time, and a bad label
 * skipped that item and broke — sweeping every item behind it into
 * `notApplied` and leaving the questions to reach the user by the backstop,
 * indistinguishable from a deliberate forward. That cannot be repaired in
 * place: `answerGrill` resolves the Do's parked call on the *first* answer
 * that applies, so by the time the loop meets a bad label further down, the
 * Do has already resumed on half a batch. So a bad label fails the whole
 * call with nothing applied, leaving the batch out with the origin to send
 * again.
 *
 * Items that could never apply are not checked. One whose name did not
 * resolve has no spec to check against, and its name may have gone stale on
 * a race the origin could not have known about. A forward applies nothing;
 * live, nor does anything from the first forward on.
 *
 * Nor may an origin answer what only the user may (AFK-178): a `for_user`
 * question. Routing never
 * puts one out with an origin, so this refuses what should not arrive — and
 * keeps refusing should routing ever change.
 */
function checkLabels(out: SettleSpec[], items: OriginAnswerItem[], questions: (string | undefined)[], mode: SettleMode) {
  for (let i = 0; i < items.length; i++) {
    if (items[i].forward) {
      if (mode === "live") return;
      continue;
    }
    const spec = out.find((q) => q.question === questions[i]);
    if (!spec) continue;
    if (spec.for_user) {
      throw new Error(
        `${questionName(spec)}: only the user may answer it, so forward it rather than answer it. ${NOTHING_APPLIED}`,
      );
    }
    const unknown = originLabels(items[i]).filter((l) => !spec.options.some((o) => o.label === l));
    if (unknown.length === 0) continue;
    const other = unknown.includes("Other")
      ? " — \"Other\" is the card's button for typed words, not an option, so put the words in `other` and leave it out of `labels`"
      : "";
    throw new Error(
      `${questionName(spec)}: no option labelled ${unknown
        .map((l) => JSON.stringify(l))
        .join(", ")}${other}. Give labels verbatim, or your own words in \`other\`. ${NOTHING_APPLIED}`,
    );
  }
}

/**
 * A forward's `kind` names whose call a work question is (AFK-13476). A loose
 * end is the origin's own to weigh, and the product manager's after it, so
 * naming a role on one is refused, with nothing applied.
 */
function checkKinds(out: SettleSpec[], items: OriginAnswerItem[], questions: (string | undefined)[]) {
  items.forEach((item, i) => {
    if (!item.kind) return;
    const spec = out.find((q) => q.question === questions[i]);
    if (spec?.loose_end) {
      throw new Error(`${questionName(spec)} is a loose end, which names no role: leave \`kind\` off it. ${NOTHING_APPLIED}`);
    }
  });
}

/** How a refused call ends, from either engine. */
export const NOTHING_APPLIED =
  "Nothing in this call was applied — every question is still out with you, so send the whole batch again.";

/** A routed question as a refusal names it: its chip, then its text (AFK-271). */
export function questionName(q: Pick<AskQuestionSpec, "question" | "header">): string {
  const text = JSON.stringify(q.question);
  return q.header ? `${JSON.stringify(q.header)} (${text})` : text;
}

/**
 * The options an origin's item picks, with the extension's `"Other"` marker
 * taken out of them (AFK-285).
 *
 * `"Other"` is not one of a question's options and never appears among them:
 * `answerGrill` appends it itself when there is typed text, `answerText`
 * filters it back out, and the pick a card sends has it excluded. So it is a
 * real label everywhere an origin *reads* the protocol, and origins kept
 * naming it in `labels` beside the words in `other` — where it says exactly
 * what `other` already says, and costs nothing to accept.
 *
 * Only when `other` carries the words. Named without them it is a label that
 * means nothing, and it is left in to be refused: stripping it there would
 * leave an empty answer recorded as the origin's, with a `why`, on the Do's
 * transcript.
 */
export function originLabels(item: OriginAnswerItem): string[] {
  const labels = item.labels ?? [];
  return item.other ? labels.filter((l) => l !== "Other") : labels;
}

/**
 * What one of an origin's answers names, against the questions out with it
 * (AFK-271).
 *
 * The match was the question's full text, verbatim, and the message an origin
 * reads carries a short `header` beside that long text. So an origin naming
 * the chip — "Ambient", "Grace" — had every item turned away as not out with
 * it, believed the reason, and ended its turn; the backstop then forwarded the
 * batch to the user as if it had stalled. Three sessions did it before anyone
 * noticed, because the reason it got named none of what had happened.
 *
 * Text first, since it is the key everything downstream joins on, then the
 * text with its spacing set aside (AFK-331), then the header folded and trimmed: what the origin read was a chip on a card, not a
 * key, and a batch is four questions at most, so folding case costs nothing
 * that the ambiguity refusal does not already cover. A header shared only by
 * copies of one text names that text (AFK-13163); shared by different texts,
 * it is refused as ambiguous. A resolution that fails
 * carries the reason it failed, which is the only place that knows what was
 * out; nothing out at all resolves to nothing at all, and the caller's own
 * reason — the one that describes exactly that — stands.
 */
export function resolveRoutedName(
  name: string,
  out: Pick<AskQuestionSpec, "question" | "header">[],
): { question?: string; reason?: string } {
  const byText = out.find((q) => q.question === name);
  if (byText) return { question: byText.question };
  // Spacing second (AFK-331): a question quoting a mock-up carried two em
  // spaces, rendered as plain ones, and an origin retyping it could never
  // send them back — twice refused with its own text echoed as the one out.
  const bySpacing = out.filter((q) => collapse(q.question) === collapse(name));
  if (bySpacing.length === 1) return { question: bySpacing[0].question };
  if (bySpacing.length > 1) {
    return {
      reason: `${bySpacing.length} questions out with you differ only in their spacing: name the one you mean by its header, or its text with the spacing exact`,
    };
  }
  const fold = (text: string) => collapse(text).toLowerCase();
  const byHeader = out.filter((q) => q.header && fold(q.header) === fold(name));
  // Copies of one question, as a Do that lost its runner held twice
  // (AFK-13163), are one question by their header too.
  if (byHeader.length > 0 && byHeader.every((q) => q.question === byHeader[0].question)) return { question: byHeader[0].question };
  if (byHeader.length > 1) {
    return {
      reason: `${byHeader.length} questions out with you are headed ${JSON.stringify(byHeader[0].header)}: name the one you mean by its text, ${byHeader.map((q) => JSON.stringify(q.question)).join(" or ")}`,
    };
  }
  if (out.length === 0) return {};
  return {
    reason: `no routed question reads ${JSON.stringify(name)}: name a question by its text or its header, verbatim — out with you: ${out.map(questionName).join("; ")}${firstDifference(name, out)}`,
  };
}

/** Every run of whitespace as one space, trimmed — what can be read off a card. */
function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function codePoint(c: string): string {
  return `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")} ${JSON.stringify(c)}`;
}

/**
 * Where a name that nearly matched stops matching (AFK-331). The refusal
 * prints both texts, and a difference an origin cannot see — a curly quote for
 * a straight one — prints them identical; so name the first character that
 * differs, as code points, against the question it shares most of its opening
 * and ending with. Spacing is already set aside by the match, so it is set
 * aside here too. Nothing is said unless those cover half of what was sent: a
 * name that is not an attempt at any question has no difference to name.
 */
function firstDifference(name: string, out: Pick<AskQuestionSpec, "question">[]): string {
  const sent = Array.from(collapse(name));
  let best = { shared: 0, common: 0, reads: [] as string[], question: "" };
  for (const q of out) {
    const reads = Array.from(collapse(q.question));
    const most = Math.min(sent.length, reads.length);
    let common = 0;
    while (common < most && sent[common] === reads[common]) common++;
    let ending = 0;
    while (
      ending < most - common &&
      sent[sent.length - 1 - ending] === reads[reads.length - 1 - ending]
    ) {
      ending++;
    }
    if (common + ending > best.shared) {
      best = { shared: common + ending, common, reads, question: q.question };
    }
  }
  if (best.shared === 0 || best.shared * 2 < sent.length) return "";
  const { common, reads } = best;
  const after = sent.slice(Math.max(0, common - 24), common).join("");
  const what =
    common === sent.length
      ? `it goes on, and yours stops`
      : common === reads.length
        ? `it stops, and yours goes on with ${codePoint(sent[common])}`
        : `you sent ${codePoint(sent[common])}, it reads ${codePoint(reads[common])}`;
  const opening = reads.length > 40 ? `${reads.slice(0, 40).join("")}…` : reads.join("");
  return ` — the nearest, ${JSON.stringify(opening)}, differs after ${JSON.stringify(after)}: ${what}`;
}
