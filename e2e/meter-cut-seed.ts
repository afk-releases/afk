/**
 * The e2e board's cut streams (AFK-7169): a subscription's week as a hub
 * held it from 9 Nov 2026, then re-priced as the migration re-prices one.
 * The product *Metered work* has one exploration on the account *Cut-stream
 * subscription*, with one completed request its pod reported ($40 of Opus
 * output) and twenty streams the gateway cut, which the meter charged at
 * their 128,000-token ceiling and the spend meter's sweep wrote to the
 * ledger as `metered at the gateway`. `repriceCutStreams` then prices those
 * at what each passed down, so Spend's week and the product's pace read
 * $41.20, not $91.60.
 */
import { randomBytes } from "node:crypto";
import { readGatewayRequest } from "../src/lib/gateway/log";
import { METERED_LABEL, meterRowOf } from "../src/lib/gateway/meter";
import type { openConnection } from "../src/lib/store";
import { storeOver } from "../src/lib/store";
import { repriceCutStreams } from "../src/lib/store/meter-reprice";

export const CUT_ACCOUNT = "Cut-stream subscription";
export const CUT_PRODUCT = "Metered work";
/** The week's dollars once re-priced: the $40 its pod reported, and twenty cuts at $0.06. */
export const CUT_WEEK_USD = 41.2;

export async function seedCutStreams(connection: ReturnType<typeof openConnection>, tokenPath: string, clientId: string): Promise<void> {
  const store = storeOver(connection);
  const account = await store.createAccount(CUT_ACCOUNT, tokenPath, { provider: "scripted" });
  const product = await store.createProduct(CUT_PRODUCT, { clientId, ask: "Holds a week of streams the gateway cut (AFK-7169).", todoPrefix: "MTR" });
  const session = await store.createSession("product", product.id, "Metered exploration");
  await store.setSessionSpawnAccount(session.id, account.id);
  const now = Date.now();
  const at = (ago: number) => new Date(now - ago).toISOString();
  const line = (ago: number, meter: Record<string, unknown>, over: Record<string, unknown> = {}) =>
    readGatewayRequest("e2e-cell", "afk-gateway-e2e", {
      ref: randomBytes(16).toString("hex"),
      at: at(ago),
      layer: "model-in",
      session: session.id,
      client: clientId,
      product: product.id,
      job: "explore",
      host: "gw:8080",
      method: "POST",
      path: "/v1/messages",
      status: 200,
      verdict: "allowed",
      details: "via_upstream",
      bytesIn: 400_000,
      bytesOut: 8_000,
      ms: 30_000,
      meter: {
        spend: 1, account: account.id, model: "claude-opus-5-5", status: 200, inputTokens: 0, outputTokens: 2_000_000, cacheReadTokens: 0,
        cacheWriteTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, webSearches: 0, maxTokens: 128_000, complete: true, ...meter,
      },
      ...over,
    })!;
  const done = line(3 * 3600_000, {});
  const cuts = Array.from({ length: 20 }, (_, i) =>
    line(2 * 3600_000 + i * 60_000, { complete: false, outputTokens: 1, cacheReadTokens: 100_000 }, { details: "downstream_local_disconnect(filter_chain_is_being_removed)" }),
  );
  const rows = [done, ...cuts];
  // As the meter priced them before AFK-7169: every cut at its ceiling.
  const before = rows.map((r) => meterRowOf({ ...r, details: null })!);
  await store.recordGatewayRequests(rows, before);
  await store.recordSpend({ source: "session", at: at(3 * 3600_000 - 1000), sessionId: session.id, productId: product.id, accountId: account.id, costUsd: before[0].cost_usd });
  await store.recordSpend({
    source: "session",
    at: at(3600_000),
    sessionId: session.id,
    productId: product.id,
    accountId: account.id,
    label: METERED_LABEL,
    costUsd: before.slice(1).reduce((n, m) => n + m.cost_usd, 0),
  });
  await store.recordLimitReadings([{ accountId: account.id, at: at(1800_000), window: "seven_day", resetsAt: new Date(now + 3 * 86_400_000).toISOString(), utilization: 0.05 }]);
  await store.setSessionStatus(session.id, "ended");
  await repriceCutStreams(await connection.db.driver);
}
