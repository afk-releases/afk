import { listProducts } from "./store/bound/products";
import { landingsSweepSaidAt, stampLandingsSweep, sweepDelivered, sweepLifts, sweepMark, sweepTodoTexts } from "./store/bound/sweep-reads";
import type { Product } from "./domain/products";
import type { ClockSpec } from "./clock";
import { HUB_TARGET } from "./sweep-read";
import { landingsSweepTask, type LandingsSweepLift, type PlatformText } from "./wakes";
import { log as serverLog } from "./log";

/**
 * The tech lead's Landings sweep (AFK-10940, part 4 of AFK-10876's plan):
 * the sweep of what landed, was delivered and closed, in a wake of its own,
 * so a question or a message wake answers without it. Every ten minutes,
 * for each active product with the tech lead on, it is due where, since it
 * was last said:
 *
 * - a delivery to any target lifted a live check's wait (Decided 7);
 * - a `hub` delivery finished;
 * - or a day passed with neither, the backstop; and at once on a product
 *   where it was never said.
 *
 * Its words are said through `tellRole` under one key per product: told
 * to a live tech lead, held for its turn end where it is finishing, and
 * otherwise woken as *Landings sweep · <day>*, kept until heard. Words not
 * yet heard are replaced by the next tick's, so each lists from the tech
 * lead's recorded mark (`read_sweep`'s, AFK-10938), never from the last
 * stamp, and a list built later holds every lift an earlier one did. The
 * stamp is when the words were last said, which is all the next tick's
 * triggers read.
 */
export const LANDINGS_SWEEP_MS = 10 * 60 * 1000;
export const LANDINGS_SWEEP_DAY_MS = 24 * 3_600_000;
/** How far short of its day a tick still counts as due: a tick's own drift, well inside one sweep. */
export const LANDINGS_SWEEP_SLACK_MS = 60_000;
export const LANDINGS_SWEEP_LABEL = "Landings sweep";
/** The key its words are saved under, one per product, so a later tick's replace words not yet heard. */
export const LANDINGS_SWEEP_KEY = "landings_sweep";
/** The most lifted checks, and `hub` deliveries, the words list; read_sweep lists the rest. */
export const LANDINGS_SWEEP_LISTED = 20;

/**
 * Whether a lifted check's text reads a boot's or a handover's lines in a
 * log (the tech lead's term, Decided 7): it names a log and a boot, a
 * handover, a restart or a rollout. A match, not a reading: the words tell
 * the tech lead to put first any other it finds.
 */
export function readsBootLog(text: string): boolean {
  return /\blogs?\b/i.test(text) && /\b(boot(s|ed|ing)?|hand-?overs?|restart(s|ed)?|roll-?outs?)\b/i.test(text);
}

/** What a tick needs of the world beyond the store — the suite scripts it. */
export interface LandingsSweepWorld {
  tell: (productId: string, task: PlatformText) => Promise<void>;
}

const managerWorld: LandingsSweepWorld = {
  tell: async (productId, task) => {
    const { tellRole } = await import("./role-words");
    await tellRole({ productId, job: "tech_lead" }, LANDINGS_SWEEP_KEY, { message: task, event: { type: "landings_sweep", payload: {} } }, { wakeLabel: LANDINGS_SWEEP_LABEL });
  },
};

/** Why the sweep is due on a product since `said`, a clause a reason, or none where it isn't. */
async function dueBecause(product: Product, said: string | null, now: Date): Promise<string[]> {
  if (!said) return ["no Landings sweep has run on this product before"];
  const at = now.toISOString();
  const [lifts, hub] = await Promise.all([sweepLifts(product.id, said, at), sweepDelivered(product.id, HUB_TARGET, said, at)]);
  const why: string[] = [];
  if (lifts.length > 0) {
    const checks = new Set(lifts.map((l) => l.ref)).size;
    why.push(`${checks === 1 ? "a delivery lifted a live check's wait" : `deliveries lifted ${checks} live checks' waits`} since the last one, at ${said}`);
  }
  if (hub.length > 0) why.push(`\`hub\` took ${hub.length === 1 ? "a delivery" : `${hub.length} deliveries`} since the last one`);
  if (why.length === 0 && now.getTime() - Date.parse(said) >= LANDINGS_SWEEP_DAY_MS - LANDINGS_SWEEP_SLACK_MS) why.push(`a day has passed since the last one, at ${said}`);
  return why;
}

/** The words: the lifts and `hub` deliveries from the mark, or with none kept, from the last stamp or a day back. */
async function wordsFor(product: Product, said: string | null, why: string[], now: Date): Promise<PlatformText> {
  const mark = await sweepMark("tech_lead", product.id);
  const since = mark ?? said ?? new Date(now.getTime() - LANDINGS_SWEEP_DAY_MS).toISOString();
  const at = now.toISOString();
  const [lifted, hub] = await Promise.all([sweepLifts(product.id, since, at), sweepDelivered(product.id, HUB_TARGET, since, at)]);
  // One line a check, at the delivery that lifted it last.
  const byRef = new Map(lifted.map((l) => [l.ref, l]));
  const texts = await sweepTodoTexts(product.id, [...byRef.keys()]);
  const lifts: LandingsSweepLift[] = [...byRef.values()].map((l) => ({ ref: l.ref, title: l.title, target: l.target, version: l.deliveryVersion, deliveredAt: l.deliveredAt, bootLog: readsBootLog(`${l.title}\n${texts.get(l.ref) ?? ""}`) }));
  // The boot and handover checks first, so a long list cuts the others.
  lifts.sort((a, b) => Number(b.bootLog) - Number(a.bootLog));
  const listed = lifts.slice(0, LANDINGS_SWEEP_LISTED);
  const hubListed = hub.slice(-LANDINGS_SWEEP_LISTED);
  return landingsSweepTask({
    why,
    mark,
    since,
    lifts: listed,
    liftsMore: lifts.length - listed.length,
    hub: hubListed.map((d) => ({ version: d.version, deliveredAt: d.deliveredAt })),
    hubMore: hub.length - hubListed.length,
  });
}

/** One product's tick: whether the sweep was said. */
export async function tickLandingsSweep(product: Product, now: Date, world: LandingsSweepWorld = managerWorld): Promise<boolean> {
  if (!product.rolesOn.includes("tech_lead")) return false;
  const said = await landingsSweepSaidAt(product.id);
  const why = await dueBecause(product, said, now);
  if (why.length === 0) return false;
  await world.tell(product.id, await wordsFor(product, said, why, now));
  await stampLandingsSweep(product.id, now.toISOString());
  return true;
}

/** One tick over every active product, each apart, so one that fails holds up none of the rest. */
export async function runLandingsSweep(now: Date = new Date(), world: LandingsSweepWorld = managerWorld, log: (msg: string) => void = () => {}): Promise<number> {
  let said = 0;
  for (const product of await listProducts("active")) {
    try {
      if (await tickLandingsSweep(product, now, world)) {
        said += 1;
        log(`landings sweep: said to the tech lead on ${product.name}`);
      }
    } catch (e) {
      serverLog.error("landings-sweep", `the Landings sweep failed on ${product.slug}`, e);
    }
  }
  return said;
}

/** The sweep's clock, started from `clocks.ts`. */
export const landingsSweepClock: ClockSpec = {
  name: "Landings sweep",
  everyMs: LANDINGS_SWEEP_MS,
  tick: (now) => runLandingsSweep(now, managerWorld, (msg) => serverLog.info("landings-sweep", msg)),
};
