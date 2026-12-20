/**
 * The place picker on Explorations' composer shows every name whole
 * (AFK-10156): each option's name wraps at its spaces in the list, beside its
 * words and tick, and the place picked wraps inside its trigger, the
 * composer's footer taking a second line between its controls where the
 * trigger and the model dial can't share one. The seed's Journeys client and
 * product are answered renamed, to 39 and 120 characters, in place of the
 * board's.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

/** 39 characters of ordinary words, as long as the longest client name on a real hub. */
const CLIENT = "Acme Northern Fixture Holdings Partners";
/** 120 characters, whose last words alone tell it apart. */
const PRODUCT = `Journeys ${"fixture product ".repeat(6)}for long names.`;

const WIDTHS = [320, 390, 768, 1024, 1280];
const TRIGGER = "Where this exploration belongs";

type Place = { id: string; name: string; products: { id: string; name: string }[] };

async function explorations(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.route(/\/api\/explorations(\?.*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const { "if-none-match": _, ...headers } = route.request().headers();
    const read = (await (await route.fetch({ headers })).json()) as { places?: Place[] };
    const places = (read.places ?? []).map((c) =>
      c.name === "Journeys client"
        ? { ...c, name: CLIENT, products: c.products.map((p) => (p.name === "Journeys" ? { ...p, name: PRODUCT } : p)) }
        : c,
    );
    await route.fulfill({ json: { ...read, places } });
  });
  await page.goto("/explorations");
  const trigger = page.getByRole("combobox", { name: TRIGGER });
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  return trigger;
}

/** What of a box's words its own box cuts off, or nothing where they show whole inside `within`. */
async function cut(words: Locator, within: Locator): Promise<string[]> {
  // Both boxes read at one moment: the list slides in as it opens.
  return words.evaluate((el, box) => {
    const r = el.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    const o = { x: b.left, y: b.top, width: b.width, height: b.height };
    const said: string[] = [];
    if (el.scrollWidth > el.clientWidth + 0.5) said.push(`wider than its box: ${el.scrollWidth} > ${el.clientWidth}`);
    if (getComputedStyle(el).textOverflow === "ellipsis" && getComputedStyle(el).overflow !== "visible") said.push("cut to an ellipsis");
    const outside = [r.left < o.x - 0.5, r.right > o.x + o.width + 0.5, r.top < o.y - 0.5, r.bottom > o.y + o.height + 0.5];
    if (outside.some(Boolean)) {
      said.push(`outside its box: ${JSON.stringify([r.left, r.top, r.right, r.bottom])} in ${JSON.stringify(o)}`);
    }
    return said;
  }, await within.elementHandle());
}

/** Once the list has stopped sliding in: every animation that ends has ended, a spinner's left running. */
const settled = (page: Page) =>
  page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getTiming().iterations === Infinity));

/** The span holding exactly these words, inside `box`. */
const words = (box: Locator, text: string) => box.locator("span").filter({ hasText: new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }).last();

for (const width of WIDTHS) {
  test(`At ${width}, the place picker shows a long client and product whole, listed and picked`, async ({ page }) => {
    const trigger = await explorations(page, width);
    await trigger.click();
    const list = page.getByRole("listbox", { name: "Products and clients" });
    const client = list.getByRole("option", { name: new RegExp(`^All of ${CLIENT}`) });
    const product = list.getByRole("option", { name: new RegExp(`^${PRODUCT}`) });
    await expect(client).toBeVisible();
    await settled(page);
    expect(await cut(words(client, `All of ${CLIENT}`), client)).toEqual([]);
    expect(await cut(words(client, "no one product"), client)).toEqual([]);
    await product.scrollIntoViewIfNeeded();
    await settled(page);
    expect(await cut(words(product, PRODUCT), product)).toEqual([]);

    // Picked, the product's name shows whole inside the trigger, and the trigger inside the footer.
    await product.click();
    await expect(trigger).toContainText(PRODUCT);
    const footer = trigger.locator("xpath=..");
    expect(await cut(words(trigger, PRODUCT), trigger)).toEqual([]);
    expect(await cut(trigger, footer)).toEqual([]);

    // A client picked: "all of" and its name whole, beside the model dial and Attach and Start, all inside the footer.
    await trigger.click();
    await client.click();
    await expect(trigger).toContainText(`all of ${CLIENT}`);
    expect(await cut(words(trigger, `all of ${CLIENT}`), trigger)).toEqual([]);
    const start = page.getByRole("button", { name: "Start session" });
    const ends = start.locator("xpath=..");
    const dial = trigger.locator("xpath=following-sibling::button[1]");
    for (const control of [trigger, dial, ends]) expect(await cut(control, footer)).toEqual([]);
    // Attach and Start share one line, at the footer's end.
    const [attach, go] = [(await ends.locator("button").first().boundingBox())!, (await start.boundingBox())!];
    expect(Math.round(attach.y)).toBe(Math.round(go.y));
    if (width === 320) {
      // The trigger takes a line of its own, and the footer a second line under it.
      expect((await dial.boundingBox())!.y).toBeGreaterThan((await trigger.boundingBox())!.y + (await trigger.boundingBox())!.height - 1);
    }
  });
}
