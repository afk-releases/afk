import { describe, expect, it } from "vitest";
import { parseOpsSchedule } from "./ops-schedule";
import { servingPlaces } from "./ops-wakes";
import type { OpsPolicyReading } from "./ops-wakes-types";

/** A reading of a policy with this block, at this status. */
function reading(block: string, status: OpsPolicyReading["status"]): OpsPolicyReading {
  const parsed = parseOpsSchedule("```ops-schedule\n" + block + "\n```")!;
  return { status, schedule: parsed.schedule, errors: parsed.errors };
}

/* AFK-2880: Releases' mark (AFK-2876) and the product manager's clause on
   goals in use read one decider of where a product serves people. */
describe("servingPlaces", () => {
  const block = "deliver: stg by do\ndeliver: prd-eu by ops_manager, ask\nserves: prd-eu";

  it("reads the serves: lines of an accepted policy", () => {
    expect(servingPlaces(reading(block, "accepted"))).toEqual(["prd-eu"]);
  });

  it("reads nothing from a policy not yet accepted, from serves: none, or from no policy", () => {
    expect(servingPlaces(reading(block, "unaccepted"))).toEqual([]);
    expect(servingPlaces(reading("serves: none", "accepted"))).toEqual([]);
    expect(servingPlaces({ status: "none", schedule: null, errors: [] })).toEqual([]);
    expect(servingPlaces(null)).toEqual([]);
  });
});
