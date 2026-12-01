import { type Product, type ProductRepo } from "./domain/products";
import { installations, reachOf, readAppReady, type Installation, type RecordRoute } from "./git-of-record";
import { hostOf, landing, type HostRoute } from "./git-hosts";
import { readLandRoutes } from "./connections/land-routes";
import { clientInstallations } from "./connections/app-routes";
import { anotherClientNames } from "./fence";
import { getClient } from "./store/bound/clients";
import { listProducts } from "./store/bound/products";

/**
 * What the Push button's route is read from (AFK-7571), given here so a test
 * can stand in for GitHub and the host.
 */
export interface RouteReads {
  /** The App's installations, empty where afk has no App or GitHub didn't answer. */
  installs(): Promise<Installation[]>;
  /** The installations of afk's App the product's client holds (AFK-9812): a repo that holds its push goes through any of them, as it went by the App's reach alone before. */
  held(product: Product): Promise<number[]>;
  /** The product's land routes: its client's git connections it lands through (AFK-9811). */
  hosts(product: Product): Promise<HostRoute[]>;
  /** Every product, of every client, for the fence on another client's repos. */
  products(): Promise<Product[]>;
  /** The product's client's name, for the words that name its connections. */
  clientName(product: Product): Promise<string>;
}

export const realRouteReads: RouteReads = {
  installs: async () => {
    const app = await readAppReady().catch(() => null);
    return app ? installations({ app }).catch(() => []) : [];
  },
  held: async (product) => (await clientInstallations(product.clientId)).map((h) => h.installationId),
  hosts: async (product) => landing(await readLandRoutes(product)),
  products: () => listProducts(),
  clientName: async (product) => (await getClient(product.clientId))?.name ?? "its client",
};

/**
 * How afk reaches a held repo's git of record, by the Push button's route
 * (AFK-7640): as afk's App where an installation the client holds reaches
 * the repo (AFK-9812; the press, not the lander's opt-in, decides), else through
 * the client's git connection whose land use names it (AFK-9811), else the
 * checkout's own remote. Where another client's product names the place,
 * neither afk route is taken, and the checkout's own remote, which carries
 * no credential of afk's, is all that is left.
 */
export async function heldRouteOf(product: Product, repo: Pick<ProductRepo, "remoteUrl">, reads: RouteReads = realRouteReads): Promise<RecordRoute> {
  const held = new Set(await reads.held(product));
  const reach = reachOf(repo.remoteUrl, (await reads.installs()).filter((i) => held.has(i.id)));
  const host = hostOf(repo.remoteUrl, await reads.hosts(product));
  if (!reach && !host) return "own";
  if (anotherClientNames(product, repo.remoteUrl, await reads.products())) return "own";
  return reach ? "app-main" : "host";
}
