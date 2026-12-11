/**
 * The still of AFK-7215: three surfaces whose copy the pass reworded, so a
 * person reads the words as they land. Releases with the release that waits
 * on the gates for production open in place (AFK-12340), Activity with cards waiting on a
 * need, on an answer, on a Verify and queued after a failed landing, and the
 * Inbox's item for a Do afk parked when its cell gateway refused its token.
 * This board has no release train, no such cards and no parked Do, so each
 * read is answered here, as the other stills answer theirs. The words are
 * drawn by afk's own components and labels; the todos are a neutral
 * fixture's. The three are shot one beside the other, as one still.
 */
import { expect, test, type Page } from "@playwright/test";
import type { ReleasesPayload, VersionsPayload } from "../src/lib/domain/releases";
import { columnFor } from "../src/lib/standing";
import { figuresOf } from "./activity-figures";
import { card, product, todo } from "./queued-columns-board";

// Their handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const SHA = "7215aa0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f";
const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

async function afkProduct(page: Page): Promise<{ id: string; slug: string }> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string; name: string }[] };
  expect(products.length).toBeGreaterThan(0);
  return products[0];
}

/** Releases with one release built and waiting on the gates for production, open in place. */
async function releases(page: Page, productId: string) {
  const none = { state: "none" as const, at: null, until: null, line: null };
  const payload: ReleasesPayload = {
    productId,
    productName: "Shop",
    source: "chains",
    placed: true,
    environmentError: null,
    serves: ["prd"],
    groups: [],
  };
  const versions: VersionsPayload = {
    view: "versions",
    productId,
    productName: "Shop",
    placed: true,
    groups: [
      {
        name: "Shop",
        train: true,
        versions: [
          {
            key: `app@${SHA}`,
            repo: "app",
            sha: SHA,
            at: ago(50),
            carries: 3,
            rungs: { built: { ...none, state: "done", at: ago(50) }, staging: { ...none, state: "done", at: ago(40) }, production: { ...none, state: "waiting", at: ago(30) }, released: { ...none, state: "absent" } },
            stands: "Waits on the gates for production",
            tone: "moving",
          },
        ],
      },
    ],
  };
  await page.route(/\/api\/products\/[^/]+\/releases(\?.*)?$/, (route) => {
    const q = new URL(route.request().url()).searchParams;
    if (q.get("todos")) return route.fulfill({ json: { view: "todos", key: q.get("todos"), train: true, todos: [] } });
    if (q.get("versions")) return route.fulfill({ json: versions });
    return route.fulfill({ json: payload });
  });
}

// Activity's cards: a Do parked on an open need, one on your answer, one on its Verify, and one queued after its landing failed.
const verify = { kind: "verify" as const, verificationId: "e2e0verify15", repo: "app", branch: "slots", round: 2 };
const landing = { kind: "landing" as const, landingId: "e2e0landing15", repo: "app", branch: "receipts" };
const needs = todo(30, "Wishlists share by link", { waitOn: { kind: "needs" } });
const answer = todo(31, "Gift cards show their balance at checkout", { waitOn: { kind: "card" } });
const verifying = todo(32, "Delivery slots show the driver's name", { waitOn: verify });
const failed = todo(33, "Receipts name the till that took the payment", { waitOn: { ...landing, outcome: "failed" }, waitMetAt: ago(2) });
const cards = [
  card(needs, { column: "blocked" }),
  card(answer, { column: "needs_you" }),
  card(verifying, { column: "verifying", verify: { round: 2, state: "queued", sessionId: null, live: false, startedAt: null, endedAt: null, findings: 0, sessions: 1 } }),
  card(failed, { column: columnFor(failed as never, null, null, false, true), queued: { lead: "the landing failed", reason: "every Do slot is taken" } }),
];

async function activity(page: Page) {
  await page.route(/\/api\/activity(\?.*)?$/, async (route) => {
    const read = await (await route.fetch()).json();
    await route.fulfill({ json: { ...read, cards, columns: figuresOf(cards), products: [{ ...product, clientId: "e2e0client01", count: cards.length }] } });
  });
}

// The Inbox's item for a Do afk parked when its cell gateway refused its token.
const parked = {
  key: "stuck:e2e0todo0034",
  kind: "stuck",
  ref: "JRN-34",
  title: "Coupons expire at midnight in the shop's zone",
  product,
  from: { lead: "JRN-34", trail: "Shop Do" },
  subject: "Parked, nothing will wake it",
  snippet: "Re-cloning the repo.",
  count: 1,
  at: ago(12),
  due: null,
  unblocks: [],
  behind: 0,
  unread: true,
  settled: null,
  tab: "you",
  place: "yours",
  why: "Waiting on you · you own JRN-34",
  stuck: { why: "parked", sessionId: "e2e0session34", todoId: "e2e0todo0034", live: false, href: null, lastSaid: "Re-cloning the repo.", line: null, parkedBy: "refused" },
};

async function inbox(page: Page) {
  await page.route(/\/api\/inbox(\?.*)?$/, async (route) => {
    // Asked whole, never as a 304 the tab's copy would answer.
    const { "if-none-match": _, ...headers } = route.request().headers();
    const read = (await (await route.fetch({ headers })).json()) as { items: unknown[] };
    await route.fulfill({ json: { ...read, items: [parked, ...read.items] } });
  });
}

test("Releases with a release open in place, Activity's waiting cards and a parked Do's Inbox item read the reworded copy", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const p = await afkProduct(page);

  await releases(page, p.id);
  await page.goto(`/p/${p.slug}/releases?v=${SHA}`);
  const gates = page.getByRole("region", { name: "Gates for production" });
  await expect(gates).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Waits on the gates").filter({ visible: true }).first()).toBeVisible();
  const releasesShot = await page.screenshot();

  // Wide enough that every column with a card shows beside the pane.
  await page.setViewportSize({ width: 2400, height: 900 });
  await activity(page);
  await page.goto("/activity");
  await expect(page.getByText("your answer in the Inbox").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/the Verify · round 2/).first()).toBeVisible();
  await expect(page.getByText("the landing failed").first()).toBeVisible();
  const activityShot = await page.screenshot();

  await page.setViewportSize({ width: 1280, height: 900 });
  await inbox(page);
  await page.goto(`/inbox?item=${encodeURIComponent(parked.key)}`);
  await expect(page.getByText(/Then the cell gateway refused the session's token and failed every call from the pod/).first()).toBeVisible({ timeout: 30_000 });
  const inboxShot = await page.screenshot();

  // The three, one beside the other.
  const src = (b: Buffer) => `data:image/png;base64,${b.toString("base64")}`;
  await page.setViewportSize({ width: 4960, height: 900 });
  await page.setContent(
    `<body style="margin:0;display:flex;background:#888;gap:0">${[[releasesShot, 1280], [activityShot, 2400], [inboxShot, 1280]].map(([s, w]) => `<img src="${src(s as Buffer)}" width="${w}">`).join("")}</body>`,
  );
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await testInfo.attach("its-pass", { body: await page.screenshot(), contentType: "image/png" });
});
