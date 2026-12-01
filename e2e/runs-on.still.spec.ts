/**
 * The still of AFK-7264: a todo pinned to an account, its Details' Runs on
 * row. The seed (`e2e/seed.mts`) pins "Replay a Do on the Kiro seat" to
 * "Dev Squad Kiro", a Kiro seat on the in-process stand-in. First as the
 * board's Admin at All clients, with Change… and its menu of each account
 * the todo's client may run on whose holder lets it serve the todo, a Kiro
 * seat included (AFK-10261): the pinned seat, disabled as the current pin,
 * and "Studio seat", the Kiro seat of another of the client's products,
 * which it could move to. No seat on this board has a holder who refuses,
 * so route.test.ts holds that refusal. Then as a Member, for whom the route
 * sends no accounts to choose from (route.test.ts holds that answer), so the
 * row reads the value alone.
 */
import { expect, test } from "@playwright/test";

// The Member's handler fetches through the page, so it is taken off before the page closes: one left on runs after the test, and fails the run outside any test (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("A todo pinned to an account shows Runs on, with Change… for an Admin at All clients and the value alone for a Member", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  // The product's first todo, under its own prefix.
  const { todo } = (await (await page.request.get("/api/todos/KRP-1")).json()) as { todo: { id: string; ref: string; title: string } };
  expect(todo.title).toBe("Replay a Do on the Kiro seat");

  await page.goto(`/todos/${todo.ref}`);
  const details = page.getByRole("region", { name: "Details" });
  await expect(details.getByText("Runs on")).toBeVisible({ timeout: 30_000 });
  await expect(details.getByText("Dev Squad Kiro")).toBeVisible();
  // Runs on's own cell: Owner and Tools (AFK-7507) draw a Change… of their own beside it.
  const runsOn = details.locator("dt", { hasText: "Runs on" }).locator("xpath=following-sibling::dd[1]");
  const change = runsOn.getByRole("button", { name: "Change…" });
  await expect(change).toBeVisible();
  await change.click();
  await expect(page.getByRole("menuitem", { name: "Same as Kiro replay" })).toBeEnabled();
  await expect(page.getByRole("menuitem", { name: "Dev Squad Kiro" })).toBeDisabled();
  await expect(page.getByRole("menuitem", { name: "Studio seat" })).toBeEnabled();
  // Taken with the menu open, so the still shows what it offers.
  await testInfo.attach("runs-on-admin", { body: await page.screenshot(), contentType: "image/png" });
  await page.keyboard.press("Escape");

  // A Member's read of the row: the value, and no accounts to choose from.
  await page.route(`**/api/todos/${todo.id}/account`, async (route) => {
    const res = await route.fetch();
    const { options: _, ...member } = (await res.json()) as Record<string, unknown>;
    await route.fulfill({ response: res, json: member });
  });
  await page.reload();
  await expect(details.getByText("Dev Squad Kiro")).toBeVisible({ timeout: 30_000 });
  await expect(runsOn.getByRole("button", { name: "Change…" })).toHaveCount(0);
  await testInfo.attach("runs-on-member", { body: await page.screenshot(), contentType: "image/png" });
});
