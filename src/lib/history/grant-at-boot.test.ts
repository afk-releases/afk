import { describe, expect, it, vi } from "vitest";
import type { Driver } from "../store/driver-types";
import { grantHistory } from "./grants";

/**
 * afk's server grants query_history's roles at boot (AFK-811): on the real
 * board's schema and a tier's, where the roles exist, and nowhere else.
 */
function fake(schema: string, roles: string[], busy = 0) {
  const ran: string[] = [];
  const driver: Driver = {
    channel: "x",
    async query(text: string) {
      if (text.includes("current_schema")) return { rows: [{ schema, owner: "afk" }], count: 0 };
      if (text.includes("pg_roles")) return { rows: roles.map((rolname) => ({ rolname })), count: 0 };
      return { rows: [], count: 0 };
    },
    async exec(script: string) {
      ran.push(script);
      // A reader holding one of the tables: the lock wait runs out.
      if (script.includes("DO $history$") && busy-- > 0) throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    },
    async begin<T>(fn: (tx: Driver) => Promise<T>) {
      return fn(driver);
    },
  } as unknown as Driver;
  return { driver, ran };
}

/** One round's ten tries with their back-off (22.5 s), and the minute before the next. */
const GRANT_ROUND_MS = 500 * 45 + 60_000;

describe("history grants at boot", () => {
  it("grants the real board's roles on public, as its owner", async () => {
    const { driver, ran } = fake("public", ["afk_history", "afk_history_client"]);
    expect(await grantHistory(driver)).toBe("granted");
    expect(ran[0]).toBe("SET LOCAL lock_timeout = '200ms'");
    expect(ran[1]).toContain("platform text := 'afk_history'");
    expect(ran[1]).toContain("target   text := 'public'");
  });

  it("grants a tier's roles on its own schema", async () => {
    const { driver, ran } = fake("tier_2351", ["afk_tier_history", "afk_tier_history_client"]);
    expect(await grantHistory(driver)).toBe("granted");
    expect(ran[1]).toContain("scoped_role text := 'afk_tier_history_client'");
  });

  it("gives way to a reader holding a table's lock, and tries again (AFK-1500)", async () => {
    const { driver, ran } = fake("public", ["afk_history", "afk_history_client"], 1);
    expect(await grantHistory(driver)).toBe("granted");
    expect(ran.filter((s) => s.includes("DO $history$"))).toHaveLength(2);
  });

  it("tries again a minute after a round gives way, until the lock goes (AFK-5777)", async () => {
    vi.useFakeTimers();
    try {
      // A lock held through two rounds of ten tries and five more.
      const { driver, ran } = fake("public", ["afk_history", "afk_history_client"], 25);
      const gaveWay: string[] = [];
      let outcome: string | undefined;
      void grantHistory(driver, (error) => gaveWay.push(error.message)).then((done) => (outcome = done));
      await vi.advanceTimersByTimeAsync(GRANT_ROUND_MS - 1);
      expect(gaveWay).toEqual(["canceling statement due to lock timeout"]);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(3 * GRANT_ROUND_MS);
      expect(outcome).toBe("granted");
      expect(gaveWay).toHaveLength(2);
      expect(ran.filter((s) => s.includes("DO $history$"))).toHaveLength(26);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops at an error that isn't a lock's", async () => {
    const { driver } = fake("public", ["afk_history", "afk_history_client"]);
    driver.exec = async () => {
      throw Object.assign(new Error("permission denied"), { code: "42501" });
    };
    await expect(grantHistory(driver)).rejects.toThrow("permission denied");
  });

  it("skips where the roles don't exist, or the schema is neither", async () => {
    expect(await grantHistory(fake("public", []).driver)).toBe("skipped");
    expect(await grantHistory(fake("fixture", ["afk_history", "afk_history_client"]).driver)).toBe("skipped");
  });
});
