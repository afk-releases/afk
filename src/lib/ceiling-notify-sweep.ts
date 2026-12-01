import { getProduct } from "./store/bound/products";
import { ceilingWasOver, listSpendCeilings, setCeilingOver } from "./store/bound/spend-ceilings";
import { type SpendCeilingRow } from "./store/spend-ceilings";
import { ceilingReached } from "./store/spend-ceilings";
import { roleTeller, type OpsTold } from "./ops-tell";
import type { ClockSpec } from "./clock";
import { ceilingReachedOpsTask, ceilingReachedTask, type PlatformText } from "./wakes";
import { log as serverLog } from "./log";

/**
 * A product reaching its weekly spend ceiling wakes the roles AFK-342
 * deliberately notifies nobody about (AFK-343, part of the plan on AFK-335:
 * "this is the reader that makes its 'told at its next wake' true"). AFK-342
 * owns the ceiling mechanism itself — the ready sweep's refusal to start
 * more work on a product at the line, and the `spend_ceilings` row that
 * says so (`ceilingReached`, the same comparison the ready sweep's own
 * refusal uses rather than a second reading of it) — and owns no wake at
 * all.
 *
 * **Fire-once, on a transition a fresh read cannot answer on its own.**
 * `ceilingReached` reads current state — right for the ready sweep's
 * refusal, wrong for a wake, since a product that stays over its ceiling
 * for a week would otherwise be woken about it every five minutes for ever.
 * The row's `over` flag holds the one bit the reading does not: was it
 * already over a moment ago. A tick wakes only on false→true, and clears
 * the flag the moment a ceiling drops back under its cap, so a later
 * re-crossing wakes again.
 *
 * **Every role with a stake, once.** A ceiling reached is a product fact
 * (the product manager, if on, updates the roadmap) and an infrastructure
 * fact (the ops manager, if on). Each is told through the one door
 * (AFK-4905): a live session of the role that hears for it is told, a
 * finishing one at its turn end, and with none the role is woken. A role
 * that is off is the door's own refusal to make, not this sweep's to
 * re-derive.
 */

export const CEILING_NOTIFY_SWEEP_MS = 5 * 60 * 1000;

/** What a tick needs of the world beyond the store — the suite scripts it. */
export interface CeilingNotifyWorld {
  tell: (productId: string, job: "product_manager" | "ops_manager", task: PlatformText) => Promise<OpsTold>;
}

const managerWorld: CeilingNotifyWorld = {
  tell: async (productId, job, task) =>
    // The crossing is claimed before the words and never said again, so the
    // door waits out a restart's adoption (AFK-2030), and a wake on a wholly
    // held pool is kept until the pool is back (AFK-3462), each role's on
    // its own.
    await roleTeller(job)(
      productId,
      { key: "ceiling", label: "Ceiling reached", untilPoolBack: "ceiling" },
      async () => ({ message: task, event: { type: "ceiling_reached", payload: { job } } }),
      async () => {},
    ),
};

const said = (r: OpsTold) => ("told" in r ? `told the live ${r.told}` : "woke" in r ? `woke ${r.woke ?? "(quietly)"}` : "held" in r ? "held for its turn end" : null);

async function wakeAboutCeiling(row: SpendCeilingRow, world: CeilingNotifyWorld, log: (msg: string) => void): Promise<void> {
  const product = await getProduct(row.productId);
  if (!product) return;
  const capUsd = row.capUsd ?? 0;
  if (product.rolesOn.includes("product_manager")) {
    const result = said(await world.tell(product.id, "product_manager", ceilingReachedTask(product.name, capUsd)));
    if (result) log(`ceiling reached: product_manager on ${product.name}: ${result}`);
  }
  if (product.rolesOn.includes("ops_manager")) {
    const result = said(await world.tell(product.id, "ops_manager", ceilingReachedOpsTask(product.name, capUsd)));
    if (result) log(`ceiling reached: ops_manager on ${product.name}: ${result}`);
  }
}

/** One tick: every product's ceiling, transitioned or not. */
export async function sweepCeilingNotify(
  world: CeilingNotifyWorld = managerWorld,
  log: (msg: string) => void = () => {},
): Promise<void> {
  // One at a time (AFK-654): a tick that overlaps a slow one would read the
  // same crossings. The claim below is what keeps the wake to one; this keeps
  // two ticks from doing the reading twice.
  if (sweeping) return;
  sweeping = true;
  try {
    await sweepOnce(world, log);
  } finally {
    sweeping = false;
  }
}

let sweeping = false;

async function sweepOnce(world: CeilingNotifyWorld, log: (msg: string) => void): Promise<void> {
  for (const row of await listSpendCeilings()) {
    const over = ceilingReached(row);
    const was = await ceilingWasOver(row.productId);
    if (over && !was) {
      // Claim the crossing first, then wake (AFK-654): only the call that
      // flipped the stored state from not-over wakes anyone. A wake that
      // throws is not retried, as before — the claim stays.
      if (!(await setCeilingOver(row.productId, true))) continue;
      try {
        await wakeAboutCeiling(row, world, log);
      } catch (e) {
        serverLog.error("ceiling-notify-sweep", `the ceiling notify sweep could not wake about ${row.productId}'s ceiling`, e);
      }
    } else if (!over && was) {
      await setCeilingOver(row.productId, false);
    }
  }
}

/**
 * The sweep's clock, started from `instrumentation.ts` beside the others. Its
 * first tick runs within seconds, the same reason the work review sweep's
 * does: a ceiling crossed while the platform was down should still be told
 * about when it is back.
 */
export const ceilingNotifyClock: ClockSpec = {
  name: "ceiling notify sweep",
  everyMs: CEILING_NOTIFY_SWEEP_MS,
  tick: () => sweepCeilingNotify(managerWorld, serverLog.said("ceiling-notify-sweep")),
};
