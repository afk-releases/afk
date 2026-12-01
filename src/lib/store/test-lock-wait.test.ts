import { describe, expect, it } from "vitest";
import { openConnection } from "./index";
import { backendPid, untilBlocked } from "./test-lock-wait";
import { TEST_DB } from "./test-store";

describe("untilBlocked", () => {
  it("throws once the write it watches settles without waiting on the holder's lock", async () => {
    const driver = await openConnection(TEST_DB).db.driver;
    await driver.begin(async (tx) => {
      const holder = await backendPid(tx);
      await expect(untilBlocked(tx, holder, Promise.resolve(true))).rejects.toThrow(`the write settled without waiting on a lock held by backend ${holder}`);
    });
  });
});
