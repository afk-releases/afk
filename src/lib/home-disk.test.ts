import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listAlertGroupStates, listAlertSources, markAlertGroupWoken, recordAlertReading, upsertAlertSource } from "@/lib/store/bound/alert-poll";
import { createProduct, listProducts, setProductRole } from "@/lib/store/bound/products";
import { sweepAlertPoll, type AlertPollWorld } from "./alert-poll-sweep";
import {
  type Growth,
  growthDue,
  HOME_DISK_ALERT_PCT,
  HOME_DISK_GROUP_KEY,
  HOME_DISK_SILENT_MS,
  HOME_GROWTH_MS,
  homeDisk,
  homeDiskReadings,
  readHomeDisk,
  readHomeGrowth,
  sweepHomeDisk,
} from "./home-disk";

const GiB = 2 ** 30;
const T0 = new Date("2026-11-18T04:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const min = (m: number) => at(m * 60_000);
const PATH = "/data";

const g = globalThis as unknown as { __afkHomeDisk?: unknown; __afkHomeGrowth?: unknown };
afterEach(() => {
  delete g.__afkHomeDisk;
  delete g.__afkHomeGrowth;
  vi.useRealTimers();
});

/** A statfs as afk-devsquad's 128 GiB afk-home answers it: `available` GiB left to an unprivileged writer, `reserve` more to root, in 4 KiB blocks. */
const statfs =
  (available: number, { reserve = 0, files = 8_000_000, ffree = 7_000_000 } = {}) =>
  async () => ({ bsize: 4096, blocks: (128 * GiB) / 4096, bfree: ((available + reserve) * GiB) / 4096, bavail: (available * GiB) / 4096, files, ffree });
const missing = async () => {
  throw Object.assign(new Error(`ENOENT: no such file or directory, statfs '${PATH}'`), { code: "ENOENT" });
};
const GROWTH: Growth = {
  at: T0.toISOString(),
  repos: [
    { path: "afk/afk.git", bytes: 1.6 * GiB },
    { path: "fixture/app.git", bytes: 12 * 2 ** 20 },
  ],
  folders: [
    { path: "/data/afk/git", bytes: 1.7 * GiB },
    { path: "/data/afk/cells", bytes: 900 * 2 ** 20 },
  ],
};

describe("the hub's home volume (AFK-4669)", () => {
  it("is one group, bad from 80% with the root reserve counted full, and says the route", async () => {
    // 30 GiB left, 6 more reserved for root: 98 of 128 used is 77%, where df would say 72%.
    await readHomeDisk(PATH, T0, statfs(30, { reserve: 6 }));
    const [ok] = homeDiskReadings(homeDisk(), T0);
    expect(ok).toMatchObject({ groupKey: HOME_DISK_GROUP_KEY, label: "The hub's home volume 77% full", bad: false });
    expect(ok.details).toMatchObject({ path: PATH, percent: 77, threshold: HOME_DISK_ALERT_PCT, used: "98.0 GiB", free: "30.0 GiB", size: "128.0 GiB", grew: null });

    const runbook = String(ok.details?.runbook);
    expect(runbook).toMatch(/`server\.storage`[^]*`server\.sharedHome\.storage` in nfs mode[^]*online, with no stop/);
    expect(runbook).toMatch(/`hub` delivery, on the user's card/);
    // The stop is the user's, only where the size didn't move, and back to the release's count, never a fixed one.
    expect(runbook).toMatch(/Where it moved, the grow is done, and nobody stops anything/);
    expect(runbook).toMatch(/still reads the old size[^]*scales Deployment afk-hub to 0[^]*VolumeAttachment is gone[^]*release's `server\.replicas`/);
    expect(runbook).toMatch(/\*Always the user's own hand\*/);
    expect(runbook).not.toMatch(/back to 2/);
    expect(runbook).toMatch(/transcripts leave only as the record's retention ages them out, a setting that is the user's/);

    // 25 GiB left of 128 is 81%: past the line.
    await readHomeDisk(PATH, min(5), statfs(25));
    expect(homeDiskReadings(homeDisk(), min(5))[0]).toMatchObject({ label: "The hub's home volume 81% full", bad: true });
  });

  it("reads bad where the inodes run short, whatever the bytes", async () => {
    await readHomeDisk(PATH, T0, statfs(100, { files: 8_000_000, ffree: 1_000_000 }));
    expect(homeDiskReadings(homeDisk(), T0)[0]).toMatchObject({ label: "The hub's home volume 22% full, inodes 88%", bad: true, details: { inodesPercent: 88 } });
  });

  it("says nothing before the volume has had its time, keeps its last figures, and reads its silence as bad after", async () => {
    expect(homeDiskReadings(null, T0)).toEqual([]);
    await readHomeDisk(PATH, T0, missing);
    expect(homeDiskReadings(homeDisk(), at(HOME_DISK_SILENT_MS - 1))).toEqual([]);
    const [silent] = homeDiskReadings(homeDisk(), at(HOME_DISK_SILENT_MS));
    expect(silent).toMatchObject({ groupKey: HOME_DISK_GROUP_KEY, label: "The hub's home volume unread since 2026-11-18 04:00 UTC", bad: true });
    expect(silent.details).toMatchObject({ lastReadAt: null, error: expect.stringMatching(/ENOENT/) });
    expect(String(silent.details?.runbook)).toMatch(/AFK_HOME_DISK_PATH/);

    delete g.__afkHomeDisk;
    await readHomeDisk(PATH, T0, statfs(60));
    await readHomeDisk(PATH, min(5), missing);
    expect(homeDiskReadings(homeDisk(), min(25))[0].bad).toBe(false);
    expect(homeDiskReadings(homeDisk(), at(HOME_DISK_SILENT_MS + 1))[0]).toMatchObject({ label: "The hub's home volume unread since 2026-11-18 04:00 UTC", details: { lastReadAt: T0.toISOString() } });

    delete g.__afkHomeDisk;
    await readHomeDisk(undefined, T0, statfs(60));
    expect(homeDisk()).toMatchObject({ error: "no volume is named", last: null });
  });

  it("reads a first statfs that never returns as silence once its time is up", async () => {
    void sweepHomeDisk(T0, { path: PATH, statfs: () => new Promise(() => {}) });
    expect(homeDiskReadings(homeDisk(), at(HOME_DISK_SILENT_MS - 1))).toEqual([]);
    expect(homeDiskReadings(homeDisk(), at(HOME_DISK_SILENT_MS))[0]).toMatchObject({
      groupKey: HOME_DISK_GROUP_KEY,
      label: "The hub's home volume unread since 2026-11-18 04:00 UTC",
      bad: true,
      details: { lastReadAt: null },
    });
  });

  it("counts what grew hourly and at the reading that crosses the line, never every reading, and one count at a time", async () => {
    const counts: string[] = [];
    let release = () => {};
    const growth = (v: string) => {
      counts.push(v);
      return new Promise<Growth>((resolve) => (release = () => resolve(GROWTH)));
    };
    const sweep = (m: number, available: number) => sweepHomeDisk(min(m), { path: PATH, statfs: statfs(available), growth });

    // The first reading counts; the count is slow, and the next reading neither waits for it nor starts another.
    const first = await sweep(0, 60);
    expect(counts).toHaveLength(1);
    expect(await sweep(5, 60)).toBeNull();
    expect(homeDisk()?.last?.at).toBe(min(5).toISOString());
    release();
    await first?.counting;
    expect(homeDiskReadings(homeDisk(), min(5))[0].details?.grew).toEqual({
      countedAt: T0.toISOString(),
      repos: ["afk/afk.git 1.6 GiB", "fixture/app.git 12 MiB"],
      folders: ["/data/afk/git 1.7 GiB", "/data/afk/cells 900 MiB"],
    });

    // Under the line, nothing until the hour.
    for (const m of [10, 15, 25]) expect(await sweep(m, 60)).toBeNull();
    // Crossing counts at once, and only once while it stays bad.
    const crossed = await sweep(30, 20);
    expect(crossed).not.toBeNull();
    release();
    await crossed?.counting;
    for (const m of [35, 40, 85]) expect(await sweep(m, 20)).toBeNull();
    expect(counts).toHaveLength(2);
    // An hour on from the crossing, still bad, it counts again.
    const hourly = await sweep(90, 20);
    expect(hourly).not.toBeNull();
    release();
    await hourly?.counting;
    expect(counts).toHaveLength(3);
    expect(growthDue(homeDisk()!, at(90 * 60_000 + HOME_GROWTH_MS - 1))).toBe(false);
    expect(growthDue(homeDisk()!, at(90 * 60_000 + HOME_GROWTH_MS))).toBe(true);
    expect(growthDue({ ...homeDisk()!, last: null }, min(500))).toBe(false);
  });

  it("says why a count failed, and keeps reading", async () => {
    const counting = await sweepHomeDisk(T0, { path: PATH, statfs: statfs(60), growth: async () => Promise.reject(new Error("du: timed out")) });
    await counting?.counting;
    expect(homeDiskReadings(homeDisk(), T0)[0].details).toMatchObject({ grew: null, grewError: "du: timed out" });
  });

  it("counts each bare repo and each folder at the top of the volume, afk's home opened one level, with du", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "home-disk-"));
    try {
      const file = (p: string, bytes: number) => {
        mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
        writeFileSync(path.join(root, p), Buffer.alloc(bytes, 1));
      };
      file("afk/git/afk/afk.git/objects/pack/pack-1.pack", 3 * 2 ** 20);
      file("afk/git/afk/afk-deploy.git/objects/pack/pack-1.pack", 1 * 2 ** 20);
      file("afk/git/fixture/notes.txt", 10);
      file("afk/cells/transcripts/s1/c1.jsonl", 2 * 2 ** 20);
      file("secrets/key", 100);
      file("home/.afk/x", 100);
      symlinkSync("/", path.join(root, "afk/elsewhere"));

      const g = await readHomeGrowth(root, T0, undefined, path.join(root, "afk"), path.join(root, "afk/git"));
      expect(g.repos.map((c) => c.path)).toEqual(["afk/afk.git", "afk/afk-deploy.git"]);
      expect(g.repos[0].bytes).toBeGreaterThanOrEqual(3 * 2 ** 20);
      // afk's home opened one level, the rest whole, largest first; the symlink isn't followed.
      expect(g.folders.map((c) => path.relative(root, c.path))).toEqual(["afk/git", "afk/cells", "home", "secrets"]);
      expect(g.folders.some((c) => c.path.endsWith("elsewhere"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("wakes the ops manager once the volume crosses the line, and again when it comes back", async () => {
    const product = await createProduct(`home volume ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "hub_server", label: "The hub's server processes" });
    const woken: string[] = [];
    const w: AlertPollWorld = {
      listActiveProducts: async () => (await listProducts("active")).filter((p) => p.id === product.id),
      listAlertSources,
      listAlertGroupStates,
      recordAlertReading,
      markAlertGroupWoken,
      collect: async () => homeDiskReadings(homeDisk(), new Date()),
      tell: async (_productId, say, settled) => {
        const said = await say(null);
        if (!said) return { dropped: true };
        woken.push(String(said.message));
        const r = { woke: `s${woken.length}` };
        await settled(r);
        return r;
      },
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    const sweep = async (m: number) => {
      vi.setSystemTime(min(m));
      await sweepAlertPoll(min(m), w);
    };
    const state = async () => (await listAlertGroupStates(product.id)).find((s) => s.sourceId === source.id && s.groupKey === HOME_DISK_GROUP_KEY);

    await readHomeDisk(PATH, T0, statfs(60));
    await sweep(0);
    await sweep(5);
    expect(await state()).toMatchObject({ state: "ok", lastWokenState: null });
    expect(woken).toEqual([]);

    // A repack's cruft pack beside its old copy takes it past 80%: bad once it persists, and one wake.
    await readHomeDisk(PATH, min(10), statfs(20));
    for (const m of [10, 15, 20, 25]) await sweep(m);
    expect(await state()).toMatchObject({ state: "bad", lastWokenState: "bad", label: "The hub's home volume 85% full" });
    expect(woken).toHaveLength(1);

    // The old pack goes: it comes back, and the ops manager hears so once.
    await readHomeDisk(PATH, min(30), statfs(40));
    for (const m of [30, 35, 40]) await sweep(m);
    expect(await state()).toMatchObject({ state: "ok", lastWokenState: "ok" });
    expect(woken).toHaveLength(2);
  });
});
