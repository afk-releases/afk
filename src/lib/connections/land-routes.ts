import type { Product, ProductRepo } from "../domain/products";
import { fetchRecordFromHost, pushMainToHost, routesOf, type HostPushResult, type HostRoute } from "../git-hosts";
import { getClient } from "../store/bound/clients";
import { listLandUses } from "../store/bound/connections";
import { getProduct } from "../store/bound/products";
import { hostEntriesMoved } from "./host-move";
import { connectionLabel } from "./place";

/**
 * A product's routes to its git of record through its client's git
 * connections (AFK-9811): its own land and import uses, and those serving
 * every product of its client. What the lander, `push_main`, the
 * Overview's Push, `catch_up_main`, import and the briefing read in place
 * of Another host's entries.
 */

/**
 * A product's land and import routes. Read once Another host's entries
 * have moved, so a repo that landed by an entry before the deploy lands by
 * its use after, and throws while the move can't run, as a sealed store
 * did: never "no route", which would send a repo's landing down its own
 * remote.
 */
export async function readLandRoutes(product: Pick<Product, "id" | "clientId">): Promise<HostRoute[]> {
  await hostEntriesMoved();
  const uses = await listLandUses(product.clientId, product.id);
  if (uses.length === 0) return [];
  const client = await getClient(product.clientId);
  return routesOf(uses, client?.name ?? product.clientId, (c) => c.name ?? connectionLabel(c.tool, c.reach));
}

/** The routes of a repo's product, read by its id. */
async function routesOfRepo(repo: Pick<ProductRepo, "productId">): Promise<HostRoute[]> {
  const product = await getProduct(repo.productId);
  return product ? readLandRoutes(product) : [];
}

/** Push a repo's main to its git of record through the land use of its product: to its push branch where it has one (AFK-10294), else main. */
export async function pushMainThroughConnection(repo: Pick<ProductRepo, "name" | "remoteUrl" | "localPath" | "productId" | "pushBranch">): Promise<HostPushResult> {
  return pushMainToHost(repo, { routes: await routesOfRepo(repo), to: repo.pushBranch });
}

/** Fetch a repo's git of record's `branch` into `gitDir` at `into`, through the land use of its product: null where the branch isn't there. */
export async function fetchRecordThroughConnection(repo: Pick<ProductRepo, "name" | "remoteUrl" | "productId">, gitDir: string, branch: string, into: string): Promise<string | null> {
  return fetchRecordFromHost(repo, gitDir, branch, into, { routes: await routesOfRepo(repo) });
}
