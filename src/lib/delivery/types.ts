import type { ChangeItem, Delivery } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";

/**
 * What an adapter's `execute` throws where nothing of the change ever ran
 * on the target, such as an archive no Mac took within its bound (AFK-8886):
 * the delivery ends `interrupted` rather than `failed`, saying why, so
 * delivering again reuses the Accept, as after a restart.
 */
export class NeverRan extends Error {}

/**
 * What an adapter's `evaluate` throws where the version itself is refused,
 * whatever retrying it would read (AFK-12419): a registry target's scan
 * finding, a tag held at another digest, a rollback. The delivery ends
 * `refused` with these words as its judgement, where any other throw ends
 * it `failed`.
 */
export class Refusal extends Error {}

/** What every phase of one delivery works from. */
export interface DeliveryContext {
  product: Product;
  target: DeliveryTarget;
  /** The commit being delivered, in full. */
  version: string;
  /** What the target last received through a delivery, where it has. */
  prior: Delivery | null;
  /** A directory of this delivery's own, for checkouts and rendered files. */
  work: string;
  /**
   * Where the target is a chain step (AFK-1002): the commit its checks run
   * from, never the candidate's own, so a candidate can't reclassify its own
   * destructive migration. What the target runs, or the chain's signed
   * baseline before it has run anything. Absent for a target in no chain,
   * whose checks run from the candidate as they always have.
   */
  checksFrom?: string | null;
  /** The delivery being confirmed or resumed; absent while one is only evaluated. */
  deliveryId?: string;
  log: (line: string) => void;
}

/**
 * A target kind's evaluation: the change set's items, and what executing
 * them needs pinned (a Terraform run's id, each image's source digest).
 */
export interface Evaluation {
  items: ChangeItem[];
  pins: Record<string, string>;
}

/**
 * One kind of target's four phases, as afk's delivery code drives them.
 * `evaluate` with `recheck` is the confirming call's look at the target: it
 * must not start anything new (no new Terraform run), only say what the
 * judged change set would be now, so a target that moved shows as a
 * different change set.
 */
export interface TargetAdapter {
  evaluate(ctx: DeliveryContext, recheck?: Record<string, string>): Promise<Evaluation>;
  /**
   * Returns `again` where what it executed was a step before the version
   * itself (AFK-9174, a Terraform workspace's variables written ahead of the
   * plan on them): the delivery then ends superseded, never delivered, so no
   * chain or record reads the target as running the version, and a fresh
   * evaluation of the same version goes back for a confirming call of its own.
   */
  execute(ctx: DeliveryContext, judged: Evaluation): Promise<void | { again: string }>;
  verify(ctx: DeliveryContext, judged: Evaluation): Promise<void>;
  /**
   * A delivery that left `evaluated` without executing, declined, refused or
   * recorded with nothing run (AFK-9317): let go of what its evaluation holds
   * on the target, such as a Terraform Cloud run waiting for confirmation,
   * which holds that workspace's queue. Lines go to `ctx.log`.
   */
  abandon?(ctx: DeliveryContext, judged: Evaluation): Promise<void>;
  /**
   * Whether `execute` may run again at the same version (AFK-1273): a
   * delivery a restart interrupted is then resumed at boot rather than
   * failed, on `judgeDelivery`'s resume phase, where the target moved only
   * toward what was judged. An execute that starts a Job in the target's
   * cluster names it after the delivery and finds it again rather than
   * starting another (AFK-2553), so it may run again too.
   */
  resumable?: boolean;
  /**
   * Whether afk's promotion runs this kind's evaluation past its sweep's
   * tick (AFK-13895): one that can take most of an hour, as a registry
   * copy's release-image scan does, would otherwise hold every product's
   * promotion until it ends (`promoteProduct`).
   */
  evaluatesOffTick?: boolean;
  /**
   * Before a resumed delivery reads its target afresh (AFK-1932): wait for
   * what the previous lifetime started and left running, such as a Job
   * applying in the target's cluster, so the target is read once it has
   * settled rather than halfway through.
   */
  settle?(ctx: DeliveryContext): Promise<void>;
}
