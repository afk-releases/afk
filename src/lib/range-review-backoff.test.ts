import { beforeEach, describe, expect, it, vi } from "vitest";
import { createProduct } from "@/lib/store/bound/products";
import { createRangeReview, getRangeReview, startRangeReviewRow } from "@/lib/store/bound/range-reviews";
import type { RangeReview } from "./domain/chrome-status";
import { log } from "./log";
import { recordKillSwitch, killSwitchEngaged } from "./kill-switch";
import { setRangeReviewStarter } from "./range-review";
import { rangeReviewClock, sweepRangeReviews } from "./range-review-sweep";
import { startBackoffMs } from "./start-failure";
import { VERIFY_ADAPTERS } from "./verify-kinds";

/**
 * A release Verify whose session never comes up backs off before its clock
 * starts it again (AFK-4781), on the same schedule as a Do's start and a
 * change round's (`startBackoffMs`), rather than on every five-minute tick.
 */
const tries: string[] = [];
const state = { failing: true };

beforeEach(() => {
  tries.length = 0;
  state.failing = true;
  // As the session manager's start does: claims the review, then, while failing, its start fails once under way.
  setRangeReviewStarter(async (r: RangeReview) => {
    tries.push(r.id);
    await startRangeReviewRow(r.id, `session-${tries.length}`);
    if (state.failing) await VERIFY_ADAPTERS.range.release(r, `session-${tries.length}`, "ENOSPC: no space left on device");
  });
});

async function queuedReview(): Promise<RangeReview> {
  const product = await createProduct(`Range backoff ${Math.random()}`);
  return await createRangeReview({ productId: product.id, chain: "infra", target: "stg", ranges: [{ repo: "infra", from: "a".repeat(40), to: "b".repeat(40), commits: 1 }], askedBy: null });
}

const mine = (r: RangeReview) => tries.filter((id) => id === r.id).length;

describe("a release Verify whose start fails (AFK-4781)", () => {
  it("waits out a backoff that grows after each failure, with a hub log line for each", async () => {
    const r = await queuedReview();
    const lines: string[] = [];
    const spy = vi.spyOn(log, "error").mockImplementation((_area: string, msg: string) => void lines.push(msg));
    try {
      await sweepRangeReviews(Date.now(), async () => false);
    } finally {
      spy.mockRestore();
    }
    expect(mine(r)).toBe(1);
    const once = (await getRangeReview(r.id))!;
    expect(once).toMatchObject({ state: "queued", startFailures: 1, startFailedWhy: "ENOSPC: no space left on device" });
    expect(lines.filter((l) => l.includes("release Verify of stg's range didn't start"))).toHaveLength(1);
    const failedAt = Date.parse(once.startFailedAt!);

    await sweepRangeReviews(failedAt + 5_000, async () => false);
    expect(mine(r)).toBe(1);
    await sweepRangeReviews(failedAt + startBackoffMs(1) + 1, async () => false);
    expect(mine(r)).toBe(2);

    const again = Date.parse((await getRangeReview(r.id))!.startFailedAt!);
    await sweepRangeReviews(again + startBackoffMs(1) + 1, async () => false);
    expect(mine(r)).toBe(2);
    await sweepRangeReviews(again + startBackoffMs(2) + 1, async () => false);
    expect(mine(r)).toBe(3);
  });

  it("counts a start that throws before it claims the review, as the clock's own start meets it", async () => {
    const r = await queuedReview();
    setRangeReviewStarter(async (q: RangeReview) => {
      tries.push(q.id);
      throw new Error("no room");
    });
    await sweepRangeReviews(Date.now(), async () => false);
    expect(await getRangeReview(r.id)).toMatchObject({ state: "queued", startFailures: 1, startFailedWhy: "no room" });
    await sweepRangeReviews(Date.now() + 5_000, async () => false);
    expect(mine(r)).toBe(1);
  });
});

describe("a release Verify the kill switch refused (AFK-8354)", () => {
  it("counts nothing while the switch holds, and starts on the sweep's next tick once it is released", async () => {
    const r = await queuedReview();
    // The clock's own starter, the real start of a Verify round, which the switch refuses before it claims anything.
    rangeReviewClock.onStart?.();
    await recordKillSwitch({ act: "engage", person: null, personName: "ops on call", why: "board down" });
    try {
      await sweepRangeReviews(Date.now(), async () => false);
      await sweepRangeReviews(Date.now() + 5 * 60_000, async () => false);
      expect(await getRangeReview(r.id)).toMatchObject({ state: "queued", startFailures: 0 });
    } finally {
      if (await killSwitchEngaged()) await recordKillSwitch({ act: "release", person: null, personName: "ops on call", why: "board back" });
    }
    state.failing = false;
    setRangeReviewStarter(async (q: RangeReview) => {
      tries.push(q.id);
      await startRangeReviewRow(q.id, `session-${tries.length}`);
    });
    await sweepRangeReviews(Date.now() + 10 * 60_000, async () => false);
    expect(mine(r)).toBe(1);
    expect(await getRangeReview(r.id)).toMatchObject({ state: "running", startFailures: 0 });
  });
});
