import { listProducts } from "./store/bound/products";
import type { ClockSpec } from "./clock";
import { PROMOTE_CLOCK } from "./afk-jobs";
import { platformPromoteWorld, promoteProduct, type PromoteWorld } from "./delivery/promote";
import { platformItemWorld, spendAcceptedItems, type ItemWorld } from "./delivery/accepted-items";
import { answerDelivery } from "./answer-delivery";
import { platformBuildAloneWorld, tellBuildAlone } from "./delivery/soak-build-alone";
import type { DeferredQuestion } from "./domain/cards";
import type { Product } from "./domain/products";
import { log } from "./log";
import { profiledTick, type TickParts } from "./promote-profile";

/**
 * afk's promotion's clock (AFK-9440): each tick, every active product whose
 * accepted Ops policy names afk on a `deliver:` line has its due proposals and
 * promotions on those lines evaluated by afk, and afk's own evaluations
 * confirmed once their evidence is met (`delivery/promote.ts`). Whether or
 * not the product's ops manager is on: the line is what licenses it. Five
 * minutes, the ops wake sweep's grain, and a landing that proposes
 * something nudges it at once. Each tick also makes the call of every
 * accepted Delivery item whose evaluation reads met, judged as the session
 * that stored it (AFK-11137, `delivery/accepted-items.ts`), and tells a
 * session with no todo the Accept of an item whose call afk leaves to it
 * (AFK-12333), which waited untold for afk's call until then. And each tick
 * tells the ops manager once where `soak:build` alone has held a candidate
 * from the step after staging for half an hour, whoever's line names that
 * step (AFK-12646, `delivery/soak-build-alone.ts`). Once in six hours a
 * tick runs under the profiler, and its line names what the tick spent its
 * time on, each part by product (AFK-13771, `promote-profile.ts`).
 */
export const PROMOTE_SWEEP_MS = 5 * 60 * 1000;

export async function sweepPromotions(): Promise<void> {
  await profiledTick((parts) => sweepTimed(parts));
}

/** One tick, each part's wall time added to `parts`, by product. */
async function sweepTimed(parts: TickParts): Promise<void> {
  const [world, platform, alone] = await parts.time("all", "worlds", () => Promise.all([platformPromoteWorld(), platformItemWorld(), platformBuildAloneWorld()]));
  const items: ItemWorld = { ...platform, tellLeft: tellLeftAccept };
  for (const product of await parts.time("all", "products", () => listProducts("active"))) {
    await promoteOne(product, parts.timed(`${product.slug} promote`, world));
    await acceptedItemsOf(product, parts.timed(`${product.slug} items`, items));
    await tellBuildAlone(product, parts.timed(`${product.slug} alone`, alone));
  }
}

/** afk's promotion on one product, its acts logged; a failure is logged, never thrown. */
async function promoteOne(product: Product, world: PromoteWorld): Promise<void> {
  try {
    for (const a of await promoteProduct(product, world)) {
      log.info("promote", `${product.slug}/${a.target} at ${a.version.slice(0, 7)}: afk's promotion ${a.state}${a.deliveryId ? ` (delivery ${a.deliveryId})` : ""}: ${a.why}`);
    }
  } catch (e) {
    log.error("promote", `afk's promotion on ${product.slug}`, e);
  }
}

/** afk's calls on one product's accepted Delivery items (AFK-11137), logged as `promoteOne`'s are. */
async function acceptedItemsOf(product: Product, items: ItemWorld): Promise<void> {
  try {
    for (const a of await spendAcceptedItems(product, items)) {
      log.info("promote", `${product.slug}/${a.target}: afk's call on accepted item ${a.itemId.slice(0, 8)} ${a.state} (delivery ${a.deliveryId}): ${a.why}`);
    }
  } catch (e) {
    log.error("promote", `afk's calls on accepted items on ${product.slug}`, e);
  }
}

/** An accepted item whose call afk leaves to the session that stored it (AFK-12333): a Do's Accept was told at once, anyone else's is told now. */
async function tellLeftAccept(q: DeferredQuestion): Promise<void> {
  if (q.todoId === null) await answerDelivery.deliverOriginAnswers(q.sessionId);
}

/** The sweep's clock, started from `instrumentation.ts` beside the others. */
export const promoteClock: ClockSpec = {
  name: PROMOTE_CLOCK,
  everyMs: PROMOTE_SWEEP_MS,
  tick: () => sweepPromotions(),
};
