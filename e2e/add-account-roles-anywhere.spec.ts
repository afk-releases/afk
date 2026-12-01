/**
 * Add account's IAM Roles Anywhere credential (AFK-2634): Bedrock, then IAM
 * Roles Anywhere, shows the trust anchor's, the profile's and the role's
 * ARNs beside the Region, this installation's CA certificate with Download,
 * and the hint. The board this test serves has no OpenBao, so its CA route
 * answers 404; the test answers it with a certificate of its own, as a hub's
 * OpenBao would, so the still shows Download. Its screenshot is the todo's
 * still, `add-account-roles-anywhere`.
 *
 * Picking Bedrock reads afk's models, and their rows grow the centred dialog,
 * which moves IAM Roles Anywhere up. Rows landing between press and release
 * send the click to another element, so the test presses only once they are
 * in, and checks the press took (AFK-6829). It opens plain `/settings`: an
 * anchor's landing scrolls its card back on every draw for four seconds.
 */
import { expect, test } from "@playwright/test";

// Any certificate will do: the page only asks whether there is one.
const CA = "-----BEGIN CERTIFICATE-----\nMIIBfixture\n-----END CERTIFICATE-----\n";

test("Add account offers Bedrock through IAM Roles Anywhere", async ({ page }, testInfo) => {
  await page.route("**/api/accounts/roles-anywhere-ca", (route) => route.fulfill({ status: 200, contentType: "application/x-pem-file", body: CA }));
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto("/settings");
  await page.getByRole("button", { name: "+ Account" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a model account" });
  await dialog.getByRole("radio", { name: "Amazon Bedrock" }).click();
  await expect(dialog.getByPlaceholder("not mapped").first()).toBeVisible();
  const rolesAnywhere = dialog.getByRole("radio", { name: "IAM Roles Anywhere" });
  await rolesAnywhere.click();
  await expect(rolesAnywhere).toBeChecked();
  for (const field of ["Trust anchor ARN", "Profile ARN", "Role ARN"]) await expect(dialog.getByRole("textbox", { name: field })).toBeVisible();
  await expect(dialog.getByPlaceholder("e.g. eu-west-2")).toBeVisible();
  await expect(dialog.getByText("This installation's CA certificate")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Download" })).toHaveAttribute("href", "/api/accounts/roles-anywhere-ca");
  await expect(dialog.getByText("For an installation outside AWS whose organisation forbids long-lived keys")).toBeVisible();
  await testInfo.attach("add-account-roles-anywhere", { body: await page.screenshot(), contentType: "image/png" });
});
