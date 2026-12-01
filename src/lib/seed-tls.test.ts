import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// A hub's afk-pg refuses a plain connection (AFK-1063), so every connection the
// seed scripts open beside the store's carries pgTls() as the store does (AFK-2146).
describe("the seed scripts connect to Postgres as the store does", () => {
  for (const script of ["scripts/seed-tier.mts", "scripts/hub-seed.mts"]) {
    it(`${script} opens no connection without TLS`, () => {
      const text = readFileSync(path.resolve(__dirname, "../..", script), "utf8");
      const opens = text.split("\n").filter((line) => /\bpostgres\(/.test(line) && !/\.test\(/.test(line));
      expect(opens.length).toBeGreaterThan(0);
      for (const line of opens) expect(line).toMatch(/\.\.\.\(ssl \? \{ ssl \} : \{\}\)/);
    });
  }
});
