import { listDeliveryChains, markReviewWoken, reviewWokenAt } from "./store/bound/chains";
import { listDeliveryTargets } from "./store/bound/deliveries";
import { listProducts } from "./store/bound/products";
import type { ClockSpec } from "./clock";
import type { Product } from "./domain/products";
import type { RoleWakeResult } from "./domain/sessions";
import { onHub } from "./hub";
import { log } from "./log";
import { publishUngated } from "./delivery/publish-gated";

/**
 * The daily asks that outlived the commit review (AFK-1751, T10 of
 * AFK-1676's plan). No role records a verdict on each commit any more:
 * every change gets a Verify before it lands (AFK-1746), and a release
 * Verify reads each delivered range as a whole (AFK-1749). Two things the
 * daily commit review used to carry need a clock of their own:
 *
 * - **Install now's release Verify.** Install now's range runs from what
 *   the hub runs to the newest build of main, so it moves at every landing, and asking
 *   on every read would start a review after nearly every landing. So a
 *   review of it is asked once a day, where none covers it and none is under
 *   way; Review now asks one at once.
 * - **The Security lead's publication.** A product's `publish` target
 *   (AFK-1652) receives main only by a delivery, which the Security lead
 *   made at the end of its commit review. It is woken once a day for it,
 *   with no skill: its task (`PUBLISH_WAKE_TASK`) says what to do.
 *
 * Five minutes, so a restart costs at most that; each day is kept in the
 * store (`range_reviews` for the first, `commit_review_wakes` for the
 * second), so a restart doesn't ask twice.
 */
export const RELEASE_REVIEW_SWEEP_MS = 5 * 60 * 1000;
export const DAILY_MS = 24 * 3_600_000;

/** What the Security lead's daily publication wake is titled. */
export const PUBLISH_LABEL = "Publication";

export type WakePublish = (productId: string) => Promise<RoleWakeResult>;

/** Unattended, as the commit review's wakes were: a live session of the role started before what landed since. */
export const wakePublish: WakePublish = async (productId) => {
  const { roleWakes } = await import("./role-wakes");
  const { PUBLISH_WAKE_TASK } = await import("./wakes");
  return roleWakes.wakeRole({ altitude: "product", id: productId }, "security_lead", { label: PUBLISH_LABEL, task: PUBLISH_WAKE_TASK, attended: false, replaceIfLive: true, scheduled: true });
};

/** Install now's release target: a hub's cell's newest build. Only a hub installs afk (AFK-2282), so off one there is none. */
async function installNowTo(): Promise<string | null> {
  if (!onHub()) return null;
  const { hubReleaseView } = await import("./release-train");
  return (await hubReleaseView())?.built?.sha ?? null;
}

/** Ask Install now's daily release Verify where a day has passed since the last was asked. Returns whether one was asked. */
export async function askDailyReleaseReview(now: Date, to: () => Promise<string | null> = installNowTo): Promise<boolean> {
  const { releaseReviewRange } = await import("./delivery/verdicts");
  if (!releaseReviewRange()) return false;
  const { askReleaseReview, lastReleaseReviewAt } = await import("./release-evidence");
  const last = await lastReleaseReviewAt();
  if (last && now.getTime() - Date.parse(last) < DAILY_MS) return false;
  const tip = await to();
  if (!tip) return false;
  return (await askReleaseReview(tip).catch(() => ({ asked: false }))).asked;
}

/**
 * Wake each product's Security lead for its publication, once a day, where
 * it has a `publish` target a chain step gates with `verified` and `range`
 * (`publishUngated`, AFK-12702) and the role is on. A product whose every
 * publish target is ungated spends the day's wake on a log line naming each,
 * since `deliver` would refuse what the wake asks for.
 */
export async function wakePublications(now: Date, wake: WakePublish = wakePublish): Promise<Product[]> {
  const woken: Product[] = [];
  for (const product of await listProducts("active")) {
    try {
      if (!product.rolesOn.includes("security_lead")) continue;
      const publishing = (await listDeliveryTargets(product.id)).filter((t) => t.spec.kind === "publish");
      if (publishing.length === 0) continue;
      const last = await reviewWokenAt(product.id, "security_lead");
      if (last && now.getTime() - Date.parse(last) < DAILY_MS) continue;
      const chains = await listDeliveryChains(product.id);
      const ungated = publishing.flatMap((t) => publishUngated(t, chains) ?? []);
      if (ungated.length === publishing.length) {
        await markReviewWoken(product.id, "security_lead", now.toISOString());
        log.warn("release-review-sweep", `${product.slug}: the Security lead isn't woken for its publication today, since deliver refuses every publish target: ${ungated.join("; ")}`);
        continue;
      }
      const r = await wake(product.id);
      if (!r.ok) continue;
      await markReviewWoken(product.id, "security_lead", now.toISOString());
      woken.push(product);
      log.info("release-review-sweep", `${product.slug}: the Security lead woken for its publication (session ${r.sessionId})`);
    } catch (e) {
      log.error("release-review-sweep", `the publication wake failed on ${product.slug}`, e);
    }
  }
  return woken;
}

/** One tick: Install now's daily review, then the day's publications. */
export async function sweepReleaseReviews(now: Date = new Date()): Promise<void> {
  try {
    await askDailyReleaseReview(now);
  } catch (e) {
    log.error("release-review-sweep", "asking Install now's daily release Verify failed", e);
  }
  await wakePublications(now);
}

/** The sweep's clock, started from `instrumentation.ts`. */
export const releaseReviewClock: ClockSpec = {
  name: "release review sweep",
  everyMs: RELEASE_REVIEW_SWEEP_MS,
  tick: () => sweepReleaseReviews(),
};
