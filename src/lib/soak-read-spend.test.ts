import { describe, expect, it, vi } from "vitest";
import type { SpendSpan } from "./store/spend";

/** What staging's soak reports of its proof key's month (AFK-11646): the account's whole month, the last 72 hours, and the proofs' share. */

const ledger = vi.hoisted(() => ({ calls: [] as { spans: unknown[]; query: unknown }[], pool: [] as { level: unknown; accountId: string }[] }));
vi.mock("./store/bound/pools", async (actual) => ({ ...(await actual<typeof import("./store/bound/pools")>()), listPoolMembers: async () => ledger.pool }));
vi.mock("./store/bound/spend", async (actual) => ({
  ...(await actual<typeof import("./store/bound/spend")>()),
  spendTotals: async (spans: SpendSpan[], query: { productId?: string } = {}) => {
    ledger.calls.push({ spans, query });
    // $30.004 this month and $17.5 of late on the account; $22 by 19 sessions on the proof's product.
    return query.productId ? [{ costUsd: 22, sessions: 19 }] : spans.map((s) => ({ costUsd: s.from.endsWith("-01T00:00:00.000Z") ? 30.004 : 17.5, sessions: 0 }));
  },
}));

describe("the proof's spend on staging's soak figures (AFK-11646)", () => {
  it("bills the month to the proof client's account, whatever spent it, beside the proofs' share and the chart's limit", async () => {
    const { createProduct } = await import("./store/bound/products");
    const { readProofSpend, proofLimitUsd } = await import("./soak-read");
    const product = await createProduct(`Proof ${Math.random().toString(36).slice(2)}`);
    ledger.pool = [
      { level: { kind: "client", id: product.clientId }, accountId: "acct-staging" },
      { level: { kind: "all" }, accountId: "acct-scripted" },
    ];
    const env = { AFK_RELEASE_PROOF: product.slug, AFK_RELEASE_PROOF_LIMIT_USD: "50" };
    const now = new Date("2026-11-26T12:00:00.000Z");
    expect(await readProofSpend(now, env)).toEqual({ month: "2026-11", usd: 30, last72hUsd: 17.5, proofsUsd: 22, proofs: 19, limitUsd: 50 });
    const [account, proofs] = ledger.calls;
    expect(account.spans).toEqual([
      { from: "2026-11-01T00:00:00.000Z", to: now.toISOString(), accountId: "acct-staging" },
      { from: "2026-11-23T12:00:00.000Z", to: now.toISOString(), accountId: "acct-staging" },
    ]);
    expect(proofs.query).toEqual({ productId: product.id });
    // No limit given, or no proof: nothing to report.
    expect(await readProofSpend(now, { AFK_RELEASE_PROOF: product.slug })).toBeNull();
    expect(await readProofSpend(now, { AFK_RELEASE_PROOF_LIMIT_USD: "50" })).toBeNull();
    expect(proofLimitUsd({ AFK_RELEASE_PROOF_LIMIT_USD: "0" })).toBeNull();
    expect(proofLimitUsd({ AFK_RELEASE_PROOF_LIMIT_USD: "nope" })).toBeNull();
  });
});
