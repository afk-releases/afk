import type { ClockSpec } from "./clock";
import { carryingActs } from "./clock";
import type { Product } from "./domain/products";
import { getSession } from "./store/bound/sessions";
import { listProducts } from "./store/bound/products";
import {
  claimHandOns,
  dropHandOnFloor,
  handOnFloor,
  moveHandOnFloor,
  settledHistoryUpTo,
  startHandOnFloor,
  uncoveredHandOns,
  unclaimHandOns,
  untoldHandOns,
} from "./store/bound/hand-ons";
import type { HandOnEntry } from "./store/hand-ons";
import { plansOf } from "./plans";
import { originRef } from "./session-rows";
import { roleWakes } from "./role-wakes";
import { toldHow } from "./told-how";
import { withStamp, type ToldStamp } from "./told-stamp";
import { explorationsHandedOnTask } from "./wakes";
import { EXPLORATION_HANDED_ON_LABEL } from "./domain/sessions";
import { log } from "./log";

/**
 * The hand-on (AFK-10210): on a product whose product manager is on, what an
 * exploration files there, and each change it makes to a todo's title or
 * body there, is handed to the product manager to finish. The exploration
 * settled the work with a person; the product manager writes its criteria,
 * records the decision on the Roadmap, groups it into an epic and places it.
 *
 * It reads `todo_history`, which every path that writes a todo writes, so no
 * filing is missed whichever tool made it, at product or client altitude, on
 * this product or from another. An ask or a trust todo is never handed on,
 * nor a todo already closed.
 *
 * **Together.** One exploration's entries wait until it has written none for
 * {@link HAND_ON.quietMs} while its session is not mid-turn, so a filing card
 * of several todos is one message; and go anyway {@link HAND_ON.longestMs}
 * after the first, so a turn that hangs, or waits hours on a person, never
 * holds them back.
 *
 * **Once.** Claimed, then told (AFK-654): a tell stamps each entry it names,
 * conditional on the stamp it was read with, and carries the claim as a
 * `hand-on` stamp, which the lost-tells sweep puts back where the product
 * manager never heard it. A refused or failed tell puts it back at once.
 *
 * **Again.** A filing whose open todo no criteria cover, on it or on its
 * epic, is told again every {@link HAND_ON.retellMs}, as a readiness check is
 * asked again: on a product that checks readiness the todo is held until
 * criteria cover it (`listReadinessPending`), so somebody is always being asked.
 *
 * **From when.** A product's floor is the newest history entry when the sweep
 * first sees its product manager on, and nothing before it is told; the floor
 * goes when the role goes off, so switching it on again starts afresh. The
 * floor moves up past what no hand-on will take, so a tick reads only recent
 * history.
 */
export const HAND_ON = {
  everyMs: 60_000,
  quietMs: 5 * 60_000,
  longestMs: 30 * 60_000,
  retellMs: 3 * 60 * 60_000,
  /** How old an entry is before the floor may pass it: an older transaction can still commit an entry numbered below the newest. */
  settleMs: 5 * 60_000,
};

/** What a tick needs of the world beyond the store — the suite scripts it. */
export interface HandOnWorld {
  products: () => Promise<Product[]>;
  /** Tell the product manager these words, live or woken: false where they reached nobody, and `untell` has run. */
  tell: (productId: string, said: { message: ReturnType<typeof explorationsHandedOnTask>; event: { type: "explorations_handed_on"; payload: unknown } }, untell: () => Promise<void>) => Promise<boolean>;
}

const platformWorld: HandOnWorld = {
  products: async () => await listProducts("active"),
  tell: async (productId, said, untell) =>
    toldHow(
      await roleWakes.tell(
        { roleOf: { productId, job: "product_manager" } },
        async () => said,
        { key: "explorations_handed_on", ifAway: "wake", wake: { label: EXPLORATION_HANDED_ON_LABEL, attended: false, waitsForMoney: true }, untell },
      ),
    ) !== null,
};

/** One exploration's entries, by the session that made them, in the order it first wrote. */
function byExploration(entries: HandOnEntry[]): HandOnEntry[][] {
  const groups = new Map<string, HandOnEntry[]>();
  for (const e of entries) groups.set(e.sessionId, [...(groups.get(e.sessionId) ?? []), e]);
  return [...groups.values()];
}

/** Whether one exploration's untold entries are due: quiet and between turns, or waiting the longest. */
export function handOnDue(entries: readonly HandOnEntry[], now: number): boolean {
  const first = Math.min(...entries.map((e) => Date.parse(e.at)));
  const last = Math.max(...entries.map((e) => Date.parse(e.at)));
  if (now - first >= HAND_ON.longestMs) return true;
  return now - last >= HAND_ON.quietMs && !entries[0].midTurn;
}

/** Each todo once, in the order its first entry came. */
function todosOf(entries: readonly HandOnEntry[]) {
  const seen = new Map<string, { ref: string; title: string }>();
  for (const e of entries) if (!seen.has(e.todoId)) seen.set(e.todoId, { ref: e.ref, title: e.title });
  return [...seen.values()];
}

/** Claim these entries, tell the product manager, and put the claim back where the words reached nobody. */
async function handOn(productId: string, entries: HandOnEntry[], again: boolean, now: number, world: HandOnWorld): Promise<boolean> {
  const at = new Date(now).toISOString();
  const reads = entries.map((e) => ({ id: e.id, prev: e.handedOnAt }));
  const claimed = new Set(await claimHandOns(reads, at));
  const taken = entries.filter((e) => claimed.has(e.id));
  if (taken.length === 0) return false;
  const back = reads.filter((r) => claimed.has(r.id));
  const untell = async () => void (await unclaimHandOns(back, at));
  const session = await getSession(taken[0].sessionId);
  const exploration = (await originRef(session)) ?? session?.title ?? taken[0].sessionId;
  const { plans, designs } = await plansOf(taken[0].sessionId);
  // A todo filed and then changed in one batch is named as filed.
  const filed = todosOf(taken.filter((e) => e.kind === "filed"));
  const changed = todosOf(taken.filter((e) => e.kind === "changed")).filter((t) => !filed.some((f) => f.ref === t.ref));
  const told: ToldStamp = { kind: "hand-on", entries: back, at };
  const said = {
    message: explorationsHandedOnTask({ exploration, filed, changed, plans, designs, again }),
    event: withStamp("explorations_handed_on", { exploration, filed: filed.map((t) => t.ref), changed: changed.map((t) => t.ref), ...(again ? { again } : {}) }, told),
  };
  // A first hand-on carries the exploration's person's act, so it wakes the product manager on the tier too; a re-tell is the clock's own (AFK-2459).
  const tell = () => world.tell(productId, said, untell);
  try {
    return again ? await tell() : await carryingActs(tell);
  } catch (e) {
    await untell();
    throw e;
  }
}

/** One product: start or drop its floor, hand on what is due, tell again what is still uncovered, and move the floor up. */
async function sweepProduct(product: Product, now: number, world: HandOnWorld): Promise<void> {
  if (!product.rolesOn.includes("product_manager")) {
    if ((await handOnFloor(product.id)) !== null) await dropHandOnFloor(product.id);
    return;
  }
  const floor = await handOnFloor(product.id);
  if (floor === null) {
    await startHandOnFloor(product.id);
    return;
  }
  const untold = await untoldHandOns(product.id, floor);
  const waiting: HandOnEntry[] = [];
  for (const group of byExploration(untold)) {
    if (!handOnDue(group, now) || !(await handOn(product.id, group, false, now, world))) waiting.push(...group);
  }
  const uncovered = await uncoveredHandOns(product.id, new Date(now - HAND_ON.retellMs).toISOString());
  for (const group of byExploration(uncovered)) await handOn(product.id, group, true, now, world);
  // Up to the newest settled entry, but never past one still waiting to be told.
  const settled = await settledHistoryUpTo(floor, new Date(now - HAND_ON.settleMs).toISOString());
  if (settled === null) return;
  const lowestWaiting = waiting.length > 0 ? Math.min(...waiting.map((e) => e.id)) - 1 : Infinity;
  await moveHandOnFloor(product.id, floor, Math.min(settled, lowestWaiting));
}

/** One tick: every active product, each wrapped so one failing never stops the rest. */
export async function sweepHandOns(now = Date.now(), world: HandOnWorld = platformWorld, say: (msg: string) => void = () => {}): Promise<void> {
  for (const product of await world.products()) {
    try {
      await sweepProduct(product, now, world);
    } catch (e) {
      say(`hand-on: could not hand ${product.name}'s exploration work to its product manager (${e instanceof Error ? e.message : e})`);
    }
  }
}

/** The sweep's clock, started from `clocks.ts` beside the others. */
export const handOnClock: ClockSpec = {
  name: "hand-on sweep",
  everyMs: HAND_ON.everyMs,
  tick: (now) => sweepHandOns(now.getTime(), platformWorld, log.said("hand-on-sweep")),
};
