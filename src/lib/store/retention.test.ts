import { describe, expect, it } from "vitest";
import { openPgDb, type PgDb } from "./connection";
import { pgliteDriver } from "./driver";
import { runPgMigrations } from "./migrations";
import { makeRetention } from "./retention";
import { scanGuard } from "./scan-guard";

function open(): PgDb {
  return openPgDb(() => pgliteDriver(undefined, { pooled: true }), { migrate: runPgMigrations, guard: scanGuard });
}

/* AFK-1063: the record's retention drops session_events a month at a time,
   as whole partitions, and never through a statement the scan guard would
   refuse (ADR 0048). */
describe("session_events' months", () => {
  it("lists each month's partition with its range, and drops one whole", async () => {
    const db = open();
    const r = makeRetention(db);
    await db.exec(
      `CREATE TABLE session_events_202601 PARTITION OF session_events FOR VALUES FROM ('2026-01-01 00:00:00+00') TO ('2026-02-01 00:00:00+00')`,
    );
    await db.prepare("INSERT INTO sessions (id, altitude, attach_id, title) VALUES ('s', 'product', 'p', 't')").run();
    await db.prepare("INSERT INTO session_events (session_id, type, payload, created_at) VALUES ('s', 'x', '{}', '2026-01-15T00:00:00Z')").run();
    await db.prepare("INSERT INTO session_events (session_id, type, payload) VALUES ('s', 'x', '{}')").run();

    const months = await r.listEventMonths();
    const month = `session_events_${new Date().toISOString().slice(0, 7).replace("-", "")}`;
    expect(months.map((m) => m.name)).toContain(month);
    expect(months.map((m) => m.name)).not.toContain("session_events_default");
    expect(months[0]).toEqual({ name: "session_events_202601", from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z" });

    await r.dropEventMonth("session_events_202601");
    expect((await r.listEventMonths()).map((m) => m.name)).not.toContain("session_events_202601");
    // This month's event is untouched.
    expect(await db.prepare("SELECT count(*)::int FROM session_events WHERE session_id = 's'").pluck().get()).toBe(1);
  });

  it("deletes the first prompts Explorations keeps from the month it drops, and no other (AFK-8839)", async () => {
    const db = open();
    const r = makeRetention(db);
    await db.exec(
      `CREATE TABLE session_events_202601 PARTITION OF session_events FOR VALUES FROM ('2026-01-01 00:00:00+00') TO ('2026-02-01 00:00:00+00')`,
    );
    // Two explorations: a product's session with no job.
    await db.prepare("INSERT INTO sessions (id, altitude, attach_id, title) VALUES ('old', 'product', 'p', 't'), ('new', 'product', 'p', 't')").run();
    await db.prepare(`INSERT INTO session_events (session_id, type, payload, created_at) VALUES ('old', 'user_input', '{"text":"Then"}', '2026-01-15T00:00:00Z')`).run();
    await db.prepare(`INSERT INTO session_events (session_id, type, payload) VALUES ('new', 'user_input', '{"text":"Now"}')`).run();
    const kept = () => db.prepare("SELECT session_id, prompt FROM exploration_prompts ORDER BY session_id").all();
    expect(await kept()).toEqual([{ session_id: "new", prompt: "Now" }, { session_id: "old", prompt: "Then" }]);

    await r.dropEventMonth("session_events_202601");
    expect(await kept()).toEqual([{ session_id: "new", prompt: "Now" }]);
  });

  it("refuses anything but a month's name", async () => {
    const r = makeRetention(open());
    await expect(r.dropEventMonth("session_events_default")).rejects.toThrow(/not a month/);
    await expect(r.dropEventMonth("session_events_202601; DROP TABLE todos")).rejects.toThrow(/not a month/);
  });
});

describe("revivable sessions", () => {
  it("are every session but one on a closed todo, and never one with no row", async () => {
    const db = open();
    const r = makeRetention(db);
    await db.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO todos (id, product_id, title) VALUES ('t-open', 'p', 'open');
      INSERT INTO todos (id, product_id, title, state, outcome) VALUES ('t-closed', 'p', 'closed', 'closed', 'done');
      INSERT INTO sessions (id, altitude, attach_id, title) VALUES
        ('open-do', 'todo', 't-open', 'a'), ('closed-do', 'todo', 't-closed', 'b'), ('exploration', 'product', 'p', 'c');
    `);
    expect([...(await r.revivableSessions(["open-do", "closed-do", "exploration", "gone"]))].sort()).toEqual(["exploration", "open-do"]);
  });
});

describe("sessions to carry to the hub (AFK-2539)", () => {
  it("are revivable, with a CLI conversation, not mid-turn, and active since the cutoff", async () => {
    const db = open();
    const r = makeRetention(db);
    await db.exec(`
      INSERT INTO products (id, name, slug) VALUES ('p', 'P', 'p');
      INSERT INTO todos (id, product_id, title) VALUES ('t-open', 'p', 'open');
      INSERT INTO todos (id, product_id, title, state, outcome) VALUES ('t-closed', 'p', 'closed', 'closed', 'done');
      INSERT INTO sessions (id, altitude, attach_id, title, status, cli_session_id) VALUES
        ('resting-do', 'todo', 't-open', 'a', 'ended', 'cli-1'),
        ('idle-role', 'product', 'p', 'b', 'idle', 'cli-2'),
        ('closed-do', 'todo', 't-closed', 'c', 'ended', 'cli-3'),
        ('mid-turn', 'product', 'p', 'd', 'running', 'cli-4'),
        ('no-cli', 'product', 'p', 'e', 'ended', NULL),
        ('stale', 'product', 'p', 'f', 'ended', 'cli-6'),
        ('quiet', 'product', 'p', 'g', 'ended', 'cli-7');
      INSERT INTO session_events (session_id, type, payload) VALUES
        ('resting-do', 'x', '{}'), ('idle-role', 'x', '{}'), ('closed-do', 'x', '{}'), ('mid-turn', 'x', '{}'), ('no-cli', 'x', '{}');
      INSERT INTO session_events (session_id, type, payload, created_at) VALUES ('stale', 'x', '{}', '2026-01-15T00:00:00Z');
    `);
    const since = new Date(Date.now() - 30 * 24 * 3600_000);
    expect(await r.sessionsToCarry(since)).toEqual([
      { sessionId: "idle-role", cliSessionId: "cli-2" },
      { sessionId: "resting-do", cliSessionId: "cli-1" },
    ]);
    expect(await r.sessionsToCarry(since, ["resting-do", "closed-do"])).toEqual([{ sessionId: "resting-do", cliSessionId: "cli-1" }]);    // AFK-4950: the transcripts the hub keeps are the same set, however long ago each was active,
    // less the idle session, whose live runner puts its transcript on the hub only at its end (AFK-10889).
    expect(await r.keptTranscripts()).toEqual([
      { sessionId: "quiet", cliSessionId: "cli-7" },
      { sessionId: "resting-do", cliSessionId: "cli-1" },
      { sessionId: "stale", cliSessionId: "cli-6" },
    ]);
  });
});

/* The M5's real board names no CA (AFK-1063): its afk-pg and OpenBao stay
   plain until their own todo changes them, so nothing here may make its
   clients refuse a plain connection. */
describe("TLS to the store and OpenBao", () => {
  it("stays plain on the M5's environment, and verifies against the CA a hub names", async () => {
    const { pgTls } = await import("./driver");
    const { gatewayWriterAddr } = await import("../gateway/writer");
    const m5 = {
      HARNESS_DB: "postgres://afk@127.0.0.1:5442/afk?search_path=afk",
      AFK_PG_PASSWORD_FILE: "/Users/someone/.afk/secrets/afk-pg-password",
      AFK_OPENBAO: "1",
    };
    expect(pgTls(m5)).toBeUndefined();
    expect(gatewayWriterAddr(m5)).toBeNull();
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const dir = mkdtempSync(`${(await import("node:os")).tmpdir()}/ca-`);
    writeFileSync(`${dir}/ca.crt`, "-----BEGIN CERTIFICATE-----\n");
    expect(pgTls({ ...m5, AFK_PG_CA_FILE: `${dir}/ca.crt` })).toEqual({ ca: "-----BEGIN CERTIFICATE-----\n", rejectUnauthorized: true });
  });
});

/* Tiers share afk-pg's primary with the real board, and role afk_tier is
   bounded at 24 connections (AFK-3290), so a store on database afk_tier
   takes a smaller pool than the board's unless AFK_PG_POOL names one. */
describe("the store's default pool", () => {
  it("is ten on the board's database and three on the tiers'", async () => {
    const { defaultPool } = await import("./driver");
    expect(defaultPool("postgres://afk@127.0.0.1:5442/afk?search_path=afk")).toBe(10);
    expect(defaultPool("postgres://afk_tier@127.0.0.1:5442/afk_tier?search_path=tier_2351")).toBe(3);
    expect(defaultPool("postgres://afk_tier@127.0.0.1:5442/afk_tier_copy?search_path=tier_2351")).toBe(10);
  });
});
