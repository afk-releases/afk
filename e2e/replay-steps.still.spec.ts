/**
 * The still of AFK-4637: Releases' `journeys-replayed` line and AFK-3530's
 * journey page after a replay in which one step `waiting:` doesn't name took
 * longer than the 2 s Q2 target. No replay runs on this board, so the replay
 * is made here as `journey_replays` keeps it: AFK-3530's steps, timed, with
 * the waiting steps .afk/journeys.yaml names marked. The gate's words come
 * from the words afk's gate writes (`replay-step-words.ts`), and Releases'
 * and the journey page's reads are answered with them: Releases with the
 * release open in place, its gates for production, and the move sheet they
 * open. The two surfaces are
 * shot one beside the other, as one still.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { JourneyPagePayload } from "../src/lib/domain/journeys";
import type { ReleaseMoveSheet, ReleasesPayload, VersionsPayload } from "../src/lib/domain/releases";
import { parseJourneys } from "../src/lib/journeys-spec";
import { markWaiting } from "../src/lib/replay-steps";
import { slowReplayLine, slowReplayShort, stepDetail, stepLines, targetWords, timeBeside } from "../src/lib/replay-step-words";

const REF = "AFK-3530";
const SHA = "4637aa0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f";
const AT = SHA.slice(0, 7);
const PLACE = `a copy pinned to ${AT}`;
const TARGET_MS = 2000;
const waiting = parseJourneys(readFileSync(path.join(__dirname, "..", ".afk", "journeys.yaml"), "utf8")).journeys.find((j) => j.ref === REF)?.waiting ?? [];
// e2e/explore.spec.ts's steps, as a cold copy might time them: "Answer on the card" held over the target.
const steps = markWaiting(
  [
    { title: "Start an exploration from a prompt", ms: 1_420 },
    { title: "The exploration asks a question", ms: 6_810 },
    { title: "Answer on the card", ms: 2_640 },
    { title: "The exploration asks whether to file it", ms: 5_930 },
    { title: "Say to file it", ms: 610 },
    { title: "The exploration files a todo", ms: 7_250 },
    { title: "Find the todo among upkeep's todos on Plan", ms: 1_180 },
  ],
  waiting,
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

test("Releases' journeys-replayed line and AFK-3530's page show each step's time beside the Q2 target", async ({ page }, testInfo) => {
  expect(waiting).toEqual(["The exploration asks a question", "The exploration asks whether to file it", "The exploration files a todo"]);
  expect(short).toBe("journeys replayed: AFK-3530 step 3 took 2.6 s, over 2 s");
  const product = await journeysProduct(page);
  await page.setViewportSize({ width: 1280, height: 900 });

  const releases: ReleasesPayload = {
    productId: product.id,
    productName: "afk",
    source: "chains",
    placed: true,
    environmentError: null,
    serves: ["hub"],
    groups: [
      {
        key: "afk-release",
        heading: "afk's release",
        places: [
          { key: "workshop", label: "Workshop", line: "integration · follows main", health: "healthy", url: null },
          { key: "hub", label: "hub", line: "moves on Install now", health: "healthy", url: null },
        ],
        rows: [
          {
            key: "afk",
            name: "afk",
            line: "the board and its runners",
            repo: "afk",
            chain: null,
            takes: ["afk"],
            places: [
              { name: "Workshop", target: null, carries: { by: "commit", repo: "afk" } },
              { name: "hub", target: null, carries: { by: "commit", repo: "afk" } },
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
    row: "afk",
    index: 0,
    name: "afk",
    from: "Workshop",
    to: "hub",
    version: SHA,
    here: "5c7b611c1a81",
    line: `12 commits since 5c7b611, which the hub runs now.`,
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
  const versions: VersionsPayload = {
    view: "versions",
    productId: product.id,
    productName: "afk",
    placed: true,
    groups: [
      {
        name: "afk",
        train: true,
        versions: [
          {
            key: `afk@${SHA}`,
            repo: "afk",
            sha: SHA,
            at: new Date(Date.now() - 50 * 60_000).toISOString(),
            carries: 12,
            rungs: { built: { ...none, state: "done", at: new Date(Date.now() - 50 * 60_000).toISOString() }, staging: { ...none, state: "absent" }, production: { ...none, state: "waiting" }, released: { ...none, state: "absent" } },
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
    if (q.get("todos")) return route.fulfill({ json: { view: "todos", key: q.get("todos"), train: true, todos: [] } });
    if (q.get("versions")) return route.fulfill({ json: versions });
    return route.fulfill({ json: releases });
  });
  await page.goto(`/p/${product.slug}/releases?v=${SHA}`);
  const panel = page.getByRole("region", { name: "Gates for production" });
  await expect(panel.getByText(short).first()).toBeVisible({ timeout: 30_000 });
  await panel.getByRole("button", { name: /Each gate, what it carries/ }).click();
  const sheetBox = page.getByRole("dialog");
  await sheetBox.getByRole("button", { name: `${sheet.gates[1].lines.length} more` }).click();
  await expect(sheetBox.getByText("3. Answer on the card: 2.6 s, over the 2 s target")).toBeVisible();
  const releasesShot = await page.screenshot();

  const journey: JourneyPagePayload = {
    recordingsKept: 5,
    productName: "afk",
    productSlug: product.slug,
    ref: REF,
    title: "An idea explored and filed as a todo",
    roles: ["Person"],
    why: "The way an idea becomes work.",
    standing: { kind: "accepted", at: new Date(Date.now() - 2 * 86_400_000).toISOString() },
    declared: { repo: "afk", test: { file: "e2e/explore.spec.ts", name: "an idea explored and filed as a todo" }, surfaces: [{ kind: "browser", name: "Desk" }] },
    changes: [],
    acceptances: [],
    runs: [],
    retried: false,
    fix: null,
    steps: steps.map((s) => s.title),
    recording: null,
    pending: null,
    review: null,
    redirects: [],
    replays: [{ place: PLACE, sha: SHA, state: "passed", failedStep: null, error: null, at: new Date(Date.now() - 40 * 60_000).toISOString(), steps: stepLines(steps, TARGET_MS, over) }],
    replayFailed: null,
  };
  await page.route(new RegExp(`/api/products/[^/]+/journeys/${REF}(\\?.*)?$`), (route) => route.fulfill({ json: journey }));
  await page.goto(`/p/${product.slug}/journeys/${REF}`);
  const times = page.getByRole("list", { name: "Step times" });
  await expect(times.getByText("2.6 s, over the 2 s target")).toBeVisible({ timeout: 30_000 });
  const journeyShot = await page.screenshot();

  // The two, one beside the other.
  const src = (b: Buffer) => `data:image/png;base64,${b.toString("base64")}`;
  await page.setViewportSize({ width: 2560, height: 900 });
  await page.setContent(`<body style="margin:0;display:flex;background:#888;gap:0"><img src="${src(releasesShot)}" width="1280"><img src="${src(journeyShot)}" width="1280"></body>`);
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await testInfo.attach("replay-steps", { body: await page.screenshot(), contentType: "image/png" });
});
