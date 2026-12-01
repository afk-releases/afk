import { describe, expect, it } from "vitest";
import { openConnection } from "../store";
import { refuseArrays, refuseUnsent } from "./driver";
import { TEST_DB } from "./test-store";

/**
 * A JS array or a plain object bound as a parameter is refused on PGlite as
 * afk-pg's postgres.js fails it (AFK-8498), through a prepared statement and
 * a raw `driver.query` alike, with the JSON idiom named.
 */
describe("a parameter the store's drivers can't send", () => {
  const idiom = /parameter \$2 is a JS array.*JSON\.stringify.*json_array_elements_text/;

  it("refuses a JS array through a prepared statement, naming the JSON idiom", async () => {
    const conn = openConnection(TEST_DB);
    await expect(conn.db.prepare("SELECT 1 WHERE ? = ANY(?::text[])").get("a", ["a", "b"])).rejects.toThrow(idiom);
    await expect(conn.db.prepare("SELECT 1 AS one WHERE @x = ANY(@xs::text[])").get({ x: "a", xs: ["a"] })).rejects.toThrow(idiom);
  });

  it("refuses a JS array and a plain object through a raw driver.query", async () => {
    const driver = await openConnection(TEST_DB).db.driver;
    await expect(driver.query("SELECT $1::text = ANY($2::text[])", ["a", ["a"]])).rejects.toThrow(idiom);
    await expect(driver.query("SELECT $1::text, $2::json", ["a", { a: 1 }])).rejects.toThrow(/parameter \$2 is an object/);
  });

  it("names the parameter's position, never its value", () => {
    const thrown = (() => {
      try {
        refuseUnsent(["x", ["secret-value"]]);
      } catch (error) {
        return (error as Error).message;
      }
    })();
    expect(thrown).toMatch(/^parameter \$2 is a JS array/);
    expect(thrown).not.toContain("secret-value");
  });

  it("passes the list bound as JSON, and the shapes the store already sends", async () => {
    const conn = openConnection(TEST_DB);
    const row = await conn.db
      .prepare("SELECT ? = ANY(ARRAY(SELECT json_array_elements_text(?::json))) AS hit, ?::bytea AS b, ?::timestamptz AS t")
      .get("a", JSON.stringify(["a", "b"]), Buffer.from("hi"), new Date("2026-11-20T00:00:00.000Z"));
    expect(row).toMatchObject({ hit: true, t: "2026-11-20T00:00:00.000Z" });
    expect(() => refuseUnsent([null, undefined, 1, "s", BigInt(2), true])).not.toThrow();
    expect(() => refuseUnsent(undefined)).not.toThrow();
  });
});

/**
 * A row PGlite parsed a SQL array into is refused, as afk-pg's postgres.js
 * hands the column back as its literal (AFK-8980), and the column is named.
 */
describe.skipIf(process.env.AFK_TEST_STORE === "postgres")("a SQL array handed back on PGlite", () => {
  const idiom = /column "xs" is a SQL array.*json_agg/;

  it("refuses an array column through a prepared statement and a raw driver.query, inside a transaction too", async () => {
    const conn = openConnection(TEST_DB);
    await expect(conn.db.prepare("SELECT ARRAY['a', 'b'] AS xs").all()).rejects.toThrow(idiom);
    const driver = await conn.db.driver;
    await expect(driver.query("SELECT ARRAY(SELECT 1) AS xs", [])).rejects.toThrow(idiom);
    await expect(driver.begin((tx) => tx.query("SELECT array_agg(x) AS xs FROM (VALUES ('a')) v(x)", []))).rejects.toThrow(idiom);
  });

  it("passes the list gathered as JSON", async () => {
    const conn = openConnection(TEST_DB);
    const row = (await conn.db.prepare("SELECT json_agg(x) AS xs, to_json(ARRAY['a'])::text AS ys FROM (VALUES ('a'), ('b')) v(x)").get()) as {
      xs: string;
      ys: string;
    };
    expect([JSON.parse(row.xs), JSON.parse(row.ys)]).toEqual([["a", "b"], ["a"]]);
    expect(() => refuseArrays([{ b: Buffer.from("x"), n: null, s: "{a,b}" }])).not.toThrow();
  });
});
