import { describe, expect, it, vi } from "vitest";
import { openPgDb } from "./connection";
import { pgliteDriver, postgresDriver } from "./driver";
import { runPgMigrations } from "./migrations";
import { makePeople } from "./people";
import { makeRoles } from "./roles";
import { scanGuard } from "./scan-guard";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * A person's groups are written only over an older sign-in's (AFK-9128): two
 * of their sign-ins refreshing at once, each on its own connection, both
 * read the row before either writes, and only Postgres's recheck of the
 * upsert's condition, once the row's lock is free, keeps the older one from
 * writing over the newer.
 *
 * PGlite has one connection, so the two writes never overlap there; this
 * runs on a real Postgres (`AFK_TEST_STORE=postgres`).
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";

const AT_13 = "2026-11-22T13:00:00.000Z";
const AT_14 = "2026-11-22T14:00:00.000Z";
const AT_15 = "2026-11-22T15:00:00.000Z";

function open(url = process.env.AFK_TEST_PG_URL ?? "") {
  const db = openPgDb(() => (realPostgres ? postgresDriver(url) : pgliteDriver(undefined, { pooled: true })), {
    migrate: runPgMigrations,
    guard: scanGuard,
  });
  return { db, people: makePeople(db), roles: makeRoles(db) };
}

async function aPerson(store: ReturnType<typeof open>) {
  const person = await store.people.signInPerson({ issuer: "https://idp.test", subject: `p-${Math.random()}`, name: "Pat" });
  await store.roles.setPersonGroups(person.id, ["admins"], AT_13);
  return person;
}

/** Hold the row's lock and write the newer sign-in's groups, while `then` runs on another connection; true where it was still waiting. */
async function underNewer(store: ReturnType<typeof open>, personId: string, then: () => Promise<unknown>): Promise<boolean> {
  const driver = await store.db.driver;
  let settled = false;
  await driver.begin(async (tx) => {
    const moved = await tx.query("UPDATE person_groups SET groups = '[]', read_at = $2 WHERE person_id = $1", [personId, AT_15]);
    expect(moved.count).toBe(1);
    void then().then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 300));
  });
  return !settled;
}

describe.runIf(realPostgres)("a person's groups on a real Postgres", () => {
  it("are not written by an older sign-in once a newer one has written under the row's lock", async () => {
    const store = open();
    const person = await aPerson(store);
    let older: Promise<{ wrote: boolean }> | null = null;
    const waited = await underNewer(store, person.id, () => (older = store.roles.setPersonGroups(person.id, ["admins"], AT_14)));
    expect(waited).toBe(true);
    const put = await older!;
    expect(await store.roles.personGroups(person.id)).toMatchObject({ groups: [], readAt: AT_15 });
    expect(put.wrote).toBe(false);
  });

  it("are written by the newer sign-in when the older one held the lock", async () => {
    const store = open();
    const person = await aPerson(store);
    const driver = await store.db.driver;
    let newer: Promise<{ wrote: boolean }> | null = null;
    await driver.begin(async (tx) => {
      await tx.query("UPDATE person_groups SET groups = '[\"admins\"]', read_at = $2 WHERE person_id = $1", [person.id, AT_14]);
      newer = store.roles.setPersonGroups(person.id, [], AT_15);
      await new Promise((r) => setTimeout(r, 300));
    });
    expect((await newer!).wrote).toBe(true);
    expect(await store.roles.personGroups(person.id)).toMatchObject({ groups: [], readAt: AT_15 });
  });
});
