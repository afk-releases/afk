// AFK-723. The Ready queue's status is read once per ready-sweep tick and
// served to every poll of /api/status from there; a tick that finds it
// changed nudges, so the pill still moves on a press. Its own file: `tick`
// runs the sweep on the process's store with the real live map, and a board
// with no Ready todo starts nothing whatever the ceiling.

import { describe, expect, it } from "vitest";
import { GET as status } from "@/app/api/status/route";
import type { AppStatus } from "./domain/chrome-status";
import { changeCount } from "./live";
import { currentQueueStatus, tick } from "./ready-sweep";
import { setLocalCeiling } from "./capacity";

const chrome = async () => (await (await status()).json()) as AppStatus;

describe("the Ready queue's kept status", () => {
  it("reads its own before the first tick, then serves the last tick's", async () => {
    await setLocalCeiling(1);
    expect((await currentQueueStatus()).cells[0].ceiling).toBe(1);

    await tick();
    // A tick that finds the queue as it was says nothing.
    const quiet = changeCount();
    await tick();
    expect(changeCount()).toBe(quiet);

    await setLocalCeiling(3);
    // No tick since: the poll is served what the last one left.
    expect((await chrome()).queue.cells[0].ceiling).toBe(1);

    const before = changeCount();
    await tick();
    expect((await chrome()).queue.cells[0].ceiling).toBe(3);
    // The tick that found it changed nudged.
    expect(changeCount()).toBeGreaterThan(before);
  });
});

// AFK-800. `tick` is called from instrumentation's copy of this module and
// from routes' and tools' copies, which are separate bundles: two ticks at
// once read one freed slot and both started its candidate. The latch is
// shared, so a tick another copy is running holds this one.
describe("one tick at a time across copies of the module", () => {
  it("leaves a tick another copy is running to run again, rather than running beside it", async () => {
    const latch = (globalThis as unknown as { __afkReadyTicking: { ticking: boolean; again: boolean } })
      .__afkReadyTicking;
    await setLocalCeiling(5);
    latch.ticking = true;
    try {
      await tick();
      // Nothing ran: the queue still reads the ceiling the last tick left.
      expect((await currentQueueStatus()).cells[0].ceiling).not.toBe(5);
      expect(latch.again).toBe(true);
    } finally {
      latch.ticking = false;
      latch.again = false;
    }
    await tick();
    expect((await currentQueueStatus()).cells[0].ceiling).toBe(5);
  });
});
