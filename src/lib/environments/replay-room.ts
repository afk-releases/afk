import { readFile } from "node:fs/promises";
import path from "node:path";
import type { RoomResources } from "../cells/types";
import { CHECKS_PATH, parseChecks, type Check, type ChecksFile } from "../checks";
import type { DeliveryChain } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { stagingStepOf, stagingSteps } from "../delivery/staging";
import { JOURNEYS_PATH, parseJourneys, type JourneysFile } from "../journeys-spec";
import { addResources, NO_RESOURCES, REPLAY_SIDECARS } from "./room-resources";

/**
 * Where a product's journey replays run (AFK-8390), read with the predicates
 * that start them: rounds where a chain has a staging step whose place names
 * a URL (`tickStagingStep` runs none without one), copies where a step gates
 * `journeys-replayed` with no staging step before it (`stagingFor`, as
 * `deliver.ts` asks for them).
 */
export interface ReplayPlaces {
  rounds: boolean;
  copies: boolean;
}

export function replayPlacesOf(chains: readonly DeliveryChain[], targets: readonly DeliveryTarget[]): ReplayPlaces {
  return {
    rounds: stagingSteps(chains, targets).some((s) => !!s.staging.spec.place?.url),
    copies: chains.some((c) => c.spec.steps.some((step, i) => step.gates.some((g) => g.gate === "journeys-replayed") && !stagingStepOf(c.spec, i, targets))),
  };
}

/** A container's CPU request where nothing names one: a record run's (`resourcesOf` in cell-agent/templates.mts). */
const UNNAMED_CPU_MILLIS = 250;

const most = (a: RoomResources, b: RoomResources): RoomResources => ({ cpuMillis: Math.max(a.cpuMillis, b.cpuMillis), memoryBytes: Math.max(a.memoryBytes, b.memoryBytes), diskBytes: Math.max(a.diskBytes, b.diskBytes) });

/** What a replay's pod of `check` asks with its test container at `memoryBytes` and `cpuMillis`: the larger of setup's and the sum of its containers. */
function podNeed(file: ChecksFile, check: Check, memoryBytes: number, cpuMillis: number | null): RoomResources {
  let sum = addResources({ cpuMillis: cpuMillis ?? UNNAMED_CPU_MILLIS, memoryBytes, diskBytes: 0 }, REPLAY_SIDECARS);
  for (const s of check.services) sum = addResources(sum, { cpuMillis: s.cpuMillis ?? UNNAMED_CPU_MILLIS, memoryBytes: s.memoryBytes, diskBytes: 0 });
  const setup = file.setup.length > 0 && check.setup !== false;
  return setup ? most(sum, { cpuMillis: file.cpuMillis ?? UNNAMED_CPU_MILLIS, memoryBytes: file.memoryBytes, diskBytes: 0 }) : sum;
}

/** Where one journey's replays run: a round's attempt serves a copy, as a copy replay does, for a journey marked `replay: copy` (AFK-10901). */
function placesFor(places: ReplayPlaces, onCopy: boolean): ReplayPlaces {
  return { rounds: places.rounds && !onCopy, copies: places.copies || (places.rounds && onCopy) };
}

/** What one journey's replays ask where they run (`placesFor`): a round's pod at its fast check, a copy's at `copy:`'s figures, else the fast check's. */
function journeyNeeds(file: ChecksFile, fast: Check, copy: JourneysFile["copy"], places: ReplayPlaces): RoomResources[] {
  const needs: RoomResources[] = [];
  if (places.rounds) needs.push(podNeed(file, fast, fast.memoryBytes, fast.cpuMillis));
  if (places.copies && copy) needs.push(podNeed(file, fast, copy.memoryBytes ?? fast.memoryBytes, copy.cpuMillis ?? fast.cpuMillis));
  return needs;
}

/**
 * What one of the product's journey replays asks where its replays run
 * (AFK-8179, AFK-8390): a round at its journey's fast check
 * (`podStagingCheck`), a copy (a round's attempt too, for a journey marked
 * `replay: copy`, AFK-10901) at `copy:`'s `cpu:` and `memory:`, else the
 * fast check's (`podReplayCheck`), each with its pod's sidecars, services
 * and setup. The larger of each resource over every journey and both
 * places; null where it runs neither, or declares nothing to replay. Both
 * files are read through `node:fs/promises`, since a hub's checkouts are on
 * the replicas' shared volume (AFK-14248).
 */
export async function replayNeedOf(product: Pick<Product, "repos">, places: ReplayPlaces): Promise<RoomResources | null> {
  if (!places.rounds && !places.copies) return null;
  let need: RoomResources | null = null;
  for (const repo of product.repos) {
    if (!repo.cloned) continue;
    try {
      const read = (p: string) => readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ repo.localPath, p), "utf8");
      const [journeysYaml, checksYaml] = await Promise.all([read(JOURNEYS_PATH), read(CHECKS_PATH)]);
      const journeys = parseJourneys(journeysYaml);
      const file = parseChecks(checksYaml);
      for (const decl of journeys.journeys) {
        const fast = file.checks.find((c) => c.name === decl.fast);
        // A fast check on a Mac replays in no cell pod.
        if (!fast || fast.where !== "image") continue;
        for (const n of journeyNeeds(file, fast, journeys.copy, placesFor(places, decl.onCopy))) need = most(need ?? NO_RESOURCES, n);
      }
    } catch {
      // A repo with no journeys or checks, or one that doesn't parse, holds none back.
    }
  }
  return need;
}
