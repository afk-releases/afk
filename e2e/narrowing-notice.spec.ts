/**
 * A Security standard change that only narrows reaches the user as a notice
 * (AFK-7227): the journeys' product's Security lead files a narrowing of its
 * Security standard, which afk's judge, scripted on the seed's account, finds
 * only narrows (`SCRIPTED_ONE_TURN` in journeys-seed.ts). It is written at
 * once and lands in History as a Notice, unread, so the tab reads "History ·
 * N new". The person opens it, reads the diff and the judge's line, and opens
 * Undo… with a reason. Undo the change is a person's press alone, which the
 * copy's driver, a machine, can't make: its write is proved in the suite.
 * Then the Security lead files a widening, which arrives in For you as an
 * amendment. Each run's lines carry a stamp of their own, so a board the
 * demo ran on before takes it again. Its named steps are the demo's
 * steps. It is no journey's test (Laurence's ruling on AFK-7454): the demo
 * AFK-7227 drove on a pinned copy, so it runs only against a copy named by
 * E2E_BASE_URL, never in the e2e check's own build.
 */
import { expect, test, type Page } from "@playwright/test";

/** The journeys' product, by name, as the seed made it. */
async function journeysProduct(page: Page): Promise<{ id: string; name: string }> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; name: string }[] };
  const product = products.find((p) => p.name === "Journeys");
  expect(product, "the seed's Journeys product").toBeTruthy();
  return product!;
}

/** A Security lead session on the product, whose first message carries its script: one file_trust, then a line. */
async function fileAsSecurityLead(page: Page, productId: string, input: Record<string, unknown>): Promise<string> {
  const script = [{ tool: "file_trust", input }, { say: "Filed." }];
  const started = await page.request.post("/api/explorations", {
    data: { altitude: "product", attachId: productId, job: "security_lead", prompt: `File this change to the Security standard.\n\n\`\`\`afk-script\n${JSON.stringify(script)}\n\`\`\`` },
  });
  expect(started.status()).toBe(201);
  return ((await started.json()) as { id: string }).id;
}

test("a narrowing reaches the user as a notice", async ({ page }) => {
  test.skip(!process.env.E2E_BASE_URL?.trim(), "a pinned copy's demo, driven against E2E_BASE_URL");
  // Each Security lead session starts as a session of its own, on a slim cell.
  test.setTimeout(20 * 60_000);
  const product = await journeysProduct(page);
  const run = Date.now().toString(36);
  const narrowing = { title: `Secrets: never in a journey's recording (${run})`, line: `- Never in a journey's recording (${run}).` };
  const widening = { title: `Known exceptions: journeys read the fixture's logs (${run})`, line: `- Journey sessions may read the fixture's logs (${run}).` };
  const sessions: string[] = [];

  await test.step("Switch the Security lead on", async () => {
    const on = await page.request.patch(`/api/products/${product.id}/roles`, { data: { role: "security_lead", on: true } });
    expect(on.ok()).toBe(true);
  });

  try {
    await test.step("The Security lead files a narrowing", async () => {
      await page.goto("/inbox");
      sessions.push(
        await fileAsSecurityLead(page, product.id, {
          title: narrowing.title,
          body: "A journey's recording is a screenshot too.",
          old_string: "## Secrets\n",
          new_string: `## Secrets\n\n${narrowing.line}\n`,
          narrowing: true,
        }),
      );
    });

    await test.step("History reads new", async () => {
      // The run-up is the Security lead session's, which starts on a slim cell.
      await expect(page.getByRole("tab", { name: /^History · \d+ new$/ })).toBeVisible({ timeout: 10 * 60_000 });
    });

    await test.step("Open the notice from History", async () => {
      await page.getByRole("tab", { name: /^History/ }).click();
      const row = page.getByRole("link", { name: new RegExp(`^${product.name} security lead: Security standard narrowed, settled`) }).first();
      await expect(row).toBeVisible();
      await row.click();
      const pane = page.getByRole("complementary");
      await expect(pane.getByText(narrowing.title)).toBeVisible();
      await expect(pane.getByText("Notice · Security standard narrowed")).toBeVisible();
    });

    await test.step("Read the diff and the judge's line", async () => {
      const pane = page.getByRole("complementary");
      await expect(pane.getByRole("group", { name: "The document before and after" })).toContainText(narrowing.line);
      await expect(pane.getByText(/afk's judge found that it only narrows what the standard allows\./)).toBeVisible();
      await expect(page.getByText("Written · Undo available").first()).toBeVisible();
    });

    await test.step("Open Undo… and give a reason", async () => {
      const pane = page.getByRole("complementary");
      await pane.getByRole("button", { name: "Undo…" }).click();
      await pane.getByLabel("Why undo it? The Security lead hears your reason.").fill("The journeys' recordings are kept for a day only.");
      await expect(pane.getByRole("button", { name: "Undo the change" })).toBeEnabled();
      await pane.getByRole("button", { name: "Cancel" }).click();
      await expect(pane.getByRole("button", { name: "Undo…" })).toBeVisible();
      await page.request.post(`/api/sessions/${sessions[0]}/end`, { data: {} });
    });

    await test.step("The Security lead files a widening", async () => {
      sessions.push(
        await fileAsSecurityLead(page, product.id, {
          title: widening.title,
          body: "A journey reads the fixture's logs to see why a step failed.",
          old_string: "## Known exceptions\n",
          new_string: `## Known exceptions\n\n${widening.line}\n`,
        }),
      );
    });

    await test.step("The widening arrives in For you as an amendment", async () => {
      await page.getByRole("tab", { name: /^For you/ }).click();
      const row = page.getByRole("link", { name: new RegExp(`^${product.name} security lead: Security standard amendment`) }).first();
      await expect(row).toBeVisible({ timeout: 10 * 60_000 });
      await row.click();
      const pane = page.getByRole("complementary");
      await expect(pane.getByText(widening.title).first()).toBeVisible();
      await expect(pane.getByRole("group", { name: "The document before and after" })).toContainText(widening.line);
    });
  } finally {
    // The slim cell's room back, the widening's trust todo closed so its amendment no longer waits, and the role off.
    for (const session of sessions) await page.request.post(`/api/sessions/${session}/end`, { data: {} });
    const inbox = (await (await page.request.get("/api/inbox?items=lean")).json()) as { items: { ref: string | null; snippet: string }[] };
    const trust = inbox.items.find((i) => i.snippet === widening.title)?.ref;
    if (trust) await page.request.patch(`/api/todos/${trust}`, { data: { state: "closed", outcome: "wont_do" } });
    await page.request.patch(`/api/products/${product.id}/roles`, { data: { role: "security_lead", on: false } });
  }
});
