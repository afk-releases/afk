import { describe, expect, it } from "vitest";
import type { Product } from "../domain/products";
import { putBackLostTells } from "../lost-tells";
import type { OpsSaid, OpsSettled, OpsTell } from "../ops-tell";
import { createProduct, setProductRole } from "../store/bound/products";
import { appendSessionEvent, createSession, reconcileDeadSessions, recordSessionStatus } from "../store/bound/sessions";
import { getSetting } from "../store/bound/settings";
import { carriesStamp, TOLD_EVENTS } from "../told-stamp";
import { stuckKey, tellStuckPromotion } from "./promote-stuck";

/** The ops manager told once of afk's evaluation held by what only an evaluating call starts (AFK-12481). */

/** A teller that answers `answer`, keeping what it was told. */
function teller(answer: OpsSettled = { told: "s1" }): { tell: OpsTell; said: OpsSaid[] } {
  const said: OpsSaid[] = [];
  const tell: OpsTell = async (_p, _how, say, settled) => {
    const words = await say(null);
    if (words) said.push(words);
    await settled(answer);
    return answer;
  };
  return { tell, said };
}

const LINE = "range review: no release Verify has read 1 commit since a0a0a0a yet; evaluating the delivery asks for one";
const WHY = "afk's 3 tries at v1aaaaa are spent";
const SAID = { line: LINE, why: WHY };
const evaluation = (id: string) => ({ id, target: "prd", version: "v1aaaaaaaaaa1234" });

async function product(roles: "ops_manager"[] = ["ops_manager"]): Promise<Product> {
  const p = await createProduct(`promote-stuck-${Math.random().toString(36).slice(2)}`);
  for (const r of roles) await setProductRole(p.id, r, true);
  return { ...p, rolesOn: roles } as Product;
}

describe("afk's promotion held, told once (AFK-12481)", () => {
  it("tells the ops manager once for each evaluation, naming it and the line, and again for a later one", async () => {
    const p = await product();
    const { tell, said } = teller();
    expect(await tellStuckPromotion(p, evaluation("d1"), SAID, tell)).toBe(true);
    expect(await tellStuckPromotion(p, evaluation("d1"), SAID, tell)).toBe(false);
    expect(said).toHaveLength(1);
    const words = String(said[0].message);
    for (const s of ["prd", "v1aaaaaaaaaa", "delivery d1", LINE, WHY]) expect(words).toContain(s);
    expect(said[0].event).toMatchObject({ type: "afk_promotion_stuck", payload: { target: "prd", delivery: "d1", line: LINE } });
    expect(await tellStuckPromotion(p, evaluation("d2"), SAID, tell)).toBe(true);
    expect(said).toHaveLength(2);
  });

  it("tells again where nobody heard, and on a product whose ops manager is off claims it alone, once", async () => {
    const p = await product();
    const deaf = teller({ refused: "off" });
    expect(await tellStuckPromotion(p, evaluation("d1"), SAID, deaf.tell)).toBe(true);
    const { tell, said } = teller();
    expect(await tellStuckPromotion(p, evaluation("d1"), SAID, tell)).toBe(true);
    expect(said).toHaveLength(1);

    const off = await product([]);
    const none = teller();
    expect(await tellStuckPromotion(off, evaluation("d1"), SAID, none.tell)).toBe(true);
    expect(await tellStuckPromotion(off, evaluation("d1"), SAID, none.tell)).toBe(false);
    expect(none.said).toHaveLength(0);
  });

  it("stamps its claim on its event, so a restart that ends the woken ops manager before its first turn puts it back, and the next tick tells again", async () => {
    expect(TOLD_EVENTS).toContain("afk_promotion_stuck");
    const p = await product();
    const woke = teller({ woke: "s1" });
    await tellStuckPromotion(p, evaluation("d1"), SAID, woke.tell);
    const event = woke.said[0].event!;
    expect(carriesStamp(event)).toBe(true);
    expect(event.payload).toMatchObject({ told: { kind: "setting", key: stuckKey(p.id, "prd"), value: "d1" } });

    const row = await createSession("product", p.id, "Ops manager", "ops_manager");
    await appendSessionEvent(row.id, event.type, event.payload);
    await recordSessionStatus(row.id, "starting");
    await reconcileDeadSessions([]);
    expect(await putBackLostTells([row.id])).toBe(1);
    expect(await getSetting(stuckKey(p.id, "prd"))).not.toBe("d1");

    const again = teller();
    expect(await tellStuckPromotion(p, evaluation("d1"), SAID, again.tell)).toBe(true);
    expect(await tellStuckPromotion(p, evaluation("d1"), SAID, again.tell)).toBe(false);
    expect(again.said).toHaveLength(1);
  });
});
