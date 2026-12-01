import { describe, expect, it } from "vitest";
import type { Connection } from "./store";
import { createProduct, getProduct, setProductRole, updateProduct } from "@/lib/store/bound/products";
import { setPace } from "@/lib/store/bound/roadmap";
import { createSession } from "@/lib/store/bound/sessions";
import { recordSpend } from "@/lib/store/bound/spend";
import { invalidatePaceSpend } from "./pace-read";
import { moneyWaitView } from "./money-wait-view";

/** What a role page's pass card reads while their due wake waits for money (AFK-1948). */
describe("moneyWaitView", () => {
  async function spentWithDuePass(pace: number) {
    const product = await createProduct(`Money view ${Math.random()}`);
    await setProductRole(product.id, "security_lead", true);
    // Never run with a schedule set: due at once.
    await updateProduct(product.id, { securityPassIntervalDays: 7 });
    await setPace(product.id, pace);
    const s = await createSession("product", product.id, "Explore");
    await recordSpend({ source: "session", costUsd: 140, sessionId: s.id, at: new Date().toISOString() });
    invalidatePaceSpend();
    return (await getProduct(product.id))!;
  }

  it("names a due pass held for money with the line its wake is refused on", async () => {
    const product = await spentWithDuePass(20);
    expect(await moneyWaitView(product)).toEqual({
      passes: { security: "Waits for money: the last 7 days spent $140, a week at $20 a day." },
    });
  });

  it("says nothing of a first pass its role's switch-on time hasn't reached (AFK-2864)", async () => {
    const product = await spentWithDuePass(20);
    const conn = (globalThis as unknown as { __afkConnection: Connection }).__afkConnection;
    await conn.db
      .prepare("UPDATE product_roles SET enabled_at = statement_timestamp() + interval '4 hours' WHERE product_id = ? AND role = 'security_lead'")
      .run(product.id);
    expect(await moneyWaitView(product)).toEqual({ passes: {} });
  });

  it("says nothing where money allows, or where nothing is due", async () => {
    expect(await moneyWaitView(await spentWithDuePass(500))).toEqual({ passes: {} });
    const idle = await createProduct(`Money idle ${Math.random()}`);
    await setPace(idle.id, 1);
    expect(await moneyWaitView((await getProduct(idle.id))!)).toEqual({ passes: {} });
  });
});
