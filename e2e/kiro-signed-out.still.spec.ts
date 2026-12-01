/**
 * The still of AFK-8032: a Kiro seat on its holder's sign-in, which Identity
 * Center has ended. Settings › Model accounts shows the line on its row, and
 * the Inbox its credential item, "Ended seat needs Kiro holder to sign in
 * again", whose one press opens that row. The board's seed carries the seat
 * (`e2e/seed.mts`), its secret a refresh token the stand-in Identity Center
 * answers "Resource not found", its mark stamped as the renewal stamps it. The
 * e2e board is a Mac, whose one person gets the item whoever holds the seat,
 * and who holds no sign-in of it, so the row's words are plain. What the
 * renewal stamps and who gets the item on a hub are held by
 * `kiro-signin-ended.test.ts` and `inbox-address.test.ts`; the holder's press,
 * by `AllClientsSettings.test.tsx`.
 */
import { expect, test } from "@playwright/test";

const SEAT = "Ended seat";
const SUBJECT = `${SEAT} needs Kiro holder to sign in again`;

test("A Kiro seat whose sign-in Identity Center ended holds, and its Inbox item opens its row", async ({ page, browser }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  const shots: Buffer[] = [];

  await test.step("1. Its row on Settings › Model accounts says Identity Center ended the sign-in", async () => {
    await page.goto("/settings#model-accounts");
    const line = page.locator("#model-accounts p").filter({ hasText: /^Identity Center ended this sign-in/ });
    await expect(line).toHaveText(/^Identity Center ended this sign-in \d+ minutes ago\. Work for clients on it stays paused until Kiro holder signs in again\.$/, {
      timeout: 30_000,
    });
    await line.scrollIntoViewIfNeeded();
    shots.push(await page.screenshot());
    await testInfo.attach("kiro-signed-out-row", { body: shots[0], contentType: "image/png" });
  });

  await test.step("2. The Inbox holds its credential item, from the Kiro account, with its pane", async () => {
    await page.goto("/inbox");
    await page.getByText(SUBJECT).first().click();
    const pane = page.getByRole("complementary");
    await expect(pane).toContainText(
      "Identity Center ended Kiro holder’s sign-in to Ended seat, so nothing on it can start. Clients’ work on it waits in place and starts by itself once Kiro holder signs in again in Settings › Model accounts.",
      { timeout: 30_000 },
    );
    await expect(page.getByText("Kiro account").first()).toBeVisible();
    await expect(page).toHaveTitle(new RegExp(SUBJECT));
    shots.push(await page.screenshot());
    await testInfo.attach("kiro-signed-out-inbox", { body: shots[1], contentType: "image/png" });
  });

  await test.step("3. Its one press opens Settings › Model accounts on the seat's row", async () => {
    await page.getByRole("link", { name: "Open Model accounts" }).click();
    await expect(page).toHaveURL(/\/settings#model-account-/);
    const id = decodeURIComponent(new URL(page.url()).hash.slice(1));
    await expect(page.locator(`[id="${id}"]`)).toContainText(SEAT);
    await expect(page.locator(`[id="${id}"]`)).toBeInViewport();
  });

  // The still is both screens the criterion names, side by side, in one picture.
  await test.step("4. The still: the row and the Inbox item together", async () => {
    const sheet = await browser.newPage({ viewport: { width: 2560, height: 1100 } });
    const img = (b: Buffer) => `<img src="data:image/png;base64,${b.toString("base64")}" style="width:1280px;height:1100px">`;
    await sheet.setContent(`<body style="margin:0;display:flex">${shots.map(img).join("")}</body>`);
    await testInfo.attach("kiro-signed-out", { body: await sheet.screenshot(), contentType: "image/png" });
    await sheet.close();
  });
});
