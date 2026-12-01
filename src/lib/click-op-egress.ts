import { readFile } from "node:fs/promises";
import { isClickOp } from "./click-op";
import { driverEntries, driverPlan, NO_DOOR, runEntries, runPlan, type PlanWorld, type StandInDoor } from "./click-op-plan";
import type { EgressEntry } from "./cells/types";
import { listLiveClickOpRuns } from "./store/bound/click-op-runs";
import { getTodo } from "./store/bound/products";
import { planWorldFor } from "./click-op-declared";

/**
 * Each live click op run's own gateway variant, as the gateway's orders
 * write it for a product: written while its run is live, and gone from the
 * next orders once the run ends, so nothing is left to forget. A driver's
 * (AFK-10220, criterion 7) is keyed to its session and carries the model's
 * route beside its hosts; a device-code run's (AFK-10223) is keyed to the
 * run's own gateway token and carries its hosts alone.
 */
export async function clickOpVariantsOf(productId: string): Promise<{ session: string; entries: EgressEntry[]; model: boolean }[]> {
  const out: { session: string; entries: EgressEntry[]; model: boolean }[] = [];
  const runs = await listLiveClickOpRuns();
  const door = await standInDoor(runs.length);
  // The declarations that reach the product, read once and only where a driver's run is live (AFK-11816).
  const world = lazyWorld(productId);
  for (const run of runs) {
    const todo = await getTodo(run.todoId);
    if (!todo || todo.productId !== productId || !isClickOp(todo)) continue;
    if (todo.clickOp.signIn.kind === "device_code") {
      const plan = runPlan(todo.clickOp);
      if (!("refused" in plan)) out.push({ session: run.id, entries: runEntries(plan, door), model: false });
      continue;
    }
    if (!run.sessionId) continue;
    const plan = driverPlan(todo.clickOp, null, await world());
    if ("refused" in plan) continue;
    out.push({ session: run.sessionId, entries: driverEntries(plan, door), model: true });
  }
  return out;
}

/** A product's plan world, read on its first use alone. */
function lazyWorld(productId: string): () => Promise<PlanWorld> {
  let world: Promise<PlanWorld> | null = null;
  return () => (world ??= planWorldFor(productId));
}

/**
 * What a full copy's chart names of its door beside the stand-ins
 * (AFK-11432): the CA that signed it (`AFK_STAND_IN_CA_FILE`), so the
 * gateway trusts it for the stand-in's entry alone, and its Service
 * (`AFK_STAND_IN_RUN_ADDRESS`), which the gateway dials for the board's
 * host. Each null on a board whose chart names none, and nothing read while
 * no run is live.
 */
async function standInDoor(live: number, env: Record<string, string | undefined> = process.env): Promise<StandInDoor> {
  if (live === 0) return NO_DOOR;
  const file = env.AFK_STAND_IN_CA_FILE?.trim();
  const ca = file ? (await readFile(file, "utf8").catch(() => "")).trim() || null : null;
  const address = env.AFK_STAND_IN_RUN_ADDRESS?.trim().toLowerCase() ?? "";
  return { ca, address: /^[a-z0-9-]+(\.[a-z0-9-]+)*\.svc\.cluster\.local$/.test(address) ? address : null };
}
