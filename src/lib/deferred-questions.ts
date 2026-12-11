import { deferredBatch, listAllOpenDeferredQuestions, openDeferredQuestionsFor, openDeferredQuestionsOfSession, withdrawDeferredQuestion } from "./store/bound/deferred-questions";
import { recentDeliveriesOf } from "./store/bound/deliveries";
import { todoStatesByIds, todosByIds } from "./store/bound/products";
import { getSession, sessionsByIds } from "./store/bound/sessions";
import { isDraftCard } from "./loose-end-drafts";
import { type DeferredQuestion } from "./domain/cards";
import { type Actor } from "./domain/jobs";
import { ownerOfIds } from "./domain/activity";
import { canActOn } from "./owners";
import { keptRoleWorld } from "./roles";
import { type HarnessSession } from "./domain/sessions";
import { type Todo } from "./domain/todos";
import { type Delivery } from "./domain/declared-tools";
import { cardDeliveryTarget, cardsDelivery } from "./stored-card";

/**
 * A question put to a user who is not in the turn is stored (AFK-528,
 * AFK-588): written as a deferred question (`storeQuestions`), and the asker
 * parks or ends its turn. It is a stored card in the Inbox on every product,
 * whoever asked it: AFK-687 staged a pass's and a design role's on the
 * sitting's deck instead, and AFK-1905 retired that, so the passes', the
 * roles' and the product manager's reach the Inbox as everyone else's do.
 * The user answers with the card's own options; the answer goes back to
 * the asker (the Inbox, then the session manager), which is revived to
 * hear it.
 *
 * An exploration's, a pass's or a role's is keyed on its session (AFK-530),
 * since it has no todo, and answered back to it rather than to a Do.
 *
 * A question may carry a picture and a canvas link (AFK-535), which its card
 * shows.
 *
 * Store-only, so the session manager can store and the Inbox can answer
 * without reaching each other.
 */

/**
 * The stored questions drawn as cards (AFK-588), oldest first: open, opened
 * by their premise, and with somebody still waiting on them. One whose todo has closed, or
 * whose session is gone, is left out here and withdrawn by the park sweep
 * (`withdrawUnwaitedCards`), so a read never writes (AFK-721).
 *
 * Two reads however many questions are open: their sessions and their
 * todos, each in one statement.
 */
export async function storedCards(given?: DeferredQuestion[], known?: ReadonlyMap<string, Todo>): Promise<DeferredQuestion[]> {
  return (await sortCards(given, known)).cards;
}

/**
 * The open questions as cards, and the carded ones nobody is waiting on any
 * more. `known` holds todos the caller has read already, which it doesn't
 * read again; only a question with no todo needs its session (`waitedOn`).
 */
async function sortCards(
  given?: DeferredQuestion[],
  known?: ReadonlyMap<string, Todo>,
): Promise<{ cards: DeferredQuestion[]; unwaited: DeferredQuestion[] }> {
  const open = given ?? (await listAllOpenDeferredQuestions());
  if (open.length === 0) return { cards: [], unwaited: [] };
  const [sessions, read] = await Promise.all([
    sessionsByIds(open.flatMap((q) => (q.todoId === null ? [q.sessionId] : []))),
    todosByIds(open.flatMap((q) => (q.todoId && !known?.has(q.todoId) ? [q.todoId] : []))),
  ]);
  const todos = known ? new Map([...known, ...read]) : read;
  const cards: DeferredQuestion[] = [];
  const unwaited: DeferredQuestion[] = [];
  for (const q of open) {
    // Held behind its batch's open head (AFK-1581): neither a card nor
    // unwaited, since withdrawing the head withdraws it too.
    if (q.awaitsPremise) continue;
    (waitedOn(q, sessions, todos) ? cards : unwaited).push(q);
  }
  return { cards, unwaited };
}

/**
 * Whether somebody still waits on an open question: its session is there,
 * or its todo is open. A drafted loose end (AFK-1162) was handed off by a
 * Do that then closed, so its todo's close is the expected state, not a
 * sign that nobody waits on it: the user's Accept is what files the draft.
 */
function waitedOn(q: DeferredQuestion, sessions: { has(id: string): boolean }, todos: ReadonlyMap<string, { state: string }>): boolean {
  return isDraftCard(q) || (q.todoId === null ? sessions.has(q.sessionId) : todos.get(q.todoId)?.state === "open");
}

/**
 * Withdraw every carded question nobody is waiting on any more: its todo
 * closed, or its session gone. The park sweep's, each tick (AFK-721); a
 * read of the cards only leaves them out.
 */
export async function withdrawUnwaitedCards(): Promise<number> {
  const { unwaited } = await sortCards();
  for (const q of unwaited) {
    await withdrawDeferredQuestion(
      q.id,
      q.todoId === null ? "the session that asked it is gone" : "its todo closed before the user answered it",
    );
  }
  return unwaited.length;
}

/**
 * Withdraw every unanswered stored card whose delivery no longer waits on
 * its confirming call (AFK-4457): superseded by a later evaluation, a
 * prepare or a drift, refused, or taken on by another call. Its Accept would
 * run nothing, since `confirmDelivery` hands such a delivery back as it
 * stands. The park sweep's, each tick, as `withdrawUnwaitedCards` is.
 *
 * A card names no delivery, so it is read as the target holds read it
 * (`cardsDelivery`): it stands while any evaluated delivery of its target,
 * version and change set does, so an identical re-evaluation keeps it.
 * Otherwise its delivery is the newest such one evaluated by the time the
 * card was stored; a card matching none of its target's recent record stays,
 * since what the sweep can't read counts as wanted.
 *
 * A card standing for an evaluated delivery is withdrawn too where `stuck`
 * reads a line of its evidence unmet that no wait lifts, such as a chain
 * step put before its target since (AFK-6580): its confirm would be refused.
 * A line a wait lifts, such as a range review reading, leaves it standing,
 * since the confirm is held then, with the Accept unspent. An evidence read
 * that throws counts as wanted too.
 */
export async function withdrawSpentDeliveryCards(given?: DeferredQuestion[], stuck?: StuckEvidence): Promise<number> {
  // A delivery's card is always a product's: a client session stores none (AFK-8606).
  const open = (given ?? (await listAllOpenDeferredQuestions())).filter(
    (q): q is DeferredQuestion & { productId: string } => q.productId !== null && cardDeliveryTarget(q.card) !== null,
  );
  if (open.length === 0) return 0;
  const keyOf = (productId: string, target: string) => `${productId}/${target}`;
  const targets = new Map(open.map((q) => [keyOf(q.productId, cardDeliveryTarget(q.card)!), { productId: q.productId, target: cardDeliveryTarget(q.card)! }]));
  const records = new Map<string, Delivery[]>();
  for (const d of await recentDeliveriesOf([...targets.values()])) {
    const key = keyOf(d.productId, d.target);
    records.set(key, [...(records.get(key) ?? []), d]);
  }
  let withdrawn = 0;
  for (const q of open) {
    const record = records.get(keyOf(q.productId, cardDeliveryTarget(q.card)!)) ?? [];
    const standing = record.find((x) => x.state === "evaluated" && cardsDelivery(q.card, x));
    if (standing) {
      // Its evidence gone unmet on a line no wait lifts (AFK-6580): the confirm would refuse it, and spend the Accept.
      const lines = stuck ? await stuck(q.productId, standing).catch(() => []) : [];
      if (lines.length && (await withdrawDeferredQuestion(q.id, deliveryStuck(standing, lines)))) withdrawn++;
      continue;
    }
    const d = record.find((x) => x.createdAt <= q.createdAt && cardsDelivery(q.card, x));
    if (!d) continue;
    if (await withdrawDeferredQuestion(q.id, deliveryGone(d, record))) withdrawn++;
  }
  return withdrawn;
}

/**
 * A delivery's unmet lines that no wait lifts, read afresh (AFK-6580):
 * `unmetNow`'s `stuck`, handed in so this module needn't import the delivery
 * machinery. Empty where none is.
 */
export type StuckEvidence = (productId: string, delivery: Delivery) => Promise<string[]>;

/** Why a still-evaluated delivery's card was withdrawn (AFK-6580): the lines its confirm would be refused on. */
export function deliveryStuck(d: Delivery, lines: string[]): string {
  return `delivery ${d.id.slice(0, 8)} of ${d.target} at ${d.version.slice(0, 7)} would be refused: ${lines.join("; ")}, so an Accept would run nothing`;
}

/** Why a delivery's card was withdrawn (AFK-4457): what became of the delivery, and what replaced it. `record` is its target's, newest first. */
export function deliveryGone(d: Delivery, record: Delivery[]): string {
  const was = `delivery ${d.id.slice(0, 8)} of ${d.target} at ${d.version.slice(0, 7)}`;
  const why = d.judgement ? `: ${d.judgement}` : "";
  if (d.state === "superseded") {
    // Newest first, so the oldest one after it is what took its place.
    const next = record.filter((x) => x.createdAt > d.createdAt).at(-1);
    const by = next ? ` by delivery ${next.id.slice(0, 8)} at ${next.version.slice(0, 7)}` : "";
    return `${was} was superseded${by}${why}, so an Accept would run nothing`;
  }
  if (d.state === "running" || d.state === "delivered" || d.state === "failed") return `${was} was confirmed by another call and is ${d.state}, so an Accept would run nothing`;
  return `${was} is ${d.state}${why}, so an Accept would run nothing`;
}

/**
 * Session id → how many stored cards it has waiting (AFK-588), for
 * `needsYou`'s `asks`: every session that has any, ended or not.
 */
export async function storedCardCounts(): Promise<Map<string, number>> {
  return (await storedAsks()).asks;
}

/**
 * Session id → the person its oldest stored card naming anyone is for
 * (AFK-13950), from the cards `storedCards` gives: whom the session waits on
 * in its owner's place. A session whose cards name nobody isn't in it, and
 * nor is a card whose person no longer steers at its scope, which the Inbox
 * sends to its work's owner instead (`stillAsked` in `inbox-address.ts`).
 * `key` keys it by something else, such as a Do's todo.
 */
export async function askeesOf(cards: DeferredQuestion[], key: (q: DeferredQuestion) => string | null = (q) => q.sessionId): Promise<Map<string, Actor>> {
  const askees = new Map<string, Actor>();
  const named = cards.filter((q) => q.toPerson);
  if (named.length === 0) return askees;
  const world = await keptRoleWorld();
  for (const q of named) {
    const at = key(q);
    if (at === null || askees.has(at)) continue;
    if (canActOn(world, q.toPerson!.id, { kind: "steer", scope: ownerOfIds(q.productId, q.clientId) ?? { kind: "all" } })) askees.set(at, q.toPerson!);
  }
  return askees;
}

/** `storedCardCounts` and `askeesOf` from one read of the cards. */
export async function storedAsks(): Promise<{ asks: Map<string, number>; askees: Map<string, Actor> }> {
  const cards = await storedCards();
  const asks = new Map<string, number>();
  for (const q of cards) asks.set(q.sessionId, (asks.get(q.sessionId) ?? 0) + 1);
  return { asks, askees: await askeesOf(cards) };
}

/**
 * `storedCardCounts` for these sessions alone (AFK-8839), each of which the
 * caller knows is there, as a kept standing's session is: the open questions
 * of those sessions, and the states of the todos only those questions name,
 * counted by `cardCountsOf`'s rule. Explorations' list reads this, since it
 * counts only its explorations, where the whole Inbox's counts read the rows
 * of every session and todo with a card. `askees` are the same cards' people
 * (`askeesOf`).
 */
export async function storedCardCountsAmong(
  sessions: ReadonlySet<string>,
  given?: DeferredQuestion[],
): Promise<{ asks: Map<string, number>; askees: Map<string, Actor> }> {
  const open = (given ?? (await listAllOpenDeferredQuestions())).filter((q) => sessions.has(q.sessionId));
  const todos = await todoStatesByIds(open.flatMap((q) => (q.todoId ? [q.todoId] : [])));
  return { asks: cardCountsOf(open, sessions, todos), askees: await askeesOf(cardsOf(open, sessions, todos)) };
}

/**
 * `storedCardCounts` from the open questions, for a read holding the rows
 * and todos they name already (AFK-2177): right for each session among
 * `sessions`, and for the todos `todos` holds, which is what the Working
 * menu asks of it, the counts of its live sessions.
 */
export function cardCountsOf(
  open: DeferredQuestion[],
  sessions: { has(id: string): boolean },
  todos: ReadonlyMap<string, { state: string }>,
): Map<string, number> {
  const asks = new Map<string, number>();
  for (const q of cardsOf(open, sessions, todos)) asks.set(q.sessionId, (asks.get(q.sessionId) ?? 0) + 1);
  return asks;
}

/** The open questions `cardCountsOf` counts: opened by their premise, with somebody still waiting on them. */
function cardsOf(open: DeferredQuestion[], sessions: { has(id: string): boolean }, todos: ReadonlyMap<string, { state: string }>): DeferredQuestion[] {
  return open.filter((q) => !q.awaitsPremise && waitedOn(q, sessions, todos));
}

/**
 * The open questions one session's view draws as stored cards (AFK-588): a
 * Do's are its todo's, whichever of that todo's sessions asked them, since a
 * revive or a fresh Start is the same Do to the user; anyone else's are its
 * own. `storedCards` makes the cards of them.
 */
export async function openQuestionsOfView(session: HarnessSession): Promise<DeferredQuestion[]> {
  return session.altitude === "todo" && session.mode === "do"
    ? await openDeferredQuestionsFor(session.attachId)
    : (await openDeferredQuestionsOfSession(session.id)).filter((q) => q.todoId === null);
}

/** The stored cards one session's view draws, from its id alone. */
export async function storedCardsForSession(sessionId: string): Promise<DeferredQuestion[]> {
  const session = await getSession(sessionId);
  return session ? await storedCards(await openQuestionsOfView(session)) : [];
}

/** The option a question recommends, where it names one: the premise its batch's next question assumed. */
export function recommendedLabel(q: Pick<DeferredQuestion, "options">): string | null {
  return q.options.find((o) => o.recommended)?.label ?? null;
}

/**
 * Whether an answer went against its question's recommendation (AFK-761):
 * anything but that one option alone. A question that recommends nothing
 * premised nothing, so nothing goes against it.
 */
export function againstRecommendation(q: Pick<DeferredQuestion, "options" | "labels" | "typed">): boolean {
  const recommended = recommendedLabel(q);
  if (recommended === null || (q.labels === null && q.typed === null)) return false;
  return !!q.typed || q.labels?.length !== 1 || q.labels[0] !== recommended;
}

/** Why a dropped question was withdrawn (AFK-761), the reason the Inbox's settled row reads. */
export function droppedReason(recommended: string, labels: readonly string[], typed: string | null): string {
  return `it assumed ${recommended}, and you answered ${pickText(labels, typed)}`;
}

/**
 * Whether a question was dropped by an answer against its batch's
 * recommendation (AFK-761). Since AFK-1581 it was held behind that answer and
 * never open, so History neither lists nor counts it.
 */
export function droppedUnseen(q: Pick<DeferredQuestion, "answeredAt" | "withdrawnReason">): boolean {
  return !q.answeredAt && (q.withdrawnReason?.startsWith("it assumed ") ?? false);
}

/**
 * The questions these answers dropped (AFK-761): in each of their batches,
 * the ones withdrawn after an answer that went against its recommendation.
 * What the asker hears beside the answers, so it can ask again what still
 * matters.
 */
export async function droppedBy(answers: readonly DeferredQuestion[]): Promise<DeferredQuestion[]> {
  const batches = [...new Set(answers.flatMap((q) => (q.batchId ? [q.batchId] : [])))];
  const dropped: DeferredQuestion[] = [];
  for (const id of batches) {
    const batch = await deferredBatch(id);
    const turn = batch.find((q) => q.answeredAt && againstRecommendation(q));
    const recommended = turn ? recommendedLabel(turn) : null;
    if (!turn || recommended === null) continue;
    // Withdrawn by the drop, not by its asker or a sweep, which say otherwise.
    const reason = droppedReason(recommended, turn.labels ?? [], turn.typed);
    dropped.push(...batch.filter((q) => q.withdrawnAt && q.withdrawnReason === reason));
  }
  return dropped;
}

/** The words a pick reads as, on the slide and to the Do: the labels, then what was typed. */
export function pickText(labels: readonly string[], typed: string | null): string {
  return [...labels, ...(typed ? [`"${typed}"`] : [])].join(", ");
}
