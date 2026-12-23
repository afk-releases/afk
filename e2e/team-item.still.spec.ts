/**
 * The still of AFK-14974: a Team in the Inbox, at desk, holding requests not
 * raised, raised and answered, as `team-item-seed.ts` seeds them on the
 * board. The words and the press are afk's own components'.
 */
import { expect, test } from "@playwright/test";
import { TEAM_ITEM_TEAM } from "./team-item-seed";

test("A Team in the Inbox holds requests not raised, raised and answered", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // The board's one Team named so, opened by its key as a link to it opens it.
  const read = (await (await page.request.get("/api/inbox")).json()) as { items: { key: string; kind: string; title: string }[] };
  const team = read.items.find((i) => i.kind === "team" && i.title === TEAM_ITEM_TEAM);
  expect(team).toBeTruthy();
  await page.goto(`/inbox?item=${encodeURIComponent(team!.key)}`);
  await expect(page.getByText("Can one refund be split across two cards?")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: /Answered · 1/ }).click();
  await expect(page.getByText("Allowed on the webhook since yesterday.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Assign…" })).toBeVisible();
  await testInfo.attach("still", { body: await page.screenshot(), contentType: "image/png" });
});
