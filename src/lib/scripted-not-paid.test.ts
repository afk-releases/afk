import { describe, expect, it } from "vitest";
import { createAccount, getAccount, setAccountBudgets } from "@/lib/store/bound/accounts";
import { createClient } from "@/lib/store/bound/clients";
import { setPool } from "@/lib/store/bound/pools";
import { createProduct } from "@/lib/store/bound/products";
import { recordSpend } from "@/lib/store/bound/spend";
import { accountBudgetStatuses } from "./account-budgets";
import { paceView } from "./pace-view";

/*
 * AFK-2047: a scripted account calls no model and bills nothing, so no
 * reading of "paid" counts it. Each site is held here beside a paid account,
 * which still is.
 */
async function onAccount(provider: "scripted" | "anthropic") {
  const n = Math.random();
  const client = await createClient(`Fixture ${provider} ${n}`);
  const account = await createAccount(`Fixture ${provider} ${n}`, `/tokens/${provider}-${n}.json`, { provider });
  await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
  const product = await createProduct(`fixture-${provider}-${n}`, { clientId: client.id });
  await recordSpend({ source: "eval", costUsd: 3, productId: product.id, accountId: account.id });
  return { account, product };
}

describe("a scripted account is never counted as paid", () => {
  it("has no budget status, where a paid account has one", async () => {
    const scripted = await onAccount("scripted");
    const paid = await onAccount("anthropic");
    const ids = (await accountBudgetStatuses()).map((s) => s.accountId);
    expect(ids).toContain(paid.account.id);
    expect(ids).not.toContain(scripted.account.id);
  });

  it("takes no budgets, where a paid account does", async () => {
    const scripted = await onAccount("scripted");
    const paid = await onAccount("anthropic");
    const budgets = { daily: 5, weekly: null, monthly: 50 };
    await setAccountBudgets(scripted.account.id, budgets);
    await setAccountBudgets(paid.account.id, budgets);
    expect((await getAccount(scripted.account.id))?.budgets).toEqual({ daily: null, weekly: null, monthly: null });
    expect((await getAccount(paid.account.id))?.budgets).toEqual(budgets);
  });

  it("gives the pace popover no account line, where a paid account gets its budget's", async () => {
    const scripted = await onAccount("scripted");
    const paid = await onAccount("anthropic");
    expect((await paceView(scripted.product.id, null))?.account).toBeNull();
    expect((await paceView(paid.product.id, null))?.account).toMatchObject({ usedPercent: null });
  });
});
