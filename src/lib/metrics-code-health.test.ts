import { describe, expect, it } from "vitest";
import { addWeeks } from "./board-calendar";
import type { CodeHealthBegan, CodeHealthLanded, MainReading } from "./domain/code-health";
import type { VerifyAskMark } from "./domain/verify-asks";
import { codeHealthOf, type CodeHealthDeps } from "./metrics-code-health";

/**
 * Metrics' Code health section from the three code-health records (AFK-11279,
 * criteria 2 to 6, 9 and 10): each week's share, set aside, refused and
 * figure at main, a week before a record began left null, and the hotspots
 * or each product's row.
 */

const mondays = Array.from({ length: 6 }, (_, i) => new Date(2026, 10, 30 + 7 * i));
const bounds = mondays.map((m) => [m.getTime(), addWeeks(m, 1).getTime()] as const);
/** An instant `days` after the first Monday, at `hours`. */
const at = (days: number, hours = 12) => new Date(2026, 10, 30 + days, hours).toISOString();

const counts = (newOrChanged: number, smelly: number, explained = 0, unread = 0) => ({
  "functions read": newOrChanged * 3,
  "functions with a smell": smelly,
  "functions a commit body explains": explained,
  "files not read": unread,
  "functions new or changed": newOrChanged,
});

const reading = (productId: string, repo: string, day: number, [past, hotspots = []]: [number, { path: string; functions: number; landings: number }[]?]): MainReading => ({
  id: `${productId}-${repo}-${day}`,
  productId,
  repo,
  startedAt: at(day, 3),
  endedAt: at(day, 4),
  sha: "abc",
  failures: 0,
  state: "read",
  counts: { filesRead: 100, filesUnread: 2, functionsRead: 900, functionsPast: past, filesPast: 1, changedWithFindings: 7, filesWithFindings: 20, hotspots: hotspots.map((h) => ({ ...h, ownFigures: 0 })), peakBytes: null },
});

function deps(world: { landed?: CodeHealthLanded[]; asks?: VerifyAskMark[]; standing?: MainReading[]; readings?: MainReading[]; began: CodeHealthBegan[]; adopted?: string[]; targets?: Record<string, number> }): CodeHealthDeps {
  return {
    codeHealthLandedBetween: async () => world.landed ?? [],
    verifyAsksBetween: async () => world.asks ?? [],
    mainReadingsStandingAt: async () => world.standing ?? [],
    mainReadingsBetween: async () => world.readings ?? [],
    codeHealthBegan: async () => world.began,
    codeHealthPolicyReadings: async <S, R>() =>
      Object.fromEntries(
        world.began.map((b) => [
          b.productId,
          {
            standard: (world.adopted?.includes(b.productId) ?? false) as S,
            register: b.productId in (world.targets ?? {}) ? { parsed: world.targets![b.productId] as R, accepted: true } : null,
          },
        ]),
      ) as Record<string, { standard: S | null; register: { parsed: R; accepted: boolean } | null }>,
    productsByIds: async (ids: string[]) => new Map(ids.map((id) => [id, { id, name: `Product ${id}`, clientId: "c1" }])) as never,
    listClients: async () => [{ id: "c1", name: "Example client" }] as never,
  };
}

const opts = (scope: { kind: "client" | "product" } | null, ids: string[] | null = null) => ({
  mondays,
  current: mondays[5],
  bounds,
  inScope: (r: { productId: string }) => !ids || ids.includes(r.productId),
  scope,
});

const began = (productId: string, from: number | null): CodeHealthBegan => ({ productId, counts: from === null ? null : at(from), asks: from === null ? null : at(from), readings: from === null ? null : at(from, 3) });

describe("Code health's weeks", () => {
  it("sums each week's landed functions, leaves a week before the count null, and counts a run with no reading apart", async () => {
    const s = await codeHealthOf(
      deps({
        began: [began("p1", 9)],
        adopted: ["p1"],
        targets: { p1: 0.98 },
        landed: [
          { productId: "p1", at: at(9), counts: counts(100, 3, 1, 2) },
          { productId: "p1", at: at(10), counts: counts(50, 0) },
          { productId: "p1", at: at(11), counts: null },
          { productId: "p1", at: at(36), counts: counts(40, 1, 1) },
        ],
      }),
      opts({ kind: "product" }, ["p1"]),
    );
    expect(s.weeks.map((w) => w.landed?.newOrChanged ?? null)).toEqual([null, 150, 0, 0, 0, 40]);
    // The share is cleanShare's: of the 150 new or changed, the 3 missed taken off.
    expect(s.weeks[1].landed).toEqual({ newOrChanged: 150, missed: 3, explained: 1, noReading: 1, filesUnread: 2, share: 147 / 150 });
    expect(s.weeks[2].landed?.share).toBeNull();
    expect(s.began.counts).toBe(at(9));
    expect(s.target).toBe(0.98);
  });

  it("counts every recorded ask of a product that has adopted Code health, and none of one that hasn't", async () => {
    const asks: VerifyAskMark[] = [
      { productId: "p1", askedAt: at(36), refusedForHealth: true },
      { productId: "p1", askedAt: at(36), refusedForHealth: false },
      { productId: "p2", askedAt: at(36), refusedForHealth: true },
    ];
    const world = { began: [began("p1", 1), began("p2", 1)], asks, adopted: ["p1"] };
    const product = await codeHealthOf(deps(world), opts({ kind: "product" }, ["p1"]));
    expect(product.weeks[5].asks).toEqual({ all: 2, refused: 1 });
    const other = await codeHealthOf(deps(world), opts({ kind: "product" }, ["p2"]));
    expect(other.adopted).toBe(0);
    expect(other.weeks[5].asks).toBeNull();
    expect(other.target).toBeNull();
  });

  it("takes each repo's last reading in the week, summed, and ranks the hotspots of the product's repos together", async () => {
    const s = await codeHealthOf(
      deps({
        began: [began("p1", 0)],
        readings: [
          reading("p1", "app", 35, [50, [{ path: "old.ts", functions: 99, landings: 9 }]]),
          reading("p1", "app", 37, [40, [{ path: "a.ts", functions: 10, landings: 3 }]]),
          reading("p1", "site", 36, [5, [{ path: "b.ts", functions: 2, landings: 20 }]]),
        ],
      }),
      opts({ kind: "product" }, ["p1"]),
    );
    expect(s.weeks[5].main).toEqual({ pastLimit: 45, files: 200, functions: 1800, readOn: at(37, 3), productIds: ["p1"] });
    expect(s.weeks[4].main).toBeNull();
    expect(s.hotspots!.rows.map((h) => [h.repo, h.path])).toEqual([
      ["site", "b.ts"],
      ["app", "a.ts"],
    ]);
    expect(s.hotspots).toMatchObject({ changed: 14, withFindings: 40, past: 47 });
  });

  it("counts a repo whose main hasn't moved with its standing reading, in every week from it, until a newer one settles (AFK-13691)", async () => {
    const s = await codeHealthOf(
      deps({
        began: [began("p1", -20)],
        // Read three weeks before the six, and never again: its main hasn't moved.
        standing: [reading("p1", "app", -20, [30, [{ path: "quiet.ts", functions: 4, landings: 2 }]])],
        readings: [reading("p1", "app", 22, [25])],
      }),
      opts({ kind: "product" }, ["p1"]),
    );
    expect(s.weeks.map((w) => w.main?.pastLimit ?? null)).toEqual([30, 30, 30, 25, 25, 25]);
    expect(s.weeks.map((w) => [w.main?.readOn, w.main?.productIds, w.failed])).toEqual([
      ...[0, 1, 2].map(() => [at(-20, 3), ["p1"], null]),
      ...[3, 4, 5].map(() => [at(22, 3), ["p1"], null]),
    ]);
  });

  it("sums a product's quiet repo, read before the six weeks, with its busy repo read this week, and ranks both repos' hotspots (AFK-13691)", async () => {
    const s = await codeHealthOf(
      deps({
        began: [began("p1", -10)],
        standing: [reading("p1", "site", -10, [5, [{ path: "b.ts", functions: 2, landings: 20 }]])],
        readings: [reading("p1", "app", 3, [50]), reading("p1", "app", 37, [40, [{ path: "a.ts", functions: 10, landings: 3 }]])],
      }),
      opts({ kind: "product" }, ["p1"]),
    );
    expect([s.weeks[0].main?.pastLimit, s.weeks[5].main, s.unread]).toEqual([55, { pastLimit: 45, files: 200, functions: 1800, readOn: at(37, 3), productIds: ["p1"] }, []]);
    expect(s.hotspots!.rows.map((h) => [h.repo, h.path])).toEqual([
      ["site", "b.ts"],
      ["app", "a.ts"],
    ]);
  });

  it("gives a week whose last reading failed why, where nothing read", async () => {
    const failed: MainReading = { id: "f", productId: "p1", repo: "app", startedAt: at(36, 3), endedAt: at(36, 4), sha: null, failures: 1, state: "failed", why: "no room in the cell" };
    const s = await codeHealthOf(deps({ began: [began("p1", 0)], readings: [reading("p1", "app", 35, [9]), failed] }), opts({ kind: "product" }, ["p1"]));
    expect(s.weeks[5]).toMatchObject({ main: null, failed: { on: at(36, 3), why: "no room in the cell" } });
  });
});

describe("Code health at All", () => {
  it("gives each product its row, its own target and refusals, and names a product whose main moved and wasn't read", async () => {
    const s = await codeHealthOf(
      deps({
        began: [began("p1", 1), began("p2", 1), began("p3", null)],
        adopted: ["p1"],
        targets: { p1: 0.98 },
        landed: [
          { productId: "p1", at: at(36), counts: counts(10, 1, 1) },
          { productId: "p2", at: at(36), counts: counts(30, 0) },
        ],
        asks: [{ productId: "p1", askedAt: at(36), refusedForHealth: true }],
        // p2's main was read last week, then moved, and its reading this week failed.
        readings: [reading("p1", "app", 36, [12]), reading("p2", "app", 29, [7]), { ...reading("p2", "app", 36, [0]), state: "failed", why: "no room" } as MainReading],
      }),
      opts(null),
    );
    expect(s.hotspots).toBeNull();
    expect(s.target).toBeNull();
    expect(s.adopted).toBe(1);
    expect(s.expected).toBe(2);
    expect(s.unread).toEqual(["Product p2"]);
    // A product none of whose records has begun has no row.
    expect(s.byProduct).toEqual([
      { productId: "p2", name: "Product p2", client: "Example client", adopted: false, target: null, newOrChanged: 30, missed: 0, explained: 0, share: 1, refused: null, pastLimit: null },
      { productId: "p1", name: "Product p1", client: "Example client", adopted: true, target: 0.98, newOrChanged: 10, missed: 1, explained: 1, share: 0.9, refused: 1, pastLimit: 12 },
    ]);
  });

  it("counts a product whose main was read before the six weeks and hasn't moved, and names none unread (AFK-13691)", async () => {
    const s = await codeHealthOf(
      deps({ began: [began("p1", 1), began("p4", -3)], standing: [reading("p4", "app", -3, [3])], readings: [reading("p1", "app", 36, [12])] }),
      opts(null),
    );
    expect(s).toMatchObject({ expected: 2, unread: [], weeks: { 5: { main: { pastLimit: 15, productIds: ["p1", "p4"] } } } });
    expect(s.byProduct.map((r) => [r.productId, r.pastLimit])).toEqual([
      ["p1", 12],
      ["p4", 3],
    ]);
    // Outside the scope, its standing reading counts nowhere.
    const client = await codeHealthOf(
      deps({ began: [began("p1", 1), began("p4", -3)], standing: [reading("p4", "app", -3, [3])], readings: [reading("p1", "app", 36, [12])] }),
      opts({ kind: "client" }, ["p1"]),
    );
    expect(client.weeks[5].main).toMatchObject({ pastLimit: 12, productIds: ["p1"] });
  });
});
