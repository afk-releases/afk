/**
 * What a GetUsageLimits answer says of a seat beside its credits used, its
 * allowance and its reset (AFK-10905), under Kiro's own field names, as
 * kiro-cli 3.2.1's engine's schema has them (`GetUsageLimitsResponse`,
 * `UsageBreakdown`, `FreeTrialInfo`, `Bonus`, `OverageCredit`). A field Kiro
 * leaves out is absent, never a zero or a plan. `userInfo`, which names the
 * person, is never read.
 */
export interface KiroSeatFacts {
  /** `subscriptionInfo`: `type` is KIRO_FREE, KIRO_PRO, KIRO_PRO_PLUS, KIRO_PRO_MAX or KIRO_POWER where Kiro names one. */
  subscription?: { type?: string; subscriptionTitle?: string; overageCapability?: string; upgradeCapability?: string };
  /** `overageConfiguration.overageStatus`: ENABLED or DISABLED. */
  overageStatus?: string;
  currentOverages?: number;
  currentOveragesWithPrecision?: number;
  overageRate?: number;
  overageCharges?: number;
  overageCap?: number;
  overageCapWithPrecision?: number;
  currency?: string;
  /** POOLED or NON_POOLED. */
  dimensionType?: string;
  /** `freeTrialInfo`, the trial credits a first upgrade brings. */
  freeTrial?: KiroGrant & { status?: string };
  /** `bonuses`, every one Kiro lists, whatever its status. */
  bonuses?: (KiroGrant & { status?: string; name?: string })[];
  /** `overageCredits`, the add-on packs, every one Kiro lists. */
  addOns?: KiroGrant[];
}

/** One grant of credits beside the allowance: its used figure and its size, each with Kiro's `WithPrecision` twin where it gives one, and its expiry as an ISO instant. */
export interface KiroGrant {
  currentUsage?: number;
  currentUsageWithPrecision?: number;
  usageLimit?: number;
  usageLimitWithPrecision?: number;
  expiresAt?: string;
}
