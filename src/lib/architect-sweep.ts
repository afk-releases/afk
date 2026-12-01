import { getArchitectState } from "./store/bound/architect";
import { listProducts, roleEnabledAt } from "./store/bound/products";
import type { ClockSpec } from "./clock";
import { driftCount } from "./architecture";
import { acceptedArchitecture, architectWorld, checkDue, kickOffArchitect, redrawInForm, runArchitectCheck, type ArchitectWorld } from "./architect";
import { laneWorld, runPairCheck, type LaneWorld } from "./architect-lane";
import { log } from "./log";

/**
 * The architect's weekly check, on its clock (AFK-2427): every hour, each
 * active product with the architect on and an accepted Architecture whose
 * check is due (its interval, 7 days unless set, since it last ran) is
 * checked. The check itself is `runArchitectCheck`, which Check now runs
 * by hand: no drift wakes nobody. Beside it, the repo pairs that change
 * together are read (`runPairCheck`, AFK-2434), whatever the lane.
 *
 * It also kicks off an architect that is on but has never been kicked off,
 * with nothing accepted, once its role's `enabled_at` has passed (AFK-3331):
 * the migration that switched the role on for every product with a lander
 * dated each a few hours after the one before, so their first drawings come
 * in turn. A person's switch-on and a first lander kick it off at once
 * themselves. On the integration tier this clock's wake starts nothing.
 *
 * Before either, an architect whose drawing predates its form is told once
 * to bring it into the form (`redrawInForm`, AFK-5354).
 */
export const ARCHITECT_SWEEP_MS = 3_600_000;

export async function sweepArchitect(
  now: Date,
  world: ArchitectWorld = architectWorld,
  log: (msg: string) => void = () => {},
  lanes: LaneWorld = { ...laneWorld, tell: world.tell },
): Promise<string[]> {
  const checked: string[] = [];
  for (const product of await listProducts()) {
    if (product.status !== "active" || !product.rolesOn.includes("architect")) continue;
    try {
      const how = await redrawInForm(product.id, now, world);
      if (how) log(`architect on ${product.name} told to redraw in the new form: ${how}`);
    } catch (e) {
      log(`architect redraw on ${product.name} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    const state = await getArchitectState(product.id);
    if (!(await acceptedArchitecture(product.id))) {
      if (state?.kickedOffAt) continue;
      const from = await roleEnabledAt(product.id, "architect");
      if (from && Date.parse(from) > now.getTime()) continue;
      try {
        const how = await kickOffArchitect(product.id, now, world);
        if (how) log(`architect on ${product.name} kicked off: ${how}`);
      } catch (e) {
        log(`architect kick-off on ${product.name} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      continue;
    }
    if (!checkDue(state, now)) continue;
    try {
      const result = await runArchitectCheck(product.id, now, {}, world);
      if (result.ran) {
        checked.push(product.id);
        const found = driftCount(result.drift);
        if (found) log(`architect check on ${product.name}: ${found} drifted${result.told ? `, the architect ${result.how}` : result.why ? `, ${result.why}` : ""}`);
      }
      const pairs = await runPairCheck(product.id, lanes);
      if (pairs.ran && pairs.told.length) log(`architect check on ${product.name}: ${pairs.told.length} repo pairs change together, the architect told`);
    } catch (e) {
      log(`architect check on ${product.name} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return checked;
}

/** The sweep's clock, started from `instrumentation.ts` through `clocks.ts`. */
export const architectClock: ClockSpec = {
  name: "Architect check",
  everyMs: ARCHITECT_SWEEP_MS,
  tick: async (now) => void (await sweepArchitect(now, architectWorld, (msg) => log.info("architect-sweep", msg))),
};
