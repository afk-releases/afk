import { describe, expect, it } from "vitest";
import type { Product } from "../domain/products";
import { putBackLostTells } from "../lost-tells";
import type { OpsSaid, OpsSettled, OpsTell } from "../ops-tell";
import { createProduct, setProductRole } from "../store/bound/products";
import { appendSessionEvent, createSession, reconcileDeadSessions, recordSessionStatus } from "../store/bound/sessions";
import { getSetting } from "../store/bound/settings";
import { carriesStamp, TOLD_EVENTS } from "../told-stamp";
import { spendWarning, tellProofSpend, toldKey } from "./proof-spend";

/** The ops manager told before a staging place's proof key runs out (AFK-11646). */

const spend = (o: Partial<Parameters<typeof spendWarning>[0]> = {}) => ({ month: "2026-11", usd: 20, last72hUsd: 3, proofsUsd: 12, proofs: 10, limitUsd: 50, ...o });
const NOV = new Date("2026-11-26T12:00:00.000Z");

/** A teller that hears, keeping what it was told. */
function teller(heard = true, answer?: OpsSettled): { tell: OpsTell; said: OpsSaid[] } {
  const said: OpsSaid[] = [];
  const tell: OpsTell = async (_p, _how, say, settled) => {
    const words = await say(null);
    if (words) said.push(words);
    const r = answer ?? (heard ? { told: "s1" } : { refused: "off" });
    await settled(r);
    return r;
  };
  return { tell, said };
}

const product = (): Product => ({ id: `p-${Math.random().toString(36).slice(2)}`, slug: "afk", name: "afk", rolesOn: ["ops_manager"] }) as unknown as Product;

describe("a proof key near its month's limit (AFK-11646)", () => {
  it("is due at 80% of the limit, or at 3 days or fewer away at the last 72 hours' pace, and not before", () => {
    // $20 of $50 at $1 a day: a month away.
    expect(spendWarning(spend(), NOV)).toEqual({ due: false, daysLeft: 30 });
    // November's own: $32 of $50 at about $6 a day is 3 days away, though the month's average says a week.
    expect(spendWarning(spend({ usd: 32, last72hUsd: 18 }), NOV)).toEqual({ due: true, daysLeft: 3 });
    expect(spendWarning(spend({ usd: 30, last72hUsd: 18 }), NOV).due).toBe(false);
    // 80% at no pace at all.
    expect(spendWarning(spend({ usd: 40, last72hUsd: 0 }), NOV)).toEqual({ due: true, daysLeft: null });
    // Past the limit, still due: nothing reads under it.
    expect(spendWarning(spend({ usd: 51, last72hUsd: 6 }), NOV)).toEqual({ due: true, daysLeft: 0 });
  });

  it("is none once a new month has begun: a reading of the month before tells nothing", () => {
    expect(spendWarning(spend({ usd: 45, last72hUsd: 18 }), new Date("2026-12-01T00:05:00.000Z")).due).toBe(false);
    expect(spendWarning(spend({ month: "2026-12", usd: 1, last72hUsd: 1 }), new Date("2026-12-01T06:00:00.000Z")).due).toBe(false);
  });

  it("tells the ops manager once for the month and limit, with the month to date, the proofs it paid for and the limit, and again for a raised limit or a new month", async () => {
    const p = product();
    const target = `stg-${Math.random().toString(36).slice(2)}`;
    const { tell, said } = teller();
    // Before the limit: told.
    await tellProofSpend(p, target, spend({ usd: 33.5, last72hUsd: 18, proofsUsd: 22.1, proofs: 19 }), { now: NOV, tell });
    expect(said).toHaveLength(1);
    const words = String(said[0].message);
    for (const s of ["$33.50 of $50.00", "2026-11", "$22.10 by 19 release proofs", "about 2.8 days away", "outside", "tried again each hour"]) expect(words).toContain(s);
    expect(said[0].event).toMatchObject({ type: "proof_spend_near_limit", payload: { target, usd: 33.5, limitUsd: 50 } });
    // The same month and limit: not again.
    await tellProofSpend(p, target, spend({ usd: 40, last72hUsd: 18 }), { now: NOV, tell });
    expect(said).toHaveLength(1);
    // A raised limit near its end again: told.
    await tellProofSpend(p, target, spend({ usd: 85, last72hUsd: 18, limitUsd: 100 }), { now: NOV, tell });
    expect(said).toHaveLength(2);
    // A new month: nothing until it crosses, then told.
    const dec = new Date("2026-12-10T00:00:00.000Z");
    await tellProofSpend(p, target, spend({ month: "2026-12", usd: 10, last72hUsd: 6, limitUsd: 100 }), { now: dec, tell });
    expect(said).toHaveLength(2);
    await tellProofSpend(p, target, spend({ month: "2026-12", usd: 85, last72hUsd: 18, limitUsd: 100 }), { now: dec, tell });
    expect(said).toHaveLength(3);
  });

  it("tells again where nobody heard, and tells nobody on a product whose ops manager is off", async () => {
    const target = `stg-${Math.random().toString(36).slice(2)}`;
    const p = product();
    const deaf = teller(false);
    await tellProofSpend(p, target, spend({ usd: 45 }), { now: NOV, tell: deaf.tell });
    const { tell, said } = teller();
    await tellProofSpend(p, target, spend({ usd: 45 }), { now: NOV, tell });
    expect(said).toHaveLength(1);
    const off = teller();
    await tellProofSpend({ ...p, rolesOn: [] } as Product, `${target}-off`, spend({ usd: 45 }), { now: NOV, tell: off.tell });
    await tellProofSpend(p, `${target}-none`, null, { now: NOV, tell: off.tell });
    expect(off.said).toHaveLength(0);
  });

  it("stamps its claim on its event, so a restart that ends the woken ops manager before its first turn puts it back, and the next run tells again, once (AFK-11851)", async () => {
    expect(TOLD_EVENTS).toContain("proof_spend_near_limit");
    const p = await createProduct(`proof-spend-${Math.random().toString(36).slice(2)}`);
    await setProductRole(p.id, "ops_manager", true);
    const product = { ...p, rolesOn: ["ops_manager"] } as Product;
    const target = `stg-${Math.random().toString(36).slice(2)}`;
    // An earlier limit's claim stands before this tell.
    const { tell: first } = teller(true, { told: "s0" });
    await tellProofSpend(product, target, spend({ usd: 45, limitUsd: 50 }), { now: NOV, tell: first });
    expect(await getSetting(toldKey(target))).toBe("2026-11:50.00");

    const woke = teller(true, { woke: "s1" });
    await tellProofSpend(product, target, spend({ usd: 85, limitUsd: 100 }), { now: NOV, tell: woke.tell });
    expect(woke.said).toHaveLength(1);
    const event = woke.said[0].event!;
    expect(carriesStamp(event)).toBe(true);
    expect(event.payload).toMatchObject({ target, told: { kind: "setting", key: toldKey(target), value: "2026-11:100.00" } });
    expect(await getSetting(toldKey(target))).toBe("2026-11:100.00");

    // The woken session never reaches its first turn: a restart ends it.
    const row = await createSession("product", p.id, "Ops manager", "ops_manager");
    await appendSessionEvent(row.id, event.type, event.payload);
    await recordSessionStatus(row.id, "starting");
    const { ended, errored } = await reconcileDeadSessions([]);
    expect([...ended, ...errored]).toContain(row.id);
    expect(await putBackLostTells([row.id])).toBe(1);
    expect(await getSetting(toldKey(target))).not.toBe("2026-11:100.00");

    // The next load run's reading tells again, and the one after it doesn't.
    const again = teller();
    await tellProofSpend(product, target, spend({ usd: 86, limitUsd: 100 }), { now: NOV, tell: again.tell });
    await tellProofSpend(product, target, spend({ usd: 87, limitUsd: 100 }), { now: NOV, tell: again.tell });
    expect(again.said).toHaveLength(1);
    expect(await getSetting(toldKey(target))).toBe("2026-11:100.00");
  });

  it("leaves a later claim alone where the lost words were an earlier limit's", async () => {
    const p = await createProduct(`proof-spend-${Math.random().toString(36).slice(2)}`);
    const product = { ...p, rolesOn: ["ops_manager"] } as Product;
    const target = `stg-${Math.random().toString(36).slice(2)}`;
    const woke = teller(true, { woke: "s1" });
    await tellProofSpend(product, target, spend({ usd: 45, limitUsd: 50 }), { now: NOV, tell: woke.tell });
    await tellProofSpend(product, target, spend({ usd: 85, limitUsd: 100 }), { now: NOV, tell: teller().tell });
    const row = await createSession("product", p.id, "Ops manager", "ops_manager");
    await appendSessionEvent(row.id, woke.said[0].event!.type, woke.said[0].event!.payload);
    await recordSessionStatus(row.id, "starting");
    await reconcileDeadSessions([]);
    expect(await putBackLostTells([row.id])).toBe(0);
    expect(await getSetting(toldKey(target))).toBe("2026-11:100.00");
  });
});
