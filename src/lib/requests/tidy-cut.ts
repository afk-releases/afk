import type { AnswerSource, MergedFrom, RequestEvents, RequestNamed } from "../domain/requests";
import { may, seesProduct, type Sight } from "../sight";

/**
 * What a tidy wrote, cut for one reader (AFK-14298), as `briefCut` cuts the
 * work a request unblocks (AFK-14302): a request named by its ref where the
 * reader opens its product, by its product's name alone to the team's
 * holder where the client doesn't keep its products apart, and otherwise
 * counted; a document named by its title where the reader opens it.
 */

/** Who reads, as a cut needs them: their sight, whether they hold the team, and whether the client keeps its products apart. */
export interface TidyReader {
  sight: Sight;
  holds: boolean;
  apart: boolean;
}

/** A request named, as this reader may see it; null where they may see nothing of it. */
export function namedFor(n: RequestNamed, r: TidyReader): RequestNamed | null {
  if (n.productId === undefined || seesProduct(r.sight, n.productId)) return { ref: n.ref, productName: n.productName };
  return r.holds && !r.apart ? { ref: null, productName: n.productName } : null;
}

/** The requests merged into one, as this reader may see them, and how many more they can't. */
export function mergedFor(m: MergedFrom, r: TidyReader): MergedFrom {
  const cut = m.named.map((n) => namedFor(n, r));
  return { named: cut.filter((n): n is RequestNamed => n !== null), hidden: m.hidden + cut.filter((n) => n === null).length };
}

/** Where an answer was found, as this reader may see it: a document's title where they open it, a request as `namedFor` names it. */
export function sourceFor(s: AnswerSource, r: TidyReader): AnswerSource {
  return s.kind === "doc" ? docFor(s, r) : requestSourceFor(s, r);
}

type DocSource = Extract<AnswerSource, { kind: "doc" }>;
type RequestSource = Extract<AnswerSource, { kind: "todo" }>;

/** A document, its id and title kept only where the reader opens it: at its product, or reading its client. */
function docFor(s: DocSource, r: TidyReader): DocSource {
  const opens = s.productId ? seesProduct(r.sight, s.productId) : s.clientId !== null && may(r.sight, "read", { kind: "client", id: s.clientId });
  return opens ? s : { ...s, docId: null, title: null };
}

/** A request, named as `namedFor` names it. */
function requestSourceFor(s: RequestSource, r: TidyReader): RequestSource {
  const named = s.productId ? namedFor({ ref: s.ref, productName: s.productName, productId: s.productId }, r) : null;
  return { ...s, todoId: named?.ref ? s.todoId : null, ref: named?.ref ?? null, productName: named?.productName ?? null };
}

/** A request's closing with the request it was merged into taken out: `mergedInto` names it, cut for the reader. */
export function closedFor<C extends { into?: unknown } | null>(closed: C): C {
  if (!closed?.into) return closed;
  const { into: _cut, ...rest } = closed;
  return rest as C;
}

/** A request's raises and answers with each answer's source cut for this reader. */
export function eventsFor(events: RequestEvents, r: TidyReader): RequestEvents {
  if (!events.answers.some((a) => a.source)) return events;
  return { ...events, answers: events.answers.map((a) => (a.source ? { ...a, source: sourceFor(a.source, r) } : a)) };
}

/** Where a tidy's order holds: made for the team's next conversation, until the end of that day (UTC). */
export function tidyHolds(tidyFor: string | undefined, nextConversationAt: string | null, now: Date): boolean {
  if (!tidyFor) return false;
  if (Date.parse(tidyFor) !== Date.parse(nextConversationAt ?? "")) return false;
  const end = new Date(tidyFor);
  end.setUTCHours(24, 0, 0, 0);
  return now.getTime() < end.getTime();
}
