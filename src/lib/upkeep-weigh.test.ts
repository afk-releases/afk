import { describe, expect, it } from "vitest";
import type { UpkeepLikelihood } from "./domain/delivery-chains";
import type { TodoSize } from "./domain/todos";
import { belowFloor, belowFloorSince, CLOSING_WINDOW, expiryLine, FLOOR_ANY_LIKELIHOOD, FLOOR_SECTION, floorReadsScore, headsTiers, namesFloor, scoredWhy, sequenceUpkeep, SIZE_FIRST, sizesFirst, type ScoredEntry } from "./upkeep-weigh";

let n = 0;
function entry(tier: number, likelihood: UpkeepLikelihood, createdAt = `2026-10-${String(10 + n).padStart(2, "0")}T00:00:00.000Z`, size: TodoSize | null = null): ScoredEntry {
  n++;
  return { todoId: `t${n}`, ref: `AFK-${n}`, tier, likelihood, size, createdAt, why: "why" };
}

describe("upkeep's order from the lead's scores (AFK-2930)", () => {
  it("puts the more likely todo first within a step, then the oldest, keeping the lead's interleave of tiers", () => {
    const oldRare = entry(3, "rare", "2026-10-01T00:00:00.000Z");
    const debt = entry(5, "often");
    const newOften = entry(3, "often", "2026-10-20T00:00:00.000Z");
    const oldOften = entry(3, "often", "2026-10-02T00:00:00.000Z");
    const { ordered } = sequenceUpkeep([oldRare, debt, newOften, oldOften], true);
    // The tiers' slots stay where the lead put them: 3, 5, 3, 3.
    expect(ordered.map((e) => e.tier)).toEqual([3, 5, 3, 3]);
    expect(ordered.map((e) => e.ref)).toEqual([oldOften.ref, debt.ref, newOften.ref, oldRare.ref]);
  });

  it("puts tiers 1 and 2 first whatever their likelihood, keeping the lead's order within each", () => {
    const certainDefect = entry(3, "certain");
    const unseenSecurityLow = entry(2, "unseen");
    const rareLineStopper = entry(1, "rare");
    const oftenSecurityHigh = entry(2, "often");
    for (const weighs of [true, false]) {
      const { ordered } = sequenceUpkeep([certainDefect, unseenSecurityLow, rareLineStopper, oftenSecurityHigh], weighs);
      expect(ordered.map((e) => e.ref)).toEqual([rareLineStopper.ref, unseenSecurityLow.ref, oftenSecurityHigh.ref, certainDefect.ref]);
    }
  });

  it("never orders a todo below the floor once the standard names it, and drops nothing before", () => {
    const tidy = entry(6, "unseen");
    const polish = entry(7, "rare");
    const seenPolish = entry(7, "often");
    const defect = entry(3, "rare");
    const weighed = sequenceUpkeep([tidy, polish, seenPolish, defect], true);
    expect(weighed.ordered.map((e) => e.ref)).toEqual([seenPolish.ref, defect.ref]);
    expect(weighed.dropped.map((e) => e.ref)).toEqual([tidy.ref, polish.ref]);
    const before = sequenceUpkeep([tidy, polish, seenPolish, defect], false);
    expect(before.ordered.map((e) => e.ref)).toEqual([tidy.ref, polish.ref, seenPolish.ref, defect.ref]);
    expect(before.dropped).toEqual([]);
  });

  it("has the floor at tiers 6 and 7 at rare or unseen, and nowhere else", () => {
    expect(belowFloor(6, "rare")).toBe(true);
    expect(belowFloor(7, "unseen")).toBe(true);
    expect(belowFloor(6, "often")).toBe(false);
    expect(belowFloor(5, "unseen")).toBe(false);
    expect(belowFloor(1, "unseen")).toBe(false);
  });

  it("names the score in the order's why", () => {
    expect(scoredWhy(3, "often", "a person meets it on every Inbox load")).toBe("Tier 3, often: a person meets it on every Inbox load");
  });
});

describe("the smaller todo first within a step (AFK-6888)", () => {
  it("fills a tier's slots smallest first, then by likelihood, then oldest, keeping the lead's interleave", () => {
    const bigCertain = entry(3, "certain", "2026-10-01T00:00:00.000Z", "L");
    const smallUnseen = entry(3, "unseen", "2026-10-20T00:00:00.000Z", "S");
    const debt = entry(5, "often", "2026-10-05T00:00:00.000Z", "XL");
    const unsizedRare = entry(3, "rare", "2026-10-03T00:00:00.000Z");
    const midOften = entry(3, "often", "2026-10-15T00:00:00.000Z", "M");
    const midOftenOlder = entry(3, "often", "2026-10-04T00:00:00.000Z", "M");
    const { ordered } = sequenceUpkeep([bigCertain, debt, smallUnseen, unsizedRare, midOften, midOftenOlder], true, true);
    expect(ordered.map((e) => e.tier)).toEqual([3, 5, 3, 3, 3, 3]);
    // S ahead of L however likely; among the Ms (an unsized todo reads as M) likelihood then age; the L last.
    expect(ordered.map((e) => e.ref)).toEqual([smallUnseen.ref, debt.ref, midOftenOlder.ref, midOften.ref, unsizedRare.ref, bigCertain.ref]);
  });

  it("leaves tiers 1 and 2 in the lead's order, and sizes nothing where the standard has no size rule", () => {
    const bigLineStopper = entry(1, "rare", "2026-10-01T00:00:00.000Z", "XL");
    const smallSecurity = entry(2, "unseen", "2026-10-02T00:00:00.000Z", "S");
    const bigSecurity = entry(2, "certain", "2026-10-03T00:00:00.000Z", "XL");
    const bigCertain = entry(3, "certain", "2026-10-04T00:00:00.000Z", "L");
    const smallUnseen = entry(3, "unseen", "2026-10-05T00:00:00.000Z", "S");
    const all = [bigSecurity, smallUnseen, bigCertain, smallSecurity, bigLineStopper];
    expect(sequenceUpkeep(all, true, true).ordered.map((e) => e.ref)).toEqual([bigLineStopper.ref, bigSecurity.ref, smallSecurity.ref, smallUnseen.ref, bigCertain.ref]);
    // Without the rule: likelihood then oldest, as before.
    expect(sequenceUpkeep(all, true).ordered.map((e) => e.ref)).toEqual([bigLineStopper.ref, bigSecurity.ref, smallSecurity.ref, bigCertain.ref, smallUnseen.ref]);
  });

  it("is switched on by the size rule's words in a standard that names the floor, and only there", () => {
    const withRule = FLOOR_SECTION.replace("the more likely todo comes first, then the oldest filed", `${SIZE_FIRST} by afk's size reading, then the more likely, then the oldest filed`);
    expect(sizesFirst(withRule)).toBe(true);
    expect(sizesFirst(withRule.replace("smaller todo comes", "smaller todo\n  Comes"))).toBe(true);
    expect(sizesFirst(FLOOR_SECTION)).toBe(false);
    // The words alone, with no floor section, switch nothing on.
    expect(sizesFirst(`## 4. Ties\n\nWithin a step, ${SIZE_FIRST}.`)).toBe(false);
  });
});

describe("a proof with a closing window heads its tier (AFK-7255)", () => {
  const headed = (e: ScoredEntry): ScoredEntry => ({ ...e, heads: true });

  it("puts the entries the lead marks first in their tier, in the lead's order, ahead of every older or smaller one", () => {
    const olderProof = entry(4, "certain", "2026-10-01T00:00:00.000Z", "S");
    const otherOlderProof = entry(4, "certain", "2026-10-02T00:00:00.000Z", "S");
    const rehearsalM = headed(entry(4, "certain", "2026-11-12T00:00:00.000Z", "M"));
    const rehearsalS = headed(entry(4, "certain", "2026-11-13T00:00:00.000Z", "S"));
    const defect = entry(3, "certain", "2026-10-03T00:00:00.000Z", "S");
    const lineStopper = entry(1, "rare", "2026-10-04T00:00:00.000Z", "XL");
    // The lead's interleave is 3, 4, 4, 4, 4 after tier 1, as the slots it wrote.
    const all = [lineStopper, defect, olderProof, rehearsalM, otherOlderProof, rehearsalS];
    const { ordered } = sequenceUpkeep(all, true, true, true);
    expect(ordered.map((e) => e.tier)).toEqual([1, 3, 4, 4, 4, 4]);
    // The lead named the M first, so it leads the S: the lead's order, not size, ranks headed entries.
    expect(ordered.map((e) => e.ref)).toEqual([lineStopper.ref, defect.ref, rehearsalM.ref, rehearsalS.ref, olderProof.ref, otherOlderProof.ref]);
  });

  it("moves nothing where the standard has no closing-window rule, as before", () => {
    const olderProof = entry(4, "certain", "2026-10-01T00:00:00.000Z", "S");
    const rehearsal = headed(entry(4, "certain", "2026-11-12T00:00:00.000Z", "S"));
    expect(sequenceUpkeep([rehearsal, olderProof], true, true).ordered.map((e) => e.ref)).toEqual([olderProof.ref, rehearsal.ref]);
    // Without the floor the lead's order stands anyway.
    expect(sequenceUpkeep([rehearsal, olderProof], false, false, true).ordered.map((e) => e.ref)).toEqual([rehearsal.ref, olderProof.ref]);
  });

  it("is switched on by the rule's words, bold or not, in a standard that names the floor, and only there", () => {
    const rule = "- **A proof with a closing window** goes at the head of its tier.";
    expect(CLOSING_WINDOW).toBe("a proof with a closing window");
    expect(headsTiers(`## 3. How the tiers interleave\n\n${rule}\n\n${FLOOR_SECTION}`)).toBe(true);
    expect(headsTiers(`${FLOOR_SECTION}\n\nA proof with a\n  closing window heads its tier.`)).toBe(true);
    expect(headsTiers(FLOOR_SECTION)).toBe(false);
    expect(headsTiers(`## 3. How the tiers interleave\n\n${rule}`)).toBe(false);
  });
});

describe("the floor's clock (AFK-2930)", () => {
  const now = "2026-10-26T12:00:00.000Z";
  const scoredAt = "2026-10-10T12:00:00.000Z";
  const below = { tier: 7, likelihood: "unseen" as const };

  it("marks nothing below the floor while the standard doesn't name it, or while an open todo needs it", () => {
    expect(belowFloorSince(below, { weighs: false, needed: false, movedAt: scoredAt, before: null }, now)).toBeNull();
    expect(belowFloorSince(below, { weighs: true, needed: true, movedAt: scoredAt, before: null }, now)).toBeNull();
    expect(belowFloorSince({ tier: 7, likelihood: "often" }, { weighs: true, needed: false, movedAt: scoredAt, before: null }, now)).toBeNull();
  });

  it("starts the clock at the first score below, carries it on while unedited, and restarts it after an edit", () => {
    expect(belowFloorSince(below, { weighs: true, needed: false, movedAt: scoredAt, before: null }, now)).toBe(now);
    const before = { scoredAt, belowFloorSince: "2026-10-01T00:00:00.000Z" };
    expect(belowFloorSince(below, { weighs: true, needed: false, movedAt: "2026-10-09T00:00:00.000Z", before }, now)).toBe(before.belowFloorSince);
    // Seen again after its score: a new clock.
    expect(belowFloorSince(below, { weighs: true, needed: false, movedAt: "2026-10-20T00:00:00.000Z", before }, now)).toBe(now);
  });

  it("says why an expired todo closed", () => {
    expect(expiryLine("2026-10-01T09:00:00.000Z", 6, "rare")).toContain("below upkeep's floor since 2026-10-01: tier 6, likelihood rare");
  });
});

describe("the amendment's section (AFK-2930)", () => {
  it("is what switches the floor on, by its heading, numbered or not", () => {
    expect(namesFloor(FLOOR_SECTION)).toBe(true);
    expect(namesFloor("# Balance\n\n## 5. Likelihood, the floor and expiry\n\nScore each…")).toBe(true);
    expect(namesFloor("## 4. Ties\n\nWithin a step, the oldest filed comes first. Nothing on likelihood or a floor here.")).toBe(false);
  });

  it("reads the lead's score at any likelihood only where the section carries the new floor wording (AFK-7258)", () => {
    expect(floorReadsScore(FLOOR_SECTION)).toBe(true);
    expect(floorReadsScore(FLOOR_SECTION.replace("## ", "## 4. ").replace(FLOOR_ANY_LIKELIHOOD, "Tier 6 or 7\n at  any likelihood"))).toBe(true);
    expect(floorReadsScore(FLOOR_SECTION.replace(FLOOR_ANY_LIKELIHOOD, "tier 6 or 7 at rare or unseen"))).toBe(false);
    // The words alone, with no floor section, switch nothing on.
    expect(floorReadsScore(`## 4. Ties\n\nA todo in ${FLOOR_ANY_LIKELIHOOD} waits.`)).toBe(false);
  });

  it("scores a lapse on a known date as certain, so expiry never closes a renewal before its date", () => {
    expect(FLOOR_SECTION).toContain("A lapse, deadline or expiry on a known date is certain");
  });
});
