import { format } from "date-fns/format";
import { meterNoun } from "./meter-words";
import type { PaceHorizon, PaceView } from "./pace-view-types";

/**
 * The pace popover's words (AFK-1187, redrawn by AFK-3595): the last seven
 * days against the pace, the stepper's steps, the dates a tried pace moves,
 * and what limits the pace past it. Pure, so the suite holds them.
 */

/** A pace in dollars, in cents under $10 as the Roadmap says a quiet product's. */
export function dollars(n: number): string {
  return n > 0 && n < 10 ? `$${n.toFixed(2)}` : `$${Math.round(n).toLocaleString("en-GB")}`;
}

/** "A", "A and B", "A, B and C". */
export function andList(xs: readonly string[]): string {
  if (xs.length <= 1) return xs[0] ?? "";
  return `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

/** A pace to the cent, as the pace route stores it. */
export const cents = (n: number) => Math.round(n * 100) / 100;

/**
 * The stepper's step for a pace (AFK-3595): the round figure (1, 2 or 5 of
 * a power of ten) nearest a twenty-fifth of it, so $100 at $2,500, $5 at
 * $150 and $0.05 at $1.66. A cent at the least.
 */
export function paceStep(perDay: number): number {
  const target = perDay / 25;
  if (!(target > 0.01)) return 0.01;
  const power = 10 ** Math.floor(Math.log10(target));
  const near = [1, 2, 5, 10].map((m) => m * power).reduce((a, b) => (Math.abs(b - target) < Math.abs(a - target) ? b : a));
  return cents(near);
}

/**
 * One step up or down from a pace, onto the step's own figures, never below
 * $0: the pace that holds every new start (AFK-11299).
 */
export function stepped(perDay: number, step: number, up: boolean): number {
  const at = perDay / step;
  const n = up ? Math.floor(at + 1e-9) + 1 : Math.ceil(at - 1e-9) - 1;
  return cents(Math.max(n, 0) * step);
}

/**
 * What a $0 pace does (AFK-11299): `paceHold` holds every start at it, an
 * incident's too, since its reserve is a share of nothing, and leaves what
 * already runs alone.
 */
export const HELD_AT_ZERO = "At $0 a day no new Do starts, incidents included. Dos already running carry on.";

/** Whether the pace shown holds every Do: $0, tried or chosen, never a product's unchosen $0 rate (AFK-11299). */
export function holdsAtZero(shown: number, trying: number | null, chosen: number | null): boolean {
  if (shown !== 0) return false;
  return trying !== null || chosen === 0;
}

/** The stepper's figure: the pace shown, $0 included where it holds, else No pace. */
export function paceFigure(shown: number, holds: boolean): string {
  return shown > 0 || holds ? `${dollars(shown)} a day` : "No pace";
}

/** Keep's words beside a tried pace: the pace in use, where there is one. */
export function keepWords(perDay: number): string {
  return perDay > 0 ? `Keep ${dollars(perDay)}` : "Keep as it is";
}

/** Whether a tried pace is one to Keep or Use: any other than the pace in use, and $0 wherever $0 isn't chosen (AFK-11299). */
function triedOffers(trying: number, perDay: number, chosen: number | null): boolean {
  if (trying !== perDay) return true;
  return trying === 0 && chosen !== 0;
}

/**
 * What the popover's Use sets, and whether Keep stands beside it: a tried
 * pace, else the last seven days' where none is chosen (AFK-10591). Null
 * where there is nothing to use.
 */
export function paceOffer(trying: number | null, perDay: number, chosen: number | null): { usd: number; keep: boolean } | null {
  if (trying !== null && triedOffers(trying, perDay, chosen)) return { usd: trying, keep: true };
  if (chosen === null && perDay > 0) return { usd: cents(perDay), keep: false };
  return null;
}

/**
 * The last seven days against a week at the pace shown (AFK-3595): what
 * was spent on todos and on no todo, what is left of the week's figure,
 * each part of the gauge as a share of the larger of the two, and the
 * figure itself in words, "$12,170 of $17,500 a week".
 */
export function sevenDays(view: Pick<PaceView, "sevenDays">, perDay: number) {
  const { todosUsd, overheadUsd } = view.sevenDays;
  const spent = todosUsd + overheadUsd;
  const week = 7 * perDay;
  const left = Math.max(week - spent, 0);
  const whole = Math.max(week, spent);
  const share = (n: number) => (whole > 0 ? n / whole : 0);
  return {
    todosUsd,
    overheadUsd,
    left,
    shares: { todos: share(todosUsd), overhead: share(overheadUsd) },
    figure: week > 0 ? `${dollars(spent)} of ${dollars(week)} a week` : `${dollars(spent)} spent`,
    label: week > 0 ? `${dollars(spent)} of ${dollars(week)} a week spent in the last 7 days` : `${dollars(spent)} spent in the last 7 days`,
  };
}

/** A day as the Plan's done-by column says it: "Mon 2 Nov". */
function day(iso: string): string {
  return format(new Date(iso), "EEE d MMM");
}

/**
 * The dates a tried pace moves (AFK-3595): each placed row, in order, whose
 * done-by falls on another day at the tried pace than at its own, with
 * both. A row the schedule doesn't finish within its reach reads "Later".
 */
export function movedDates(view: Pick<PaceView, "now" | "tried" | "placed">): { key: string; name: string; was: string; is: string }[] {
  const own = view.now;
  const tried = view.tried;
  if (!own || !tried) return [];
  const out: { key: string; name: string; was: string; is: string }[] = [];
  for (const row of view.placed) {
    const a = own.rowEnds[row.key];
    const b = tried.rowEnds[row.key];
    if (!a && !b) continue;
    const was = a ? day(a) : "Later";
    const is = b ? day(b) : "Later";
    if (was !== is) out.push({ key: row.key, name: row.name, was, is });
  }
  return out;
}

/**
 * Where the cell, not the pace, is what limits the product (AFK-1445, on
 * Laurence's call): what its cell spends a day with the slots its schedule
 * runs full, said when the pace shown is above it. Where those are what its
 * Dos filled over the 14 days, below its count (AFK-3122), the line says so,
 * since the count is not the figure its dollars came from. Null otherwise.
 */
export function cellLimit(view: Pick<PaceView, "productName" | "cell">, perDay: number): string | null {
  const cell = view.cell;
  if (!cell || !(perDay > cell.fullUsdPerDay)) return null;
  const spend = `${view.productName} can spend about ${dollars(cell.fullUsdPerDay)} a day: a higher pace changes nothing.`;
  if (cell.used < cell.slots) return `Over the last 14 days ${cell.name} has averaged about ${cell.used} ${cell.used === 1 ? "Do" : "Dos"} at once. At that, ${spend}`;
  return `At ${cell.slots} at once on ${cell.name}, ${spend}`;
}

/**
 * Where a repo's lander, not the cell, is what limits the product
 * (AFK-2472, the lander's limit board): what it keeps up with a day, one
 * landing at a time, said when that is below the cell's limit and the pace
 * shown is above it. It takes `cellLimit`'s place, so only one of the two
 * shows; with no cell, nothing else limits the product, so it shows. Null
 * otherwise.
 */
export function landerLimit(view: Pick<PaceView, "cell" | "lander">, perDay: number): string | null {
  const lander = view.lander;
  if (!lander || !(perDay > lander.usdPerDay)) return null;
  if (view.cell && !(lander.usdPerDay < view.cell.fullUsdPerDay)) return null;
  return `${lander.repo}'s lander lands one change at a time, about ${lander.minutes} ${lander.minutes === 1 ? "minute" : "minutes"} each, so it keeps up with about ${dollars(lander.usdPerDay)} a day: a higher pace only lengthens the queue.`;
}

/**
 * Where the subscription pool, not the pace, is what limits the product
 * (AFK-3149, P6 of AFK-3123's plan): what its subscriptions refill a day,
 * said when the pool holds the product's first new start at the pace shown.
 * The pool's aggregate, naming no other client or product. It takes the
 * lander's and the cell's place, so only one limit shows. Null otherwise.
 * A pool of Kiro seats says "Your Kiro seat refills … on it" or "Your Kiro
 * seats refill … on them", and one with seats and subscriptions "Your
 * model accounts refill" (AFK-10678). Where nothing in the pool refills
 * (a seat with no cap, or every account held for good), it names no figure
 * and no account, and says the hold's own clause as a sentence of its own
 * (AFK-10883), adding no stop where the clause ends in one.
 */
export function poolLimit(view: Pick<PaceView, "poolRefillPerDay" | "poolAccounts">, shown: Pick<PaceHorizon, "poolHold"> | null): string | null {
  if (!shown?.poolHold || view.poolRefillPerDay === null) return null;
  if (!(view.poolRefillPerDay > 0)) return `${asSentence(shown.poolHold.clause)} A higher pace changes nothing.`;
  const { noun, one } = refillers(view.poolAccounts);
  return `${noun} ${one ? "refills" : "refill"} about ${dollars(view.poolRefillPerDay)} a day for every product on ${one ? "it" : "them"}: a higher pace changes nothing.`;
}

/** Who refills a pool, as `poolLimit` names them: "Your subscriptions" unless it counts a Kiro seat, and whether it is one account. */
function refillers(accounts: PaceView["poolAccounts"]): { noun: string; one: boolean } {
  if (!accounts || !(accounts.seats > 0)) return { noun: "Your subscriptions", one: false };
  return { noun: `Your ${meterNoun(accounts)}`, one: accounts.accounts === 1 };
}

/** A clause as a sentence of its own: its first letter capitalised, and a stop where it ends in none. */
function asSentence(clause: string): string {
  const s = clause.trim();
  const capped = `${s.charAt(0).toUpperCase()}${s.slice(1)}`;
  return /[.!?]$/.test(capped) ? capped : `${capped}.`;
}
