import { beforeAll, describe, expect, it } from "vitest";
import { pgliteDriver } from "./store/driver";
import type { Driver } from "./store/driver-types";
import { runPgMigrations } from "./store/migrations";
import { countsOverSql, possessiveChains, possessiveCounts, possessiveCountsSql } from "./possessive-chains";

/** The detector (AFK-1712), and its SQL rendering held to the same figures. */

describe("possessiveChains", () => {
  const chains = (text: string) => possessiveChains(text).map((c) => c.chain);

  it("finds an 's chain and one headed by its, their or whose", () => {
    expect(chains("Its pulls go through the cell's Zot's mirrors.")).toEqual(["cell's Zot's"]);
    expect(chains("Its `header` is its Inbox row's subject")).toEqual(["its Inbox row's"]);
    expect(chains("their repo's checks, whose filer's revive")).toEqual(["their repo's", "whose filer's"]);
    expect(chains("its chain step's evidence")).toEqual(["its chain step's"]);
  });

  it("stops at a function word, punctuation, the end of a line or three words", () => {
    expect(chains("the cell's mirror of the Zot's")).toEqual([]);
    expect(chains("this product's, or its client's")).toEqual(["its client's"]);
    expect(chains("the cell's\nZot's mirrors")).toEqual([]);
    expect(chains("afk's one two three Zot's")).toEqual([]);
    expect(chains("it's the board's")).toEqual([]);
  });

  it("reads curly apostrophes and markup around a word", () => {
    expect(chains("the **cell’s** `Zot's` mirrors")).toEqual(["cell's Zot's"]);
  });

  it("counts words, possessives, chains and its", () => {
    expect(possessiveCounts("Its pulls go through the cell's Zot's mirrors — it's fine.")).toEqual({
      words: 10,
      possessives: 3,
      chains: 1,
      its: 1,
      things: 0,
      itThings: 0,
    });
  });

  it("counts a thing written as a person, and \"it\" so written apart (AFK-3588)", () => {
    const things = (text: string) => { const { things, itThings } = possessiveCounts(text); return { things, itThings }; };
    expect(things("The card says what the todo owns, and it keeps its place.")).toEqual({ things: 2, itThings: 1 });
    // People and agents act; an adverb or a function word is no subject.
    expect(things("The user decides, the ops manager owns it, and the session waits for nobody.")).toEqual({ things: 0, itThings: 0 });
    expect(things("which never says, and only holds")).toEqual({ things: 0, itThings: 0 });
    // A verb that is also a plural noun counts only before a determiner.
    expect(things("the tool names are listed; the ask names the wall")).toEqual({ things: 1, itThings: 0 });
    // Plain verbs on things are not counted, nor a verb across punctuation.
    expect(things("The card shows the row and runs. The card, says nothing.")).toEqual({ things: 0, itThings: 0 });
  });
});

describe("possessiveCountsSql", () => {
  let driver: Driver;
  beforeAll(async () => {
    driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
  });

  const TEXTS = [
    "Its pulls go through the cell's Zot's mirrors — it's fine.",
    "Its `header` is its Inbox row's subject; their repo's checks, whose filer's revive.",
    "this product's, or its client's [Settings](doc:x) | the **cell’s** `Zot's` mirrors\nthe cell's\nZot's mirrors",
    "afk's one two three Zot's — the cell's mirror of the Zot's (a'b's) 'quoted' nodes' its its",
    "The card says what the todo owns, and it keeps its place; the tool names are listed, the ask names the wall; the user decides, which never says. Quickly waits.",
    "",
  ];

  it("gives the figures possessiveCounts gives", async () => {
    const values = TEXTS.map((t, i) => `('body', '2026-10-0${i + 1}T12:00:00Z', '${t.replace(/'/g, "''")}')`).join(", ");
    const got = (await driver.query(
      countsOverSql(`SELECT kind, created_at::timestamptz AS created_at, text FROM (VALUES ${values}) v(kind, created_at, text)`),
      [],
    )).rows as { day: string; words: number; possessives: number; chains: number; its: number; things: number; it_things: number }[];
    const want = TEXTS.map((t, i) => ({ day: `2026-10-0${i + 1}`, ...possessiveCounts(t) })).filter((r) => r.words > 0);
    expect(got.map(({ day, words, possessives, chains, its, things, it_things }) => ({ day, words, possessives, chains, its, things, itThings: it_things }))).toEqual(want);
  });

  it("runs over the store's own tables", async () => {
    const got = await driver.query(possessiveCountsSql({ from: "2026-10-01", to: "2026-10-15" }), []);
    expect(got.rows).toEqual([]);
  });
});
