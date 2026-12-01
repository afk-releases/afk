import { CARD_ANSWERS, type DeferredQuestion } from "./domain/cards";
import type { Delivery } from "./domain/declared-tools";

/**
 * An accepted Delivery item a role session stored, and afk's call on it
 * (AFK-12333). Since AFK-11137 afk's promotion tick makes the confirming call
 * such an item holds, so its Accept no longer wakes the role to make the same
 * call: the answer waits untold while afk's call is to come or runs, is
 * settled untold once the call it licensed is made and read, and reaches the
 * role only where afk leaves the call to it (`leaveToSession`), the delivery
 * ends otherwise than delivered, or `AFK_CALL_GRACE_MS` passes since the
 * Accept with no call made. A Do's item is told as it always was: its
 * answers are its todo's, never read here.
 */

/** How long an Accept waits for afk's call before the role hears it anyway: three promotion ticks. */
export const AFK_CALL_GRACE_MS = 15 * 60 * 1000;

const DELIVERY = "mcp__harness__delivery";

/**
 * The items the promotion tick left to their sessions in this process. On
 * `globalThis`, since the clock and the answer's route are bundled apart
 * (Verification standard 2.15). A restart forgets them, and the grace tells
 * what it forgot.
 */
const left = ((globalThis as unknown as { __afkCallsLeft?: Set<string> }).__afkCallsLeft ??= new Set<string>());

/** The tick leaves the item's call to the session: true the first time, when its Accept is to be told. */
export function leaveToSession(itemId: string): boolean {
  if (left.has(itemId)) return false;
  left.add(itemId);
  return true;
}

/**
 * Whether afk's confirming call on a delivery is under way in this process
 * (`confirmingNow`, AFK-5809): set from above by afk's call's own world
 * (Verification standard 6.3), on `globalThis` as the set is, and none
 * where no tick has run here, the leader's being the process every call runs in.
 */
const calls = ((globalThis as unknown as { __afkCallUnderWay?: { underWay: (deliveryId: string) => boolean } }).__afkCallUnderWay ??= { underWay: () => false });

/** Hand in how to read a confirming call under way. */
export function setCallUnderWay(underWay: (deliveryId: string) => boolean): void {
  calls.underWay = underWay;
}

/** Forget what the tick left (tests). */
export function forgetAfkCallsLeft(): void {
  left.clear();
}

/** Whether an answer is an Accept of a Delivery item whose call afk's tick may make: an Accept, on a delivery's card. */
export function afkMayCall(q: Pick<DeferredQuestion, "card" | "labels" | "productId">): boolean {
  const proposal = q.card?.tool === DELIVERY ? q.card.proposal : null;
  if (proposal?.kind !== "delivery" || !q.productId) return false;
  return (q.labels ?? []).includes(CARD_ANSWERS.accept);
}

/**
 * What becomes of such an answer now: told as it always was (`today`), kept
 * untold for afk's call (`wait`), settled untold since the call it licensed
 * is made and read (`settled`), or told with what became of the delivery
 * (`outcome`).
 */
export type AfkCallTelling = { tell: "today" } | { tell: "wait" } | { tell: "settled" } | { tell: "outcome"; line: string };

/** What the store holds of an item's deliveries: afk's call on it (`madeOnItem`), the evaluation it puts, and its target's newest evaluation now. */
export interface ItemDeliveries {
  made: Delivery | null;
  put: Delivery | null;
  fresh: Delivery | null;
}

/** The answer's telling, read from the rows: never from what the tick reported, which can come before the call's turn reaches the item (AFK-11871). */
export function afkCallTelling(q: Pick<DeferredQuestion, "id" | "answeredAt" | "cardUsedAt" | "cardClaim">, found: ItemDeliveries, now: number): AfkCallTelling {
  return rowsTelling(q, found) ?? unspentTelling(q, found, now);
}

/** What the rows settle: a call holding the Accept, afk's delivery, a session's own call, an evaluation gone, or a spent Accept; null where none does. */
function rowsTelling(q: Pick<DeferredQuestion, "cardUsedAt" | "cardClaim">, found: ItemDeliveries): AfkCallTelling | null {
  if (q.cardClaim) return { tell: "wait" };
  if (found.made) return madeTelling(found.made);
  // A session's own call ran it, and that session read what it did.
  if (found.put?.confirmedBy) return { tell: "settled" };
  if (found.put && found.put.state !== "evaluated") return { tell: "outcome", line: putEnded(found.put, found.fresh) };
  // Spent with nothing written: the call that voided it was told so.
  return q.cardUsedAt ? { tell: "settled" } : null;
}

/**
 * An unspent Accept on an evaluation still standing: kept while afk's call on
 * it is under way, and told as today once the tick leaves it or the grace has
 * passed since the Accept.
 */
function unspentTelling(q: Pick<DeferredQuestion, "id" | "answeredAt">, found: ItemDeliveries, now: number): AfkCallTelling {
  if (found.put && calls.underWay(found.put.id)) return { tell: "wait" };
  if (left.has(q.id) || now - Date.parse(q.answeredAt ?? "") >= AFK_CALL_GRACE_MS) return { tell: "today" };
  return { tell: "wait" };
}

/** The last line a delivery's record says: its output's, else its judgement's. */
const lastLine = (d: Delivery): string => (d.output?.trim() || d.judgement?.trim() || d.state).split("\n").at(-1)!;

/** afk's call's telling: delivered settles it, running keeps it, any other end is told. */
function madeTelling(made: Delivery): AfkCallTelling {
  if (made.state === "delivered") return { tell: "settled" };
  if (made.state === "running") return { tell: "wait" };
  return { tell: "outcome", line: `afk made the confirming call on this Accept as delivery ${made.id}, which ended ${made.state}: ${lastLine(made)}` };
}

/** What became of the evaluation an Accept puts where no call was made on it: refused, declined, or drifted to a fresh evaluation. */
function putEnded(put: Delivery, fresh: Delivery | null): string {
  const again = put.state === "superseded" && fresh && fresh.id !== put.id ? `, and afk evaluated ${put.target} again as delivery ${fresh.id}, which needs a card of its own` : "";
  return `the delivery it puts, ${put.id}, ended ${put.state} with no call made on this Accept: ${lastLine(put)}${again}`;
}

/** What setting a role's accepted items aside reads and writes. */
export interface AfkCallWorld {
  /** The item's deliveries, as `afkCallTelling` reads them. */
  find: (q: DeferredQuestion) => Promise<ItemDeliveries>;
  /** Whether its Accept is a fixture identity's (`fixtureAccept` in `proof-session.ts`). */
  fixture: (q: DeferredQuestion) => Promise<boolean>;
  /** Settle the answer untold, as a superseded card's is: false where another claimed it first. */
  settle: (id: string) => Promise<boolean>;
  now?: () => number;
}

/** The store's reads and writes a world on it takes: the store's own bindings, or a test's. */
export interface AfkCallStore {
  listDeliveries: (productId: string, opts: { target: string; version?: string; state?: "evaluated"; limit: number }) => Promise<Delivery[]>;
  markDeferredSpent: (id: string) => Promise<boolean>;
  /** `fixtureAccept`, handed in so this module decides nothing of who a fixture is. */
  fixtureAccept: (q: DeferredQuestion) => Promise<boolean>;
}

/** The world on a store: an item's deliveries are its target's at its version, and the target's newest evaluation. */
export function afkCallWorldOn(store: AfkCallStore): AfkCallWorld {
  return {
    find: async (q) => {
      const p = q.card?.proposal ?? {};
      const target = String(p.target);
      const [atVersion, [fresh]] = await Promise.all([
        store.listDeliveries(q.productId!, { target, version: String(p.version), limit: 20 }),
        store.listDeliveries(q.productId!, { target, state: "evaluated", limit: 1 }),
      ]);
      const made = atVersion.find((d) => d.madeOnItem === q.id) ?? null;
      const put = atVersion.find((d) => d.changeText === p.changeSet) ?? null;
      return { made, put, fresh: fresh ?? null };
    },
    fixture: (q) => store.fixtureAccept(q),
    settle: (id) => store.markDeferredSpent(id),
  };
}

/** An answer to tell, with what became of afk's call or the delivery where that is the news. */
export type ToldAnswer = DeferredQuestion & { afkCall?: string };

/**
 * A role session's untold answers less those afk's call keeps (AFK-12333):
 * a person's Accept of a Delivery item waits while afk's call is to come or
 * runs, and is settled untold once the call it licensed is made and read;
 * one afk leaves, or whose delivery ended otherwise, goes on, as does a
 * fixture identity's Accept, on which afk never calls.
 */
export async function afkCallsAside(rows: DeferredQuestion[], world: AfkCallWorld): Promise<ToldAnswer[]> {
  const now = (world.now ?? Date.now)();
  const told: ToldAnswer[] = [];
  for (const q of rows) {
    if (!afkMayCall(q) || (await world.fixture(q))) {
      told.push(q);
      continue;
    }
    const telling = await world.find(q).then(
      (found) => afkCallTelling(q, found, now),
      // A read that throws tells as today: the role makes the call, as it always did.
      (): AfkCallTelling => ({ tell: "today" }),
    );
    if (telling.tell === "today") told.push(q);
    if (telling.tell === "outcome") told.push({ ...q, afkCall: telling.line });
    if (telling.tell === "settled") await world.settle(q.id);
  }
  return told;
}
