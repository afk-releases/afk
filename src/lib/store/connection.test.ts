import postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import { log } from "../log";
import {
  CACHE_MS,
  cancelledLine,
  countStatements,
  jsonWithoutNul,
  NOTIFIES,
  numbered,
  openPgDb,
  prepareQuietly,
  prepareScanning,
  type PgDb,
} from "./connection";
import { makeIdentity } from "./identity";
import { makeSessions } from "./sessions";
import { pgliteDriver, postgresDriver, staleLine, stalePlan, unstale } from "./driver";
import { runPgMigrations } from "./migrations";
import { scanGuard } from "./scan-guard";

function open(): PgDb {
  return openPgDb(() => pgliteDriver(undefined, { pooled: true }), { migrate: runPgMigrations, guard: scanGuard });
}

/** Count this store's NOTIFYs. A notification arrives after its commit. */
async function listen(db: PgDb): Promise<{ count: () => number }> {
  await db.ready;
  const d = await db.driver;
  let n = 0;
  await d.listen(d.channel, () => n++);
  return { count: () => n };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

describe("cancelledLine (AFK-8041)", () => {
  it("names a cancelled statement by its SQL, whitespace folded and cut, and nothing else", () => {
    const timeout = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
    expect(cancelledLine("SELECT *\n    FROM session_events\n   WHERE type = $1", timeout)).toBe(
      "Postgres cancelled a statement (canceling statement due to statement timeout): SELECT * FROM session_events WHERE type = $1",
    );
    const long = cancelledLine(`SELECT ${"x, ".repeat(400)}1`, timeout)!;
    expect(long.endsWith("…")).toBe(true);
    expect(long.length).toBeLessThan(600);
    expect(cancelledLine("SELECT 1", Object.assign(new Error("duplicate key"), { code: "23505" }))).toBeNull();
    expect(cancelledLine("SELECT 1", new Error("socket closed"))).toBeNull();
  });
});

describe("numbered", () => {
  it("numbers ? and @name, and leaves quoted text and comments alone", () => {
    expect(numbered("SELECT ? , '?', \"a?\" -- ?\n, ?").text).toBe("SELECT $1 , '?', \"a?\" -- ?\n, $2");
    const named = numbered("WHERE a = @a AND b = @b OR a2 = @a AND x = 'me@host'");
    expect(named.text).toBe("WHERE a = $1 AND b = $2 OR a2 = $1 AND x = 'me@host'");
    expect(named.names).toEqual(["a", "b"]);
  });
});

describe("the Postgres connection", () => {
  it("binds positional and named parameters as better-sqlite3 did", async () => {
    const db = open();
    await db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run("a", "1");
    await db.prepare("INSERT INTO settings (key, value) VALUES (@k, @v)").run({ k: "b", v: "2" });
    expect(await db.prepare("SELECT value FROM settings WHERE key = ?").pluck().get("b")).toBe("2");
    expect(await db.prepare("SELECT key FROM settings ORDER BY key").pluck().all()).toEqual(["a", "b"]);
    expect((await db.prepare("DELETE FROM settings").run()).changes).toBe(2);
  });

  it("runs every statement inside a transaction on its connection, other modules' included", async () => {
    const db = open();
    const write = (key: string) => db.prepare("INSERT INTO settings (key, value) VALUES (?, 'x')").run(key);
    const tx = db.transaction(async () => {
      await write("in");
      throw new Error("roll back");
    });
    await expect(tx()).rejects.toThrow("roll back");
    expect(await db.prepare("SELECT count(*) AS n FROM settings").pluck().get()).toBe(0);
  });

  it("keeps two transactions apart, as SQLite's synchronous ones were", async () => {
    const db = open();
    await db.prepare("INSERT INTO ref_counters (prefix, next) VALUES ('X', 0)").run();
    const bump = db.transaction(async () => {
      const n = (await db.prepare("SELECT next FROM ref_counters WHERE prefix = 'X'").pluck().get()) as number;
      await settle();
      await db.prepare("UPDATE ref_counters SET next = ? WHERE prefix = 'X'").run(n + 1);
    });
    await Promise.all([bump(), bump(), bump()]);
    expect(await db.prepare("SELECT next FROM ref_counters WHERE prefix = 'X'").pluck().get()).toBe(3);
  });

  it("gives back times, counts and bytes in the shapes SQLite did", async () => {
    const db = open();
    await db.prepare("INSERT INTO sessions (id, altitude, attach_id, title) VALUES ('s', 'product', 'p', 't')").run();
    const row = (await db
      .prepare("SELECT created_at, count(*) OVER () AS n FROM sessions WHERE id = ?")
      .get("s")) as { created_at: string; n: number };
    expect(row.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(row.n).toBe(1);
    // A time read back finds its row again: the column holds milliseconds.
    expect(await db.prepare("SELECT id FROM sessions WHERE created_at = ?").pluck().get(row.created_at)).toBe("s");
    await db
      .prepare("INSERT INTO session_attachments (id, session_id, name, media_type, size, bytes) VALUES ('a', 's', 'n', 'x', 3, ?)")
      .run(Buffer.from([1, 2, 3]));
    const bytes = (await db.prepare("SELECT bytes FROM session_attachments").pluck().get()) as Buffer;
    expect(Buffer.isBuffer(bytes) && [...bytes]).toEqual([1, 2, 3]);
  });

  it("names the tables written in its NOTIFY, and a store hearing another's bumps them (AFK-729)", async () => {
    const db = open();
    await db.ready;
    const d = await db.driver;
    const payloads: string[] = [];
    await d.listen(d.channel, (payload) => payloads.push(payload));
    await db.prepare("INSERT INTO settings (key, value) VALUES ('named', '1')").run();
    await db.transaction(async () => {
      await db.prepare("INSERT INTO settings (key, value) VALUES ('named2', '1')").run();
      await db.prepare("INSERT INTO clients (id, name) VALUES ('c-named', 'Named')").run();
    })();
    await settle();
    expect(payloads.map((p) => JSON.parse(p).tables)).toEqual([["settings"], ["settings", "clients"]]);

    // Its own NOTIFY coming back bumps nothing more: it bumped as it wrote.
    const before = db.generations.of("settings");
    db.heard(payloads[0]);
    expect(db.generations.of("settings")).toBe(before);
    // Another process's names its tables, and those move.
    db.heard(JSON.stringify({ from: "another server", tables: ["todos"] }));
    expect(db.generations.of("todos")).toBe(1);
    expect(db.generations.of("settings")).toBe(before);
    // A payload it cannot read, or none, moves everything.
    const everything = db.generations.of("*");
    db.heard("");
    db.heard("not json");
    expect(db.generations.of("*")).toBe(everything + 2);
  });

  it("NOTIFYs a write once it is committed, and never a rolled-back or quiet one", async () => {
    const db = open();
    const heard = await listen(db);
    await db.prepare("INSERT INTO settings (key, value) VALUES ('a', '1')").run();
    await settle();
    expect(heard.count()).toBe(1);

    await db.prepare("SELECT * FROM settings").all();
    await prepareQuietly(db, "UPDATE settings SET value = '2'").run();
    await settle();
    expect(heard.count()).toBe(1);

    await expect(
      db.transaction(async () => {
        await db.prepare("INSERT INTO settings (key, value) VALUES ('b', '1')").run();
        throw new Error("no");
      })(),
    ).rejects.toThrow();
    await settle();
    expect(heard.count()).toBe(1);

    await db.transaction(async () => {
      await db.prepare("INSERT INTO settings (key, value) VALUES ('c', '1')").run();
      await db.prepare("INSERT INTO settings (key, value) VALUES ('d', '1')").run();
    })();
    await settle();
    expect(heard.count()).toBe(2);

    // A transaction whose writes changed nothing has nothing to nudge.
    await db.transaction(async () => {
      await db.prepare("UPDATE settings SET value = '3' WHERE key = 'nobody'").run();
    })();
    await settle();
    expect(heard.count()).toBe(2);
  });

  it("sends a write's NOTIFY in its own statement where it selects NOTIFIES, and no second one (AFK-3417)", async () => {
    const sent: string[] = [];
    let changes = 0;
    const db = openPgDb(
      async () => {
        const d = await pgliteDriver(undefined, { pooled: true });
        return { ...d, query: (text, params) => (sent.push(text), d.query(text, params)) };
      },
      { migrate: runPgMigrations, onChange: () => changes++ },
    );
    const d = await db.driver;
    await db.ready;
    const payloads: string[] = [];
    await d.listen(d.channel, (payload) => payloads.push(payload));
    const write = `WITH stored AS (INSERT INTO settings (key, value) VALUES (@key, '1') ON CONFLICT DO NOTHING RETURNING key)
                   SELECT key, ${NOTIFIES} AS notified FROM stored`;
    sent.length = 0;
    expect(await db.prepare(write).get({ key: "a" })).toMatchObject({ key: "a" });
    await settle();
    expect(payloads.map((p) => JSON.parse(p).tables)).toEqual([["settings"]]);
    expect(sent.filter((t) => t.includes("pg_notify"))).toHaveLength(1);
    expect(changes).toBe(1);

    // A write that stored nothing sends nothing.
    await db.prepare(write).get({ key: "a" });
    // Nor does a quiet one.
    await prepareQuietly(db, write).get({ key: "q" });
    await settle();
    expect(payloads).toHaveLength(1);

    // In a transaction it waits for the commit, which nudges once for everything written.
    await db.transaction(async () => {
      await db.prepare(write).get({ key: "b" });
      await db.prepare("INSERT INTO clients (id, name) VALUES ('c-notified', 'Notified')").run();
    })();
    await settle();
    expect(payloads.map((p) => JSON.parse(p).tables)).toEqual([["settings"], ["settings", "clients"]]);
  });

  it("says a write has changed something by the time it returns, once committed, where its NOTIFY comes later (AFK-723)", async () => {
    let changes = 0;
    const db = openPgDb(() => pgliteDriver(undefined, { pooled: true }), { migrate: runPgMigrations, onChange: () => changes++ });
    await db.prepare("INSERT INTO settings (key, value) VALUES ('a', '1')").run();
    expect(changes).toBe(1);

    await db.prepare("SELECT * FROM settings").all();
    await prepareQuietly(db, "UPDATE settings SET value = '2'").run();
    expect(changes).toBe(1);

    await expect(
      db.transaction(async () => {
        await db.prepare("INSERT INTO settings (key, value) VALUES ('b', '1')").run();
        throw new Error("no");
      })(),
    ).rejects.toThrow();
    expect(changes).toBe(1);

    await db.transaction(async () => {
      await db.prepare("INSERT INTO settings (key, value) VALUES ('c', '1')").run();
      await db.transaction(async () => {
        await db.prepare("INSERT INTO settings (key, value) VALUES ('d', '1')").run();
      })();
      // Not yet: nothing outside the transaction can read it.
      expect(changes).toBe(1);
    })();
    expect(changes).toBe(2);
  });
});

describe("the scan guard (ADR 0048)", () => {
  it("lets a statement through that seeks session_events by an index", async () => {
    const db = open();
    await db.prepare("SELECT * FROM session_events WHERE session_id = ? AND seq > ? ORDER BY seq").all("s", 0);
    await db.prepare("SELECT count(*) FROM session_events WHERE type = 'rest' AND created_at > ?").get(
      "2026-01-01T00:00:00.000Z",
    );
    await db.prepare("DELETE FROM session_events WHERE seq IN (1, 2) AND (type || '') = 'sdk'").run();
  });

  it("refuses one that walks it, the sdk seek included", async () => {
    const db = open();
    await expect(db.prepare("SELECT * FROM session_events WHERE payload->>'a' = ?").all("x")).rejects.toThrow(
      /scans session_events \(Seq Scan/,
    );
    await expect(db.prepare("SELECT * FROM session_events WHERE type = 'sdk' AND seq IN (1, 2)").all()).rejects.toThrow(
      /seeking type = 'sdk'/,
    );
  });

  it("lets a scan of partitions analyzed empty through, and holds one that has rows (AFK-718)", async () => {
    const db = open();
    const walk = "SELECT count(*) FROM session_events WHERE payload->>'a' = ?";
    // Never analyzed: the plan is all there is to go on.
    await expect(db.prepare(walk).all("x")).rejects.toThrow(/scans session_events/);
    // Analyzed and empty: scanning it costs nothing, whatever the plan.
    await db.exec("ANALYZE session_events");
    expect(await db.prepare(`${walk} -- analyzed empty`).all("x")).toEqual([{ count: 0 }]);
    await db.prepare("INSERT INTO sessions (id, altitude, attach_id, title) VALUES ('s', 'product', 'p', 't')").run();
    await db.prepare("INSERT INTO session_events (session_id, type, payload) VALUES ('s', 'x', '{}')").run();
    await db.exec("ANALYZE session_events");
    await expect(db.prepare(`${walk} -- with a row`).all("x")).rejects.toThrow(/scans session_events/);
  });

  it("lets prepareScanning past it, by name", async () => {
    const db = open();
    expect(await prepareScanning(db, "SELECT * FROM session_events WHERE payload->>'a' = ?").all("x")).toEqual([]);
  });
});

describe("session_events", () => {
  it("is cut into this month's partition and those after it", async () => {
    const db = open();
    const parts = (await db
      .prepare(
        `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
          WHERE i.inhparent = 'session_events'::regclass ORDER BY 1`,
      )
      .pluck()
      .all()) as string[];
    const month = new Date().toISOString().slice(0, 7).replace("-", "");
    expect(parts).toContain(`session_events_${month}`);
    expect(parts).toContain("session_events_default");
    await db.prepare("INSERT INTO sessions (id, altitude, attach_id, title) VALUES ('s', 'product', 'p', 't')").run();
    await db.prepare("INSERT INTO session_events (session_id, type, payload) VALUES ('s', 'x', '{}')").run();
    expect(
      await db.prepare(`SELECT count(*) FROM session_events_${month}`).pluck().get(),
    ).toBe(1);
  });
});

/* AFK-653. On SQLite a lookup was a function call; on Postgres each is a round
   trip, and the real board's loops of them swamped the pool. The hot ones are
   remembered until a write to a table they read, which is only right if no
   write can slip past the invalidation. */
describe("the store's read cache", () => {
  async function setting(db: PgDb, reads: { n: number }) {
    return db.cached(["settings"], "k", async () => {
      reads.n++;
      return (await db.prepare("SELECT value FROM settings WHERE key = 'k'").pluck().get()) as string | undefined;
    });
  }

  it("serves a read again until a write to a table it read", async () => {
    const db = open();
    const reads = { n: 0 };
    await db.prepare("INSERT INTO settings (key, value) VALUES ('k', 'one')").run();
    expect(await setting(db, reads)).toBe("one");
    expect(await setting(db, reads)).toBe("one");
    expect(reads.n).toBe(1);
    await db.prepare("INSERT INTO clients (id, name) VALUES ('c2', 'Other')").run();
    expect(await setting(db, reads)).toBe("one");
    expect(reads.n).toBe(1);
    await db.prepare("UPDATE settings SET value = 'two' WHERE key = 'k'").run();
    expect(await setting(db, reads)).toBe("two");
    expect(reads.n).toBe(2);
  });

  it("drops what it holds once a transaction that wrote the table commits, and reads afresh inside one", async () => {
    const db = open();
    const reads = { n: 0 };
    await db.prepare("INSERT INTO settings (key, value) VALUES ('k', 'one')").run();
    await setting(db, reads);
    await db.transaction(async () => {
      await db.prepare("UPDATE settings SET value = 'two' WHERE key = 'k'").run();
      expect(await setting(db, reads)).toBe("two");
    })();
    expect(await setting(db, reads)).toBe("two");
  });

  it("forgets what a DELETE reaches through its cascades, and only that (AFK-718)", async () => {
    const db = open();
    const reads = { n: 0 };
    const todo = { n: 0 };
    const readTodo = () =>
      db.cached(["todos"], "todo", async () => {
        todo.n++;
        return (await db.prepare("SELECT count(*) FROM todos").pluck().get()) as number;
      });
    await db.prepare("INSERT INTO settings (key, value) VALUES ('k', 'one')").run();
    await db.prepare("INSERT INTO sessions (id, altitude, attach_id, title) VALUES ('s', 'product', 'p', 't')").run();
    await db.prepare("INSERT INTO session_events (session_id, type, payload) VALUES ('s', 'x', '{}')").run();
    await db.prepare("INSERT INTO runner_calls (session_id, call_id, result) VALUES ('s', 'c', 'r')").run();
    await setting(db, reads);
    await readTodo();
    // The hot deletes: neither reaches a product or a todo.
    await db.prepare("DELETE FROM session_events WHERE session_id = 's' AND seq > 0").run();
    await db.prepare("DELETE FROM runner_calls WHERE session_id = 's'").run();
    await setting(db, reads);
    await readTodo();
    expect([reads.n, todo.n]).toEqual([1, 1]);
    // A product's delete cascades to its todos, though its text names none.
    await db.prepare("INSERT INTO products (id, name, slug) VALUES ('p1', 'P', 'p')").run();
    await readTodo();
    expect(todo.n).toBe(1);
    await db.prepare("DELETE FROM products WHERE id = 'p1'").run();
    await readTodo();
    expect(todo.n).toBe(2);
    await setting(db, reads);
    expect(reads.n).toBe(1);
  });

  it("shares one read among misses that arrive while it is on its way (AFK-718)", async () => {
    const db = open();
    const reads = { n: 0 };
    await db.prepare("INSERT INTO settings (key, value) VALUES ('k', 'one')").run();
    const got = await Promise.all(Array.from({ length: 50 }, () => setting(db, reads)));
    expect(new Set(got)).toEqual(new Set(["one"]));
    expect(reads.n).toBe(1);
  });

  it("does not hand a miss after a write the read that began before it", async () => {
    const db = open();
    const reads = { n: 0 };
    await db.prepare("INSERT INTO settings (key, value) VALUES ('k', 'one')").run();
    const before = setting(db, reads);
    await db.prepare("UPDATE settings SET value = 'two' WHERE key = 'k'").run();
    const after = setting(db, reads);
    expect(await after).toBe("two");
    await before;
    expect(reads.n).toBe(2);
  });

  it("lets a read go once CACHE_MS has passed, though its key never comes back (AFK-15042)", async () => {
    const db = open();
    await db.ready;
    const now = vi.spyOn(Date, "now");
    try {
      let t = Date.parse("2026-12-24T10:00:00Z");
      now.mockImplementation(() => t);
      // A minute's key, as `pools:weeks:<since>` takes, read once a minute for an hour.
      for (let m = 0; m < 60; m++) {
        await db.cached(["settings"], `pools:weeks:${m}`, async () => ({ rows: [m] }));
        await db.cached(["settings"], "hot", async () => ({ rows: [] }));
        t += 60_000;
      }
      // The hot key, set again each minute, never stands in front of the minutes past.
      expect(db.cachedHeld()).toBe(2);
      t += CACHE_MS;
      await db.cached(["settings"], "after", async () => 1);
      expect(db.cachedHeld()).toBe(1);
    } finally {
      now.mockRestore();
    }
  });

  it("sets a key read again at the back, so a fresh one never holds the expired behind it (AFK-15042)", async () => {
    const db = open();
    await db.ready;
    await db.prepare("INSERT INTO settings (key, value) VALUES ('k', 'one')").run();
    const now = vi.spyOn(Date, "now");
    try {
      let t = Date.parse("2026-12-24T10:00:00Z");
      now.mockImplementation(() => t);
      await db.cached(["settings"], "hot", async () => 1);
      await db.cached(["clients"], "gone", async () => 2);
      t += CACHE_MS - 100;
      // A write makes the hot key's next read a miss, which sets it again while "gone" stands behind it.
      await db.prepare("UPDATE settings SET value = 'two' WHERE key = 'k'").run();
      await db.cached(["settings"], "hot", async () => 3);
      t += 200;
      await db.cached(["clients"], "new", async () => 4);
      expect(db.cachedHeld()).toBe(2);
    } finally {
      now.mockRestore();
    }
  });

  it("hands each caller its own copy", async () => {
    const db = open();
    const read = () => db.cached(["settings"], "obj", async () => ({ list: [1] }));
    (await read()).list.push(2);
    expect(await read()).toEqual({ list: [1] });
  });

  it("names the tables a write touches, a DELETE's cascades read from the schema (AFK-1091)", async () => {
    const db = open();
    await db.ready;
    const tablesWritten = (text: string) => db.tablesWritten(text);
    // A todo's triggers write its history and its journeys' counts (AFK-8570).
    expect(tablesWritten("UPDATE todos SET body = ? WHERE id = ?")).toEqual(["todos", "todo_history", "journeys"]);
    expect(
      tablesWritten("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value"),
    ).toEqual(["settings"]);
    expect(tablesWritten("DELETE FROM runner_calls WHERE created_at < ?")).toEqual(["runner_calls"]);
    expect(new Set(tablesWritten("WITH x AS (SELECT 1) DELETE FROM todos") as string[])).toEqual(
      new Set(["todos", "assets", "click_op_runs", "click_op_presses", "deferred_questions", "documents", "document_edits", "document_versions", "demo_slides", "policy_amendments", "spend", "spend_shares", "todo_needs", "todo_history", "ask_outputs", "ask_sent_back_outputs", "designs", "design_shares", "design_versions", "design_stills", "design_pdfs", "design_version_files", "artefact_shares", "artefact_diagrams", "artefact_reviews", "artefact_publishes", "artefact_page_reads", "reach_grants", "incident_checks", "stale_asks", "upkeep_scores", "do_claims", "do_messages", "readiness_deferrals", "verifications", "verify_asks", "proposals", "proposal_versions", "proposal_messages", "place_nexts", "issue_replies", "journeys"]),
    );
    expect(tablesWritten("WITH gone AS (DELETE FROM x RETURNING id) SELECT 1 FROM gone")).toEqual(["x"]);
    expect(tablesWritten("DELETE $1")).toBe("all");
  });

  it("follows a cascading foreign key a migration adds, with no second edit (AFK-1091)", async () => {
    const db = openPgDb(() => pgliteDriver(undefined, { pooled: true }), {
      migrate: async (d) => {
        await runPgMigrations(d);
        await d.exec("CREATE TABLE todo_notes (todo_id TEXT REFERENCES todos(id) ON DELETE CASCADE)");
      },
    });
    await db.ready;
    expect(db.tablesWritten("DELETE FROM todos WHERE id = ?")).toContain("todo_notes");
  });

  it("bumps everything on a DELETE where the schema's reach cannot be read (AFK-1091)", async () => {
    const db = openPgDb(
      async () => {
        const d = await pgliteDriver(undefined, { pooled: true });
        const query = d.query.bind(d);
        d.query = (text, params) => (text.includes("pg_constraint") ? Promise.reject(new Error("no")) : query(text, params));
        return d;
      },
      { migrate: runPgMigrations },
    );
    await db.ready;
    expect(db.tablesWritten("DELETE FROM runner_calls")).toBe("all");
    expect(db.tablesWritten("UPDATE todos SET body = ?")).toEqual(["todos", "todo_history", "journeys"]);
  });

  /* AFK-8570: a read of a table a trigger keeps, such as exploration_standings, moves with the write that fires it. */
  it("follows a trigger a migration adds, through what its function writes, with no second edit", async () => {
    const db = openPgDb(() => pgliteDriver(undefined, { pooled: true }), {
      migrate: async (d) => {
        await runPgMigrations(d);
        await d.exec(`CREATE TABLE note_counts (n int);
          CREATE FUNCTION notes_counted() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF TG_OP = 'DELETE' THEN RETURN NULL; END IF; -- DELETE in its words names no table
            UPDATE note_counts SET n = n + 1;
            RETURN NULL;
          END $$;
          CREATE TRIGGER notes_counted AFTER INSERT ON clients FOR EACH ROW EXECUTE FUNCTION notes_counted();
          CREATE TABLE note_log (n int);
          CREATE FUNCTION note_logged(n int) RETURNS void LANGUAGE sql AS $$ INSERT INTO note_log VALUES (n) $$;
          CREATE FUNCTION notes_logged() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN PERFORM note_logged(1); RETURN NULL; END $$;
          CREATE TRIGGER notes_logged AFTER INSERT ON products FOR EACH ROW EXECUTE FUNCTION notes_logged();`);
      },
    });
    await db.ready;
    expect(db.tablesWritten("INSERT INTO clients (id, name) VALUES (?, ?)")).toEqual(["clients", "note_counts"]);
    // Through a function its trigger's function calls, as todo_history_log is called.
    expect(db.tablesWritten("INSERT INTO products (id) VALUES (?)")).toContain("note_log");
    expect(db.tablesWritten("INSERT INTO todo_needs (todo_id, needs_id) VALUES (?, ?)")).toContain("todo_history");
    expect(db.tablesWritten("INSERT INTO session_events (session_id, type, payload) VALUES (?, ?, ?)")).toContain("exploration_standings");
  });

  it("bumps everything on a write where the schema's trigger reach cannot be read (AFK-8570)", async () => {
    const db = openPgDb(
      async () => {
        const d = await pgliteDriver(undefined, { pooled: true });
        const query = d.query.bind(d);
        d.query = (text, params) => (text.includes("pg_trigger") ? Promise.reject(new Error("no")) : query(text, params));
        return d;
      },
      { migrate: runPgMigrations },
    );
    await db.ready;
    expect(db.tablesWritten("UPDATE products SET name = ?")).toBe("all");
    expect(db.tablesWritten("SELECT 1")).toEqual([]);
  });
});

describe("jsonWithoutNul", () => {
  it("makes a NUL in a string U+FFFD and leaves text without one byte for byte", () => {
    const plain = '{"a": 1,  "b":"x"}';
    expect(jsonWithoutNul(plain)).toBe(plain);
    expect(JSON.parse(jsonWithoutNul(JSON.stringify({ t: "a" + String.fromCharCode(0) + "b" }))).t).toBe("a" + String.fromCharCode(0xfffd) + "b");
    // An escaped backslash before u0000 is text, not a NUL.
    const literal = JSON.stringify({ t: "BACKSLASHu0000".replace("BACKSLASH", String.fromCharCode(92)) });
    expect(JSON.parse(jsonWithoutNul(literal)).t).toBe(String.fromCharCode(92) + "u0000");
  });
});

describe("countStatements", () => {
  it("counts what one call sends, a transaction's framing included and its NOTIFY, sent after the commit, not", async () => {
    const db = open();
    await db.ready;
    const write = db.transaction(async () => {
      await db.prepare("INSERT INTO settings (key, value) VALUES ('a', '1')").run();
      await db.prepare("SELECT value FROM settings WHERE key = 'a'").get();
    });
    const { value, count, statements } = await countStatements(async () => {
      await write();
      return await db.prepare("SELECT count(*) FROM settings").pluck().get();
    });
    expect(value).toBe(1);
    expect(count).toBe(6);
    expect(statements).toEqual([
      "BEGIN",
      "SELECT pg_advisory_xact_lock($1)",
      "INSERT INTO settings (key, value) VALUES ('a', '1')",
      "SELECT value FROM settings WHERE key = 'a'",
      "COMMIT",
      "SELECT count(*) FROM settings",
    ]);
    // Outside a counted call, nothing is kept.
    await db.prepare("SELECT 1").get();
    expect(count).toBe(6);
  });

  it("starts each call with the read cache cold, and hits it within the call", async () => {
    const db = open();
    let reads = 0;
    const read = () => db.cached(["settings"], "k", async () => {
      reads++;
      return await db.prepare("SELECT 1").get();
    });
    await read();
    await read();
    expect(reads).toBe(1);
    const first = await countStatements(async () => {
      await read();
      await read();
    });
    expect(first.count).toBe(1);
    expect((await countStatements(read)).count).toBe(1);
    expect(reads).toBe(3);
  });

  it("keeps two counted calls apart while they run together", async () => {
    const db = open();
    await db.ready;
    const one = () => countStatements(async () => {
      await settle();
      await db.prepare("SELECT 1").get();
    });
    const two = () => countStatements(async () => {
      await db.prepare("SELECT 1").get();
      await db.prepare("SELECT 2").get();
    });
    const [a, b] = await Promise.all([one(), two()]);
    expect([a.count, b.count]).toEqual([1, 2]);
  });

  // AFK-3341: which statement waited for another's answer, by the order they started and answered in.
  it("marks each statement's start and end, so reads sent at once overlap and reads in turn don't", async () => {
    const db = open();
    await db.ready;
    const { spans } = await countStatements(async () => {
      await Promise.all([db.prepare("SELECT 1").get(), db.prepare("SELECT 2").get()]);
      await db.prepare("SELECT 3").get();
    });
    expect(spans.map((s) => s.text)).toEqual(["SELECT 1", "SELECT 2", "SELECT 3"]);
    const [one, two, three] = spans;
    expect(two.start).toBeLessThan(one.end);
    expect(three.start).toBeGreaterThan(Math.max(one.end, two.end));
  });

  it("with `turns`, has a read that awaits many steps before its statement start before the other's answer", async () => {
    const db = open();
    await db.ready;
    // As many steps as a PGlite answer takes in microtasks, and more.
    const later = async () => {
      for (let i = 0; i < 20_000; i++) await Promise.resolve();
      return db.prepare("SELECT 2").get();
    };
    const sideBySide = (turns: boolean) =>
      countStatements(
        async () => {
          await Promise.all([db.prepare("SELECT 1").get(), later()]);
        },
        { turns },
      );
    const without = (await sideBySide(false)).spans;
    expect(without[1].start).toBeGreaterThan(without[0].end);
    const turned = (await sideBySide(true)).spans;
    expect(turned[1].start).toBeLessThan(turned[0].end);
  });

  it("keeps the spans as they stood when the call returned", async () => {
    const db = open();
    await db.ready;
    let left!: Promise<unknown>;
    const { spans, statements } = await countStatements(async () => {
      left = (async () => {
        await settle();
        await db.prepare("SELECT 2").get();
      })();
      await db.prepare("SELECT 1").get();
    });
    await left;
    expect(spans.map((s) => s.text)).toEqual(["SELECT 1"]);
    expect(statements).toEqual(["SELECT 1", "SELECT 2"]);
  });
});

/* AFK-718. The writes that scaled with streaming rather than with change. */
describe("writes that change nothing anyone reads", () => {
  it("does not NOTIFY, or evict, for a write that changed no rows", async () => {
    const db = open();
    const heard = await listen(db);
    const reads = { n: 0 };
    const read = () =>
      db.cached(["settings"], "k", async () => {
        reads.n++;
        return 1;
      });
    await db.prepare("INSERT INTO settings (key, value) VALUES ('k', 'one')").run();
    await settle();
    const base = heard.count();
    await read();
    await db.prepare("INSERT INTO settings (key, value) VALUES ('k', 'two') ON CONFLICT DO NOTHING").run();
    await db.prepare("UPDATE settings SET value = 'x' WHERE key = 'nobody'").run();
    await db.prepare("DELETE FROM settings WHERE key = 'nobody'").run();
    await db.transaction(async () => {
      await db.prepare("UPDATE settings SET value = 'x' WHERE key = 'nobody'").run();
    })();
    await settle();
    await read();
    expect(heard.count()).toBe(base);
    expect(reads.n).toBe(1);
    await db.prepare("UPDATE settings SET value = 'x' WHERE key = 'k'").run();
    await settle();
    expect(heard.count()).toBe(base + 1);
  });

  it("leaves a cached session standing, and says nothing, for the runner's bookkeeping", async () => {
    const db = open();
    const sessions = makeSessions(db, makeIdentity(db));
    await db.prepare("INSERT INTO sessions (id, altitude, attach_id, title) VALUES ('s', 'product', 'p', 'before')").run();
    const heard = await listen(db);
    expect((await sessions.getSession("s"))?.title).toBe("before");
    // Behind the cache's back, so only an eviction would show it.
    await (await db.driver).query("UPDATE sessions SET title = 'after' WHERE id = 's'", []);
    await sessions.setSessionRunner("s", "hash");
    await sessions.noteRunnerHello("s", 1, 2);
    await sessions.setRunnerSeq("s", 7);
    await sessions.saveRunnerCall("s", "call", "result");
    await settle();
    expect((await sessions.getSession("s"))?.title).toBe("before");
    expect(heard.count()).toBe(0);
    expect((await sessions.runnerOf("s"))?.seq).toBe(7);
    expect(await sessions.runnerCallResult("s", "call")).toBe("result");
  });

  it("prunes runner calls a day old, and only those", async () => {
    const db = open();
    const sessions = makeSessions(db, makeIdentity(db));
    await sessions.saveRunnerCall("s", "new", "r");
    await db
      .prepare("INSERT INTO runner_calls (session_id, call_id, result, created_at) VALUES ('s', 'old', 'r', now() - interval '25 hours')")
      .run();
    expect(await sessions.pruneRunnerCalls()).toBe(1);
    expect(await sessions.runnerCallResult("s", "new")).toBe("r");
  });
});

describe("transactions and the pool", () => {
  it("queues outer transactions before they take a connection, so a plain read is never behind them", async () => {
    const db = open();
    // The migrations' own transactions first: a step built outside one
    // splits them in two (AFK-726), and they are not what this counts.
    await db.ready;
    const d = await db.driver;
    let begun = 0;
    const begin = d.begin.bind(d);
    d.begin = (fn) => {
      begun++;
      return begin(fn);
    };
    let open1!: () => void;
    const holding = new Promise<void>((r) => (open1 = r));
    const first = db.transaction(async () => {
      await holding;
    })();
    const rest = Array.from({ length: 5 }, () => db.transaction(async () => {})());
    await settle();
    // One holds a connection; the other five wait in this process.
    expect(begun).toBe(1);
    open1();
    await Promise.all([first, ...rest]);
    expect(begun).toBe(6);
  });
});

/** Postgres's refusal of a prepared statement whose result type a newer release's step changed. */
const staleError = (query = "SELECT *\n  FROM things WHERE id = $1") =>
  Object.assign(new Error("cached plan must not change result type"), { code: "0A000", routine: "RevalidateCachedQuery", query });

describe("a transaction whose prepared statement went stale (AFK-9481)", () => {
  it("knows the refusal by its code and the routine that raised it, and no other 0A000", () => {
    expect(stalePlan(staleError())).toBe(true);
    expect(stalePlan(Object.assign(new Error("FOR UPDATE is not allowed with GROUP BY clause"), { code: "0A000", routine: "transformLockingClause" }))).toBe(false);
    expect(stalePlan(Object.assign(new Error("cached plan must not change result type"), { code: "XX000", routine: "RevalidateCachedQuery" }))).toBe(false);
    expect(stalePlan(null)).toBe(false);
  });

  it("logs the statement that met it by its SQL, whitespace folded", () => {
    expect(staleLine(staleError())).toBe(
      "a transaction ran again after a prepared statement's result type changed under it (0A000): SELECT * FROM things WHERE id = $1",
    );
    expect(staleLine(new Error("x"))).toMatch(/: a statement$/);
  });

  it("runs again while each run fails stale on a statement it hasn't failed on, logging each", async () => {
    const warned = vi.spyOn(log, "warn");
    const fails = [staleError("SELECT * FROM a"), staleError("SELECT * FROM b")];
    let runs = 0;
    const out = await unstale(async () => {
      runs++;
      const e = fails.shift();
      if (e) throw e;
      return "read";
    });
    expect([out, runs]).toEqual(["read", 3]);
    expect(warned.mock.calls.filter(([m]) => m === "store")).toEqual([
      ["store", staleLine(staleError("SELECT * FROM a"))],
      ["store", staleLine(staleError("SELECT * FROM b"))],
    ]);
    warned.mockRestore();
  });

  it("gives up on a statement that fails stale twice, and never runs again on another failure", async () => {
    let runs = 0;
    await expect(
      unstale(async () => {
        runs++;
        throw staleError();
      }),
    ).rejects.toThrow("cached plan must not change result type");
    expect(runs).toBe(2);

    runs = 0;
    await expect(
      unstale(async () => {
        runs++;
        throw Object.assign(new Error("duplicate key"), { code: "23505" });
      }),
    ).rejects.toThrow("duplicate key");
    expect(runs).toBe(1);
  });
});

/*
 * The case itself, on a real Postgres at the board's pool: a column added
 * under a `SELECT *` every connection has prepared, as an install's store step
 * adds one while the release before still serves. Outside a transaction
 * postgres.js prepares it again by itself; inside one only the transaction run
 * again on its own connection reads it, since every other connection's copy is
 * stale too.
 */
describe.runIf(process.env.AFK_TEST_STORE === "postgres")("a column added under a prepared SELECT * on a real Postgres (AFK-9481)", () => {
  it("is read by every transaction at the board's pool of 10, a savepoint's included", async () => {
    const url = new URL(process.env.AFK_TEST_PG_URL ?? "");
    const schema = `stale_${process.pid}_${Math.random().toString(16).slice(2, 10)}`;
    const admin = postgres(url.toString().replace(/[?&]search_path=[^&]*/, ""), { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.things (id int PRIMARY KEY, a text); INSERT INTO ${schema}.things VALUES (1, 'x')`);
    url.searchParams.set("search_path", schema);
    const db = openPgDb(() => postgresDriver(url.toString(), { pool: 10 }), { migrate: async () => {} });
    const read = () => db.prepare("SELECT * FROM things WHERE id = ?").get<Record<string, unknown>>(1);
    const counted = async (sql: string) => Number((await admin.unsafe(sql))[0].n);
    try {
      // Every connection prepares the read: plain reads outside any request
      // each take an idle connection, and each transaction then prepares it again.
      await Promise.all(Array.from({ length: 40 }, read));
      expect(await counted(`SELECT count(*) AS n FROM pg_stat_activity WHERE application_name = 'afk' AND query LIKE 'SELECT * FROM things%'`)).toBeGreaterThanOrEqual(10);
      await db.transaction(read)();
      await admin.unsafe(`ALTER TABLE ${schema}.things ADD COLUMN b text`);
      const want = { id: 1, a: "x", b: null };
      for (let i = 0; i < 10; i++) expect(await db.transaction(read)()).toEqual(want);
      expect(await Promise.all(Array.from({ length: 10 }, () => db.transaction(read)()))).toEqual(Array(10).fill(want));
      // Inside a savepoint, which the outer transaction runs again whole.
      await Promise.all(Array.from({ length: 40 }, read));
      await admin.unsafe(`ALTER TABLE ${schema}.things ADD COLUMN c text`);
      const nested = db.transaction(() => db.transaction(read)());
      for (let i = 0; i < 10; i++) expect(await nested()).toEqual({ ...want, c: null });
    } finally {
      await (await db.driver).close();
      await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  });
});
