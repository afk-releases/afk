import { afterEach, describe, expect, it } from "vitest";
import { forgetKept, keep, KEPT_WAIT_MS } from "./releases-kept";
import { withRequestNote, type RequestNote } from "./request-note";
import { forgetKeptWarm, WARM_READ_MS, warmKept, warmKeptOnce, type KeptWarmWorld } from "./releases-warm";

afterEach(() => {
  forgetKept();
  forgetKeptWarm();
});

/** A stand-in world: the products, and what reading each does. */
function aWorld(products: string[], read: KeptWarmWorld["read"] = async () => {}) {
  const lines: string[] = [];
  const order: string[] = [];
  const world: KeptWarmWorld = {
    what: "Releases",
    products: async () => products,
    read: async (id, waitMs) => {
      order.push(`start ${id} ${waitMs}`);
      await read(id, waitMs);
      order.push(`end ${id}`);
    },
    now: () => 0,
    log: (line) => void lines.push(line),
  };
  return { world, lines, order };
}

/** A reading that takes `ms`, as Releases' does cold. */
const slowReleases = (id: string, ms: number, waitMs: number) =>
  keep({ key: `releases:${id}`, ttlMs: 60_000, read: () => new Promise((r) => setTimeout(() => r(`read ${id}`), ms)) }, waitMs);

describe("Releases read ahead (AFK-13204)", () => {
  it("reads each product's readings in turn, each to its end, and says what it read", async () => {
    const w = aWorld(["p1", "p2"], () => new Promise((r) => setTimeout(r, 5)));
    await warmKept(w.world);
    expect(w.order).toEqual([`start p1 ${WARM_READ_MS}`, "end p1", `start p2 ${WARM_READ_MS}`, "end p2"]);
    expect(w.lines).toEqual(["read Releases ahead for 2 products in 0 ms"]);
  });

  it("reads on past a product that fails, names it, and never rejects", async () => {
    const w = aWorld(["p1", "p2", "p3"], async (id) => {
      if (id === "p2") throw new Error("git timed out");
    });
    await expect(warmKept(w.world)).resolves.toBeUndefined();
    expect(w.order).toContain("start p3 30000");
    expect(w.lines).toEqual(["read Releases ahead for 2 of 3 products in 0 ms; not p2 (git timed out)"]);
  });

  it("says so where the products can't be listed, and never rejects", async () => {
    const w = aWorld([]);
    w.world.products = async () => {
      throw new Error("store down");
    };
    await expect(warmKept(w.world)).resolves.toBeUndefined();
    expect(w.lines).toEqual(["reading Releases ahead failed: store down"]);
  });

  it("reads once a process: a leader's warm-up after its standby's reads nothing again", async () => {
    const w = aWorld(["p1"]);
    await warmKeptOnce(w.world);
    await warmKeptOnce(w.world);
    expect(w.order).toEqual([`start p1 ${WARM_READ_MS}`, "end p1"]);
  });

  it("reads Releases, then Journeys, once a process, and names each in its own line (AFK-14385)", async () => {
    const releases = aWorld(["p1"]);
    const journeys = aWorld(["p1", "p2"]);
    journeys.world.what = "Journeys";
    const order: string[] = [];
    releases.world.log = journeys.world.log = (line) => void order.push(line);
    await warmKeptOnce(releases.world, journeys.world);
    await warmKeptOnce(releases.world, journeys.world);
    expect(order).toEqual(["read Releases ahead for 1 products in 0 ms", "read Journeys ahead for 2 products in 0 ms"]);
  });

  it("leaves a product's first look a reading kept, where without it the look waits for one cold", async () => {
    const cold: RequestNote = { statements: 0, bytes: null };
    const first = await withRequestNote(cold, () => slowReleases("p1", 50, 3_000));
    expect(first!.value).toBe("read p1");
    expect([...cold.keeps!.values()].map((k) => `${k.kind} ${k.why}${k.cold ? " cold" : ""}`)).toEqual(["releases never-read cold"]);
    expect([...cold.keeps!.values()][0].ms).toBeGreaterThanOrEqual(40);

    forgetKept();
    await warmKept(aWorld(["p1"], (id, waitMs) => slowReleases(id, 50, waitMs).then(() => {})).world);
    const warm: RequestNote = { statements: 0, bytes: null };
    const look = await withRequestNote(warm, () => slowReleases("p1", 50, KEPT_WAIT_MS));
    expect(look).toMatchObject({ value: "read p1", refreshing: false });
    expect(warm.keeps).toBeUndefined();
  });
});
