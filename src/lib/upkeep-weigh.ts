import type { UpkeepLikelihood } from "./domain/delivery-chains";
import type { TodoSize } from "./domain/todos";

/**
 * Upkeep weighed by likelihood as well as tier (AFK-2930, Part B of
 * AFK-2908's plan). The Delivery lead scores each upkeep todo; the order
 * follows from the scores here, in code, so it holds whatever the lead
 * writes (AFK-89: a bar the actor grades itself against doesn't hold).
 * Pure and store-free: `order_upkeep` and the expiry sweep read these.
 *
 * The floor, expiry and likelihood-first ordering are inert on a product
 * until its accepted Balance standard carries the amendment's section
 * (`namesFloor`), so the accepted standard is what governs: amended out,
 * they go off again. Tiers 1 and 2 go first either way, as every standard
 * drafted from the role's briefing already says. Size-first within a step
 * (AFK-6888) switches on the same way, by `SIZE_FIRST` (`sizesFirst`), and
 * so does an entry the lead marks as heading its tier (AFK-7255), by
 * `CLOSING_WINDOW` (`headsTiers`).
 */

/** Most likely first. */
export const LIKELIHOODS = ["certain", "often", "rare", "unseen"] as const satisfies readonly UpkeepLikelihood[];

/** The heading of the amendment's section: the floor is on once the accepted standard carries it. */
export const FLOOR_HEADING = "Likelihood, the floor and expiry";

/** How long a todo stands below the floor before the sweep closes it. */
export const UPKEEP_EXPIRY_MS = 21 * 24 * 3_600_000;

/** `closed_by` on a todo the expiry sweep closed. */
export const UPKEEP_EXPIRY_CLOSER = "upkeep_floor";

/**
 * The words that put the floor on the Delivery lead's score at any
 * likelihood (AFK-7258): a standard whose floor section carries them has
 * the platform close, until it is seen again, an upkeep todo the lead
 * scores tier 6 or 7, as the filing floor holds a finder's.
 */
export const FLOOR_ANY_LIKELIHOOD = "tier 6 or 7 at any likelihood";

/**
 * The words that put the smaller todo first within a step (AFK-6887,
 * AFK-6888): a standard whose floor section carries them has the platform
 * fill each later tier's slots smallest first, by afk's size reading.
 */
export const SIZE_FIRST = "the smaller todo comes first";

/**
 * The words that let the lead put an entry at the head of its tier
 * (AFK-7186, AFK-7255): a standard that carries them keeps a proof with a
 * closing window, which the lead marks `heads`, ahead of the rest of its
 * tier, in the lead's order.
 */
export const CLOSING_WINDOW = "a proof with a closing window";

/** Smallest first; a todo afk has not sized yet counts as M. */
const SIZE_RANK: Record<TodoSize, number> = { S: 0, M: 1, L: 2, XL: 3 };

/** Whether a standard's text carries the amendment's section, as a heading of its own. */
export function namesFloor(standard: string): boolean {
  return /^#{1,6}\s*(?:\d+\.\s*)?Likelihood, the floor and expiry\s*$/im.test(standard);
}

/**
 * Whether a standard's floor reads the lead's score at any likelihood
 * (AFK-7258): it names the floor, and carries `FLOOR_ANY_LIKELIHOOD`.
 * Until it does, the floor holds only rare and unseen, as before.
 */
export function floorReadsScore(standard: string): boolean {
  return namesFloor(standard) && standard.replace(/\s+/g, " ").toLowerCase().includes(FLOOR_ANY_LIKELIHOOD);
}

/**
 * Whether a standard takes the smaller todo first within a step (AFK-6888):
 * it names the floor, and carries `SIZE_FIRST`. Until it does, a tier's
 * slots fill by likelihood then oldest, as before.
 */
export function sizesFirst(standard: string): boolean {
  return namesFloor(standard) && standard.replace(/\s+/g, " ").toLowerCase().includes(SIZE_FIRST);
}

/**
 * Whether a standard lets the lead head a tier (AFK-7255): it names the
 * floor, and carries `CLOSING_WINDOW`, bold or not. Until it does, `heads`
 * moves nothing.
 */
export function headsTiers(standard: string): boolean {
  return namesFloor(standard) && standard.replace(/\*/g, "").replace(/\s+/g, " ").toLowerCase().includes(CLOSING_WINDOW);
}

/** Tiers 6 and 7 at rare or unseen: never ordered, and closed after 21 days. */
export function belowFloor(tier: number, likelihood: UpkeepLikelihood): boolean {
  return tier >= 6 && (likelihood === "rare" || likelihood === "unseen");
}

/** The order's `why`, naming the score so Backlog's *Why it's here* shows it. */
export function scoredWhy(tier: number, likelihood: UpkeepLikelihood, why: string): string {
  return `Tier ${tier}, ${likelihood}: ${why}`;
}

export interface ScoredEntry {
  todoId: string;
  ref: string;
  tier: number;
  likelihood: UpkeepLikelihood;
  /** afk's size reading for the todo, null where it has none yet (read as M): first within a tier where the standard takes the smaller todo first. */
  size: TodoSize | null;
  /** The lead marked it as heading its tier, as a proof with a closing window (AFK-7255): first in its tier where the standard lets it. */
  heads?: boolean;
  /** When it was filed: the tie-break. */
  createdAt: string;
  why: string;
}

/**
 * Upkeep's order from the lead's (AFK-2930). Tiers 1 and 2 come first, in
 * tier order, keeping the lead's order within each (a security tier runs by
 * severity, which no score carries). After them the lead's interleave of
 * tiers stands, slot by slot. Where the standard names the floor, each
 * tier's slots are filled by likelihood then oldest, and a todo below the
 * floor is dropped; where it also takes the smaller todo first (`bySize`,
 * AFK-6888), they are filled smallest first, then by likelihood, then
 * oldest. Where it also lets the lead head a tier (`heads`, AFK-7255), the
 * entries the lead marked go first in their tier, in the lead's order,
 * ahead of the rest of it. Where it doesn't name the floor yet, the rest
 * stands as the lead wrote it.
 */
export function sequenceUpkeep<T extends ScoredEntry>(entries: readonly T[], weighs: boolean, bySize = false, heads = false): { ordered: T[]; dropped: T[] } {
  const dropped = weighs ? entries.filter((e) => belowFloor(e.tier, e.likelihood)) : [];
  const kept = entries.filter((e) => !dropped.includes(e));
  const urgent = kept.filter((e) => e.tier <= 2).sort((a, b) => a.tier - b.tier);
  const rest = kept.filter((e) => e.tier > 2);
  if (!weighs) return { ordered: [...urgent, ...rest], dropped };
  const rank = (l: UpkeepLikelihood) => LIKELIHOODS.indexOf(l);
  const sized = (e: T) => (bySize ? SIZE_RANK[e.size ?? "M"] : 0);
  const headed = (e: T) => (heads && e.heads ? 0 : 1);
  const lead = (e: T) => (heads && e.heads ? rest.indexOf(e) : 0);
  const byTier = new Map<number, T[]>();
  for (const e of rest) byTier.set(e.tier, [...(byTier.get(e.tier) ?? []), e]);
  for (const list of byTier.values()) {
    list.sort((a, b) => headed(a) - headed(b) || lead(a) - lead(b) || sized(a) - sized(b) || rank(a.likelihood) - rank(b.likelihood) || a.createdAt.localeCompare(b.createdAt) || a.ref.localeCompare(b.ref));
  }
  return { ordered: [...urgent, ...rest.map((e) => byTier.get(e.tier)!.shift()!)], dropped };
}

/**
 * Since when a todo stands below the floor, as this score records it, or
 * null where it doesn't. Its clock carries on from the score before only
 * where that one was below the floor too and the todo is unmoved since:
 * an edit (a "Seen again" line, or a change) restarts it, and so does a
 * reopen, a thaw, a surfacing or leaving Activity, which stamp `rankedAt` (AFK-5676).
 * `movedAt` is the later of the two, as `touchedAt` reads it.
 */
export function belowFloorSince(
  score: { tier: number; likelihood: UpkeepLikelihood },
  context: { weighs: boolean; needed: boolean; movedAt: string; before: { scoredAt: string; belowFloorSince: string | null } | null },
  now: string,
): string | null {
  if (!context.weighs || context.needed || !belowFloor(score.tier, score.likelihood)) return null;
  const before = context.before;
  if (before?.belowFloorSince && context.movedAt <= before.scoredAt) return before.belowFloorSince;
  return now;
}

/** The closing line an expired todo carries. */
export function expiryLine(since: string, tier: number, likelihood: UpkeepLikelihood): string {
  return `Closed as won't do by upkeep's expiry: below upkeep's floor since ${since.slice(0, 10)}: tier ${tier}, likelihood ${likelihood}, scored by the Delivery lead. Reopen it if it still matters; a "Seen again" line restarts its clock.`;
}

/**
 * The section the amendment adds (AFK-2930), word for word, as the tell
 * carries it to each Delivery lead. Its heading is `FLOOR_HEADING`.
 */
export const FLOOR_SECTION = `## ${FLOOR_HEADING}

Score each upkeep todo's likelihood beside its tier, from the evidence its finder gave and any "Seen again" lines:
- **certain**: every use, landing or session meets it. A lapse, deadline or expiry on a known date is certain: every use after the date meets it.
- **often**: seen more than once, or on a common path.
- **rare**: needs an unusual state, size or load.
- **unseen**: inferred from reading, never observed.

- **Within a step**, the more likely todo comes first, then the oldest filed. *Why: a tier says how much a thing hurts, and likelihood how often it does.*
- **Tiers 1 and 2 go first whatever their likelihood.** *Why: a line-stopper or a real security finding is urgent however seldom it bites.*
- **The floor:** a todo in ${FLOOR_ANY_LIKELIHOOD} is never ordered: the platform closes it as won't do, held below upkeep's floor until a finder meets it again and reopens it. A todo an open todo needs is never below the floor. *Why: debt one module pays, or polish, costs a Do more than it returns until someone meets it again.*
- **Seen again:** a todo reopened out of the floor is ordered as any other, except one still in tier 6 or 7 at rare or unseen, which is never ordered. *Why: a finding met again has earned its look, but one still seldom met has not.*
- **Expiry:** a todo reopened out of the floor that stands in tier 6 or 7 at rare or unseen for 21 days is closed as won't do by the platform, with its reason ("below upkeep's floor since …: tier N, likelihood X"). Any person can reopen it. A "Seen again" line written after its score raises its likelihood and restarts its clock. *Why: a team lets most findings go, and one that matters is seen again.*
- **No ageing:** age alone never moves a todo up a tier. *Why: ageing ordered every todo in the end, so nothing was ever let go.*`;
