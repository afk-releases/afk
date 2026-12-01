/**
 * AFK-2873's first done-when, on a production build: at desk and phone
 * widths, a page whose data the browser is answered with a shape it can't
 * draw shows afk's page error inside the chrome, and a throw in the root
 * layout shows afk's app error page. Each sends one report to the browser
 * error record, which the server takes in, and Reload recovers each once the
 * data is whole again. What the server keeps of a report is held by
 * src/app/api/browser-errors/route.test.ts and the store's tests.
 */
import { expect, test, type Page } from "@playwright/test";

const WIDTHS = [
  { name: "desk", width: 1280, height: 800 },
  { name: "phone", width: 390, height: 844 },
];

async function reportsOf(page: Page) {
  const sent: { body: Record<string, unknown>; status: Promise<number | undefined> }[] = [];
  page.on("request", (req) => {
    if (!req.url().endsWith("/api/browser-errors") || req.method() !== "POST") return;
    sent.push({ body: req.postDataJSON() as Record<string, unknown>, status: req.response().then((r) => r?.status()) });
  });
  return sent;
}

/** Answer every read of `path` with `body`, a shape the page can't draw. */
async function answerBroken(page: Page, path: RegExp, body: unknown) {
  await page.route(path, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) }));
}

for (const size of WIDTHS) {
  test(`a page that throws shows afk's page error in the chrome, and Reload recovers it, at ${size.name} width`, async ({ page }) => {
    await page.setViewportSize({ width: size.width, height: size.height });
    const sent = await reportsOf(page);
    // Overview's read with none of its bands: the Now band throws as it draws.
    await answerBroken(page, /\/api\/overview(\?|$)/, {});
    await page.goto("/");

    await expect(page.getByText("afk hit an error while showing this page. Reload to try again.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Error", level: 1 })).toBeVisible();
    // The chrome stands: the sidebar's Inbox link at desk, which draws no
    // navigation landmark, and the tab bar on a phone.
    if (size.name === "desk") await expect(page.getByRole("link", { name: "Inbox" }).first()).toBeVisible();
    else await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();

    await expect.poll(() => sent.length).toBe(1);
    await page.waitForTimeout(1000);
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toMatchObject({ kind: "page", route: "/", viewport: size.name === "desk" ? "desktop" : "phone" });
    expect(await sent[0].status).toBe(204);

    await page.unroute(/\/api\/overview(\?|$)/);
    await page.getByRole("button", { name: "Reload" }).click();
    await expect(page.getByRole("heading", { name: "Now" })).toBeVisible();
    await expect(page.getByText("afk hit an error while showing this page.")).toHaveCount(0);
  });

  test(`a throw in the root layout shows afk's app error page, and Reload recovers it, at ${size.name} width`, async ({ page }) => {
    await page.setViewportSize({ width: size.width, height: size.height });
    const sent = await reportsOf(page);
    // The chrome's status with no Inbox: the root layout's StatusProvider throws.
    await answerBroken(page, /\/api\/status(\?|$)/, {});
    await page.goto("/");

    await expect(page.getByRole("heading", { name: "afk hit an error", level: 1 })).toBeVisible();
    await expect(page.getByText("Reload to try again.")).toBeVisible();
    await expect(page).toHaveTitle("afk");

    await expect.poll(() => sent.length).toBe(1);
    await page.waitForTimeout(1000);
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toMatchObject({ kind: "app", route: "/", viewport: size.name === "desk" ? "desktop" : "phone" });
    expect(await sent[0].status).toBe(204);

    await page.unroute(/\/api\/status(\?|$)/);
    await page.getByRole("button", { name: "Reload" }).click();
    await expect(page.getByRole("heading", { name: "Now" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "afk hit an error" })).toHaveCount(0);
  });
}
