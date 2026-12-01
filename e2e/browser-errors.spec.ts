/**
 * AFK-2872's first done-when, on a production build: at desk and phone
 * widths, a `window` error and an unhandled rejection each send one report
 * per page load, however often the same fault throws, and the server takes
 * each in. That the server keeps them marked automated, and redacted, is
 * held by src/app/api/browser-errors/route.test.ts: a Playwright browser is
 * one `isAutomated` names, and this board has no read of the table.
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

for (const size of WIDTHS) {
  test(`a window error and an unhandled rejection are each reported once a load, at ${size.name} width`, async ({ page }) => {
    await page.setViewportSize({ width: size.width, height: size.height });
    const sent = await reportsOf(page);
    await page.goto("/");
    // The recorder has mounted once its state is on the page.
    await page.waitForFunction(() => "__afkBrowserErrors" in globalThis);

    await page.evaluate(() => {
      for (let i = 0; i < 3; i++) {
        setTimeout(() => {
          throw new Error(`e2e window throw for ${crypto.randomUUID()}`);
        });
        void Promise.reject(new Error(`e2e rejection for ${crypto.randomUUID()}`));
      }
    });

    await expect.poll(() => sent.length).toBe(2);
    // Nothing more arrives for the same two faults.
    await page.waitForTimeout(1000);
    expect(sent).toHaveLength(2);
    expect(sent.map((s) => s.body.kind).sort()).toEqual(["rejection", "window"]);
    for (const s of sent) {
      expect(s.body).toMatchObject({ route: "/", viewport: size.name === "desk" ? "desktop" : "phone", hidden: false });
      expect(String(s.body.message)).toMatch(/^e2e (window throw|rejection) for /);
      expect(await s.status).toBe(204);
    }
  });
}
