import { describe, expect, it } from "vitest";
import { oneStatement } from "./statement";

describe("oneStatement", () => {
  it("takes one statement, with or without a trailing ;", () => {
    expect(oneStatement("  SELECT 1;  \n-- done\n")).toBe("SELECT 1");
    expect(oneStatement("WITH a AS (SELECT (1)) SELECT * FROM a")).toBe("WITH a AS (SELECT (1)) SELECT * FROM a");
  });

  it("reads parentheses and semicolons inside strings, names, dollar quotes and comments as text", () => {
    for (const sql of [
      "SELECT ')' AS x",
      "SELECT 'it''s ;)' AS x",
      `SELECT 1 AS ")"`,
      "SELECT $$ ) ; $$",
      "SELECT $tag$ ) $$ ; $tag$",
      "SELECT 1 /* ) /* nested ; */ ( */",
      "SELECT 1 -- );\n",
      "SELECT E'\\') ;'",
      "SELECT payload->>'type' FROM session_events WHERE session_id = $1",
    ]) {
      expect(() => oneStatement(sql), sql).not.toThrow();
    }
  });

  it("refuses what could close its wrapper or start another statement", () => {
    expect(() => oneStatement("SELECT 1) q, (SELECT 2")).toThrow(/has no `\(`/);
    expect(() => oneStatement("SELECT (1")).toThrow(/not closed/);
    expect(() => oneStatement("SELECT 1; DELETE FROM todos")).toThrow(/more after/);
    expect(() => oneStatement("SELECT (1; 2)")).toThrow(/inside parentheses/);
    expect(() => oneStatement("SELECT 'open")).toThrow(/string is not closed/);
    expect(() => oneStatement("SELECT $q$ open")).toThrow(/quote is not closed/);
    expect(() => oneStatement("SELECT 1 /* open")).toThrow(/comment is not closed/);
    expect(() => oneStatement(" ; ")).toThrow(/empty/);
  });
});
