import { SEED_STAMP_KEY } from "./hub-seed-keep";
import type { PlaceNext } from "./domain/activity";
import type { Product } from "./domain/products";

/**
 * What to place next asked for on a hub's fixture board (AFK-11171): Fixture
 * has no pace, so its placed work never runs out and the run-out sweep never
 * asks its product manager for one, and `place_next` refuses where none is
 * asked. So the boot asks for one, as the sweep would, where Fixture's
 * product manager is on and none is preparing or open, and Proof session's
 * kick-off, which the scripted product manager prepares
 * (`PRODUCT_MANAGER_SCRIPTS` in e2e/journeys-seed.ts), prepares it with the
 * kick-off's proposal as its row. It wakes nobody: one asked and never
 * prepared stays preparing, since the sweep asks again only where the order
 * runs out. Only where the store holds the fixture seed's stamp.
 */

/** The fixture product it is asked on, by slug, as the tier's seed makes it. */
const FIXTURE = "fixture";

/** How far off the run-out it names reads: the sweep's warning, as the tier's seed asks the stand-in's. */
const RUN_OUT_DAYS = 5;

export interface PlaceNextSeedStore {
  getSetting(key: string): Promise<string | null>;
  listProducts(status?: "active"): Promise<Pick<Product, "id" | "slug" | "rolesOn">[]>;
  currentPlaceNext(productId: string): Promise<Pick<PlaceNext, "id" | "state"> | null>;
  requestPlaceNext(productId: string, runOutAt: string | null, perDay: number | null, at?: Date): Promise<Pick<PlaceNext, "id"> | null>;
}

/** Ask for one on Fixture where none is preparing or open. Says what it did, for hub-seed's log. */
export async function ensureFixturePlaceNext(store: PlaceNextSeedStore, now: Date = new Date()): Promise<string> {
  if (!(await store.getSetting(SEED_STAMP_KEY))) return "the store holds no fixture seed's stamp, so no What to place next is asked on Fixture";
  const fixture = (await store.listProducts("active")).find((p) => p.slug === FIXTURE);
  if (!fixture) return "no Fixture product, so no What to place next is asked";
  if (!fixture.rolesOn.includes("product_manager")) return "Fixture's product manager is off, so no What to place next is asked";
  const current = await store.currentPlaceNext(fixture.id);
  if (current) return `Fixture's What to place next ${current.id} is ${current.state}, so it is kept`;
  const asked = await store.requestPlaceNext(fixture.id, new Date(now.getTime() + RUN_OUT_DAYS * 24 * 60 * 60 * 1000).toISOString(), null, now);
  return asked ? `What to place next ${asked.id} asked on Fixture, for Proof session's kick-off to prepare (AFK-11171)` : "Fixture's What to place next was asked meanwhile, so it is kept";
}
