import { listWorkToReview, markWorkReviewed, restoreWorkReviewed } from "./store/bound/reviews";
import { HELD_FINDING_CLOSERS } from "./filing-floor";
import type { WorkGroup } from "./store/reviews";
import { filerReach } from "./filer-reach";
import type { ClockSpec } from "./clock";
import { log } from "./log";
import { startErrorWords } from "./start-error";

/**
 * The review of finished work (AFK-289, re-keyed by AFK-305 and AFK-1319):
 * when the last open todo one exploration filed closes, whatever epics its
 * todos sit in, wake that exploration to say whether the aim was met.
 *
 * Work reads as finished when its todos close, and that is not the same fact
 * as the aim being met. AFK-272 is the case it was built from — four members
 * closed while a defect in the one thing the epic promised sat outside it —
 * and AFK-292 is the shape no single Do session can see: a gap that exists
 * only because two members both landed.
 *
 * **The session that filed the work is the one woken (AFK-305).** AFK-289
 * keyed this on the epic and woke the epic's creator, and two things
 * followed that nobody intended. An epic is optional, so the ten explorations since 2026-09-10 that made none were
 * never reviewed at all. And the creator of an epic is often not the session
 * that drew what is in it — AFK-272 holds two todos AFK-293 filed, so their
 * close woke AFK-259 to judge a plan it had never seen.
 *
 * **Since AFK-1319 the epic plays no part in when.** An epic is an ordering
 * label any session files into (ADR 0089), and the plan stays with the
 * exploration, so a session is woken once, for its whole yield, when none of
 * it is open. Each epic its todos sit in is still named in the message, with
 * that epic's other todos, so it sees what came after.
 *
 * A sweep rather than a hook on `close_todo`, because three callers close a
 * todo through `setTodoState` — the side door, the todo PATCH route and the
 * bulk route — and only a sweep over todo state sees all three without any of
 * them knowing a review can fall due. It holds nothing, as the ready sweep
 * holds nothing: what is reviewable is two facts in the store, so a tick is
 * idempotent, a restart carries on, and work that finished while the platform
 * was down is picked up when it is back.
 *
 * What it does not do is judge. The sweep decides when to ask; the origin
 * decides what the answer is, and brings the user whatever it finds on a card
 * of its own. Nothing is filed without their yes.
 *
 * **AFK-343 widens the wake to a second reader.** On a product with the
 * product manager on, it hears about the same finished group beside the
 * filer — the roadmap needs to know a group finished whether or not the
 * product manager itself filed it.
 */

/**
 * How often the sweep looks. Five minutes, the surface sweep's cadence and
 * ADR 0004's: nobody is waiting on the wake, a handful of groups finish in a
 * day, and the work behind a tick that finds one is a whole session being
 * revived.
 */
export const WORK_REVIEW_SWEEP_MS = 5 * 60 * 1000;

/** What a tick needs of the world beyond the store — the suite scripts it. */
export interface ReviewWorld {
  /**
   * Wake the session whose work this is with the review. False when there was nobody to
   * wake: no session row, or one that never recorded a CLI session id.
   * `onNotStarted` runs where the filer it revived never comes up (AFK-548).
   */
  reviewWork: (group: WorkGroup, onNotStarted: (why: string) => void | Promise<void>) => Promise<boolean>;
  /**
   * On a product with the product manager on, wake it too (AFK-343): the
   * roadmap needs to hear about a finished group whether or not the product
   * manager itself filed it. A silent no-op everywhere
   * else — off a product with no product manager, or already live for one
   * `reviewWork` above just reached — so every group is offered this
   * regardless of who filed it.
   */
  notifyProductManager: (group: WorkGroup) => void | Promise<void>;
}

const managerWorld: ReviewWorld = {
  reviewWork: async (group, onNotStarted) => await filerReach.reviewWork(group, onNotStarted),
  notifyProductManager: async (group) => await filerReach.notifyProductManagerOfReview(group),
};

/** How a group reads in a log line: whose work it is. */
function nameOf(group: WorkGroup): string {
  return `${group.sessionRef ?? JSON.stringify(group.sessionTitle)}'s work`;
}

/**
 * One tick: wake every session whose todos have all closed since it was last
 * reviewed. Returns the groups it stamped, woken or not.
 *
 * The stamp goes on before the wake, and stays on whether the wake worked.
 * That is the difference between skipping a group once and retrying it every
 * five minutes for ever: a session with no resume handle can never be woken,
 * and there is nothing to tell the user about it — the plan's reasoning died
 * with the session, and a fresh one could only re-read what the todos already
 * say. So it is logged and left.
 *
 * The one exception is a filer revived whose process never came up
 * (AFK-548): it has a resume handle, so it can be woken, and the stamp comes
 * back off for the next tick. A failed spawn spawns nothing, so the five
 * minutes are a cheap enough retry.
 *
 * A failing wake never stops the rest: each group is its own try, in the
 * pattern `sweep` uses for a Ready todo that will not start.
 */
export async function reviewFinishedWork(world: ReviewWorld = managerWorld): Promise<WorkGroup[]> {
  // One at a time (AFK-654): a tick that overlaps one still waking reads the
  // same groups as due before the first has stamped them, and would wake each
  // filer twice. The overlapping call finds nothing to do; the next tick
  // reads the board afresh.
  if (reviewing) return [];
  reviewing = true;
  try {
    return await reviewOnce(world);
  } finally {
    reviewing = false;
  }
}

let reviewing = false;

async function reviewOnce(world: ReviewWorld): Promise<WorkGroup[]> {
  const reviewed: WorkGroup[] = [];
  for (const group of await listWorkToReview(HELD_FINDING_CLOSERS)) {
    const prior = await markWorkReviewed(group.sessionId);
    reviewed.push(group);
    // A filer that was woken but never came up is a review not given: the
    // stamp comes back off, and the next tick tries again (AFK-548).
    const unstamp = async (why: string) => {
      log.error("work-review-sweep", `the review could not wake ${nameOf(group)}: ${await startErrorWords(why)}`);
      await restoreWorkReviewed(group.sessionId, prior);
    };
    try {
      if (!await world.reviewWork(group, unstamp)) {
        log.warn("work-review-sweep", `${nameOf(group)} finished with no origin to review it: the session cannot be resumed`);
      }
    } catch (e) {
      log.error("work-review-sweep", `the review could not wake ${nameOf(group)}: ${await startErrorWords(e instanceof Error ? e.message : String(e))}`);
    }
    try {
      await world.notifyProductManager(group);
    } catch (e) {
      log.error("work-review-sweep", `the review could not tell ${nameOf(group)}'s product manager`, e);
    }
  }
  return reviewed;
}

/**
 * The sweep's clock, started from `instrumentation.ts`: work that finished
 * while the platform was down should still be reviewed when it comes back,
 * which is the surface sweep's reason and not the ready sweep's. Its first
 * tick runs within seconds for the same reason.
 */
export const workReviewClock: ClockSpec = {
  name: "work review sweep",
  everyMs: WORK_REVIEW_SWEEP_MS,
  tick: () => reviewFinishedWork(),
};
