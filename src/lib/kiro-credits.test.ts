import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { budgetStatusesOf } from "./account-budgets";
import { readGatewayRequest } from "./gateway/log";
import { kiroQuery, type EngineProcess } from "./kiro-engine";
import { KIRO_RECONCILED_LABEL, readKiroCredits, splitShortfall } from "./kiro-credits";
import { kiroUsageOf, type KiroUsage } from "./kiro-management";
import { refreshSpendCeiling, setSpendCeiling } from "./spend-ceiling";
import { createAccount, getAccount } from "./store/bound/accounts";
import { recordGatewayRequests } from "./store/bound/gateway-log";
import { latestReading, limitGaugeStatus, recordLimitReadings } from "./store/bound/limit-readings";
import { createProduct } from "./store/bound/products";
import { connection } from "./store/bound/connection";
import { appendSessionEvent, createSession, setSessionSpawnAccount, setSessionStatus } from "./store/bound/sessions";
import { listSpend, recordClassifierSpend, recordSpend, recordTurnSpend, spendTotal } from "./store/bound/spend";
import { classifierLabel } from "./store/spend";
import type { OneTurnCost } from "./one-turn";

/*
 * AFK-6742: a Kiro session's ledger rows come from its pod, the converter's
 * credits times the account's price. Kiro's own count of the seat's credits,
 * read on afk's server, is the outside record (the Security standard's
 * *Limits › Payments and spend*), and whatever the pod's rows fall short of
 * it is written to the ledger, which the ceiling, the budgets and Spend read.
 */

const AGENT = path.resolve(import.meta.dirname, "../../runner/kiro-scripted.mjs");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Msg = Record<string, unknown>;

/** One turn of the scripted ACP agent, as a Kiro session's runner drives kiro-cli: every message it sends. */
async function scriptedTurn(steps: unknown[]): Promise<Msg[]> {
  const root = mkdtempSync(path.join(tmpdir(), "kiro-credits-"));
  dirs.push(root);
  const home = path.join(root, "home");
  const cwd = path.join(root, "work");
  mkdirSync(home);
  mkdirSync(cwd);
  writeFileSync(path.join(cwd, "README.md"), "x\n");
  let sent = false;
  const prompt = {
    [Symbol.asyncIterator]: (): AsyncIterator<unknown> => ({
      next: () => {
        if (sent) return new Promise(() => {});
        sent = true;
        return Promise.resolve({ value: { type: "user", message: { role: "user", content: "go" } }, done: false });
      },
    }),
  };
  const q = kiroQuery({
    prompt,
    options: {
      cwd,
      env: { HOME: home, PATH: process.env.PATH ?? "" },
      model: "claude-opus-5.5",
      effort: "high",
      systemPrompt: { append: `\`\`\`afk-script\n${JSON.stringify({ turns: [steps] })}\n\`\`\`\n` },
      canUseTool: async () => ({ behavior: "allow" }),
    },
    engine: { kind: "kiro", command: "kiro-cli", region: "eu-central-1", creditPrice: 0.04 },
    spawn: (_c: string, args: string[], o: { cwd: string; env: Record<string, string> }) =>
      spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", AGENT, ...args], { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: "pipe" }) as unknown as EngineProcess,
  });
  const out: Msg[] = [];
  for await (const m of q) {
    out.push(m as Msg);
    if ((m as Msg).type === "result") break;
  }
  q.close();
  return out;
}

/** A request the cell gateway logged from a session to Kiro's runtime. */
const runtimeRequest = (sessionId: string, productId: string, at: string) =>
  readGatewayRequest("cell1", "afk-gateway-x", {
    ref: randomBytes(16).toString("hex"),
    at,
    layer: "inspected",
    session: sessionId,
    client: "c1",
    product: productId,
    job: "do",
    host: "runtime.eu-central-1.kiro.dev",
    method: "POST",
    path: "/",
    status: 200,
    verdict: "allowed",
    details: "via_upstream",
    bytesIn: 1000,
    bytesOut: 1000,
    ms: 100,
  })!;

async function kiroAccount() {
  const name = `Seat ${Math.random().toString(36).slice(2)}`;
  return await createAccount(name, path.join(tmpdir(), `${name}.key`), { provider: "kiro", providerSettings: { region: "eu-central-1", creditPrice: 0.04 } });
}

const RESETS = "2099-12-01T00:00:00.000Z";
const seat = (used: number, limit: number | null = 1000): (() => Promise<KiroUsage>) => async () => ({ used, limit, resetsAt: RESETS });
let seq = 9_000_000_000 + Math.floor(Math.random() * 1_000_000);

describe("a Kiro seat's credits against its ledger", () => {
  it("writes what a scripted ACP agent's turn left out, which the ceiling, the budgets and Spend then count", async () => {
    const product = await createProduct(`shop ${Math.random().toString(36).slice(2)}`);
    await setSpendCeiling(product.id, 100);
    const account = await kiroAccount();
    const session = await createSession("product", product.id, "an exploration on Kiro");
    await setSessionSpawnAccount(session.id, account.id);
    await setSessionStatus(session.id, "idle");
    const t0 = Date.now() - 60_000;

    // afk's first reading of the month: 100 credits used before afk's session ran.
    expect((await readKiroCredits(account, { usage: seat(100), now: () => t0 })).writtenUsd).toBe(0);

    // The pod's turn reports 10 credits, $0.40, as its ledger row.
    const turn = await scriptedTurn([{ say: "Done." }, { credits: 10 }]);
    const init = turn.find((m) => m.type === "system" && m.subtype === "init")!;
    const result = turn.find((m) => m.type === "result")!;
    expect(result.total_cost_usd).toBeCloseTo(0.4, 9);
    await recordTurnSpend({
      sessionId: session.id,
      eventSeq: ++seq,
      at: new Date(t0 + 10_000).toISOString(),
      cumUsd: result.total_cost_usd as number,
      modelUsage: result.modelUsage as never,
      cliProcess: String(init.messaging_socket_path),
      accountId: account.id,
    });
    await recordGatewayRequests([runtimeRequest(session.id, product.id, new Date(t0 + 5_000).toISOString())]);

    // Kiro's reading says the seat used 25: 15 more than the pod reported.
    const now = t0 + 30_000;
    await setSessionStatus(session.id, "running");
    expect((await readKiroCredits(account, { usage: seat(125), now: () => now })).writtenUsd).toBe(0);
    await setSessionStatus(session.id, "idle");
    const read = await readKiroCredits(account, { usage: seat(125), now: () => now });
    expect(read.writtenUsd).toBeCloseTo(0.6, 9);

    // The session's own row, on its product, labelled as Kiro's count.
    const rows = await listSpend({ sessionId: session.id });
    expect(rows.find((r) => r.label === KIRO_RECONCILED_LABEL)).toMatchObject({ source: "session", productId: product.id, accountId: account.id });
    // The ceiling, the account's budgets and Spend's ledger all read $1.00: 25 credits at $0.04.
    expect((await refreshSpendCeiling(product.id, new Date(now + 1).toISOString()))?.readingUsd).toBeCloseTo(1, 9);
    const [budget] = await budgetStatusesOf([account], new Date(now + 1), true);
    expect(budget.periods.find((p) => p.period === "monthly")!.spentUsd).toBeCloseTo(1, 9);
    expect((await spendTotal({ accountId: account.id })).costUsd).toBeCloseTo(1, 9);
    // Written once: the next reading of the same count finds nothing short.
    expect((await readKiroCredits(account, { usage: seat(125), now: () => now + 60_000 })).writtenUsd).toBe(0);
  }, 30_000);

  it("counts afk's own one-turn calls on the seat: each on the ledger at its price per credit, under afk's alias (AFK-7009)", async () => {
    const product = await createProduct(`shop ${Math.random().toString(36).slice(2)}`);
    const key = path.join(mkdtempSync(path.join(tmpdir(), "kiro-own-call-")), "secret.json");
    writeFileSync(key, JSON.stringify({ apiKey: "ksk_standin_own_call" }), { mode: 0o600 });
    const account = await createAccount(`Seat ${Math.random().toString(36).slice(2)}`, key, {
      provider: "kiro",
      providerSettings: { region: "eu-central-1", creditPrice: 0.04 },
      modelMap: { sonnet: "claude-sonnet-5.5" },
    });
    const t0 = Date.now() - 60_000;
    await readKiroCredits(account, { usage: seat(0), now: () => t0 });
    // A todo's kind read on the seat, 5 credits, booked as the reader books it.
    const { oneTurn } = await import("./one-turn");
    const steps = [{ say: "KIND: feature\nSIZE: S\nLANDS: yes" }, { credits: 5 }];
    const costs: OneTurnCost[] = [];
    await oneTurn({
      call: "todo-kind",
      prompt: "Todo: Add a CSV export",
      rubric: `\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\`\n`,
      model: "sonnet",
      account,
      onSpend: (c) => void costs.push(c),
    });
    expect(costs).toHaveLength(1);
    await recordClassifierSpend({ classifier: "todo-kind", ...costs[0], productId: product.id, accountId: account.id, at: new Date(t0 + 1000).toISOString() });
    const [row] = await listSpend({ accountId: account.id });
    expect(row).toMatchObject({ source: "classifier", productId: product.id, label: classifierLabel("todo-kind", "sonnet") });
    expect(row.costUsd).toBeCloseTo(0.2, 9);
    // Kiro reads the same 5 credits: the reconciliation finds the ledger short of nothing.
    expect((await readKiroCredits(account, { usage: seat(5), now: () => t0 + 30_000 })).writtenUsd).toBe(0);
  }, 30_000);

  it("writes a shortfall no session's requests explain as the seat's own row, under no session or product", async () => {
    const account = await kiroAccount();
    const t0 = Date.now() - 60_000;
    await readKiroCredits(account, { usage: seat(0), now: () => t0 });
    expect((await readKiroCredits(account, { usage: seat(50), now: () => t0 + 1000 })).writtenUsd).toBeCloseTo(2, 9);
    const rows = await listSpend({ accountId: account.id });
    expect(rows).toEqual([expect.objectContaining({ source: "seat", sessionId: null, productId: null, label: KIRO_RECONCILED_LABEL })]);
  });

  it("puts what a turn lost mid-turn used on its session, though the session's earlier turn reported its credits (AFK-9101)", async () => {
    const product = await createProduct(`shop ${Math.random().toString(36).slice(2)}`);
    const account = await kiroAccount();
    const lost = await createSession("product", product.id, "a Kiro session whose pod went mid-turn");
    const steady = await createSession("product", product.id, "a Kiro session that ended every turn");
    for (const s of [lost, steady]) {
      await setSessionSpawnAccount(s.id, account.id);
      await setSessionStatus(s.id, "idle");
    }
    const t0 = Date.now() - 120_000;
    const at = (ms: number) => new Date(t0 + ms).toISOString();
    /** An event of the session's, logged at `ms`. */
    const event = async (sessionId: string, type: string, payload: unknown, ms: number) => {
      const ev = await appendSessionEvent(sessionId, type, payload);
      await connection.db.prepare(`UPDATE session_events SET created_at = ?::timestamptz WHERE seq = ?`).run(at(ms), ev.seq);
      return ev.seq;
    };
    /** A turn whose pod reported its credits: its `init`, its requests, its `result` and the row charged from it. */
    const turn = async (sessionId: string, credits: number, requests: number, ms: number) => {
      await event(sessionId, "sdk", { type: "system", subtype: "init", messaging_socket_path: `kiro:${sessionId}` }, ms);
      await recordGatewayRequests(Array.from({ length: requests }, (_, k) => runtimeRequest(sessionId, product.id, at(ms + 100 + k))));
      const cumUsd = credits * 0.04;
      const eventSeq = await event(sessionId, "sdk", { type: "result", subtype: "success", total_cost_usd: cumUsd, afk_credits: credits }, ms + 1000);
      await recordTurnSpend({ sessionId, eventSeq, at: at(ms + 1000), cumUsd, cliProcess: `kiro:${sessionId}`, accountId: account.id });
    };

    await readKiroCredits(account, { usage: seat(0), now: () => t0 });
    // Each session's first turn reports its credits, the steady one's on far more requests.
    await turn(lost.id, 10, 2, 5_000);
    await turn(steady.id, 20, 20, 6_000);
    // The lost session's next turn sends Kiro three requests, and its pod goes before Kiro reports the turn's credits.
    await event(lost.id, "sdk", { type: "system", subtype: "init", messaging_socket_path: `kiro:${lost.id}` }, 10_000);
    await recordGatewayRequests([1, 2, 3].map((k) => runtimeRequest(lost.id, product.id, at(10_000 + k * 100))));
    await event(lost.id, "runner_lost", { kind: "mid_turn", cause: "moved", reason: "preempted" }, 12_000);

    // Kiro read 45 credits, 15 more than the pods reported: all of it the lost turn's, on its session.
    expect((await readKiroCredits(account, { usage: seat(45), now: () => t0 + 20_000 })).writtenUsd).toBeCloseTo(0.6, 9);
    const reconciled = async (sessionId: string) =>
      (await listSpend({ sessionId })).filter((r) => r.label === KIRO_RECONCILED_LABEL).reduce((sum, r) => sum + r.costUsd, 0);
    expect(await reconciled(lost.id)).toBeCloseTo(0.6, 9);
    expect(await reconciled(steady.id)).toBe(0);

    // A later gap with no turn lost since is split by every session's requests: the lost turn was charged once.
    expect((await readKiroCredits(account, { usage: seat(73), now: () => t0 + 30_000 })).writtenUsd).toBeCloseTo(1.12, 9);
    expect(await reconciled(lost.id)).toBeCloseTo(0.6 + (1.12 * 5) / 25, 9);
    expect(await reconciled(steady.id)).toBeCloseTo((1.12 * 20) / 25, 9);
  });

  it("stores the reading as the month's window, stamps the account at 100% until the reset, and lifts it under", async () => {
    const account = await kiroAccount();
    await readKiroCredits(account, { usage: seat(1000), now: () => Date.now() });
    expect(await latestReading("monthly_credits", account.id)).toMatchObject({ utilization: 1, resetsAt: RESETS });
    const stamped = (await getAccount(account.id))!;
    expect(stamped.usageLimit?.until).toBe(RESETS);
    await readKiroCredits(stamped, { usage: seat(1000, 2000), now: () => Date.now() });
    expect((await getAccount(account.id))!.usageLimit).toBeNull();
  });

  it("stores a seat with no cap at 0 with its credits used, never stamps it, and still reconciles its credits (AFK-7193)", async () => {
    const account = await kiroAccount();
    const t0 = Date.now() - 60_000;
    // Stamped on its credits while it had a cap: a reading with no cap lifts it.
    expect((await readKiroCredits(account, { usage: seat(1000), now: () => t0 })).usedUp).toBe(true);
    const read = await readKiroCredits((await getAccount(account.id))!, { usage: seat(1010, null), now: () => t0 + 1000 });
    expect(read).toMatchObject({ usedUp: false, usage: { used: 1010, limit: null } });
    expect(await latestReading("monthly_credits", account.id)).toMatchObject({ utilization: 0, credits: { used: 1010, limit: null } });
    expect((await getAccount(account.id))!.usageLimit).toBeNull();
    // The gauge and the account row read its credits used in place of a share.
    expect((await limitGaugeStatus(new Date().toISOString(), account.id)).week).toMatchObject({ utilization: 0, stale: false, uncapped: { used: 1010 } });
    // Its 10 credits since the first reading, at $0.04, are on the ledger as a capped seat's are.
    expect(read.writtenUsd).toBeCloseTo(0.4, 9);
  });

  it("reads a stored allowance of 999,999, 0 or null as no cap on the gauge, as the guard does (AFK-10873)", async () => {
    for (const limit of [999_999, 0, null]) {
      const account = await kiroAccount();
      await recordLimitReadings([
        { accountId: account.id, at: new Date().toISOString(), window: "monthly_credits", resetsAt: RESETS, utilization: 0, credits: { used: 25, limit } },
      ]);
      expect((await limitGaugeStatus(new Date().toISOString(), account.id)).week).toMatchObject({ stale: false, uncapped: { used: 25 } });
    }
    // A seat with a cap reads its share, with no credits used in its place.
    const capped = await kiroAccount();
    await recordLimitReadings([
      { accountId: capped.id, at: new Date().toISOString(), window: "monthly_credits", resetsAt: RESETS, utilization: 0.25, credits: { used: 250, limit: 1000 } },
    ]);
    expect((await limitGaugeStatus(new Date().toISOString(), capped.id)).week).not.toHaveProperty("uncapped");
  });

  it("keeps what Kiro said of the seat on the reading, and stores a reading that differs only there (AFK-10905)", async () => {
    const account = await kiroAccount();
    const t0 = Date.now() - 60_000;
    // An answer naming the person beside the seat: kiroUsageOf reads neither the user id nor the email.
    const answer = (overageStatus: string, packUsed: number) =>
      kiroUsageOf({
        subscriptionInfo: { type: "KIRO_PRO", subscriptionTitle: "Kiro Pro" },
        overageConfiguration: { overageStatus },
        userInfo: { userId: "user-0001", email: "holder@acme.test" },
        usageBreakdownList: [
          { resourceType: "CREDIT", currentUsage: 100, usageLimit: 1000, nextDateReset: Date.parse(RESETS) / 1000, overageCredits: [{ currentUsage: packUsed, usageLimit: 125 }] },
        ],
      })!;
    const read = (u: KiroUsage, at: number) => readKiroCredits(account, { usage: async () => u, models: async () => [], now: () => at });
    await read(answer("DISABLED", 0), t0);
    const first = (await latestReading("monthly_credits", account.id))!;
    expect(first.credits).toEqual({ used: 100, limit: 1000, seat: { subscription: { type: "KIRO_PRO", subscriptionTitle: "Kiro Pro" }, overageStatus: "DISABLED", addOns: [{ currentUsage: 0, usageLimit: 125 }] } });
    expect(JSON.stringify(first)).not.toMatch(/user-0001|holder@acme\.test/);
    const stored = async () => (await connection.db.prepare(`SELECT kiro_seat::text AS seat FROM limit_readings WHERE account_id = ? ORDER BY at`).all(account.id)) as { seat: string }[];
    expect((await stored()).map((r) => r.seat).join()).not.toMatch(/user-0001|holder@acme\.test|userInfo/);
    // The same answer again stores nothing.
    await read(answer("DISABLED", 0), t0 + 1000);
    expect((await latestReading("monthly_credits", account.id))!.id).toBe(first.id);
    // Overage turned on, the used figure and allowance unmoved: stored.
    await read(answer("ENABLED", 0), t0 + 2000);
    const overage = (await latestReading("monthly_credits", account.id))!;
    expect(overage.id).not.toBe(first.id);
    expect(overage.credits?.seat?.overageStatus).toBe("ENABLED");
    // Credits taken from a pack alone: stored too.
    await read(answer("ENABLED", 5), t0 + 3000);
    const pack = (await latestReading("monthly_credits", account.id))!;
    expect(pack.id).not.toBe(overage.id);
    expect(pack.credits?.seat?.addOns).toEqual([{ currentUsage: 5, usageLimit: 125 }]);
    expect(await stored()).toHaveLength(3);
    // The gauge carries it while the month runs, for the account's row on Settings.
    expect((await limitGaugeStatus(new Date().toISOString(), account.id)).week?.seat).toEqual(pack.credits?.seat);
  });

  it("stores a seat with no cap at each read where its credits rose, and sets the rise against the ledger (AFK-8161)", async () => {
    const account = await kiroAccount();
    const t0 = Date.now() - 60_000;
    await readKiroCredits(account, { usage: seat(32.37, null), now: () => t0 });
    const read = await readKiroCredits(account, { usage: seat(42.37, null), now: () => t0 + 1000 });
    expect(await latestReading("monthly_credits", account.id)).toMatchObject({ utilization: 0, credits: { used: 42.37, limit: null } });
    // 10 credits since the first reading, at $0.04, with nothing on the ledger.
    expect(read.writtenUsd).toBeCloseTo(0.4, 9);
  });

  it("moves each unpinned alias up to the newest of its family the seat lists beside its credits (AFK-7346)", async () => {
    const name = `Seat ${Math.random().toString(36).slice(2)}`;
    const account = await createAccount(name, path.join(tmpdir(), `${name}.key`), {
      provider: "kiro",
      providerSettings: { region: "eu-central-1", creditPrice: 0.04 },
      modelMap: { sonnet: "claude-sonnet-4.5", haiku: "claude-haiku-4.5" },
    });
    await readKiroCredits(account, { usage: seat(10), models: async () => ["claude-sonnet-5.5", "claude-haiku-4.5"], now: () => Date.parse("2026-11-17T09:00:00.000Z") });
    const moved = (await getAccount(account.id))!;
    expect(moved.modelMap).toEqual({ sonnet: "claude-sonnet-5.5", haiku: "claude-haiku-4.5" });
    expect(moved.providerSettings.moved).toEqual({ sonnet: { from: "claude-sonnet-4.5", at: "2026-11-17T09:00:00.000Z" } });
    // A list that can't be read leaves the map, and the credits stand.
    const read = await readKiroCredits(moved, { usage: seat(12), models: async () => { throw new Error("Kiro didn't answer"); } });
    expect(read.usage?.used).toBe(12);
    expect((await getAccount(account.id))!.modelMap.sonnet).toBe("claude-sonnet-5.5");
  });

  it("answers a refused key rather than throwing", async () => {
    const account = await kiroAccount();
    const { KiroRefused } = await import("./kiro-management");
    const read = await readKiroCredits(account, { usage: async () => { throw new KiroRefused("Invalid token"); } });
    expect(read).toEqual({ refused: true, usage: null, usedUp: false, writtenUsd: 0 });
  });
});

/*
 * AFK-8169: the turn of a seat's month. The month after one afk read counts
 * from zero at the reset, and the month's last reading, taken in the minutes
 * before the reset while the seat is idle, reconciles it in place.
 */
describe("a Kiro seat's credits at the turn of its month", () => {
  const RESET = Date.parse("2026-11-01T00:00:00.000Z");
  const OLD = new Date(RESET).toISOString();
  const NEW = "2026-12-01T00:00:00.000Z";
  const MIN = 60_000;
  const month = (resetsAt: string, used: number): (() => Promise<KiroUsage>) => async () => ({ used, limit: 1000, resetsAt });
  const read = (account: Awaited<ReturnType<typeof kiroAccount>>, resetsAt: string, used: number, at: number) =>
    readKiroCredits(account, { usage: month(resetsAt, used), now: () => at, models: async () => [] });
  /** A pod's own row on the ledger: its report of `credits` at $0.04. */
  const podRow = async (accountId: string, sessionId: string, credits: number, at: number) =>
    await recordSpend({ source: "session", sessionId, accountId, at: new Date(at).toISOString(), costUsd: credits * 0.04 });
  async function seatWithSession() {
    const product = await createProduct(`shop ${Math.random().toString(36).slice(2)}`);
    const account = await kiroAccount();
    const session = await createSession("product", product.id, "a Do on Kiro");
    await setSessionSpawnAccount(session.id, account.id);
    await setSessionStatus(session.id, "idle");
    return { account, session };
  }

  it("writes what a pod left out between the month's last regular reading and the reset, from the reading in the minutes before it", async () => {
    const { account, session } = await seatWithSession();
    expect((await read(account, OLD, 100, RESET - 20 * MIN)).writtenUsd).toBe(0);
    // The pod reports 2 credits; Kiro counts 10 by the reading 90 seconds before the reset.
    await podRow(account.id, session.id, 2, RESET - 10 * MIN);
    expect((await read(account, OLD, 110, RESET - 1.5 * MIN)).writtenUsd).toBeCloseTo(0.32, 9);
    expect((await spendTotal({ accountId: account.id })).costUsd).toBeCloseTo(0.4, 9);
  });

  it("counts the month after one afk read from zero at the reset, so what a pod left out before the month's first reading is written", async () => {
    const { account, session } = await seatWithSession();
    await read(account, OLD, 500, RESET - 1.5 * MIN);
    // After the reset the pod reports 5 credits; the month's first reading, 20 minutes in, counts 10.
    await podRow(account.id, session.id, 5, RESET + 5 * MIN);
    expect((await read(account, NEW, 10, RESET + 20 * MIN)).writtenUsd).toBeCloseTo(0.2, 9);
    expect((await spendTotal({ accountId: account.id, from: OLD })).costUsd).toBeCloseTo(0.4, 9);
  });

  it("keeps the first reading as the baseline of a seat afk first reads mid-month, or whose last read month isn't the one before", async () => {
    const fresh = await kiroAccount();
    // Its holder used 500 before afk read it: none of that is charged.
    expect((await read(fresh, NEW, 500, RESET + 10 * 24 * 60 * MIN)).writtenUsd).toBe(0);
    expect((await read(fresh, NEW, 510, RESET + 10 * 24 * 60 * MIN + MIN)).writtenUsd).toBeCloseTo(0.4, 9);
    // Read last two months back: the month between went unread, so its reset isn't this month's start.
    const lapsed = await kiroAccount();
    await read(lapsed, "2026-10-01T00:00:00.000Z", 50, Date.parse("2026-09-20T00:00:00.000Z"));
    expect((await read(lapsed, NEW, 500, RESET + 10 * 24 * 60 * MIN)).writtenUsd).toBe(0);
  });

  it("charges a turn that runs across the reset once, by its own row, with no shortfall in either month", async () => {
    const { account, session } = await seatWithSession();
    await read(account, OLD, 100, RESET - 10 * MIN);
    await setSessionStatus(session.id, "running");
    // Mid-turn on both sides of the reset: Kiro counts 4 of the turn's credits before it and 6 after.
    expect((await read(account, OLD, 104, RESET - 1.5 * MIN)).writtenUsd).toBe(0);
    expect((await read(account, NEW, 6, RESET + MIN)).writtenUsd).toBe(0);
    // The turn ends after the reset, and its row reports all 10.
    await podRow(account.id, session.id, 10, RESET + 2 * MIN);
    await setSessionStatus(session.id, "idle");
    expect((await read(account, NEW, 6, RESET + 3 * MIN)).writtenUsd).toBe(0);
    const rows = await listSpend({ accountId: account.id });
    expect(rows.filter((r) => r.label === KIRO_RECONCILED_LABEL)).toEqual([]);
    expect((await spendTotal({ accountId: account.id })).costUsd).toBeCloseTo(0.4, 9);
  });
});

describe("splitting a shortfall", () => {
  it("shares it by the requests each session sent, the last taking what rounding leaves", () => {
    const parts = splitShortfall(1, new Map([["b", 1], ["a", 2], ["c", 0]]));
    expect(parts.map((p) => p.sessionId)).toEqual(["a", "b"]);
    expect(parts[0].usd).toBeCloseTo(2 / 3, 9);
    expect(parts[0].usd + parts[1].usd).toBe(1);
    expect(splitShortfall(1, new Map())).toEqual([]);
  });
});

describe("a failed turn on a Kiro seat (AFK-6742)", () => {
  it("reads the seat's credits there and then, and at 100% rests on them until the month resets", async () => {
    const { SessionAccount } = await import("./session-accounts");
    const { setKiroStandinUsage, KIRO_STANDIN_KEY } = await import("./kiro-stub");
    const product = await createProduct(`shop ${Math.random().toString(36).slice(2)}`);
    const name = `Seat ${Math.random().toString(36).slice(2)}`;
    const dir = mkdtempSync(path.join(tmpdir(), "kiro-key-"));
    dirs.push(dir);
    const keyFile = path.join(dir, "key.json");
    writeFileSync(keyFile, JSON.stringify({ apiKey: KIRO_STANDIN_KEY }));
    const account = await createAccount(name, keyFile, { provider: "kiro", providerSettings: { region: "eu-central-1" } });
    const session = await createSession("product", product.id, "an exploration on Kiro");
    const recorded: { type: string; payload: unknown }[] = [];
    const face = {
      id: session.id,
      account,
      usageLimited: null as { until: string; line: string } | null,
      record: async (type: string, payload: unknown) => (recorded.push({ type, payload }), {}),
    };
    const seatAccount = new SessionAccount(face as never);

    // Short of full, a failed turn is only a failed turn.
    setKiroStandinUsage({ used: 400, limit: 1000, resetsAt: RESETS });
    try {
      await seatAccount.noteAccountAuth({ kind: null, status: null, stamp: null, retry: false, line: null });
      expect(face.usageLimited).toBeNull();
      setKiroStandinUsage({ used: 1000, limit: 1000, resetsAt: RESETS });
      await seatAccount.noteAccountAuth({ kind: null, status: null, stamp: null, retry: false, line: null });
    } finally {
      setKiroStandinUsage(null);
    }
    expect(face.usageLimited).toEqual({ until: RESETS, line: `waits on ${name}'s credits, until Tue 1 Dec 00:00` });
    expect(recorded.find((r) => r.type === "account_limited")?.payload).toMatchObject({ accountId: account.id, until: RESETS });
    expect((await getAccount(account.id))!.usageLimit?.until).toBe(RESETS);
  });
});

/*
 * AFK-8299: Kiro refuses a seat whose month is used up with an ACP error and
 * no code, and on a seat with no cap its credits read shows nothing used up.
 * The refusal's own words stamp the seat until the month resets, as a
 * subscription's `rate_limit` stamps its window, and only a person's Check
 * lifts that stamp sooner.
 */
describe("Kiro's refusal for a seat's month used up (AFK-8299)", () => {
  const REFUSAL = "You've reached your monthly usage limit. Please return next month to continue building. (Request ID: 32008cfd-071d-408a-a3de-d14632675de9)";

  it("stamps the seat and marks the session until the month resets, which the seat's own read leaves standing, and lists it once", async () => {
    const { SessionAccount } = await import("./session-accounts");
    const { turnFault } = await import("./api-retry");
    const { recordCreditsReading } = await import("./kiro-credits");
    const { readInbox } = await import("./inbox");
    const { listLimitedSessions } = await import("./store/bound/sessions");
    const { clearUsageLimit } = await import("./store/bound/accounts");
    const account = await kiroAccount();
    // As Dev Squad's seat reads: credits used, no cap, so nothing used up.
    await readKiroCredits(account, { usage: seat(319.74, null), now: () => Date.now() });
    expect((await getAccount(account.id))!.usageLimit).toBeNull();
    const session = await createSession("product", (await createProduct(`shop ${Math.random().toString(36).slice(2)}`)).id, "a role on Kiro");
    const face = { id: session.id, account, usageLimited: null as { until: string; line: string } | null, record: async () => ({}) };

    const result = (await scriptedTurn([{ refuse: REFUSAL }])).find((m) => m.type === "result")!;
    expect(result).toMatchObject({ is_error: true, errors: [REFUSAL] });
    const fault = turnFault(null, { isError: true, errors: result.errors as string[], account });
    expect(fault.stamp).toBe("usage_limit");
    try {
      await new SessionAccount(face as never).noteAccountAuth(fault);
      expect(face.usageLimited).toEqual({ until: RESETS, line: `waits on ${account.name}'s credits, until Tue 1 Dec 00:00` });
      expect((await getAccount(account.id))!.usageLimit?.until).toBe(RESETS);
      expect((await listLimitedSessions()).find((s) => s.id === session.id)).toMatchObject({ limitedUntil: RESETS, limitedAccountId: account.id });

      // The sweep's read of the seat a quarter of an hour on: still no cap, so the stamp and its Inbox line stand.
      await readKiroCredits((await getAccount(account.id))!, { usage: seat(319.74, null), now: () => Date.now() });
      expect((await getAccount(account.id))!.usageLimit?.until).toBe(RESETS);
      const lines = (await readInbox()).items.filter((i) => i.key === `limit:${account.id}`);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ snippet: "1 session waiting", limit: { accountId: account.id, until: RESETS, credits: true } });

      // A person's Check after a raise lifts it.
      await recordCreditsReading((await getAccount(account.id))!, { used: 319.74, limit: null, resetsAt: RESETS }, Date.now(), true);
      expect((await getAccount(account.id))!.usageLimit).toBeNull();
    } finally {
      await clearUsageLimit(account.id);
    }
  });

  it("lets a read with room lift the stamp on a seat with a cap", async () => {
    const { SessionAccount } = await import("./session-accounts");
    const { turnFault } = await import("./api-retry");
    const account = await kiroAccount();
    await readKiroCredits(account, { usage: seat(990), now: () => Date.now() });
    const session = await createSession("product", (await createProduct(`shop ${Math.random().toString(36).slice(2)}`)).id, "a role on Kiro");
    const face = { id: session.id, account, usageLimited: null, record: async () => ({}) };
    await new SessionAccount(face as never).noteAccountAuth(turnFault(null, { isError: true, errors: [REFUSAL], account }));
    expect((await getAccount(account.id))!.usageLimit?.until).toBe(RESETS);
    // Raised to 2,000: room the read can see.
    await readKiroCredits((await getAccount(account.id))!, { usage: seat(990, 2000), now: () => Date.now() });
    expect((await getAccount(account.id))!.usageLimit).toBeNull();
  });
});

describe("a Kiro seat whose organization locks afk's briefing (AFK-7095)", () => {
  it("holds the account an hour with the lock's line, which says the session's end, and no credits reading lifts it", async () => {
    const { SessionAccount, CLOUD_LOCK_HOLD_MS } = await import("./session-accounts");
    const { lockError } = await import("./kiro-cloud-config");
    const account = await kiroAccount();
    const session = await createSession("product", (await createProduct(`shop ${Math.random().toString(36).slice(2)}`)).id, "a Do on Kiro");
    const face = { id: session.id, account, usageLimited: null, record: async () => ({}) };
    const seatAccount = new SessionAccount(face as never);
    const before = Date.now();
    const line = await seatAccount.noteCloudStop(lockError(["steering"]));
    expect(line).toBe(
      `${account.name}'s Kiro organization locks steering in Kiro's cloud config, so afk can't give this session its briefing, and stopped it. ` +
        "An admin of that organization can unlock steering in Kiro's cloud config; afk tries the account again after an hour.",
    );
    const held = (await getAccount(account.id))!.usageLimit!;
    expect(held.reason).toBe(line);
    expect(Date.parse(held.until) - before).toBeGreaterThanOrEqual(CLOUD_LOCK_HOLD_MS - 1_000);
    expect(Date.parse(held.until) - before).toBeLessThanOrEqual(CLOUD_LOCK_HOLD_MS + 5_000);
    // A reading of its credits with room leaves the lock's stamp standing.
    await readKiroCredits((await getAccount(account.id))!, { usage: seat(10, 1000), now: () => Date.now() });
    expect((await getAccount(account.id))!.usageLimit?.reason).toBe(line);
    // Any other end is said as it was, and stamps nothing.
    expect(await seatAccount.noteCloudStop("kiro-cli exited (1)")).toBe("kiro-cli exited (1)");
  });

  it("holds the account an hour on each stop where afk couldn't see the cloud config, with a line naming it (AFK-10730)", async () => {
    const { SessionAccount, CLOUD_LOCK_HOLD_MS } = await import("./session-accounts");
    const { unreadError } = await import("./kiro-cloud-config");
    const stops = [
      { kind: "pull", why: "authRejected, HTTP 401" },
      { kind: "cache", why: "its state.json doesn't parse (Unexpected token n)" },
      { kind: "unsettled", seconds: 60 },
    ] as const;
    const said = [
      `kiro-cli couldn't read NAME's cloud config from Kiro (authRejected, HTTP 401), and nothing of it is cached, so afk can't tell whether NAME's organization locks afk's briefing or skills, and stopped the session. afk tries the account again after an hour.`,
      `afk couldn't read NAME's cloud config as kiro-cli cached it (its state.json doesn't parse (Unexpected token n)), so afk can't tell whether NAME's organization locks afk's briefing or skills, and stopped the session. afk tries the account again after an hour.`,
      `kiro-cli didn't finish reading NAME's cloud config within 60 s, so afk can't tell whether NAME's organization locks afk's briefing or skills, and stopped the session. afk tries the account again after an hour.`,
    ];
    for (const [i, stop] of stops.entries()) {
      const account = await kiroAccount();
      const session = await createSession("product", (await createProduct(`shop ${Math.random().toString(36).slice(2)}`)).id, "a Do on Kiro");
      const face = { id: session.id, account, usageLimited: null, record: async () => ({}) };
      const before = Date.now();
      const line = await new SessionAccount(face as never).noteCloudStop(unreadError(stop));
      expect(line).toBe(said[i].replaceAll("NAME", account.name));
      const held = (await getAccount(account.id))!.usageLimit!;
      expect(held.reason).toBe(line);
      expect(Date.parse(held.until) - before).toBeGreaterThanOrEqual(CLOUD_LOCK_HOLD_MS - 1_000);
      expect(Date.parse(held.until) - before).toBeLessThanOrEqual(CLOUD_LOCK_HOLD_MS + 5_000);
    }
  });
});
