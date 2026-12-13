import { listProducts } from "./store/bound/products";
import type { SoakBuildPod } from "./domain/chrome-status";
import type { CellAgentPod } from "./cells/types";
import { agentPodOf } from "./cells/agent-restarts";
import { HELLO_WAIT_MS, notYetUnder, podSeen, unheardSince, type Waiting } from "./soak-build-verdict";

/**
 * What a staging hub's try under the cell agent the candidate brought reads
 * of the cell and its agent, a build's (`soak-build.ts`, AFK-12618) or a run
 * of afk's setup (`soak-setup.ts`, AFK-14021): whether the agent is the
 * candidate's and ready, and its pod once the try has ended.
 */

/** What a try under the cell's agent reads of the cell and its agent, a build's or a setup run's (AFK-14021). */
export interface AgentWorld {
  /** The cell serving the product, and the product's client; null where none serves it. */
  cellOf: (slug: string) => Promise<{ cellId: string; clientId: string } | null>;
  /** What the cell's agent last said of its own pod, and when (`agent-restarts.ts`). */
  podOf: (cellId: string) => { record: CellAgentPod; at: number } | null;
  /** The afk-cell chart the cell runs, and the one this hub names its cells. */
  chartOf: (cellId: string) => Promise<{ running: string | null; named: string | null }>;
  sleep: (ms: number) => Promise<void>;
}

export const platformAgentWorld: AgentWorld = {
  cellOf: async (slug) => {
    const { cellServing } = await import("./cells/release");
    const product = (await listProducts("active")).find((p) => p.slug === slug);
    const cellId = product ? await cellServing(product) : null;
    return product && cellId ? { cellId, clientId: product.clientId } : null;
  },
  podOf: (cellId) => agentPodOf(cellId),
  chartOf: async (cellId) => {
    const [{ getCell }, { namedChart }] = await Promise.all([import("./store/bound/cells"), import("./cells/coordinator")]);
    return { running: (await getCell(cellId))?.chartVersion ?? null, named: namedChart()?.version ?? null };
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/**
 * The agent's pod from its first hello after `endedAt`, or the newest heard
 * where none comes within {@link HELLO_WAIT_MS}. A process that has heard
 * none yet, as one that adopted the try across a restart, waits for the
 * first just the same, so the try is read for the pod it ran under
 * (AFK-14008); null where none came.
 */
export async function podAfter(world: AgentWorld, cellId: string, endedAt: number): Promise<CellAgentPod | null> {
  let said = world.podOf(cellId);
  for (let waited = 0; !said || said.at < endedAt; waited += 30_000) {
    if (waited >= HELLO_WAIT_MS) break;
    await world.sleep(30_000);
    said = world.podOf(cellId);
  }
  return said?.record ?? null;
}

/** The cell's agent a try would run under, or why it can't yet: no cell, an agent unheard within {@link HELLO_WAIT_MS} or unsaid, or not yet the candidate's. */
export async function agentReady(world: AgentWorld, product: string, at: Date): Promise<{ record: CellAgentPod; pod: SoakBuildPod } | Waiting> {
  const served = await world.cellOf(product);
  if (!served) return { why: `waiting for a cell to serve ${product}`, cause: "staging" };
  const heard = world.podOf(served.cellId);
  const silent = unheardSince(heard, at);
  if (silent) return silent;
  const record = heard?.record ?? null;
  const pod = podSeen(record);
  if (!pod) return { why: "waiting for the cell's agent to say its pod", cause: "agent" };
  return notYetUnder(record!, await world.chartOf(served.cellId), at) ?? { record: record!, pod };
}
