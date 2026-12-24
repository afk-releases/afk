import { describe, expect, it, onTestFinished, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { type LandingFlag } from "./domain/delivery-chains";
import { type RoleJob } from "./domain/jobs";
import { type Product } from "./domain/products";
import { BY_HUMAN } from "./domain/todos";
import { checkLandingSpeed, dayWindowAt, declaredCheckIn, DOMINATES, dominantOf, FLOOR, overBy, readLandingSpeed, stillPast, flagKey, judge, risingFiles, slowestFiles, windowsAt, type Figures, type LandingSpeedWorld, queueRose } from "./landing-speed";
import type { TellFlag, QueueRise } from "./landing-speed-types";
import { checksIn, landingsByRepoIn, slowestTenthShare, type CheckFigure, type PlaceFigure } from "./line-speed";
import { parseTestReport, testsRan } from "./test-report";
import { podEndWords } from "./check-place/line-lost";
import { countStatements } from "./store/connection";
import { landingSpeedTask } from "./wakes";
import { parseChecks, reportRefusal, type Check } from "./checks";
import { openConnection, storeOver } from "./store";
import { TEST_DB } from "./store/test-store";

// The board tests write a few hundred landings and check runs each.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

/**
 * The landing-speed reading (AFK-2359): each product's landings and checks
 * judged against its own past and its signed targets, kept as flags, told
 * once, and shown on *Worth a look*.
 */

const M = 60_000;
const H = 3_600_000;
const NOW = new Date("2026-11-20T12:00:00.000Z");
const THIS_WEEK = "2026-11-13T12:00:00.000Z";

describe("the windows", () => {
  it("are the trailing week, the week before and four weeks earlier", () => {
    const [week, before, four] = windowsAt(NOW);
    expect(week).toEqual({ from: new Date("2026-11-13T12:00:00.000Z"), to: NOW });
    expect(before).toEqual({ from: new Date("2026-11-06T12:00:00.000Z"), to: new Date("2026-11-13T12:00:00.000Z") });
    expect(four).toEqual({ from: new Date("2026-10-23T12:00:00.000Z"), to: new Date("2026-10-30T12:00:00.000Z") });
  });
});

/** Figures for one product's repo `app` in each of the three windows: null leaves a window empty. */
function figures(
  windows: ({ landed?: number; landMs?: number | null; queueMs?: number; checks?: Partial<CheckFigure>[] } | null)[],
  productId = "p",
): Figures {
  return {
    landings: windows.map((w) =>
      w && w.landed !== undefined
        ? [{ productId, repo: "app", landed: w.landed, conflict: 0, failed: 0, landToLandedMs: w.landMs ?? null, landToLandedP90Ms: w.landMs ?? null, queueMs: w.queueMs ?? M, queueP90Ms: w.queueMs ?? M, runMs: null, runP90Ms: null }]
        : [],
    ),
    checks: windows.map((w) => ({
      checks: (w?.checks ?? []).map((c) => ({
        productId,
        repo: "app",
        name: "suite",
        runs: 20,
        passed: 20,
        lost: 0,
        interrupted: 0,
        killed: 0,
        killedLimit: null,
        medianMs: 5 * M,
        testFiles: null,
        kinds: { selected: null, whole: null },
        tests: null,
        loading: null,
        untimed: null,
        memory: null,
        cells: [],
        steps: null,
        pressure: null,
        ...c,
      })),
      slowest: null,
      setups: [],
    })),
  };
}

const P = [{ id: "p", targets: null }];
const kinds = (j: ReturnType<typeof judge>) => j.findings.map((f) => `${f.measure}:${f.check}:${f.basis}`);

describe("judging against its own past", () => {
  it("flags a median more than a fifth above the week before or four weeks earlier, and not one a fifth above", () => {
    expect(kinds(judge(P, figures([{ landed: 12, landMs: 7.3 * M }, { landed: 12, landMs: 6 * M }, { landed: 12, landMs: 6 * M }]), null))).toEqual([
      "landing::week_before",
      "landing::four_weeks",
    ]);
    expect(judge(P, figures([{ landed: 12, landMs: 7.2 * M }, { landed: 12, landMs: 6 * M }, null]), null).findings).toEqual([]);
    const slow = judge(P, figures([{ checks: [{ medianMs: 8.4 * M }] }, { checks: [{ medianMs: 6.9 * M }] }, { checks: [{ medianMs: 5.6 * M }] }]), null);
    expect(slow.findings).toEqual([
      { productId: "p", repo: "app", check: "suite", measure: "check", basis: "week_before", now: 8.4 * M, than: 6.9 * M },
      { productId: "p", repo: "app", check: "suite", measure: "check", basis: "four_weeks", now: 8.4 * M, than: 5.6 * M },
    ]);
  });

  it("doesn't judge a landing under a minute this week against its past, and judges one from a minute up (AFK-3381)", () => {
    const S = 1_000;
    // afk-deploy on 8 Nov: 32.7 s against 8.6 s the week before and 4.2 s four weeks earlier.
    expect(judge(P, figures([{ landed: 53, landMs: 32.7 * S }, { landed: 40, landMs: 8.6 * S }, { landed: 40, landMs: 4.2 * S }]), null).findings).toEqual([]);
    expect(judge(P, figures([{ landed: 12, landMs: 59.9 * S }, { landed: 12, landMs: 6 * S }, null]), null).findings).toEqual([]);
    expect(judge(P, figures([{ landed: 12, landMs: 1.5 * M }, { landed: 12, landMs: 1 * M }, null]), null).findings).toEqual([
      { productId: "p", repo: "app", measure: "landing", check: "", basis: "week_before", now: 1.5 * M, than: 1 * M },
    ]);
    // 25 Oct's waits for room: 54 s against 6 s goes untold under the floor, by design.
    expect(judge(P, figures([{ landed: 12, landMs: 54 * S }, { landed: 12, landMs: 6 * S }, null]), null).findings).toEqual([]);
    // A signed target judges any median.
    const targets = { landingMs: 20 * S, checkMs: {}, lost: {} };
    expect(kinds(judge([{ id: "p", targets }], figures([{ landed: 12, landMs: 32.7 * S }, { landed: 12, landMs: 8.6 * S }, null]), null))).toEqual(["landing::target"]);
  });

  it("judges nothing in a window with fewer than 10 landings, or 10 runs of a check", () => {
    expect(judge(P, figures([{ landed: 9, landMs: 20 * M }, { landed: 12, landMs: 6 * M }, null]), null).findings).toEqual([]);
    expect(judge(P, figures([{ landed: 12, landMs: 20 * M }, { landed: 9, landMs: 6 * M }, null]), null).findings).toEqual([]);
    expect(judge(P, figures([{ checks: [{ passed: 9, medianMs: 20 * M }] }, { checks: [{}] }, null]), null).findings).toEqual([]);
    expect(judge(P, figures([{ checks: [{ runs: 9, passed: 9, lost: 5 }] }, { checks: [{}] }, null]), null).findings).toEqual([]);
  });

  it("doesn't judge a check under a minute this week for time, and judges one that crossed a minute", () => {
    expect(judge(P, figures([{ checks: [{ medianMs: 55_000 }] }, { checks: [{ medianMs: 10_000 }] }, null]), null).findings).toEqual([]);
    expect(kinds(judge(P, figures([{ checks: [{ medianMs: 80_000 }] }, { checks: [{ medianMs: 40_000 }] }, null]), null))).toEqual([
      "check:suite:week_before",
    ]);
  });

  it("flags a lost share only where it rose a fifth and at least 2 points, whatever the check's time", () => {
    // 15% from 10%: up a half and 5 points.
    expect(kinds(judge(P, figures([{ checks: [{ lost: 3, medianMs: 1000 }] }, { checks: [{ lost: 2, medianMs: 1000 }] }, null]), null))).toEqual([
      "lost:suite:week_before",
    ]);
    // 1.3% from 1%: up 30% but under a point.
    expect(judge(P, figures([{ checks: [{ runs: 1000, lost: 13 }] }, { checks: [{ runs: 1000, lost: 10 }] }, null]), null).findings).toEqual([]);
    // 6% from 4.5%: up a third but 1.5 points.
    expect(judge(P, figures([{ checks: [{ runs: 200, lost: 12 }] }, { checks: [{ runs: 200, lost: 9 }] }, null]), null).findings).toEqual([]);
    // 2.5% from none: 2.5 points.
    expect(kinds(judge(P, figures([{ checks: [{ runs: 40, lost: 1 }] }, { checks: [{ runs: 40, lost: 0 }] }, null]), null))).toEqual([
      "lost:suite:week_before",
    ]);
  });

  it("judges a lost share over the product's own runs, none afk interrupted (AFK-3217)", () => {
    // The shape AFK-3217 met: 2 of 42 runs this week, 2 of 84 the week before.
    const week = (interrupted: number) => [{ checks: [{ runs: 42, passed: 38, lost: 2, interrupted }] }, { checks: [{ runs: 84, passed: 80, lost: 2, interrupted }] }, null];
    // Timed out, the product's own: 4.8% from 2.4%, so flagged as today.
    expect(kinds(judge(P, figures(week(0)), null))).toEqual(["lost:suite:week_before"]);
    // Interrupted by afk's restarts: none of the product's own runs was lost.
    expect(judge(P, figures(week(2)), null).findings).toEqual([]);
    // Its own losses are judged over its own runs: 3 of 40 from 1 of 82.
    const own = judge(P, figures([{ checks: [{ runs: 42, lost: 5, interrupted: 2 }] }, { checks: [{ runs: 84, lost: 3, interrupted: 2 }] }, null]), null).findings;
    expect(own).toEqual([{ productId: "p", repo: "app", check: "suite", measure: "lost", basis: "week_before", now: 3 / 40, than: 1 / 82 }]);
    // The floor is on its own runs too: 9 of them judge nothing.
    expect(judge(P, figures([{ checks: [{ runs: 12, lost: 5, interrupted: 3 }] }, { checks: [{ runs: 20, lost: 0 }] }, null]), null).findings).toEqual([]);
  });
});

describe("the lane full (AFK-2434)", () => {
  it("hands over a repo whose queue rose more than a fifth on 10 landings in both weeks while its checks didn't slow", () => {
    const rose = figures([{ landed: 12, queueMs: 13 * M, checks: [{}] }, { landed: 12, queueMs: 10 * M, checks: [{}] }, null]);
    const { findings } = judge(P, rose, null);
    expect(queueRose(rose, findings)).toEqual([{ productId: "p", repo: "app", nowMs: 13 * M, thenMs: 10 * M }]);
  });

  it("hands over nothing where the queue rose a fifth or less, or either week landed under 10", () => {
    const fifth = figures([{ landed: 12, queueMs: 12 * M }, { landed: 12, queueMs: 10 * M }, null]);
    expect(queueRose(fifth, [])).toEqual([]);
    expect(queueRose(figures([{ landed: 9, queueMs: 30 * M }, { landed: 12, queueMs: 10 * M }, null]), [])).toEqual([]);
    expect(queueRose(figures([{ landed: 12, queueMs: 30 * M }, { landed: 9, queueMs: 10 * M }, null]), [])).toEqual([]);
  });

  it("hands over nothing where a check of that repo slowed against the week before, which explains the queue", () => {
    const slower = figures([{ landed: 12, queueMs: 30 * M, checks: [{ medianMs: 9 * M }] }, { landed: 12, queueMs: 10 * M, checks: [{ medianMs: 6 * M }] }, null]);
    const { findings } = judge(P, slower, null);
    expect(findings.some((f) => f.measure === "check")).toBe(true);
    expect(queueRose(slower, findings)).toEqual([]);
  });
});

describe("judging against signed targets", () => {
  const targets = { landingMs: 15 * M, checkMs: { suite: 6 * M }, lost: { suite: 0.02 } };
  it("flags this week's figure over each target, on the same floors, with no past", () => {
    const j = judge([{ id: "p", targets }], figures([{ landed: 12, landMs: 21.6 * M, checks: [{ medianMs: 8.4 * M, runs: 100, passed: 95, lost: 5 }] }, null, null]), null);
    expect(j.findings).toEqual([
      { productId: "p", repo: "app", measure: "landing", check: "", basis: "target", now: 21.6 * M, than: 15 * M },
      { productId: "p", repo: "app", check: "suite", measure: "check", basis: "target", now: 8.4 * M, than: 6 * M },
      { productId: "p", repo: "app", check: "suite", measure: "lost", basis: "target", now: 0.05, than: 0.02 },
    ]);
    expect(judge([{ id: "p", targets }], figures([{ landed: 9, landMs: 21.6 * M, checks: [{ runs: 9, passed: 9, medianMs: 8.4 * M }] }, null, null]), null).findings).toEqual([]);
    expect(judge([{ id: "p", targets }], figures([{ landed: 12, landMs: 14 * M, checks: [{ medianMs: 5 * M, runs: 100, lost: 2 }] }, null, null]), null).findings).toEqual([]);
    // Runs afk interrupted count against no target (AFK-3217): 1 of 96 is within 2%, where 5 of 100 is over it.
    expect(judge([{ id: "p", targets }], figures([{ checks: [{ medianMs: 5 * M, runs: 100, lost: 5, interrupted: 4 }] }, null, null]), null).findings).toEqual([]);
  });
});

describe("the place", () => {
  const two = (aSlower: boolean, bSlower: boolean): Figures => {
    const a = figures([{ checks: [{ medianMs: (aSlower ? 9 : 6) * M }] }, { checks: [{ medianMs: 6 * M }] }, null], "a");
    const b = figures([{ checks: [{ name: "suites", medianMs: (bSlower ? 13 : 10) * M }] }, { checks: [{ name: "suites", medianMs: 10 * M }] }, null], "b");
    return {
      landings: a.landings.map((l, i) => [...(l ?? []), ...(b.landings[i] ?? [])]),
      checks: a.checks.map((c, i) => ({ checks: [...c!.checks, ...b.checks[i]!.checks], slowest: null, setups: [] })),
    };
  };
  const products = [{ id: "a", targets: null }, { id: "b", targets: null }];

  it("slowed where two or more products are judged for check time against the week before and every one slowed, kept on afk", () => {
    const j = judge(products, two(true, true), "a");
    expect(j.placeSlowed).toBe(true);
    expect(j.findings.filter((f) => f.measure === "place")).toEqual([
      { productId: "a", repo: "", measure: "place", check: "", basis: "week_before", now: 1, than: 1 },
    ]);
    expect(judge(products, two(true, false), "a").placeSlowed).toBe(false);
    expect(judge([products[0]], two(true, true), "a").placeSlowed).toBe(false);
  });

  /** Each product's checks this week and the week before, in seconds, joined into one reading. */
  const both = (...ps: { id: string; checks: [name: string, now: number, before: number][] }[]): Figures => {
    const each = ps.map((p) =>
      figures([{ checks: p.checks.map(([name, now]) => ({ name, medianMs: now * 1000 })) }, { checks: p.checks.map(([name, , before]) => ({ name, medianMs: before * 1000 })) }, null], p.id),
    );
    return {
      landings: [[], [], []],
      checks: [0, 1, 2].map((i) => ({ checks: each.flatMap((f) => f.checks[i]!.checks), slowest: null, setups: [] })),
    };
  };
  // afk's six judged checks at the reading of 20:02:50 UTC on 19 Nov 2026: terraform up 21% on its own growth, the rest from 24% down to 8% up.
  const nov19: [string, number, number][] = [
    ["terraform", 165.6, 136.4],
    ["copies", 88.0, 116.5],
    ["types", 106.3, 134.3],
    ["suite", 393, 454],
    ["e2e", 354.4, 336.3],
    ["guards", 121.0, 112.0],
  ];
  const shop: [string, number, number][] = [
    ["suite", 13 * 60, 10 * 60],
    ["types", 4 * 60, 3 * 60],
  ];

  it("raises no place flag where one of a product's checks rose on its own while its other judged checks held (AFK-8647)", () => {
    const j = judge(products, both({ id: "a", checks: nov19 }, { id: "b", checks: shop }), "a");
    expect(j.placeSlowed).toBe(false);
    expect(j.findings.filter((f) => f.measure === "place")).toEqual([]);
    // terraform's own flag still stands, and tells its cause.
    expect(j.findings.filter((f) => f.productId === "a" && f.basis === "week_before").map((f) => f.check)).toEqual(["terraform"]);
  });

  it("still raises it where every judged product's checks rose together, as at the cutover of 30 Oct 2026, carrying afk's own count", () => {
    const cutover = nov19.map(([name, , before]): [string, number, number] => [name, before * 1.4, before]);
    const j = judge(products, both({ id: "a", checks: cutover }, { id: "b", checks: shop }), "a");
    expect(j.placeSlowed).toBe(true);
    expect(j.findings.filter((f) => f.measure === "place")).toEqual([{ productId: "a", repo: "", measure: "place", check: "", basis: "week_before", now: 6, than: 6 }]);
    // Four of six is more than half; three of six, and one of two, is not.
    const four = nov19.map(([name, now, before], i): [string, number, number] => [name, i < 4 ? before * 1.3 : now, before]);
    expect(judge(products, both({ id: "a", checks: four }, { id: "b", checks: shop }), "a").placeSlowed).toBe(true);
    const three = nov19.map(([name, now, before], i): [string, number, number] => [name, i < 3 ? before * 1.3 : now, before]);
    expect(judge(products, both({ id: "a", checks: three }, { id: "b", checks: shop }), "a").placeSlowed).toBe(false);
    expect(judge(products, both({ id: "a", checks: cutover }, { id: "b", checks: [shop[0], ["types", 180, 180]] }), "a").placeSlowed).toBe(false);
  });

  it("keeps the place's finding on afk with no count of its own where afk had no check judged", () => {
    const c: Figures = both({ id: "b", checks: shop }, { id: "c", checks: shop });
    const j = judge([...products, { id: "c", targets: null }], c, "a");
    expect(j.findings.filter((f) => f.measure === "place")).toEqual([{ productId: "a", repo: "", measure: "place", check: "", basis: "week_before", now: 0, than: 0 }]);
  });
});

describe("whom it tells", () => {
  it("keys a flag by product, repo, measure, check and basis", () => {
    const k = { productId: "p", repo: "app", measure: "check" as const, check: "suite" };
    expect(flagKey({ ...k, basis: "week_before" })).not.toBe(flagKey({ ...k, basis: "four_weeks" }));
    expect(flagKey({ ...k, basis: "target" })).not.toBe(flagKey({ ...k, check: "types", basis: "target" }));
    expect(flagKey({ ...k, basis: "target" })).toBe(flagKey({ ...k, basis: "target" }));
  });
});

/* ---------------------------------------------------------------------------
 * Over a fixture board: landings and check runs written as the lander writes
 * them, read through line-speed's statements.
 * ------------------------------------------------------------------------- */

async function board() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  const sql = (text: string, ...args: unknown[]) => conn.db.prepare(text).run(...args);

  /** A product with one lander repo, `app`, and a Do session that lands for it. */
  const product = async (name: string, rolesOn: RoleJob[]) => {
    const p = await store.createProduct(`${name} ${randomUUID().slice(0, 6)}`);
    const t = await store.createTodo(p.id, "Land things", BY_HUMAN);
    const session = await store.createSession("todo", t.id, "a Do", "do");
    const as: Product = { ...p, status: "active", rolesOn, repos: [{ ...(p.repos[0] ?? {}), name: "app", lander: true } as Product["repos"][number]] };
    return { product: as, sessionId: session.id };
  };

  /**
   * One window's landings and suite runs for a product: `landed` landings
   * that took `landMs` from land to landed, and `runs` suite runs, the first
   * `lost` lost (by turns an error and a test timeout, or all `lostAs`), one failing on its
   * change, and the rest passing in `checkMs`.
   */
  const fill = async (
    p: { product: Product; sessionId: string },
    window: number,
    o: { landed: number; landMs: number; runs: number; lost: number; checkMs: number; files?: Record<string, number>; start?: Date; queueMs?: number; lostAs?: "interrupted" | "timed_out" },
  ) => {
    const from = windowsAt(NOW)[window].from as Date;
    for (let i = 0; i < Math.max(o.landed, o.runs); i++) {
      // Two days into the window, so a tick a day on still holds them, unless `start` says where.
      const created = new Date((o.start?.getTime() ?? from.getTime() + 48 * H) + i * H);
      const started = new Date(created.getTime() + (o.queueMs ?? M));
      const landed = i < o.landed;
      const id = randomUUID();
      await sql(
        `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at)
         VALUES (?, ?, 'app', ?, 'T-1', 'b', 'abc', ?, ?, ?, ?)`,
        id, p.product.id, p.sessionId, landed ? "landed" : "failed",
        created.toISOString(), started.toISOString(), new Date(created.getTime() + o.landMs).toISOString(),
      );
      if (i >= o.runs) continue;
      const lost = i < o.lost;
      const state = lost ? (o.lostAs ?? (i % 2 === 0 ? "error" : "failed")) : i === o.lost ? "failed" : "passed";
      const output = lost ? o.lostAs ? null : (i % 2 === 0 ? "docker: no space left" : " FAIL  x.test.ts > y\nError: Test timed out in 15000ms.") : state === "failed" ? "AssertionError: expected 1 to be 2" : null;
      const run = randomUUID();
      await sql(
        `INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, output, started_at, ended_at)
         VALUES (?, ?, 'app', ?, 'suite', 'land', 'abc', ?, ?, ?, ?)`,
        run, p.product.id, id, state, output, started.toISOString(), new Date(started.getTime() + o.checkMs).toISOString(),
      );
      // Each run's report timed these files, a failed run's as well as a passing one's (AFK-2361).
      if (o.files) await store.recordTestFileTimes(run, Object.entries(o.files).map(([file, ms]) => ({ file, ms })));
    }
  };

  /** What each tell said: to whom, about which product, its flags and place as its event carries them, and its words. */
  /** What the tick handed the architect's lane check (AFK-2434). */
  const lanes: QueueRise[] = [];
  const tells: { role: RoleJob; tell: { productId: string; flags: LandingFlag[]; place: string | null }; words: string; unreached: () => Promise<void> }[] = [];
  /** Each check's declaration on main, by `<repo>/<check>`; one not here declares nothing. */
  const declared = new Map<string, Check>();
  const world = (products: Product[], lines = new Map<string, string>()): LandingSpeedWorld => {
    const ids = new Set(products.map((p) => p.id));
    const ours = (f: LandingFlag) => ids.has(f.productId);
    return {
      products: async () => products,
      reads: store,
      targetsLines: async () => lines,
      openLandingFlags: async () => (await store.openLandingFlags()).filter(ours),
      noteLandingFlags: store.noteLandingFlags,
      clearLandingFlags: store.clearLandingFlags,
      claimLandingFlags: store.claimLandingFlags,
      unclaimLandingFlags: store.unclaimLandingFlags,
      pruneLandingFlags: store.pruneLandingFlags,
      pruneTestFileTimes: store.pruneTestFileTimes,
      testShapeSection: store.testShapeSection,
      tell: async (productId, role, say, untell) => {
        const said = await say();
        if (!said) return "dropped";
        const { flags, place } = said.event.payload as { flags: LandingFlag[]; place: string | null };
        tells.push({ role, tell: { productId, flags, place }, words: String(said.message), unreached: untell });
        return "told";
      },
      declaredCheck: async (_product, repo, check) => declared.get(`${repo}/${check}`) ?? null,
      laneFull: async (rises) => void lanes.push(...rises.filter((r) => ids.has(r.productId))),
    };
  };
  return { conn, store, sql, product, fill, tells, world, lanes, declared };
}

describe("the reading over a board", () => {
  it("tells the flags again where the session woken with them never came up (AFK-2569)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await b.fill(shop, 1, { landed: 12, landMs: 6 * M, runs: 20, lost: 0, checkMs: 5 * M });
    await b.fill(shop, 0, { landed: 12, landMs: 9 * M, runs: 20, lost: 4, checkMs: 7 * M });
    const w = b.world([shop.product]);
    expect((await checkLandingSpeed(w, NOW)).told).toBe(3);
    const failed = b.tells.at(-1)!;
    await failed.unreached();
    expect((await w.openLandingFlags()).every((f) => f.wokenAt === null)).toBe(true);
    expect((await checkLandingSpeed(w, new Date(NOW.getTime() + H))).told).toBe(3);
    // A later tick's mark stands against an earlier failure.
    await failed.unreached();
    expect((await w.openLandingFlags()).every((f) => f.wokenAt !== null)).toBe(true);
  });

  it("flags a slower week, tells once, clears when back within, and tells again after its hold, a day's clear (AFK-2562)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await b.fill(shop, 1, { landed: 12, landMs: 6 * M, runs: 20, lost: 0, checkMs: 5 * M });
    await b.fill(shop, 0, { landed: 12, landMs: 9 * M, runs: 20, lost: 4, checkMs: 7 * M });
    const w = b.world([shop.product]);

    const first = await checkLandingSpeed(w, NOW);
    const open = (await w.openLandingFlags()).map((f) => `${f.measure}:${f.check}:${f.basis}`).sort();
    // Lost: an error and a test timeout are lost; the run that failed on its change is not, so 4 of 20 from none.
    expect(open).toEqual(["check:suite:week_before", "landing::week_before", "lost:suite:week_before"]);
    expect(first.told).toBe(3);
    expect(b.tells).toHaveLength(1);
    expect(b.tells[0].role).toBe("tech_lead");
    expect(b.tells[0].words).toContain("from land to landed took 9.0 min at the median in the last 7 days, against 6.0 min, the 7 days before");
    expect(b.tells[0].words).toContain("its suite check took 7.0 min");
    expect(b.tells[0].words).toContain("20% of suite check runs were lost");
    // Not afk: its role can't read the lander's tables, so the words name what it can.
    expect(b.tells[0].words).toContain("calling read_landing_speed for each repo's and check's figures");
    expect(b.tells[0].words).toContain("the repo's commits over the last 14 days and its .afk/checks.yaml");
    expect(b.tells[0].words).not.toContain("query_history");

    // The next tick tells nobody again.
    expect((await checkLandingSpeed(w, new Date(NOW.getTime() + H))).told).toBe(0);
    expect(b.tells).toHaveLength(1);

    // Back within: this week's runs and landings no slower than the week before's.
    await b.sql("UPDATE landings SET ended_at = created_at + interval '6 minutes' WHERE product_id = ?", shop.product.id);
    await b.sql("UPDATE check_runs SET state = 'passed', output = NULL, ended_at = started_at + interval '5 minutes' WHERE product_id = ?", shop.product.id);
    await checkLandingSpeed(w, new Date(NOW.getTime() + 2 * H));
    expect(await w.openLandingFlags()).toEqual([]);

    // Slower again within a day of the clear: the same finding, told already.
    await b.sql("UPDATE landings SET ended_at = created_at + interval '9 minutes' WHERE product_id = ? AND created_at >= ?", shop.product.id, THIS_WEEK);
    await checkLandingSpeed(w, new Date(NOW.getTime() + 3 * H));
    expect((await w.openLandingFlags()).map((f) => f.measure)).toEqual(["landing"]);
    expect(b.tells).toHaveLength(1);

    // Cleared again, and slower more than a day after: a new finding, told again.
    await b.sql("UPDATE landings SET ended_at = created_at + interval '6 minutes' WHERE product_id = ?", shop.product.id);
    await checkLandingSpeed(w, new Date(NOW.getTime() + 4 * H));
    expect(await w.openLandingFlags()).toEqual([]);
    await b.sql("UPDATE landings SET ended_at = created_at + interval '9 minutes' WHERE product_id = ? AND created_at >= ?", shop.product.id, THIS_WEEK);
    await checkLandingSpeed(w, new Date(NOW.getTime() + 29 * H));
    expect(b.tells).toHaveLength(2);
    expect(b.tells[1].tell.flags.map((f) => f.measure)).toEqual(["landing"]);
  });

  it("hands the architect's lane check a repo whose queue grew while its checks didn't, and none whose checks slowed (AFK-2434)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await b.fill(shop, 1, { landed: 12, landMs: 15 * M, queueMs: 10 * M, runs: 20, lost: 0, checkMs: 5 * M });
    await b.fill(shop, 0, { landed: 12, landMs: 18 * M, queueMs: 13 * M, runs: 20, lost: 0, checkMs: 5 * M });
    const w = b.world([shop.product]);
    expect((await checkLandingSpeed(w, NOW)).laneFull).toBe(1);
    expect(b.lanes).toEqual([{ productId: shop.product.id, repo: "app", nowMs: 13 * M, thenMs: 10 * M }]);

    // Its checks slower too: the tech lead's, not the lane's.
    b.lanes.length = 0;
    await b.sql("UPDATE check_runs SET ended_at = started_at + interval '7 minutes' WHERE product_id = ? AND started_at >= ?", shop.product.id, THIS_WEEK);
    expect((await checkLandingSpeed(w, new Date(NOW.getTime() + H))).laneFull).toBe(0);
    expect(b.lanes).toEqual([]);
  });

  it("clears a flag whose window no longer judges anything, and tells nobody where no role is on", async () => {
    const b = await board();
    const quiet = await b.product("Quiet", []);
    await b.fill(quiet, 1, { landed: 12, landMs: 6 * M, runs: 0, lost: 0, checkMs: 0 });
    await b.fill(quiet, 0, { landed: 12, landMs: 9 * M, runs: 0, lost: 0, checkMs: 0 });
    const w = b.world([quiet.product]);
    await checkLandingSpeed(w, NOW);
    expect((await w.openLandingFlags()).map((f) => [f.measure, f.wokenAt])).toEqual([["landing", null]]);
    expect(b.tells).toEqual([]);
    // Three of this week's landings deleted: 9 left, so nothing is judged and the flag clears.
    await b.sql(
      "DELETE FROM landings WHERE id IN (SELECT id FROM landings WHERE product_id = ? AND created_at >= ? ORDER BY created_at LIMIT 3)",
      quiet.product.id, THIS_WEEK,
    );
    await checkLandingSpeed(w, NOW);
    expect(await w.openLandingFlags()).toEqual([]);
  });

  it("reads signed targets by keyword from the targets line", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["ops_manager"]);
    await b.fill(shop, 0, { landed: 12, landMs: 21 * M, runs: 12, lost: 0, checkMs: 8 * M });
    const w = b.world([shop.product], new Map([[shop.product.id, "targets: Q11 15 min landing p50; Q11 6 min suite p50; Q11 2% of suite runs lost"]]));
    await checkLandingSpeed(w, NOW);
    expect((await w.openLandingFlags()).map((f) => `${f.measure}:${f.basis}:${f.than}`).sort()).toEqual([`check:target:${6 * M}`, `landing:target:${15 * M}`]);
    expect(b.tells.map((t) => t.role)).toEqual(["ops_manager"]);
    expect(b.tells[0].words).toContain("against 15.0 min, its signed target");
  });

  it("tells afk's manager once that the place slowed, and every other product only that, with no other product's name, figures or count", async () => {
    // afk's manager is told of query_history only where the hub names its connection (AFK-10253).
    vi.stubEnv("AFK_HISTORY_DB", "postgres://history@replica.invalid/afk");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const b = await board();
    const afk = await b.product("afk", ["tech_lead"]);
    afk.product = { ...afk.product, slug: "afk" };
    const shop = await b.product("Shop", ["tech_lead"]);
    await b.fill(afk, 1, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 5 * M });
    await b.fill(afk, 0, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 6.5 * M });
    await b.fill(shop, 1, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 8.2 * M });
    await b.fill(shop, 0, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 10.3 * M });
    const result = await checkLandingSpeed(b.world([afk.product, shop.product]), NOW);
    expect(result.placeSlowed).toBe(true);

    const toAfk = b.tells.find((t) => t.tell.productId === afk.product.id)!;
    const toShop = b.tells.find((t) => t.tell.productId === shop.product.id)!;
    expect(toAfk.tell.place).toBe("told");
    expect(toAfk.words).toContain("the lander's place slowed");
    expect(toAfk.words).toContain("File one todo on afk's list");
    expect(toShop.tell.place).toBe("elsewhere");
    expect(toShop.words).toContain("put nothing on your own list for that");
    expect(toShop.words).toContain("10.3 min");
    expect(toShop.words).not.toContain("query_history");
    // afk's own manager reads every product's landings, and is told to.
    expect(toAfk.words).toContain("query_history");
    expect(toAfk.words).toContain("calling read_landing_speed with a window a day for when it began");
    expect(toShop.words).toContain("calling read_landing_speed");

    // Neither tell names the other product or carries its figures, nor counts the products.
    expect(toAfk.words).not.toContain(shop.product.name);
    expect(toAfk.words).not.toContain("10.3");
    expect(toAfk.words).not.toContain("8.2");
    expect(toShop.words).not.toContain(afk.product.name);
    expect(toShop.words).not.toContain("6.5");
    for (const t of [toAfk, toShop]) expect(t.words).not.toMatch(/\b(two|2) products\b/);

    // Told once: the next tick tells nobody.
    await checkLandingSpeed(b.world([afk.product, shop.product]), new Date(NOW.getTime() + H));
    expect(b.tells).toHaveLength(2);
  });
});

describe("a move between cells (AFK-11427)", () => {
  /**
   * A product of a client in cell `cell-a`, and its suite's runs as the
   * lander starts them in a cell (`startCheckRun`), so each keeps the cell
   * serving its client then: `n` landings in window `w`, each with one
   * passing run of `ms`.
   */
  async function moved() {
    const b = await board();
    const tag = randomUUID().slice(0, 6);
    const client = await b.store.createClient(`Acme ${tag}`);
    const [a, z] = [await b.store.addCell(`cell-a-${tag}`, "Cell A"), await b.store.addCell(`cell-z-${tag}`, "Cell Z")];
    await b.store.updateClient(client.id, { cellId: a.id });
    const p = await b.store.createProduct(`Shop ${tag}`, { clientId: client.id });
    const t = await b.store.createTodo(p.id, "Land things", BY_HUMAN);
    const session = await b.store.createSession("todo", t.id, "a Do", "do");
    const product: Product = { ...p, status: "active", rolesOn: ["tech_lead"], repos: [{ ...(p.repos[0] ?? {}), name: "app", lander: true } as Product["repos"][number]] };
    const runs = async (w: number, n: number, ms: number) => {
      const from = windowsAt(NOW)[w].from as Date;
      for (let i = 0; i < n; i++) {
        const started = new Date(from.getTime() + 48 * H + i * H);
        const id = randomUUID();
        await b.sql(
          `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at)
           VALUES (?, ?, 'app', ?, 'T-1', 'b', 'abc', 'landed', ?, ?, ?)`,
          id, p.id, session.id, started.toISOString(), started.toISOString(), new Date(started.getTime() + ms + M).toISOString(),
        );
        const run = await b.store.startCheckRun({ productId: p.id, repoName: "app", landingId: id, name: "suite", trigger: "land", sha: "abc", place: "cell" });
        await b.store.finishCheckRun(run.id, "passed", null);
        await b.sql("UPDATE check_runs SET started_at = ?, ended_at = ? WHERE id = ?", started.toISOString(), new Date(started.getTime() + ms).toISOString(), run.id);
      }
    };
    // The move as `clientMoved` writes it: the client's cell, then the old cell's release.
    const move = async () => {
      await b.store.updateClient(client.id, { cellId: z.id });
      await b.store.releaseFromCell(a.id, client.id);
    };
    return { b, product, runs, move, cells: { a, z } };
  }

  it("stamps a cell run with the cell serving its client as it starts, and a Mac's with none", async () => {
    const { b, product, runs, move, cells } = await moved();
    await runs(2, 1, 5 * M);
    await move();
    await runs(0, 1, 5 * M);
    const mac = await b.store.startCheckRun({ productId: product.id, repoName: "app", landingId: null, name: "ios", trigger: "land", sha: "abc", place: "mac" });
    const rows = (await b.conn.db.prepare("SELECT id, cell_id FROM check_runs WHERE product_id = ? ORDER BY started_at").all(product.id)) as { id: string; cell_id: string | null }[];
    expect(rows.filter((r) => r.id !== mac.id).map((r) => r.cell_id)).toEqual([cells.a.id, cells.z.id]);
    expect(rows.find((r) => r.id === mac.id)!.cell_id).toBeNull();
  });

  it("judges no check, landing or queue against a window whose runs ran in another cell, and still judges one in the same cell", async () => {
    const { b, product, runs, move } = await moved();
    await runs(2, 12, 22 * M);
    await runs(1, 12, 22 * M);
    await move();
    await runs(0, 12, 33 * M);
    const w = b.world([product]);
    await checkLandingSpeed(w, NOW);
    expect(await w.openLandingFlags()).toEqual([]);
    expect(b.lanes).toEqual([]);

    // The same weeks with no move: the week reads as the check's own slowdown.
    const still = await moved();
    await still.runs(2, 12, 22 * M);
    await still.runs(1, 12, 22 * M);
    await still.runs(0, 12, 33 * M);
    const sw = still.b.world([still.product]);
    await checkLandingSpeed(sw, NOW);
    expect((await sw.openLandingFlags()).map((f) => `${f.measure}:${f.check}:${f.basis}`).sort()).toEqual([
      "check:suite:four_weeks",
      "check:suite:week_before",
      "landing::four_weeks",
      "landing::week_before",
    ]);
  });

  it("names the cell each window's runs ran in", async () => {
    const { b, product, runs, move } = await moved();
    await runs(1, 3, 22 * M);
    await move();
    await runs(0, 2, 33 * M);
    const read = await readLandingSpeed({ ...b.store, openLandingFlagsOf: async () => ({ flags: [], placeSlowed: false }) }, product.id, windowsAt(NOW).slice(0, 2), NOW);
    expect(read.windows.map((x) => x.checks.map((c) => c.cells))).toEqual([[[{ cell: "Cell Z", runs: 2 }]], [[{ cell: "Cell A", runs: 3 }]]]);
  });

  it("gives each check's passing pods' steps and the pressure over their commands, from what the cell recorded", async () => {
    const { b, product, runs } = await moved();
    await runs(0, 3, 10 * M);
    const ids = ((await b.conn.db.prepare("SELECT id FROM check_runs WHERE product_id = ? ORDER BY started_at").all(product.id)) as { id: string }[]).map((r) => r.id);
    const at = (s: number) => new Date(Date.parse("2026-11-16T00:00:00.000Z") + s * 1000).toISOString();
    // A pod made at 0 s: tree 2-4 s, keep-fetch 4-5 s, setup 5-(5+setup) s, the command 100 s after.
    const times = (setup: number, pressure: object | undefined, beside?: object) => ({
      podAt: at(0),
      steps: [
        { name: "tree", startedAt: at(2), endedAt: at(4) },
        { name: "keep-fetch", startedAt: at(4), endedAt: at(5) },
        { name: "setup", startedAt: at(5), endedAt: at(5 + setup) },
        { name: "check", startedAt: at(5 + setup), endedAt: at(105 + setup) },
      ],
      ...(pressure ? { pressure } : {}),
      ...(beside ? { beside } : {}),
    });
    // Under runc: a tenth of the command stalled on the node, a fifth in its cgroup, and throttled 1.5 times its time over two CPUs.
    const node = { kernelOf: "node", kernel: { cpu: { someUsec: 10_000_000, avg10: 3 } }, cgroup: { cpu: { someUsec: 20_000_000, avg10: 5 } }, throttledUsec: 150_000_000 };
    await b.store.recordCheckRunSteps(ids[0], times(10, node, { start: { checks: 2, sessions: 1 } }), null);
    await b.store.recordCheckRunSteps(ids[1], times(20, { ...node, kernel: { cpu: { someUsec: 30_000_000, avg10: 9 } } }, { start: { checks: 4, sessions: 3 } }), null);
    // Under a sandbox the kernel is its own and its cgroup can't see the host's throttling: no pressure from it.
    await b.store.recordCheckRunSteps(ids[2], times(30, { ...node, kernelOf: "sandbox" }), null);
    const read = await readLandingSpeed({ ...b.store, openLandingFlagsOf: async () => ({ flags: [], placeSlowed: false }) }, product.id, windowsAt(NOW).slice(0, 1), NOW);
    const [c] = read.windows[0].checks;
    expect(c.steps).toEqual({
      pod: { median: 2000, runs: 3 },
      containers: [
        { name: "tree", median: 2000, runs: 3 },
        { name: "keep-fetch", median: 1000, runs: 3 },
        { name: "setup", median: 20_000, runs: 3 },
        { name: "check", median: 100_000, runs: 3 },
      ],
    });
    expect(c.pressure).toEqual({
      nodeCpu: { median: 0.2, runs: 2 },
      cgroupCpu: { median: 0.2, runs: 2 },
      throttled: { median: 1.5, runs: 2 },
      besideChecks: { median: 3, runs: 2 },
      besideSessions: { median: 2, runs: 2 },
    });
    // The hourly reading asks for none of it.
    const [hourly] = await checksIn(b.store, windowsAt(NOW).slice(0, 1), { productIds: [product.id] });
    expect(hourly!.checks[0]).toMatchObject({ steps: null, pressure: null });
    // A failed run's pod is not a passing run's.
    await b.sql("UPDATE check_runs SET state = 'failed' WHERE id = ?", ids[1]);
    const again = await readLandingSpeed({ ...b.store, openLandingFlagsOf: async () => ({ flags: [], placeSlowed: false }) }, product.id, windowsAt(NOW).slice(0, 1), NOW);
    expect(again.windows[0].checks[0].pressure?.nodeCpu).toEqual({ median: 0.1, runs: 1 });
  });

  it("judges a window whose runs name no cell as before, as a Mac's or those recorded before runs kept one", () => {
    const cell = (id: string | null) => [{ id, name: id, runs: 12 }];
    const one = (cells: ReturnType<typeof cell>) => ({ checks: [{ medianMs: 8 * M, cells }] });
    const then = (cells: ReturnType<typeof cell>) => ({ checks: [{ medianMs: 5 * M, cells }] });
    expect(kinds(judge(P, figures([one(cell("z")), then(cell("a")), null]), null))).toEqual([]);
    expect(kinds(judge(P, figures([one(cell("z")), then(cell("z")), null]), null))).toEqual(["check:suite:week_before"]);
    expect(kinds(judge(P, figures([one(cell("z")), then(cell(null)), null]), null))).toEqual(["check:suite:week_before"]);
    // A week that straddles the move judges nothing against either cell.
    expect(kinds(judge(P, figures([one([...cell("a"), ...cell("z")]), then(cell("a")), null]), null))).toEqual([]);
  });
});

describe("read_landing_speed (AFK-2478)", () => {
  it("gives a product its own figures, as line-speed gives them, and its own flags, never another's", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    const other = await b.product("Other", ["tech_lead"]);
    for (const p of [shop, other]) {
      await b.fill(p, 1, { landed: 12, landMs: 6 * M, runs: 20, lost: 0, checkMs: 5 * M });
      await b.fill(p, 0, { landed: 12, landMs: 9 * M, runs: 20, lost: 4, checkMs: 7 * M });
    }
    await checkLandingSpeed(b.world([shop.product, other.product]), NOW);

    const windows = windowsAt(NOW);
    const read = await readLandingSpeed(b.store, shop.product.id, windows);
    const scope = { productIds: [shop.product.id] };
    const [landings, checks] = await Promise.all([landingsByRepoIn(b.store, windows, scope), checksIn(b.store, windows, scope)]);
    expect(read.windows.map((w) => w.recorded)).toEqual([true, true, true]);
    read.windows.forEach((w, i) => {
      expect(w.from).toBe((windows[i].from as Date).toISOString());
      expect(w.repos).toEqual(
        (landings[i] ?? []).map((l) => ({
          repo: l.repo,
          landed: l.landed,
          landToLanded: l.landToLandedMs === null ? null : { medianMs: l.landToLandedMs, p90Ms: l.landToLandedP90Ms },
          queue: l.queueMs === null ? null : { medianMs: l.queueMs, p90Ms: l.queueP90Ms },
          changed: null,
        })),
      );
      expect(w.checks).toEqual(
        (checks[i]?.checks ?? []).map((c) => ({ repo: c.repo, check: c.name, runs: c.runs, passed: c.passed, lost: c.lost, interrupted: c.interrupted, killed: c.killed, killedLimit: c.killedLimit, medianMs: c.medianMs, testFiles: c.testFiles, tests: c.tests, kinds: { ...c.kinds, release: null, listed: null }, fileTimes: null, goneFiles: null, untimed: c.untimed, slowestTenth: null, slowestFiles: null, risingFiles: null, loading: c.loading, cells: c.cells.map((x) => ({ cell: x.name, runs: x.runs })), steps: null, pressure: null })),
      );
    });
    expect(read.windows[0].repos).toEqual([{ repo: "app", landed: 12, landToLanded: { medianMs: 9 * M, p90Ms: 9 * M }, queue: { medianMs: M, p90Ms: M }, changed: null }]);
    expect(read.windows[0].checks).toMatchObject([{ repo: "app", check: "suite", runs: 20, lost: 4, medianMs: 7 * M }]);
    expect(read.windows[2].repos).toEqual([]);
    expect(read.flags.map((f) => `${f.measure}:${f.check}:${f.basis}`).sort()).toEqual(["check:suite:week_before", "landing::week_before", "lost:suite:week_before"]);
    expect(read.flags.every((f) => f.toldRole === "tech_lead" && f.since === NOW.toISOString())).toBe(true);
    expect(read.placeSlowed).toBe(false);

    // Nothing of the other product: not its id, its name, nor a check's output.
    const text = JSON.stringify(read);
    expect(text).not.toContain(other.product.id);
    expect(text).not.toContain(other.product.name);
    expect(text).not.toContain("Test timed out");
    expect(text).not.toContain("no space left");
  });

  it("counts a reused check as no run (AFK-4128)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await b.fill(shop, 0, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 5 * M });
    const before = await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW));
    // Every run of the week reused, but one: the reading counts that one alone.
    // The one kept is the earliest that passed: fill writes its first run failed.
    await b.conn.db
      .prepare("UPDATE check_runs SET reused_from = ? WHERE product_id = ? AND id <> (SELECT id FROM check_runs WHERE product_id = ? AND state = 'passed' ORDER BY started_at LIMIT 1)")
      .run("3f2a91c".padEnd(40, "0"), shop.product.id, shop.product.id);
    const read = await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW));
    expect(before.windows[0].checks).toMatchObject([{ check: "suite", runs: 12 }]);
    expect(read.windows[0].checks).toMatchObject([{ check: "suite", runs: 1, medianMs: 5 * M }]);
  });

  it("counts a release run in its test files' times and a listed run nowhere, each apart from the landing figures (AFK-11878, AFK-11880)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await b.fill(shop, 0, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 5 * M, files: { "src/a.test.ts": 10_000 } });
    const before = await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW));
    // The release gate's whole runs, and a listed probe: quick or red, inside the week, the passing ones timing their files.
    for (const [trigger, state, files] of [
      ["release", "passed", ["src/a.test.ts", "src/release-only.test.ts"]],
      ["release", "failed", []],
      ["release", "interrupted", []],
      ["listed", "passed", ["src/listed-only.test.ts"]],
    ] as const) {
      const r = await b.store.startCheckRun({ productId: shop.product.id, repoName: "app", landingId: null, name: "suite", trigger, sha: "f".repeat(40) });
      await b.store.finishCheckRun(r.id, state, "Test Files  1 passed (1)");
      await b.conn.db.prepare("UPDATE check_runs SET started_at = ?, ended_at = ? WHERE id = ?").run("2026-11-19T10:00:00.000Z", "2026-11-19T10:00:30.000Z", r.id);
      if (files.length) await b.store.recordTestFileTimes(r.id, files.map((file) => ({ file, ms: 99_000 })), 1);
    }
    const read = await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW));
    const [was, is] = [before.windows[0].checks[0], read.windows[0].checks[0]];
    // A landing's figures read landing runs alone (rule 1.2.11).
    for (const k of ["runs", "passed", "lost", "medianMs", "testFiles", "tests"] as const) expect(is[k]).toEqual(was[k]);
    expect(read.windows[0].repos).toEqual(before.windows[0].repos);
    expect(read.flags).toEqual(before.flags);
    expect(is.kinds).toEqual({ ...was.kinds, release: { runs: 3, passed: 1, medianMs: 30_000 }, listed: { runs: 1, passed: 1, medianMs: 30_000 } });
    // Per-file history reads the release's whole run beside the 11 passing landings', and never the listed run.
    expect(is.slowestFiles).toEqual([
      { path: "src/release-only.test.ts", medianMs: 99_000, runs: 1 },
      { path: "src/a.test.ts", medianMs: 10_000, runs: 12 },
    ]);
    expect(is.goneFiles).toBe(0);
  });

  it("gives every product only that the place slowed, and afk's own manager its flag", async () => {
    const b = await board();
    const afk = await b.product("afk", ["tech_lead"]);
    afk.product = { ...afk.product, slug: "afk" };
    const shop = await b.product("Shop", ["tech_lead"]);
    await b.fill(afk, 1, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 5 * M });
    await b.fill(afk, 0, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 6.5 * M });
    await b.fill(shop, 1, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 8.2 * M });
    await b.fill(shop, 0, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 10.3 * M });
    expect((await checkLandingSpeed(b.world([afk.product, shop.product]), NOW)).placeSlowed).toBe(true);

    const toShop = await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW));
    expect(toShop.placeSlowed).toBe(true);
    expect(toShop.flags.map((f) => f.measure)).toEqual(["check"]);
    expect(JSON.stringify(toShop)).not.toContain(afk.product.id);
    const toAfk = await readLandingSpeed(b.store, afk.product.id, windowsAt(NOW));
    expect(toAfk.placeSlowed).toBe(true);
    expect(toAfk.flags.map((f) => f.measure).sort()).toEqual(["check", "place"]);
    expect(JSON.stringify(toAfk)).not.toContain(shop.product.id);
    // Cleared once nothing judges it, and a product with no flags reads none.
    await b.sql("DELETE FROM landing_flags WHERE product_id IN (?, ?)", afk.product.id, shop.product.id);
    expect(await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW))).toMatchObject({ flags: [], placeSlowed: false });
  });

  /** A landing a session made in `repo`, ended `state` two days before NOW, recording `result` as the lander does. */
  const landingWith = async (b: Awaited<ReturnType<typeof board>>, p: { product: Product; sessionId: string }, o: { repo?: string; ref: string; branch: string; state: string; result: unknown; hoursAgo?: number }) => {
    const ended = new Date(NOW.getTime() - (o.hoursAgo ?? 48) * H);
    await b.sql(
      `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, result, created_at, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, 'abc', ?, ?, ?, ?, ?)`,
      randomUUID(), p.product.id, o.repo ?? "app", p.sessionId, o.ref, o.branch, o.state, JSON.stringify(o.result),
      new Date(ended.getTime() - 10 * M).toISOString(), new Date(ended.getTime() - 5 * M).toISOString(), ended.toISOString(),
    );
  };
  const conflictOn = (files: string[], overlaps: { branch: string; ref: string; files: string[] }[] = []) => ({ overlaps, conflict: { files, applying: null, met: [] } });

  it("names the files most often in conflicts and shared by overlap pairs, a pair once from either side (AFK-2580)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    const other = await b.product("Other", ["tech_lead"]);
    // Three conflicts: migrations.ts in all three, twice from one branch, domain.ts in one.
    await landingWith(b, shop, { ref: "T-1", branch: "a", state: "conflict", result: conflictOn(["src/migrations.ts", "src/domain.ts"]) });
    await landingWith(b, shop, { ref: "T-1", branch: "a", state: "conflict", result: conflictOn(["src/migrations.ts"]), hoursAgo: 47 });
    await landingWith(b, shop, { ref: "T-2", branch: "b", state: "conflict", result: conflictOn(["src/migrations.ts"]) });
    // Pairs: a–b shares domain.ts and db.ts (recorded from both sides, and again on a re-land);
    // a–c shares domain.ts alone; b–c shares baseline.json alone.
    await landingWith(b, shop, { ref: "T-1", branch: "a", state: "landed", result: { overlaps: [{ branch: "s/T-2/b", ref: "T-2", files: ["src/domain.ts"] }, { branch: "s/T-3/c", ref: "T-3", files: ["src/domain.ts"] }] } });
    await landingWith(b, shop, { ref: "T-2", branch: "b", state: "failed", result: { overlaps: [{ branch: "s/T-1/a", ref: "T-1", files: ["src/db.ts", "src/domain.ts"] }] } });
    await landingWith(b, shop, { ref: "T-2", branch: "b", state: "landed", result: { overlaps: [{ branch: "s/T-1/a", ref: "T-1", files: ["src/db.ts"] }, { branch: "s/T-3/c", ref: "T-3", files: ["baseline.json"] }] } });
    // A result of the wrong shape, and none at all, read as empty.
    await landingWith(b, shop, { ref: "T-4", branch: "d", state: "conflict", result: { conflict: { files: "nope" }, overlaps: { not: "a list" } } });
    await b.sql(
      `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at)
       VALUES (?, ?, 'app', ?, 'T-5', 'e', 'abc', 'landed', ?, ?, ?)`,
      randomUUID(), shop.product.id, shop.sessionId, new Date(NOW.getTime() - 50 * H).toISOString(), new Date(NOW.getTime() - 50 * H).toISOString(), new Date(NOW.getTime() - 49 * H).toISOString(),
    );
    // The lander's own landing of the store counts nowhere.
    await b.sql(
      `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, result, created_at, started_at, ended_at)
       VALUES (?, ?, 'app', NULL, 'docs', 'docs', 'abc', 'conflict', ?, ?, ?, ?)`,
      randomUUID(), shop.product.id, JSON.stringify(conflictOn(["docs/x.md"])), new Date(NOW.getTime() - 50 * H).toISOString(), new Date(NOW.getTime() - 50 * H).toISOString(), new Date(NOW.getTime() - 49 * H).toISOString(),
    );
    // Another product's conflicts and overlaps, on files of its own.
    await landingWith(b, other, { ref: "O-1", branch: "x", state: "conflict", result: conflictOn(["secret/elsewhere.ts"], [{ branch: "s/O-2/y", ref: "O-2", files: ["secret/elsewhere.ts"] }]) });

    const read = await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW));
    expect(read.windows[0].files).toEqual([
      {
        repo: "app",
        conflicts: { landings: 4, files: [{ path: "src/migrations.ts", conflicts: 3 }, { path: "src/domain.ts", conflicts: 1 }], filesLeftOut: 0 },
        overlaps: {
          pairs: 3,
          files: [
            { path: "src/domain.ts", pairs: 2, pairsSharingNothingElse: 1 },
            { path: "baseline.json", pairs: 1, pairsSharingNothingElse: 1 },
            { path: "src/db.ts", pairs: 1, pairsSharingNothingElse: 0 },
          ],
          filesLeftOut: 0,
        },
      },
    ]);
    expect(read.windows[1].files).toEqual([]);
    const text = JSON.stringify(read);
    expect(text).not.toContain(other.product.id);
    expect(text).not.toContain("elsewhere");
    expect(text).not.toContain("O-2");
    expect(text).not.toContain("docs/x.md");
  });

  it("lists ten files to a list, the most first and then by path, and counts the rest as left out", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    const files = Array.from({ length: 12 }, (_, i) => `f${String(i).padStart(2, "0")}.ts`);
    await landingWith(b, shop, { ref: "T-1", branch: "a", state: "conflict", result: conflictOn(files, [{ branch: "s/T-2/b", ref: "T-2", files }]) });
    await landingWith(b, shop, { ref: "T-1", branch: "a", state: "conflict", result: conflictOn(["f11.ts"]) });
    const [week] = (await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW))).windows;
    expect(week.files[0].conflicts.files.map((f) => f.path)).toEqual(["f11.ts", ...files.slice(0, 9)]);
    expect(week.files[0].conflicts.files[0].conflicts).toBe(2);
    expect(week.files[0].conflicts.filesLeftOut).toBe(2);
    expect(week.files[0].overlaps).toMatchObject({ pairs: 1, filesLeftOut: 2 });
    expect(week.files[0].overlaps.files.map((f) => f.path)).toEqual(files.slice(0, 10));
    expect(week.files[0].overlaps.files.every((f) => f.pairs === 1 && f.pairsSharingNothingElse === 0)).toBe(true);
  });

  it("is eight statements at one, two and three times the repos, checks and windows", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    const counts: number[] = [];
    for (let n = 1; n <= 3; n++) {
      // One more repo, with one more check of its own, each round.
      const repo = `r${n}`;
      const created = new Date(NOW.getTime() - 2 * 24 * H);
      const id = randomUUID();
      await b.sql(
        `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at)
         VALUES (?, ?, ?, ?, 'T-1', 'b', 'abc', 'landed', ?, ?, ?)`,
        id, shop.product.id, repo, shop.sessionId, created.toISOString(), new Date(created.getTime() + M).toISOString(), new Date(created.getTime() + 6 * M).toISOString(),
      );
      await landingWith(b, shop, { repo, ref: "T-2", branch: `b${n}`, state: "conflict", result: conflictOn([`f${n}.ts`], [{ branch: "s/T-3/c", ref: "T-3", files: [`f${n}.ts`, "g.ts"] }]) });
      for (const name of ["suite", `check${n}`]) {
        await b.sql(
          `INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, output, started_at, ended_at)
           VALUES (?, ?, ?, ?, ?, 'land', 'abc', 'passed', NULL, ?, ?)`,
          randomUUID(), shop.product.id, repo, id, name, new Date(created.getTime() + M).toISOString(), new Date(created.getTime() + 5 * M).toISOString(),
        );
      }
      const windows = Array.from({ length: 3 * n }, (_, i) => ({ from: new Date(NOW.getTime() - (i + 7) * 24 * H), to: new Date(NOW.getTime() - i * 24 * H) }));
      const counted = await countStatements(() => readLandingSpeed(b.store, shop.product.id, windows));
      counts.push(counted.count);
      expect(counted.value.windows).toHaveLength(3 * n);
      expect(counted.value.windows[0].repos).toHaveLength(n);
      expect(counted.value.windows[0].checks).toHaveLength(2 * n);
      expect(counted.value.windows[0].files).toHaveLength(n);
    }
    expect(counts).toEqual([8, 8, 8]);
  });

  it("gives each check's slowest test files and those rising against the next window, null where none were timed (AFK-2361)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await b.fill(shop, 1, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 5 * M, files: { "src/a.test.ts": 10_000, "src/b.test.ts": 4_000 } });
    await b.fill(shop, 0, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 5 * M, files: { "src/a.test.ts": 10_500, "src/b.test.ts": 9_000, "src/new.test.ts": 2_000 } });
    const read = await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW));
    const [week, before, fourWeeks] = read.windows.map((w) => w.checks[0]);
    // 11 of the 12 runs passed (the first fails on its change), so each file has 11 timed runs.
    expect(week.slowestFiles).toEqual([
      { path: "src/a.test.ts", medianMs: 10_500, runs: 11 },
      { path: "src/b.test.ts", medianMs: 9_000, runs: 11 },
      { path: "src/new.test.ts", medianMs: 2_000, runs: 11 },
    ]);
    expect(week.risingFiles).toEqual([{ path: "src/b.test.ts", medianMs: 9_000, runs: 11, thanMs: 4_000 }]);
    // The week before has no window after it with times.
    expect(before.slowestFiles).toHaveLength(2);
    expect(before.risingFiles).toBeNull();
    expect(fourWeeks).toBeUndefined();
  });
});

describe("each test file's time in the words (AFK-2361)", () => {
  const fig = (files: [string, number, number][], o: { whole?: boolean; gone?: string[] } = {}) => ({
    productId: "p",
    repo: "app",
    check: "suite",
    whole: o.whole ?? false,
    files: files.map(([path, medianMs, runs]) => ({ path, medianMs, runs, gone: o.gone?.includes(path) ?? false })),
  });

  it("names ten slowest files, the slowest first", () => {
    const many = fig(Array.from({ length: 12 }, (_, i) => [`src/f${String(i).padStart(2, "0")}.test.ts`, 1_000 * (i + 1), 10] as [string, number, number]));
    const slow = slowestFiles(many);
    expect(slow).toHaveLength(10);
    expect(slow[0]).toEqual({ path: "src/f11.test.ts", medianMs: 12_000, runs: 10 });
    expect(slow.at(-1)!.path).toBe("src/f02.test.ts");
  });

  it("names as rising only a file of a second or more, with 10 runs in both weeks, more than a fifth up, the largest rise first", () => {
    const now = fig([
      ["big.test.ts", 30_000, 10], // +10 s, 50% up
      ["steep.test.ts", 9_000, 10], // +6 s, 3x
      ["fifth.test.ts", 12_000, 10], // exactly a fifth up: not rising
      ["few.test.ts", 50_000, 9], // too few runs now
      ["fewer.test.ts", 50_000, 10], // too few runs then
      ["tiny.test.ts", 900, 10], // under a second
      ["new.test.ts", 40_000, 10], // not in the week before
    ]);
    const before = fig([
      ["big.test.ts", 20_000, 10],
      ["steep.test.ts", 3_000, 10],
      ["fifth.test.ts", 10_000, 10],
      ["few.test.ts", 1_000, 10],
      ["fewer.test.ts", 1_000, 9],
      ["tiny.test.ts", 100, 10],
    ]);
    expect(risingFiles(now, before).map((f) => [f.path, f.medianMs, f.thanMs])).toEqual([
      ["big.test.ts", 30_000, 20_000],
      ["steep.test.ts", 9_000, 3_000],
    ]);
  });

  it("leaves a gone file out of the slowest and the rising, and names no rise across kinds of time (AFK-3897)", () => {
    const now = fig(
      [
        ["gone.test.ts", 90_000, 10],
        ["here.test.ts", 30_000, 10],
      ],
      { gone: ["gone.test.ts"] },
    );
    const before = fig([
      ["gone.test.ts", 10_000, 10],
      ["here.test.ts", 10_000, 10],
    ]);
    expect(slowestFiles(now).map((f) => f.path)).toEqual(["here.test.ts"]);
    expect(risingFiles(now, before).map((f) => f.path)).toEqual(["here.test.ts"]);
    expect(risingFiles({ ...now, whole: true }, before)).toEqual([]);
    expect(slowestTenthShare(now)).toEqual({ files: 1, slowest: 1, share: 1 });
  });

  it("names the flagged check's slowest and rising files in the words to the tech lead", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await b.fill(shop, 1, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 5 * M, files: { "src/store.test.ts": 40_000, "src/git.test.ts": 3_000 } });
    await b.fill(shop, 0, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 7 * M, files: { "src/store.test.ts": 41_000, "src/git.test.ts": 90_000 } });
    await checkLandingSpeed(b.world([shop.product]), NOW);
    const words = b.tells[0].words;
    expect(words).toContain("its suite check took 7.0 min");
    expect(words).toContain("app's suite check, its slowest test files at the median passing run in the last 7 days: src/git.test.ts (1.5 min), src/store.test.ts (41.0 s).");
    expect(words).toContain("Its files that rose most against the 7 days before: src/git.test.ts (1.5 min, against 3.0 s).");
    expect(words).not.toContain("report:");
  });

  it("tells a product whose slow check timed no test file that it writes no report, and the todo that adds one", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await b.fill(shop, 1, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 5 * M });
    await b.fill(shop, 0, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 7 * M });
    await checkLandingSpeed(b.world([shop.product]), NOW);
    const words = b.tells[0].words;
    expect(words).toContain("app's suite check timed no test file in the last 7 days, so which tests take its time can't be read: it writes no test report the lander reads.");
    expect(words).toContain(`File a todo on ${shop.product.name} that adds \`report:\` to the suite check in app's .afk/checks.yaml, naming a JUnit XML, Playwright JSON or Jest-format JSON report its test runner writes`);
  });

  it("tells a product whose slow check runs swift test on the Mac why its tests can't be timed, and asks for no report (AFK-5050)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    b.declared.set("app/suite", parseChecks("checks:\n  suite: { where: mac, mac: { kind: test, swift_package: Kit } }\n").checks[0]);
    await b.fill(shop, 1, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 5 * M });
    await b.fill(shop, 0, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 7 * M });
    await checkLandingSpeed(b.world([shop.product]), NOW);
    const words = b.tells[0].words;
    expect(words).toContain("app's suite check timed no test file in the last 7 days, and which tests take its time can't be read: it runs xcodebuild or swift test on the Mac, which hands no report back (a journey check does), so afk's checks parser refuses it a `report:`.");
    expect(words).not.toContain("adds `report:`");
  });

  it.each([
    ["a test runner, which is asked for report:", "suite: { run: corepack pnpm exec vitest run --project app }", true],
    ["a typecheck, which is told it is timed whole", "types: sh scripts/cpu-use.sh 'corepack pnpm exec next typegen && corepack pnpm exec tsc --noEmit'", false],
  ])("tells a product whose slow check timed no test file and runs %s (AFK-4943)", async (_, yaml, runner) => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    b.declared.set("app/suite", parseChecks(`image: a\nchecks:\n  ${yaml.replace(/^types:/, "suite:")}\n`).checks[0]);
    await b.fill(shop, 1, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 5 * M });
    await b.fill(shop, 0, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 7 * M });
    await checkLandingSpeed(b.world([shop.product]), NOW);
    const words = b.tells[0].words;
    expect(words.includes(`File a todo on ${shop.product.name} that adds \`report:\` to the suite check`)).toBe(runner);
    expect(words.includes("app's suite check timed no test file in the last 7 days, and needs no `report:`: its command runs no test runner, so it is timed whole.")).toBe(!runner);
    // What its role can read of where the time went, never a table it is refused (AFK-11427).
    expect(words.includes("read_landing_speed's `steps` for each check and window split its passing runs into the pod's start and each container")).toBe(!runner);
    expect(words.includes("its `pressure` gives the node's and the cgroup's CPU stall")).toBe(!runner);
    expect(words).not.toContain("check_runs");
    expect(words.includes("A decision on its flag names its command as its one file.")).toBe(!runner);
  });

  it("says nothing of test files where only a landing or a lost-run flag is raised", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await b.fill(shop, 1, { landed: 12, landMs: 6 * M, runs: 20, lost: 0, checkMs: 5 * M });
    await b.fill(shop, 0, { landed: 12, landMs: 9 * M, runs: 20, lost: 4, checkMs: 5 * M });
    await checkLandingSpeed(b.world([shop.product]), NOW);
    const words = b.tells[0].words;
    expect(words).toContain("were lost");
    expect(words).not.toContain("test file");
  });
});

describe("runs afk interrupted, over a board (AFK-3217)", () => {
  /** The shape AFK-3217 met: 2 of 42 runs lost this week, 2 of 84 the week before. */
  const twoOf = async (lostAs: "interrupted" | "timed_out") => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await b.fill(shop, 1, { landed: 12, landMs: 6 * M, runs: 84, lost: 2, checkMs: 5 * M, lostAs });
    await b.fill(shop, 0, { landed: 12, landMs: 6 * M, runs: 42, lost: 2, checkMs: 5 * M, lostAs });
    return { b, shop, w: b.world([shop.product]) };
  };

  it("raises no flag and wakes no role where afk interrupted every lost run", async () => {
    const { b, w } = await twoOf("interrupted");
    expect((await checkLandingSpeed(w, NOW)).told).toBe(0);
    expect(await w.openLandingFlags()).toEqual([]);
    expect(b.tells).toEqual([]);
  });

  it("flags the same runs timed out, the product's own, and says each share as runs", async () => {
    const { b, w } = await twoOf("timed_out");
    expect((await checkLandingSpeed(w, NOW)).told).toBe(1);
    expect((await w.openLandingFlags()).map((f) => `${f.measure}:${f.check}:${f.basis}`)).toEqual(["lost:suite:week_before"]);
    expect(b.tells[0].words).toContain("4.8% of suite check runs were lost to the line in the last 7 days, 2 of 42 runs (ended in error or timed out, failed on a test timeout or a killed worker, or killed at the check's own memory limit), against 2.4%, 2 of 84 runs, the 7 days before.");
    expect(b.tells[0].words).not.toContain("afk also interrupted");
    expect(b.tells[0].words).not.toContain("own memory limit of");
  });

  it("flags runs killed at the check's own memory limit as the product's, and says how many and the limit (AFK-5465)", async () => {
    const { b, shop } = await twoOf("interrupted");
    // This week's two ended killed at the check's own 5g, as the cell's place words it: the product's own, not afk's.
    const from = new Date(windowsAt(NOW)[0].from).toISOString();
    await b.sql(
      "UPDATE check_runs SET output = ? WHERE product_id = ? AND state = 'interrupted' AND ended_at >= ?",
      `[afk] lost to the line: ${podEndWords({ reason: "oom_killed", container: "check", limitBytes: 5 * 1024 ** 3 }).why}`, shop.product.id, from,
    );
    expect((await checkLandingSpeed(b.world([shop.product]), NOW)).told).toBe(1);
    expect(b.tells[0].words).toContain("4.8% of suite check runs were lost to the line in the last 7 days, 2 of 42 runs");
    expect(b.tells[0].words).toContain("Of those lost runs, 2 of the 2 in the last 7 days were killed at the check's own memory limit of 5g, the `memory:` its .afk/checks.yaml declares: the product's to fix.");
    // The week before's two afk interrupted, which the share and the count leave out.
    expect(b.tells[0].words).toContain("afk also lost 2 runs in the 7 days before itself");
  });

  it("says how many runs afk interrupted beside the product's own, and reads them apart", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await b.fill(shop, 1, { landed: 12, landMs: 6 * M, runs: 84, lost: 2, checkMs: 5 * M, lostAs: "timed_out" });
    await b.fill(shop, 0, { landed: 12, landMs: 6 * M, runs: 44, lost: 4, checkMs: 5 * M, lostAs: "timed_out" });
    // Two of this week's four afk interrupted: the product's own are 2 of 42.
    const from = new Date(windowsAt(NOW)[0].from).toISOString();
    await b.sql(
      "UPDATE check_runs SET state = 'interrupted' WHERE id IN (SELECT id FROM check_runs WHERE product_id = ? AND state = 'timed_out' AND ended_at >= ? ORDER BY started_at LIMIT 2)",
      shop.product.id, from,
    );
    await checkLandingSpeed(b.world([shop.product]), NOW);
    expect(b.tells[0].words).toContain("4.8% of suite check runs were lost to the line in the last 7 days, 2 of 42 runs");
    expect(b.tells[0].words).toContain("afk also lost 2 runs in the last 7 days itself, by restarting under them, as a cell's agent restarted, or in the lander's own secrets scan: those are afk's, not the product's to fix, and no share above counts them.");
    const read = await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW));
    expect(read.windows[0].checks).toMatchObject([{ check: "suite", runs: 44, lost: 4, interrupted: 2 }]);
  });
});

/* ---------------------------------------------------------------------------
 * Telling again (AFK-3287): a told flag is told again at most once a day
 * while its last 24 hours are still past what it is judged against.
 * ------------------------------------------------------------------------- */

describe("the last day's test (AFK-3287)", () => {
  const day = (o: { landed?: number; landMs?: number; runs?: number; passed?: number; lost?: number; interrupted?: number; medianMs?: number | null }) => ({
    landings: [{ productId: "p", repo: "app", landed: o.landed ?? 0, conflict: 0, failed: 0, landToLandedMs: o.landMs ?? null, landToLandedP90Ms: null, queueMs: null, queueP90Ms: null, runMs: null }] as never,
    checks: { checks: [{ productId: "p", repo: "app", name: "suite", runs: o.runs ?? 0, passed: o.passed ?? 0, lost: o.lost ?? 0, interrupted: o.interrupted ?? 0, killed: 0, killedLimit: null, medianMs: o.medianMs ?? null, testFiles: null }] } as never,
  });
  const flag = (measure: "landing" | "check" | "lost" | "place", basis: "week_before" | "target", than: number) => ({ productId: "p", repo: "app", measure, check: measure === "landing" ? "" : "suite", basis, than });

  it("fails a target where the day is over it, and the past where it is more than a fifth above", () => {
    expect(stillPast(flag("check", "target", 6 * M), day({ passed: 78, runs: 78, medianMs: 7.91 * M }))).toEqual({ now: 7.91 * M, count: 78 });
    expect(stillPast(flag("check", "target", 6 * M), day({ passed: 78, runs: 78, medianMs: 5.9 * M }))).toBeNull();
    expect(stillPast(flag("check", "week_before", 5 * M), day({ passed: 12, runs: 12, medianMs: 6 * M }))).toBeNull();
    expect(stillPast(flag("check", "week_before", 5 * M), day({ passed: 12, runs: 12, medianMs: 6.1 * M }))).toEqual({ now: 6.1 * M, count: 12 });
    expect(stillPast(flag("landing", "week_before", 6 * M), day({ landed: 10, landMs: 9 * M }))).toEqual({ now: 9 * M, count: 10 });
    expect(stillPast(flag("landing", "target", 15 * M), day({ landed: 10, landMs: 14 * M }))).toBeNull();
  });

  it("decides nothing on a day under FLOOR, keeps the week's minute floor for a check's past only, and never re-tells the place", () => {
    expect(stillPast(flag("check", "target", 6 * M), day({ passed: 9, runs: 9, medianMs: 9 * M }))).toBeNull();
    expect(stillPast(flag("landing", "target", 6 * M), day({ landed: 9, landMs: 9 * M }))).toBeNull();
    expect(stillPast(flag("lost", "target", 0.02), day({ runs: 9, lost: 3 }))).toBeNull();
    // Under a minute: no past to be judged against, but a target still is.
    expect(stillPast(flag("check", "week_before", 0.4 * M), day({ passed: 12, runs: 12, medianMs: 0.9 * M }))).toBeNull();
    expect(stillPast(flag("check", "target", 0.4 * M), day({ passed: 12, runs: 12, medianMs: 0.9 * M }))).toEqual({ now: 0.9 * M, count: 12 });
    expect(stillPast(flag("place", "week_before", 0), day({ passed: 12, runs: 12, medianMs: 9 * M }))).toBeNull();
  });

  it("tells a landing's past flag again only where its last day is a minute or more (AFK-3381)", () => {
    expect(stillPast(flag("landing", "week_before", 8.6 * 1_000), day({ landed: 10, landMs: 37.5 * 1_000 }))).toBeNull();
    expect(stillPast(flag("landing", "week_before", 1 * M), day({ landed: 10, landMs: 1.5 * M }))).toEqual({ now: 1.5 * M, count: 10 });
    expect(stillPast(flag("landing", "week_before", 1 * M), day({ landed: 10, landMs: 1.2 * M }))).toBeNull();
    expect(stillPast(flag("landing", "target", 20 * 1_000), day({ landed: 10, landMs: 37.5 * 1_000 }))).toEqual({ now: 37.5 * 1_000, count: 10 });
  });

  it("fails a lost share a fifth and 2 points up against its past, or over its target", () => {
    expect(stillPast(flag("lost", "week_before", 0.05), day({ runs: 20, lost: 1 }))).toBeNull();
    expect(stillPast(flag("lost", "week_before", 0.05), day({ runs: 20, lost: 2 }))).toEqual({ now: 0.1, count: 20 });
    expect(stillPast(flag("lost", "target", 0.02), day({ runs: 20, lost: 1 }))).toEqual({ now: 0.05, count: 20 });
    // Over its own runs alone (AFK-3217): 2 interrupted of 22 leave 2 of 20, and 3 interrupted leave 1 of 19.
    expect(stillPast(flag("lost", "week_before", 0.05), day({ runs: 22, lost: 4, interrupted: 2 }))).toEqual({ now: 0.1, count: 20 });
    expect(stillPast(flag("lost", "week_before", 0.05), day({ runs: 22, lost: 4, interrupted: 3 }))).toBeNull();
  });
});

describe("telling again over a board (AFK-3287)", () => {
  const TARGET = "targets: Q11 6 min suite p50";
  const DAY_START = new Date(NOW.getTime() - 22 * H);

  /** A shop whose suite took 7 min this week against a 6-minute target, told once at NOW. */
  async function told() {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await b.fill(shop, 0, { landed: 12, landMs: 6 * M, runs: 20, lost: 0, checkMs: 7 * M, files: { "src/store.test.ts": 40_000 } });
    const w = b.world([shop.product], new Map([[shop.product.id, TARGET]]));
    expect((await checkLandingSpeed(w, NOW)).told).toBe(1);
    const toldAt = async (hoursAgo: number) => {
      const at = new Date(NOW.getTime() - hoursAgo * H).toISOString();
      await b.sql("UPDATE landing_flags SET woken_at = ? WHERE product_id = ?", at, shop.product.id);
      return at;
    };
    const flag = async () => (await w.openLandingFlags()).find((f) => f.measure === "check")!;
    return { b, shop, w, toldAt, flag };
  }

  it("tells a flag told over a day ago again where its last day still fails its test, and moves its stamp", async () => {
    const { b, shop, w, toldAt, flag } = await told();
    const before = await toldAt(25);
    // 13 runs, the first failing on its change: 12 passing.
    await b.fill(shop, 0, { landed: 0, landMs: 0, runs: 13, lost: 0, checkMs: 8 * M, start: DAY_START, files: { "src/store.test.ts": 50_000 } });
    expect((await checkLandingSpeed(w, NOW)).told).toBe(1);
    const f = await flag();
    expect(f.wokenAt).not.toBe(before);
    expect(f).toMatchObject({ toldBeforeAt: before, toldBeforeValue: 7 * M, toldValue: f.now });
    const words = b.tells.at(-1)!.words;
    expect(words).toContain(`The landing-speed reading repeats a finding on ${shop.product.name}'s landings`);
    expect(words).toContain("This is a repeat, not a new finding");
    expect(words).toContain(`Last told ${before.slice(0, 16).replace("T", " ")} UTC, when the last 7 days read 7.0 min. The last 24 hours read 8.0 min over 12 passing runs, still past it.`);
    expect(words).toContain("app's suite check, its slowest test files");
    expect(words).toContain("start from what you did when it was last told");
    expect(words).not.toContain("finds " + shop.product.name);
  });

  it("leaves a flag whose last day is back within quiet while the week is still past", async () => {
    const { b, shop, w, toldAt, flag } = await told();
    await toldAt(25);
    await b.fill(shop, 0, { landed: 0, landMs: 0, runs: 12, lost: 0, checkMs: 5 * M, start: DAY_START });
    expect((await checkLandingSpeed(w, NOW)).told).toBe(0);
    expect((await flag()).now).toBeGreaterThan(6 * M);
  });

  it("doesn't tell again a flag told under a day ago, or on a last day under FLOOR", async () => {
    const { b, shop, w, toldAt } = await told();
    await toldAt(23);
    // 10 runs, the first failing on its change: 9 passing, under FLOOR.
    await b.fill(shop, 0, { landed: 0, landMs: 0, runs: 10, lost: 0, checkMs: 8 * M, start: DAY_START });
    expect((await checkLandingSpeed(w, NOW)).told).toBe(0);
    await toldAt(25);
    expect((await checkLandingSpeed(w, NOW)).told).toBe(0);
    // One more passing run makes 10: the day decides, and tells again.
    await b.fill(shop, 0, { landed: 0, landMs: 0, runs: 2, lost: 0, checkMs: 8 * M, start: new Date(NOW.getTime() - 3 * H) });
    expect((await checkLandingSpeed(w, NOW)).told).toBe(1);
  });

  it("puts the earlier stamp back where a re-tell's words never arrive", async () => {
    const { b, shop, w, toldAt, flag } = await told();
    const before = await toldAt(25);
    await b.fill(shop, 0, { landed: 0, landMs: 0, runs: 12, lost: 0, checkMs: 8 * M, start: DAY_START });
    expect((await checkLandingSpeed(w, NOW)).told).toBe(1);
    await b.tells.at(-1)!.unreached();
    expect(await flag()).toMatchObject({ wokenRole: "tech_lead", wokenAt: before, toldValue: 7 * M });
    // Still told, so the next tick re-tells it rather than telling it as new.
    expect((await checkLandingSpeed(w, new Date(NOW.getTime() + H))).told).toBe(1);
    expect(b.tells.at(-1)!.words).toContain("This is a repeat");
  });

  it("tells a product's new and re-told flags in one tell, each said as what it is", async () => {
    const { b, shop, w, toldAt } = await told();
    await toldAt(25);
    // The last day's landings slow enough to raise the landing target as new.
    await b.fill(shop, 0, { landed: 12, landMs: 30 * M, runs: 12, lost: 0, checkMs: 8 * M, start: DAY_START });
    const w2 = { ...w, targetsLines: async () => new Map([[shop.product.id, `${TARGET}; Q11 15 min landing p50`]]) };
    const tellsBefore = b.tells.length;
    expect((await checkLandingSpeed(w2, NOW)).told).toBe(2);
    expect(b.tells).toHaveLength(tellsBefore + 1);
    const { words, tell } = b.tells.at(-1)!;
    expect(tell.flags.map((f) => [f.measure, f.toldBeforeAt !== null])).toEqual([["check", true], ["landing", false]]);
    expect(words).toContain(`The landing-speed reading finds ${shop.product.name}'s landings slower`);
    expect(words).toContain("And told again: you were told of this measure before");
    const [fresh, again] = words.split("And told again");
    expect(fresh).toContain("from land to landed took");
    expect(fresh).not.toContain("Last told");
    expect(again).toContain("its suite check took");
  });

  /* AFK-3329: a missed target gets the tech lead's decision for each file. */
  it("asks the tech lead to decide for each file it names, with no section where its standard has none", async () => {
    const { b } = await told();
    const words = b.tells.at(-1)!.words;
    expect(words).toContain("decide what to do about each of its slowest files named above, and record it with decide_landing_flag");
    expect(words).toContain("hasn't changed for four weeks, push its tests down to that seam. Where the seam still moves, leave the tests' level alone and take the fix the split points to: make its fixtures cheaper");
    // AFK-8395: each file's time split by cause before its fix, and the edge made cheaper among the fixes.
    expect(words).toContain("Before you name a file's fix, split its time by cause: what it sends its edges, its fixtures, the processes it starts and the modules it loads.");
    expect(words).toContain("make its edge cheaper to reach while it stays real");
    expect(words).toContain("narrow what it loads; or add capacity.");
    // Shards among the levers, as the repo's own file declares them (AFK-4129).
    expect(words).toContain("- Shards: where its tests take its time, declare `shards: N` on the check, so a cell runs N copies side by side, each told AFK_SHARD (1 to N) and AFK_SHARDS, which it hands to the test runner's shard flag");
    expect(words).toContain("Verification standard has no Test shape section yet");
  });

  /* AFK-4131: the levers on a check as a whole, beside its files. */
  it("offers the tech lead shards, room, lanes and the time before the command, each a change to the repo's own .afk/checks.yaml", async () => {
    const { b } = await told();
    const words = b.tells.at(-1)!.words;
    expect(words).toContain("Each of these levers is a change to the check as the repo's own .afk/checks.yaml declares it, never to the lander");
    expect(words).toContain("(`vitest run --shard=$AFK_SHARD/$AFK_SHARDS`, `playwright test --shard=$AFK_SHARD/$AFK_SHARDS`)");
    expect(words).toContain("- Room: set its `cpu:` and `memory:` against what its place gives a check, and the workers of its test runner to the CPUs it asks for.");
    expect(words).toContain("- Lanes: a `lane:` makes its checks wait in turn. Take a check out of its lane where its place could run it beside the others.");
    expect(words).toContain("- Its time before its command: where its pod spends much of the run before the command starts");
    // Beside the seam and cheaper fixtures, never in their place.
    expect(words).toContain("push its tests down to that seam");
    expect(words).toContain("make its fixtures cheaper");
  });

  it("names no product but the one told, whichever product it tells", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    const other = await b.product("Elsewhere", ["tech_lead"]);
    for (const p of [shop, other]) await b.fill(p, 0, { landed: 12, landMs: 6 * M, runs: 20, lost: 0, checkMs: 7 * M, files: { "src/store.test.ts": 40_000 } });
    expect((await checkLandingSpeed(b.world([shop.product, other.product], new Map([[shop.product.id, TARGET], [other.product.id, TARGET]])), NOW)).told).toBe(2);
    for (const [p, them] of [[shop, other], [other, shop]] as const) {
      const words = b.tells.find((t) => t.tell.productId === p.product.id)!.words;
      expect(words).toContain(p.product.name);
      expect(words).toContain("never to the lander");
      expect(words).not.toContain(them.product.name);
    }
  });

  /* AFK-4127: work several checks repeat can be one check the others need. */
  it("names the needs lever: one check that keeps what it makes, which the others need", async () => {
    const { b } = await told();
    const words = b.tells.at(-1)!.words;
    expect(words).toContain("- Needs: where several checks repeat the same work before their tests run (an install, a migrated pool, a build), make that work one check the others name in `needs:`, which keeps what it makes with `keep:`");
    expect(words).toContain("never to the lander");
  });

  /* AFK-4128: a check that keeps what it makes may be reused by key. */
  it("names the key lever: a key naming every file a keeping check reads, never on a check that only judges", async () => {
    const { b } = await told();
    const words = b.tells.at(-1)!.words;
    expect(words).toContain("- Keys: where a check that keeps what it makes (an install, a migrated pool, a build) makes the same thing landing after landing, give it a `key:` naming every file it reads");
    expect(words).toContain("a check that only judges takes no key");
  });

  it("names the product's Test shape section where its Verification standard has one", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    const doc = await b.store.createDoc({ productId: shop.product.id, roleJob: "tech_lead" }, "Verification standard", "# Verification standard\n\n## Proof\n\n## Test shape (starter version 1)\n\nA test pays for what it reaches.\n");
    await b.fill(shop, 0, { landed: 12, landMs: 6 * M, runs: 20, lost: 0, checkMs: 7 * M, files: { "src/store.test.ts": 40_000 } });
    expect((await checkLandingSpeed(b.world([shop.product], new Map([[shop.product.id, TARGET]])), NOW)).told).toBe(1);
    expect(b.tells.at(-1)!.words).toContain(`Test shape section describes how tests reach its edges: read it first, with read_doc on doc ${doc.id} and section "Test shape (starter version 1)".`);
  });

  it("asks nothing of an ops manager standing in, which holds no decide_landing_flag", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["ops_manager"]);
    await b.fill(shop, 0, { landed: 12, landMs: 6 * M, runs: 20, lost: 0, checkMs: 7 * M, files: { "src/store.test.ts": 40_000 } });
    expect((await checkLandingSpeed(b.world([shop.product], new Map([[shop.product.id, TARGET]])), NOW)).told).toBe(1);
    const { role, words } = b.tells.at(-1)!;
    expect(role).toBe("ops_manager");
    expect(words).toContain("its slowest test files");
    expect(words).not.toContain("decide_landing_flag");
  });

  it("names the decision's day in a re-tell, and says it has passed", async () => {
    const { b, shop, w, toldAt } = await told();
    await toldAt(25);
    const decided = await b.store.decideLandingFlag(
      { productId: shop.product.id, repo: "app", check: "suite", basis: "target" },
      { files: [{ path: "src/store.test.ts", action: "none", todo: null, reason: "runs from before the cuts" }], backBy: "2026-11-19", decidedBy: "tech-lead-session", decidedAt: "2026-11-18T09:00:00.000Z" },
    );
    expect(decided?.decision).toMatchObject({ backBy: "2026-11-19", decidedBy: "tech-lead-session" });
    await b.fill(shop, 0, { landed: 0, landMs: 0, runs: 13, lost: 0, checkMs: 8 * M, start: DAY_START, files: { "src/store.test.ts": 50_000 } });
    expect((await checkLandingSpeed(w, NOW)).told).toBe(1);
    const { words, tell } = b.tells.at(-1)!;
    expect(words).toContain("You decided on 2026-11-18: src/store.test.ts, leave it (runs from before the cuts). You said it would be back within by 2026-11-19, and that day has passed: say why it didn't hold, and decide again.");
    expect((tell.flags[0] as TellFlag).backByPassed).toBe(true);
  });

  it("names the decision's day in a re-tell, and says it is still ahead", async () => {
    const { b, shop, w, toldAt } = await told();
    await toldAt(25);
    await b.store.decideLandingFlag(
      { productId: shop.product.id, repo: "app", check: "suite", basis: "target" },
      { files: [{ path: "src/store.test.ts", action: "cheaper_fixtures", todo: "AFK-1", reason: null }, { path: "src/other.test.ts", action: "none", todo: null, reason: "its seam moves weekly" }], backBy: "2026-11-20", decidedBy: "s", decidedAt: "2026-11-19T09:00:00.000Z" },
    );
    await b.fill(shop, 0, { landed: 0, landMs: 0, runs: 13, lost: 0, checkMs: 8 * M, start: DAY_START, files: { "src/store.test.ts": 50_000 } });
    expect((await checkLandingSpeed(w, NOW)).told).toBe(1);
    // The day is the 20th itself, so not yet over at noon on it.
    expect(b.tells.at(-1)!.words).toContain("You decided on 2026-11-19: src/store.test.ts, make its fixtures cheaper (AFK-1); src/other.test.ts, leave it (its seam moves weekly). You said it would be back within by 2026-11-20, which is still ahead.");
  });

  it("tells an ops manager standing in nothing of a decision, even once its day has passed", async () => {
    const { b, shop, w, toldAt } = await told();
    await b.store.decideLandingFlag(
      { productId: shop.product.id, repo: "app", check: "suite", basis: "target" },
      { files: [{ path: "src/store.test.ts", action: "none", todo: null, reason: "runs from before the cuts" }], backBy: "2026-11-19", decidedBy: "tech-lead-session", decidedAt: "2026-11-18T09:00:00.000Z" },
    );
    // The tech lead is turned off within the spell: the ops manager stands in for the re-tell.
    await toldAt(25);
    const standIn = { ...shop.product, rolesOn: ["ops_manager"] as RoleJob[] };
    await b.fill(shop, 0, { landed: 0, landMs: 0, runs: 13, lost: 0, checkMs: 8 * M, start: DAY_START, files: { "src/store.test.ts": 50_000 } });
    expect((await checkLandingSpeed({ ...w, products: async () => [standIn] }, NOW)).told).toBe(1);
    const { role, words, tell } = b.tells.at(-1)!;
    expect(role).toBe("ops_manager");
    expect(words).toContain("This is a repeat");
    expect(words).not.toContain("You decided");
    expect(words).not.toContain("decide again");
    expect(words).not.toContain("back within by");
    expect(words).not.toContain("decide_landing_flag");
    expect((tell.flags[0] as TellFlag).decision).toBeNull();
  });

  it("keeps a decision while the flag stands or comes back within its hold, and drops it with a new spell", async () => {
    const { b, shop, w, flag } = await told();
    const key = { productId: shop.product.id, repo: "app", check: "suite", basis: "target" as const };
    const decision = { files: [{ path: "src/store.test.ts", action: "push_down" as const, todo: "AFK-2", reason: null }], backBy: null, decidedBy: "s", decidedAt: NOW.toISOString() };
    await b.store.decideLandingFlag(key, decision);
    const f = await flag();
    expect(f.decision).toEqual(decision);
    // Back within its 24-hour hold: the same spell, decision kept.
    await b.store.clearLandingFlags([f], new Date(NOW.getTime() + H).toISOString());
    await b.store.noteLandingFlags([f], new Date(NOW.getTime() + 2 * H).toISOString());
    expect((await flag()).decision).toEqual(decision);
    // Past its hold: a new finding, with no decision.
    await b.store.clearLandingFlags([f], new Date(NOW.getTime() + 3 * H).toISOString());
    await b.store.noteLandingFlags([f], new Date(NOW.getTime() + 30 * H).toISOString());
    expect(await flag()).toMatchObject({ decision: null, wokenAt: null });
    // A cleared flag takes no decision, nor a flag on another measure.
    await b.store.clearLandingFlags([f], new Date(NOW.getTime() + 31 * H).toISOString());
    expect(await b.store.decideLandingFlag(key, decision)).toBeNull();
  });
});

describe("the place's words (AFK-8647)", () => {
  const placeFlag = (now: number, than: number): TellFlag => ({
    productId: "a", repo: "", measure: "place", check: "", basis: "week_before", now, than,
    since: "2026-11-04T10:00:00.000Z", seenAt: "2026-11-04T10:00:00.000Z", clearedAt: null, wokenRole: null, wokenAt: null,
    toldValue: null, toldBeforeAt: null, toldBeforeValue: null, lastDay: null, decision: null, backByPassed: null,
  });
  const told = (f: TellFlag) =>
    String(landingSpeedTask({ product: { id: "a", name: "afk" }, flags: [f], queues: [], place: "told", platform: true, files: [], places: [], starts: [], decide: null }));

  it("says what counted each product as slower, afk's own count, and what the rule leaves to each check's own flag", () => {
    const words = told(placeFlag(5, 6));
    expect(words).toContain("each with more than half of those checks more than a fifth above the 7 days before, so the lander's place slowed");
    expect(words).toContain("Of afk's own, 5 of its 6 judged checks rose.");
    expect(words).toContain("A place slowdown that raises half or fewer of a product's checks raises no place flag: each such check's own flag tells it.");
    expect(words).toContain("File one todo on afk's list");
  });

  it("gives afk with no judged check words of its own rather than a count of nothing", () => {
    const words = told(placeFlag(0, 0));
    expect(words).toContain("None of afk's own checks was judged against the 7 days before, so it counted for nothing here.");
    expect(words).not.toContain("0 of");
  });
});

describe("the words of a re-tell (AFK-3287)", () => {
  const base = { productId: "p", repo: "app", since: "2026-10-25T10:00:00.000Z", seenAt: "2026-10-28T10:00:00.000Z", clearedAt: null, wokenRole: "tech_lead", wokenAt: "2026-10-28T10:19:00.000Z" };
  const checkFlag: TellFlag = { ...base, measure: "check", check: "suite", basis: "target", now: 7.42 * M, than: 6 * M, toldValue: 7.42 * M, toldBeforeAt: "2026-10-25T10:19:00.000Z", toldBeforeValue: 7.4 * M, lastDay: { now: 7.91 * M, count: 78 }, decision: null, backByPassed: null };
  const lostFlag: TellFlag = { ...base, measure: "lost", check: "suite", basis: "week_before", now: 0.1, than: 0.05, toldValue: 0.1, toldBeforeAt: "2026-10-26T09:00:00.000Z", toldBeforeValue: null, lastDay: { now: 0.12, count: 40 }, decision: null, backByPassed: null };
  const words = String(landingSpeedTask({
    product: { id: "p", name: "Shop" },
    flags: [checkFlag, lostFlag],
    queues: [],
    place: null,
    platform: false,
    files: [{ repo: "app", check: "suite", slowest: [{ path: "src/session-manager.test.ts", medianMs: 100_000, runs: 78 }], rising: [{ path: "src/ready-sweep.test.ts", medianMs: 30_000, runs: 78, thanMs: 20_000 }], noReport: null, timedWhole: false }],
    places: [],
    starts: [],
    decide: null,
  }));

  it("names the earlier tell and its figure, and the week's and the last day's figures with the count", () => {
    expect(words).toContain("The landing-speed reading repeats a finding on Shop's landings: you were told of these measures before");
    expect(words).toContain("its suite check took 7.4 min at the median passing run in the last 7 days, against 6.0 min, its signed target. Last told 2026-10-25 10:19 UTC, when the last 7 days read 7.4 min. The last 24 hours read 7.9 min over 78 passing runs, still past it.");
    // A tell from before the figure was kept says only when.
    expect(words).toContain("against 5%, the 7 days before. Last told 2026-10-26 09:00 UTC. The last 24 hours read 12% over 40 runs, still past it.");
  });

  it("names a check's slowest and rising files, and never calls the repeat a new finding", () => {
    expect(words).toContain("its slowest test files at the median passing run in the last 7 days: src/session-manager.test.ts (1.7 min)");
    expect(words).toContain("Its files that rose most against the 7 days before: src/ready-sweep.test.ts (30.0 s, against 20.0 s)");
    expect(words).toContain("This is a repeat, not a new finding");
    expect(words).not.toContain("finds Shop's landings slower");
    expect(words).toContain("File a todo only for a cause nothing filed then covers");
  });
});

describe("the test-shape figures (AFK-3328)", () => {
  // Ten files: f0 takes 9 s and each other 1 s, two tests apiece, and f0 one skipped test more.
  const FILES = Array.from({ length: 10 }, (_, i) => ({ path: `src/f${i}.test.ts`, ms: i === 0 ? 9_000 : 1_000 }));
  const REPORTS: Record<"jest" | "junit" | "playwright", string> = {
    jest: JSON.stringify({
      testResults: FILES.map((f, i) => ({
        name: `/work/${f.path}`,
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_000_000 + f.ms,
        assertionResults: [
          { ancestorTitles: [], title: "one", status: "passed", failureMessages: [] },
          { ancestorTitles: [], title: "two", status: "passed", failureMessages: [] },
          ...(i === 0 ? [{ ancestorTitles: [], title: "off", status: "pending", failureMessages: [] }] : []),
        ],
      })),
    }),
    junit: `<testsuites>${FILES.map(
      (f, i) =>
        `<testsuite name="${f.path}" time="${f.ms / 1000}"><testcase classname="${f.path}" name="one" time="0.1"/><testcase classname="${f.path}" name="two" time="0.1"/>${i === 0 ? `<testcase classname="${f.path}" name="off"><skipped/></testcase>` : ""}</testsuite>`,
    ).join("")}</testsuites>`,
    playwright: JSON.stringify({
      suites: FILES.map((f, i) => ({
        title: f.path,
        file: f.path,
        specs: [
          { title: "one", file: f.path, tests: [{ status: "expected", results: [{ duration: f.ms / 2 }] }] },
          { title: "two", file: f.path, tests: [{ status: "expected", results: [{ duration: f.ms / 2 }] }] },
          ...(i === 0 ? [{ title: "off", file: f.path, tests: [{ status: "skipped", results: [] }] }] : []),
        ],
      })),
    }),
  };

  /** `n` landings that landed this week, each changing one test file and two others, with a passing suite run of 5 min timed by `report`. */
  const landWith = async (b: Awaited<ReturnType<typeof board>>, p: { product: Product; sessionId: string }, report: string | null, counted = true) => {
    const n = 12;
    for (let i = 0; i < n; i++) {
      const created = new Date(NOW.getTime() - (48 + i) * H);
      const id = randomUUID();
      const request = { todoRef: "T-1", confirm: { what: "x", paths: ["src/f0.test.ts", "src/lib/x.ts", "src/lib/y.ts"], diff: "" } };
      await b.sql(
        `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, request, created_at, started_at, ended_at)
         VALUES (?, ?, 'app', ?, 'T-1', 'b', 'abc', 'landed', ?, ?, ?, ?)`,
        id, p.product.id, p.sessionId, JSON.stringify(request), created.toISOString(), new Date(created.getTime() + M).toISOString(), new Date(created.getTime() + 7 * M).toISOString(),
      );
      const run = randomUUID();
      await b.sql(
        `INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, output, started_at, ended_at)
         VALUES (?, ?, 'app', ?, 'suite', 'land', 'abc', 'passed', NULL, ?, ?)`,
        run, p.product.id, id, new Date(created.getTime() + M).toISOString(), new Date(created.getTime() + 6 * M).toISOString(),
      );
      if (report) {
        // What the lander keeps from a check's report (recordReports in flaky-tests.ts).
        const r = parseTestReport(report);
        await b.store.recordTestFileTimes(run, r.files, counted ? testsRan(r) : undefined);
      }
    }
  };

  it.each(["jest", "junit", "playwright"] as const)("reads all three from a %s report", async (format) => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await landWith(b, shop, REPORTS[format]);
    // A landing that failed and one asked before requests were kept change nothing counted.
    await b.sql(
      `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, request, created_at, started_at, ended_at)
       VALUES (?, ?, 'app', ?, 'T-2', 'c', 'abc', 'failed', ?, ?, ?, ?)`,
      randomUUID(), shop.product.id, shop.sessionId, JSON.stringify({ confirm: { paths: ["src/lib/z.ts"] } }), new Date(NOW.getTime() - 30 * H).toISOString(), new Date(NOW.getTime() - 30 * H).toISOString(), new Date(NOW.getTime() - 29 * H).toISOString(),
    );
    await b.sql(
      `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at)
       VALUES (?, ?, 'app', ?, 'T-3', 'd', 'abc', 'landed', ?, ?, ?)`,
      randomUUID(), shop.product.id, shop.sessionId, new Date(NOW.getTime() - 30 * H).toISOString(), new Date(NOW.getTime() - 30 * H).toISOString(), new Date(NOW.getTime() - 29 * H).toISOString(),
    );
    const [week, before] = (await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW))).windows;
    const suite = week.checks.find((c) => c.check === "suite")!;
    // 20 tests ran a run (the skipped one left out), in the runs' 5 min.
    // Its files' 18 s summed over the 20 tests: 900 ms a test, from spans, as the lander kept them unmarked.
    expect(suite.tests).toEqual({ runs: 12, medianTests: 20, medianMs: 5 * M, msPerTest: (5 * M) / 20, summed: { runs: 12, msPerTest: 900, timed: "span" } });
    // The slowest tenth is f0 alone: 9 s of the files' 18 s.
    expect(suite.slowestTenth).toEqual({ files: 10, slowest: 1, share: 0.5 });
    // f0's test is the one test file of each landing's three.
    expect(week.repos[0].changed).toEqual({ landings: 12, testFiles: 12, otherFiles: 24, testFilesPerLanding: 1, otherFilesPerLanding: 2, testShare: 1 / 3 });
    expect(before.repos).toEqual([]);
  });

  it("counts a changed test file named by any shard's report of a sharded check (AFK-4129)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    const created = new Date(NOW.getTime() - 48 * H);
    const id = randomUUID();
    const request = { todoRef: "T-1", confirm: { what: "x", paths: ["src/a.test.ts", "src/b.test.ts", "src/lib/x.ts"], diff: "" } };
    await b.sql(
      `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, request, created_at, started_at, ended_at)
       VALUES (?, ?, 'app', ?, 'T-1', 'b', 'abc', 'landed', ?, ?, ?, ?)`,
      id, shop.product.id, shop.sessionId, JSON.stringify(request), created.toISOString(), new Date(created.getTime() + M).toISOString(), new Date(created.getTime() + 7 * M).toISOString(),
    );
    // Two shards of the suite, each timing the one file it ran.
    for (const [n, file] of [[1, "src/a.test.ts"], [2, "src/b.test.ts"]] as const) {
      const run = randomUUID();
      await b.sql(
        `INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, output, started_at, ended_at, shard, shards)
         VALUES (?, ?, 'app', ?, 'suite', 'land', 'abc', 'passed', NULL, ?, ?, ?, 2)`,
        run, shop.product.id, id, new Date(created.getTime() + M).toISOString(), new Date(created.getTime() + (5 + n) * M).toISOString(), n,
      );
      await b.store.recordTestFileTimes(run, [{ file, ms: 1000 }], 3);
    }
    const [week] = (await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW))).windows;
    expect(week.repos[0].changed).toMatchObject({ landings: 1, testFiles: 2, otherFiles: 1 });
  });

  it("are null where no report was read, or where it counted no test", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await landWith(b, shop, null);
    const [week] = (await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW))).windows;
    expect(week.checks[0]).toMatchObject({ tests: null, slowestTenth: null });
    expect(week.repos[0].changed).toBeNull();
    // A row kept before the count was (its tests null) still times its files and names its tests.
    const old = await b.product("Old", ["tech_lead"]);
    await landWith(b, old, REPORTS.jest, false);
    const [then] = (await readLandingSpeed(b.store, old.product.id, windowsAt(NOW))).windows;
    expect(then.checks[0]).toMatchObject({ tests: null, slowestTenth: { files: 10, slowest: 1, share: 0.5 } });
    expect(then.repos[0].changed).toMatchObject({ landings: 12, testFiles: 12, otherFiles: 24 });
  });

  /** One landing two days back whose `suite` ran as the shards given, each taking `minutes` over its `files`' times and `tests`, `whole` where its report marked whole files. */
  const ranAs = async (b: Awaited<ReturnType<typeof board>>, p: { product: Product; sessionId: string }, shards: { minutes: number; files: number[]; tests: number; whole?: boolean }[], hoursBack = 48) => {
    const created = new Date(NOW.getTime() - hoursBack * H);
    const id = randomUUID();
    await b.sql(
      `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at)
       VALUES (?, ?, 'app', ?, 'T-1', 'b', 'abc', 'landed', ?, ?, ?)`,
      id, p.product.id, p.sessionId, created.toISOString(), new Date(created.getTime() + M).toISOString(), new Date(created.getTime() + 20 * M).toISOString(),
    );
    for (const [n, s] of shards.entries()) {
      const run = randomUUID();
      await b.sql(
        `INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, output, started_at, ended_at, shard, shards)
         VALUES (?, ?, 'app', ?, 'suite', 'land', 'abc', 'passed', NULL, ?, ?, ?, ?)`,
        run, p.product.id, id, new Date(created.getTime() + M).toISOString(), new Date(created.getTime() + (1 + s.minutes) * M).toISOString(),
        shards.length > 1 ? n + 1 : null, shards.length > 1 ? shards.length : null,
      );
      await b.store.recordTestFileTimes(run, s.files.map((ms, i) => ({ file: `src/s${n}-${i}.test.ts`, ms })), s.tests, s.whole);
    }
  };

  it("gives the files' summed time a test, which capacity leaves where it was as the wall figure falls (AFK-12401)", async () => {
    const b = await board();
    // The same 12 tests in six files of 1 s: once on one worker in 10 min, once on more workers in 3 min, once over three shards of 4 min.
    const one = await b.product("One", ["tech_lead"]);
    await ranAs(b, one, [{ minutes: 10, files: Array(6).fill(1000), tests: 12 }]);
    const workers = await b.product("Workers", ["tech_lead"]);
    await ranAs(b, workers, [{ minutes: 3, files: Array(6).fill(1000), tests: 12 }]);
    const split = await b.product("Split", ["tech_lead"]);
    await ranAs(b, split, [1, 2, 3].map(() => ({ minutes: 4, files: [1000, 1000], tests: 4 })));
    const suiteOf = async (p: { product: Product }) => (await readLandingSpeed(b.store, p.product.id, windowsAt(NOW))).windows[0].checks.find((c) => c.check === "suite")!.tests!;
    const [alone, wider, sharded] = [await suiteOf(one), await suiteOf(workers), await suiteOf(split)];
    expect(alone.msPerTest).toBe((10 * M) / 12);
    expect(wider.msPerTest).toBe((3 * M) / 12);
    expect(sharded.msPerTest).toBe((4 * M) / 12);
    for (const t of [alone, wider, sharded]) expect(t.summed).toEqual({ runs: 1, msPerTest: 500, timed: "span" });
  });

  it("reads the summed figure from the newest timed run's kind alone, and only where every shard timed its files (AFK-12401)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    // Older runs timed spans; the newest timed whole files, hooks included: the window reads the whole ones alone.
    await ranAs(b, shop, [{ minutes: 5, files: [1000], tests: 10 }], 60);
    await ranAs(b, shop, [{ minutes: 5, files: [3000], tests: 10, whole: true }], 50);
    await ranAs(b, shop, [{ minutes: 5, files: [5000], tests: 10, whole: true }], 40);
    // A landing one shard of which timed no file gives no summed figure.
    await ranAs(b, shop, [{ minutes: 5, files: [9000], tests: 10, whole: true }, { minutes: 5, files: [], tests: 10, whole: true }], 30);
    const suite = (await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW))).windows[0].checks.find((c) => c.check === "suite")!;
    expect(suite.tests?.summed).toEqual({ runs: 2, msPerTest: 400, timed: "whole" });
    // Every other reader of the checks' statement leaves the files' sum out (Metrics, a landing's usual times).
    const [plain] = await checksIn(b.store, windowsAt(NOW), { productIds: [shop.product.id] });
    expect(plain?.checks.find((c) => c.name === "suite")?.tests?.summed).toBeNull();
  });

  it("takes the slowest tenth as ceil(n/10) files of the medians", () => {
    const files = (ms: number[]) => ({ files: ms.map((m, i) => ({ path: `f${i}`, runs: 10, medianMs: m, gone: false })) });
    expect(slowestTenthShare(files([]))).toBeNull();
    expect(slowestTenthShare(files([0, 0]))).toBeNull();
    expect(slowestTenthShare(files([4]))).toEqual({ files: 1, slowest: 1, share: 1 });
    // Eleven files make a tenth of two.
    expect(slowestTenthShare(files([5, 3, ...Array(9).fill(1)]))).toEqual({ files: 11, slowest: 2, share: 8 / 17 });
  });
});

describe("module loading and every file, for the codebase pass (AFK-3337)", () => {
  const summary = (imp: string, tests: string, word = "import") =>
    `\x1b[32m✓\x1b[39m src/a.test.ts\n\n \x1b[2m Test Files \x1b[22m \x1b[1m\x1b[32m2 passed\x1b[39m\x1b[22m\n \x1b[2m   Duration \x1b[22m 9.10s\x1b[2m (transform 500ms, setup 0ms, ${word} ${imp}, tests ${tests}, environment 0ms)\x1b[22m\n`;
  /** One landing two days back with a run of `suite` per output given: shards where there are two. */
  const land = async (b: Awaited<ReturnType<typeof board>>, p: { product: Product; sessionId: string }, outputs: (string | null)[], state = "passed") => {
    const created = new Date(NOW.getTime() - 48 * H);
    const id = randomUUID();
    await b.sql(
      `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at)
       VALUES (?, ?, 'app', ?, 'T-1', 'b', 'abc', 'landed', ?, ?, ?)`,
      id, p.product.id, p.sessionId, created.toISOString(), new Date(created.getTime() + M).toISOString(), new Date(created.getTime() + 7 * M).toISOString(),
    );
    for (const [n, output] of outputs.entries()) {
      const run = randomUUID();
      await b.sql(
        `INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, output, started_at, ended_at, shard, shards)
         VALUES (?, ?, 'app', ?, 'suite', 'land', 'abc', ?, ?, ?, ?, ?, ?)`,
        run, p.product.id, id, state, output, new Date(created.getTime() + M).toISOString(), new Date(created.getTime() + 6 * M).toISOString(),
        outputs.length > 1 ? n + 1 : null, outputs.length > 1 ? outputs.length : null,
      );
      await b.store.recordTestFileTimes(run, [{ file: `src/s${n}.test.ts`, ms: 1000 * (n + 1) }, { file: "src/a.test.ts", ms: 4000 }], 3);
    }
  };

  it("gives the share of the workers' time spent loading modules, a landing's shards as one run", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    // Shards summed: import 1.5 s of (0.5 + 1.5 + 2) + (0.5 + 0.5) = 5 s, 0.3.
    await land(b, shop, [summary("1.50s", "2s"), summary("0ms", "500ms")]);
    // Vitest before 4 called it collect: 2 s of 0.5 + 2 + 1.5 = 4 s, a half.
    await land(b, shop, [summary("2s", "1.5s", "collect")]);
    // A third: 1 s of 3 s. The median of 0.3, 1/3 and 0.5 is the third.
    await land(b, shop, [summary("1s", "1.5s")]);
    // Where a shard printed none, or none did, or the run failed, the landing gives no figure.
    await land(b, shop, [summary("9s", "1s"), "Test Files  1 passed (1)"]);
    await land(b, shop, [null]);
    await land(b, shop, [summary("9s", "1s")], "failed");
    const [week, before] = (await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW))).windows;
    const suite = week.checks.find((c) => c.check === "suite")!;
    expect(suite.loading?.runs).toBe(3);
    expect(suite.loading?.share).toBeCloseTo(1 / 3, 6);
    expect(before.checks).toEqual([]);
    // Every other reader of the checks' statement leaves the parse out (Metrics, a landing's usual times).
    const [plain] = await checksIn(b.store, windowsAt(NOW), { productIds: [shop.product.id] });
    expect(plain?.checks.find((c) => c.name === "suite")).toMatchObject({ passed: 5, loading: null });
  });

  it("is null for a runner that prints no breakdown", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await land(b, shop, ["Tests: 12 passed, 12 total\nTime: 4.2 s"]);
    const [week] = (await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW))).windows;
    expect(week.checks[0].loading).toBeNull();
    expect(week.checks[0].untimed).toBeNull();
  });

  it("gives how much of the tests' time no file accounts for, a landing's shards as one run (AFK-3897)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    // One run: tests 6 s, files 1 s + 4 s: 1 s, a sixth.
    await land(b, shop, [summary("1s", "6s")]);
    // Two shards: tests 6 s + 6 s, files (1 + 4) + (2 + 4) s: 1 s, a twelfth.
    await land(b, shop, [summary("1s", "6s"), summary("1s", "6s")]);
    // A shard that printed no breakdown, and a failed run, give no figure.
    await land(b, shop, [summary("1s", "60s"), "Test Files  1 passed (1)"]);
    await land(b, shop, [summary("1s", "60s")], "failed");
    const [week] = (await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW))).windows;
    const suite = week.checks.find((c) => c.check === "suite")!;
    expect(suite.untimed?.runs).toBe(2);
    expect(suite.untimed?.ms).toBeCloseTo(1_000, 6);
    expect(suite.untimed?.share).toBeCloseTo((1 / 6 + 1 / 12) / 2, 6);
    const [plain] = await checksIn(b.store, windowsAt(NOW), { productIds: [shop.product.id] });
    expect(plain?.checks.find((c) => c.name === "suite")?.untimed).toBeNull();
  });

  it("lists every file a named check timed, in the first window alone", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await land(b, shop, [summary("1s", "1s"), summary("1s", "1s")]);
    const windows = windowsAt(NOW);
    const named = (await readLandingSpeed(b.store, shop.product.id, windows, NOW, ["suite"])).windows;
    expect(named[0].checks[0].allFiles).toEqual({
      files: [
        { path: "src/a.test.ts", medianMs: 4000 },
        { path: "src/s1.test.ts", medianMs: 2000 },
        { path: "src/s0.test.ts", medianMs: 1000 },
      ],
      leftOut: 0,
    });
    expect(named[1].checks).toEqual([]);
    const unnamed = (await readLandingSpeed(b.store, shop.product.id, windows)).windows;
    expect(unnamed[0].checks[0]).not.toHaveProperty("allFiles");
  });
});

/* ---------------------------------------------------------------------------
 * Each place's minutes (AFK-3327, P3 of AFK-3284's plan): a check run records
 * where it ran, and the reading gives minutes per landing in each place, its
 * checks ranked within it, naming the check that dominates it.
 * ------------------------------------------------------------------------- */

describe("each place's minutes (AFK-3327)", () => {
  /**
   * `n` landings of Shop's `app` this week, each running a check per entry
   * of `runs` for its minutes in its place (null for a run recorded before
   * places were), and the suite failing on the first, since a failed run's
   * minutes are spent too.
   */
  async function landings(b: Awaited<ReturnType<typeof board>>, shop: { product: Product; sessionId: string }, n: number, runs: { name: string; place: string | null; min: number; before?: (i: number) => number | null; toPod?: (i: number) => number | null }[]) {
    const from = windowsAt(NOW)[0].from as Date;
    for (let i = 0; i < n; i++) {
      const created = new Date(from.getTime() + 48 * H + i * H);
      const id = randomUUID();
      await b.sql(
        `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at)
         VALUES (?, ?, 'app', ?, 'T-1', 'b', 'abc', ?, ?, ?, ?)`,
        id, shop.product.id, shop.sessionId, i === 0 ? "failed" : "landed", created.toISOString(), new Date(created.getTime() + M).toISOString(), new Date(created.getTime() + 20 * M).toISOString(),
      );
      for (const r of runs) {
        await b.sql(
          `INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, output, started_at, ended_at, place, before_ms, steps)
           VALUES (?, ?, 'app', ?, ?, 'land', 'abc', ?, NULL, ?, ?, ?, ?, ?::jsonb)`,
          randomUUID(), shop.product.id, id, r.name, i === 0 && r.name === "suite" ? "failed" : "passed",
          new Date(created.getTime() + M).toISOString(), new Date(created.getTime() + M + r.min * M).toISOString(), r.place, r.before?.(i) ?? null,
          podSteps(created.getTime() + M, r.toPod?.(i) ?? null),
        );
      }
    }
  }

  // A run's steps with its pod made `toPod` ms after it started (AFK-5295), or none.
  const podSteps = (startedMs: number, toPod: number | null) => (toPod === null ? null : JSON.stringify({ podAt: new Date(startedMs + toPod).toISOString(), steps: [] }));

  const MIX = [
    { name: "suite", place: "colima", min: 7 },
    { name: "types", place: "colima", min: 1 },
    { name: "ios", place: "mac", min: 3 },
  ];

  it("gives minutes per landing in each place, every run that ran counted, the checks ranked within it and the one dominating it named", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await landings(b, shop, 12, MIX);
    // Two landings whose only run predates places: they count as landings, in no place.
    await landings(b, shop, 2, [{ name: "lint", place: null, min: 1 }]);
    const [week] = (await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW))).windows;
    expect(week.places.map((p) => p.place)).toEqual(["colima", "mac"]);
    const [colima, mac] = week.places;
    expect(colima.landings).toBe(14);
    expect(colima.msPerLanding).toBeCloseTo((12 * 8 * M) / 14);
    expect(colima.checks.map((c) => [c.check, c.runs, Math.round(c.share * 100)])).toEqual([
      ["suite", 12, 88],
      ["types", 12, 13],
    ]);
    expect(colima.checks[0].msPerLanding).toBeCloseTo((12 * 7 * M) / 14);
    expect(colima.dominant).toEqual({ repo: "app", check: "suite", share: 0.875 });
    // A check alone in its place dominates it: a Mac minute is never hidden among pod minutes.
    expect(mac.msPerLanding).toBeCloseTo((12 * 3 * M) / 14);
    expect(mac.dominant).toEqual({ repo: "app", check: "ios", share: 1 });
  });

  it("names no check where none holds more than half its place, or the place had fewer than FLOOR landings", () => {
    const place = (shares: number[], landings = FLOOR): PlaceFigure => ({
      productId: "p",
      place: "cell",
      landings,
      msPerLanding: 10 * M,
      checks: shares.map((share, i) => ({ repo: "app", check: `c${i}`, runs: landings, msPerLanding: share * 10 * M, share, beforeCommand: null, toPod: null })),
    });
    expect(dominantOf(place([DOMINATES, DOMINATES]))).toBeNull();
    expect(dominantOf(place([0.51, 0.49]))?.check).toBe("c0");
    expect(dominantOf(place([1], FLOOR - 1))).toBeNull();
    expect(dominantOf(place([]))).toBeNull();
  });

  it("names each place's minutes and the check dominating it in the words to the tech lead", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    // The suite slowed against the week before, so the tell goes out.
    await b.fill(shop, 1, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 5 * M });
    await landings(b, shop, 12, MIX);
    await checkLandingSpeed(b.world([shop.product]), NOW);
    const words = b.tells[0].words;
    expect(words).toContain("its suite check took 7.0 min");
    expect(words).toContain("Where its checks' minutes went in the last 7 days");
    expect(words).toContain("- Colima's docker: 8.0 min a landing over 12 landings, 87.5% of it app's suite check, which dominates it.");
    expect(words).toContain("- the Mac service: 3.0 min a landing over 12 landings, 100% of it app's ios check, which dominates it.");
  });

  it("says a place no check dominates as such, and a place it doesn't know by its own name", () => {
    const words = String(landingSpeedTask({
      product: { id: "p", name: "Shop" },
      flags: [{ productId: "p", repo: "app", measure: "check", check: "suite", basis: "target", now: 7 * M, than: 6 * M, since: THIS_WEEK, seenAt: THIS_WEEK, clearedAt: null, wokenRole: null, wokenAt: null, toldValue: null, toldBeforeAt: null, toldBeforeValue: null, lastDay: null, decision: null, backByPassed: null }],
      queues: [],
      place: null,
      platform: false,
      files: [],
      decide: null,
      starts: [],
      places: [
        { place: "cell", landings: 30, msPerLanding: 9 * M, dominant: null },
        { place: "orbit", landings: 30, msPerLanding: M, dominant: { repo: "app", check: "e2e", share: 0.6 } },
      ],
    }));
    expect(words).toContain("- the cell: 9.0 min a landing over 30 landings, no one check taking most of it.");
    expect(words).toContain("- orbit: 1.0 min a landing over 30 landings, 60% of it app's e2e check, which dominates it.");
  });

  it("says nothing of places in a tell where this week's runs carry none", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await b.fill(shop, 1, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 5 * M });
    await b.fill(shop, 0, { landed: 12, landMs: 9 * M, runs: 12, lost: 0, checkMs: 5 * M });
    await checkLandingSpeed(b.world([shop.product]), NOW);
    // Those runs carry no place, as every run before AFK-3327.
    expect(b.tells[0].words).not.toContain("Where its checks' minutes went");
  });

  /* AFK-4131: a check's time before its command. */
  it("gives each check's median time before its command by place, over the runs that recorded one, and unknown where none did", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    // The cell's runs from an older agent record nothing for the first four landings; each pod is a sample of its own.
    await landings(b, shop, 12, [
      { name: "suite", place: "cell", min: 7, before: (i) => (i < 4 ? null : 30_000 + i * 1_000) },
      { name: "types", place: "colima", min: 1 },
    ]);
    const [week] = (await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW))).windows;
    const cell = week.places.find((p) => p.place === "cell")!;
    const colima = week.places.find((p) => p.place === "colima")!;
    // Landings 4 to 11: 34 s to 41 s, so 37.5 s at the median.
    expect(cell.checks[0]).toMatchObject({ check: "suite", runs: 12, beforeCommand: { runs: 8, medianMs: 37_500 } });
    // Colima records none: unknown, never zero.
    expect(colima.checks[0]).toMatchObject({ check: "types", runs: 12, beforeCommand: null });
  });

  /* AFK-5295: a check's time from its run's start to its pod's creation. */
  it("gives each check's median from its run's start to its pod's creation, over the runs that recorded a time before the command and a pod", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await landings(b, shop, 12, [
      // Landings 0 to 3 from an older agent: no times at all. Landings 4 and 5 a pod's later member: a pod, but no time before the command.
      { name: "suite", place: "cell", min: 7, before: (i) => (i < 6 ? null : 30_000), toPod: (i) => (i < 4 ? null : 2_000 + i * 1_000) },
      { name: "types", place: "cell", min: 1, before: () => 20_000 },
    ]);
    const [week] = (await readLandingSpeed(b.store, shop.product.id, windowsAt(NOW))).windows;
    const cell = week.places.find((p) => p.place === "cell")!;
    // Landings 6 to 11: 8 s to 13 s, so 10.5 s at the median.
    expect(cell.checks.find((c) => c.check === "suite")).toMatchObject({ beforeCommand: { runs: 6, medianMs: 30_000 }, toPod: { runs: 6, medianMs: 10_500 } });
    // Runs that recorded no pod: unknown, never zero.
    expect(cell.checks.find((c) => c.check === "types")).toMatchObject({ beforeCommand: { runs: 12, medianMs: 20_000 }, toPod: null });
  });

  it("gives the time before the command of each check it names in the words, or that it is unknown", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    // The suite slowed against the week before, so the tell names it.
    await b.fill(shop, 1, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 5 * M });
    await landings(b, shop, 12, [
      { name: "suite", place: "cell", min: 7, before: (i) => (i % 2 === 0 ? 90_000 : null) },
      { name: "suite", place: "colima", min: 7 },
    ]);
    await checkLandingSpeed(b.world([shop.product]), NOW);
    const words = b.tells[0].words;
    expect(words).toContain("Each check named above, its time before its command in the last 7 days: from the creation of its pod to the start of the command");
    expect(words).toContain("- app's suite check: in the cell, 1.5 min at the median over the 6 of its 12 runs that recorded it; in Colima's docker, unknown: none of its 12 runs there recorded it.");
  });

  it("gives the time from the run's start to its pod beside the time before the command in the words (AFK-5295)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await b.fill(shop, 1, { landed: 12, landMs: 6 * M, runs: 12, lost: 0, checkMs: 5 * M });
    await landings(b, shop, 12, [{ name: "suite", place: "cell", min: 7, before: () => 90_000, toPod: (i) => (i < 6 ? null : 16_000) }]);
    await checkLandingSpeed(b.world([shop.product]), NOW);
    const words = b.tells[0].words;
    expect(words).toContain("the time before that follows: from the run's start to the pod's creation");
    expect(words).toContain("- app's suite check: in the cell, 1.5 min at the median over 12 runs, after 16.0 s from the run starting to the pod being made over 6 of them.");
  });

  it("keeps a run's steps and its time before its command on its row", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    const run = await b.store.startCheckRun({ productId: shop.product.id, repoName: "app", landingId: null, name: "suite", trigger: "schedule", sha: "abc", place: "cell" });
    const steps = { podAt: "2026-11-01T10:00:00Z", steps: [{ name: "check", startedAt: "2026-11-01T10:01:00Z", endedAt: null }] };
    await b.store.recordCheckRunSteps(run.id, steps, 60_000);
    const [row] = (await b.conn.db.prepare("SELECT steps::text AS steps, before_ms FROM check_runs WHERE id = ?").all(run.id)) as { steps: string; before_ms: number }[];
    expect({ steps: JSON.parse(row.steps), before_ms: row.before_ms }).toEqual({ steps, before_ms: 60_000 });
    // A run never given them keeps NULL: unknown.
    const other = await b.store.startCheckRun({ productId: shop.product.id, repoName: "app", landingId: null, name: "suite", trigger: "schedule", sha: "abc", place: "cell" });
    const [none] = (await b.conn.db.prepare("SELECT steps, before_ms FROM check_runs WHERE id = ?").all(other.id)) as { steps: unknown; before_ms: number | null }[];
    expect(none).toEqual({ steps: null, before_ms: null });
  });

  it("records the place a check run is started with, and none where none is given", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    const mac = await b.store.startCheckRun({ productId: shop.product.id, repoName: "app", landingId: null, name: "ios", trigger: "schedule", sha: "abc", place: "mac" });
    const finding = await b.store.startCheckRun({ productId: shop.product.id, repoName: "app", landingId: null, name: "tests", trigger: "schedule", sha: "abc" });
    const placeOf = async (id: string) => ((await b.conn.db.prepare("SELECT place FROM check_runs WHERE id = ?").get(id)) as { place: string | null }).place;
    expect(await placeOf(mac.id)).toBe("mac");
    expect(await placeOf(finding.id)).toBeNull();
  });
});

describe("what the reading asks of a check that timed no test file (AFK-5050)", () => {
  /** Every place and kind the checks parser rules on `report:` for, each on a landing and on a schedule. */
  const shapes = {
    image: "run: x",
    "mac build": "where: mac, mac: { kind: build, scheme: A }",
    "mac test, a scheme": "where: mac, mac: { kind: test, scheme: A }",
    "mac test, a swift package": "where: mac, mac: { kind: test, swift_package: Kit }",
    "mac test, its kind left out": "where: mac, mac: { swift_package: Kit }",
    "mac journey": "where: mac, run: x, mac: { kind: journey, scheme: A, device: iPhone 17 }",
  };
  const ons = { landing: "", schedule: ", on: schedule, every: 1d" };
  const cases = Object.entries(shapes).flatMap(([shape, fields]) => Object.entries(ons).map(([on, when]) => ({ name: `${shape}, on ${on}`, yaml: (more: string) => `image: a\nchecks:\n  suite: { ${fields}${when}${more} }\n` })));

  const takes = (yaml: (more: string) => string) => {
    try {
      parseChecks(yaml(", report: r.json"));
      return true;
    } catch {
      return false;
    }
  };

  it("covers both sides of the parser's rule", () => {
    expect(cases.filter((c) => takes(c.yaml)).map((c) => c.name)).toEqual(["image, on landing", "mac journey, on landing"]);
  });

  it.each(cases)("asks for report: on $name exactly where the parser takes one", ({ yaml }) => {
    const check = parseChecks(yaml("")).checks[0];
    const words = String(landingSpeedTask({
      product: { id: "p", name: "Shop" },
      flags: [{ productId: "p", repo: "app", measure: "check", check: "suite", basis: "target", now: 7 * M, than: 6 * M, since: THIS_WEEK, seenAt: THIS_WEEK, clearedAt: null, wokenRole: null, wokenAt: null, toldValue: null, toldBeforeAt: null, toldBeforeValue: null, lastDay: null, decision: null, backByPassed: null }],
      queues: [],
      place: null,
      platform: false,
      files: [{ repo: "app", check: "suite", slowest: null, rising: [], noReport: reportRefusal(check), timedWhole: false }],
      places: [],
      starts: [],
      decide: null,
    }));
    expect(words.includes("adds `report:`")).toBe(takes(yaml));
    expect(words).toContain("app's suite check timed no test file in the last 7 days");
  });
});

describe("the check as main declares it (AFK-5050)", () => {
  it("reads main's .afk/checks.yaml from a bare repo, and gives null for a check it lacks, a file it lacks or one that doesn't parse", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(tmpdir(), "declared-"));
    try {
      const work = path.join(dir, "work");
      const bare = path.join(dir, "app.git");
      const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" });
      mkdirSync(work);
      git(work, "init", "-q", "-b", "main");
      writeFileSync(path.join(work, "README"), "x\n");
      git(work, "add", "-A");
      git(work, "commit", "-qm", "no checks");
      git(dir, "clone", "-q", "--bare", work, bare);
      expect(await declaredCheckIn(bare, "shell")).toBeNull();
      mkdirSync(path.join(work, ".afk"));
      writeFileSync(path.join(work, ".afk/checks.yaml"), "checks:\n  shell: { where: mac, mac: { kind: test, swift_package: Kit } }\n");
      git(work, "add", "-A");
      git(work, "commit", "-qm", "checks");
      git(work, "push", "-q", bare, "main");
      const shell = await declaredCheckIn(bare, "shell");
      expect(shell && reportRefusal(shell)).toBe("runs xcodebuild or swift test on the Mac, which hands no report back (a journey check does)");
      expect(await declaredCheckIn(bare, "suite")).toBeNull();
      writeFileSync(path.join(work, ".afk/checks.yaml"), "checks:\n  shell: { where: moon }\n");
      git(work, "commit", "-qam", "broken");
      git(work, "push", "-q", bare, "main");
      expect(await declaredCheckIn(bare, "shell")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ---------------------------------------------------------------------------
 * Memory room (AFK-5645): a check's highest peak, or setup's, under the limit
 * its newest run ran under, flagged where it leaves less than a fifth of
 * itself as room, from the line scripts/cpu-use.sh prints.
 * ------------------------------------------------------------------------- */

describe("memory room, from rows (AFK-5645)", () => {
  /** The line scripts/cpu-use.sh prints, with a limit where `max` is given: GiB, or `max` for none; and a held peak where `held` is given, as since AFK-9259. */
  const line = (anon: number, peak: number | "none", max?: number | "max", held?: number) =>
    `[afk] memory: anon peak ${anon.toFixed(2)} GiB, sampled each second; memory.peak ${peak === "none" ? "none" : `${peak.toFixed(2)} GiB`}${max === undefined ? "" : `; memory.max ${max === "max" ? "max" : `${max.toFixed(2)} GiB`}`}${held === undefined ? "" : `; held peak ${held.toFixed(2)} GiB`}`;
  /** A cell run's output: setup's part, where given, and the check's. */
  const output = (check: string, setup?: string) =>
    `${setup !== undefined ? `[afk] setup:\nDone in 649ms\n${setup}\n\n[afk] setup took 1.0s\n` : ""}[afk] check:\n RUN  v4.1.12\n Test Files  3 passed (3)\n${check}\n`;

  /** Passing runs of `name` this week, an hour apart from `start` (two days in), each its own landing `T-1/b<i>`, with these outputs. */
  const runs = async (b: Awaited<ReturnType<typeof board>>, p: { product: Product; sessionId: string }, outputs: (string | null)[], o: { name?: string; start?: Date } = {}) => {
    const start = o.start ?? new Date((windowsAt(NOW)[0].from as Date).getTime() + 48 * H);
    for (const [i, out] of outputs.entries()) {
      const at = new Date(start.getTime() + i * H);
      const id = randomUUID();
      await b.sql(
        `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, started_at, ended_at)
         VALUES (?, ?, 'app', ?, 'T-1', ?, 'abc', 'landed', ?, ?, ?)`,
        id, p.product.id, p.sessionId, `b${i}`, at.toISOString(), at.toISOString(), new Date(at.getTime() + 10 * M).toISOString(),
      );
      await b.sql(
        `INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, output, started_at, ended_at)
         VALUES (?, ?, 'app', ?, ?, 'land', 'abc', 'passed', ?, ?, ?)`,
        randomUUID(), p.product.id, id, o.name ?? "suite", out, at.toISOString(), new Date(at.getTime() + 5 * M).toISOString(),
      );
    }
  };
  const week = async (b: Awaited<ReturnType<typeof board>>, p: { product: Product }) =>
    (await checksIn(b.store, [windowsAt(NOW)[0]], { productIds: [p.product.id] }, { memory: [0] }))[0]!;
  const open = async (w: LandingSpeedWorld) => (await w.openLandingFlags()).map((f) => `${f.measure}:${f.check}:${f.basis}:${f.now}:${f.than}`).sort();

  it("flags a peak inside the fifth with its peak, limit, runs and the landing of the highest, and tells it once", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    // 8.00 GiB under 9.50: 1.2 × 8.00 is 9.60, past the limit.
    await runs(b, shop, [output(line(7.4, 8.4, 9.5)), output(line(8.0, 9.1, 9.5)), output(line(7.9, 9.0, 9.5))]);
    const w = b.world([shop.product]);
    expect((await checkLandingSpeed(w, NOW)).told).toBe(1);
    expect(await open(w)).toEqual(["memory:suite:limit:8:9.5"]);
    const said = b.tells[0].words;
    expect(said).toContain("finds a check of Shop");
    expect(said).toContain("its suite check peaked at 8.00 GiB of anonymous memory in the last 7 days, under its limit of 9.50 GiB over 3 passing runs under it, the highest at the landing from s/T-1/b1.");
    expect(said).toContain("raise it to at least 9.60 GiB");
    expect(said).not.toContain("landings slower");
    // Told once: the next tick tells nobody.
    expect((await checkLandingSpeed(w, new Date(NOW.getTime() + H))).told).toBe(0);
  });

  it("raises no flag on a peak outside the fifth", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    // 7.90 GiB under 9.50: 1.2 × 7.90 is 9.48, inside.
    await runs(b, shop, [output(line(7.9, 9.0, 9.5)), output(line(7.0, 8.0, 9.5))]);
    const w = b.world([shop.product]);
    await checkLandingSpeed(w, NOW);
    expect(await open(w)).toEqual([]);
    expect((await week(b, shop)).checks[0].memory).toEqual({ runs: 2, unread: 0, limitGiB: 9.5, peakGiB: 7.9, at: "T-1/b0" });
  });

  it("clears the flag once a raised limit holds the peak, reading only the runs under the newest limit", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await runs(b, shop, [output(line(8.2, 9.3, 9.5)), output(line(8.0, 9.2, 9.5))]);
    const w = b.world([shop.product]);
    await checkLandingSpeed(w, NOW);
    expect(await open(w)).toEqual(["memory:suite:limit:8.2:9.5"]);
    // The limit raised to 11g: the runs under it are read, and the older ones under 9.5 no longer count.
    await runs(b, shop, [output(line(8.1, 9.2, 11)), output(line(8.3, 9.4, 11))], { start: new Date(NOW.getTime() - 6 * H) });
    expect((await week(b, shop)).checks[0].memory).toEqual({ runs: 2, unread: 0, limitGiB: 11, peakGiB: 8.3, at: "T-1/b1" });
    await checkLandingSpeed(w, new Date(NOW.getTime() + H));
    expect(await open(w)).toEqual([]);
  });

  it("reads setup's memory.peak between its markers, under setup's own limit, apart from the check's anon", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    // Setup peaked at 2.80 GiB of memory.peak (anon 1.00) under 3g; the check's anon 1.00 under 4.75.
    await runs(b, shop, [output(line(1.0, 1.2, 4.75), line(1.0, 2.8, 3)), output(line(0.9, 1.1, 4.75), line(0.4, 0.6, 3))]);
    const w = b.world([shop.product]);
    await checkLandingSpeed(w, NOW);
    expect(await open(w)).toEqual(["memory:setup:limit:2.8:3"]);
    const figs = await week(b, shop);
    expect(figs.setups).toEqual([{ productId: shop.product.id, repo: "app", memory: { runs: 2, unread: 0, limitGiB: 3, peakGiB: 2.8, at: "T-1/b0" } }]);
    expect(figs.checks[0].memory).toEqual({ runs: 2, unread: 0, limitGiB: 4.75, peakGiB: 1, at: "T-1/b0" });
    expect(b.tells[0].words).toContain(
      "setup peaked at 2.80 GiB by `memory.peak` (a line printed before setup's held peak; it counts page cache the kernel can reclaim too), in the last 7 days, under its limit of 3.00 GiB",
    );
  });

  it("reads setup's held peak where its line gives one, so a cold install's memory.peak at its limit raises no flag (AFK-9259)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    // A cold install: memory.peak at the 3g limit, page cache the kernel reclaims, while it held 1.10 GiB.
    await runs(b, shop, [output(line(1.0, 1.2, 4.75, 1.1), line(0.9, 3.0, 3, 1.1)), output(line(0.9, 1.1, 4.75, 1.0), line(0.4, 0.6, 3, 0.5))]);
    const w = b.world([shop.product]);
    await checkLandingSpeed(w, NOW);
    expect(await open(w)).toEqual([]);
    const figs = await week(b, shop);
    expect(figs.setups).toEqual([{ productId: shop.product.id, repo: "app", memory: { runs: 2, unread: 0, limitGiB: 3, peakGiB: 1.1, at: "T-1/b0", held: true } }]);
    // The check's own reading stays its anon, not its held peak.
    expect(figs.checks[0].memory).toEqual({ runs: 2, unread: 0, limitGiB: 4.75, peakGiB: 1, at: "T-1/b0" });
  });

  it("flags setup's held peak where it leaves less than a fifth of itself as room, and says it read the held figure (AFK-9259)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    // 2.60 GiB held under 3g: 1.2 × 2.60 is 3.12, past the limit.
    await runs(b, shop, [output(line(1.0, 1.2, 4.75, 1.1), line(2.4, 3.0, 3, 2.6)), output(line(0.9, 1.1, 4.75, 1.0), line(0.4, 0.6, 3, 0.5))]);
    const w = b.world([shop.product]);
    await checkLandingSpeed(w, NOW);
    expect(await open(w)).toEqual(["memory:setup:limit:2.6:3"]);
    expect(b.tells[0].words).toContain(
      "setup peaked at 2.60 GiB of held memory (its anon, with the file pages still dirty or under writeback, and shmem) in the last 7 days, under its limit of 3.00 GiB",
    );
    expect(b.tells[0].words).toContain("raise it to at least 3.12 GiB");
  });

  it("reads a window of old and new setup lines each by its own figure, and names the figure of the run that set the peak (AFK-9259)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    // An older line's memory.peak at the limit sets the peak beside a new line's low held peak.
    await runs(b, shop, [output(line(1.0, 1.2, 4.75), line(0.9, 3.0, 3)), output(line(0.9, 1.1, 4.75, 1.0), line(0.9, 3.0, 3, 1.1))]);
    const w = b.world([shop.product]);
    await checkLandingSpeed(w, NOW);
    expect(await open(w)).toEqual(["memory:setup:limit:3:3"]);
    expect((await week(b, shop)).setups[0].memory).toEqual({ runs: 2, unread: 0, limitGiB: 3, peakGiB: 3, at: "T-1/b0" });
    expect(b.tells[0].words).toContain("setup peaked at 3.00 GiB by `memory.peak`");
  });

  it("reads the check's last line where the output's tail cut past both markers, and no setup there", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    // The 16,000-character tail: setup's part and the check's marker gone, two lines of the check's own command left.
    await runs(b, shop, [`…passed\n${line(2.0, 2.5, 9.5)}\nmore output\n${line(8.5, 9.4, 9.5)}\n`]);
    const figs = await week(b, shop);
    expect(figs.checks[0].memory).toEqual({ runs: 1, unread: 0, limitGiB: 9.5, peakGiB: 8.5, at: "T-1/b0" });
    expect(figs.setups).toEqual([]);
  });

  it("counts a run with no whole line as unread, never as room, and flags nothing on unread runs alone", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    // No line; a line from before AFK-5645, which names no limit; a setup with no memory.peak (AFK-6628); and one read run.
    await runs(b, shop, [null, output(line(9.4, 9.5)), output(line(7.0, 7.5, 9.5), line(1.0, "none", 3)), output(line(8.0, 8.5, 9.5), line(1.0, 1.5))]);
    const figs = await week(b, shop);
    expect(figs.checks[0].memory).toEqual({ runs: 2, unread: 2, limitGiB: 9.5, peakGiB: 8, at: "T-1/b3" });
    expect(figs.setups).toEqual([{ productId: shop.product.id, repo: "app", memory: { runs: 0, unread: 2, limitGiB: null, peakGiB: null, at: null } }]);
    const w = b.world([shop.product]);
    await checkLandingSpeed(w, NOW);
    expect(await open(w)).toEqual(["memory:suite:limit:8:9.5"]);
    expect(b.tells[0].words).toContain("over 2 passing runs under it (2 more printed no whole `[afk] memory:` line, so are unread)");

    // Only unread runs: nothing read, no flag.
    const b2 = await board();
    const other = await b2.product("Other", ["tech_lead"]);
    await runs(b2, other, [null, output(line(9.4, 9.5))]);
    const w2 = b2.world([other.product]);
    await checkLandingSpeed(w2, NOW);
    expect(await open(w2)).toEqual([]);
    expect((await week(b2, other)).checks[0].memory).toEqual({ runs: 0, unread: 2, limitGiB: null, peakGiB: null, at: null });
  });

  it("flags nothing under no limit, and reads no memory in a window nobody asked for", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await runs(b, shop, [output(line(8.0, 9.0, "max"))]);
    const w = b.world([shop.product]);
    await checkLandingSpeed(w, NOW);
    expect(await open(w)).toEqual([]);
    expect((await week(b, shop)).checks[0].memory).toEqual({ runs: 1, unread: 0, limitGiB: null, peakGiB: 8, at: "T-1/b0" });
    const [unasked] = await checksIn(b.store, [windowsAt(NOW)[0]], { productIds: [shop.product.id] });
    expect(unasked!.checks[0].memory).toBeNull();
    expect(unasked!.setups).toEqual([]);
  });

  it("tells it again a day on while the last 24 hours still pass the fifth under the flag's limit", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    const day = dayWindowAt(new Date(NOW.getTime() + 25 * H));
    // One run in the 24 hours before the re-tell, past the fifth, under the same limit.
    await runs(b, shop, [output(line(8.0, 9.0, 9.5))]);
    await runs(b, shop, [output(line(8.2, 9.2, 9.5))], { start: new Date((day.from as Date).getTime() + H) });
    const w = b.world([shop.product]);
    // A tell stamps its claim by the wall clock, so the clock is NOW's here.
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    try {
      expect((await checkLandingSpeed(w, NOW)).told).toBe(1);
      vi.setSystemTime(new Date(NOW.getTime() + 25 * H));
      expect((await checkLandingSpeed(w, new Date(NOW.getTime() + 25 * H))).told).toBe(1);
    } finally {
      vi.useRealTimers();
    }
    expect(b.tells[1].words).toContain("The last 24 hours read 8.20 GiB over 1 passing runs, still past it.");
  });

  it("ranks a memory flag by the room it lacks, and a last day under another limit isn't past it", () => {
    expect(overBy({ measure: "memory", now: 8, than: 9.5 })).toBeCloseTo(0.0105, 3);
    expect(overBy({ measure: "memory", now: 7, than: 9.5 })).toBeLessThan(0);
    const flag = { productId: "p", repo: "app", measure: "memory" as const, check: "suite", basis: "limit" as const, than: 9.5 };
    const at = (limitGiB: number, peakGiB: number) => ({ landings: null, checks: { checks: [{ productId: "p", repo: "app", name: "suite", memory: { runs: 3, unread: 0, limitGiB, peakGiB, at: null } }], slowest: null, setups: [] } as never });
    expect(stillPast(flag, at(9.5, 8.1))).toEqual({ now: 8.1, count: 3 });
    expect(stillPast(flag, at(9.5, 7.5))).toBeNull();
    expect(stillPast(flag, at(11, 9.5))).toBeNull();
  });

  /** Scheduled runs of `name` on main this week (AFK-9587), an hour apart from two days in, each with no landing, at commit a9ec2b0…, with these states and outputs. */
  const scheduled = async (b: Awaited<ReturnType<typeof board>>, p: { product: Product }, outs: { state?: string; output: string | null; name?: string }[]) => {
    const start = new Date((windowsAt(NOW)[0].from as Date).getTime() + 48 * H);
    for (const [i, o] of outs.entries()) {
      const at = new Date(start.getTime() + i * H);
      await b.sql(
        `INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, output, started_at, ended_at)
         VALUES (?, ?, 'app', NULL, ?, 'schedule', 'a9ec2b0d1e2f', ?, ?, ?, ?)`,
        randomUUID(), p.product.id, o.name ?? "e2e", o.state ?? "passed", o.output, at.toISOString(), new Date(at.getTime() + 5 * M).toISOString(),
      );
    }
  };

  it("flags a check that runs only on a schedule past the fifth, naming its run on main, and says no landing fails it (AFK-9587)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    // 5.20 GiB under 6.00: 1.2 × 5.20 is 6.24, past the limit; the run an hour on peaked lower.
    await scheduled(b, shop, [{ output: output(line(5.2, 5.5, 6)) }, { output: output(line(4.55, 5.0, 6)) }]);
    const w = b.world([shop.product]);
    expect((await checkLandingSpeed(w, NOW)).told).toBe(1);
    expect(await open(w)).toEqual(["memory:e2e:limit:5.2:6"]);
    const said = b.tells[0].words;
    expect(said).toContain("its e2e check peaked at 5.20 GiB of anonymous memory in the last 7 days, under its limit of 6.00 GiB over 2 passing runs under it, the highest at the scheduled run on app's main at a9ec2b0, which ended at 12:05 UTC on 15 Nov 2026.");
    expect(said).toContain("A run past its limit is killed:");
    expect(said).not.toContain("killed twice in one landing");
    expect(said).not.toContain("the landing from s/");
    expect((await week(b, shop)).checks).toMatchObject([{ name: "e2e", runs: 0, passed: 0, lost: 0, medianMs: null, memory: { runs: 2, unread: 0, limitGiB: 6, peakGiB: 5.2, at: null, scheduled: { sha: "a9ec2b0d1e2f", endedAt: "2026-11-15T12:05:00.000Z" }, onlyScheduled: true } }]);
  });

  it("flags nothing where a scheduled run's peak leaves a fifth of room (AFK-9587)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    // 4.55 GiB under 6.00: 1.2 × 4.55 is 5.46, inside the limit.
    await scheduled(b, shop, [{ output: output(line(4.55, 5.0, 6)) }]);
    const w = b.world([shop.product]);
    await checkLandingSpeed(w, NOW);
    expect(await open(w)).toEqual([]);
    expect(b.tells).toEqual([]);
  });

  it("keeps scheduled runs out of every landing figure and setup's, and reads them only where the hourly check asks (AFK-9587)", async () => {
    const b = await board();
    const shop = await b.product("Shop", ["tech_lead"]);
    await runs(b, shop, [output(line(7.0, 8.0, 9.5), line(1.0, 2.0, 3)), output(line(7.5, 8.5, 9.5), line(1.0, 2.2, 3))]);
    const before = await week(b, shop);
    const metricsBefore = await checksIn(b.store, [windowsAt(NOW)[0]], { productIds: [shop.product.id] });
    // The scheduled runs: the landings' own check past its fifth, under a pod of another size, with a setup of its own;
    // a failed and an interrupted one; and a scan that prints no memory line.
    await scheduled(b, shop, [
      { name: "suite", output: output(line(9.0, 9.4, 10), line(2.9, 3.0, 3.2)) },
      { state: "failed", output: output(line(5.9, 6.0, 6)) },
      { state: "interrupted", output: null },
      { name: "image-scan", output: "scanned 12 images, 0 findings" },
    ]);
    const after = await week(b, shop);
    // The landings' figures and setup's are as they were.
    expect(after.setups).toEqual(before.setups);
    expect(after.slowest).toEqual(before.slowest);
    const { memory: m0, ...suiteBefore } = before.checks[0];
    const { memory: m1, ...suiteAfter } = after.checks[0];
    expect(after.checks.map((c) => c.name)).toEqual(["suite"]);
    expect(suiteAfter).toEqual(suiteBefore);
    expect(m0).toEqual({ runs: 2, unread: 0, limitGiB: 9.5, peakGiB: 7.5, at: "T-1/b1" });
    // The scheduled run ran under another limit before the newest landing's, so the room is read under the landings' 9.5.
    expect(m1).toEqual(m0);
    // Metrics asks no memory, and landing-usual's reads carry no scheduled read: neither sees a scheduled run.
    expect(await checksIn(b.store, [windowsAt(NOW)[0]], { productIds: [shop.product.id] })).toEqual(metricsBefore);
    const usual = (await checksIn({ checkRunWindows: b.store.checkRunWindows }, [windowsAt(NOW)[0]], { productIds: [shop.product.id] }, { memory: [0] }))[0]!;
    expect(usual).toEqual(before);
  });
});
