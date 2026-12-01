import type { AlertReading } from "../store/alert-poll";
import { getCell } from "../store/bound/cells";
import { getClient } from "../store/bound/clients";
import { imageAttempts, newestImage } from "../store/bound/images";
import { listProducts } from "../store/bound/products";
import { buildsSinceBuilt, releaseAttempts } from "../store/bound/release-builds";
import { buildFailureReadings } from "./build-failures";
import { isAfkOwn } from "./release";
import { cellImageName } from "./toolchains";

/**
 * The hub's own build records, as the alert poll reads them: above
 * `build-failures.ts`, which `release.ts` and `toolchains.ts` load for its
 * backoff, so the readings take their names without the backoff loading
 * them back (AFK-5217).
 */

/** The hub's own records, as the alert poll reads them. */
export async function hubBuildFailureReadings(): Promise<AlertReading[]> {
  return buildFailureReadings({
    products: () => listProducts("active"),
    cellOf: async (product) => {
      const cellId = (await getClient(product.clientId))?.cellId;
      if (!cellId) return null;
      return { id: cellId, name: (await getCell(cellId))?.name ?? cellId };
    },
    toolchainAttempts: async (product, repoName, cellId) => {
      const key = { kind: "toolchain" as const, productId: product.id, repoName, name: cellImageName(cellId) };
      const newest = await newestImage(key);
      if (!newest) return null;
      return { sha: newest.sha, run: await imageAttempts(key), attempts: await imageAttempts(key, newest.inputs) };
    },
    releaseAttempts: async (product) => {
      // Back to the newest build that built, however far (AFK-8983): the streak the alert counts runs there and stops.
      const run = await buildsSinceBuilt(product.id);
      const newest = run[0];
      if (!newest) return null;
      return { sha: newest.sha, cellId: newest.cellId, run, attempts: await releaseAttempts(product.id, newest.sha) };
    },
    isAfkOwn: (product, repoName) => isAfkOwn(product, { name: repoName }),
  });
}
