/**
 * The still of AFK-14963: the publish dialog of an artefact whose version
 * names no place in Confluence, *Publish* held with the muted line saying
 * why. The artefact is `publish-held-seed.ts`'s. The held press is drawn as
 * afk draws it (dimmed), beside the same dialog with the press's two
 * `aria-disabled:` classes taken off, which is how main drew it before:
 * as bright as *Cancel*.
 */
import { expect, test } from "@playwright/test";
import { HELD_ARTEFACT, HELD_PRODUCT } from "./publish-held-seed";

test("A held Publish is dimmed beside Cancel, where it was as bright before", async ({ page }, testInfo) => {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { name: string; slug: string }[] };
  const product = products.find((p) => p.name === HELD_PRODUCT);
  expect(product).toBeTruthy();

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/p/${product!.slug}/docs`);
  await page.getByRole("button", { name: new RegExp(HELD_ARTEFACT) }).click();
  await page.getByRole("button", { name: "Publish to Confluence" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("This version names no place in Confluence yet.", { exact: false })).toBeVisible({ timeout: 30_000 });
  const publish = dialog.getByRole("button", { name: "Publish", exact: true });
  await expect(publish).toHaveAttribute("aria-disabled", "true");
  await expect(publish).toHaveCSS("opacity", "0.5");
  await expect(publish).toHaveCSS("pointer-events", "none");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toHaveCSS("opacity", "1");
  const after = await dialog.screenshot();

  await publish.evaluate((b) => b.classList.remove("aria-disabled:opacity-50", "aria-disabled:pointer-events-none"));
  await expect(publish).toHaveCSS("opacity", "1");
  const before = await dialog.screenshot();

  // The two side by side, before on the left, in a page of the test's own.
  const src = (png: Buffer) => `data:image/png;base64,${png.toString("base64")}`;
  await page.setContent(
    `<body style="margin:0;padding:24px;background:#888;display:flex;gap:24px;align-items:flex-start;font:14px sans-serif">` +
      `<figure style="margin:0"><figcaption>Before</figcaption><img src="${src(before)}"></figure>` +
      `<figure style="margin:0"><figcaption>After</figcaption><img src="${src(after)}"></figure>` +
      `</body>`,
  );
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await testInfo.attach("publish-held", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
});
