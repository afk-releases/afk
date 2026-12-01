import { format } from "date-fns/format";
import type { KiroGrant, KiroSeatFacts } from "./domain/kiro-seat";
import { formatCredits } from "./spend-format";

/**
 * The line under a Kiro account's credits on Settings › Model accounts
 * (AFK-10905), in the words AFK-10870's plan gives under *Screens*: the
 * seat's plan, its overage, and each kind of credit it has left beside its
 * allowance, in Kiro's spending order, joined by " · ". Each piece shows
 * only where Kiro said it, so a reading that names none of them has no line.
 */

/** Kiro's own plan types, as the line names them. */
const PLANS: Record<string, string> = {
  KIRO_FREE: "Kiro Free",
  KIRO_PRO: "Kiro Pro",
  KIRO_PRO_PLUS: "Kiro Pro+",
  KIRO_PRO_MAX: "Kiro Pro Max",
  KIRO_POWER: "Kiro Power",
};

/** The plan: a pooled seat whatever its type, then a type afk maps, then Kiro's own title. */
function planOf(seat: KiroSeatFacts): string | null {
  if (seat.dimensionType === "POOLED") return "Pooled Kiro seat";
  const type = seat.subscription?.type;
  return (type && PLANS[type]) || seat.subscription?.subscriptionTitle || null;
}

function overageOf(seat: KiroSeatFacts): string | null {
  return seat.overageStatus === "ENABLED" ? "overage on" : seat.overageStatus === "DISABLED" ? "overage off" : null;
}

/** What a grant has left, its precise figures first; null where Kiro gave no size. */
function leftOf(g: KiroGrant): number | null {
  const limit = g.usageLimitWithPrecision ?? g.usageLimit;
  if (limit === undefined) return null;
  return limit - (g.currentUsageWithPrecision ?? g.currentUsage ?? 0);
}

/** One kind of credit left, summed over its grants still running, or null where none is left. */
function kindLine(kind: string, grants: KiroGrant[], now: number): string | null {
  const running = grants.filter((g) => !g.expiresAt || Date.parse(g.expiresAt) > now);
  const left = running.reduce((sum, g) => sum + Math.max(0, leftOf(g) ?? 0), 0);
  if (Math.round(left * 10) / 10 <= 0) return null;
  const counted = running.filter((g) => (leftOf(g) ?? 0) > 0);
  const [figure, noun] = formatCredits(left).split(" ");
  const expiries = counted.flatMap((g) => (g.expiresAt ? [Date.parse(g.expiresAt)] : []));
  const said = `${figure} ${kind} ${noun} left`;
  if (expiries.length === 0) return said;
  const first = format(new Date(Math.min(...expiries)), "d MMM yyyy");
  return counted.length > 1 ? `${said}, the first expiring ${first}` : `${said}, expiring ${first}`;
}

/** The whole line, or null where the seat's reading names none of its pieces. */
export function kiroSeatLine(seat: KiroSeatFacts | undefined, now: number): string | null {
  if (!seat) return null;
  const trial = seat.freeTrial?.status === "ACTIVE" ? [seat.freeTrial] : [];
  const bonuses = (seat.bonuses ?? []).filter((b) => b.status === "ACTIVE");
  const pieces = [
    planOf(seat),
    overageOf(seat),
    kindLine("trial", trial, now),
    kindLine("bonus", bonuses, now),
    kindLine("add-on", seat.addOns ?? [], now),
  ].filter((p): p is string => !!p);
  return pieces.length > 0 ? pieces.join(" · ") : null;
}
