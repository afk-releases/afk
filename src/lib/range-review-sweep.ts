import { rangeReviewsIn } from "./store/bound/range-reviews";
import type { RangeReview } from "./domain/chrome-status";
import { ROUND_GRACE } from "./verify-rounds";
import { roundLost } from "./round-lost";
import { lapseRangeReview, setRangeLinesFollower, setRangeReviewStarter, startNow, tellFixedReviews } from "./range-review";
import { refreshRangeLines } from "./delivery/deliver";
import type { ClockSpec } from "./clock";
import { sessionStarts } from "./session-starts";
import { log } from "./log";
import { startBackingOff } from "./start-failure";

/**
 * The range review sweep (AFK-1749): every five minutes, start each release
 * Verify still queued (a delivery's start that didn't come up, or one asked
 * for before the starter was set), once a failed start's backoff has run
 * (AFK-4781), and lapse each running one whose session
 * ended without recording a verdict. A lapse asks, in the same tick, for a
 * review covering the range of each delivery still evaluated over it
 * (AFK-4518), so an evaluated delivery waits on no evaluation to be asked
 * again. Two bounds hold that ask: a lapse whose session a person ended
 * asks nothing, and once two reviews of a delivery's ranges have lapsed
 * since it was evaluated, none is asked again for it, and its asker and the
 * ops manager are told, once, since a review that dies on its own range
 * would die every tick. An evaluating call still asks as before. It also
 * tells the asker and the ops manager of each failed review whose every fix
 * has since closed as done (AFK-2246).
 */
export const RANGE_REVIEW_SWEEP_MS = 5 * 60 * 1000;

/** One tick. Returns what it did, for the suite. */
export async function sweepRangeReviews(now = Date.now(), gone: (r: RangeReview, now: number) => Promise<boolean> = sessionGone): Promise<{ started: string[]; lapsed: string[]; fixed: string[] }> {
  const started: string[] = [];
  const lapsed: string[] = [];
  for (const r of await rangeReviewsIn("running")) {
    try {
      if ((await gone(r, now)) && (await lapseRangeReview(r))) lapsed.push(r.id);
    } catch (e) {
      log.error("range-review-sweep", `the range review sweep could not read ${r.id}`, e);
    }
  }
  for (const r of await rangeReviewsIn("queued")) {
    // One whose start failed waits out its backoff, as a Do's start does (AFK-4781).
    if (startBackingOff(r, now)) continue;
    await startNow(r);
    started.push(r.id);
  }
  const fixed = await tellFixedReviews().catch((e) => {
    log.error("range-review-sweep", "the range review sweep could not tell of fixed reviews", e);
    return [] as string[];
  });
  return { started, lapsed, fixed };
}

/** A release Verify's grace (`ROUND_GRACE.range`): the row is trusted only that it ended, so one claiming to run long after its process died lapses on the clock (ADR 0003). */
async function sessionGone(r: RangeReview, now: number): Promise<boolean> {
  return await roundLost(r, ROUND_GRACE.range, now);
}

/** The sweep's clock, started from `instrumentation.ts`; starting it hands deliveries the session manager's starter, and an ended review the deliveries' range lines to re-read. */
export const rangeReviewClock: ClockSpec = {
  name: "range review sweep",
  // Carries a release review a delivery asked for forward, so it still wakes on the tier (AFK-2459).
  carriesActs: true,
  everyMs: RANGE_REVIEW_SWEEP_MS,
  onStart: () => {
    setRangeReviewStarter(async (r) => {
      const missed = await sessionStarts.startVerifyRound("range", r);
      if (missed) throw new Error(missed);
    });
    setRangeLinesFollower((ended) => refreshRangeLines(ended.review.productId, undefined, ended));
  },
  tick: () => sweepRangeReviews(),
};
