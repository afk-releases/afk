/**
 * The still of AFK-13840: a document printed, beside the same document on
 * screen. The document is `print-doc-seed.ts`'s, holding a table, a code
 * block and a mermaid diagram. The printed side is the page under print
 * media at an A4 page's width, where only the document is left: its title,
 * description, a byline with its version and day, and its body at full
 * width, the diagram as drawn and the code wrapped.
 */
import { expect, test } from "@playwright/test";
import { PRINT_DOC, PRINT_PRODUCT } from "./print-doc-seed";

test("A document printed holds only the document, beside the same document on screen", async ({ page }, testInfo) => {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { name: string; slug: string }[] };
  const product = products.find((p) => p.name === PRINT_PRODUCT);
  expect(product).toBeTruthy();

  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.goto(`/p/${product!.slug}/docs`);
  await page.getByRole("button", { name: new RegExp(PRINT_DOC) }).click();
  const article = page.locator("[data-print-doc]");
  await expect(article.getByRole("heading", { name: PRINT_DOC })).toBeVisible({ timeout: 30_000 });
  await expect(article.locator(".mermaid-diagram svg")).toBeVisible({ timeout: 30_000 });
  const press = page.getByRole("button", { name: "Print or save as PDF" });
  await expect(press).toBeVisible();
  const onScreen = await page.screenshot();

  // On paper: an A4 page's width at 96 dpi, under print media.
  await page.setViewportSize({ width: 794, height: 1123 });
  await page.emulateMedia({ media: "print" });
  await expect(press).toBeHidden();
  await expect(page.getByRole("tablist")).toBeHidden();
  await expect(article.getByText(/^version 1 · \d{1,2} [A-Z][a-z]{2} \d{4}$/)).toBeVisible();
  await expect(article.locator(".mermaid-diagram svg")).toBeVisible();
  await expect(article.getByRole("table")).toBeVisible();
  // Only the document is drawn: nothing outside it takes room on the page.
  const outside = await page.evaluate(() => {
    const doc = document.querySelector("[data-print-doc]")!;
    return [...document.body.querySelectorAll("*")].filter((el) => {
      if (doc.contains(el) || el.contains(doc)) return false;
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== "hidden";
    }).length;
  });
  expect(outside).toBe(0);
  // The code block wraps within the page rather than running off it.
  const pre = article.locator("pre").last();
  expect(await pre.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  // The page's margins, which @page sets on paper and a screenshot leaves out: 18 mm and 16 mm at 96 dpi.
  await page.evaluate(() => document.body.style.setProperty("padding", "68px 60px", "important"));
  const printed = await page.screenshot({ fullPage: true });

  // The two side by side, in a page of the test's own.
  await page.emulateMedia({ media: "screen" });
  await page.setViewportSize({ width: 1440 + 794 + 72, height: 900 });
  const src = (png: Buffer) => `data:image/png;base64,${png.toString("base64")}`;
  await page.setContent(
    `<body style="margin:0;padding:24px;background:#888;display:flex;gap:24px;align-items:flex-start">` +
      `<img src="${src(printed)}" style="width:794px;background:#fff;box-shadow:0 2px 8px #0006">` +
      `<img src="${src(onScreen)}" style="width:1440px">` +
      `</body>`,
  );
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await testInfo.attach("print-doc", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
});
