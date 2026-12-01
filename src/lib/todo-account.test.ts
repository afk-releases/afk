import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createAccount, markTokenRefused, markUsageLimit, setAccountBudgets, setAccountHolder, setAccountShare } from "./store/bound/accounts";
import { createClient } from "./store/bound/clients";
import { recordGatewayRequests } from "./store/bound/gateway-log";
import { recordLimitReading } from "./store/bound/limit-readings";
import { setPool } from "./store/bound/pools";
import { createProduct, setTodoAccount, setTodoAccountModel, setTodoOwner } from "./store/bound/products";
import { recordSpend } from "./store/bound/spend";
import { createTodo } from "./store/bound/todo-writes";
import { createSession } from "./store/bound/sessions";
import { BY_PLATFORM, type ListedTodo } from "./domain/todos";
import { readGatewayRequest, type GatewayRequestRow } from "./gateway/log";
import { meterRowOf, type MeterRow } from "./gateway/meter";
import { readPools } from "./pool-read";
import { pinnedKiroModel, pinnedPick, pinnableAccounts, pinOfSession } from "./todo-account";
import { PoolHeld, accountForSession, pickForSession } from "./session-pick";
import { todoAccountHold } from "./account-holds";
import { admission, holdLine, type AdmissionFacts } from "./admission";
import { accountStopLine, credentialOf } from "./account-stop";
import { limitRestLine } from "./usage-limit";

/*
 * A todo pinned to an account (AFK-7264), each of the Security lead's terms
 * (AFK-7253) shown by a test of its own: the Do runs on the pin and never on
 * a pool, a pin that can't start holds it in its stop's own words, every
 * start asks again what a pool member is asked, a run's spend counts outside
 * the pod against the account, and a Kiro seat pins as any account does,
 * its holder deciding whose work it runs (AFK-10261).
 */

const tag = () => randomBytes(5).toString("hex");
const hub = process.env.AFK_HUB;
afterEach(() => {
  if (hub === undefined) delete process.env.AFK_HUB;
  else process.env.AFK_HUB = hub;
});

/** A client whose pool holds one account, a second account shared to it, a product and a todo pinned to the second. */
async function board(shape: Parameters<typeof createAccount>[2] = {}) {
  const n = tag();
  const pool = await createAccount(`Pool ${n}`, `/tokens/pool-${n}`);
  const pinned = await createAccount(`Pinned ${n}`, `/tokens/pinned-${n}`, shape);
  const client = await createClient(`Pins ${n}`);
  await setPool({ kind: "client", id: client.id }, [{ accountId: pool.id }]);
  await setAccountShare(pinned.id, client.id, 1);
  const product = await createProduct(`Pins ${n}`, { clientId: client.id });
  const todo = await createTodo(product.id, "Run on the pin", { creator: "human" });
  await setTodoAccount(BY_PLATFORM, todo.id, pinned.id);
  // A subscription serves its holder's work (AFK-1053), so the pin's holder owns the todo.
  const ada = { id: `person-${n}`, name: "Ada" };
  await setAccountHolder(pinned.id, ada);
  await setTodoOwner(BY_PLATFORM, todo.id, ada);
  const pin = { productId: product.id, accountId: pinned.id };
  return { n, pool, pinned, client, product, ada, todo: { ...todo, accountId: pinned.id, owner: ada }, pin };
}

describe("a todo pinned to an account (AFK-7264)", () => {
  it("runs its Do and each revive on the pin, never its pool's pick, and its Verify on its own pool", async () => {
    const b = await board();
    expect((await pinnedPick(b.pin, await readPools())).account?.id).toBe(b.pinned.id);
    const doSession = await createSession("todo", b.todo.id, "Do", "do");
    expect((await pickForSession(doSession.id)).account?.id).toBe(b.pinned.id);
    expect((await pickForSession(doSession.id, { warm: false })).account?.id).toBe(b.pinned.id);
    const verify = await createSession("product", b.product.id, "Verify", "verify");
    expect((await pickForSession(verify.id)).account?.id).toBe(b.pool.id);
  });

  it("holds a pin at its limit with the line a pool of one gives it, and never falls back to the pool", async () => {
    const b = await board();
    const until = new Date(Date.now() + 3_600_000).toISOString();
    await markUsageLimit(b.pinned.id, until, "Pinned's weekly limit is reached");
    const pick = await pinnedPick(b.pin, await readPools());
    expect(pick.account).toBeNull();
    expect(pick.passed).toEqual([expect.objectContaining({ accountId: b.pinned.id, kind: "usage", until })]);
    expect(await todoAccountHold(b.todo)).toBe("Pinned's weekly limit is reached");
    // The spawn waits under that line, and the pool's own account, free, is never taken.
    const doSession = await createSession("todo", b.todo.id, "Do", "do");
    const held = await accountForSession(doSession.id).catch((e: unknown) => e);
    expect(held).toBeInstanceOf(PoolHeld);
    expect((held as PoolHeld).message).toBe("Pinned's weekly limit is reached");
  });

  it("names the account on a full week, which a pool's line leaves unnamed, in the usage-limit rest's words", async () => {
    const b = await board();
    const resetsAt = new Date(Date.now() + 5 * 3_600_000).toISOString();
    await recordLimitReading({ accountId: b.pinned.id, window: "seven_day", resetsAt, utilization: 1 });
    const doSession = await createSession("todo", b.todo.id, "Do", "do");
    const held = await accountForSession(doSession.id).catch((e: unknown) => e);
    expect(held).toBeInstanceOf(PoolHeld);
    expect((held as PoolHeld).message).toBe(limitRestLine(b.pinned.name, resetsAt));
  });

  it("checks its credential again at every start: a key refused since the pin was set holds it", async () => {
    const b = await board();
    expect(await todoAccountHold(b.todo)).toBeNull();
    await markTokenRefused(b.pinned.id);
    const pinned = (await readPools()).accounts.get(b.pinned.id)!;
    expect(await todoAccountHold(b.todo)).toBe(accountStopLine(pinned.name, { kind: "refused", credential: credentialOf(pinned) }));
  });

  it("checks the grant again at every start: an account no longer shared to its client holds it", async () => {
    const b = await board();
    expect(pinnableAccounts(b.product, await readPools(), [{ accountId: b.pinned.id, clientId: b.client.id, weight: 1 }]).map((a) => a.id)).toContain(b.pinned.id);
    await setAccountShare(b.pinned.id, b.client.id, 0);
    expect(await todoAccountHold(b.todo)).toBe(`${b.pinned.name} is not an account this todo's client may run on`);
    // Placed in a pool at one of the client's products, it is the client's to run on again.
    const other = await createProduct(`Other ${b.n}`, { clientId: b.client.id });
    await setPool({ kind: "product", id: other.id }, [{ accountId: b.pinned.id }]);
    expect(await todoAccountHold(b.todo)).toBeNull();
  });

  it("checks the holder again at every start: work its holder doesn't own holds it", async () => {
    const b = await board();
    expect(await todoAccountHold({ ...b.todo, owner: { id: "person-bob", name: "Bob" } })).toBe(
      `needs an account its owner may use: ${b.pinned.name} is Ada's subscription, and Bob owns this work`,
    );
  });

  it("holds a pin whose account is gone, naming that, rather than running on the pool", async () => {
    const b = await board();
    await setTodoAccount(BY_PLATFORM, b.todo.id, "no-such-account");
    expect(await todoAccountHold({ ...b.todo, accountId: "no-such-account" })).toBe("the account this todo is pinned to is gone");
  });

  it("runs a Kiro seat on a client's product's todo, its holder's work alone (AFK-10261)", async () => {
    const b = await board({ provider: "kiro", providerSettings: { region: "eu-central-1" } });
    expect(await todoAccountHold(b.todo)).toBeNull();
    expect(pinnableAccounts(b.product, await readPools(), [{ accountId: b.pinned.id, clientId: b.client.id, weight: 1 }]).map((a) => a.id)).toContain(b.pinned.id);
    const doSession = await createSession("todo", b.todo.id, "Do", "do");
    expect((await pickForSession(doSession.id)).account?.id).toBe(b.pinned.id);
    expect(await todoAccountHold({ ...b.todo, owner: { id: "person-bob", name: "Bob" } })).toBe(
      `needs an account its owner may use: ${b.pinned.name} is Ada's subscription, and Bob owns this work`,
    );
    // A client the seat isn't shared with is still refused, in the grant's words.
    expect(pinnableAccounts(b.product, await readPools(), []).map((a) => a.id)).not.toContain(b.pinned.id);
  });

  it("runs a Kiro model named on the pin past the dials' model ask, on the Do alone (AFK-8575)", async () => {
    const b = await board({ provider: "kiro", providerSettings: { region: "eu-central-1" }, modelMap: { default: "claude-sonnet-5.5" } });
    const doSession = await createSession("todo", b.todo.id, "Do", "do");
    // The seat maps no Opus, so the dials' Opus passes it over, as for any pin.
    expect((await pickForSession(doSession.id, { model: "opus" })).account).toBeNull();
    expect(await setTodoAccountModel(BY_PLATFORM, b.todo.id, b.pinned.id, "auto")).toBe(true);
    expect(await pinOfSession(doSession.id)).toMatchObject({ accountId: b.pinned.id, model: "auto" });
    expect((await pickForSession(doSession.id, { model: "opus" })).account?.id).toBe(b.pinned.id);
    // The Verify is the product's, never the todo's: no pin, no model.
    const verify = await createSession("product", b.product.id, "Verify", "verify");
    expect(await pinOfSession(verify.id)).toBeNull();
    // Only a Kiro seat carries it.
    const pools = await readPools();
    expect(pinnedKiroModel({ accountId: b.pinned.id, model: "auto" }, pools)).toBe("auto");
    expect(pinnedKiroModel({ accountId: b.pool.id, model: "auto" }, pools)).toBeNull();
    expect(pinnedKiroModel({ accountId: b.pinned.id, model: null }, pools)).toBeNull();
  });

  it("offers a Kiro seat shared with a client on each of the client's products (AFK-7488, AFK-10261)", async () => {
    const b = await board({ provider: "kiro", providerSettings: { region: "eu-central-1" } });
    const other = await createProduct(`Other ${b.n}`, { clientId: b.client.id });
    const shares = [{ accountId: b.pinned.id, clientId: b.client.id, weight: 1 }];
    expect(pinnableAccounts(b.product, await readPools(), shares).map((a) => a.id)).toContain(b.pinned.id);
    expect(pinnableAccounts(other, await readPools(), shares).map((a) => a.id)).toContain(b.pinned.id);
  });

  it("picks no Do onto a shared account that no pool holds (AFK-7488)", async () => {
    const b = await board();
    const world = await readPools();
    expect(world.levelsHolding(b.pinned.id)).toEqual([]);
    for (const level of [{ kind: "product" as const, id: b.product.id }, { kind: "client" as const, id: b.client.id }]) {
      expect(world.poolOf(level).members.map((m) => m.account.id)).not.toContain(b.pinned.id);
      expect(world.pickAt(level).account?.id).toBe(b.pool.id);
    }
  });

  it("on a hub whose cell keeps one slot for the client, holds a pin on any other account, never moving the slot", async () => {
    const b = await board();
    process.env.AFK_HUB = "1";
    const slotted = (account: string) => readPools(Date.now(), { slots: async () => new Map([[b.client.id, account]]), accountSlotCells: async () => new Set() });
    const pick = await pinnedPick(b.pin, await slotted(b.pool.id));
    expect(pick.account).toBeNull();
    expect(pick.passed[0].why).toMatch(/^its client's cell sends every session through one account/);
    expect((await pinnedPick(b.pin, await slotted(b.pinned.id))).account?.id).toBe(b.pinned.id);
  });

  it("counts a pinned run's spend against the account's own budgets: the ledger, and what the gateway metered past it", async () => {
    // The pod reports $2 of a $1 day: held in the budget's own words.
    const ledger = await board({ provider: "anthropic" });
    await setAccountBudgets(ledger.pinned.id, { daily: 1, weekly: null, monthly: null });
    expect(await todoAccountHold(ledger.todo)).toBeNull();
    await recordSpend({ source: "session", accountId: ledger.pinned.id, productId: ledger.product.id, todoId: ledger.todo.id, costUsd: 2 });
    expect(await todoAccountHold(ledger.todo)).toMatch(/budget/i);

    // A pod that reports nothing at all is held by what the gateway metered on the account outside it.
    const metered = await board({ provider: "anthropic" });
    await setAccountBudgets(metered.pinned.id, { daily: 1, weekly: null, monthly: null });
    const row: GatewayRequestRow = readGatewayRequest("cell1", "afk-gateway-abc", {
      ref: randomBytes(16).toString("hex"),
      at: new Date().toISOString(),
      layer: "model-in",
      session: "s-pinned",
      client: metered.client.id,
      product: metered.product.id,
      job: "do",
      host: "gw:8080",
      method: "POST",
      path: "/v1/messages",
      status: 200,
      verdict: "allowed",
      bytesIn: 100,
      bytesOut: 2000,
      ms: 12,
      meter: { spend: 1, account: metered.pinned.id, model: "claude-opus-5-5", status: 200, inputTokens: 0, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, webSearches: 0, maxTokens: 32000, complete: true },
    })!;
    await recordGatewayRequests([row], [meterRowOf(row)].filter((m): m is MeterRow => m !== null));
    expect(await todoAccountHold(metered.todo)).toMatch(/budget/i);
  });
});

describe("admission of a pinned todo (AFK-7264)", () => {
  const todo = { id: "t1", ref: "AFK-1", productId: "p1", incidentAt: null, accountId: "acct-pin" } as unknown as ListedTodo;
  const facts: AdmissionFacts = {
    killSwitch: false,
    spendCeiling: async () => null,
    room: null,
    adoptionPending: false,
    accountStop: async () => "Acme's accounts are all out of room",
    holder: async () => null,
    pinStop: async () => null,
    cell: async () => ({ name: "Cell", pause: null }),
  };

  it("asks the pin in place of its product's pool, on a start and a revive", async () => {
    for (const path of ["start", "revive"] as const) {
      expect(await admission(facts).hold(todo, path)).toBeNull();
      const held = await admission({ ...facts, pinStop: async () => "Pinned's credits are used up" }).hold(todo, path);
      expect(held).toEqual({ kind: "account", stop: "Pinned's credits are used up" });
      expect(holdLine(held)).toBe("Pinned's credits are used up");
    }
  });

  it("still holds it at its product's spend ceiling", async () => {
    expect(await admission({ ...facts, spendCeiling: async () => "Shop" }).hold(todo, "start")).toEqual({ kind: "spend-ceiling", product: "Shop" });
  });
});
