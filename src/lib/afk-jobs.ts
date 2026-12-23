import type { Delivery } from "./domain/declared-tools";
import type { DeliveryRule } from "./ops-schedule-types";
import type { OpsPolicyReading } from "./ops-wakes-types";

/**
 * The jobs afk's own deliveries are recorded under, with no session: its
 * rollback (AFK-5511) and its promotion (AFK-9440). Apart from each other,
 * so every reader of a delivery's job tells them apart, and a release before
 * AFK-9440, which reads job `afk` as a rollback, never misreads a promotion.
 * Here, with nothing imported, so a screen's reader needs no delivery
 * machinery to name them; `delivery/gate.ts` says what each may do.
 */
export const AFK_ROLLBACK_JOB = "afk";
export const AFK_PROMOTION_JOB = "afk_promotion";

/** Whether a `deliver:` line's rule names afk as a deliverer (AFK-9440): the parser reads its word `afk` as `AFK_PROMOTION_JOB`. */
export const namesAfk = (rule: { jobs: readonly string[] } | null | undefined): boolean => !!rule?.jobs.includes(AFK_PROMOTION_JOB);

/** The rules on an accepted policy's lines that name afk, by target (AFK-9440): where afk delivers by itself, and the ops manager's wakes stand aside. */
export function afkLines(policy: OpsPolicyReading): Map<string, DeliveryRule> {
  const out = new Map<string, DeliveryRule>();
  if (policy.status !== "accepted" || !policy.schedule) return out;
  for (const r of policy.schedule.deliveries) if (namesAfk(r)) out.set(r.target, r);
  return out;
}

/**
 * afk's own try at preparing a hub's build (AFK-9441), stamped on `ops_wakes`
 * as kind `prepare`, as the prepare wake stamps the build's id, under a
 * subject of its own so neither reads the other's: once per build.
 */
export const afkPrepareSubject = (buildId: string): string => `afk:${buildId}`;

/**
 * afk's stamp on a delivery whose Delivery item held its own prepare of a
 * build it would otherwise take (AFK-14846), kind `prepare` beside
 * `afkPrepareSubject`: the first stamp is the time Releases and the item
 * name, kept by the delivery, so an item replacing another keeps it.
 */
export const afkItemSubject = (deliveryId: string): string => `afk-item:${deliveryId}`;

/** The clock afk's promotion ticks on (`promote-sweep.ts`), which a landing that proposes something nudges. */
export const PROMOTE_CLOCK = "promote sweep";

/** How the judgement of afk's promotion held for a person starts (`delivery/promote.ts`): what the ops manager's confirm wake reads it by. */
export const HELD = "afk's promotion waits on a person";

/**
 * How the judgement of afk's promotion waiting on a role's verdict starts
 * (AFK-9443): no ops manager wake reads it, since the verdict replaces the
 * confirm wake for what a role judges; afk confirms it once each approves.
 */
export const VERDICT_WAIT = "afk's promotion waits on a verdict";

/** Whether a delivery is afk's evaluation held for a person (`HELD`): what the confirm wake and Releases both read the hold by (AFK-9690). */
export const isHeldPromotion = (d: Pick<Delivery, "job" | "state" | "judgement">): boolean =>
  d.job === AFK_PROMOTION_JOB && d.state === "evaluated" && !!d.judgement?.startsWith(HELD);

/** afk's evaluations held for a person (`HELD`): what the ops manager's confirm wake names, once each. */
export function heldPromotions(evaluated: Delivery[]): Delivery[] {
  return evaluated.filter(isHeldPromotion);
}

/** How many of afk's own deliveries of one step may fail before afk stops trying it (AFK-9440): the ops manager's wakes take it back then. */
export const PROMOTE_TRIES = 3;

/** The gap after afk's first failed try at a step, doubled after each failure after it (Verification standard 2.35). */
export const PROMOTE_BACKOFF_MS = 10 * 60_000;

/** The states of afk's own delivery that count as a failed try: it ran and failed, was cut off, or was refused. */
export const FAILED_TRY = ["failed", "interrupted", "refused"] as const;

/**
 * Whether afk tries a step again now, from its own failed tries at it, newest
 * first (AFK-9440): `go` with none, `wait` until the gap since the newest has
 * passed, the gap doubling with each, and `stopped` once `PROMOTE_TRIES` have
 * failed, so a failure that can't clear stops the tries and the step goes
 * back to the ops manager's wakes.
 */
export function promoteTry(failures: readonly Pick<Delivery, "finishedAt" | "createdAt">[], now: number): "go" | "wait" | "stopped" {
  if (failures.length === 0) return "go";
  if (failures.length >= PROMOTE_TRIES) return "stopped";
  const last = Date.parse(failures[0].finishedAt ?? failures[0].createdAt);
  return now - last >= PROMOTE_BACKOFF_MS * 2 ** (failures.length - 1) ? "go" : "wait";
}
