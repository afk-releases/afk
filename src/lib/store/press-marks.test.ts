import { describe, expect, it, vi } from "vitest";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";
import { pressCount, personPressCount } from "../request-note";
import { withRequestNote, type RequestNote } from "../request-note";

/**
 * A person's press, as the store marks it (AFK-9105): a write committed in
 * a person's own request that is not a GET, or heard from the other
 * replica's NOTIFY saying so. The read memo's settle breaks on it.
 */
async function world() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  await conn.db.ready;
  return { conn, store };
}

const note = (source: RequestNote["source"], route: string): RequestNote => ({ source, route, statements: 0, bytes: null });
const as = <T>(n: RequestNote, fn: () => Promise<T>) => withRequestNote(n, fn);
const name = () => `Pressed ${Math.random().toString(36).slice(2)}`;

describe("a press", () => {
  it("is a person's write in a request that is not a GET", async () => {
    const { store } = await world();
    const [before, person] = [pressCount(), personPressCount()];
    await as(note("person", "POST /api/questions/[id]/answer"), () => store.createProduct(name()));
    expect(pressCount()).toBeGreaterThan(before);
    expect(personPressCount()).toBeGreaterThan(person);
  });

  it("is never the line's POST, a person's GET that writes, or a write outside any request", async () => {
    const { store } = await world();
    const before = pressCount();
    await as(note("line", "POST /api/mcp"), () => store.createProduct(name()));
    await as(note("person", "GET /api/status"), () => store.createProduct(name()));
    await store.createProduct(name());
    expect(pressCount()).toBe(before);
  });

  it("is marked inside a transaction only at its commit", async () => {
    const { conn, store } = await world();
    const before = pressCount();
    let during = -1;
    await as(note("person", "PATCH /api/products/[id]"), () =>
      conn.db.transaction(async () => {
        await store.createProduct(name());
        during = pressCount();
      })(),
    );
    expect(during).toBe(before);
    expect(pressCount()).toBeGreaterThan(before);
  });

  it("is heard from the other replica's NOTIFY, and a payload from the release before is none", async () => {
    const { conn } = await world();
    const before = pressCount();
    conn.db.heard(JSON.stringify({ from: "the other replica", tables: ["products"] }));
    expect(pressCount()).toBe(before);
    conn.db.heard(JSON.stringify({ from: "the other replica", tables: ["products"], press: true }));
    expect(pressCount()).toBe(before + 1);
  });
});

describe("the press counts across two copies of their module", () => {
  it("are one count", async () => {
    const before = pressCount();
    vi.resetModules();
    const copy = await import("../request-note");
    copy.notePress();
    expect(pressCount()).toBe(before + 1);
    expect(copy.pressCount()).toBe(pressCount());
  });
});
