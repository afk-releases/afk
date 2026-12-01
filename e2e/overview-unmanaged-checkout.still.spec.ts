/**
 * The still of AFK-6212: a client's Overview whose Worth a look says a
 * product afk runs has no checkout yet, and says nothing of the kind of one
 * another team runs, which afk reads through a mirror and never checks out.
 * Both are added here with no repos; the names are a neutral fixture's.
 */
import { expect, test } from "@playwright/test";

test("A client's Overview says only of a product afk runs that it has no checkout yet", async ({ page }, testInfo) => {
  const { clients } = (await (await page.request.get("/api/clients")).json()) as { clients: { id: string; slug: string; name: string }[] };
  const client = clients.find((c) => c.name === "Journeys client");
  expect(client).toBeTruthy();

  for (const [name, managed] of [["Storefront", true], ["Orders API", false]] as const) {
    const made = await page.request.post("/api/products", { data: { name, clientId: client!.id, managed, repos: [] } });
    expect([201, 409]).toContain(made.status());
  }

  await page.setViewportSize({ width: 1440, height: 1200 });
  await page.goto(`/c/${client!.slug}`);
  const main = page.locator("main");
  await expect(main.getByRole("heading", { name: "Worth a look" })).toBeVisible({ timeout: 30_000 });
  await expect(main.getByText("Storefront has no checkout yet.")).toBeVisible({ timeout: 30_000 });
  await expect(main.getByText("Orders API has no checkout yet.")).toHaveCount(0);
  await testInfo.attach("overview-unmanaged-checkout", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
});
