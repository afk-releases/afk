import type { Delivery } from "../domain/declared-tools";
import type { DeferredQuestion } from "../domain/cards";
import type { Product } from "../domain/products";
import { CARD_ANSWERS } from "../domain/cards";
import { cardsDelivery, type CardVerdict, type HeldAccept } from "../stored-card";
import { log } from "../log";
import { ACCEPT_REUSE_MS } from "./gate";
import { leaveToSession, setCallUnderWay } from "../afk-call-answers";
import type { OpsWorld } from "../ops-wakes";

/**
 * afk making an accepted Delivery item's own call (AFK-11137, on the
 * Security standard's *Card answers* as AFK-11702 amends it). A session's
 * turn that a person was not in stores its confirming call as a Delivery in
 * their Inbox; their Accept used to wait for that session to wake and make
 * the identical call. Each promotion tick afk makes it instead, once the
 * evaluation's evidence reads met: the item's own delivery, change set and
 * `what`, judged in full as the session that stored it (its id and job), so
 * the gate reads that job's `deliver:` line, the kill switch and the
 * same-asker holds as the session's own call would. The Accept is taken
 * through `holdAccept` and spent only as the delivery goes running, so a
 * session's call meanwhile finds it held, and one after finds the delivery
 * as it stands.
 *
 * afk makes no call where the limit's terms don't hold: the Accept is a
 * fixture identity's (Proof session's) rather than a person's, it is 7 days
 * old or more, something was delivered to the target since the evaluation,
 * or the target's `deliver:` line reads otherwise than when the item was
 * stored. Where the call's turn draws an item that differs from the one
 * accepted, anything new it raised, the Accept is put back untouched for
 * the session's own call, which puts the new one to the person. The card's
 * answer marks that item left as the turn reaches it, however long the call
 * outlasts its wait (AFK-11871), so this process tries it no more; a restart
 * or a new leader starts with none left, and its first tick calls such an
 * item once more. Nor does afk call where
 * the turn would put the change set to nobody, or ask a role's verdict
 * first: that call is the session's own.
 */

/** What afk did with one accepted item this tick. */
export interface ItemAct {
  itemId: string;
  deliveryId: string;
  target: string;
  /** `going`: confirmed, running or delivered; `left`: afk made no call, or put the Accept back; `held`/`refused`/`failed`/`drifted`: as the confirming call came back. */
  state: "going" | "left" | "held" | "refused" | "failed" | "drifted";
  why: string;
}

export interface ItemWorld {
  /** The product's evaluations waiting on a confirming call, whoever asked. */
  evaluated: (productId: string) => Promise<Delivery[]>;
  /** The Delivery items standing on a target (`standingDeliveryItems`): unanswered, or accepted and not yet spent. */
  items: (productId: string, target: string) => Promise<DeferredQuestion[]>;
  /** Whether its Accept is a fixture identity's rather than a person's: pressed by a session's proof steps, or answered as Proof session (AFK-9601). */
  fixtureAnswer: (q: DeferredQuestion) => Promise<boolean>;
  /** The stored session's job; null where the session is gone. */
  jobOf: (sessionId: string) => Promise<string | null>;
  /** The target's `deliver:` line as the accepted Ops policy reads it now, or as it read at `at`; null where none. */
  line: (product: Product, target: string, at?: string) => Promise<string | null>;
  /** Whether something was delivered to the target from an evaluation made at or after `since`. */
  deliveredSince: (productId: string, target: string, since: string) => Promise<boolean>;
  /** A confirming call on it already under way in this process. */
  underWay: (deliveryId: string) => boolean;
  /** Why its evidence is unmet now, or null where every line is met (`evidenceNow`). */
  evidenceNow: (product: Product, d: Delivery) => Promise<string | null>;
  /** Whether the call's turn, judged as `who`, would put the change set to a person, with no role's verdict asked first (`personsReasonsNow`, `heldReasons`). */
  toPerson: (product: Product, d: Delivery, who: { sessionId: string; job: string }) => Promise<boolean>;
  /** The kill switch's refusal, or null while it is released. */
  stopped: () => Promise<string | null>;
  /** The confirming call, judged as the storing session, with the item's Accept as its card's answer. */
  confirm: (product: Product, d: Delivery, item: DeferredQuestion, who: { sessionId: string; job: string }) => Promise<{ state: string; delivery: Delivery; note?: string }>;
  /** Tell the session that stored it the Accept, now afk leaves the call to it (AFK-12333): absent, nobody is told here. */
  tellLeft?: (q: DeferredQuestion) => Promise<void>;
  now?: () => number;
}

const short = (s: string) => s.slice(0, 8);

/** Items afk put back for the session in this process: their turn drew something the person didn't accept, or another call held or spent the Accept (`itemVerdict`). */
const left = ((globalThis as unknown as { __afkItemsLeft?: Set<string> }).__afkItemsLeft ??= new Set<string>());

/** Forget the items put back (tests). */
export function forgetLeftItems(): void {
  left.clear();
}

/** One evaluation and the accepted item that puts it, as a tick reads them. */
interface Pair {
  product: Product;
  d: Delivery;
  q: DeferredQuestion;
}

/** Why the Accept itself rules afk's call out, or null: no person's answer, 7 days old or more, or left for the session. */
function acceptBars(q: DeferredQuestion, now: number): string | null {
  if (!q.answeredAt || !q.answeredBy) return "no person's Accept is recorded on it";
  if (now - new Date(q.answeredAt).getTime() >= ACCEPT_REUSE_MS) return "its Accept is 7 days old or more";
  return left.has(q.id) ? "its call drew an item the person didn't accept, so it is the session's" : null;
}

/** Why afk leaves this accepted item's call to the session, or null where it may make it. */
async function barred({ product, d, q }: Pair, world: ItemWorld, now: number): Promise<string | null> {
  const bars = acceptBars(q, now);
  if (bars) return bars;
  const [then, line] = await Promise.all([world.line(product, d.target, q.createdAt), world.line(product, d.target)]);
  if (!line || line !== then) return `${d.target}'s \`deliver:\` line reads otherwise than when the item was stored`;
  if (await world.deliveredSince(product.id, d.target, d.createdAt)) return `something was delivered to ${d.target} since it was evaluated`;
  return null;
}

/** Why afk's call on this accepted item is still to come, or null where it may make it now: a call under way, or evidence unmet. */
async function notYet({ product, d }: Pair, world: ItemWorld): Promise<string | null> {
  return world.underWay(d.id) ? "a confirming call on it is under way" : await world.evidenceNow(product, d);
}

/** The standing item a person accepted that puts exactly this evaluation, unspent and unclaimed. */
const acceptedFor = (d: Delivery, items: DeferredQuestion[]): DeferredQuestion | undefined =>
  items.find((i) => (i.labels ?? []).includes(CARD_ANSWERS.accept) && !i.cardClaim && !i.cardUsedAt && cardsDelivery(i.card, d));

/** Each outcome of the confirming call as an act: its state, and its why from the outcome. */
const OUTCOMES: Record<string, [ItemAct["state"], (o: { state: string; delivery: Delivery; note?: string }) => string]> = {
  stored: ["left", (o) => o.note ?? "its call drew an item the person didn't accept"],
  held: ["held", (o) => o.note ?? "held"],
  refused: ["refused", (o) => o.delivery.judgement ?? o.state],
  declined: ["refused", (o) => o.delivery.judgement ?? o.state],
  failed: ["failed", (o) => o.delivery.output?.split("\n").at(-1) ?? o.state],
  interrupted: ["failed", (o) => o.delivery.output?.split("\n").at(-1) ?? o.state],
  drifted: ["drifted", () => "the target moved after it was evaluated, so it was evaluated again"],
};

/** What the confirming call's outcome makes of the item; `itemVerdict` already marked it left where its turn drew another. */
function actOf({ d, q }: Pair, o: { state: string; delivery: Delivery; note?: string }): ItemAct {
  const [state, why] = OUTCOMES[o.state] ?? ["going", () => `${d.target} at ${d.version.slice(0, 7)}, on ${q.answeredBy!.name}'s Accept of item ${short(q.id)}`];
  return { itemId: q.id, deliveryId: o.delivery.id, target: d.target, state, why: why(o) };
}

/** The session afk's call is judged as, or null where afk leaves the call to it: a fixture's Accept, a session gone, or no person's turn. */
async function callerOf(pair: Pair, world: ItemWorld): Promise<{ sessionId: string; job: string } | null> {
  // A fixture identity's yes, Proof session's, which an agent's proof steps pressed, never licenses this call (AFK-11702).
  if (await world.fixtureAnswer(pair.q)) return null;
  const job = await world.jobOf(pair.q.sessionId);
  if (!job) return null;
  const who = { sessionId: pair.q.sessionId, job };
  // Only a call whose turn puts its change set to a person spends the person's Accept: any other is the session's own.
  return (await world.toPerson(pair.product, pair.d, who)) ? who : null;
}

/**
 * afk's call on one accepted item, judged as the session that stored it; null
 * where it makes none now. Where afk leaves the call to the session, or its
 * call comes back refused, failed or drifted, the session is told
 * (`tellLeft`, AFK-12333); where the call is only still to come, or came
 * back held, it waits for the next tick.
 */
async function callOn(pair: Pair, world: ItemWorld, now: number): Promise<ItemAct | null> {
  if (await barred(pair, world, now)) return await leave(pair.q, world);
  if (await notYet(pair, world)) return null;
  const who = await callerOf(pair, world);
  if (!who) return await leave(pair.q, world);
  const act = actOf(pair, await world.confirm(pair.product, pair.d, pair.q, who));
  // The turn left it to the session; a refusal, failure or drift is told by what its rows say. A held call is tried again next tick.
  if (act.state === "left") await leave(pair.q, world);
  else if (TOLD_BY_ROWS.has(act.state)) await world.tellLeft?.(pair.q);
  return act;
}

/** The calls whose end the session hears as its rows read it (`afkCallTelling`), with no left mark. */
const TOLD_BY_ROWS = new Set<ItemAct["state"]>(["refused", "failed", "drifted"]);

/** The item's call left to the session that stored it: told its Accept, once in this process. */
async function leave(q: DeferredQuestion, world: ItemWorld): Promise<null> {
  if (leaveToSession(q.id)) await world.tellLeft?.(q);
  return null;
}

/**
 * One product's tick: make the call of each accepted Delivery item whose
 * evaluation reads met. Never throws for one item: a failure is logged and
 * the rest go on. Nothing is tried while the kill switch is thrown.
 */
export async function spendAcceptedItems(product: Product, world: ItemWorld): Promise<ItemAct[]> {
  const evaluated = await world.evaluated(product.id);
  if (!evaluated.length || (await world.stopped())) return [];
  const now = (world.now ?? Date.now)();
  const acts: ItemAct[] = [];
  const byTarget = new Map<string, Promise<DeferredQuestion[]>>();
  for (const d of evaluated) {
    if (!byTarget.has(d.target)) byTarget.set(d.target, world.items(product.id, d.target));
    const q = acceptedFor(d, await byTarget.get(d.target)!);
    if (!q) continue;
    const act = await callOn({ product, d, q }, world, now).catch((e: unknown) => {
      log.error("promote", `afk's call on accepted item ${short(q.id)} (${product.slug}/${d.target}, delivery ${d.id})`, e);
      return null;
    });
    if (act) acts.push(act);
  }
  return acts;
}

/**
 * The card's answer afk's call gives `confirmDelivery` (AFK-11137): the
 * item's Accept, held for the call, where the item the call's turn draws is
 * the one the person accepted; otherwise nothing is taken, the item is left
 * for the session's own call (`left`), and the call comes back `stored` with
 * nothing written, whether or not it still waits for that outcome. An approval whose approvers have
 * since left its group is spent as a refusal, as the session's call would.
 */
export async function itemVerdict(
  item: DeferredQuestion,
  drawn: Record<string, unknown>,
  deps: {
    same: (accepted: Record<string, unknown>, drawn: Record<string, unknown>) => boolean;
    hold: (id: string) => Promise<HeldAccept | null>;
    lapsed: (item: DeferredQuestion) => Promise<string | null>;
  },
): Promise<CardVerdict> {
  const unchanged = `Nothing ran, and the delivery stays evaluated: afk left accepted item ${short(item.id)} for the call of the session that stored it.`;
  if (!item.card || !deps.same(item.card.proposal, drawn)) return leftFor(item, `${unchanged} The call's turn drew an item that differs from the one the person accepted.`);
  const held = await deps.hold(item.id);
  if (!held) return leftFor(item, `${unchanged} Another call holds or spent its Accept.`);
  const short_ = await deps.lapsed(item).catch(async (e: unknown) => {
    await held.release();
    throw e;
  });
  if (short_) {
    await held.void();
    return { approved: false, reason: short_ };
  }
  return { approved: true, held, ...(item.answeredAt ? { acceptedAt: item.answeredAt } : {}), ...(item.answeredBy ? { by: item.answeredBy } : {}) };
}

/** The item left for the session's own call, as `itemVerdict` answers it. */
function leftFor(item: DeferredQuestion, stored: string): CardVerdict {
  left.add(item.id);
  return { approved: false, stored };
}

/** How long afk's call waits for its outcome before it hands back `running`, its work going on. */
const ITEM_WAIT_MS = 2_000;

/** The world afk's call on an accepted item runs in: the store, the accepted Ops policy (`policy`, the store's unless a test gives one), and `deliver.ts`, the call waiting `waitMs` for its outcome. */
export async function platformItemWorld(policy?: Pick<OpsWorld, "opsPolicyFor" | "getDoc">, waitMs = ITEM_WAIT_MS): Promise<ItemWorld> {
  const [deliveries, questions, sessions, deliver, cards, { holdAccept }, { approvalsLapsed }, ops, versions, { parseOpsSchedule }] = await Promise.all([
    import("../store/bound/deliveries"),
    import("../store/bound/deferred-questions"),
    import("../store/bound/sessions"),
    import("./deliver"),
    import("../card-match"),
    import("../card-claims"),
    import("../approvals"),
    import("../ops-wakes"),
    import("../store/bound/doc-versions"),
    import("../ops-schedule"),
  ]);
  const [{ AFK_PROMOTION_JOB }, { heldReasons }, { fixtureAccept }] = await Promise.all([import("../afk-jobs"), import("./afk-holds"), import("../proof-session")]);
  const DELIVERY = "mcp__harness__delivery";
  const world = policy ?? ops.platformOpsWorld;
  // The role's Accept waits past its grace while afk's call is under way (AFK-12333).
  setCallUnderWay((id) => deliver.confirmingNow(id) !== null);
  /** The policy as it read at `at`, the version written at or before it; null where the first version is after it, which says nothing of then. */
  const contentAt = async (id: string, at: string): Promise<string | null> => {
    const then = await versions.docVersionAt(id, at);
    return then && !then.first ? then.content : null;
  };
  return {
    evaluated: (productId) => deliveries.evaluatedDeliveries(productId),
    items: (productId, target) => questions.standingDeliveryItems(productId, target),
    fixtureAnswer: (q) => fixtureAccept(q),
    jobOf: async (id) => (await sessions.getSession(id))?.job ?? null,
    line: async (product, target, at) => {
      const meta = await world.opsPolicyFor(product.id);
      if (!meta?.acceptedAt) return null;
      const content = at ? await contentAt(meta.id, at) : (await world.getDoc(meta.id))?.content;
      return parseOpsSchedule(content ?? "")?.schedule.deliveries.find((r) => r.target === target)?.text ?? null;
    },
    deliveredSince: async (productId, target, since) => (await deliveries.listDeliveries(productId, { target, state: ["delivered"], since, limit: 1 })).length > 0,
    underWay: (id) => deliver.confirmingNow(id) !== null,
    evidenceNow: (product, d) => deliver.evidenceNow(product, d, world),
    toPerson: async (product, d, who) => {
      const policy = await ops.readOpsPolicy(product.id, world);
      const rule = policy.status === "accepted" ? policy.schedule?.deliveries.find((r) => r.target === d.target) : undefined;
      if (!rule) return false;
      // afk's own evaluation stays afk's act, as the turn reads it (`asker` in deliver.ts).
      const asker = d.job === AFK_PROMOTION_JOB ? { sessionId: null, job: AFK_PROMOTION_JOB } : who;
      const read = await deliver.personsReasonsNow(product, d, rule, asker, world);
      if (typeof read === "string") return false;
      // A role's verdict comes first wherever anything changes (AFK-9443): that ask is the session's.
      const verdictFirst = read.verdicts.length > 0 && d.changes.length > 0;
      return !verdictFirst && heldReasons(rule, d, read).length > 0;
    },
    stopped: async () => (await import("../kill-switch")).killSwitchRefusal("A delivery"),
    confirm: (product, d, item, who) =>
      deliver.confirmDelivery(
        product,
        d.id,
        { changeSet: d.changeText, what: String(item.card!.proposal.what ?? "") },
        who,
        async (card) => itemVerdict(item, card as unknown as Record<string, unknown>, { same: (a, b) => cards.sameCard(DELIVERY, a, b), hold: holdAccept, lapsed: approvalsLapsed }),
        { waitMs, item: item.id, world },
      ),
  };
}
