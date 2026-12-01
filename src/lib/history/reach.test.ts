import { describe, expect, it } from "vitest";
import { historyReach } from "./reach";

describe("historyReach", () => {
  it("gives every session on product afk the platform role", () => {
    for (const job of ["do", "explore", "architecture", "ops_manager"] as const) {
      expect(historyReach({ job, productSlug: "afk", clientId: "personal" })).toEqual({ role: "platform" });
    }
  });

  it("holds an exploration or a role on another product to its client", () => {
    for (const job of ["explore", "product_manager", "ops_manager", "ux_manager", "tech_lead"] as const) {
      expect(historyReach({ job, productSlug: "shop", clientId: "acme" })).toEqual({ role: "client", clientId: "acme" });
    }
  });

  it("refuses a Do or a pass on another product, pointing at an exploration", () => {
    for (const job of ["do", "architecture", "ux", undefined] as const) {
      const reach = historyReach({ job, productSlug: "shop", clientId: "acme" });
      expect(reach).toHaveProperty("refused", expect.stringMatching(/An exploration on this product/));
    }
  });
});
