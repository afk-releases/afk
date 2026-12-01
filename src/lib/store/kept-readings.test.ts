import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "./index";
import { TEST_DB } from "./test-store";

describe("readings kept in settings (AFK-5795)", () => {
  it("reads back each id's value under its prefix, past the cache", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const tag = crypto.randomUUID();
    expect(await store.keptReadings(`kept:${tag}:`, ["a", "b"])).toEqual(new Map());

    await store.keepReading(`kept:${tag}:`, "a", "first");
    expect(await store.keptReadings(`kept:${tag}:`, ["a", "b"])).toEqual(new Map([["a", "first"]]));
    await store.keepReading(`kept:${tag}:`, "a", "second");
    expect(await store.keptReadings(`kept:${tag}:`, ["a"])).toEqual(new Map([["a", "second"]]));

  });
});
