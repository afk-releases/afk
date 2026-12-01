import type { ClockSpec } from "./clock";
import { isPassSpell, passSpellReasons, type HeldWake } from "./domain/delivery-chains";
import type { RoleJob } from "./domain/jobs";
import type { Product } from "./domain/products";
import { findingTell, registerOwner, tellOnce, type FindingTell } from "./findings";
import { afkOf } from "./route-timings";
import { heldWakeWords, type HeldWakeWordsRow } from "./wakes";

/**
 * The held-wake check (AFK-8391), on the leader: each spell of a role's
 * unattended wakes refused `already-live` by one live session at rest
 * (`held_wakes`, which `logRefusal` in `role-wakes.ts` writes at every
 * refusal), or of a scheduled pass refused by one cause after another
 * (AFK-9568, held under `pass:<kind>`), that has stood `HELD_LINE_MS`, and is not yet told, reaches
 * afk's ops manager once, Q7's owner (`registerOwner`), on the afk product,
 * whose register it is, through the one door, as the stall check's words
 * do. A spell held by afk's own ops manager goes to afk's tech lead instead,
 * since the door would hand those words to the very session holding the
 * role. A spell is keyed by product, job and holder, and a new one starts
 * after two quiet hours or a refusal that found the holder mid-turn
 * (`READINGS.wake`, rule 2.17), so neither a restart nor the next tick tells
 * a holder again while it keeps holding.
 *
 * Every five minutes: a held wake is told hours late or not at all, so a
 * minute's grain buys nothing. Spells are kept 30 days, as stalls' are.
 */
export const CHECK_MS = 5 * 60_000;
export const KEEP_MS = 30 * 24 * 3_600_000;

/**
 * How long a spell's own refusals must span before it is told: two hours,
 * two missed tries of the shortest interval a role is woken at, the Delivery
 * lead's hourly Events. A longer wake's first try past due is refused the
 * same way, and every sweep that tries it again does so within the hour, so
 * a weekly pass held from its due time tells two hours after. Measured from
 * the spell's first refusal to its latest, never to the clock's now, so a
 * holder that refuses once and then ends never tells.
 */
export const HELD_LINE_MS = 2 * 3_600_000;

export interface HeldWakeCheckWorld {
  dueHeldWakes: (spanMs: number) => Promise<HeldWake[]>;
  /** Stamp spells told to `role` at `at`, where never told: those claimed. */
  claimHeldWakes: (held: HeldWake[], role: string, at: string) => Promise<HeldWake[]>;
  /** Take that claim's stamps off again: the words never arrived. */
  unclaimHeldWakes: (held: HeldWake[], role: string, at: string) => Promise<void>;
  pruneHeldWakes: (beforeIso: string) => Promise<void>;
  /** The product whose register Q7 is: afk's own. */
  afkProduct: () => Promise<Product | null>;
  /** A held product's name and a holder's ref, as the words name them. */
  productName: (id: string) => Promise<string | null>;
  sessionRef: (id: string) => Promise<string | null>;
  /** Words to a role through the one door, as every told-once reading's (`FindingTell`). */
  tell: FindingTell;
}

/** Who hears of a spell on `afk`: its tech lead where the holder is afk's own ops manager, else Q7's owner; null where that role is off. */
export function heldWakeHearer(held: Pick<HeldWake, "ownerId" | "job">, afk: Product): RoleJob | null {
  if (held.ownerId === afk.id && held.job === "ops_manager") return afk.rolesOn.includes("tech_lead") ? "tech_lead" : null;
  return registerOwner("Q7", afk.rolesOn);
}

export async function checkHeldWakes(world: HeldWakeCheckWorld, now: Date): Promise<{ reached: number }> {
  await world.pruneHeldWakes(new Date(now.getTime() - KEEP_MS).toISOString());
  if ((await world.dueHeldWakes(HELD_LINE_MS)).length === 0) return { reached: 0 };
  const afk = await world.afkProduct();
  if (!afk) return { reached: 0 };
  let reached = 0;
  for (const role of ["ops_manager", "tech_lead"] as const) {
    // Each hearer's claim takes only its own spells, so neither takes the other's.
    const due = async () => (await world.dueHeldWakes(HELD_LINE_MS)).filter((h) => heldWakeHearer(h, afk) === role);
    if ((await due()).length === 0) continue;
    reached += await tellOnce(world.tell, afk.id, role, {
      reading: "wake",
      due,
      claim: async (held, role, at) => await world.claimHeldWakes(held, role, at),
      unclaim: async (held, role, at) => await world.unclaimHeldWakes(held, role, at),
      words: async (held) => {
        const rows: HeldWakeWordsRow[] = [];
        for (const h of held) rows.push(await wordsRow(world, h));
        return {
          message: heldWakeWords(rows),
          event: { type: "held_wakes", payload: { held: held.map((h) => ({ ownerId: h.ownerId, job: h.job, holder: h.holder, since: h.since, lastAt: h.lastAt, label: h.label })) } },
        };
      },
    });
  }
  return { reached };
}

/**
 * A spell as the words name it: its holder's ref, or on a pass's spell
 * (AFK-9568), whose holder names no session, the ref of each pass that
 * refused it.
 */
async function wordsRow(world: HeldWakeCheckWorld, h: HeldWake): Promise<HeldWakeWordsRow> {
  const productName = (await world.productName(h.ownerId)) ?? h.ownerId;
  if (!isPassSpell(h)) return { ...h, productName, holderRef: (await world.sessionRef(h.holder)) ?? h.holder };
  const reasons: NonNullable<HeldWakeWordsRow["reasons"]> = [];
  for (const r of passSpellReasons(h.holderStatus)) reasons.push({ reason: r.reason, holderRef: r.session ? ((await world.sessionRef(r.session)) ?? r.session) : null });
  return { ...h, productName, holderRef: h.holder, reasons };
}

async function platformWorld(): Promise<HeldWakeCheckWorld> {
  const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/held-wakes")) };
  const { roleWakes } = await import("./role-wakes");
  return {
    dueHeldWakes: db.dueHeldWakes,
    claimHeldWakes: db.claimHeldWakes,
    unclaimHeldWakes: db.unclaimHeldWakes,
    pruneHeldWakes: db.pruneHeldWakes,
    afkProduct: async () => afkOf(await db.listProducts("active")),
    productName: async (id) => (await db.getProduct(id))?.name ?? null,
    sessionRef: async (id) => (await db.getSession(id))?.ref ?? null,
    tell: findingTell(roleWakes, "wake"),
  };
}

export const heldWakeCheckClock: ClockSpec = {
  name: "held-wake check",
  everyMs: CHECK_MS,
  tick: async (now) => await checkHeldWakes(await platformWorld(), now),
};
