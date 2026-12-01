import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BY_HUMAN } from "./domain/todos";
import { openConnection, storeOver } from "./store";
import { TEST_DB } from "./store/test-store";

/**
 * The cutover rehearsal's removal of a door-made person (AFK-1939): on a
 * restored copy, the person a door sign-in made for the chart's Admin before
 * their /link goes, whole, and nothing else does.
 * `deploy/hub/rehearsal-unperson.sh` runs the SQL with psql; here it runs
 * statement by statement on a migrated store, with psql's variable put in,
 * as one transaction would.
 */
const SQL = readFileSync(path.join(__dirname, "../../deploy/hub/rehearsal-unperson.sql"), "utf8");
const DOOR = "https://login.example/tenant/v2.0";

function statements(subject: string): string[] {
  return SQL.replace(/:'subject'/g, `'${subject}'`)
    .split(";")
    .map((s) => s.replace(/--.*$/gm, "").trim())
    .filter((s) => s && s !== "BEGIN" && s !== "COMMIT");
}

async function copy() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  await conn.db.ready;
  const db = conn.db;
  const subject = `oid-${Math.random().toString(36).slice(2, 10)}`;
  // The Mac's person, with the M5's history, and their unspent link code.
  const mac = await store.signInPerson({ issuer: "tailnet", subject: `laurence-${subject}`, name: "Laurence" });
  await store.mintLinkCode(mac.id, `hash-${subject}`, new Date(Date.now() + 86_400_000).toISOString());
  // The person a stale tab's door sign-in made.
  const door = await store.signInPerson({ issuer: DOOR, subject, name: "Laurence" });
  await store.setPersonGroups(door.id, ["admins"], new Date().toISOString());
  await db.prepare("INSERT INTO inbox_reads (key, person_id, seen_at) VALUES (?, ?, now())").run(`k-${subject}`, door.id);
  return { db, store, subject, mac, door };
}

/** Runs it as psql would in one transaction: a refusal undoes everything. */
async function run(db: Awaited<ReturnType<typeof copy>>["db"], subject: string): Promise<void> {
  await db.prepare("BEGIN").run();
  try {
    for (const s of statements(subject)) await db.prepare(s).all();
    await db.prepare("COMMIT").run();
  } catch (e) {
    await db.prepare("ROLLBACK").run();
    throw e;
  }
}

const count = async (db: Awaited<ReturnType<typeof copy>>["db"], sql: string, ...args: unknown[]) =>
  Number(((await db.prepare(sql).get(...args)) as { n: number | string }).n);

describe("the rehearsal copy's door-made person removed (AFK-1939)", () => {
  it("removes that person, its identity, groups and reads, and leaves the Mac's person and code", async () => {
    const { db, store, subject, mac, door } = await copy();
    await run(db, subject);
    expect(await count(db, "SELECT count(*) AS n FROM people WHERE id = ?", door.id)).toBe(0);
    expect(await count(db, "SELECT count(*) AS n FROM person_identities WHERE person_id = ?", door.id)).toBe(0);
    expect(await count(db, "SELECT count(*) AS n FROM person_groups WHERE person_id = ?", door.id)).toBe(0);
    expect(await count(db, "SELECT count(*) AS n FROM inbox_reads WHERE person_id = ?", door.id)).toBe(0);
    expect(await store.personByIdentity("tailnet", `laurence-${subject}`)).toMatchObject({ id: mac.id });
    expect(await count(db, "SELECT count(*) AS n FROM person_link_codes WHERE person_id = ? AND redeemed_at IS NULL", mac.id)).toBe(1);
  });

  it("refuses, changing nothing, where the door-made person holds more than its sign-in", async () => {
    const { db, store, subject, door } = await copy();
    const product = await store.createProduct(`Shop ${Math.random()}`);
    const todo = await store.createTodo(product.id, "Theirs", BY_HUMAN);
    await db.prepare("UPDATE todos SET creator_person_id = ? WHERE id = ?").run(door.id, todo.id);
    await expect(run(db, subject)).rejects.toThrow(/holds more than its sign-in/);
    expect(await count(db, "SELECT count(*) AS n FROM people WHERE id = ?", door.id)).toBe(1);
  });

  it("refuses where none matches, as when the door identity is the Mac's person's own", async () => {
    const { db, store, subject, mac, door } = await copy();
    await db.prepare("DELETE FROM inbox_reads WHERE person_id = ?").run(door.id);
    await db.prepare("DELETE FROM person_groups WHERE person_id = ?").run(door.id);
    await db.prepare("DELETE FROM person_identities WHERE person_id = ?").run(door.id);
    await db.prepare("DELETE FROM people WHERE id = ?").run(door.id);
    await store.linkIdentity(mac.id, DOOR, subject);
    await expect(run(db, subject)).rejects.toThrow(/0 door-made people match/);
    expect(await store.personByIdentity(DOOR, subject)).toMatchObject({ id: mac.id });
  });
});
