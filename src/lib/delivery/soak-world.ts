import { placeReadingsBetween, listPlaceProbes } from "../store/bound/place-readings";
import { soakEventsOf } from "../store/bound/soak-events";
import { resoaksOf } from "../store/bound/resoaks";
import { readQualityTargets } from "../quality-targets";
import { agentLimitOf } from "../cells/agent-restarts";
import { getClient } from "../store/bound/clients";
import type { SoakWorld } from "./soak";
import { loadFileOf, restartRefusal, roundsFor } from "./soak-reads";

/**
 * The facts a soak's lines are judged on (AFK-5515), read from the store and
 * git: the candidate's rounds and soak events on its place, its load file,
 * the restart tool's declaration, the place's readings and probes, the
 * times afk soaked the candidate again (AFK-12235), and the memory limit the
 * agent in the release train's cell said (AFK-12618).
 * `soak.ts` judges them; nothing here decides.
 */
export const platformSoakWorld: SoakWorld = {
  rounds: (product, place, version) => roundsFor(product, place, version),
  events: (productId, place, version) => soakEventsOf(productId, place, version),
  loadMissing: async (product, place, version) => {
    const at = await loadFileOf(product, place, version);
    return "why" in at ? at.why : null;
  },
  restartRefusal: (productId, place, tool) => restartRefusal(productId, place, tool),
  placeReadings: (productId, target, fromIso, toIso) => placeReadingsBetween(productId, target, fromIso, toIso),
  qualityTargets: (productId) => readQualityTargets(productId),
  probes: (productId) => listPlaceProbes(productId),
  resoaks: (productId, place, version) => resoaksOf(productId, place, version),
  trainAgentLimit: async (product) => {
    // The cell serving the product's client, where the train builds its release (`cellServing` in cells/release.ts).
    const cellId = (await getClient(product.clientId))?.cellId ?? null;
    return cellId ? agentLimitOf(cellId) : null;
  },
};
