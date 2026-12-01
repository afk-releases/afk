import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { compactOnce, type CompactionDeps, type CompactionMark, markKey } from "../event-compaction";
import type { HubBackupsState } from "../hub-backups";
import type { HubPgDiskState } from "../hub-pg-disk";
import { openPgDb, type PgDb } from "./connection";
import { postgresDriver } from "./driver";
import type { Driver } from "./driver-types";
import {
  COMPACTION_PARAMETERS,
  dropIndexConcurrently,
  leftovers,
  partitionIndexes,
  reindexConcurrently,
  releaseCompactionLock,
  tryCompactionLock,
} from "./event-compaction";
import { makeIdentity } from "./identity";
import { PG_MIGRATIONS, runPgMigrations } from "./migrations";
import { makeProducts } from "./products";
import { makeRetention } from "./retention";
import { scanGuard } from "./scan-guard";
import { makeSessions } from "./sessions";
import { makeSettings } from "./settings";
import { backendPid, untilBlocked } from "./test-lock-wait";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

/**
 * The compaction of a closed month's `session_events` indexes (AFK-8755) on a
 * real Postgres: PGlite runs one statement at a time, so neither a build
 * beside the board's reads and writes nor a migration's cancel can happen
 * there. It runs where `AFK_TEST_STORE=postgres`, on a schema of its own.
 *
 * The closed month is seeded as the pruner leaves one (AFK-503): every
 * session's events written in turns, each turn's stream deltas (`sdk`, seven
 * in eight of its rows) deleted once the turn's `assistant` lands, then
 * vacuumed, so its indexes end as sparse as the board's.
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";
const SESSIONS = 40;
const ROWS = 960_000;
const GB = 2 ** 30;

let admin: Driver;
let schema: string;
let url: string;
let db: PgDb;
let driver: Driver;
let sessionIds: string[];
let closed: { name: string; from: string; to: string };
let open: string;

/**
 * Every statement in the database waiting on a lock, each with whoever holds it up, walked through
 * `pg_blocking_pids()` to the end, so a request queued behind another that waits on the build
 * counts too: the waiter's ungranted lock, and each blocker's pid, kind and statement.
 */
const LOCK_WAITS = `
  WITH RECURSIVE waiting AS (
    SELECT a.pid AS waiter, b.pid AS blocker, 1 AS depth
      FROM pg_stat_activity a, unnest(pg_blocking_pids(a.pid)) AS b(pid)
     WHERE a.wait_event_type = 'Lock' AND a.datname = current_database() AND a.pid <> pg_backend_pid()
    UNION
    SELECT w.waiter, b.pid, w.depth + 1
      FROM waiting w, unnest(pg_blocking_pids(w.blocker)) AS b(pid)
     WHERE w.depth < 8
  )
  SELECT w.waiter, left(a.query, 80) AS query,
         (SELECT l.relation::regclass::text || ' ' || l.mode FROM pg_locks l WHERE l.pid = w.waiter AND NOT l.granted LIMIT 1) AS wants,
         w.blocker, w.depth, b.backend_type, b.application_name, left(b.query, 80) AS blocker_query
    FROM waiting w
    JOIN pg_stat_activity a ON a.pid = w.waiter
    LEFT JOIN pg_stat_activity b ON b.pid = w.blocker`;

function urlWith(path: string): string {
  const u = new URL(process.env.AFK_TEST_PG_URL ?? "");
  u.searchParams.set("search_path", path);
  return u.toString();
}

/** Each of a partition's indexes: its pages, and its file, which a rebuild changes. */
async function indexFiles(partition: string): Promise<Record<string, { pages: number; file: number }>> {
  const rows = (
    await driver.query(
      `SELECT c.relname AS name, pg_relation_size(c.oid) / 8192 AS pages, c.relfilenode AS file
         FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid WHERE x.indrelid = to_regclass($1)`,
      [partition],
    )
  ).rows;
  return Object.fromEntries(rows.map((r) => [String(r.name), { pages: Number(r.pages), file: Number(r.file) }]));
}

/** A Monday to Saturday at 05:30 UTC, at least two days after `after`, inside the current month. */
function aWeekdayMorning(after: Date): Date {
  const d = new Date(after.getTime() + 2 * 24 * 3_600_000);
  d.setUTCHours(5, 30, 0, 0);
  while (d.getUTCDay() === 0) d.setUTCDate(d.getUTCDate() + 1);
  return d;
}

function roomyDisk(now: Date): HubPgDiskState {
  const at = now.toISOString();
  const volume = { instance: "afk-pg-1", usedBytes: 10 * GB, availableBytes: 50 * GB, capacityBytes: 60 * GB };
  return { startedAt: at, error: null, volumes: { data: { at, volume }, wal: { at, volume } } };
}

function goodBackups(now: Date): HubBackupsState {
  const at = now.toISOString();
  return {
    startedAt: at,
    errors: {},
    parts: {
      "afk-pg": {
        at,
        reading: {
          cluster: { createdAt: null, conditions: [{ type: "ContinuousArchiving", status: "True", reason: null, message: null }] },
          backups: [{ name: "nightly", phase: "completed", createdAt: at, startedAt: at, stoppedAt: at, error: null }],
        },
      },
    },
  };
}

describe.runIf(realPostgres)("compacting a closed month of session_events on a real Postgres", () => {
  beforeAll(async () => {
    admin = await postgresDriver(urlWith("public"), { timeouts: false, pool: 1 });
    schema = `compaction_${process.pid}`;
    await admin.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
    url = urlWith(schema);
    db = openPgDb(() => postgresDriver(url), { migrate: runPgMigrations, guard: scanGuard });
    driver = await db.driver;
    const identity = makeIdentity(db);
    const products = makeProducts(db, identity, () => false);
    const sessions = makeSessions(db, identity);
    const product = await products.createProduct("Compaction");
    sessionIds = [];
    for (let i = 0; i < SESSIONS; i++) sessionIds.push((await sessions.createSession("product", product.id, `session ${i}`)).id);

    // Two months back: closed, with no partition yet (afk_event_partitions makes this month's and the next two).
    const now = new Date();
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1));
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    closed = { name: `session_events_${from.toISOString().slice(0, 7).replace("-", "")}`, from: from.toISOString(), to: to.toISOString() };
    open = `session_events_${now.toISOString().slice(0, 7).replace("-", "")}`;
    await admin.exec(`CREATE TABLE ${schema}.${closed.name} PARTITION OF ${schema}.session_events FOR VALUES FROM ('${closed.from}') TO ('${closed.to}')`);

    // Turns of 16 rows, the sessions' turns interleaved in time as the board's are: seven in eight
    // of each turn's rows a stream delta, deleted once the turn ends.
    // With session_events' row triggers off (the Explorations reads' and the moves'), which would
    // fire 960,000 times and keep the seed past its hook's 180 s (AFK-9021): nothing here reads them.
    const seed = await postgresDriver(url, { timeouts: false, pool: 1 });
    await seed.exec("SET session_replication_role = replica");
    await seed.query(
      `INSERT INTO session_events (session_id, type, payload, created_at)
       SELECT (ARRAY(SELECT value FROM json_array_elements_text($1::json)))[1 + (g / 16) % $2],
              CASE WHEN g % 8 = 7 THEN 'assistant' ELSE 'sdk' END,
              json_build_object('n', g, 'text', repeat('x', 40)),
              $3::timestamptz + g * ($4::timestamptz - $3::timestamptz) / $5
         FROM generate_series(0, $5 - 1) g`,
      [JSON.stringify(sessionIds), SESSIONS, closed.from, closed.to, ROWS],
    );
    await seed.query(`DELETE FROM ${closed.name} WHERE type = 'sdk'`, []);
    await seed.exec(`VACUUM ${closed.name}`);
    await seed.close();
  });

  afterAll(async () => {
    await driver?.close();
    await admin?.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.close();
  });

  // No retry: a second attempt meets the month the first compacted, and fails on that rather than on why the first did.
  it("rebuilds the closed month's indexes a sixth of their pages or less while the board writes and reads, and leaves the open month's alone", { retry: 0 }, async () => {
    const before = await indexFiles(closed.name);
    const openBefore = await indexFiles(open);
    const live = Number((await driver.query(`SELECT count(*) AS n FROM ${closed.name}`, [])).rows[0].n);
    expect(live).toBe(ROWS / 8);

    const now = aWeekdayMorning(new Date());
    const settings = makeSettings(db);
    // The build's backend, read on its own connection as the run opens it.
    let buildPid: number | null = null;
    const retention = makeRetention(db);
    const deps: CompactionDeps = {
      now: () => now,
      months: () => retention.listEventMonths(),
      getSetting: settings.getSetting,
      setSetting: settings.setSettingQuietly,
      readDisk: async () => roomyDisk(now),
      backups: () => goodBackups(now),
      open: async () => {
        const d = await postgresDriver(url, { timeouts: false, pool: 1, parameters: COMPACTION_PARAMETERS });
        buildPid = Number((await d.query("SELECT pg_backend_pid() AS pid", [])).rows[0].pid);
        return d;
      },
      build: {
        tryLock: tryCompactionLock,
        unlock: releaseCompactionLock,
        indexes: partitionIndexes,
        leftovers,
        drop: dropIndexConcurrently,
        reindex: reindexConcurrently,
      },
    };

    // The board, beside the builds: a session's events appended to the open month, and its
    // closed month read by session, each timed.
    const sessions = makeSessions(db, makeIdentity(db));
    let running = true;
    const writeMs: number[] = [];
    const readMs: number[] = [];
    let writes = 0;
    let reads = 0;
    // Each statement prepared and each connection open before the first build.
    const read = (id: string) =>
      driver.query(`SELECT seq FROM session_events WHERE session_id = $1 AND created_at >= $2 AND created_at < $3 ORDER BY seq DESC LIMIT 20`, [
        id,
        closed.from,
        closed.to,
      ]);
    await Promise.all(sessionIds.slice(0, 10).map((id) => sessions.appendSessionEvent(id, "status", { status: "warm" })));
    await Promise.all(sessionIds.slice(0, 10).map(read));
    const board = (async () => {
      let i = 0;
      while (running) {
        const id = sessionIds[i++ % SESSIONS];
        let t = performance.now();
        await sessions.appendSessionEvent(id, "status", { status: "running" });
        writeMs.push(performance.now() - t);
        writes++;
        t = performance.now();
        await read(id);
        readMs.push(performance.now() - t);
        reads++;
      }
    })();
    // And whether any statement ever waits on the build, sampled every 5 ms while it runs.
    const sampler = await postgresDriver(url, { timeouts: false, pool: 1 });
    await sampler.query(LOCK_WAITS, []);
    const waits: Record<string, unknown>[] = [];
    let samples = 0;
    const sampling = (async () => {
      while (running) {
        const rows = (await sampler.query(LOCK_WAITS, [])).rows;
        if (buildPid !== null) samples++;
        waits.push(...rows.filter((r) => Number(r.waiter) !== buildPid));
        await new Promise((r) => setTimeout(r, 5));
      }
    })();
    const started = performance.now();
    const out = await compactOnce(deps);
    const took = performance.now() - started;
    running = false;
    await board;
    await sampling;
    await sampler.close();
    if (waits.length > 0) process.stderr.write(`compaction: lock waits beside the build (${buildPid}): ${waits.map((w) => JSON.stringify(w)).join("\n")}\n`);
    expect(buildPid).not.toBeNull();
    expect(out.kind).toBe("done");
    expect(waits.filter((w) => Number(w.blocker) === buildPid)).toEqual([]);
    // The build ran while the sampler looked, so an empty list above is a reading, not a miss.
    expect(samples).toBeGreaterThan(20);
    const after = await indexFiles(closed.name);
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    for (const [name, b] of Object.entries(before)) {
      expect(after[name].file).not.toBe(b.file);
      expect(after[name].pages * 6).toBeLessThanOrEqual(b.pages);
    }
    // The open month's indexes are the same files: nothing rebuilt them.
    expect(await indexFiles(open)).toMatchObject(Object.fromEntries(Object.entries(openBefore).map(([n, f]) => [n, { file: f.file }])));
    const mark = JSON.parse((await settings.getSetting(markKey(closed.name)))!) as CompactionMark;
    expect(Object.keys(mark.indexes).sort()).toEqual(Object.keys(before).sort());
    expect(mark.finishedAt).not.toBeNull();
    // Every row is still found through the rebuilt indexes.
    expect(Number((await driver.query(`SELECT count(*) AS n FROM ${closed.name} WHERE session_id = ANY(ARRAY(SELECT value FROM json_array_elements_text($1::json)))`, [JSON.stringify(sessionIds)])).rows[0].n)).toBe(live);

    const spread = (ms: number[]) => {
      const s = [...ms].sort((a, b) => a - b);
      return `p50 ${s[Math.floor(s.length / 2)].toFixed(1)} ms, max ${s[s.length - 1].toFixed(1)} ms`;
    };
    process.stderr.write(
      `compaction: ${Math.round(took)} ms, ${samples} lock samples; ` +
        Object.entries(before).map(([n, b]) => `${n} ${b.pages} -> ${after[n].pages} pages`).join(", ") +
        `; beside it ${writes} writes (${spread(writeMs)}) and ${reads} reads (${spread(readMs)})\n`,
    );
    // No bound on the slowest statement: AFK-8755 asked that none waits on the build (above), not
    // for a latency. The whole rebuild takes about a second here, and main's red at 1,676 ms had no
    // wait in it, so a bound measured the host's load (AFK-9386).
    expect(writes).toBeGreaterThan(20);

    // Done once: the next run finds nothing to do.
    expect((await compactOnce(deps)).kind).toBe("nothing");
  });

  it("is cancelled by a server about to run a migration, and its leftover is dropped by the next run", async () => {
    const [index] = await partitionIndexes(driver, closed.name);
    const build = await postgresDriver(url, { timeouts: false, pool: 1, parameters: COMPACTION_PARAMETERS });
    const writer = await postgresDriver(url, { timeouts: false, pool: 1 });
    try {
      // A writer mid-transaction on the partition holds the build at its wait for older writers,
      // with its new index already made.
      let release!: () => void;
      const holding = new Promise<void>((r) => (release = r));
      let writing!: (pid: number) => void;
      const writerPid = new Promise<number>((r) => (writing = r));
      const written = writer.begin(async (tx) => {
        writing(await backendPid(tx));
        await tx.query(`INSERT INTO session_events (session_id, type, payload, created_at) VALUES ($1, 'status', '{}', $2)`, [sessionIds[0], closed.from]);
        await holding;
      });
      await new Promise((r) => setTimeout(r, 200));
      const rebuilt = reindexConcurrently(build, index.name).then(
        () => "finished",
        (e: Error) => e.message,
      );
      // Until the build waits on the writer's transaction (AFK-9387).
      await untilBlocked(driver, await writerPid, rebuilt);
      // A server's open with a step to run: it cancels the build before the step.
      const step = { version: 99_991_231_235_959, name: "99991231235959_a-test-step", sql: "SELECT 1" };
      await runPgMigrations(driver, [...PG_MIGRATIONS, step]);
      expect(await rebuilt).toMatch(/canceling statement due to user request/);
      release();
      await written;
      expect(await leftovers(driver, closed.name)).toEqual([`${index.name}_ccnew`]);
      // The index itself is untouched and still valid.
      expect((await partitionIndexes(driver, closed.name)).map((i) => i.name)).toContain(index.name);

      // The next run, under the lock, drops it.
      expect(await tryCompactionLock(build)).toBe(true);
      expect(await tryCompactionLock(writer)).toBe(false);
      for (const name of await leftovers(build, closed.name)) await dropIndexConcurrently(build, name);
      await releaseCompactionLock(build);
      expect(await leftovers(driver, closed.name)).toEqual([]);
    } finally {
      await build.close();
      await writer.close();
    }
  });
});
