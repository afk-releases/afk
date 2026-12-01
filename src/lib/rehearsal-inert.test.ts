import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BY_HUMAN } from "./domain/todos";
import { openConnection, storeOver } from "./store";
import { TEST_DB } from "./store/test-store";

/**
 * The cutover rehearsal's inerting (AFK-1939): a restored copy of the real
 * board, made so that only the rehearsal Do can start, before its server
 * boots. `deploy/hub/rehearsal-inert.sh` runs the SQL with psql; here it runs
 * statement by statement on a migrated store, with psql's variables put in.
 */
const SQL = readFileSync(path.join(__dirname, "../../deploy/hub/rehearsal-inert.sql"), "utf8");

function statements(vars: Record<string, string>): string[] {
  const filled = SQL.replace(/:'(\w+)'/g, (_, name: string) => `'${vars[name].replace(/'/g, "''")}'`);
  return filled
    .split(";")
    .map((s) => s.replace(/--.*$/gm, "").trim())
    .filter((s) => s && s !== "BEGIN" && s !== "COMMIT");
}

async function copy() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  await conn.db.ready;
  const db = conn.db;
  const product = await store.createProduct(`Shop ${Math.random()}`);
  const rehearsalTodo = await store.createTodo(product.id, "The rehearsal Do", BY_HUMAN);
  const realTodo = await store.createTodo(product.id, "Real work", BY_HUMAN);
  const rehearsal = await store.createSession("todo", rehearsalTodo.id, "Do rehearsal", "do");
  const real = await store.createSession("todo", realTodo.id, "Do real", "do");
  for (const [s, cli] of [[rehearsal.id, "11111111-1111-1111-1111-111111111111"], [real.id, "22222222-2222-2222-2222-222222222222"]]) {
    await db.prepare("UPDATE sessions SET status = 'idle', cli_session_id = ?, runner_token_hash = 'h', runner_pid = 1, runner_port = 2 WHERE id = ?").run(cli, s);
  }
  await db.prepare("UPDATE todos SET creator_session_id = ? WHERE id = ?").run(real.id, realTodo.id);
  // Open todos a closed one may not look like (todos' checks): iced, scheduled, awaiting.
  const iced = await store.createTodo(product.id, "Iced", BY_HUMAN);
  await db.prepare("UPDATE todos SET iced_at = now() WHERE id = ?").run(iced.id);
  const later = await store.createTodo(product.id, "Later", BY_HUMAN, "", "2099-01-01");
  const awaiting = await store.createTodo(product.id, "Awaiting", BY_HUMAN);
  await db.prepare(`UPDATE todos SET awaits = '{"kind":"written","condition":"a person"}' WHERE id = ?`).run(awaiting.id);
  await store.createProductRepo(product.id, "shop", { remoteUrl: "https://github.com/acme/shop.git" });
  // One that requires a pull request, which product_repos' check holds to a remote.
  await store.createProductRepo(product.id, "app", { remoteUrl: "https://github.com/acme/app.git" });
  await db.prepare("UPDATE product_repos SET requires_pr = 1 WHERE product_id = ? AND name = 'app'").run(product.id);
  await store.putDeliveryTarget(product.id, "prd", { kind: "helm", repo: "shop", script: "deploy.sh", context: "acme", credential: null, health: null } as never);
  await store.recordEvaluation({ productId: product.id, target: "prd", version: "abc1234", changes: [], changeText: "", pins: {}, sessionId: null, job: "do" } as never);
  await db.prepare("INSERT INTO product_roles (product_id, role, enabled_at) VALUES (?, 'ops_manager', now())").run(product.id);
  await db.prepare("INSERT INTO roadmap_rows (product_id, key, position, placed_at) VALUES (?, ?, 1, now())").run(product.id, `todo:${realTodo.id}`);
  await store.savePushDevice(`https://push.example/${Math.random()}`, "p", "a", "phone");
  await db.prepare("INSERT INTO settings (key, value) VALUES ('siem_export:all', '{}') ON CONFLICT (key) DO NOTHING").run();
  const account = await store.createAccount("Real", `/tokens/real-${Math.random()}`);
  return { db, store, product, rehearsal, real, rehearsalTodo, realTodo, account, others: [iced, later, awaiting] };
}

const count = async (db: Awaited<ReturnType<typeof copy>>["db"], sql: string, ...args: unknown[]) =>
  Number(((await db.prepare(sql).get(...args)) as { n: number | string }).n);

describe("the rehearsal copy made inert (AFK-1939)", () => {
  it("leaves the rehearsal Do the only session that can start, and nothing that delivers, pushes or wakes", async () => {
    const { db, store, rehearsal, real, rehearsalTodo, realTodo, account, others } = await copy();
    const token = "/data/home/.afk/accounts/hub-fixture.token";
    for (const s of statements({ session: rehearsal.id, todo: rehearsalTodo.id, token })) await db.prepare(s).all();

    const r = (await store.getSession(rehearsal.id))!;
    const other = (await store.getSession(real.id))!;
    expect(r.status).toBe("idle");
    expect(r.cliSessionId).toBe("11111111-1111-1111-1111-111111111111");
    expect(other.status).toBe("ended");
    expect(other.cliSessionId).toBeNull();
    expect(await count(db, "SELECT count(*) AS n FROM sessions WHERE runner_token_hash IS NOT NULL OR runner_pid IS NOT NULL")).toBe(0);

    expect((await store.getTodo(rehearsalTodo.id))!.state).toBe("open");
    expect((await store.getTodo(realTodo.id))!).toMatchObject({ state: "closed", outcome: "wont_do" });
    for (const t of others) expect((await store.getTodo(t.id))!).toMatchObject({ state: "closed", outcome: "wont_do" });
    expect(await count(db, "SELECT count(*) AS n FROM todos WHERE creator_session_id IS NOT NULL")).toBe(0);

    expect(await count(db, "SELECT count(*) AS n FROM delivery_targets")).toBe(0);
    expect(await count(db, "SELECT count(*) AS n FROM deliveries WHERE state = 'evaluated'")).toBe(0);
    expect(await count(db, "SELECT count(*) AS n FROM product_repos WHERE remote_url IS NOT NULL OR requires_pr <> 0")).toBe(0);
    expect(await count(db, "SELECT count(*) AS n FROM product_roles")).toBe(0);
    expect(await count(db, "SELECT count(*) AS n FROM roadmap_rows")).toBe(0);
    expect(await count(db, "SELECT count(*) AS n FROM push_subscriptions")).toBe(0);
    expect(await count(db, "SELECT count(*) AS n FROM settings WHERE key LIKE 'siem_export:%'")).toBe(0);

    expect((await store.getAccount(account.id))!.tokenPath).toMatch(/^\/nonexistent\//);
    const pool = (await db.prepare("SELECT account_id FROM account_pool_members").all()) as { account_id: string }[];
    expect(pool.map((m) => m.account_id)).toEqual(["afk-rehearsal"]);
    expect((await store.getAccount("afk-rehearsal"))!).toMatchObject({ tokenPath: token, provider: "anthropic" });

    // Its revives held until the rehearsal's carry clears them (AFK-3342).
    const hold = JSON.parse((await store.getSetting("revive_hold"))!);
    expect(hold).toMatchObject({ pending: true, uncarried: [] });
    expect(hold.why).toMatch(/rehearsal/);
  });
});
