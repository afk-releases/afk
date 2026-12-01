/**
 * Each account's usage windows in a pool backtest (AFK-12489): when each
 * really reset, what it read as the replay began, and how the replay's own
 * spend fills it, priced by the account's rate book.
 *
 * A window opens where its readings name a new reset, or where a reading
 * drops far below the one before inside the same window (a reset its holder
 * used): from there it reads that reading and rises by the replay's spend.
 * A week nobody read rolls on from the last at 0, as `weekNow` reads it. A
 * window running as the replay starts begins at its last reading before it.
 * A Kiro seat's month of credits reads its own readings, since the meter
 * holds no spend of a seat to fill it with.
 */
import { boundsOf, priceWindow, rateBook, type BookKind, type KnownWindow, type RateBook } from "../spend-pricing";
import { FIVE_HOUR_MS, monthNow, monthStart, ownWindowRate, WEEK_MS } from "../limit-share";
import type { Dataset, Reading, WindowKind } from "./data";

/** Two readings name one window where their resets are this close: five hours' resets drift by minutes. */
const SAME_RESET_MS = 3_600_000;

/** A drop this large between two readings of one window is a reset its holder used. */
const RESET_DROP = 0.2;

const STRIDE: Record<WindowKind, number> = { seven_day: WEEK_MS, five_hour: FIVE_HOUR_MS, monthly_credits: 0 };

/** One window of one account, as the replay fills it. */
export interface Segment {
  accountId: string;
  kind: WindowKind;
  /** From when the replay's spend counts in it. */
  from: number;
  resetsAt: number;
  /** When it stops reading: its reset, or sooner where a reset its holder used opens the next. */
  endsAt: number;
  /** What it read where the replay takes it up, 0–1. */
  initial: number;
  /** Dollars a point (0–100) of it, null where the book has no price. */
  usdPerPoint: number | null;
  /** Points the replay spent in it. */
  points: number;
  /** A month of credits: its readings, in order, which it reads as they stand. */
  credits?: { at: number; utilization: number }[];
}

/** What a window reads, 0–1, at `at`. */
export function usageOf(s: Segment, at: number): number {
  if (!s.credits) return s.initial + s.points / 100;
  let u = s.initial;
  for (const c of s.credits) if (c.at <= at) u = c.utilization;
  return u;
}

function startOf(kind: WindowKind, resetsAt: number): number {
  return kind === "monthly_credits" ? Date.parse(monthStart(new Date(resetsAt).toISOString())) : resetsAt - STRIDE[kind];
}

function opensNew(prev: Reading | undefined, r: Reading): "reset" | "drop" | null {
  if (!prev || Math.abs(r[3] - prev[3]) >= SAME_RESET_MS) return "reset";
  return r[4] < prev[4] - RESET_DROP ? "drop" : null;
}

/** The windows of one account and kind its readings show, oldest first, before any is priced or taken up. */
export function readWindows(readings: Reading[]): Omit<Segment, "usdPerPoint" | "points" | "endsAt">[] {
  const sorted = [...readings].sort((a, b) => a[2] - b[2]);
  const out: Omit<Segment, "usdPerPoint" | "points" | "endsAt">[] = [];
  let prev: Reading | undefined;
  for (const r of sorted) {
    const opens = opensNew(prev, r);
    const [accountId, kind] = r;
    if (opens === "reset") out.push({ accountId, kind, from: startOf(kind, r[3]), resetsAt: r[3], initial: 0 });
    if (opens === "drop") out.push({ accountId, kind, from: r[2], resetsAt: r[3], initial: r[4] });
    if (kind === "monthly_credits") (out[out.length - 1].credits ??= []).push({ at: r[2], utilization: r[4] });
    prev = r;
  }
  return out;
}

/** Weeks nobody read, rolled on at 0 between those read, as `weekNow` would read them. */
export function rollWeeks(windows: Omit<Segment, "usdPerPoint" | "points" | "endsAt">[], until: number): Omit<Segment, "usdPerPoint" | "points" | "endsAt">[] {
  const out: Omit<Segment, "usdPerPoint" | "points" | "endsAt">[] = [];
  windows.forEach((w, i) => {
    out.push(w);
    const next = windows[i + 1]?.from ?? until;
    for (let r = w.resetsAt; r < next; r += WEEK_MS) out.push({ accountId: w.accountId, kind: w.kind, from: r, resetsAt: Math.min(r + WEEK_MS, next), initial: 0 });
  });
  return out;
}

/**
 * The window running at `start` takes up the last reading before it, and
 * every window that reset before it is dropped.
 */
function takeUp(windows: Omit<Segment, "usdPerPoint" | "points" | "endsAt">[], readings: Reading[], start: number): Omit<Segment, "usdPerPoint" | "points" | "endsAt">[] {
  return windows
    .filter((w) => w.resetsAt > start)
    .map((w) => {
      if (w.from > start || w.credits) return w;
      const before = readings.filter((r) => r[2] <= start && r[2] >= w.from && Math.abs(r[3] - w.resetsAt) < SAME_RESET_MS);
      const last = before.sort((a, b) => a[2] - b[2])[before.length - 1];
      return { ...w, from: start, initial: last ? last[4] : w.initial };
    });
}

type ReadWindow = { accountId: string; resetsAt: number; readings: { at: string; utilization: number }[] };

/** Each window's readings inside its own bounds, keyed by account and reset. */
function readingsByWindow(readings: Reading[], kind: BookKind): Map<string, ReadWindow> {
  const byWindow = new Map<string, ReadWindow>();
  for (const r of readings.filter((r) => r[1] === kind && r[3] - STRIDE[kind] <= r[2] && r[2] < r[3])) {
    const key = `${r[0]}|${r[3]}`;
    const w = byWindow.get(key) ?? { accountId: r[0], resetsAt: r[3], readings: [] };
    w.readings.push({ at: new Date(r[2]).toISOString(), utilization: r[4] });
    byWindow.set(key, w);
  }
  return byWindow;
}

/** Each account's rate book of `kind`, its windows priced by the share rule from their readings and the ledger's dollars between them. */
export function booksFrom(data: Pick<Dataset, "readings" | "windowSpend">, kind: BookKind): Map<string, RateBook> {
  const spent = new Map(data.windowSpend.filter((s) => s[1] === kind).map((s) => [`${s[0]}|${s[2]}`, s[3]]));
  const known = new Map<string, KnownWindow[]>();
  for (const [key, w] of readingsByWindow(data.readings, kind)) {
    const resetsAt = new Date(w.resetsAt).toISOString();
    const list = known.get(w.accountId) ?? [];
    list.push({ ...boundsOf(resetsAt, kind), own: ownWindowRate(w.readings, spent.get(key) ?? 0), utilization: w.readings[w.readings.length - 1]?.utilization ?? null });
    known.set(w.accountId, list);
  }
  return new Map([...known].map(([id, list]) => [id, rateBook(id, list.map((w) => w.resetsAt), list, kind)]));
}

/** Every account's windows of every kind, ready to fill from `start`, priced. */
export function segmentsFrom(data: Pick<Dataset, "readings" | "windowSpend">, start: number, until: number): Segment[] {
  const books = { seven_day: booksFrom(data, "seven_day"), five_hour: booksFrom(data, "five_hour") };
  const groups = new Map<string, Reading[]>();
  for (const r of data.readings) groups.set(`${r[0]}|${r[1]}`, [...(groups.get(`${r[0]}|${r[1]}`) ?? []), r]);
  const out: Segment[] = [];
  for (const readings of groups.values()) {
    const kind = readings[0][1];
    const read = readWindows(readings);
    const windows = takeUp(kind === "seven_day" ? rollWeeks(read, until) : read, readings, start);
    windows.forEach((w, i) => {
      const endsAt = Math.min(w.resetsAt, windows[i + 1]?.from ?? Infinity);
      out.push({ ...w, endsAt, points: 0, usdPerPoint: kind === "monthly_credits" ? null : priceOf(books[kind].get(w.accountId), w.resetsAt, kind) });
    });
  }
  return out;
}

function priceOf(book: RateBook | undefined, resetsAt: number, kind: BookKind): number | null {
  return book ? priceWindow(book, boundsOf(new Date(resetsAt).toISOString(), kind)).usdPerPoint : null;
}

/** A month of credits as a pool member's week reads it, rolled on where its reset has passed. */
export function monthAt(s: Segment, at: number): { utilization: number; resetsAt: string } {
  const rolled = monthNow(new Date(s.resetsAt).toISOString(), at);
  const same = Date.parse(rolled.resetsAt) === s.resetsAt;
  return { utilization: same ? usageOf(s, at) : 0, resetsAt: rolled.resetsAt };
}
