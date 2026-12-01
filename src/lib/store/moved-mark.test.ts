import { describe, expect, it } from "vitest";
import { openPgDb, type PgDb } from "./connection";
import { pgliteDriver } from "./driver";
import { runPgMigrations } from "./migrations";
import { makeMovedMark } from "./moved-mark";
import { scanGuard } from "./scan-guard";

function open(): PgDb {
  return openPgDb(() => pgliteDriver(undefined, { pooled: true }), { migrate: runPgMigrations, guard: scanGuard });
}

/* The moved mark's store (AFK-3354): one mark at most, read as none where the
   table isn't there, and what the switch's stop reads before writing it. */
describe("the moved mark", () => {
  it("is none on a store that never moved, and once written names one hub for good", async () => {
    const m = makeMovedMark(open());
    expect(await m.movedMark()).toBeNull();
    const first = await m.writeMovedMark("https://machines.example.test", "Ada Okafor");
    expect(first.mark).toMatchObject({ hub: "https://machines.example.test", by: "Ada Okafor" });
    expect(first.lsn).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/);
    expect(await m.movedMark()).toEqual(first.mark);
    // A second write keeps the first hub.
    expect((await m.writeMovedMark("https://elsewhere.example.test", "Someone")).mark).toEqual(first.mark);
  });

  it("reads as none on a store whose board_moved table isn't there", async () => {
    const db = open();
    await db.exec("DROP TABLE board_moved");
    expect(await makeMovedMark(db).movedMark()).toBeNull();
  });

  it("names the WAL file holding an LSN, and reads an unarchived one as not archived", async () => {
    const m = makeMovedMark(open());
    const file = await m.walFileOf(await m.currentWalLsn());
    expect(file).toMatch(/^[0-9A-F]{24}$/);
    expect(await m.walArchived(file)).toBe(false);
  });

  it("lists the sessions with a turn under way, and no other", async () => {
    const db = open();
    await db.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO sessions (id, altitude, attach_id, title, status, ref) VALUES
        ('a', 'product', 'p', 'starting one', 'starting', NULL),
        ('b', 'product', 'p', 'running one', 'running', 'AFK-1'),
        ('c', 'product', 'p', 'asking one', 'awaiting_permission', NULL),
        ('d', 'product', 'p', 'retrying one', 'retrying', NULL),
        ('e', 'product', 'p', 'compacting one', 'compacting', NULL),
        ('f', 'product', 'p', 'idle one', 'idle', NULL),
        ('g', 'product', 'p', 'ended one', 'ended', NULL);
    `);
    const live = await makeMovedMark(db).sessionsLiveAtStop();
    expect(live.map((s) => s.id).sort()).toEqual(["a", "b", "c", "d", "e"]);
    expect(live.find((s) => s.id === "b")).toEqual({ id: "b", ref: "AFK-1", title: "running one", status: "running" });
  });

  it("finds the link codes unredeemed and running to the time asked, with whose they are", async () => {
    const db = open();
    const now = Date.now();
    const at = (h: number) => new Date(now + h * 3600_000).toISOString();
    await db.exec(`
      INSERT INTO people (id, name, first_seen_at, last_seen_at) VALUES ('ada', 'Ada Okafor', now(), now());
      INSERT INTO person_link_codes (code_hash, person_id, created_at, expires_at) VALUES
        ('long', 'ada', now(), '${at(100)}'),
        ('short', 'ada', now(), '${at(12)}'),
        ('gone', 'ada', now(), '${at(-1)}');
      INSERT INTO person_link_codes (code_hash, person_id, created_at, expires_at, redeemed_at, redeemed_issuer, redeemed_subject)
        VALUES ('spent', 'ada', now(), '${at(150)}', now(), 'https://issuer.example.test', 'sub');
    `);
    const m = makeMovedMark(db);
    expect(await m.linkCodesWaiting(new Date(now + 24 * 3600_000))).toEqual([
      { personId: "ada", personName: "Ada Okafor", expiresAt: at(100) },
    ]);
    expect(await m.linkCodesWaiting(new Date(now + 200 * 3600_000))).toEqual([]);
  });
});
