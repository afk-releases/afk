import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "./index";
import { TEST_DB } from "./test-store";
import { readGatewayRequest, type GatewayRequestRow } from "../gateway/log";
import { METERED_LABEL, meterRowOf } from "../gateway/meter";
import { repriceCutStreams } from "./meter-reprice";

const GATEWAY_CUT = "downstream_local_disconnect(filter_chain_is_being_removed)";
let n = 0;
/** A model listener's line on 13 Nov 2026, with the meter's counts. */
const call = (session: string, product: string, at: string, meter: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  readGatewayRequest("cell1", "afk-gateway-x", {
    ref: `${randomBytes(12).toString("hex")}${(++n).toString(16).padStart(8, "0")}`,
    at: `2026-11-13T${at}.000Z`,
    layer: "model-in",
    session,
    client: "c1",
    product,
    job: "do",
    host: "gw:8080",
    method: "POST",
    path: "/v1/messages",
    status: 200,
    verdict: "allowed",
    details: "via_upstream",
    bytesIn: 400_000,
    bytesOut: 8_000,
    ms: 100,
    meter: {
      spend: 1,
      account: "acct-a",
      model: "claude-opus-5-5",
      status: 200,
      inputTokens: 0,
      outputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      webSearches: 0,
      maxTokens: 128_000,
      complete: true,
      ...meter,
    },
    ...over,
  })!;

/** A request as the meter priced it before AFK-7169, a cut stream at its ceiling: what a store holds from 9 Nov. */
const asBefore = (r: GatewayRequestRow) => meterRowOf({ ...r, details: null })!;

describe("re-pricing the cut streams charged at their ceiling (AFK-7169)", () => {
  it("changes only the dollars of streams the gateway cut, and the metered rows written from them, once", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`Meter ${Math.random()}`);
    const p = product.id;
    const [a, b, c] = await Promise.all([1, 2, 3].map((i) => store.createSession("product", p, `Session ${i}`)));
    const cut = { complete: false, outputTokens: 1, cacheReadTokens: 100_000 };
    const before = { model: null, status: 0, outputTokens: 0, complete: false };
    const rows = [
      // a: a completed request, and one the gateway cut after passing down 8 kB.
      call(a.id, p, "10:00:00", {}),
      call(a.id, p, "10:05:00", cut, { details: GATEWAY_CUT }),
      // b: one its pod hung up on, which keeps its ceiling.
      call(b.id, p, "10:00:00", cut, { details: "downstream_remote_disconnect" }),
      // c: one the gateway cut before any answer, then the retry, on Sonnet.
      call(c.id, p, "10:00:00", before, { details: GATEWAY_CUT, bytesOut: 0 }),
      call(c.id, p, "10:01:00", { model: "claude-sonnet-5-5", outputTokens: 1_000 }),
    ];
    await store.recordGatewayRequests(rows, rows.map(asBefore));
    // What each ledger held: a's and c's pods reported their completed requests, and the sweep wrote the rest.
    const old = rows.map((r) => asBefore(r).cost_usd);
    for (const [s, ledger, metered] of [
      [a.id, old[0], old[1]],
      [b.id, 0, old[2]],
      [c.id, old[4], old[3]],
    ] as const) {
      if (ledger) await store.recordSpend({ source: "session", at: "2026-11-13T10:10:00.000Z", sessionId: s, productId: p, costUsd: ledger });
      await store.recordSpend({ source: "session", at: "2026-11-13T10:20:00.000Z", sessionId: s, productId: p, label: METERED_LABEL, costUsd: metered });
    }

    expect(await repriceCutStreams(await conn.db.driver)).toBeGreaterThanOrEqual(2);

    const meter = new Map(
      (await conn.db.prepare(`SELECT ref, model, output_tokens, cost_usd FROM model_meter WHERE ref IN (SELECT json_array_elements_text(@refs::json))`).all({ refs: JSON.stringify(rows.map((r) => r.ref)) }) as {
        ref: string;
        model: string | null;
        output_tokens: number;
        cost_usd: number;
      }[]).map((r) => [r.ref, r]),
    );
    const got = rows.map((r) => meter.get(r.ref)!);
    // Completed requests and the pod's own cut are as they were.
    for (const i of [0, 2, 4]) expect(got[i].cost_usd).toBeCloseTo(old[i], 9);
    expect(Number(got[2].output_tokens)).toBe(128_000);
    // The gateway's cut: 100k cache reads at $0.20 a million, and 8 kB passed down as 2,000 output tokens at $20.
    expect(Number(got[1].output_tokens)).toBe(2_000);
    expect(got[1].cost_usd).toBeCloseTo((100_000 * 0.2 + 2_000 * 20) / 1e6, 9);
    // The cut before any answer: its 400 kB body as 100k input tokens, on the retry's Sonnet at $2 a million.
    expect(got[3]).toMatchObject({ model: "claude-sonnet-5-5" });
    expect(Number(got[3].output_tokens)).toBe(0);
    expect(got[3].cost_usd).toBeCloseTo((100_000 * 2) / 1e6, 9);

    const metered = async (s: string) => (await store.listSpend({ sessionId: s })).filter((r) => r.label === METERED_LABEL).map((r) => r.costUsd);
    const ledger = async (s: string) => (await store.listSpend({ sessionId: s })).filter((r) => r.label !== METERED_LABEL).map((r) => r.costUsd);
    expect(await metered(a.id)).toEqual([expect.closeTo(got[1].cost_usd, 9)]);
    expect(await metered(b.id)).toEqual([expect.closeTo(old[2], 9)]);
    expect(await metered(c.id)).toEqual([expect.closeTo(got[3].cost_usd, 9)]);
    expect(await ledger(a.id)).toEqual([expect.closeTo(old[0], 9)]);
    // The hours read the new prices, so the live excess finds nothing left unwritten.
    const day = { from: "2026-11-13T00:00:00.000Z", to: "2026-11-14T00:00:00.000Z", productId: p };
    expect((await store.meteredExcess([day]))[0]).toBeCloseTo(0, 9);

    // A second run changes nothing.
    await repriceCutStreams(await conn.db.driver);
    expect(await metered(a.id)).toEqual([expect.closeTo(got[1].cost_usd, 9)]);
    expect(await metered(c.id)).toEqual([expect.closeTo(got[3].cost_usd, 9)]);
  });
});
