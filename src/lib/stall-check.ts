import type { ClockSpec } from "./clock";
import type { StallSpell } from "./domain/delivery-chains";
import type { Product } from "./domain/products";
import { findingTell, registerOwner, tellOnce, type FindingTell } from "./findings";
import { afkOf } from "./route-timings";
import { stallWords } from "./wakes";

/**
 * The stall check (AFK-2295), on the leader: each spell of long stalls
 * (`stall_spells`, which every process's flush writes) not yet told reaches
 * the owner of Q1 once (`registerOwner`), on the afk product, whose register it
 * is, through `SessionManager.tell`, as the route check's words do: a live
 * owner is told, one finishing hears at its turn end, and one with no
 * session live is woken with the words. A spell is keyed by its holder, the
 * clock whose own code held the thread (AFK-2338), or `none`, never a clock
 * whose tick was only in flight, and a new one starts after its hold, two
 * quiet hours (`READINGS.stall`, rule 2.17), so neither a restart nor an
 * Install now tells a holder again while it keeps stalling.
 *
 * Every minute, since a stall past five seconds is a freeze somebody felt,
 * and the flush adds a minute's stalls at a time. Readings are kept 30 days,
 * as route timings' are.
 */
export const CHECK_MS = 60_000;
export const KEEP_MS = 30 * 24 * 3_600_000;

export interface StallCheckWorld {
  untoldStallSpells: () => Promise<StallSpell[]>;
  /** Stamp spells told to `role` at `at`, where never told: those claimed. */
  claimStallSpells: (holders: string[], role: string, at: string) => Promise<StallSpell[]>;
  /** Take that claim's stamps off again: the words never arrived. */
  unclaimStallSpells: (holders: string[], role: string, at: string) => Promise<void>;
  pruneStallReadings: (beforeIso: string) => Promise<void>;
  /** The product whose register the board's stalls read against: afk's own. */
  afkProduct: () => Promise<Product | null>;
  /** Words to a role through the one door, as every told-once reading's (`FindingTell`). */
  tell: FindingTell;
}

export async function checkStalls(world: StallCheckWorld, now: Date): Promise<{ reached: number }> {
  await world.pruneStallReadings(new Date(now.getTime() - KEEP_MS).toISOString());
  if ((await world.untoldStallSpells()).length === 0) return { reached: 0 };
  const product = await world.afkProduct();
  if (!product) return { reached: 0 };
  const role = registerOwner("Q1", product.rolesOn);
  if (!role) return { reached: 0 };
  const reached = await tellOnce(world.tell, product.id, role, {
    reading: "stall",
    due: world.untoldStallSpells,
    claim: async (due, role, at) => await world.claimStallSpells(due.map((s) => s.holder), role, at),
    unclaim: async (spells, role, at) => await world.unclaimStallSpells(spells.map((s) => s.holder), role, at),
    words: (spells) => ({
      message: stallWords(spells),
      event: { type: "stall_spells", payload: { spells: spells.map((s) => ({ holder: s.holder, since: s.since, lastAt: s.lastAt, lastMs: s.lastMs, lastGcMs: s.lastGcMs ?? null })) } },
    }),
  });
  return { reached };
}

async function platformWorld(): Promise<StallCheckWorld> {
  const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/stall-readings")) };
  const { roleWakes } = await import("./role-wakes");
  return {
    untoldStallSpells: db.untoldStallSpells,
    claimStallSpells: db.claimStallSpells,
    unclaimStallSpells: db.unclaimStallSpells,
    pruneStallReadings: db.pruneStallReadings,
    afkProduct: async () => afkOf(await db.listProducts("active")),
    tell: findingTell(roleWakes, "stall"),
  };
}

export const stallCheckClock: ClockSpec = {
  name: "stall check",
  everyMs: CHECK_MS,
  tick: async (now) => await checkStalls(await platformWorld(), now),
};
