import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { MainReading } from "../domain/code-health";
import type { Product, ProductRepo } from "../domain/products";
import { runLocally } from "./local-pod.fixture";

/** The daily reading of each repo at main whole (AFK-11278). */

vi.mock("../check-place", async (actual) => ({
  ...(await actual<typeof import("../check-place")>()),
  placeFor: () => ({ where: "cell", readReport: async (ctx: { clone: string; tree?: { sha: string } }, _file: unknown, check: { run: string; report: string }) => runLocally(ctx.clone, ctx.tree!.sha, check) }),
}));

const world = vi.hoisted(() => ({ products: [] as unknown[] }));
vi.mock("../store/bound/products", async (actual) => ({
  ...(await actual<typeof import("../store/bound/products")>()),
  listProducts: async (status?: string) => (world.products as { status: string }[]).filter((p) => !status || p.status === status),
}));
vi.mock("../store/bound/code-health-readings", async () => {
  const { openStore } = await import("../store");
  const { TEST_DB } = await import("../store/test-store");
  return openStore(TEST_DB);
});

const store = await import("../store/bound/code-health-readings");
const { HUB_SIDE_MS, MAIN_SWEEP_MS, mainCodeHealthClock, mainDue, mainSweepTick, READING_BOUND_MS, readMain, retryAfterMs, STALE_WHY } = await import("./main-sweep");
const { CODE_HEALTH_ROOM_MS } = await import("./repo");
const { READING_POD } = await import("./reading");

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const H = 3_600_000;
const NOW = new Date("2026-11-27T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const reading = (over: Partial<MainReading> & Pick<MainReading, "state">): MainReading =>
  ({ id: "r", productId: "p", repo: "app", startedAt: ago(0), endedAt: null, sha: "abc", failures: 0, ...over }) as MainReading;

describe("mainDue", () => {
  it("reads a repo never read, and one whose main moved once its kept reading is a day old", () => {
    expect(mainDue(undefined, "abc", NOW)).toBe("read");
    const read = (age: number) => reading({ state: "read", startedAt: ago(age), counts: {} as never });
    expect(mainDue(read(24 * H), "def", NOW)).toBe("read");
    expect(mainDue(read(24 * H - 1), "def", NOW)).toBeNull();
    expect(mainDue(read(48 * H), "abc", NOW)).toBeNull();
    // A main the bare couldn't name counts as moved.
    expect(mainDue(read(24 * H), null, NOW)).toBe("read");
  });

  it("leaves a running reading alone until its mark is older than the reading's own bound", () => {
    expect(READING_BOUND_MS).toBe(CODE_HEALTH_ROOM_MS + READING_POD.whole.timeoutMs + HUB_SIDE_MS);
    expect(READING_BOUND_MS).toBe(20 * 60_000);
    expect(mainDue(reading({ state: "running", startedAt: ago(READING_BOUND_MS - 1) }), "def", NOW)).toBeNull();
    expect(mainDue(reading({ state: "running", startedAt: ago(READING_BOUND_MS) }), "def", NOW)).toBe("stale");
  });

  it("tries a failed repo again after an hour, the gap doubling with each failure in a row up to a day", () => {
    expect([1, 2, 3, 4, 5, 6, 9].map((n) => retryAfterMs(n) / H)).toEqual([1, 2, 4, 8, 16, 24, 24]);
    const failed = (failures: number, endedAgo: number) => reading({ state: "failed", why: "x", failures, startedAt: ago(endedAgo + 60_000), endedAt: ago(endedAgo) });
    expect(mainDue(failed(1, H - 1), "abc", NOW)).toBeNull();
    expect(mainDue(failed(1, H), "abc", NOW)).toBe("read");
    expect(mainDue(failed(3, 4 * H - 1), "abc", NOW)).toBeNull();
    expect(mainDue(failed(3, 4 * H), "abc", NOW)).toBe("read");
    expect(mainDue(failed(8, 24 * H), "abc", NOW)).toBe("read");
  });
});

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const ifs = (name: string, n: number) => `export function ${name}(a: number) {\n${Array.from({ length: n }, (_, i) => `  if (a === ${i}) a++;`).join("\n")}\n  return a;\n}\n`;

function fixture(status: "active" | "archived" = "active") {
  const checkout = mkdtempSync(path.join(tmpdir(), "afk-main-reading-"));
  dirs.push(checkout);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const commit = (files: Record<string, string>, message: string) => {
    for (const [f, text] of Object.entries(files)) writeFileSync(path.join(checkout, f), text);
    git("add", "-A");
    git(...AUTHOR, "commit", "-qm", message);
  };
  commit({ "a.ts": ifs("big", 12) + ifs("small", 1), "b.ts": ifs("other", 12), "notes.md": "words\n", "tool.hs": "main = putStrLn \"x\"\n" }, "first\n\nAfk-Todo: AFK-1\nAfk-Session: s1");
  commit({ "a.ts": ifs("big", 13) + ifs("small", 1) }, "second\n\nAfk-Todo: AFK-2\nAfk-Session: s2");
  commit({ "a.ts": ifs("big", 13) + ifs("small", 2) }, "by hand");
  const slug = `main-${Math.random().toString(36).slice(2)}`;
  const repo = { name: "app", localPath: checkout } as unknown as ProductRepo;
  const product = { id: `p-${slug}`, name: "Fixture", slug, status, clientId: "c", repos: [repo] } as unknown as Product;
  // The commits are stamped by git's own clock, which a test's moved clock doesn't move, so a reading's 28 days count from the last of them.
  return { product, repo, sha: git("rev-parse", "HEAD"), committedAt: new Date(git("log", "-1", "--format=%cI")) };
}

describe("readMain", () => {
  it("reads a fixture repo at main whole and keeps its counts and hotspots", async () => {
    const { product, repo, sha, committedAt } = fixture();
    const m1 = `m1-${product.slug}`;
    await store.startMainReading({ id: m1, productId: product.id, repo: "app", at: NOW.toISOString() });
    await readMain(product, repo, m1, committedAt);
    const [kept] = await store.mainReadings(product.id, ago(H));
    expect(kept).toMatchObject({ id: m1, state: "read", sha, failures: 0 });
    if (kept.state !== "read") throw new Error("not read");
    expect(kept.counts).toMatchObject({
      filesRead: 2,
      filesUnread: 1,
      functionsRead: 3,
      functionsPast: 2,
      // Each file's average complexity is past its limit too.
      filesPast: 2,
      changedWithFindings: 2,
      filesWithFindings: 2,
      // a.ts: one function and its own figure past a limit, three landings (two pairs and a commit by hand); b.ts: the same, one landing.
      hotspots: [
        { path: "a.ts", functions: 1, ownFigures: 1, landings: 3 },
        { path: "b.ts", functions: 1, ownFigures: 1, landings: 1 },
      ],
    });
  });

  it("keeps a reading that couldn't run as failed, with why", async () => {
    const { product, repo, committedAt } = fixture();
    const m2 = `m2-${product.slug}`;
    // A product whose repo has no checkout to read from has no main on its bare.
    const gone = { ...repo, localPath: path.join(tmpdir(), "afk-none-here") } as ProductRepo;
    await store.startMainReading({ id: m2, productId: product.id, repo: "app", at: NOW.toISOString() });
    await readMain(product, gone, m2, committedAt);
    expect(await store.mainReadings(product.id, ago(H))).toMatchObject([{ id: m2, state: "failed", why: "app has no main to read", failures: 1 }]);
  });
});

describe("mainSweepTick", () => {
  it("ticks on the hub's leader alone, first a sweep's length after the lead, once the cells have reported", () => {
    expect(mainCodeHealthClock).toMatchObject({ on: "hub", everyMs: MAIN_SWEEP_MS, first: MAIN_SWEEP_MS });
  });

  it("marks each due repo of an active product running, starts its reading without waiting on it, and starts none twice", async () => {
    const a = fixture();
    const archived = fixture("archived");
    world.products = [a.product, archived.product];
    const started: string[] = [];
    // A reading that never ends, as one waiting for room in its cell: the tick still returns.
    const never = async (p: Product, r: ProductRepo, id: string) => {
      started.push(`${p.slug}/${r.name}/${id}`);
      await new Promise(() => {});
    };
    expect(await mainSweepTick(NOW, never)).toEqual([`${a.product.slug}/app`]);
    expect(await store.mainReadings(a.product.id, ago(H))).toMatchObject([{ state: "running", startedAt: NOW.toISOString() }]);
    expect(await mainSweepTick(new Date(NOW.getTime() + 10 * 60_000), never)).toEqual([]);
    expect(started).toHaveLength(1);
    expect(await store.mainReadings(archived.product.id, ago(H))).toEqual([]);
  });

  it("fails a running mark past its bound with why, and tries the repo again an hour on", async () => {
    const a = fixture();
    world.products = [a.product];
    await store.startMainReading({ id: "left", productId: a.product.id, repo: "app", at: NOW.toISOString() });
    const none = async () => {};
    const later = (ms: number) => new Date(NOW.getTime() + ms);
    expect(await mainSweepTick(later(READING_BOUND_MS - 1), none)).toEqual([]);
    expect(await mainSweepTick(later(READING_BOUND_MS), none)).toEqual([]);
    expect(await store.mainReadings(a.product.id, ago(H))).toMatchObject([{ id: "left", state: "failed", why: STALE_WHY, failures: 1, endedAt: later(READING_BOUND_MS).toISOString() }]);
    expect(await mainSweepTick(later(READING_BOUND_MS + H - 1), none)).toEqual([]);
    expect(await mainSweepTick(later(READING_BOUND_MS + H), none)).toEqual([`${a.product.slug}/app`]);
  });

  it("doubles the gap after each failure in a row, and a reading that finishes resets it", async () => {
    const a = fixture();
    world.products = [a.product];
    let t = NOW.getTime();
    let ids: string[] = [];
    const fails = async (_p: Product, _r: ProductRepo, id: string) => void ids.push(id);
    const tick = async () => (await mainSweepTick(new Date(t), fails)).length;
    const settle = async (ok: boolean) => {
      for (const id of ids) ok ? await store.keepMainReading(id, new Date(t).toISOString(), "abc", { filesRead: 0, filesUnread: 0, functionsRead: 0, functionsPast: 0, filesPast: 0, changedWithFindings: 0, filesWithFindings: 0, hotspots: [], peakBytes: null }) : await store.failMainReading(id, new Date(t).toISOString(), "no room");
      ids = [];
    };
    expect(await tick()).toBe(1);
    await settle(false);
    for (const gap of [1, 2, 4]) {
      t += gap * H - 1;
      expect(await tick()).toBe(0);
      t += 1;
      expect(await tick()).toBe(1);
      await settle(false);
    }
    expect((await store.latestMainReadings()).find((r) => r.productId === a.product.id)).toMatchObject({ failures: 4 });
    t += 8 * H;
    expect(await tick()).toBe(1);
    await settle(true);
    expect((await store.latestMainReadings()).find((r) => r.productId === a.product.id)).toMatchObject({ state: "read", failures: 0 });
    // Kept: the next reading waits a day and a moved main, so the bare's main (none here) reads as moved.
    t += 24 * H - 1;
    expect(await tick()).toBe(0);
    t += 1;
    expect(await tick()).toBe(1);
  });
});
