import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeferredQuestion } from "../domain/cards";
import type { Delivery } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { ItemWorld } from "./accepted-items";

/**
 * The items afk put back for their sessions are one set per process
 * (AFK-11137, Verification standard 2.15). Next loads `accepted-items.ts`
 * once per bundle; loading it twice under `vi.resetModules` makes two
 * copies, and an item the clock's copy left is left for the other too. Its
 * own file, because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

const product = { id: "p1", slug: "acme", name: "Acme" } as Product;
const d = { id: "d1", target: "stg", version: "abcdef0123", changeText: "x", createdAt: "2026-11-29T10:00:00.000Z" } as Delivery;
const q = {
  id: "item-global",
  sessionId: "s-ops",
  createdAt: "2026-11-29T10:05:00.000Z",
  labels: ["Accept"],
  answeredAt: new Date().toISOString(),
  answeredBy: { id: "p", name: "Laurence" },
  cardUsedAt: null,
  cardClaim: null,
  card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", target: "stg", version: "abcdef0123", changeSet: "x", what: "w" } },
} as unknown as DeferredQuestion;

describe("the items afk left for their sessions, across bundles", () => {
  it("are one set, whichever copy reads it", async () => {
    let calls = 0;
    vi.resetModules();
    const clock = await import("./accepted-items");
    vi.resetModules();
    const route = await import("./accepted-items");
    const world: ItemWorld = {
      evaluated: async () => [d],
      items: async () => [q],
      fixtureAnswer: async () => false,
      jobOf: async () => "ops_manager",
      line: async () => "stg by ops_manager, ask",
      deliveredSince: async () => false,
      underWay: () => false,
      evidenceNow: async () => null,
      toPerson: async () => true,
      stopped: async () => null,
      // The clock's copy answers the card, finding the drawn item differs, as the real call's turn does.
      confirm: async (_p, _d, item) => {
        calls++;
        await clock.itemVerdict(item, {}, { same: () => false, hold: async () => null, lapsed: async () => null });
        return { state: "stored", delivery: d, note: "drew another" };
      },
    };
    expect(route.spendAcceptedItems).not.toBe(clock.spendAcceptedItems);
    expect(await clock.spendAcceptedItems(product, world)).toMatchObject([{ state: "left" }]);
    expect(await route.spendAcceptedItems(product, world)).toEqual([]);
    expect(calls).toBe(1);
    route.forgetLeftItems();
  });
});
