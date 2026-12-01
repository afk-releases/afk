/**
 * The still of AFK-8835: a terminal tab whose open left a repo out of the
 * person's shell pod, and one at an older checkout, says which and why whole
 * under the tabs, at a desk in the drawer and on a phone in the sheet. This
 * board runs no shell pods, so the list is answered here as `GET
 * /api/terminal` answers for a shell the hub opened, its note written by the
 * words the hub writes it with (`terminal-note-words.ts`). The two widths
 * are taken in turn and attached side by side.
 */
import { expect, test } from "@playwright/test";
import { keptClause, noteWith, tooBigClause } from "../src/lib/terminal-note-words";

// The handler fetches through the page, so it is taken off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const note = noteWith("Fixture", [
  { repo: "fixture-deploy", had: false, why: tooBigClause("400 MB", "268 MB") },
  { repo: "fixture", had: true, why: keptClause("local changes") },
])!;
const left = note.slice(note.indexOf("\n") + 1);
const shell = {
  id: "e2e-left-alone",
  label: "workspace",
  note,
  cwd: "/home/afk/fixture",
  createdAt: new Date().toISOString(),
  exited: null,
  viewers: 1,
  requestId: null,
  placed: null,
  placing: false,
};

test("A terminal tab says whole which repo it left out and why, at a desk and on a phone", async ({ page }, testInfo) => {
  await page.route(/\/api\/terminal(\?.*)?$/, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: { shells: [shell], cloud: { state: "running", idleClosedAt: null }, opens: [] } })
      : route.fallback(),
  );
  await page.route(/\/api\/terminal\/[^/]+.*$/, (route) => route.fulfill({ status: 404, json: { error: "not here" } }));
  await page.addInitScript((id) => {
    localStorage.setItem("afk:terminal-open", "true");
    localStorage.setItem("afk:terminal-active", id);
  }, shell.id);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(page.getByText(left)).toBeVisible({ timeout: 30_000 });
  const desk = testInfo.outputPath("terminal-left-alone-desk.png");
  await page.screenshot({ path: desk });
  await testInfo.attach("terminal-left-alone-desk", { path: desk, contentType: "image/png" });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("button", { name: "Terminal" }).first().click();
  await expect(page.getByText(left)).toBeVisible({ timeout: 30_000 });
  const phone = testInfo.outputPath("terminal-left-alone-phone.png");
  await page.screenshot({ path: phone });
  await testInfo.attach("terminal-left-alone-phone", { path: phone, contentType: "image/png" });
});
