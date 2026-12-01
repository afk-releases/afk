import { describe, expect, it, vi } from "vitest";
import { openConnection, openStore, storeOver } from "./index";
import { BY_HUMAN } from "../domain/todos";
import { DEFAULT_ACCOUNT_TOKEN_PATH } from "../repo-path";
import { TEST_DB } from "./test-store";
import { countStatements } from "./connection";

/**
 * Claude accounts (AFK-428), and the two writes today's screens make into a
 * level's pool (AFK-2754) until AFK-2757 retires them: the client's account
 * patch and Make default, each a pool of one account.
 */
async function board() {
  const store = openStore(TEST_DB);
  const acme = await store.createClient("Acme");
  const own = await store.createAccount("Acme", "/tokens/acme.token");
  await store.setPool({ kind: "client", id: acme.id }, [{ accountId: own.id }]);
  const product = await store.createProduct("Shop", { clientId: acme.id });
  const personal = await store.createProduct("Widget");
  return { store, acme, own, product, personal };
}

describe("accounts", () => {
  it("seeds one default, the existing token, named for nobody", async () => {
    const store = openStore(TEST_DB);
    expect(await store.listAccounts()).toEqual([
      expect.objectContaining({
        name: "Default",
        provider: "subscription",
        providerSettings: {},
        modelMap: {},
        tokenPath: DEFAULT_ACCOUNT_TOKEN_PATH,
        isDefault: true,
        tokenRefusedAt: null,
        clients: [],
      }),
    ]);
  });

  it("writes a client's account patch as its own pool of that one account, which every altitude of its sessions falls back to (AFK-2754)", async () => {
    const { store, acme, own, product } = await board();
    const todo = await store.createTodo(product.id, "a todo", BY_HUMAN);
    expect((await store.listPoolMembers()).filter((m) => m.level.kind === "client" && m.level.id === acme.id).map((m) => m.accountId)).toEqual([own.id]);
    expect((await store.getClient(acme.id))!.accountId).toBe(own.id);
    for (const [altitude, attach] of [
      ["client", acme.id],
      ["product", product.id],
      ["todo", todo.id],
    ] as const) {
      const session = await store.createSession(altitude, attach, "s");
      expect((await store.accountOfSessionRecord(session.id)).id).toBe(own.id);
    }
  });

  it("falls a client with no pool, and anything unattributable, back on All clients' pool", async () => {
    const { store, personal } = await board();
    const fallback = await store.defaultAccount();
    const session = await store.createSession("product", personal.id, "s");
    expect((await store.accountOfSessionRecord(session.id)).id).toBe(fallback.id);
    expect((await store.accountOfSessionRecord("no-such-session")).id).toBe(fallback.id);
    expect((await store.accountOfSessionRecord(null)).id).toBe(fallback.id);
  });

  it("falls back on the account a session was spawned on before any pool", async () => {
    const { store, own, personal } = await board();
    const session = await store.createSession("product", personal.id, "s");
    await store.setSessionSpawnAccount(session.id, own.id);
    expect((await store.accountOfSessionRecord(session.id)).id).toBe(own.id);
  });

  it("gives the client's pool up when its account is cleared, so it is Same as All clients", async () => {
    const { store, acme } = await board();
    await store.setPool({ kind: "client", id: acme.id }, null);
    expect((await store.getClient(acme.id))!.accountId).toBeNull();
    expect((await store.listPoolMembers()).some((m) => m.level.kind === "client" && m.level.id === acme.id)).toBe(false);
    // A rename leaves the account where it was.
    const own = await store.createAccount("Other", "/tokens/other.token");
    await store.setPool({ kind: "client", id: acme.id }, [{ accountId: own.id }]);
    await store.updateClient(acme.id, { name: "Acme Limited" });
    expect((await store.getClient(acme.id))!.accountId).toBe(own.id);
  });

  it("refuses an account that does not exist rather than storing it", async () => {
    const { store, acme } = await board();
    await expect(async () => await store.setPool({ kind: "client", id: acme.id }, [{ accountId: "nope" }])).rejects.toThrow(/no account/);
  });

  it("writes Make default as All clients' pool of that one account, keeping the column beside it (AFK-2754)", async () => {
    const { store, own } = await board();
    await store.setPool({ kind: "all" }, [{ accountId: own.id }]);
    const defaults = (await store.listAccounts()).filter((a) => a.isDefault);
    expect(defaults.map((a) => a.id)).toEqual([own.id]);
    expect((await store.defaultAccount()).id).toBe(own.id);
    expect((await store.listPoolMembers()).filter((m) => m.level.kind === "all").map((m) => m.accountId)).toEqual([own.id]);
  });

  it("lists the clients that name each account", async () => {
    const { store, own } = await board();
    const byId = new Map((await store.listAccounts()).map((a) => [a.id, a]));
    expect(byId.get(own.id)!.clients.map((c) => c.name)).toEqual(["Acme"]);
    expect(byId.get((await store.defaultAccount()).id)!.clients).toEqual([]);
  });

  it("names the clients that run on the default because they pick none", async () => {
    const { store, own } = await board();
    const byId = new Map((await store.listAccounts()).map((a) => [a.id, a]));
    const inheriting = byId.get((await store.defaultAccount()).id)!.inheriting;
    expect(inheriting.map((c) => c.name)).toContain("Personal");
    expect(inheriting.map((c) => c.name)).not.toContain("Acme");
    expect(inheriting.every((c) => c.slug)).toBe(true);
    expect(byId.get(own.id)!.inheriting).toEqual([]);
  });

  it("stamps a refusal once, and clears it", async () => {
    const { store, own } = await board();
    expect(await store.markTokenRefused(own.id)).toBe(true);
    expect(await store.markTokenRefused(own.id)).toBe(false);
    expect((await store.getAccount(own.id))!.tokenRefusedAt).not.toBeNull();
    await store.clearTokenRefused(own.id);
    expect((await store.getAccount(own.id))!.tokenRefusedAt).toBeNull();
    expect(await store.markTokenRefused(own.id)).toBe(true);
  });

  /* AFK-839: an account names its provider, with its settings and model map. */
  it("keeps a provider, its settings and its model map, and replaces the shape whole", async () => {
    const store = openStore(TEST_DB);
    const bedrock = await store.createAccount("Northwind Bedrock", "/tokens/nw.json", {
      provider: "bedrock",
      providerSettings: { region: "eu-west-2" },
      modelMap: { "claude-opus-5-5": "eu.anthropic.claude-opus-5-5" },
    });
    expect(bedrock).toMatchObject({
      provider: "bedrock",
      providerSettings: { region: "eu-west-2" },
      modelMap: { "claude-opus-5-5": "eu.anthropic.claude-opus-5-5" },
    });
    const next = await store.setAccountShape(bedrock.id, { providerSettings: { region: "eu-north-1" }, modelMap: {} });
    expect(next).toMatchObject({ provider: "bedrock", providerSettings: { region: "eu-north-1" }, modelMap: {} });
    expect((await store.createAccount("Plain", "/tokens/plain.token")).provider).toBe("subscription");
    // A fixture board's scripted account (AFK-1369, migration 77).
    expect((await store.createAccount("Fixture scripted", "none:scripted", { provider: "scripted" })).provider).toBe("scripted");
  });

  /* AFK-2146: a hub's seed makes its keyless account at the id a cloud's trust pins. */
  it("makes an account at the id its maker fixes, and refuses that id a second time", async () => {
    const store = openStore(TEST_DB);
    const id = "5f0c7a52-0000-4000-8000-000000000001";
    const made = await store.createAccount("Seeded Bedrock", "/tokens/seeded.token", {
      id,
      provider: "bedrock",
      providerSettings: { region: "eu-west-2", roleArn: "arn:aws:iam::111111111111:role/afk-bedrock" },
    });
    expect(made).toMatchObject({ id, name: "Seeded Bedrock", provider: "bedrock" });
    expect((await store.getAccount(id))?.providerSettings).toEqual({ region: "eu-west-2", roleArn: "arn:aws:iam::111111111111:role/afk-bedrock" });
    await expect(store.createAccount("Another", "/tokens/another.token", { id })).rejects.toThrow();
    expect((await store.createAccount("Unfixed", "/tokens/unfixed.token")).id).not.toBe(id);
  });

  /* AFK-1053: a subscription names its holder; a paid account has none. */
  it("keeps a subscription's holder, never a paid account's, and gives every unheld subscription one", async () => {
    const store = openStore(TEST_DB);
    const ada = { id: "ada", name: "Ada Okafor" };
    const sam = { id: "sam", name: "Sam Shah" };
    const max = await store.createAccount("Ada's Max", "/tokens/ada.token", { holder: ada });
    expect(max.holder).toEqual(ada);
    const bedrock = await store.createAccount("Bedrock", "/tokens/b.json", { provider: "bedrock", holder: ada });
    expect(bedrock.holder).toBeNull();
    expect((await store.setAccountHolder(max.id, sam))!.holder).toEqual(sam);
    expect((await store.setAccountHolder(bedrock.id, sam))!.holder).toBeNull();
    expect((await store.setAccountHolder(max.id, null))!.holder).toBeNull();
    // The seeded default and Ada's Max hold nobody now; the Bedrock key is left alone.
    expect(await store.holdUnheldSubscriptions(ada)).toBe(2);
    expect((await store.getAccount(max.id))!.holder).toEqual(ada);
    expect((await store.defaultAccount()).holder).toEqual(ada);
    expect((await store.getAccount(bedrock.id))!.holder).toBeNull();
    expect(await store.holdUnheldSubscriptions(sam)).toBe(0);
  });
});

describe("account shares and a product's pace (AFK-1187)", () => {
  it("keeps each client's weight over an account, 1 unless set, and a product's pace, null unless chosen", async () => {
    const store = openStore(TEST_DB);
    const account = await store.createAccount("Shared", "/tokens/shared.token");
    const client = await store.createClient("Weighted");
    expect(await store.listAccountShares()).toEqual([]);
    await store.setAccountShare(account.id, client.id, 3);
    await store.setAccountShare(account.id, client.id, 0);
    expect(await store.listAccountShares()).toEqual([{ accountId: account.id, clientId: client.id, weight: 0 }]);
    await expect(store.setAccountShare(account.id, client.id, 11)).rejects.toThrow(/0 to 10/);

    const product = await store.createProduct("paced");
    expect((await store.getProduct(product.id))?.paceUsdPerDay).toBeNull();
    await store.setPace(product.id, 120.5);
    expect((await store.getProduct(product.id))?.paceUsdPerDay).toBe(120.5);
    await store.setPace(product.id, null);
    expect((await store.getProduct(product.id))?.paceUsdPerDay).toBeNull();
    await expect(store.setPace(product.id, -1)).rejects.toThrow(/at least 0/);
  });
});

describe("what keeps an account in use, read as lists on either store (AFK-8556, AFK-8933)", () => {
  it("names the pools, pins and shares that use an account, and gives one nothing uses no entry", async () => {
    const { store, acme, own, product } = await board();
    const todo = await store.createTodo(product.id, "Pinned", BY_HUMAN);
    await store.setTodoAccount(null, todo.id, own.id);
    await store.setAccountShare(own.id, acme.id, 1);
    const idle = await store.createAccount(`Idle ${Math.random()}`, "/tokens/idle.token");
    const uses = await store.accountUses();
    expect(uses.get(own.id)).toEqual({ pools: ["Acme"], todos: [(await store.getTodo(todo.id))!.ref], shares: ["Acme"] });
    expect(uses.has(idle.id)).toBe(false);
  });
});

interface PlanNode {
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  "Rows Removed by Filter"?: number;
  Plans?: PlanNode[];
}
/** The rows the plan read of `sessions`: those each scan kept and those its filter removed, once per loop. */
const sessionRows = (node: PlanNode): number =>
  (node["Relation Name"] === "sessions"
    ? ((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0)) * (node["Actual Loops"] ?? 1)
    : 0) + (node.Plans ?? []).reduce((n, p) => n + sessionRows(p), 0);
/** The indexes the plan reads `sessions` through. */
const sessionIndexes = (node: PlanNode): string[] => [
  ...(node["Relation Name"] === "sessions" && node["Index Name"] ? [node["Index Name"]] : []),
  ...(node.Plans ?? []).flatMap(sessionIndexes),
];

describe("the unended sessions spawned on each account are sought, not scanned (AFK-8933)", () => {
  /** The one statement matching `pattern` that `call` sends, and its analysed plan. */
  async function planOf(conn: ReturnType<typeof openConnection>, pattern: RegExp, call: () => Promise<unknown>) {
    const driver = await conn.db.driver;
    const seen: { text: string; params: unknown[] }[] = [];
    const query = driver.query.bind(driver);
    const spy = vi.spyOn(driver, "query").mockImplementation(async (text, params) => {
      if (pattern.test(text)) seen.push({ text, params });
      return await query(text, params);
    });
    try {
      await call();
    } finally {
      spy.mockRestore();
    }
    expect(seen).toHaveLength(1);
    // At a test's size the planner may scan the whole table whatever the filter, where the board takes an index.
    const plan = await driver.begin(async (tx) => {
      await tx.query("SET LOCAL enable_seqscan = off", []);
      return (await tx.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${seen[0].text}`, seen[0].params)).rows[0]["QUERY PLAN"];
    });
    return (Array.isArray(plan) ? plan[0] : JSON.parse(String(plan))[0]).Plan as PlanNode;
  }

  /** `ended` sessions spawned on `accountId` and over, and `live` still running. */
  async function spawned(store: ReturnType<typeof storeOver>, productId: string, accountId: string, ended: number, live: number) {
    for (let i = 0; i < ended + live; i++) {
      const s = await store.createSession("product", productId, `Spawned ${i}`);
      await store.setSessionSpawnAccount(s.id, accountId);
      await store.setSessionStatus(s.id, i < ended ? (i % 2 ? "error" : "ended") : "running");
    }
  }

  const unended = async (conn: ReturnType<typeof openConnection>) =>
    Number(
      (
        (await (await conn.db.driver).query(
          "SELECT count(*) AS n FROM sessions WHERE spawn_account_id IS NOT NULL AND status NOT IN ('ended', 'error')",
          [],
        )).rows[0] as { n: number }
      ).n,
    );

  it("reads only the unended rows for Settings' list and the gateway's orders, however many have ended", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`Spawns ${Math.random()}`);
    const account = await store.createAccount(`Spawns ${Math.random()}`, "/tokens/spawns.token");
    await spawned(store, product.id, account.id, 4, 3);
    const uses = /\bFROM accounts a\b[\s\S]*FROM sessions\b/;
    const orders = /\bSELECT DISTINCT\b[\s\S]*\bFROM sessions s\b/;
    const few = await unended(conn);
    expect(sessionRows(await planOf(conn, uses, () => store.accountUses()))).toBe(few);
    expect(sessionRows(await planOf(conn, orders, () => store.liveSpawnAccountsByClient()))).toBe(few);

    await spawned(store, product.id, account.id, 60, 0);
    expect(await unended(conn)).toBe(few);
    expect(sessionRows(await planOf(conn, uses, () => store.accountUses()))).toBe(few);
    expect(sessionRows(await planOf(conn, orders, () => store.liveSpawnAccountsByClient()))).toBe(few);
    expect((await store.accountUses()).get(account.id)?.sessions).toBe(3);
  });

  it("seeks the same index when an account's removal asks whether a session still runs on it", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct(`Removal ${Math.random()}`);
    const account = await store.createAccount(`Removal ${Math.random()}`, "/tokens/removal.token");
    await spawned(store, product.id, account.id, 5, 0);
    // Its UPDATE runs in a transaction, so is read off the count rather than the driver,
    // with the parameters the call gave it, and is EXPLAINed without ANALYZE, which would stamp it.
    const at = new Date().toISOString();
    const { statements } = await countStatements(() => store.markAccountRemoved(account.id, at));
    const update = statements.filter((t) => /\bUPDATE accounts a SET removed_at\b/.test(t));
    expect(update).toHaveLength(1);
    const plan = await (await conn.db.driver).begin(async (tx) => {
      await tx.query("SET LOCAL enable_seqscan = off", []);
      const rows = (await tx.query(`EXPLAIN (FORMAT JSON) ${update[0]}`, [at, account.id])).rows;
      const raw = rows[0]["QUERY PLAN"];
      return (Array.isArray(raw) ? raw[0] : JSON.parse(String(raw))[0]).Plan as PlanNode;
    });
    expect(sessionIndexes(plan)).toContain("idx_sessions_live_spawn_account");
  });
});
