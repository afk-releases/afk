import { getDelivery } from "../store/bound/deliveries";
import type { Delivery } from "../domain/declared-tools";
import type { ReleaseBuild } from "../domain/delivery-chains";

/**
 * The release prepared last: the newest build Prepare named a delivery on,
 * and that delivery, or null where none is. The one decider of it (AFK-6850):
 * read_proposals' `preparedRelease`, the staging wake, the press
 * (`preparedRelease` in release-train.ts) and the Promotes a prepared release
 * holds (`promotions`, AFK-5746) all start from it. Apart from
 * proposed-deliveries.ts so that `delivery/candidates.ts` reads it too.
 */
export async function lastPrepared(builds: ReleaseBuild[]): Promise<{ build: ReleaseBuild; delivery: Delivery } | null> {
  const build = builds.find((b) => b.deliveryId);
  const delivery = build ? await getDelivery(build.deliveryId!) : null;
  return build && delivery ? { build, delivery } : null;
}
