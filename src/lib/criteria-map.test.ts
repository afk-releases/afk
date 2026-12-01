import { describe, expect, it } from "vitest";
import { CRITERIA_MAP_MAX, criteriaMapLines, criteriaMapRefusal, criteriaNumbers } from "./criteria-map";

/** A Do's criteria map against the todo's numbered criteria (AFK-10641). */
const CRITERIA = [
  "1. The ask takes a map.",
  "2) An incomplete map is refused; rule 1.2's floor names it.",
  "  3. The brief shows it.",
  "Journey: none — 4. is not a criterion here.",
  "No journey: nothing a person sees.",
].join("\n");

const entry = (n: number) => ({ n, shownBy: `case ${n}`, atBase: `case ${n} failed at its first expect` });

describe("the numbered criteria (AFK-10641)", () => {
  it("reads each line opening with a whole number and a dot or bracket, once, and nothing else", () => {
    expect(criteriaNumbers(CRITERIA)).toEqual([1, 2, 3]);
    expect(criteriaNumbers("1.2's floor holds\n10. tenth")).toEqual([10]);
    expect(criteriaNumbers("1. one\n1. one again")).toEqual([1]);
    expect(criteriaNumbers(null)).toEqual([]);
    expect(criteriaNumbers("Done when the page loads.")).toEqual([]);
  });
});

describe("the map's refusal (AFK-10641)", () => {
  it("passes a map with one entry for each numbered criterion, in any order", () => {
    expect(criteriaMapRefusal("AFK-1", CRITERIA, [entry(3), entry(1), entry(2)])).toBeNull();
  });

  it("names each number with no entry, each it lacks, and each given twice, at once", () => {
    const why = criteriaMapRefusal("AFK-1", CRITERIA, [entry(1), entry(1), entry(4), entry(7)])!;
    expect(why).toContain("numbered acceptance criteria (1, 2, 3)");
    expect(why).toContain("no entry for criteria 2, 3");
    expect(why).toContain("4, 7 are no criteria of AFK-1");
    expect(why).toContain("1 has more than one entry");
    expect(why).toContain("No Verify was asked for.");
  });

  it("asks for the map where the criteria are numbered and none came", () => {
    expect(criteriaMapRefusal("AFK-1", CRITERIA, undefined)).toMatch(/^AFK-1's acceptance criteria are numbered \(1, 2, 3\), so its Verify ask needs `criteria`/);
    expect(criteriaMapRefusal("AFK-1", CRITERIA, [])).toContain("no entry for criteria 1, 2, 3");
  });

  it("needs no map where the criteria have no numbered line, and refuses entries there", () => {
    expect(criteriaMapRefusal("AFK-1", "Done when the page loads.", undefined)).toBeNull();
    expect(criteriaMapRefusal("AFK-1", null, [])).toBeNull();
    expect(criteriaMapRefusal("AFK-1", null, [entry(1)])).toMatch(/have no numbered line, so its Verify ask takes no criteria map/);
  });

  it("refuses a map past the proof's own size", () => {
    const big = [1, 2, 3].map((n) => ({ n, shownBy: "x".repeat(2_000), atBase: "y".repeat(2_000) }));
    expect(JSON.stringify(big.slice(0, 2)).length).toBeLessThan(CRITERIA_MAP_MAX);
    const many = Array.from({ length: 6 }, (_, i) => ({ ...big[0], n: i + 1 }));
    const six = Array.from({ length: 6 }, (_, i) => `${i + 1}. criterion`).join("\n");
    expect(criteriaMapRefusal("AFK-1", six, many)).toMatch(/the map runs to 24,\d{3} characters, past the 20,000/);
    expect(criteriaMapRefusal("AFK-1", CRITERIA, big)).toBeNull();
  });
});

describe("the map's lines", () => {
  it("lists each entry in the criteria's order", () => {
    expect(criteriaMapLines([entry(2), entry(1)])).toEqual(["1. shown by: case 1 — at the base: case 1 failed at its first expect", "2. shown by: case 2 — at the base: case 2 failed at its first expect"]);
  });
});
