/**
 * The still of AFK-12322: two surfaces whose copy the second rewording of
 * "its" changed, so a person reads the words as they land. Activity with
 * cards in Blocked waiting on a Do's copy in the sandbox, one queued and one
 * while afk makes the cluster, and one waiting on room in the cell for a
 * copy, answered here as `its-pass.still.spec.ts` answers its cards; and the
 * transcript of a Do that a pressed Revive started where no Do could be
 * resumed, a scripted Do on the Journeys product, so the line is afk's own.
 * The two are shot one beside the other, as one still.
 */
import { expect, test, type Page } from "@playwright/test";
import { figuresOf } from "./activity-figures";
import { card, product, todo } from "./queued-columns-board";

// Their handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

const queued = todo(40, "Receipts print through the till's own printer", { waitOn: { kind: "copy", group: "e2e0group40", name: "kind", state: "queued", place: 2 } });
const making = todo(41, "Gift cards show their balance at checkout", { waitOn: { kind: "copy", group: "e2e0group41", name: "copy", state: "making" } });
const room = todo(42, "Wishlists share by link", { waitOn: { kind: "room", cellId: "e2e0cell01", holder: "e2e0session42", since: ago(8), need: 2 } });
const cards = [queued, making, room].map((t) => card(t, { column: "blocked" }));

async function activity(page: Page) {
  await page.route(/\/api\/activity(\?.*)?$/, async (route) => {
    const read = await (await route.fetch()).json();
    await route.fulfill({ json: { ...read, cards, columns: figuresOf(cards), products: [{ ...product, clientId: "e2e0client01", count: cards.length }] } });
  });
}

/** A todo on the Journeys product whose Do a pressed Revive starts fresh, since it has no Do to resume; its ref and the Do's session. */
async function anUnresumedDo(page: Page): Promise<{ ref: string; session: string }> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string }[] };
  const journeys = products.find((p) => p.slug === "journeys")!;
  const steps = [{ say: "Picking the work up from the todo." }];
  const body = `\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\``;
  const made = await page.request.post(`/api/products/${journeys.id}/todos`, { data: { title: "Coupons expire at midnight in the shop's zone", body } });
  expect(made.status()).toBe(201);
  const { todo: t } = (await made.json()) as { todo: { id: string; ref: string } };
  const started = await page.request.post(`/api/todos/${t.id}/sessions`, { data: { revive: true } });
  expect(started.status()).toBe(201);
  const { id, unresumed } = (await started.json()) as { id: string; unresumed?: boolean };
  expect(unresumed).toBe(true);
  return { ref: t.ref, session: id };
}

test("Activity's cards waiting on a copy or on room, and a Do that couldn't be resumed, read the reworded copy", async ({ page }, testInfo) => {
  // Wide enough that Blocked shows beside the pane.
  await page.setViewportSize({ width: 2400, height: 900 });
  await activity(page);
  await page.goto("/activity");
  await expect(page.getByText("waiting on a kind copy, 2nd in the sandbox's queue").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("waiting on a full copy in the sandbox, while afk makes the cluster").first()).toBeVisible();
  await expect(page.getByText("waiting on room in the cell for a copy").first()).toBeVisible();
  const activityShot = await page.screenshot();

  await page.setViewportSize({ width: 1280, height: 900 });
  const fresh = await anUnresumedDo(page);
  await page.goto(`/sessions/${fresh.session}`);
  await expect(page.getByText(`The parked Do couldn't be resumed, so a new Do started on ${fresh.ref}`)).toBeVisible({ timeout: 30_000 });
  const transcriptShot = await page.screenshot();

  // The two, one beside the other.
  const src = (b: Buffer) => `data:image/png;base64,${b.toString("base64")}`;
  await page.setViewportSize({ width: 3680, height: 900 });
  await page.setContent(
    `<body style="margin:0;display:flex;background:#888;gap:0">${[[activityShot, 2400], [transcriptShot, 1280]].map(([s, w]) => `<img src="${src(s as Buffer)}" width="${w}">`).join("")}</body>`,
  );
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await testInfo.attach("its-reworded", { body: await page.screenshot(), contentType: "image/png" });
});
