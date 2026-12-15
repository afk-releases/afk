import type { ClockSpec } from "../clock";
import { onClientMoved } from "../cells/coordinator";
import { getEnvironment, listEnvironments } from "../store/bound/environments";
import { listProducts, listProductsForClient } from "../store/bound/products";
import type { Product } from "../domain/products";
import { declaredEnvironment } from "./declared";
import { deployEnvironment, removeEnvironmentNow } from "./deploy";
import { refreshPlaces } from "./place";
import { log } from "../log";

/**
 * A hub's environments (AFK-814), beside the cells that run them.
 *
 * - **Its cells' names** are read at boot, so a URL or a briefing never
 *   waits on the store (`place.ts`).
 * - **A client moved to another cell** has its environments deployed again
 *   in the new one, each at the commit it ran. The old cell's agent removes
 *   their namespaces itself, as it does the client's own, since each is
 *   labelled for the client it no longer serves.
 * - **No product keeps an integration** (AFK-5519, AFK-10070, decision 11
 *   of the release ladder's plan): no landing and no tick deploys one, and
 *   every five minutes one still standing is taken down and forgotten: its
 *   namespace and everything in it go, and its room in the cell's
 *   environments pool comes free. afk's own went that way. Until AFK-10070
 *   integration followed main on this tick, and afk's its newest built
 *   release (AFK-5202).
 * - **A held integration stands** until its holder lets it go: a row whose
 *   `holder` names the todo that takes it down. Nothing deploys it again
 *   but a client's move, at the commit it ran. The integrations standing
 *   when AFK-10070 landed were held for AFK-10395 (migration
 *   20261126000559_integration-held), since copies' builds and the
 *   vulnerability monitor still leant on them.
 */

const FOLLOW_MS = 5 * 60_000;

/** Every environment of a client's products, deployed again where its client's cell now is, even where a deploy in flight at the same commit ends in the old cell (AFK-9213). */
async function redeployMoved(clientId: string): Promise<void> {
  for (const product of await listProductsForClient(clientId)) {
    if ((await declaredEnvironment(product))?.spec?.kind !== "cluster") continue;
    for (const row of await listEnvironments(product.id)) {
      if (!row.sha) continue;
      await deployEnvironment(product, row.name, { sha: row.sha, requestedBy: "cell move", again: true }).catch((e) =>
        log.warn("environments", `${product.slug} ${row.name} wasn't redeployed in its new cell: ${(e as Error).message}`),
      );
    }
  }
}


/** Whether a product's integration still stands and nobody holds it (AFK-5519, AFK-10070): it is taken down and forgotten. */
export async function integrationRetired(product: Product): Promise<boolean> {
  const row = await getEnvironment(product.id, "integration");
  return row !== null && !row.holder;
}

async function retireIntegrations(): Promise<void> {
  for (const product of await listProducts("active")) {
    if (!(await integrationRetired(product).catch(() => false))) continue;
    log.info("environments", `${product.slug} keeps no integration, so the one standing is taken down`);
    await removeEnvironmentNow(product, "integration").catch((e) => log.warn("environments", `${product.slug}'s integration wasn't taken down: ${(e as Error).message}`));
  }
}

let placesRead = false;

/**
 * A hub's environments' clock (AFK-814): their names, a client's move, and
 * an integration still standing taken down. Its first tick reads the cells first.
 */
export const hubEnvironmentsClock: ClockSpec = {
  name: "hub environments",
  everyMs: FOLLOW_MS,
  on: "hub",
  onStart: () =>
    onClientMoved("environments", async (move) => {
      if (move.to) await redeployMoved(move.clientId);
    }),
  tick: async () => {
    if (!placesRead) {
      placesRead = true;
      await refreshPlaces().catch((e) => log.warn("environments", `the cells weren't read: ${(e as Error).message}`));
    }
    await retireIntegrations();
  },
};
