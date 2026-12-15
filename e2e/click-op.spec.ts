/**
 * Journey AFK-10217, a click op approved, signed in and done (AFK-10221): an
 * Admin approves a click op on the board's own stand-in platform, takes
 * control of afk's browser in the click op's pane, signs in there as the
 * account the click op names, hands back, and sees afk do it, a line and a
 * still per press, with no still while they had control. The driver runs on
 * the seed's scripted account, its steps the click op's own script
 * (`click-op-seed.ts`), so nothing reaches a model; its browser is the
 * session's own Playwright MCP, signing in to the stand-in on the board's
 * own origin.
 *
 * The driver's browser is `@playwright/mcp`, fetched as a session starts,
 * which no other test on the lander's e2e board starts, so it runs only
 * where E2E_BASE_URL names a board serving it, as a copy does: its entry in
 * .afk/journeys.yaml lands with its replay on a copy (AFK-10901), since
 * staging's rounds can't play it.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { CLICK_OP_TITLE } from "./click-op-seed";

// The board's one click op is approved once: a retry finds no Approve to press
// and times out on it, hiding the first attempt's failure (AFK-10901).
test.describe.configure({ retries: 0 });

/** The stand-in's fixture account and its password: fixtures, on a board serving the stand-in alone. */
const ACCOUNT = "fixture-admin";
const PASSWORD = "stand-in";

/** The click op's pane, once its row is open. */
const pane = (page: Page) => page.getByRole("complementary", { name: new RegExp(CLICK_OP_TITLE) });

/** Type into the page afk's browser shows, through the pane, as a person's keys reach it. */
async function typeInto(page: Page, screen: Locator, keys: string[]): Promise<void> {
  await screen.getByRole("application", { name: "The page in afk's browser" }).focus();
  for (const key of keys) {
    if (key.length > 1 && /^[A-Z]/.test(key)) await page.keyboard.press(key);
    else await page.keyboard.type(key, { delay: 20 });
  }
}

test("a click op approved, signed in and done", async ({ page }) => {
  test.skip(!process.env.E2E_BASE_URL, "its driver's browser is fetched as it starts: driven on a board serving it, as a copy does");
  test.setTimeout(10 * 60_000);
  // The setup an Admin makes first at All clients' Settings: click ops ship off.
  expect((await page.request.post("/api/click-ops", { data: { on: true } })).ok()).toBe(true);
  // The click op's own page, read from its Inbox row while it has one: done, it leaves the Inbox, its pane with it (AFK-10901).
  let own = "";
  try {
    await test.step("The Admin approves the click op", async () => {
      const row = page.getByRole("link", { name: new RegExp(CLICK_OP_TITLE) });
      // The ask waits in Yours where the driver is its scope's only Admin, and in Unclaimed otherwise (AFK-13843): whichever tab holds it.
      // Each tab is opened by its own URL, never a click on it: a click's tab draws in a transition, so a click on Yours can find Yours
      // still drawn under a pending click on Unclaimed, count the row there and lose it when Unclaimed draws (AFK-14171).
      await expect(async () => {
        for (const [url, name] of [["/inbox?tab=yours", /^Yours · \d+$/], ["/inbox?tab=unclaimed", /^Unclaimed · \d+$/]] as const) {
          await page.goto(url);
          // A tab counts its items once the Inbox's read is in, and the list draws in the same render: until then the row can't be counted.
          await expect(page.getByRole("tab", { name })).toHaveAttribute("aria-selected", "true");
          if ((await row.count()) === 0) continue;
          own = (await row.getAttribute("href", { timeout: 5_000 })) ?? "";
          return;
        }
        throw new Error("the click op's row is in neither Yours nor Unclaimed yet");
      }).toPass({ timeout: 60_000 });
      expect(own).toMatch(/^\/todos\/COP-\d+$/);
      await row.click();
      await expect(pane(page).getByText("Click op · Stand-in")).toBeVisible();
      await pane(page).getByRole("button", { name: "Approve", exact: true }).click();
    });

    const screen = pane(page).getByRole("region", { name: "afk's browser" });
    await test.step("afk's browser opens the stand-in's sign-in in the pane", async () => {
      await expect(pane(page).getByText(`Sign in as ${ACCOUNT}`, { exact: false }).first()).toBeVisible({ timeout: 4 * 60_000 });
      await expect(screen.getByText("stand-in/sign-in")).toBeVisible({ timeout: 4 * 60_000 });
      await expect(pane(page).getByRole("status")).toContainText("Waiting for your sign-in");
      await expect(screen.getByRole("img", { name: "The session's browser" })).toBeVisible();
    });

    await test.step("The Admin takes control and signs in on afk's browser", async () => {
      await screen.getByRole("button", { name: "Take control" }).click();
      await expect(screen.getByText("afk waits while you have control. Hand back once you're signed in.")).toBeVisible();
      // The page's first stop is its header's Sign in link, then the username, the password and the button.
      await typeInto(page, screen, ["Tab", "Tab", ACCOUNT, "Tab", PASSWORD, "Enter"]);
      await expect(screen.getByText("stand-in/account").or(screen.getByText("stand-in/settings"))).toBeVisible({ timeout: 30_000 });
    });

    await test.step("The Admin hands back", async () => {
      await screen.getByRole("button", { name: "Hand back" }).click();
      await expect(pane(page).getByText(`You signed in as ${ACCOUNT}`)).toBeVisible({ timeout: 60_000 });
      await expect(pane(page).getByText("No still while you had control")).toBeVisible();
    });

    await test.step("afk does it, a line and a still per press", async () => {
      // Done, the click op closes and leaves the Inbox: its own page keeps the run.
      await page.goto(own);
      const run = page.getByRole("main");
      await expect(run.getByRole("status").filter({ hasText: "Done at" })).toBeVisible({ timeout: 4 * 60_000 });
      const presses = run.getByRole("region", { name: /^Presses/ }).getByRole("listitem");
      await expect(presses).toHaveCount(4);
      // The sign-in's line has no still; each press after it has its own.
      await expect(presses.first().getByRole("img", { name: "No still" })).toBeVisible();
      await expect(run.getByRole("link", { name: /^Open the still: / })).toHaveCount(3);
      await expect(run.getByText("afk signed out of Stand-in.")).toBeVisible();
    });
  } finally {
    await page.request.post("/api/click-ops", { data: { on: false } });
  }
});
