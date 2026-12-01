/**
 * A milestone's date (AFK-3146, decision 14 of AFK-3123's plan): when the
 * schedule (`projection.ts`) finishes the milestone todo itself, at the pace
 * shown or tried, so it moves with the pace's what-if as the bars do.
 *
 * - **Counts on you.** Where a need under it waits on you, as the strip's
 *   own count says it (an open ask, or a stored question card), the date
 *   names the first in its walk, deepest need first, and how many more.
 * - **No date yet.** Where the schedule never reaches it, it names the
 *   first need that is the cause: one the schedule gives no date, none of
 *   whose own open needs explains that, and something of its own keeps out
 *   of the schedule, with why (iced, stopped, waiting, on another product,
 *   in no order), and how many more such causes there are. Where the
 *   milestone itself is left out, it says that of it; where every such need
 *   is in an order the schedule never gets to the end of (a cell that runs
 *   nothing), that it is past where the schedule reaches.
 *
 * Worked out from what `keptMilestones` keeps for every reader, then cut
 * for one: a need on a product the reader can't see is never named, nor is
 * its product, and why it is out is said in a word that holds nothing of it.
 */

/** A need under a milestone, as its date reads it. */
export interface DateNeed {
  ref: string;
  productId: string;
  /** Its own open needs under the milestone, by ref. */
  needs: readonly string[];
  /** Why the schedule leaves it out, where its own standing says (`outWords`); null where nothing of its own does. */
  out: string | null;
  /** The same, as a reader who can't see its product is told it: a word that carries none of its content, no day, condition or name. */
  outUnseen: string | null;
  /** In its product's order, so the schedule takes it, however late. */
  inOrder: boolean;
  /** An Ops policy amendment or ask: the schedule clears it after the median ask, and gives it no date of its own. */
  ask: boolean;
  /** It waits on you: an open ask, or a stored question card. */
  yours: boolean;
}

/** A milestone as its date reads it: its own standing, and its open needs, deepest first. */
export interface DateInput {
  ref: string;
  productId: string;
  /** Why the schedule leaves the milestone itself out, where its standing says. */
  out: string | null;
  /** Whether its product's order has it in a placed row, its own or a higher item's (AFK-3591). */
  inLane: boolean;
  walk: readonly DateNeed[];
}

/** A need as a date names it: its ref, null on a product the reader can't see. */
export type NamedNeed = { ref: string | null; more: number };

/**
 * The date as one reader is sent it:
 * - `at`: when the schedule finishes it, an instant, and the first need of
 *   yours it counts on, where one does;
 * - `none`: the schedule never reaches it. `why` names the cause, `itself`
 *   where it is the milestone's own standing, `words` its predicate
 *   ("is iced"); null where there is no pace yet, so no schedule at all.
 */
export type MilestoneDate =
  | { kind: "at"; at: string; yours: NamedNeed | null }
  | { kind: "none"; why: (NamedNeed & { itself: boolean; words: string }) | null };

/** How the date reads one need: where the schedule ends it, null where it never does; whether the reader sees its product; the product's name. */
export interface DateReads {
  endOf: (ref: string, productId: string) => string | null;
  sees: (productId: string) => boolean;
  nameOf: (productId: string) => string | null;
}

/** The milestone's date at the schedule `reads` give, at `perDay` dollars a day. */
export function milestoneDate(m: DateInput, perDay: number, reads: DateReads): MilestoneDate {
  if (!(perDay > 0)) return { kind: "none", why: null };
  const name = (n: DateNeed): string | null => (reads.sees(n.productId) ? n.ref : null);
  const end = reads.endOf(m.ref, m.productId);
  if (end !== null) {
    const yours = m.walk.filter((n) => n.yours);
    return { kind: "at", at: end, yours: yours.length > 0 ? { ref: name(yours[0]), more: yours.length - 1 } : null };
  }
  if (m.out !== null) return { kind: "none", why: { ref: m.ref, more: 0, itself: true, words: m.out } };
  // Work the schedule never ends; an ask is cleared by the schedule without a date of its own.
  const unreached = m.walk.filter((n) => !n.ask && reads.endOf(n.ref, n.productId) === null);
  const refs = new Set(unreached.map((n) => n.ref));
  const causes = unreached.filter((n) => !n.needs.some((r) => refs.has(r)) && (n.out !== null || !n.inOrder));
  if (causes.length === 0) {
    return { kind: "none", why: { ref: m.ref, more: 0, itself: true, words: m.inLane ? "is past where the schedule reaches" : "is in no order" } };
  }
  const first = causes[0];
  const seen = reads.sees(first.productId);
  const other = first.productId !== m.productId;
  // A need out of the reader's sight says nothing of its own: a wait's condition, a secret's name or a commit is its board's content.
  const words = seen
    ? (first.out ?? (other ? `is on ${reads.nameOf(first.productId) ?? "another product"}, outside this schedule` : "is in no order"))
    : (first.outUnseen ?? "is outside this schedule");
  return { kind: "none", why: { ref: name(first), more: causes.length - 1, itself: false, words } };
}
