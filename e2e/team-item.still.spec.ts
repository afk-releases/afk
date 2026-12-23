/**
 * The still of AFK-14974: a Team in the Inbox, at desk, holding requests not
 * raised, raised and answered. The board seeds the stand-in's Payments
 * platform with five open requests, one raised at a meeting; none is
 * answered there, so the brief's read is answered here with its staging
 * callback request answered in full, as Record an answer… leaves it. The
 * words and the press are afk's own components'.
 */
import { expect, test } from "@playwright/test";

// Its handler fetches, so it comes off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const ANSWERED = "Allow the stand-in's staging callback on the refund webhook";

test("A Team in the Inbox holds requests not raised, raised and answered", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route(/\/api\/teams\/[^/]+\/brief(\?.*)?$/, async (route) => {
    const { "if-none-match": _, ...headers } = route.request().headers();
    const read = await (await route.fetch({ headers })).json();
    const at = new Date(Date.now() - 86_400_000).toISOString();
    const done = read.requests.find((r: { title: string }) => r.title === ANSWERED);
    const answer = { id: "e2e0answer01", at, how: "teams", by: null, conversationId: null, words: "Allowed on the webhook since yesterday.", saidBy: "Dev Patel", fullness: "full", corrects: null, recordedAt: at };
    const answered = done ? [{ ...done, state: "closed", closed: { how: "answered", reason: null, at }, events: { ...done.events, answers: [answer] } }] : [];
    await route.fulfill({ json: { ...read, requests: read.requests.filter((r: { title: string }) => r.title !== ANSWERED), answered: [...answered, ...read.answered] } });
  });
  // The board's one Team named so, opened by its key as a link to it opens it.
  const read = (await (await page.request.get("/api/inbox")).json()) as { items: { key: string; kind: string; title: string }[] };
  const team = read.items.find((i) => i.kind === "team" && i.title === "Payments platform");
  expect(team).toBeTruthy();
  await page.goto(`/inbox?item=${encodeURIComponent(team!.key)}`);
  await expect(page.getByText("Can one refund be split across two cards?")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: /Answered · 1/ }).click();
  await expect(page.getByText("Allowed on the webhook since yesterday.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Assign…" })).toBeVisible();
  await testInfo.attach("still", { body: await page.screenshot(), contentType: "image/png" });
});
