import type { Product } from "../domain/products";
import { onHub } from "../hub";
import { cellPlace } from "./cell";
import type { CheckPlace } from "./shared";

/**
 * Where a check runs (AFK-1101): the one place that decides it. The lander,
 * its scheduled checks and the security lead's scans each ask `placeFor` and
 * run what they run there, so none of them names a cell.
 */

export type { CellPlace, CheckContext, CheckOutcome, CheckPlace, HeldImage, KeptEnds, ReadOutcome, RecordOutcome, RecordSurfaces, ScanOutcome, ScanSpec, ScanTarget, ZotImage } from "./shared";
export { checkShell, CLIP_FILE, failsOnCode, KIT_DIR, STILL_FILE, NETWORK_EXIT, networkFailure, RECORD_DIR, recorded, recordKept, recordSkipped, stoppedByKept, tail } from "./shared";
export { EMPTY_TREE } from "./empty-tree";

/**
 * What the dev server answers for a landing, which it never checks (AFK-2282):
 * afk runs checks only as pods in a cell, and a dev server has none.
 */
export const NO_CHECK_PLACE =
  "this afk is a dev server, which runs no checks: a landing's checks run as pods in the cell that serves its client, so land through a hub";

/** The dev server's place: it runs and records nothing, and answers every check with {@link NO_CHECK_PLACE}. */
export const nowherePlace: CheckPlace = {
  where: "none",
  run: async (_ctx, _file, checks) => checks.map((c) => ({ name: c.name, state: "error", output: NO_CHECK_PLACE })),
  scan: async () => ({ state: "error", output: NO_CHECK_PLACE }),
  scanImage: async () => ({ state: "error", output: NO_CHECK_PLACE }),
  record: async () => ({ state: "error", output: NO_CHECK_PLACE }),
  readReport: async () => ({ state: "error", output: NO_CHECK_PLACE, report: null }),
  byRoom: async () => null,
  sweepLeftovers: async () => {},
  network: "The dev server runs no checks",
};

/**
 * Where a product's checks and scans run: the cell that serves the
 * product's client, on a hub (AFK-812), and nowhere on the dev server
 * (AFK-2282). Null for a scan of afk's own, which belongs to no product.
 */
export function placeFor(_product: Product | null): CheckPlace {
  return onHub() ? cellPlace : nowherePlace;
}
