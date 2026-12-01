import { describe, expect, it, vi } from "vitest";
import type { ReleaseBuild } from "../domain/delivery-chains";
import { carrierRows, dropRows, dropSuperseded, RELEASE_DROP_AFTER_MS, RELEASE_DROP_SINCE_MS, releaseDropPlan } from "./release";
import { createProduct } from "../store/bound/products";
import { finishReleaseBuild, listReleaseBuilds, prepareReleaseBuild, startReleaseBuild } from "../store/bound/release-builds";

// The train taking superseded builds out of its cell's Zot (AFK-7309).
const ZOT = "zot.cell.example.test";
const MIN = 60_000;
const at = (min: number) => new Date(Date.UTC(2026, 10, 15, 12) + min * MIN).toISOString();
const hex = (n: number) => n.toString(16).padStart(6, "0") + "c".repeat(34);
const digest = (s: string) => `sha256:${Buffer.from(s).toString("hex").padEnd(64, "0").slice(0, 64)}`;

/** A build of commit `n` in cell `c`, started at minute `start` and ended `took` minutes later, or still building. */
function row(n: number, start: number, o: { took?: number | null; state?: ReleaseBuild["state"]; cell?: string; deliveryId?: string } = {}): ReleaseBuild {
  const sha = hex(n);
  const state = o.state ?? (o.took === null ? "building" : "built");
  const images = state === "built" ? Object.fromEntries(["hub", "runner"].map((name) => [name, { repository: `${ZOT}/release/${name}`, digest: digest(`${name}${n}`), tag: sha.slice(0, 12) }])) : {};
  return {
    id: `b${n}`,
    productId: "afk",
    sha,
    cellId: o.cell ?? "cell",
    state,
    images,
    chart: state === "built" ? { name: "afk-cell", version: "0.2.1", digest: digest(`tgz${n}`), manifest: digest(`chart${n}`), repository: `${ZOT}/release/charts/afk-cell` } : null,
    output: null,
    createdAt: at(start),
    endedAt: o.took === null ? null : at(start + (o.took ?? 6)),
    deployCommit: null,
    deliveryId: o.deliveryId ?? null,
  };
}

const none = { shas: new Set<string>(), digests: [] };

describe("which builds the train drops (AFK-7309)", () => {
  it("keeps the newest three built, the one under way and the one prepared, and drops the rest once 20 minutes have passed", () => {
    const rows = [row(1, 0, { deliveryId: "d" }), row(2, 6), row(3, 12, { state: "failed" }), row(4, 18), row(5, 24), row(6, 30), row(7, 36), row(8, 42, { took: null })];
    const { drop, args } = releaseDropPlan(rows, "cell", none, Date.parse(at(43)));
    // 7, 6 and 5 are the newest built; 4 ended at 24, under 20 minutes before 43; 1 is prepared.
    expect(drop.map((r) => r.id)).toEqual(["b2", "b3"]);
    expect(args.artefacts).toContainEqual({ repository: `${ZOT}/release/hub`, digest: digest("hub2"), tag: hex(2).slice(0, 12) });
    expect(args.artefacts).toContainEqual({ repository: `${ZOT}/release/charts/afk-cell`, digest: digest("chart2") });
    // A failed build names no digests, so it goes by its own tag in each release repository.
    expect(args.artefacts.filter((a) => a.tag === hex(3).slice(0, 12))).toEqual([
      { repository: `${ZOT}/release/hub`, tag: hex(3).slice(0, 12) },
      { repository: `${ZOT}/release/runner`, tag: hex(3).slice(0, 12) },
    ]);
    // What it keeps, by digest, so a dropped build sharing an unchanged image leaves it.
    for (const n of [1, 4, 5, 6, 7]) expect(args.keep).toContainEqual({ repository: `${ZOT}/release/runner`, digest: digest(`runner${n}`) });
    expect(args.keep).not.toContainEqual({ repository: `${ZOT}/release/runner`, digest: digest("runner2") });
  });

  it("keeps what an environment runs or a copy took, and a full copy's build, and drops nothing in another cell or already dropped", () => {
    const rows = [row(1, 0), row(2, 6), row(3, 12, { cell: "other" }), { ...row(4, 18), droppedAt: at(40) }, row(5, 24), row(6, 30), row(7, 36)];
    const inUse = { shas: new Set([hex(2)]), digests: [{ repository: `${ZOT}/release/default`, digest: digest("copy") }] };
    const { drop, args } = releaseDropPlan(rows, "cell", inUse, Date.parse(at(120)));
    expect(drop.map((r) => r.id)).toEqual(["b1"]);
    expect(args.keep).toContainEqual({ repository: `${ZOT}/release/hub`, digest: digest("hub2") });
    expect(args.keep).toContainEqual({ repository: `${ZOT}/release/default`, digest: digest("copy") });
  });

  it("keeps every row of a commit built again, and leaves builds Zot's retention has long since taken", () => {
    const rows = [row(1, 0, { state: "interrupted" }), row(1, 10), row(2, 20), row(3, 30), row(9, -400)];
    expect(releaseDropPlan(rows, "cell", none, Date.parse(at(100))).drop).toEqual([]);
  });

  /**
   * The cell's Zot at 15 Nov's pace: a build every 6 minutes for 4 hours,
   * each adding 2 GiB of blobs of its own. A build the train drops goes at
   * the drop. Any other goes, untagged, at the first hourly GC once it is
   * `zot.untaggedDelay` (3h) old, past `gcDelay` (1h) for its blobs; while a
   * keep tag names it, never. The quiet reading of 16 Nov at 07:07 UTC was
   * 41.1 GiB with the newest three built and the prepared release in it,
   * so 33.1 GiB is everything else. The disk is 62.8 GiB as `df` counts it.
   */
  function busyTrain(drops: boolean): number {
    const GIB = 2;
    const DISK = 62.8;
    const rows: ReleaseBuild[] = [row(0, -600, { deliveryId: "prepared" })];
    const gone = new Set<string>();
    let peak = 0;
    const held = (now: number) => {
      const keptByTag = new Set(
        rows
          .filter((r) => r.state === "built")
          .sort((a, b) => b.endedAt!.localeCompare(a.endedAt!))
          .slice(0, 3)
          .map((r) => r.id),
      );
      for (const r of rows) {
        if (gone.has(r.id) || keptByTag.has(r.id) || r.deliveryId || r.state === "building") continue;
        const hour = Math.ceil((Date.parse(r.endedAt!) + 3 * 60 * MIN - Date.parse(at(0))) / (60 * MIN)) * 60 * MIN + Date.parse(at(0));
        if (now >= hour) gone.add(r.id);
      }
      return 33.1 + GIB * rows.filter((r) => !gone.has(r.id)).length;
    };
    for (let n = 1; n <= 40; n++) {
      const start = (n - 1) * 6;
      rows.push(row(n, start, { took: null }));
      peak = Math.max(peak, held(Date.parse(at(start))));
      rows[rows.length - 1] = row(n, start);
      const end = Date.parse(at(start + 6));
      peak = Math.max(peak, held(end));
      if (drops) for (const d of releaseDropPlan(rows, "cell", none, end).drop) gone.add(d.id);
    }
    for (let m = 240; m <= 480; m += 6) peak = Math.max(peak, held(Date.parse(at(m))));
    return peak / DISK;
  }

  it("holds the cell's Zot under 80% at 15 Nov's pace, where Zot's retention alone fills it", () => {
    expect(RELEASE_DROP_AFTER_MS).toBe(20 * MIN);
    expect(busyTrain(true)).toBeLessThan(0.8);
    expect(busyTrain(false)).toBeGreaterThan(1);
  });
});

describe("dropping in the cell (AFK-7309)", () => {
  const world = (ask: (cell: string, task: { action: string; args: unknown }) => Promise<unknown>, marked: string[][]) => ({
    ask: ask as never,
    rows: async () => [row(1, 0), row(2, 6), row(3, 12), row(4, 18), row(5, 24)],
    of: async () => null,
    cellOf: async () => "cell",
    held: async () => none,
    mark: async (ids: string[]) => void marked.push(ids),
    now: () => Date.parse(at(60)),
  });

  it("asks the cell's agent once for every build it drops, and marks them dropped", async () => {
    const marked: string[][] = [];
    const asked: { action: string; args: unknown }[] = [];
    const line = await dropSuperseded({ id: "afk" } as never, world(async (_, t) => (asked.push(t), { manifests: 6, blobs: 20, bytes: 4 * 2 ** 30, kept: 0 }), marked));
    expect(asked.map((t) => t.action)).toEqual(["release-drop"]);
    expect(marked).toEqual([["b1", "b2"]]);
    expect(line).toMatch(/dropped 2 superseded releases .*: 6 manifests, 20 blobs, 4\.0 GB/);
  });

  it("marks nothing where the cell's agent predates the task, leaving them to Zot's retention", async () => {
    const marked: string[][] = [];
    const line = await dropSuperseded({ id: "afk" } as never, world(async () => Promise.reject(new Error("no such task: release-drop")), marked));
    expect(marked).toEqual([]);
    expect(line).toMatch(/predates release-drop/);
  });

  it("asks for an older commit in use the read missed, and keeps the digests its release names (AFK-8983)", async () => {
    const marked: string[][] = [];
    let args: { keep: { repository: string; digest: string }[] } | undefined;
    // b1 is dropped; a rehearsal pins commit 9, built long before the window, which shares b1's hub image.
    const pinned = { ...row(9, -600), images: { hub: row(1, 0).images.hub } };
    const line = await dropSuperseded({ id: "afk" } as never, {
      ...world(async (_, t) => ((args = t.args as never), { manifests: 1, blobs: 1, bytes: 0, kept: 1 }), marked),
      held: async () => ({ shas: new Set([hex(9)]), digests: [] }),
      of: async (sha: string) => (sha === hex(9) ? pinned : null),
    });
    expect(line).toMatch(/dropped/);
    expect(args!.keep).toContainEqual({ repository: `${ZOT}/release/hub`, digest: digest("hub1") });
  });
});

describe("the prepared release in the drop plan's rows (AFK-7866)", () => {
  it("keeps the prepared release's images with more than 200 newer builds in front of it", async () => {
    // Each build a second after the one before, by a set clock, so the cut at 200 falls between rows by construction.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let clock = Date.parse(at(0));
      const tick = () => vi.setSystemTime((clock += 1000));
      tick();
      const p = await createProduct(`drop prepared ${clock}`);
      const images = (n: number) => Object.fromEntries(["hub", "runner"].map((name) => [name, { repository: `${ZOT}/release/${name}`, digest: digest(`${name}${n}`), tag: hex(n).slice(0, 12) }]));
      const a = await startReleaseBuild({ productId: p.id, sha: hex(0), cellId: "cell" });
      await finishReleaseBuild(a.id, { state: "built", images: images(0) });
      await prepareReleaseBuild(a.id, { deployCommit: null, deliveryId: "d" });
      // Older than the drop window, so only the prepared read brings it (AFK-8983).
      clock += RELEASE_DROP_SINCE_MS;
      for (let n = 1; n <= 201; n++) {
        tick();
        const b = await startReleaseBuild({ productId: p.id, sha: hex(n), cellId: "cell" });
        // One well inside the newest 200 shares the prepared release's runner, an image that didn't change.
        await finishReleaseBuild(b.id, { state: "built", images: n === 100 ? { ...images(100), runner: images(0).runner } : images(n) });
      }
      const later = clock + RELEASE_DROP_AFTER_MS + MIN;
      expect((await listReleaseBuilds(p.id, { limit: 200 })).some((r) => r.id === a.id)).toBe(false);
      // Every build of the drop window (201 here), and the prepared one past it, oldest (AFK-8983).
      const rows = await dropRows(p.id, "cell", later);
      expect(rows).toHaveLength(202);
      expect(rows.at(-1)!.id).toBe(a.id);
      const { drop, args } = releaseDropPlan(rows, "cell", none, later);
      expect(drop.map((r) => r.id)).not.toContain(a.id);
      expect(drop.map((r) => r.sha)).toContain(hex(100));
      for (const name of ["hub", "runner"]) expect(args.keep).toContainEqual({ repository: `${ZOT}/release/${name}`, digest: digest(`${name}0`) });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the cell's newest three built and every build under way, however old, and no other build past the window (AFK-8983)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let clock = Date.parse(at(0));
      const tick = () => vi.setSystemTime((clock += 1000));
      const p = await createProduct(`drop kept ${clock}`);
      const build = async (n: number, state: "built" | "failed" | "building", cellId = "cell") => {
        tick();
        const b = await startReleaseBuild({ productId: p.id, sha: hex(n), cellId });
        if (state !== "building") await finishReleaseBuild(b.id, { state, images: {} });
        return b.id;
      };
      const old = [await build(1, "built"), await build(2, "built"), await build(3, "built"), await build(4, "built")];
      const under = await build(5, "building");
      const elsewhere = await build(6, "built", "cell-2");
      clock += RELEASE_DROP_SINCE_MS;
      for (let n = 10; n < 220; n++) await build(n, "failed");
      const ids = (await dropRows(p.id, "cell", clock)).map((r) => r.id);
      expect(ids).toHaveLength(210 + 4);
      expect(ids.slice(-4)).toEqual([under, old[3], old[2], old[1]]);
      expect(ids).not.toContain(old[0]);
      expect(ids).not.toContain(elsewhere);
    } finally {
      vi.useRealTimers();
    }
  });

  it("finds the cell's newest build that built or builds behind more failed and other cells' builds than it read before (AFK-8983)", async () => {
    const p = await createProduct(`carrier ${Date.now()}`);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let clock = Date.parse(at(0));
      const start = async (n: number, cellId = "cell") => {
        vi.setSystemTime((clock += 1000));
        return await startReleaseBuild({ productId: p.id, sha: hex(n), cellId });
      };
      const carrier = await start(1);
      await finishReleaseBuild(carrier.id, { state: "built", images: {} });
      for (let n = 2; n < 30; n++) {
        const b = await start(n, n % 2 ? "cell" : "cell-2");
        await finishReleaseBuild(b.id, { state: n % 2 ? "failed" : "built", images: {} });
      }
      expect((await carrierRows(p.id, "cell")).map((r) => r.id)).toEqual([carrier.id]);
      const building = await start(40);
      expect((await carrierRows(p.id, "cell")).map((r) => r.id)).toEqual([building.id]);
    } finally {
      vi.useRealTimers();
    }
  });
});
