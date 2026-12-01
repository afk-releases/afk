/**
 * The still of AFK-4638: Releases' `journeys-replayed` line for a fixture
 * product's terminal journey, after its replay against a delivered build.
 * No cell runs on this board, so the replay is made here as
 * `journey_replays` keeps it: the fixture CLI journey's commands
 * (`seed-tier.mts`'s `e2e/cli-journey.sh`), each timed on the run's clock,
 * on a terminal in its cell, one over the 2 s Q2 target and `done 1` marked
 * as waiting. The gate's words come from the words afk's gate writes
 * (`replay-step-words.ts`), and Releases' reads are answered with them:
 * the release open in place, its gates for production, and the move sheet
 * they open.
 */
import { expect, test, type Page } from "@playwright/test";
import type { ReleaseMoveSheet, ReleasesPayload, VersionsPayload } from "../src/lib/domain/releases";
import { markWaiting } from "../src/lib/replay-steps";
import { slowReplayLine, slowReplayShort, stepDetail, targetWords, timeBeside } from "../src/lib/replay-step-words";

const REF = "FIX-12";
const SHA = "4638aa0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f";
const AT = SHA.slice(0, 7);
const PLACE = "a terminal in its cell";
const TARGET_MS = 2000;
// e2e/cli-journey.sh's commands, as a replay times them: the second held over the target.
const steps = markWaiting(
  [
    { title: "bin/fixture-cli add oat milk", ms: 210 },
    { title: "bin/fixture-cli add a flat white", ms: 2_640 },
    { title: "bin/fixture-cli list", ms: 180 },
    { title: "bin/fixture-cli done 1", ms: 3_050 },
    { title: "bin/fixture-cli list", ms: 290 },
  ],
  ["bin/fixture-cli done 1"],
);
// The one step over the target, as the gate's `overTarget` finds it.
const slow = steps.map((s, i) => ({ ...s, n: i + 1 })).filter((s) => !s.waiting && s.ms > TARGET_MS);
const [slowest, ...more] = slow;
const line = slowReplayLine(REF, slowest, more.length, PLACE, AT, TARGET_MS);
const over = slow.map((s) => s.n);
const short = slowReplayShort(REF, slowest.n, timeBeside(slowest.ms, TARGET_MS, true), targetWords(TARGET_MS));
const gate = { key: "journeys-replayed", label: short, detail: `journeys replayed: ${line}`, mark: "not-yet" as const, overridable: true };

async function journeysProduct(page: Page): Promise<{ id: string; slug: string }> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string; name: string }[] };
  const p = products.find((x) => x.name === "Journeys");
  expect(p).toBeTruthy();
  return p!;
}

test("Releases' journeys-replayed line shows a terminal journey's replayed steps beside the Q2 target", async ({ page }, testInfo) => {
  expect(short).toBe(`journeys replayed: ${REF} step 2 took 2.6 s, over 2 s`);
  const product = await journeysProduct(page);
  await page.setViewportSize({ width: 1280, height: 900 });

  const releases: ReleasesPayload = {
    productId: product.id,
    productName: "Fixture",
    source: "chains",
    placed: true,
    environmentError: null,
    serves: ["prd"],
    groups: [
      {
        key: "fixture-cli",
        heading: "The fixture's CLI",
        places: [
          { key: "stg", label: "stg", line: "delivered", health: "healthy", url: null },
          { key: "prd", label: "prd", line: "names journeys-replayed", health: "healthy", url: null },
        ],
        rows: [
          {
            key: "fixture",
            name: "fixture",
            line: "the list an operator keeps from the terminal",
            repo: "fixture",
            chain: "fixture",
            takes: ["fixture"],
            places: [
              { name: "stg", target: "stg", carries: { by: "commit", repo: "fixture" } },
              { name: "prd", target: "prd", carries: { by: "commit", repo: "fixture" } },
            ],
            cells: [
              { version: SHA, commit: true, at: new Date(Date.now() - 50 * 60_000).toISOString(), line: null, empty: null, building: null },
              { version: "5c7b611c1a81", commit: true, at: new Date(Date.now() - 5 * 3_600_000).toISOString(), line: null, empty: null, building: null, serves: true },
            ],
            moves: [{ version: SHA, commit: true, gates: [{ key: "verified", label: "verified: all at their Do", mark: "met" }, gate], quiet: null, reason: null, deliveryId: null }],
            waitsOnYou: false,
            onTheWay: true,
          },
        ],
      },
    ],
  };
  const sheet: ReleaseMoveSheet = {
    row: "fixture",
    index: 0,
    name: "fixture",
    from: "stg",
    to: "prd",
    version: SHA,
    here: "5c7b611c1a81",
    line: `3 commits since 5c7b611, which prd runs now.`,
    gates: [
      { key: "verified", label: "verified: all at their Do", mark: "met", reading: "verified: all at their Do", lines: [], overridable: false, override: null },
      { ...gate, reading: gate.detail, lines: [line, ...stepDetail(steps, TARGET_MS, over)], override: null },
    ],
    recordedAt: null,
    deliveryId: null,
    waiting: [],
    links: [],
    carries: null,
    carriesWhy: "not read here",
    rollbacks: [],
  };
  const none = { state: "none" as const, at: null, until: null, line: null };
  const delivered = new Date(Date.now() - 50 * 60_000).toISOString();
  const versions: VersionsPayload = {
    view: "versions",
    productId: product.id,
    productName: "Fixture",
    placed: true,
    groups: [
      {
        name: "fixture-cli",
        train: false,
        versions: [
          {
            key: `fixture@${SHA}`,
            repo: "fixture",
            sha: SHA,
            at: delivered,
            carries: 3,
            rungs: { built: { ...none, state: "absent" }, staging: { ...none, state: "done", at: delivered }, production: { ...none, state: "waiting" }, released: { ...none, state: "absent" } },
            stands: "Waits on the gates for production",
            tone: "moving",
          },
        ],
      },
    ],
  };
  await page.route(/\/api\/products\/[^/]+\/releases\/move(\?.*)?$/, (route) => route.fulfill({ json: sheet }));
  await page.route(/\/api\/products\/[^/]+\/releases(\?.*)?$/, (route) => {
    const q = new URL(route.request().url()).searchParams;
    if (q.get("todos")) return route.fulfill({ json: { view: "todos", key: q.get("todos"), train: false, todos: [] } });
    if (q.get("versions")) return route.fulfill({ json: versions });
    return route.fulfill({ json: releases });
  });
  await page.goto(`/p/${product.slug}/releases?v=${SHA}`);
  const panel = page.getByRole("region", { name: "Gates for production" });
  await expect(panel.getByText(short).first()).toBeVisible({ timeout: 30_000 });
  await panel.getByRole("button", { name: /Each gate, what it carries/ }).click();
  const sheetBox = page.getByRole("dialog");
  await sheetBox.getByRole("button", { name: `${sheet.gates[1].lines.length} more` }).click();
  await expect(sheetBox.getByText("2. bin/fixture-cli add a flat white: 2.6 s, over the 2 s target")).toBeVisible();
  await testInfo.attach("terminal-replay", { body: await page.screenshot(), contentType: "image/png" });
});
