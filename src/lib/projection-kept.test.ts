import { describe, expect, it } from "vitest";
import { cellUse, invalidateProjection, projectionAverages } from "./projection";
import { countStatements, inCountedCall } from "./store/connection";
import type { Averages } from "./projection-types";
import { openConnection, storeOver } from "./store";
import { TEST_DB } from "./store/test-store";

const NOW = Date.parse("2026-10-16T16:00:00.000Z");
const H = 3_600_000;
const MIN = 60_000;
const EMPTY = { done: [], inboxWaits: [], filerAnswers: [], askStays: [], wakes: [] };

/** A store whose record reads are counted, with the averages it keeps in its settings (AFK-5795). */
function aStore(kept: Map<string, Averages> = new Map()) {
  const s = {
    reads: 0,
    counted: [] as boolean[],
    kept,
    projectionRecords: async (ids: readonly string[]) => {
      s.reads++;
      s.counted.push(inCountedCall());
      return new Map(ids.map((id) => [id, EMPTY]));
    },
    keptAverages: async (ids: readonly string[]) => new Map(ids.flatMap((id) => (s.kept.has(id) ? [[id, s.kept.get(id)!] as const] : []))),
    keepAverages: async (id: string, a: Averages) => void s.kept.set(id, JSON.parse(JSON.stringify(a)) as Averages),
  };
  return s;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("the averages the store keeps (AFK-5795)", () => {
  it("keeps a good read in the store, and a server with nothing kept answers from it without reading the record", async () => {
    invalidateProjection(undefined, 0);
    const first = aStore();
    const good = await projectionAverages(first, "a", NOW);
    await settle();
    expect(first.kept.get("a")).toEqual(good);

    // A new leader: nothing in memory, the store's row 10 minutes old.
    invalidateProjection(undefined, 0);
    const next = aStore(first.kept);
    expect(await projectionAverages(next, "a", NOW + 10 * MIN)).toEqual(good);
    expect(next.reads).toBe(0);
    // Past its hour from its own reading, not this process's: still answered, and refreshed behind it.
    expect(await projectionAverages(next, "a", NOW + 61 * MIN)).toEqual(good);
    expect(next.reads).toBe(1);
  });

  it("reads the record where the store's reading is two hours old, or older than a forgetting", async () => {
    invalidateProjection(undefined, 0);
    const first = aStore();
    await projectionAverages(first, "a", NOW);
    await settle();

    invalidateProjection(undefined, 0);
    const late = aStore(new Map(first.kept));
    await projectionAverages(late, "a", NOW + 2 * H + 1);
    expect(late.reads).toBe(1);

    invalidateProjection(undefined, 0);
    const forgot = aStore(new Map(first.kept));
    invalidateProjection("a", NOW + 1);
    await projectionAverages(forgot, "a", NOW + 2 * MIN);
    expect(forgot.reads).toBe(1);
  });

  it("counts none of a refresh's statements in a look that finds the averages past their hour, and counts a cold read's", async () => {
    invalidateProjection(undefined, 0);
    const board = storeOver(openConnection(TEST_DB));
    const product = await board.createProduct(`Kept ${crypto.randomUUID()}`);
    const store = { projectionRecords: board.projectionRecords };
    const cold = await countStatements(() => projectionAverages(store, product.id, NOW));
    expect(cold.count).toBeGreaterThan(0);
    const past = await countStatements(() => projectionAverages(store, product.id, NOW + H + 1));
    // The refresh's statements, had they been the look's, land in its count as they run.
    await new Promise((r) => setTimeout(r, 500));
    expect(past.statements).toEqual([]);
  });

  it("refreshes a cell's use outside the look that finds it past its hour", async () => {
    invalidateProjection(undefined, 0);
    const counted: boolean[] = [];
    const store = {
      liveStretches: async () => {
        counted.push(inCountedCall());
        return [];
      },
    };
    await countStatements(() => cellUse(store, "cell", ["shop"], NOW));
    await settle();
    await countStatements(() => cellUse(store, "cell", ["shop"], NOW + H + 1));
    await settle();
    expect(counted).toEqual([true, false]);
  });
});
