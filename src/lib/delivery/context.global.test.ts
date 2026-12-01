import { afterEach, describe, expect, it, vi } from "vitest";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";

/**
 * A delivery's live line is one map per process (AFK-3100, Verification
 * standard 2.15). Next loads `context.ts` once per bundle: Install now's route
 * and the deliver tool's run a delivery and log its steps, and the status
 * route reads the step a delivery is on. Loading it twice under
 * `vi.resetModules` makes two such copies; a line one copy's delivery logs is
 * read, and dropped, through the other. Its own file, because it resets the
 * module registry.
 */
vi.mock("../store/bound/deliveries", async (actual) => ({ ...(await actual<typeof import("../store/bound/deliveries")>()), lastDelivered: async () => null }));
vi.mock("./chain", async (actual) => ({ ...(await actual<typeof import("./chain")>()), chainOf: async () => null }));

afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const run = await import("./context");
  vi.resetModules();
  const status = await import("./context");
  expect(status.deliveryLine).not.toBe(run.deliveryLine);
  return { run, status };
}

describe("a delivery's live line, across bundles", () => {
  it("shows the line one copy's delivery logs to the other, which drops it", async () => {
    const { run, status } = await twoCopies();
    const product = { id: "product-1", slug: "live-line" } as Product;
    const target = { name: "stg-hub" } as DeliveryTarget;
    const ctx = await run.contextFor(product, target, "abc1234", [], "delivery-1");
    try {
      ctx.log("helm upgrade afk-hub\nwith its values");
      expect(status.deliveryLine("delivery-1")).toBe("helm upgrade afk-hub");
      status.dropDeliveryLine("delivery-1");
      expect(run.deliveryLine("delivery-1")).toBeNull();
    } finally {
      await run.endContext(ctx);
    }
  });
});
