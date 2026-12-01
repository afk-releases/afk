import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "./index";
import { TEST_DB } from "./test-store";

/**
 * The release train's reads ask for the builds they judge (AFK-8983): each
 * test seeds more builds than the newest 20 the train once read, with the
 * build it wants oldest, and shows the read still finds it.
 */
const T0 = Date.parse("2026-11-01T00:00:00.000Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

async function board() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  const product = await store.createProduct(`train ${randomUUID().slice(0, 8)}`);
  const build = (sha: string, state: string, min: number, more: { cell?: string; delivery?: string; endedMin?: number } = {}) =>
    conn.db
      .prepare("INSERT INTO release_builds (id, product_id, sha, cell_id, state, created_at, ended_at, delivery_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), product.id, sha, more.cell ?? "cell-a", state, at(min), state === "building" ? null : at(more.endedMin ?? min + 1), more.delivery ?? null);
  return { store, product, build };
}

describe("the release train's builds, past the newest 20", () => {
  it("reads the newest build of each state and the prepared one, whatever failed since", async () => {
    const { store, product, build } = await board();
    await build("prepared", "built", 0, { delivery: "d1" });
    await build("built", "built", 2);
    await build("building", "building", 4);
    for (let i = 0; i < 21; i++) await build(`failed-${i}`, "failed", 10 + i);
    const train = await store.trainBuilds(product.id);
    expect(train.map((b) => b.sha)).toEqual(["failed-20", "building", "built", "prepared"]);
    expect(train.find((b) => b.state === "built")?.sha).toBe("built");
    expect(train.find((b) => b.deliveryId)?.sha).toBe("prepared");
  });

  it("reads the releases a cell keeps, whatever other cells built since", async () => {
    const { store, product, build } = await board();
    await build("kept-1", "built", 0);
    await build("kept-2", "built", 2, { endedMin: 50 });
    for (let i = 0; i < 21; i++) await build(`other-${i}`, "built", 10 + i, { cell: "cell-b" });
    await build("failed", "failed", 40);
    expect((await store.builtInCell(product.id, "cell-a", 3)).map((b) => b.sha)).toEqual(["kept-2", "kept-1"]);
    expect((await store.builtInCell(product.id, "cell-b", 3)).map((b) => b.sha)).toEqual(["other-20", "other-19", "other-18"]);
  });
});
