import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { pgliteDriver } from "../store/driver";
import type { Driver } from "../store/driver-types";
import { runPgMigrations } from "../store/migrations";
import { SESSION_EVENT_INDEXES, timeoutAdvice } from "./explain";
import { historyGrantsSql } from "./grants";
import { runHistoryQuery, TIMEOUT, type HistoryConnection } from "./query";

/**
 * What a failed query_history call says (AFK-3568), read through
 * runHistoryQuery as each of the two roles, on the migrated schema with
 * history-roles.sql and history-grants.sql applied, as grants.test.ts does.
 */

let driver: Driver;
let schema: string;

const PLATFORM = "afk_history";
const SCOPED = "afk_history_client";

function as(role: string): HistoryConnection {
  return {
    readOnly: (fn) =>
      driver.begin(async (tx) => {
        await tx.exec(`SET LOCAL ROLE ${role}; SET LOCAL transaction_read_only = on`);
        return fn({
          exec: (sql) => tx.exec(sql),
          cursor: async function* (sql, batch) {
            const { rows } = await tx.query(sql, []);
            for (let i = 0; i < rows.length; i += batch) yield rows.slice(i, i + batch) as { j: string; n: number }[];
          },
        });
      }),
  };
}

const failure = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("the call did not fail");
};
const platform = (sql: string) => failure(runHistoryQuery(as(PLATFORM), sql, { schema }));
const scoped = (sql: string) =>
  failure(runHistoryQuery(as(SCOPED), sql, { schema, clientId: "c-dev", platformProductId: "p-afk", products: ["p-lib"] }));

/** The columns line an error gives for one table. */
const columnsOf = (message: string, table: string) =>
  new RegExp(`^The columns of ${table} you may read: (.*)\\.$`, "m").exec(message)?.[1]?.split(", ");

beforeAll(async () => {
  driver = await pgliteDriver(undefined, { pooled: true });
  await runPgMigrations(driver);
  schema = (await driver.query("SELECT current_schema() AS s", [])).rows[0].s as string;
  for (const role of [PLATFORM, SCOPED, "afk_tier_history", "afk_tier_history_client", "afk", "afk_tier"]) {
    await driver.exec(`DO $$ BEGIN CREATE ROLE ${role}; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
  }
  await driver.exec(readFileSync(new URL("../../../k8s/afk-pg/history-roles.sql", import.meta.url), "utf8"));
  await driver.exec(historyGrantsSql({ schema, owner: "postgres", platform: PLATFORM, scoped: SCOPED }));
});

describe("a failed query_history call", () => {
  it("carries Postgres's hint and detail after its message", async () => {
    const hinted = await platform("SELECT s.titl FROM sessions s");
    expect(hinted).toMatch(/^column s\.titl does not exist\nHint: Perhaps you meant to reference the column "s\.title"\./);
    const detailed = await platform(`SELECT '{"a":}'::json AS x`);
    expect(detailed).toMatch(/^invalid input syntax for type json\nDetail: Expected JSON value, but found "}"\./);
  });

  it("lists the columns of the table an undefined column's alias binds, as far as the role reads them", async () => {
    for (const read of [platform, scoped]) {
      const message = await read("select s.todo_id from sessions s join todos t on t.id = s.attach_id");
      expect(message.split("\n")[0]).toBe("column s.todo_id does not exist");
      const columns = columnsOf(message, "sessions")!;
      expect(columns).toEqual(expect.arrayContaining(["id", "altitude", "attach_id", "title", "mode"]));
      expect(columns).not.toContain("runner_token_hash");
      // The alias binds sessions alone, so todos' columns stay out.
      expect(columnsOf(message, "todos")).toBeUndefined();
    }
    expect(columnsOf(await platform("SELECT sessions.job FROM sessions AS x, sessions"), "sessions")).toContain("mode");
  });

  it("lists every table the statement names for an unqualified column, and none a string or comment names", async () => {
    const message = await platform(
      "SELECT ended_at FROM history_queries h JOIN todos t ON t.id = h.session_id WHERE h.sql LIKE '%sessions%' -- documents",
    );
    expect(columnsOf(message, "history_queries")).toEqual(
      expect.arrayContaining(["id", "at", "session_id", "client_id", "sql", "rows", "ms", "cut", "error"]),
    );
    expect(columnsOf(message, "todos")).toContain("ref");
    expect(columnsOf(message, "sessions")).toBeUndefined();
    expect(columnsOf(message, "documents")).toBeUndefined();
  });

  it("lists only the columns the scoped role is granted", async () => {
    const sql = "SELECT v.nope FROM document_versions v";
    expect(columnsOf(await platform(sql), "document_versions")).toContain("content");
    const own = columnsOf(await scoped(sql), "document_versions")!;
    expect(own).toContain("document_id");
    expect(own).not.toContain("content");
  });

  it("lists the tables the role may read for an undefined table", async () => {
    const message = await platform("SELECT id FROM tdos");
    expect(message.split("\n")[0]).toBe('relation "tdos" does not exist');
    const tables = /^The tables you may read: (.*)\.$/m.exec(message)![1].split(", ");
    expect(tables).toEqual(expect.arrayContaining(["todos", "sessions", "session_events", "settings"]));
    expect(tables).not.toContain("push_subscriptions");
    expect(tables.filter((t) => t.startsWith("session_events_"))).toEqual([]);
    const own = /^The tables you may read: (.*)\.$/m.exec(await scoped("SELECT id FROM tdos"))![1].split(", ");
    expect(own).toContain("todos");
    expect(own).not.toContain("settings");
  });

  it("says a json column is json, and names the json_ function or the ::jsonb cast", async () => {
    const fn = await platform("SELECT jsonb_array_elements(payload) FROM session_events");
    expect(fn).toMatch(/^function jsonb_array_elements\(json\) does not exist\nHint: /);
    expect(fn).toContain("session_events.payload is json, not jsonb. Call json_array_elements in place of jsonb_array_elements, or cast the column with ::jsonb.");
    const op = await scoped("SELECT 1 FROM session_events e WHERE e.payload ? 'type'");
    expect(op).toContain("session_events.payload is json, not jsonb. The operator ? takes jsonb: cast the column with ::jsonb first.");
    expect(await platform("SELECT jsonb_path_query(payload, '$.a') FROM session_events")).toContain(
      "jsonb_path_query has no json form: cast the column with ::jsonb.",
    );
  });

  it("says which reads of session_events finish within the limit when a statement times out", async () => {
    const timedOut: HistoryConnection = {
      readOnly: (fn) =>
        fn({
          exec: async () => {},
          cursor: async function* () {
            yield* [];
            throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
          },
        }),
    };
    const events = await failure(
      runHistoryQuery(timedOut, "SELECT count(*) FROM session_events WHERE strpos(payload::text, 'x') > 0", {}),
    );
    expect(events).toBe(`canceling statement due to statement timeout\n${timeoutAdvice(TIMEOUT, true)}`);
    expect(events).toContain("narrowed by session_id");
    expect(events).toContain("by a type other than sdk together with a created_at range");
    expect(events).toContain("split the read by day");
    expect(await failure(runHistoryQuery(timedOut, "SELECT count(*) FROM todos", {}))).toBe(
      `canceling statement due to statement timeout\n${timeoutAdvice(TIMEOUT, false)}`,
    );
  });

  it("names session_events' indexes as the store defines them", async () => {
    const { rows } = await driver.query(
      "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'session_events' AND schemaname = current_schema()",
      [],
    );
    const defs = new Map(rows.map((r) => [r.indexname as string, r.indexdef as string]));
    for (const index of SESSION_EVENT_INDEXES) {
      expect(defs.get(index.name), index.name).toMatch(new RegExp(`\\(${index.columns.join(", ")}\\)$`));
    }
  });

  it("keeps Postgres's message first, and that alone where the catalogue can't be read", async () => {
    const message = await platform("SELECT s.todo_id FROM sessions s");
    expect(message.startsWith("column s.todo_id does not exist\n")).toBe(true);
    let calls = 0;
    const once: HistoryConnection = {
      readOnly: (fn) => (calls++ === 0 ? as(PLATFORM).readOnly(fn) : Promise.reject(new Error("gone"))),
    };
    expect(await failure(runHistoryQuery(once, "SELECT s.todo_id FROM sessions s", { schema }))).toBe(
      "column s.todo_id does not exist",
    );
  });

  it("leaves an error that isn't Postgres's as it was", async () => {
    expect(await platform("SELECT 1; SELECT 2")).toMatch(/^query_history takes one SELECT/);
  });
});
