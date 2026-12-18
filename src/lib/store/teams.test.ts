import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "../store";
import type { PgDb } from "./connection";
import { makeTeams, TeamRefused } from "./teams";
import { TEST_DB } from "./test-store";

/**
 * A client's teams (AFK-14294): the record of each outside team, its
 * people, holder, notes and the unmanaged products it runs, and the team
 * each unmanaged product is given when it is made or when the step that
 * brought teams ran.
 */

let n = 0;
const tag = () => `${Date.now().toString(36)}-${++n}`;

async function world() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  await conn.db.ready;
  const client = await store.createClient(`Acme ${tag()}`);
  return { conn, store, client };
}

describe("a client's teams (AFK-14294)", () => {
  it("keeps a team's name, people by name and role, holder and notes, and reads them back in order", async () => {
    const { store, client } = await world();
    const jo = await store.signInPerson({ issuer: "https://idp.example", subject: `jo-${tag()}`, name: "Jo Bell" });
    const team = await store.createTeam({
      clientId: client.id,
      name: "Payments platform",
      people: [{ name: "Dev Patel", role: "Tech lead" }, { name: "Hannah Webb", role: "Product owner" }],
      holderPersonId: jo.id,
      productIds: [],
      by: { id: jo.id, name: "Jo Bell" },
    });
    expect(team).toMatchObject({ clientId: client.id, name: "Payments platform", holder: { id: jo.id, name: "Jo Bell" }, products: [], nextConversationAt: null });
    expect(team.people).toEqual([{ name: "Dev Patel", role: "Tech lead" }, { name: "Hannah Webb", role: "Product owner" }]);
    await store.addTeamNote(team.id, "Prefers requests batched for the Thursday sync.", { id: jo.id, name: "Jo Bell" });
    await store.addTeamNote(team.id, "Dev answers anything about the API.", null);
    const noted = await store.teamNotes(team.id, 20);
    expect([noted.older, noted.notes.map((x) => x.text), noted.notes[0].by]).toEqual([0, ["Prefers requests batched for the Thursday sync.", "Dev answers anything about the API."], { id: jo.id, name: "Jo Bell" }]);
    const changed = await store.updateTeam(team.id, { people: [{ name: "Dev Patel", role: "Architect" }], nextConversationAt: "2026-12-18T10:00:00.000Z" });
    expect(changed).toMatchObject({ people: [{ name: "Dev Patel", role: "Architect" }], nextConversationAt: "2026-12-18T10:00:00.000Z" });
    expect(await store.teamAt(team.id)).toEqual({ clientId: client.id, holderId: jo.id });
    expect((await store.setTeamHolder(team.id, null))!.holder).toBeNull();
    expect((await store.listTeams(client.id)).map((t) => t.name)).toEqual(["Payments platform"]);
    expect(await store.teamAt("no-such-team")).toBeNull();
    expect(await store.updateTeam("no-such-team", { name: "X" })).toBeNull();
  });

  it("reads a team's notes a page at a time, the newest and then each page before the oldest it read, however many there are", async () => {
    const { store, client } = await world();
    const team = await store.createTeam({ clientId: client.id, name: "Payments platform", people: [], holderPersonId: null, productIds: [], by: null });
    for (let i = 1; i <= 45; i++) await store.addTeamNote(team.id, `Note ${i}`, null);
    const texts = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, k) => `Note ${from + k}`);
    const newest = await store.teamNotes(team.id, 20);
    expect([newest.older, newest.notes.map((x) => x.text)]).toEqual([25, texts(26, 45)]);
    const next = await store.teamNotes(team.id, 20, newest.notes[0].id);
    expect([next.older, next.notes.map((x) => x.text)]).toEqual([5, texts(6, 25)]);
    const last = await store.teamNotes(team.id, 20, next.notes[0].id);
    expect([last.older, last.notes.map((x) => x.text)]).toEqual([0, texts(1, 5)]);
    // A note of another team's is before nothing of this one's.
    const other = await store.createTeam({ clientId: client.id, name: "Ledger", people: [], holderPersonId: null, productIds: [], by: null });
    expect(await store.teamNotes(other.id, 20, newest.notes[0].id)).toEqual({ notes: [], older: 0 });
  });

  it("refuses a name another team of the client has, whatever its case, and lets another client have it", async () => {
    const { store, client } = await world();
    const base = { people: [], holderPersonId: null, productIds: [], by: null };
    const first = await store.createTeam({ ...base, clientId: client.id, name: "Identity and access" });
    await expect(store.createTeam({ ...base, clientId: client.id, name: "identity AND access" })).rejects.toBeInstanceOf(TeamRefused);
    const other = await store.createTeam({ ...base, clientId: client.id, name: "Brand and content" });
    await expect(store.updateTeam(other.id, { name: "IDENTITY and access" })).rejects.toBeInstanceOf(TeamRefused);
    // Keeping its own name is no clash.
    expect((await store.updateTeam(first.id, { name: "Identity and access" }))!.name).toBe("Identity and access");
    const elsewhere = await store.createClient(`Globex ${tag()}`);
    expect((await store.createTeam({ ...base, clientId: elsewhere.id, name: "Identity and access" })).clientId).toBe(elsewhere.id);
  });

  it("gives an unmanaged product a team of its own name when it is made, or the client's team it names", async () => {
    const { store, client } = await world();
    const name = `payments-api ${tag()}`;
    const made = await store.createProduct(name, { clientId: client.id, managed: false });
    const [own] = await store.listTeams(client.id);
    expect(own).toMatchObject({ name, holder: null, products: [{ id: made.id, name }] });
    // A team of that name taken already: the next free one.
    await store.updateTeam(own.id, { name: `ledger ${n}` });
    await store.createTeam({ clientId: client.id, name: `ledger-api ${n}`, people: [], holderPersonId: null, productIds: [], by: null });
    const clash = await store.createProduct(`ledger-api ${n}`, { clientId: client.id, managed: false });
    expect((await store.listTeams(client.id)).find((t) => t.products.some((p) => p.id === clash.id))!.name).toBe(`ledger-api ${n} (2)`);
    const named = await store.createProduct(`billing ${tag()}`, { clientId: client.id, managed: false, teamId: own.id });
    expect((await store.getTeam(own.id))!.products.map((p) => p.id).sort()).toEqual([made.id, named.id].sort());
    // A managed product runs under no team, and a team of another client runs nothing here.
    await store.createProduct(`shop ${tag()}`, { clientId: client.id });
    expect((await store.listTeams(client.id)).flatMap((t) => t.products)).toHaveLength(3);
    const elsewhere = await store.createClient(`Globex ${tag()}`);
    await expect(store.createProduct(`stray ${tag()}`, { clientId: elsewhere.id, managed: false, teamId: own.id })).rejects.toBeInstanceOf(TeamRefused);
  });

  it("moves a product onto a team from the one it ran under, only the client's unmanaged ones, and removes a team only once it runs nothing", async () => {
    const { store, client } = await world();
    const api = await store.createProduct(`payments-api ${tag()}`, { clientId: client.id, managed: false });
    const shop = await store.createProduct(`shop ${tag()}`, { clientId: client.id });
    const was = (await store.listTeams(client.id))[0];
    const team = await store.createTeam({ clientId: client.id, name: "Payments platform", people: [], holderPersonId: null, productIds: [], by: null });
    expect((await store.tieTeamProducts(team.id, [api.id]))!.products.map((p) => p.id)).toEqual([api.id]);
    expect((await store.getTeam(was.id))!.products).toEqual([]);
    await expect(store.tieTeamProducts(team.id, [shop.id])).rejects.toBeInstanceOf(TeamRefused);
    const elsewhere = await store.createClient(`Globex ${tag()}`);
    const stray = await store.createProduct(`stray ${tag()}`, { clientId: elsewhere.id, managed: false });
    await expect(store.tieTeamProducts(team.id, [stray.id])).rejects.toBeInstanceOf(TeamRefused);
    await expect(store.removeTeam(team.id)).rejects.toThrow(/runs payments-api/);
    await store.addTeamNote(was.id, "a note", null);
    expect(await store.removeTeam(was.id)).toBe(true);
    expect(await store.getTeam(was.id)).toBeNull();
    expect(await store.removeTeam(was.id)).toBe(false);
  });

  // A note's write and an Admin's Remove from two requests (AFK-14467): the store over `noting` runs the
  // removal, outside any transaction of the note's, as soon as the note has read its team, and waits for it
  // only as long as it doesn't queue behind the note's own transaction.
  it("leaves no note behind a team an Admin removes while the note is being added", async () => {
    const { conn, store, client } = await world();
    const team = await store.createTeam({ clientId: client.id, name: "Payments platform", people: [], holderPersonId: null, productIds: [], by: null });
    const outside = AsyncLocalStorage.snapshot();
    let removal: Promise<boolean> | null = null;
    const noting = new Proxy(conn.db, {
      get(db, key) {
        if (key !== "prepare") return Reflect.get(db, key);
        return (source: string) => {
          const statement = db.prepare(source);
          if (!/FROM teams WHERE id = \?/.test(source)) return statement;
          return {
            ...statement,
            get: async (...args: unknown[]) => {
              const row = await statement.get(...args);
              removal ??= outside(() => store.removeTeam(team.id));
              await Promise.race([removal, new Promise((r) => setTimeout(r, 200))]);
              return row;
            },
          };
        };
      },
    }) as PgDb;
    await makeTeams(noting).addTeamNote(team.id, "Prefers requests batched for the Thursday sync.", null);
    expect(await removal).toBe(true);
    const left = (await conn.db.prepare("SELECT count(*) AS n FROM team_notes WHERE team_id = ?").get(team.id)) as { n: number | string };
    expect(Number(left.n)).toBe(0);
  });

  it("gives each unmanaged product the step found with no team one of its own name, and claims the client's Admins told once", async () => {
    const { conn, store, client } = await world();
    const name = `till ${tag()}`;
    const till = await store.createProduct(name, { clientId: client.id, managed: false });
    const managed = await store.createProduct(`web ${tag()}`, { clientId: client.id });
    // As a store the step met: an unmanaged product made by the release before, under no team.
    await conn.db.prepare("UPDATE products SET team_id = NULL WHERE id = ?").run(till.id);
    await conn.db.prepare("DELETE FROM teams WHERE client_id = ?").run(client.id);
    const sql = readFileSync(path.join(__dirname, "pg-migrations/20261217120154_teams.sql"), "utf8").replace(/--.*$/gm, "");
    const fills = sql.split(";").map((s) => s.trim()).filter((s) => /^(INSERT|UPDATE)/.test(s));
    expect(fills).toHaveLength(2);
    // The step's own fill, narrowed to this client's products so other tests' rows are left alone.
    await conn.db.prepare(fills[0].replace("WHERE managed = false", "WHERE managed = false AND client_id = ?")).run(client.id);
    await conn.db.prepare(fills[1]).run();
    const [made] = await store.listTeams(client.id);
    expect(made).toMatchObject({ name, holder: null, products: [{ id: till.id }] });
    expect((await store.listTeams(client.id)).flatMap((t) => t.products.map((p) => p.id))).not.toContain(managed.id);
    // One made later by the release before is caught by the boot's fill.
    const late = await store.createProduct(`late ${tag()}`, { clientId: client.id, managed: false });
    await conn.db.prepare("DELETE FROM teams WHERE id = (SELECT team_id FROM products WHERE id = ?)").run(late.id);
    await conn.db.prepare("UPDATE products SET team_id = NULL WHERE id = ?").run(late.id);
    expect(await store.fillUnmanagedTeams()).toBeGreaterThanOrEqual(1);
    const claimed = await store.claimTeamsToTell();
    expect(claimed.get(client.id)?.sort()).toEqual([name, late.name].sort());
    expect((await store.claimTeamsToTell()).get(client.id)).toBeUndefined();
  });
});
