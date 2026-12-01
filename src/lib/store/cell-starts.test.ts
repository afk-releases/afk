import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";

/** When each session last started in a cell (AFK-5153): what a kept transcript is read against. */
describe("a session's latest cell start", () => {
  it("is its newest cell_start, or its newest before a time, and absent where it has none", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    await conn.db.ready;
    const client = await store.createClient(`Acme ${Math.random()}`);
    const product = await store.createProduct(`Shop ${Math.random()}`, { clientId: client.id });
    const started = await store.createSession("product", product.id, "started");
    const never = await store.createSession("product", product.id, "never");
    await store.appendSessionEvent(started.id, "cell_start", { warm: false, pool: null, person: false, cell: "Cell" });
    await new Promise((r) => setTimeout(r, 20));
    const between = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 20));
    await store.appendSessionEvent(started.id, "user_input", { text: "hello", attachments: [] });
    await store.appendSessionEvent(started.id, "cell_start", { warm: false, pool: null, person: false, cell: "Cell" });
    const newest = await store.lastCellStartBySession([started.id, never.id]);
    expect(Object.keys(newest)).toEqual([started.id]);
    expect(Date.parse(newest[started.id])).toBeGreaterThan(Date.parse(between));
    const before = await store.lastCellStartBySession([started.id], between);
    expect(Date.parse(before[started.id])).toBeLessThan(Date.parse(between));
    expect(await store.lastCellStartBySession([])).toEqual({});
  });
});
