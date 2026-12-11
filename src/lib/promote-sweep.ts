import { listProducts } from "./store/bound/products";
import { inDeliveryKeep, type DeliveryKeep } from "./store/delivery-keep";
import type { ClockSpec } from "./clock";
import { PROMOTE_CLOCK } from "./afk-jobs";
import { platformPromoteWorld, promoteLine, promoteProduct, type PromoteWorld } from "./delivery/promote";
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
 * confirmed once their evidence is met (`delivery/promote.ts`); an
 * evaluation that can take most of an hour, as a registry copy's image scan
 * does, runs past the tick, so it holds no other step or product (AFK-13895).
 * Whether or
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
 * time on, each part by product (AFK-13771, `promote-profile.ts`). The
 * calls that pick what is due on a product read each list of deliveries
 * once a tick, until a write to deliveries (`PICKS`).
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
    await promoteOne(product, picksKept(parts.timed(`${product.slug} promote`, world), new Map()));
    await acceptedItemsOf(product, parts.timed(`${product.slug} items`, items));
    await tellBuildAlone(product, parts.timed(`${product.slug} alone`, alone));
  }
}

/**
 * The calls that pick what is due on a product, which read the same lists
 * of deliveries again and again, so they share one keep of them a product a
 * tick (AFK-13771, `store/delivery-keep.ts`). Every other call, a hold, the
 * tries, the evaluation and the confirming call among them, reads the store
 * afresh just before afk acts.
 */
const PICKS: ReadonlySet<string> = new Set(["proposalsDue", "promotionsDue", "restageDue", "preparedStagingDue", "prepareDue", "ownEvaluations"]);

/** `world` with the calls `PICKS` names answered from `keep`. */
function picksKept(world: PromoteWorld, keep: DeliveryKeep): PromoteWorld {
  const out = { ...world } as Record<string, unknown>;
  for (const name of PICKS) {
    const call = out[name] as (...args: unknown[]) => Promise<unknown>;
    out[name] = (...args: unknown[]) => inDeliveryKeep(keep, () => call(...args));
  }
  return out as unknown as PromoteWorld;
}

/** afk's promotion on one product, its acts logged; a failure is logged, never thrown. */
async function promoteOne(product: Product, world: PromoteWorld): Promise<void> {
  try {
    for (const a of await promoteProduct(product, world)) {
      log.info("promote", promoteLine(product, a));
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
