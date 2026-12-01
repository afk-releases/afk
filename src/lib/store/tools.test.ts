import { afterEach, describe, expect, it, vi } from "vitest";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";

/*
 * AFK-2321: a product's tool calls are read newest first in the order they
 * were recorded, even where several share a millisecond and so a
 * `started_at`.
 */
describe("a product's tool calls", () => {
  afterEach(() => vi.useRealTimers());

  it("lists calls recorded in the same millisecond newest first, in the order they were recorded", async () => {
    const store = storeOver(openConnection(TEST_DB));
    const product = await store.createProduct(`tool call tie ${Math.random().toString(36).slice(2)}`);
    // Date alone held, so recordToolCall writes one time through its own path.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-04T09:00:00.000Z"));
    const made = [];
    for (let i = 0; i < 8; i++) {
      made.push(
        await store.recordToolCall({ productId: product.id, tool: "close-venue", step: "stg", args: { n: i }, command: ["close-venue"], sessionId: null, job: "do", state: "ok" }),
      );
    }
    expect(new Set(made.map((c) => c.startedAt))).toEqual(new Set(["2026-11-04T09:00:00.000Z"]));
    const newestFirst = made.map((c) => c.id).reverse();

    for (let round = 0; round < 5; round++) {
      expect((await store.listToolCalls(product.id)).map((c) => c.id)).toEqual(newestFirst);
      expect((await store.listToolCalls(product.id, { tool: "close-venue" })).map((c) => c.id)).toEqual(newestFirst);
    }
  });
});
