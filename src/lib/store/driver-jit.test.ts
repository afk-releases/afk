import { describe, expect, it, vi } from "vitest";
import { aside } from "./aside";
import { connectionParameters, postgresDriver } from "./driver";

vi.setConfig({ testTimeout: 30_000 });

/**
 * JIT is off on every connection a Postgres store opens (AFK-5176): on a
 * pinned copy of afk, LLVM compiled the wait chains' recursive walk for
 * 2.9 s on every fresh Inbox read, while the walk itself took under 2 ms.
 */
describe("a Postgres store's connection parameters", () => {
  it("turn JIT off, whatever the store's options", () => {
    for (const options of [{}, { timeouts: false }, { readOnly: true }, { pool: 2 }]) {
      expect(connectionParameters(options).jit, JSON.stringify(options)).toBe("off");
    }
  });

  it("keep the session's other settings beside it", () => {
    expect(connectionParameters()).toMatchObject({ TimeZone: "UTC", application_name: "afk", statement_timeout: 30_000 });
    expect(connectionParameters({ timeouts: false })).not.toHaveProperty("statement_timeout");
    expect(connectionParameters({ readOnly: true })).toMatchObject({ default_transaction_read_only: true });
  });
});

const realPostgres = process.env.AFK_TEST_STORE === "postgres";

function url(): string {
  const u = new URL(process.env.AFK_TEST_PG_URL ?? "");
  u.searchParams.set("search_path", "public");
  return u.toString();
}

describe.runIf(realPostgres)("JIT on a real Postgres", () => {
  it("is off on the pool's connections and on the connection of its own", async () => {
    const d = await postgresDriver(url(), { pool: 2 });
    try {
      const pooled = await Promise.all([d.query("SHOW jit", []), d.query("SHOW jit", [])]);
      const alone = await aside(() => d.query("SHOW jit", []));
      for (const r of [...pooled, alone]) expect(r.rows[0].jit).toBe("off");
    } finally {
      await d.close();
    }
  });
});
