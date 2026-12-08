import { describe, expect, it } from "vitest";
import { adoptsCodeHealth, codeHealthFactsOf, codeHealthTarget } from "./policies";

/** Where a product stands on Code health, read from its policies (AFK-11279). */
describe("adoptsCodeHealth", () => {
  it("reads a Code health section naming its starter version as adopted, and nothing else", () => {
    expect(adoptsCodeHealth("# Verification standard\n\n## Code health\n\nAdopted from afk's starter version 1.\n\n## Test shape\n")).toBe(true);
    expect(adoptsCodeHealth("# Verification standard\n\n## Test shape\n\nAdopted from afk's starter version 2.\n")).toBe(false);
    expect(adoptsCodeHealth("## Code health\n\nOur own words, from no starter.\n")).toBe(false);
  });
});

describe("codeHealthTarget", () => {
  const register = (rows: string) => `afk's qualities.\n\n| # | Quality | Target | Owner |\n|---|---|---|---|\n| Q1 | Page speed | A view's first content under 1 s at p95. | Tech lead |\n${rows}\ntargets: Q1 1 s p95\n`;

  it("reads the percentage the Code health row's Target opens with", () => {
    expect(codeHealthTarget(register("| Q15 | Code health | 98% of new or changed functions landed each week carry no Code health smell. | Tech lead |"))).toBe(0.98);
    expect(codeHealthTarget(register("| Q9 | code health | 97.5 % of them, each week. | Tech lead |"))).toBe(0.975);
  });

  it("gives no target where the register has no Code health row, or its Target opens with no percentage", () => {
    expect(codeHealthTarget(register(""))).toBeNull();
    expect(codeHealthTarget(register("| Q15 | Code health | Most functions carry no smell, 98% of them. | Tech lead |"))).toBeNull();
    expect(codeHealthTarget("No table here.")).toBeNull();
  });

  it("reads the six-column table a register kept before its Quality reference was split off", () => {
    const six = "| # | Quality | Target | Held at landing by | Read in production by | Owner |\n|---|---|---|---|---|---|\n| Q15 | Code health | 99% each week | code-health | Metrics | Tech lead |\n";
    expect(codeHealthTarget(six)).toBe(0.99);
  });
});

/** The one decider of a product's Code health facts (AFK-10371), which Metrics and `read_code_health` both ask. */
describe("codeHealthFactsOf", () => {
  it("takes a target only from a register a person accepted, and adoption only from the standard", () => {
    expect(codeHealthFactsOf({ standard: true, register: { parsed: 0.98, accepted: true } })).toEqual({ adopted: true, target: 0.98 });
    expect(codeHealthFactsOf({ standard: false, register: { parsed: 0.98, accepted: false } })).toEqual({ adopted: false, target: null });
    expect(codeHealthFactsOf({ standard: null, register: null })).toEqual({ adopted: false, target: null });
    expect(codeHealthFactsOf(undefined)).toEqual({ adopted: false, target: null });
  });
});
