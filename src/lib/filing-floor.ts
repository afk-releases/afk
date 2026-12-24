import type { UpkeepLikelihood } from "./domain/delivery-chains";
import type { Product } from "./domain/products";
import { formatDay } from "./scheduled";
import { dayKey } from "./board-calendar";
import { UPKEEP_EXPIRY_CLOSER } from "./upkeep-weigh";

/**
 * Upkeep's filing floor (AFK-4686, lever B of AFK-4487's count). In the week
 * of 26 Oct to 2 Nov 2026, 78 of the 358 todos that went into afk's upkeep
 * scored tier 6 or 7 under the Balance standard, and 6 of them closed done.
 * So a finder that judges its finding tier 6 or 7 still files it, so
 * `search_todos` finds it, but closed as won't do at filing; a finder that
 * meets it again reopens it, and only then does it enter upkeep, where the
 * Delivery lead scores it as any other.
 *
 * The finder judges the tier (`add_todo`'s `tier`, a draft's), and the
 * platform holds it here, so the floor holds however the finder words its
 * body. The Delivery lead stays the scorer of everything in upkeep, and
 * where its accepted standard's floor reads every likelihood, its tier 6 or
 * 7 score holds an open upkeep todo the same way (AFK-7258,
 * `holdScoredUpkeep` in `delivery-lead-sweep.ts`).
 */

/** `closed_by` on a todo held at the filing floor. */
export const FILING_FLOOR_CLOSER = "filing_floor";

/**
 * The closers whose todo a finder's reopen puts back into upkeep: the filing
 * floor's, and upkeep's expiry's, since a finding the expiry let go that is
 * met again is the "seen again" the Balance standard's expiry waits for.
 */
export const HELD_FINDING_CLOSERS = [FILING_FLOOR_CLOSER, UPKEEP_EXPIRY_CLOSER] as const;

/** The Balance standard's tiers that a finder files closed: debt one module pays, UX findings and open measurements. */
export function belowFilingFloor(tier: number | null | undefined): boolean {
  return typeof tier === "number" && tier >= 6;
}

/**
 * Whether a filing on this product is held at the floor: a tier 6 or 7
 * finding, going to upkeep (no epic, incident or milestone), on a product
 * whose Delivery lead is on, since only there is upkeep scored by a Balance
 * standard's tiers.
 */
export function heldAtFilingFloor(
  product: Pick<Product, "rolesOn">,
  filing: { tier?: number | null; epic?: boolean; incident?: boolean; milestone?: boolean },
): boolean {
  return (
    belowFilingFloor(filing.tier) &&
    !filing.epic &&
    !filing.incident &&
    !filing.milestone &&
    product.rolesOn.includes("delivery_lead")
  );
}

/** The line a held finding's body opens with. */
export function filingFloorLine(tier: number, now = new Date()): string {
  return `**Held below upkeep's filing floor, ${formatDay(dayKey(now))}:** its finder judged it tier ${tier} under the Balance standard, so it was filed closed as won't do until it is seen again. A finder that meets it again reopens it with \`close_todo\` (\`reopen: true\`), which puts it in upkeep with a "Seen again" line; a fix much smaller than it that lands on its own is filed apart instead, naming it.`;
}

/** The line a todo held on the Delivery lead's score opens with (AFK-7258). */
export function scoredFloorLine(tier: number, likelihood: UpkeepLikelihood, now = new Date()): string {
  return `**Held below upkeep's filing floor, ${formatDay(dayKey(now))}:** the Delivery lead scored it tier ${tier}, likelihood ${likelihood} under the Balance standard, so it was closed as won't do until it is seen again. A finder that meets it again reopens it with \`close_todo\` (\`reopen: true\`), which puts it in upkeep with a "Seen again" line; a fix much smaller than it that lands on its own is filed apart instead, naming it.`;
}

/** A held finding's body: the floor's line first, then the finder's words. */
export function heldBody(tier: number, body: string, now = new Date()): string {
  const line = filingFloorLine(tier, now);
  return body.trim() ? `${line}\n\n${body}` : line;
}

/**
 * The dated line a finder's reopen appends to a held finding, with what it
 * saw where it said (AFK-5068). On a todo already open, or one reopened
 * plainly, `intoUpkeep` is false and the line holds only what it saw
 * (AFK-12212).
 */
export function seenAgainLine(by: string, now = new Date(), seen?: string, intoUpkeep = true): string {
  const said = [intoUpkeep ? "reopened into upkeep for the Delivery lead to score." : "", seen?.trim() ?? ""].filter(Boolean).join(" ");
  return `**Seen again by ${by}, ${formatDay(dayKey(now))}:** ${said}`;
}
