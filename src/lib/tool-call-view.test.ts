import { afterEach, describe, expect, it, vi } from "vitest";
import { openConnection, storeOver } from "./store";
import { TEST_DB } from "./store/test-store";
import { toToolCallViews } from "./tool-call-view";

/*
 * AFK-2321: a stored call reads as answered once the same call is made
 * again, even where the re-call shares its millisecond.
 */
describe("a stored tool call's answer", () => {
  afterEach(() => vi.useRealTimers());

  it("reads a re-call in the stored call's millisecond as answering it", async () => {
    const store = storeOver(openConnection(TEST_DB));
    const product = await store.createProduct(`tool call answer ${Math.random().toString(36).slice(2)}`);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-04T09:00:00.000Z"));
    const call = { productId: product.id, tool: "close-venue", step: "stg", args: { venue: "the-shed", commit: true }, command: ["close-venue"], sessionId: null, job: "do" };
    await store.recordToolCall({ ...call, state: "stored" });
    await store.recordToolCall({ ...call, state: "ok" });

    for (let round = 0; round < 5; round++) {
      const views = await toToolCallViews(await store.listToolCalls(product.id), 10);
      expect(views.map((v) => [v.state, v.answered])).toEqual([["ok", false], ["stored", true]]);
    }
  });
});
