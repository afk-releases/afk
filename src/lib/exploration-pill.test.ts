import { describe, expect, it } from "vitest";
import { normalizeExplorationLabel } from "./exploration-pill";

describe("normalizeExplorationLabel", () => {
  it("trims, and empty means none", () => {
    expect(normalizeExplorationLabel("  Pills and kinds ")).toBe("Pills and kinds");
    expect(normalizeExplorationLabel("   ")).toBeNull();
    expect(normalizeExplorationLabel("")).toBeNull();
  });
});
