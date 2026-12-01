/**
 * The still of AFK-5515: Releases' move sheet for a candidate soaking on a
 * staging place, its soak lines part met. No staging place soaks on this
 * board, so the sheet's and Releases' reads are answered with the lines
 * afk's own soak (`soak.ts`) and Releases' gate words (`evidenceGates`) give
 * for two passed rounds, two load runs and no restart yet, judged against the
 * line `soak: stg 2h, rounds 3, load 500, restarts 2 with restart-stg`, as
 * they gave them once under tsx. The release open in place on Releases
 * shows its gates for production, and the sheet opens from there. The spec imports neither: Playwright loads
 * it as CommonJS, and `soak.ts` reaches the `.mjs` EKS helper through
 * `targets-gate.ts`. `soak.test.ts` and the chain test hold those words. The
 * places and versions are a neutral fixture's.
 */
import { expect, test, type Page } from "@playwright/test";
import type { ReleaseGate, ReleaseMoveSheet, ReleasesPayload, VersionRung, VersionsPayload } from "../src/lib/domain/releases";

const SHA = "5515ab0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f60";
const HERE = "a3f9e1000000";
const URL_ = "https://stg.shop.example.test";
const NOW = Date.now();
const SINCE = new Date(NOW - 75 * 60_000);

type Line = { key: string; label: string; reading: string; met: boolean; underWay?: boolean; lines?: string[] };
const LINES: Line[] = [
  { key: "soak", label: "soak: 1h 15m of 2h on stg", reading: "soaked 1h 15m on stg of its floor 2h: 45m to go", met: false, underWay: true },
  { key: "soak:rounds", label: "rounds: 2 of 3 passed", reading: "rounds: 2 of 3 passed on stg: 1 to go", met: false, underWay: true },
  {
    key: "soak:load",
    label: "load: 340 of 500 over 2 runs",
    reading: "load: 340 of 500 over 2 runs on stg: 160 to go",
    met: false,
    underWay: true,
    lines: ["after round 1: load 180, memory 412 MiB, crashes 0, stalls 0", "after round 2: load 160, memory 431 MiB, crashes 0, stalls 0"],
  },
  { key: "soak:restarts", label: "restarts: 0 of 2 carried with restart-stg", reading: "restarts: 0 of 2 carried on stg with restart-stg: 2 to go", met: false, underWay: true },
  { key: "soak:targets", label: "targets: within over the soak", reading: "targets: stg within the register's Q1 1 s, Q2 2 s and Q5 0.1% in the soak: 1 route read", met: true },
  { key: "soak:probes", label: "probes: 1 of 1 answering", reading: "probes: 1 of 1 answering on stg", met: true },
  { key: "soak:memory", label: "memory: steady, 412 MiB to 431 MiB over 2 runs", reading: "memory: steady on stg, 412 MiB to 431 MiB over 2 runs", met: true },
  { key: "soak:crashes", label: "crashes: none over 2 runs", reading: "crashes: none on stg over 2 runs", met: true },
  { key: "soak:stalls", label: "stalls: none over 2 runs", reading: "stalls: none on stg over 2 runs", met: true },
  { key: "journeys-replayed", label: "journeys replayed: passed", reading: `journeys replayed: round 2 on stg passed against ${SHA.slice(0, 7)}: both complete journeys`, met: true },
];
const gates: ReleaseGate[] = LINES.map((l) => ({ key: l.key, label: l.label, detail: l.reading, mark: l.met ? "met" : l.underWay ? "under-way" : "not-yet", ...(l.met ? {} : { overridable: true }) }));

// Its handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

async function journeysProduct(page: Page): Promise<{ id: string; slug: string }> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string; name: string }[] };
  const p = products.find((x) => x.name === "Journeys");
  expect(p).toBeTruthy();
  return p!;
}

test("Releases' move sheet lists a staging soak's lines, part met", async ({ page }, testInfo) => {
  const product = await journeysProduct(page);
  await page.setViewportSize({ width: 1280, height: 1000 });

  const releases: ReleasesPayload = {
    productId: product.id,
    productName: "Shop",
    source: "chains",
    placed: true,
    environmentError: null,
    serves: ["prd"],
    groups: [
      {
        key: "shop",
        heading: "Shop",
        places: [
          { key: "workshop", label: "Workshop", line: "follows main", health: "healthy", url: null },
          { key: "stg", label: "stg", line: "Shop's staging", health: "healthy", url: URL_ },
          { key: "prd", label: "prd", line: "Shop's live", health: "healthy", url: null },
        ],
        rows: [
          {
            key: "shop",
            name: "shop",
            line: "the shop and its back office",
            repo: "shop",
            chain: "shop",
            takes: ["shop"],
            places: [
              { name: "Workshop", target: null, carries: { by: "commit", repo: "shop" } },
              { name: "stg", target: "stg", carries: { by: "commit", repo: "shop" } },
              { name: "prd", target: "prd", carries: { by: "commit", repo: "shop" } },
            ],
            cells: [
              { version: SHA, commit: true, at: new Date(NOW - 90 * 60_000).toISOString(), line: null, empty: null, building: null },
              { version: SHA, commit: true, at: SINCE.toISOString(), line: null, empty: null, building: null },
              { version: HERE, commit: true, at: new Date(NOW - 26 * 3_600_000).toISOString(), line: null, empty: null, building: null, serves: true },
            ],
            // stg already runs the workshop's commit, so nothing waits to move there; the soaking candidate waits to move on to prd.
            moves: [
              { version: null, commit: false, gates: [], quiet: "nothing new", reason: null, deliveryId: null },
              { version: SHA, commit: true, gates, quiet: null, reason: null, deliveryId: null },
            ],
            waitsOnYou: false,
            onTheWay: true,
          },
        ],
      },
    ],
  };
  const sheet: ReleaseMoveSheet = {
    row: "shop",
    index: 1,
    name: "shop",
    from: "stg",
    to: "prd",
    version: SHA,
    here: HERE,
    line: `4 commits since ${HERE.slice(0, 7)}, which prd runs now.`,
    gates: LINES.map((l, i) => ({ ...gates[i], reading: l.reading, lines: l.lines ?? [], overridable: !l.met, override: null })),
    recordedAt: null,
    deliveryId: null,
    waiting: [],
    links: [],
    carries: null,
    carriesWhy: "not read here",
    rollbacks: [],
  };
  const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
  const rung = (state: VersionRung["state"], at: number | null = null): VersionRung => ({ state, at: at === null ? null : ago(at), until: null, line: null });
  const row = {
    key: `shop@${SHA}`,
    repo: "shop",
    sha: SHA,
    at: ago(90),
    carries: 4,
    rungs: { built: rung("done", 90), staging: rung("done", 75), production: rung("waiting"), released: rung("absent") },
    stands: "On staging, soaking before production",
    tone: "moving" as const,
  };
  const versions: VersionsPayload = { view: "versions", productId: product.id, productName: "Shop", placed: true, groups: [{ name: "shop", train: false, versions: [row] }] };
  await page.route(/\/api\/products\/[^/]+\/releases\/move(\?.*)?$/, (route) => route.fulfill({ json: sheet }));
  await page.route(/\/api\/products\/[^/]+\/releases(\?.*)?$/, (route) => {
    const q = new URL(route.request().url()).searchParams;
    if (q.get("todos")) return route.fulfill({ json: { view: "todos", key: q.get("todos"), train: false, todos: [] } });
    if (q.get("versions")) return route.fulfill({ json: versions });
    return route.fulfill({ json: releases });
  });
  await page.goto(`/p/${product.slug}/releases?v=${SHA}`);
  const panel = page.getByRole("region", { name: "Gates for production" });
  await expect(panel.getByText("Gates for production")).toBeVisible({ timeout: 30_000 });
  await panel.getByRole("button", { name: /Each gate, what it carries/ }).click();
  const box = page.getByRole("dialog");
  await expect(box.getByText("rounds: 2 of 3 passed", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(box.getByText("6 of 10 met", { exact: true })).toBeVisible();
  await testInfo.attach("soak-lines", { body: await page.screenshot(), contentType: "image/png" });
});
