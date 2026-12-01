import { describe, expect, it } from "vitest";
import type { KiroSeatFacts } from "./domain/kiro-seat";
import { kiroSeatLine } from "./kiro-seat-words";

/* AFK-10905: the line under a Kiro account's credits on Settings › Model accounts, in the words of AFK-10870's plan's *Screens*. */

const NOW = new Date(2026, 10, 27, 12).getTime();
const day = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12).toISOString();

describe("a Kiro seat's line", () => {
  it("names each plan Kiro maps, a pooled seat whatever its type, and Kiro's own title for one afk doesn't map", () => {
    const plan = (type: string, title?: string) => kiroSeatLine({ subscription: { type, ...(title ? { subscriptionTitle: title } : {}) } }, NOW);
    expect(["KIRO_FREE", "KIRO_PRO", "KIRO_PRO_PLUS", "KIRO_PRO_MAX", "KIRO_POWER"].map((t) => plan(t, "ignored"))).toEqual(["Kiro Free", "Kiro Pro", "Kiro Pro+", "Kiro Pro Max", "Kiro Power"]);
    expect(kiroSeatLine({ subscription: { type: "KIRO_PRO" }, dimensionType: "POOLED" }, NOW)).toBe("Pooled Kiro seat");
    expect(kiroSeatLine({ dimensionType: "POOLED" }, NOW)).toBe("Pooled Kiro seat");
    expect(plan("KIRO_ENTERPRISE_X", "Kiro Enterprise")).toBe("Kiro Enterprise");
    // An unmapped type with no title of Kiro's names no plan.
    expect(plan("KIRO_ENTERPRISE_X")).toBeNull();
  });

  it("says overage on or off, and nothing where Kiro leaves it out", () => {
    expect(kiroSeatLine({ subscription: { type: "KIRO_PRO" }, overageStatus: "ENABLED" }, NOW)).toBe("Kiro Pro · overage on");
    expect(kiroSeatLine({ subscription: { type: "KIRO_PRO" }, overageStatus: "DISABLED" }, NOW)).toBe("Kiro Pro · overage off");
    expect(kiroSeatLine({ subscription: { type: "KIRO_PRO" } }, NOW)).toBe("Kiro Pro");
  });

  it("says each kind of credit left with its expiry as a date: one grant, several summed, and one with no expiry", () => {
    expect(kiroSeatLine({ freeTrial: { status: "ACTIVE", usageLimit: 500, currentUsage: 0, expiresAt: day(2027, 11, 26) } }, NOW)).toBe("500 trial credits left, expiring 26 Nov 2027");
    expect(
      kiroSeatLine({ addOns: [{ usageLimit: 125, currentUsage: 25, expiresAt: day(2027, 3, 1) }, { usageLimit: 125, currentUsage: 0, expiresAt: day(2027, 1, 3) }] }, NOW),
    ).toBe("225 add-on credits left, the first expiring 3 Jan 2027");
    expect(kiroSeatLine({ bonuses: [{ status: "ACTIVE", usageLimit: 40 }] }, NOW)).toBe("40 bonus credits left");
    // The precise figures first, as formatCredits writes them.
    expect(kiroSeatLine({ addOns: [{ usageLimit: 125, usageLimitWithPrecision: 125, currentUsage: 1, currentUsageWithPrecision: 1.5 }] }, NOW)).toBe("123.5 add-on credits left");
  });

  it("leaves out a kind with none left, a grant that isn't active or has expired, and a spent pack", () => {
    const seat: KiroSeatFacts = {
      subscription: { type: "KIRO_PRO" },
      freeTrial: { status: "EXPIRED", usageLimit: 500, currentUsage: 0 },
      bonuses: [
        { status: "EXHAUSTED", usageLimit: 20, currentUsage: 20 },
        { status: "ACTIVE", usageLimit: 20, currentUsage: 0, expiresAt: day(2026, 11, 1) },
      ],
      addOns: [{ usageLimit: 125, currentUsage: 125, expiresAt: day(2027, 1, 3) }, { usageLimit: 100, currentUsage: 0, expiresAt: day(2027, 6, 1) }],
    };
    // One pack left of two, so it reads as one grant.
    expect(kiroSeatLine(seat, NOW)).toBe("Kiro Pro · 100 add-on credits left, expiring 1 Jun 2027");
  });

  it("gives no line with no reading, or a reading that names none of its pieces", () => {
    expect(kiroSeatLine(undefined, NOW)).toBeNull();
    expect(kiroSeatLine({}, NOW)).toBeNull();
    expect(kiroSeatLine({ currency: "USD", overageRate: 0.04, dimensionType: "NON_POOLED", subscription: { overageCapability: "OVERAGE_CAPABLE" } }, NOW)).toBeNull();
  });

  it("writes the plan's longest line, in Kiro's spending order", () => {
    const seat: KiroSeatFacts = {
      subscription: { type: "KIRO_PRO_MAX" },
      overageStatus: "ENABLED",
      addOns: [{ usageLimit: 125, currentUsage: 0, expiresAt: day(2027, 1, 3) }, { usageLimit: 100, currentUsage: 0, expiresAt: day(2027, 5, 1) }],
      bonuses: [{ status: "ACTIVE", usageLimit: 40, currentUsage: 0, expiresAt: day(2027, 1, 3) }, { status: "ACTIVE", usageLimit: 20, currentUsage: 0, expiresAt: day(2027, 2, 1) }],
      freeTrial: { status: "ACTIVE", usageLimit: 500, currentUsage: 0, expiresAt: day(2027, 11, 26) },
    };
    expect(kiroSeatLine(seat, NOW)).toBe(
      "Kiro Pro Max · overage on · 500 trial credits left, expiring 26 Nov 2027 · 60 bonus credits left, the first expiring 3 Jan 2027 · 225 add-on credits left, the first expiring 3 Jan 2027",
    );
  });
});
