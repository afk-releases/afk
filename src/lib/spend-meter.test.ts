import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readGatewayRequest, type GatewayRequestRow } from "./gateway/log";
import { METERED_LABEL, meterRowOf, type MeterRow } from "./gateway/meter";
import { createProduct } from "./store/bound/products";
import { createSession, setSessionStatus } from "./store/bound/sessions";
import { listSpend, recordSpend, recordTurnSpend } from "./store/bound/spend";
import { recordGatewayRequests as recordRows } from "./store/bound/gateway-log";
import { refreshSpendCeiling, setSpendCeiling } from "./spend-ceiling";
import { QUIET_MS, writeShortfalls } from "./spend-meter";
import { countStatements } from "./store/connection";
import { connection } from "./store/bound/connection";
import { REPRICE_FROM, takeOffMeter } from "./store/meter-reprice";

/*
 * AFK-5730: a session's pod hides a turn from the ledger, by posting a batch
 * whose first seq jumps past the turn's `result` so the runner link records a
 * gap (AFK-711's rule), or by calling the model with its gateway token
 * itself. Either way the gateway metered the turn, and the ceiling reads it
 * while the session runs and the ledger holds it once the session is quiet.
 */
const recordGatewayRequests = (rows: GatewayRequestRow[]) => recordRows(rows, rows.map(meterRowOf).filter((m): m is MeterRow => m !== null));
let n = 0;
const metered = (sessionId: string, productId: string, at: string, outputTokens: number) =>
  readGatewayRequest("cell1", "afk-gateway-x", {
    ref: `${randomBytes(12).toString("hex")}${(++n).toString(16).padStart(8, "0")}`,
    at,
    layer: "model-in",
    session: sessionId,
    client: "c1",
    product: productId,
    job: "do",
    host: "gw:8080",
    method: "POST",
    path: "/v1/messages",
    status: 200,
    verdict: "allowed",
    details: "via_upstream",
    bytesIn: 1000,
    bytesOut: 1000,
    ms: 100,
    meter: {
      account: null,
      model: "claude-opus-5-5",
      status: 200,
      inputTokens: 0,
      outputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      webSearches: 0,
      maxTokens: 32000,
      complete: true,
    },
  })!;

describe("a turn a session's pod hid from the ledger (AFK-5730)", () => {
  it("still reaches the ceiling while the session runs, and the ledger once it is quiet, counted once", async () => {
    const product = await createProduct(`shop ${Math.random().toString(36).slice(2)}`);
    await setSpendCeiling(product.id, 100);
    const session = await createSession("product", product.id, "an exploration");
    await setSessionStatus(session.id, "running");
    const now = Date.now();
    const at = (ago: number) => new Date(now - ago).toISOString();

    // Two turns metered at $20 each; the pod's report reached the ledger for the first alone.
    await recordGatewayRequests([metered(session.id, product.id, at(20 * 60_000), 1_000_000), metered(session.id, product.id, at(10 * 60_000), 1_000_000)]);
    await recordSpend({ source: "session", at: at(15 * 60_000), sessionId: session.id, productId: product.id, costUsd: 20 });

    // The ceiling reads both, though the ledger holds one.
    expect((await refreshSpendCeiling(product.id, at(0)))?.readingUsd).toBeCloseTo(40, 9);

    // Mid-turn, nothing is written: the turn's own row may still come.
    expect(await writeShortfalls(now)).toBe(0);

    // Quiet: what the ledger lacks is written as its own row, and the ceiling still reads $40, not $60.
    await setSessionStatus(session.id, "idle");
    expect(await writeShortfalls(now)).toBe(1);
    const rows = await listSpend({ sessionId: session.id });
    expect(rows.find((r) => r.label === METERED_LABEL)).toMatchObject({ source: "session", productId: product.id });
    expect(rows.find((r) => r.label === METERED_LABEL)!.costUsd).toBeCloseTo(20, 9);
    expect((await refreshSpendCeiling(product.id, new Date(now + 1).toISOString()))?.readingUsd).toBeCloseTo(40, 9);
    // And written once.
    expect(await writeShortfalls(now + QUIET_MS)).toBe(0);
  });

  it("leaves a session that is still being metered alone, whatever its status", async () => {
    const product = await createProduct(`shop ${Math.random().toString(36).slice(2)}`);
    const session = await createSession("product", product.id, "an exploration");
    await setSessionStatus(session.id, "idle");
    const now = Date.now();
    await recordGatewayRequests([metered(session.id, product.id, new Date(now - 30_000).toISOString(), 100_000)]);
    expect(await writeShortfalls(now)).toBe(0);
    expect(await writeShortfalls(now + QUIET_MS)).toBe(1);
  });
});

/*
 * AFK-10960: a turn's runner is lost before its `result` reaches the ledger,
 * so the sweep writes the turn from the meter; a revive then resumes the
 * CLI, whose first figure carries that turn after all.
 */
describe("a turn the meter wrote that a resumed CLI then reports (AFK-10960)", () => {
  // A turn's `event_seq` is its `result`'s seq in the session log, unique across every session.
  let seq = 1_000_000_000 + Math.floor(Math.random() * 1_000_000_000);
  const ledgerOf = async (sessionId: string) => (await listSpend({ sessionId })).reduce((usd, r) => usd + r.costUsd, 0);
  const meteredOf = async (sessionId: string) => (await listSpend({ sessionId })).filter((r) => r.label === METERED_LABEL).map((r) => r.costUsd);

  it("cuts the written row once the ledger reports the turn, so it is charged once", async () => {
    const product = await createProduct(`shop ${Math.random().toString(36).slice(2)}`);
    const session = await createSession("product", product.id, "a do");
    await setSessionStatus(session.id, "idle");
    const now = Date.now();
    const at = (ago: number) => new Date(now - ago).toISOString();
    seq += 10;
    const turn = (eventSeq: number, ago: number, cumUsd: number, cliProcess: string) =>
      recordTurnSpend({ sessionId: session.id, eventSeq: seq + eventSeq, at: at(ago), cumUsd, cliProcess, accountId: "default" });

    // Turn one is reported; turn two's runner is lost before its result reaches the ledger.
    await recordGatewayRequests([metered(session.id, product.id, at(40 * 60_000), 1_000_000), metered(session.id, product.id, at(30 * 60_000), 1_000_000)]);
    await turn(1, 38 * 60_000, 20, "/tmp/cc-socks/1.sock");
    await writeShortfalls(now - 20 * 60_000);
    expect(await meteredOf(session.id)).toEqual([20]);

    // The revive resumes the CLI: turn three, and a first figure in the new process that carries turn two.
    await recordGatewayRequests([metered(session.id, product.id, at(10 * 60_000), 1_000_000)]);
    await turn(2, 5 * 60_000, 40, "/tmp/cc-socks/2.sock");
    expect(await ledgerOf(session.id)).toBeCloseTo(80, 9);

    // The sweep cuts the written row, and writes nothing: $60 metered, $60 charged.
    await writeShortfalls(now);
    expect(await meteredOf(session.id)).toEqual([]);
    expect(await ledgerOf(session.id)).toBeCloseTo(60, 9);
  });

  it("cuts a written row to what the ledger still lacks where it reports part of it", async () => {
    const product = await createProduct(`shop ${Math.random().toString(36).slice(2)}`);
    const session = await createSession("product", product.id, "a do");
    await setSessionStatus(session.id, "idle");
    const now = Date.now();
    const at = (ago: number) => new Date(now - ago).toISOString();

    // $40 metered with nothing reported, then a row of $10 the ledger takes: $30 is still short.
    await recordGatewayRequests([metered(session.id, product.id, at(40 * 60_000), 2_000_000)]);
    await writeShortfalls(now - 20 * 60_000);
    expect(await meteredOf(session.id)).toEqual([40]);
    await recordTurnSpend({ sessionId: session.id, eventSeq: (seq += 10), at: at(5 * 60_000), cumUsd: 10, cliProcess: "/tmp/cc-socks/1.sock", accountId: "default" });
    await writeShortfalls(now);
    expect(await meteredOf(session.id)).toHaveLength(1);
    const [row] = await meteredOf(session.id);
    expect(row).toBeCloseTo(30, 9);
    expect(await ledgerOf(session.id)).toBeCloseTo(40, 9);
  });

  it("keeps the rows of spend the ledger never sees, such as child runs, while the session's own turns go on", async () => {
    const product = await createProduct(`shop ${Math.random().toString(36).slice(2)}`);
    const session = await createSession("product", product.id, "a replay");
    await setSessionStatus(session.id, "idle");
    const now = Date.now();
    const at = (ago: number) => new Date(now - ago).toISOString();
    seq += 10;
    const turn = (eventSeq: number, ago: number, cumUsd: number) =>
      recordTurnSpend({ sessionId: session.id, eventSeq: seq + eventSeq, at: at(ago), cumUsd, cliProcess: "/tmp/cc-socks/1.sock", accountId: "default" });

    // The session's own turn ($20) is reported; a child run's calls ($10) through the gateway are not.
    await recordGatewayRequests([metered(session.id, product.id, at(40 * 60_000), 1_000_000), metered(session.id, product.id, at(39 * 60_000), 500_000)]);
    await turn(1, 38 * 60_000, 20);
    await writeShortfalls(now - 20 * 60_000);
    expect(await meteredOf(session.id)).toHaveLength(1);

    // Two more of its own turns, each metered and reported alike.
    await recordGatewayRequests([metered(session.id, product.id, at(15 * 60_000), 1_000_000), metered(session.id, product.id, at(10 * 60_000), 1_000_000)]);
    await turn(2, 14 * 60_000, 40);
    await turn(3, 9 * 60_000, 60);
    await writeShortfalls(now);
    expect(await meteredOf(session.id)).toHaveLength(1);
    const [child] = await meteredOf(session.id);
    expect(child).toBeCloseTo(10, 9);
    expect(await ledgerOf(session.id)).toBeCloseTo(70, 9);
  });
});

/*
 * AFK-10960's terms: the sweep cuts only what its write would judge, and in a
 * store transaction, so a re-price's cut of the same session (`takeOffMeter`)
 * comes wholly before or after it.
 */
describe("the sweep's cut beside a session's turn and a re-price (AFK-10960)", () => {
  let seq = 3_000_000_000 + Math.floor(Math.random() * 1_000_000_000);
  const meteredOf = async (sessionId: string) => (await listSpend({ sessionId })).filter((r) => r.label === METERED_LABEL).map((r) => r.costUsd);
  const transactional = (statements: string[]) => statements.filter((t) => /^(BEGIN|SAVEPOINT)$|pg_advisory_xact_lock/.test(t));

  /** $40 metered and written, then a $10 report: the sweep would cut the row to $30. */
  async function written() {
    const product = await createProduct(`shop ${Math.random().toString(36).slice(2)}`);
    const session = await createSession("product", product.id, "a do");
    await setSessionStatus(session.id, "idle");
    const now = Date.now();
    const at = (ago: number) => new Date(now - ago).toISOString();
    const call = metered(session.id, product.id, at(40 * 60_000), 2_000_000);
    await recordGatewayRequests([call]);
    await writeShortfalls(now - 20 * 60_000);
    expect(await meteredOf(session.id)).toEqual([40]);
    await recordTurnSpend({ sessionId: session.id, eventSeq: (seq += 10), at: at(5 * 60_000), cumUsd: 10, cliProcess: "/tmp/cc-socks/1.sock", accountId: "default" });
    return { session, product, now, at, ref: call.ref };
  }

  it("leaves a session mid-turn, or still being metered, until the write would judge it", async () => {
    const { session, product, now, at } = await written();
    await setSessionStatus(session.id, "running");
    await writeShortfalls(now);
    expect(await meteredOf(session.id)).toEqual([40]);

    await setSessionStatus(session.id, "idle");
    await recordGatewayRequests([metered(session.id, product.id, at(60_000), 0)]);
    await writeShortfalls(now);
    expect(await meteredOf(session.id)).toEqual([40]);

    await writeShortfalls(now + QUIET_MS);
    const [row] = await meteredOf(session.id);
    expect(row).toBeCloseTo(30, 9);
  });

  it("cuts in a store transaction", async () => {
    const { session, now } = await written();
    const cut = await countStatements(() => writeShortfalls(now));
    expect(transactional(cut.statements).some((t) => /pg_advisory_xact_lock/.test(t))).toBe(true);
    const [row] = await meteredOf(session.id);
    expect(row).toBeCloseTo(30, 9);
  });

  // The re-price takes $10 off the $40 call: $30 metered, $10 reported, so $20 is owed whichever cuts first.
  const reprice = (sessionId: string, ref: string) =>
    takeOffMeter(
      (sql, args) => connection.db.prepare(sql).all(args) as Promise<Record<string, unknown>[]>,
      [{ ref, session_id: sessionId, model: "claude-opus-5-5", output_tokens: 1_500_000, cost_usd: 30, old_cost: 40, delta: -10 }],
      REPRICE_FROM,
    );

  it("leaves the rows at the shortfall where the sweep cuts before a re-price", async () => {
    const { session, now, ref } = await written();
    await writeShortfalls(now);
    expect(await reprice(session.id, ref)).toBe(1);
    const [row] = await meteredOf(session.id);
    expect(row).toBeCloseTo(20, 9);
  });

  it("leaves the rows at the shortfall where a re-price cuts before the sweep", async () => {
    const { session, now, ref } = await written();
    expect(await reprice(session.id, ref)).toBe(1);
    await writeShortfalls(now);
    const [row] = await meteredOf(session.id);
    expect(row).toBeCloseTo(20, 9);
  });
});
