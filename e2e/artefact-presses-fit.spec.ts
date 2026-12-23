/**
 * An artefact's presses stay inside its article (AFK-14985): Print or save
 * as PDF, Send for review… and Publish to Confluence… sit beside the byline
 * where they fit, and move under it, wrapping between presses, where they
 * don't, as at 1024 with the sidebar open, keeping the byline 8rem wide at
 * least; at 1440 all three fit beside it.
 * Below `lg` they are 44px icons, inside the article at 320 and 390. A
 * document with Print alone keeps it on the byline's line at 1024, its
 * byline wrapping beside it, though its folder is answered as one long
 * enough to fill the line. The artefact is `artefact-review-seed.ts`'s,
 * which names its place in Confluence, so Publish to Confluence… shows; the
 * document is `print-doc-seed.ts`'s.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { REVIEW_ARTEFACT, REVIEW_PRODUCT } from "./artefact-review-seed";
import { PRINT_DOC, PRINT_PRODUCT } from "./print-doc-seed";

test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const PRESSES = ["Print or save as PDF", "Send for review", "Publish to Confluence"];

async function open(page: Page, width: number, productName: string, doc: string) {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { name: string; slug: string }[] };
  const product = products.find((p) => p.name === productName);
  expect(product).toBeTruthy();
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`/p/${product!.slug}/docs`);
  if (width >= 1024) await expect(page.locator('[data-slot="sidebar"][data-state="expanded"]')).toBeAttached();
  await page.getByRole("button", { name: new RegExp(doc) }).click();
  const article = page.locator("article").filter({ has: page.locator("[data-print-doc]") });
  await expect(article.getByRole("heading", { name: doc })).toBeVisible({ timeout: 30_000 });
  return article;
}

/** Where a box lies past `within`'s, or nothing where it lies inside. */
async function outside(box: Locator, within: Locator): Promise<string[]> {
  const [b, w] = [(await box.boundingBox())!, (await within.boundingBox())!];
  const past = [b.x < w.x - 0.5 && "left", b.x + b.width > w.x + w.width + 0.5 && "right"];
  return past.filter((p): p is string => !!p);
}

/** The top of a box, rounded. */
const top = async (box: Locator) => Math.round((await box.boundingBox())!.y);

/** The byline beside a press: the first box of the row holding the presses. */
const bylineOf = (press: Locator) => press.locator("xpath=../../div[1]");

/** Whether a press sits beside the byline: right of it, on its line. */
async function beside(press: Locator): Promise<boolean> {
  const [b, p] = [(await bylineOf(press).boundingBox())!, (await press.boundingBox())!];
  return p.x >= b.x + b.width - 0.5 && p.y < b.y + b.height;
}

for (const width of [320, 390, 1024, 1280, 1440]) {
  test(`At ${width}${width >= 1024 ? " with the sidebar open" : ""}, an artefact's presses stay inside its article`, async ({ page }) => {
    const article = await open(page, width, REVIEW_PRODUCT, REVIEW_ARTEFACT);
    const presses = PRESSES.map((name) => article.getByRole("button", { name }));
    for (const press of presses) await expect(press).toBeVisible({ timeout: 30_000 });
    for (const [i, press] of presses.entries()) expect(await outside(press, article), PRESSES[i]).toEqual([]);
    // The presses move under the byline rather than squeeze it below 8rem.
    expect((await bylineOf(presses[0]).boundingBox())!.width).toBeGreaterThanOrEqual(127.5);
    if (width === 1440) {
      // Room for all three beside the byline: one line.
      for (const press of presses) expect(await top(press)).toBe(await top(presses[0]));
      expect(await beside(presses[0])).toBe(true);
    }
  });
}

/** A folder whose byline runs past one line of the article at 1024. */
const FOLDER = "architecture/checkout/the long way round/a folder named at length";

test("At 1024 with the sidebar open, a document's Print or save as PDF stays on its byline's line", async ({ page }) => {
  await page.route(/\/api\/docs\/doc\?/, async (route) => {
    const { "if-none-match": _, ...headers } = route.request().headers();
    const read = (await (await route.fetch({ headers })).json()) as { doc: Record<string, unknown> };
    await route.fulfill({ json: { ...read, doc: { ...read.doc, folder: FOLDER } } });
  });
  const article = await open(page, 1024, PRINT_PRODUCT, PRINT_DOC);
  const press = article.getByRole("button", { name: "Print or save as PDF" });
  await expect(press).toBeVisible();
  await expect(bylineOf(press)).toContainText(FOLDER.replaceAll("/", " / "));
  expect(await outside(press, article)).toEqual([]);
  expect(await beside(press)).toBe(true);
});
