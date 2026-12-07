/** A todo a boot backfill reads, with the product whose pool its call runs on. */
export interface Unread {
  id: string;
  productId: string;
}

/** A reader's queue, as the kind's and the waits' readers each keep theirs. */
export interface BackfillQueue {
  /** Ids queued or in flight, edits' and the backfill's. */
  pending: Set<string>;
  /** Ids whose backfill reading waits for its place in the line, until it holds one or an edit takes it over. */
  backfill: Set<string>;
}

/** How a reader reads what its backfill queued. */
export interface BackfillReader<A> {
  /** The account a product's calls run on: null where its whole pool is held. */
  accountFor: (productId: string) => Promise<A | null>;
  /** A backfill call's place in the one-turn line, behind every edit's: null where none came. */
  place: (account: A) => Promise<(() => void) | null>;
  /** Read the todo as it stands, holding its place. */
  read: (todoId: string, account: A, place: () => void) => Promise<void>;
  /** Told once a reading is done with a todo, or gave it up: the kind's reader nudges, since the board draws what it reads. */
  settled?: () => void;
}

/**
 * Queue a boot backfill's readings (AFK-12673), behind every edit's in afk's
 * one-turn line (`one-turn-line.ts`, AFK-8989). Each product's account is
 * read once, one product after another, and a product whose pool is held
 * has none of its todos queued: a later edit or boot reads them. A queued
 * reading reads nothing of the store until it holds its place, which the
 * line gives only as many at once as the container has memory for, so
 * thousands queued hold no connection while they wait. Before this, every
 * backfilled todo read itself and its account at once, and on a board whose
 * accounts were all held, every boot, that put thousands of statements in
 * the store's pool together. Returns how many it queued.
 */
export async function queueBackfill<A>(queue: BackfillQueue, unread: Unread[], reader: BackfillReader<A>): Promise<number> {
  const fresh = unread.filter((t) => !queue.pending.has(t.id));
  const accounts = await productAccounts(fresh, reader.accountFor);
  let queued = 0;
  for (const { id, productId } of fresh) {
    const account = accounts.get(productId);
    if (!account || queue.pending.has(id)) continue;
    queue.pending.add(id);
    queue.backfill.add(id);
    void readBackfilled(queue, id, account, reader).catch(() => undefined);
    queued += 1;
  }
  return queued;
}

/** Each product's account, read once, one product after another: a product whose pool is held is left out. */
async function productAccounts<A>(unread: Unread[], accountFor: (productId: string) => Promise<A | null>): Promise<Map<string, A>> {
  const accounts = new Map<string, A>();
  for (const productId of new Set(unread.map((t) => t.productId))) {
    const account = await accountFor(productId);
    if (account) accounts.set(productId, account);
  }
  return accounts;
}

/**
 * Whether an edit's reading starts for this todo now: where nothing holds
 * it, or where the backfill holds it in line, which the edit takes over.
 */
export function editTakesOver(queue: BackfillQueue, todoId: string): boolean {
  return !queue.pending.has(todoId) || queue.backfill.delete(todoId);
}

/**
 * One backfilled reading: its place, then the todo. Where an edit took the
 * todo over while it waited, the edit's reading is the one, and holds the
 * todo's pending mark.
 */
async function readBackfilled<A>(queue: BackfillQueue, todoId: string, account: A, reader: BackfillReader<A>) {
  const place = await reader.place(account).catch(() => null);
  if (!queue.backfill.delete(todoId)) return place?.();
  try {
    if (place) await reader.read(todoId, account, place);
  } finally {
    place?.();
    queue.pending.delete(todoId);
    reader.settled?.();
  }
}
