import type { ClockSpec } from "./clock";
import { listProducts } from "./store/bound/products";
import { AMENDED_DOCUMENTS, type AmendedDocument } from "./domain/amendments";
import { tellOwnerOfAmendments } from "./sitting";
import { log } from "./log";

/**
 * The amendment retry (AFK-1906): an answer to an amendment of a signed
 * document whose telling never reached the role that keeps it — its wake
 * refused, the role off, a session still finishing — is told again here,
 * for every product and every amended document. It rode on a demo's
 * assembly before, so a product with no cadence retried only
 * when the next answer landed.
 *
 * Ten minutes, as a held question is retried (`HELD_RETRY_MS`): the role's
 * telling already holds for a live session's turn end, so this only catches
 * what nothing else will, and a product with nothing untold costs one store
 * read per document and wakes nobody (`tellOwnerOfAmendments` says nothing,
 * and so wakes nothing, where nothing is untold).
 */
export const AMENDMENT_RETRY_SWEEP_MS = 10 * 60 * 1000;

/** What a tick needs of the world beyond the store — the suite scripts it. */
export interface AmendmentRetryWorld {
  tell: (productId: string, whose: AmendedDocument) => Promise<void>;
}

const platformWorld: AmendmentRetryWorld = { tell: tellOwnerOfAmendments };

/** One tick: tell each active product's untold amendment answers to their owners, one owner at a time, each wrapped so one failing never stops the rest. */
export async function sweepAmendmentRetries(
  world: AmendmentRetryWorld = platformWorld,
  log: (msg: string) => void = () => {},
): Promise<void> {
  for (const product of await listProducts("active")) {
    for (const whose of AMENDED_DOCUMENTS) {
      try {
        await world.tell(product.id, whose);
      } catch (e) {
        log(`amendment retry: could not tell ${whose} on ${product.name} (${e instanceof Error ? e.message : e})`);
      }
    }
  }
}

/** The sweep's clock, started from `clocks.ts` beside the others. */
export const amendmentRetryClock: ClockSpec = {
  name: "amendment retry sweep",
  everyMs: AMENDMENT_RETRY_SWEEP_MS,
  // An answer is a person's act, so its telling wakes the role on the integration tier too (AFK-2459).
  carriesActs: true,
  tick: () => sweepAmendmentRetries(platformWorld, log.said("amendment-retry-sweep")),
};
