import { afterEach, describe, expect, it, vi } from "vitest";
import { awaitTick, timedPart } from "./await-sweep";
import { forgetThreadHeld, noteBeat } from "./thread-held";

const g = globalThis as { __afkAwaitFirstTick?: unknown };

// AFK-13609: the first tick after a hub's takeover held the new leader's thread 6.6 s, and nothing said which part.
describe("the await sweep's first tick in a process", () => {
  afterEach(() => {
    delete g.__afkAwaitFirstTick;
    forgetThreadHeld();
  });

  it("says each part's wall time and the thread held inside it, once, and times nothing on later ticks", async () => {
    noteBeat(Date.now(), 20);
    const line = await awaitTick(async () => {
      await timedPart("the list", async () => undefined);
      await timedPart("delivery-wait's import", async () => {
        const until = Date.now() + 120;
        while (Date.now() < until) {
          // A synchronous load, as a chunk's would be.
        }
      });
      return [];
    });
    expect(line).toMatch(/^this process's first tick took \d+ms: the list \d+ms \(held \d+ms\), delivery-wait's import (1[2-9]\d|[2-9]\d\d)ms \(held (1\d\d|[2-9]\d\d)ms\)$/);
    let timed = 0;
    expect(await awaitTick(async () => (await timedPart("the list", async () => void timed++), []))).toBeNull();
    expect(timed).toBe(1);
  });

  it("times one first tick per process, whichever bundle's copy of the module ticks (rule 2.15)", async () => {
    expect(await awaitTick(async () => [])).toMatch(/^this process's first tick took \d+ms: no part timed$/);
    vi.resetModules();
    const second = await import("./await-sweep");
    expect(await second.awaitTick(async () => [])).toBeNull();
  });

  it("marks the first tick done even where it fails, and still fails the tick", async () => {
    let line: string | null = "unset";
    await expect(
      (async () => {
        line = await awaitTick(async () => {
          await timedPart("the list", async () => undefined);
          throw new Error("the store didn't answer");
        });
      })(),
    ).rejects.toThrow("the store didn't answer");
    expect(line).toBe("unset");
    expect(g.__afkAwaitFirstTick).toBe("done");
  });
});
