import {
  currentStrideWindow,
  fillRates,
  FIVE_HOUR_MS,
  pointsFor,
  WEEK_MS,
  type RatedWindow,
  type WindowBounds,
  type WindowRate,
} from "./limit-share";
import type { SpendCut, SpendKind, SpendRollup, SpendSource, SpendTokens } from "./domain/spend";

/**
 * Pricing the ledger on the weekly limit without a statement per week
 * (AFK-722, part 4 of AFK-719's plan). Pure over what the store reads;
 * `limit-share.ts` holds
 * the rate rule itself, and this is what feeds it and adds its answers up.
 *
 * What a store reads to price anything on one account is its **rate book**:
 * every seven-day window the account ever reported, each with its own rate
 * and its last reading. A book of five-hour windows (`kind`, AFK-12487) is
 * built and priced the same way over the account's five hours. A closed window's rate never changes, so a store
 * keeps it (`ClosedRates`) and reads only the window now running again.
 * A window nobody reported — before the first reading, or a quiet week —
 * borrows from the nearest known window with a rate, exactly as `fillRates`
 * does over the pool `limitWindows` used to build per request.
 */

/** One ledger row with its attribution worked out — what `RESOLVED` says of it. */
export interface SpendLine extends SpendTokens {
  rowId: number;
  at: string;
  day: string;
  kind: SpendKind;
  source: SpendSource;
  label: string | null;
  productId: string | null;
  todoId: string | null;
  epicId: string | null;
  sessionId: string | null;
  job: string | null;
  /** The resolved account: stamped, else the product's client's, else the default. */
  accountId: string;
  costUsd: number;
  /** The share of `costUsd` priced at a guessed rate (AFK-840). */
  guessedUsd: number;
}

/** A known window's own rate and the last reading in it, before gaps are filled. */
export interface KnownWindow extends WindowBounds {
  own: WindowRate;
  /** The newest reading inside the window, 0–1 — null if none arrived in its bounds. */
  utilization: number | null;
}

/** A known window, priced: its own rate, or the nearest one's. */
export interface BookWindow extends RatedWindow {
  utilization: number | null;
}

/** The windows a rate book prices: a subscription's week, or its five hours (AFK-12487). */
export type BookKind = "seven_day" | "five_hour";

/** Each kind's stride. */
export const BOOK_STRIDE_MS: Record<BookKind, number> = { seven_day: WEEK_MS, five_hour: FIVE_HOUR_MS };

/** One account's every reported window of one kind, priced: its weeks, unless `kind` says its five hours. */
export interface RateBook {
  accountId: string;
  /** Absent for a book of weeks. */
  kind?: "five_hour";
  /** Every `resets_at` the account reported — what the stride is anchored on. */
  observed: string[];
  /** The known windows, chronological, each priced. */
  windows: BookWindow[];
}

/** A window's bounds from its reset: a week's, or a kind's. */
export function boundsOf(resetsAt: string, kind: BookKind = "seven_day"): WindowBounds {
  return { startsAt: new Date(Date.parse(resetsAt) - BOOK_STRIDE_MS[kind]).toISOString(), resetsAt };
}

/** The book, its gaps filled. `known` in any order; a book of five-hour windows where `kind` says so. */
export function rateBook(accountId: string, observed: string[], known: KnownWindow[], kind: BookKind = "seven_day"): RateBook {
  const sorted = [...known].sort((a, b) => a.resetsAt.localeCompare(b.resetsAt));
  const filled = fillRates(sorted.map((w) => ({ bounds: { startsAt: w.startsAt, resetsAt: w.resetsAt }, own: w.own })));
  return {
    accountId,
    ...(kind === "five_hour" ? { kind } : {}),
    observed,
    windows: filled.map((w, i) => ({ ...w, utilization: sorted[i].utilization })),
  };
}

/**
 * Any window priced off the book: a known window as the book has it, any
 * other the nearest known window's rate (`nearest`), or none with nothing
 * to borrow. The earlier of two equally near wins, as `fillRates` picks.
 */
export function priceWindow(book: RateBook, bounds: WindowBounds): BookWindow {
  const known = book.windows.find((w) => w.resetsAt === bounds.resetsAt);
  if (known) return known;
  let best: BookWindow | null = null;
  let bestDist = Infinity;
  for (const w of book.windows) {
    if (w.rateSource !== "read") continue;
    const dist = Math.abs(Date.parse(w.resetsAt) - Date.parse(bounds.resetsAt));
    if (dist < bestDist) (bestDist = dist), (best = w);
  }
  return {
    ...bounds,
    usdPerPoint: best?.usdPerPoint ?? null,
    rateSource: best ? "nearest" : "none",
    utilization: null,
  };
}

/**
 * The window holding `at` — null with nothing reported. A week is on the
 * account's own stride. Five hours are on no stride, since each starts at
 * the first call after the last lapsed (AFK-12487): the reported window
 * holding `at`, or where none does, the five hours from `at`, priced on the
 * nearest known window.
 */
export function windowAt(book: RateBook, at: string): BookWindow | null {
  if (book.kind !== "five_hour") {
    const bounds = currentStrideWindow(at, book.observed, WEEK_MS);
    return bounds ? priceWindow(book, bounds) : null;
  }
  if (book.observed.length === 0) return null;
  const ms = Date.parse(at);
  const holding = book.observed.find((r) => Date.parse(r) - FIVE_HOUR_MS <= ms && ms < Date.parse(r));
  return priceWindow(book, holding ? boundsOf(holding, "five_hour") : { startsAt: at, resetsAt: new Date(ms + FIVE_HOUR_MS).toISOString() });
}

/**
 * The closed windows' own rates, kept for the life of the store (AFK-722).
 * Only a window that has reset is kept: what it read and what was spent in
 * it are settled, so its rate is read once rather than on every request.
 * A reading or a backdated Claude row landing inside a kept window drops it,
 * and a backfill drops the lot. A write by another process (a backfill
 * script) is not heard: the server's next start reads afresh.
 */
export class ClosedRates {
  private kept = new Map<string, KnownWindow>();

  // Keyed by kind too (AFK-12487), so a week and five hours ending at the same instant are two windows.
  private key(accountId: string, resetsAt: string, kind: BookKind) {
    return `${accountId}|${kind}|${resetsAt}`;
  }

  get(accountId: string, resetsAt: string, kind: BookKind = "seven_day"): KnownWindow | undefined {
    return this.kept.get(this.key(accountId, resetsAt, kind));
  }

  /** Keep `w` if it had reset by `now`. */
  keep(accountId: string, w: KnownWindow, now = Date.now(), kind: BookKind = "seven_day"): void {
    if (Date.parse(w.resetsAt) <= now) this.kept.set(this.key(accountId, w.resetsAt, kind), w);
  }

  /** A reading arrived for this window. */
  readingFor(accountId: string, resetsAt: string, kind: BookKind = "seven_day"): void {
    const ms = Date.parse(resetsAt);
    for (const [k, w] of this.kept) {
      if (k.startsWith(`${accountId}|${kind}|`) && Date.parse(w.resetsAt) === ms) this.kept.delete(k);
    }
  }

  /** A Claude row was written at `at`: whichever kept window holds it is no longer settled. */
  spentAt(at: string): void {
    const ms = Date.parse(at);
    for (const [k, w] of this.kept) {
      if (Date.parse(w.startsAt) <= ms && ms < Date.parse(w.resetsAt)) this.kept.delete(k);
    }
  }

  forgetAll(): void {
    this.kept.clear();
  }
}

/** A line with the window it falls in, on its own account's book — null where that account reported nothing. */
export interface PricedLine extends SpendLine {
  window: BookWindow | null;
}

/** Each line on its account's book. A line whose account has no book prices on nothing. */
export function priceLines(lines: SpendLine[], books: Map<string, RateBook>): PricedLine[] {
  return lines.map((l) => {
    const book = books.get(l.accountId);
    return { ...l, window: book ? windowAt(book, l.at) : null };
  });
}

/** A rollup bucket plus its slice of the limit — `spendShare`'s answer. */
export interface SharedBucket extends SpendRollup {
  points: number | null;
  approx: boolean;
}

/** Each cut's property on a line and on a bucket. */
const CUT_KEYS = {
  day: "day",
  kind: "kind",
  source: "source",
  label: "label",
  product: "productId",
  todo: "todoId",
  epic: "epicId",
  session: "sessionId",
  row: "rowId",
  job: "job",
} as const satisfies Record<SpendCut, keyof SpendLine & keyof SpendRollup>;

/**
 * Priced lines added up by `by`, as `spendShare` answers: each bucket's
 * dollars, rows, distinct sessions and tokens, and its points — the sum over
 * every window its rows fall in of that window's dollars ÷ that window's
 * rate. A line on no book or a window with no rate adds no points and makes
 * the bucket `approx`.
 *
 * Distinct sessions are counted over the whole range, so a session whose
 * turns straddle a reset is one session. Ordered as `rollupSpend` orders:
 * by day first where `day` is a cut, then dearest first.
 */
export function shareRollup(lines: PricedLine[], by: SpendCut[] = []): SharedBucket[] {
  type Acc = { bucket: SharedBucket; sessions: Set<string>; perWindow: Map<string, { usd: number; w: BookWindow | null }> };
  const buckets = new Map<string, Acc>();
  for (const l of lines) {
    const key = by.map((cut) => JSON.stringify(l[CUT_KEYS[cut]])).join("|");
    let acc = buckets.get(key);
    if (!acc) {
      acc = {
        bucket: {
          ...(Object.fromEntries(by.map((cut) => [CUT_KEYS[cut], l[CUT_KEYS[cut]]])) as Partial<SpendRollup>),
          costUsd: 0,
          guessedUsd: 0,
          rows: 0,
          sessions: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          points: 0,
          approx: false,
        },
        sessions: new Set(),
        perWindow: new Map(),
      };
      buckets.set(key, acc);
    }
    const b = acc.bucket;
    b.costUsd += l.costUsd;
    b.guessedUsd += l.guessedUsd;
    b.rows += 1;
    b.inputTokens += l.inputTokens;
    b.outputTokens += l.outputTokens;
    b.cacheReadTokens += l.cacheReadTokens;
    b.cacheCreationTokens += l.cacheCreationTokens;
    if (l.sessionId) acc.sessions.add(l.sessionId);
    // Points are each window's dollars on its rate, not each row's: the
    // division is done once per window, as the per-window rollup did it.
    const wk = `${l.accountId}|${l.window?.resetsAt ?? ""}`;
    const slice = acc.perWindow.get(wk) ?? { usd: 0, w: l.window };
    slice.usd += l.costUsd;
    acc.perWindow.set(wk, slice);
  }
  const out = [...buckets.values()].map(({ bucket, sessions, perWindow }) => {
    bucket.sessions = sessions.size;
    for (const { usd, w } of perWindow.values()) {
      const points = w ? pointsFor(usd, w.usdPerPoint) : null;
      bucket.points = (bucket.points ?? 0) + (points ?? 0);
      bucket.approx ||= !w || w.rateSource !== "read" || points === null;
    }
    return bucket;
  });
  return out.sort((a, b) => (by.includes("day") ? a.day!.localeCompare(b.day!) : 0) || b.costUsd - a.costUsd);
}
