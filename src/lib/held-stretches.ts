import type { SweepHold } from "./domain/sweep-holds";
import { log } from "./log";
import { latestSweepHolds, recordSweepHold } from "./store/bound/sweep-holds";
export type { SweepHold } from "./domain/sweep-holds";

/**
 * Why a product's ready work waited with no start (AFK-5364). Each tick the
 * ready sweep says, for every product with work it could start, whether a
 * fresh Do started there and, where none did, the hold its head met. The
 * record keeps only the changes: a row when a product's work begins waiting
 * or its hold's kind changes, and one when it stops waiting, by a start or
 * with no work left ready. So a quiet tick writes nothing, and a stretch
 * held by one kind is one row however long it runs; its line is the one of
 * its first tick, since the pace's dollars and a cell's queue move every
 * tick. `sweep_starts` keeps the ticks that start something (AFK-4458);
 * these keep the ones between.
 */

/** What one tick saw of a product with work it could start: a start, or the hold its head met. */
export type TickHold =
  | { started: true; waiting: number }
  | { started: false; waiting: number; hold: string; line: string; ref: string | null };

/** The rows a tick writes, from each product's last row and what the tick saw. Pure. */
export function heldChanges(
  last: ReadonlyMap<string, SweepHold>,
  tick: ReadonlyMap<string, TickHold>,
  at: string,
  release: string | null,
): SweepHold[] {
  const rows: SweepHold[] = [];
  const end = (productId: string, waiting: number, ended: "started" | "none-ready") =>
    rows.push({ productId, at, release, hold: null, line: null, ref: null, waiting, ended });
  for (const [productId, seen] of tick) {
    const open = last.get(productId)?.hold ?? null;
    if (seen.started) {
      if (open !== null) end(productId, seen.waiting, "started");
      continue;
    }
    if (open === seen.hold) continue;
    rows.push({ productId, at, release, hold: seen.hold, line: seen.line, ref: seen.ref, waiting: seen.waiting, ended: null });
  }
  for (const [productId, row] of last) {
    // Archived, emptied or gone: nothing of it is ready. The store writes nothing for a product deleted.
    if (row.hold === null || tick.has(productId)) continue;
    end(productId, 0, "none-ready");
  }
  return rows;
}

/**
 * A tick the kill switch held (AFK-1062) reads no orders, so it can say
 * nothing of work that began waiting under it: each stretch already open
 * turns to the switch, and the first tick after its release says the rest.
 */
export function killSwitchChanges(last: ReadonlyMap<string, SweepHold>, at: string, release: string | null): SweepHold[] {
  return turnOpenStretches(last, at, release, "kill-switch", "the kill switch is engaged");
}

/**
 * A tick whose sweep threw (AFK-7148) got no further than the error, so it
 * can say nothing of what each product's work met: each stretch already
 * open turns to `sweep-failed`, rather than reading on as the hold before
 * it, and the first tick that runs through says the rest. A product with no
 * stretch open is left be, since the tick never read whether its work waited.
 */
export function sweepFailedChanges(
  last: ReadonlyMap<string, SweepHold>,
  at: string,
  release: string | null,
  error: unknown,
): SweepHold[] {
  const why = (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 160);
  return turnOpenStretches(last, at, release, "sweep-failed", why ? `the ready sweep failed: ${why}` : "the ready sweep failed");
}

function turnOpenStretches(
  last: ReadonlyMap<string, SweepHold>,
  at: string,
  release: string | null,
  hold: string,
  line: string,
): SweepHold[] {
  return [...last.values()]
    .filter((r) => r.hold !== null && r.hold !== hold)
    .map((r) => ({ ...r, at, release, hold, line, ended: null }));
}

/**
 * Each product's last row, as this process last wrote or read it; null
 * until the first tick after boot reads it from the store. On `globalThis`,
 * as the incident stamps' memo is, since the clock's bundle and the routes'
 * each run a copy of this module.
 */
const memo = globalThis as unknown as { __afkSweepHolds?: Map<string, SweepHold> | null };

/** Forget the memo, as a restart does: the next tick reads where the record stands. */
export function forgetSweepHolds(): void {
  memo.__afkSweepHolds = null;
}

async function write(changes: (last: ReadonlyMap<string, SweepHold>) => SweepHold[]): Promise<void> {
  try {
    const last = (memo.__afkSweepHolds ??= new Map((await latestSweepHolds()).map((r) => [r.productId, r])));
    for (const row of changes(last)) {
      await recordSweepHold(row);
      last.set(row.productId, row);
    }
    // Only open stretches are kept: a closed one reads as no row.
    for (const [productId, row] of last) if (row.hold === null) last.delete(productId);
  } catch (e) {
    memo.__afkSweepHolds = null;
    log.error("ready-sweep", "the ready sweep could not record why its ready work waited", e);
  }
}

/** Record what a tick saw (AFK-5364): a row for each product whose hold changed. Never holds the sweep. */
export async function recordHeldTick(
  tick: ReadonlyMap<string, TickHold>,
  now: number,
  release: string | null,
): Promise<void> {
  const at = new Date(now).toISOString();
  await write((last) => heldChanges(last, tick, at, release));
}

/** Record a tick the kill switch held (AFK-1062). */
export async function recordHeldKillSwitch(now: number, release: string | null): Promise<void> {
  const at = new Date(now).toISOString();
  await write((last) => killSwitchChanges(last, at, release));
}

/** Record a tick whose sweep threw (AFK-7148). */
export async function recordHeldSweepFailed(now: number, release: string | null, error: unknown): Promise<void> {
  const at = new Date(now).toISOString();
  await write((last) => sweepFailedChanges(last, at, release, error));
}

/** One stretch of ready work with no start, as a day's reading says it. */
export interface HeldStretch {
  productId: string;
  hold: string;
  line: string;
  ref: string | null;
  /** When it began, or the window's start where it began before. */
  from: string;
  /** When it ended, or the window's end where it ran past it. */
  until: string;
  hours: number;
  /** What ended it, null where it ran past the window or its hold changed. */
  endedBy: "started" | "none-ready" | null;
}

/**
 * The stretches over a window (AFK-5364), from `sweepHoldsBetween`'s rows:
 * each run of one hold on one product, clipped to the window, oldest first.
 * Rows at one instant keep the order given, which is the store's (`seq`).
 */
export function heldStretches(rows: readonly SweepHold[], from: string, to: string): HeldStretch[] {
  const byProduct = new Map<string, SweepHold[]>();
  for (const r of [...rows].sort((a, b) => a.at.localeCompare(b.at))) {
    const list = byProduct.get(r.productId) ?? [];
    list.push(r);
    byProduct.set(r.productId, list);
  }
  const stretches: HeldStretch[] = [];
  const clip = (iso: string, lo: string, hi: string) => (iso < lo ? lo : iso > hi ? hi : iso);
  for (const [productId, list] of byProduct) {
    list.forEach((r, i) => {
      if (r.hold === null) return;
      const next = list[i + 1];
      const start = clip(r.at, from, to);
      const end = clip(next?.at ?? to, from, to);
      if (end <= start) return;
      stretches.push({
        productId,
        hold: r.hold,
        line: r.line ?? "",
        ref: r.ref,
        from: start,
        until: end,
        hours: (Date.parse(end) - Date.parse(start)) / 3_600_000,
        endedBy: next && next.at <= to ? next.ended : null,
      });
    });
  }
  return stretches.sort((a, b) => a.from.localeCompare(b.from) || a.productId.localeCompare(b.productId));
}
