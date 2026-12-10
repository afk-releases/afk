/**
 * A Security standard change that only narrows reaches the user as a notice
 * (AFK-7227): the journeys' product's Security lead files a narrowing of its
 * Security standard, which afk's judge, scripted on the seed's account, finds
 * only narrows (`SCRIPTED_ONE_TURN` in journeys-seed.ts). It is written at
 * once and lands in History as a Notice, unread, so the tab reads "History ·
 * N new". The person opens it and reads the diff and the judge's line. Undo
 * is a Policy approver's press alone (AFK-7550): where the copy's driver is
 * one, it opens Undo… with a reason and cancels, and otherwise reads the
 * pane's line saying who may. The press itself is proved in the suite.
 * Then the Security lead files a widening, which arrives in For you as an
 * amendment. Each run's lines carry a stamp of their own, so a board the
 * demo ran on before takes it again. Its named steps are the demo's
 * steps. It is no journey's test (Laurence's ruling on AFK-7454): the demo
 * AFK-7227 drove on a pinned copy, so it runs only against a copy named by
 * E2E_BASE_URL, never in the e2e check's own build.
 *
 * An Ops policy change that only narrows takes the same road (AFK-13648):
 * Fixture's ops manager files one, which reaches History as an Ops policy
 * notice with Undo, then a new delivery target, which code holds as more
 * than a narrowing whatever the judge says, so it arrives in For you as an
 * amendment.
 */
import { expect, test, type Page } from "@playwright/test";

/** The journeys' product, by name, as the seed made it. */
async function journeysProduct(page: Page): Promise<{ id: string; name: string }> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; name: string }[] };
  const product = products.find((p) => p.name === "Journeys");
  expect(product, "the seed's Journeys product").toBeTruthy();
  return product!;
}

/**
 * Undo… with a reason, then Cancel, where the driver is a Policy approver of the product; otherwise the
 * pane's line naming who may undo it (AFK-7550). The press and its writes are proved in the suite.
 */
async function openUndoOrSeeWhoMay(page: Page, productName: string, label: string, reason: string): Promise<void> {
  const pane = page.getByRole("complementary");
  const undo = pane.getByRole("button", { name: "Undo…" });
  const whoMay = pane.getByText(`Only a Policy approver of ${productName} can undo it.`);
  await expect(undo.or(whoMay)).toBeVisible();
  if (await whoMay.isVisible()) return;
  await undo.click();
  await pane.getByLabel(label).fill(reason);
  await expect(pane.getByRole("button", { name: "Undo the change" })).toBeEnabled();
  await pane.getByRole("button", { name: "Cancel" }).click();
  await expect(undo).toBeVisible();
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

    await test.step("Open Undo… and give a reason, where the driver may undo it", async () => {
      await openUndoOrSeeWhoMay(page, product.name, "Why undo it? The Security lead hears your reason.", "The journeys' recordings are kept for a day only.");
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

/** A product, by name, as the seed made it. */
async function productNamed(page: Page, name: string): Promise<{ id: string; name: string }> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; name: string }[] };
  const product = products.find((p) => p.name === name);
  expect(product, `the seed's ${name} product`).toBeTruthy();
  return product!;
}

/** An ops manager session on the product, whose first message carries its script: one file_trust, then a line. */
async function fileAsOpsManager(page: Page, productId: string, input: Record<string, unknown>): Promise<string> {
  const script = [{ tool: "file_trust", input }, { say: "Filed." }];
  const started = await page.request.post("/api/explorations", {
    data: { altitude: "product", attachId: productId, job: "ops_manager", prompt: `File this change to the Ops policy.\n\n\`\`\`afk-script\n${JSON.stringify(script)}\n\`\`\`` },
  });
  expect(started.status()).toBe(201);
  return ((await started.json()) as { id: string }).id;
}

test("an Ops policy narrowing reaches the user as a notice", async ({ page }) => {
  test.skip(!process.env.E2E_BASE_URL?.trim(), "a pinned copy's demo, driven against E2E_BASE_URL");
  test.setTimeout(20 * 60_000);
  // The seed's Fixture keeps an accepted Ops policy, with its ops manager on.
  const product = await productNamed(page, "Fixture");
  const run = Date.now().toString(36);
  const narrowing = { title: `Prevent sessions deleting a branch of the fixture repo (${run})`, line: `- Sessions never delete a branch of the fixture repo (${run}).` };
  const target = { title: `Let a Do deliver demo-${run}`, line: `deliver: demo-${run} by do` };
  const sessions: string[] = [];
  let work: string | null = null;

  try {
    await test.step("The ops manager files a narrowing", async () => {
      await page.goto("/inbox");
      const mayNot = "- **Sessions may not** push anywhere, add a remote, or touch any path outside this tier's AFK_HOME.";
      sessions.push(await fileAsOpsManager(page, product.id, { title: narrowing.title, body: "A deleted branch loses a delivery's record.", old_string: mayNot, new_string: `${mayNot}\n${narrowing.line}`, narrowing: true }));
    });

    await test.step("History reads new", async () => {
      await expect(page.getByRole("tab", { name: /^History · \d+ new$/ })).toBeVisible({ timeout: 10 * 60_000 });
    });

    await test.step("Open the Ops policy notice from History", async () => {
      await page.getByRole("tab", { name: /^History/ }).click();
      const row = page.getByRole("link", { name: new RegExp(`^${product.name} ops manager: Ops policy narrowed, settled`) }).first();
      await expect(row).toBeVisible({ timeout: 5 * 60_000 });
      await row.click();
      const pane = page.getByRole("complementary");
      await expect(pane.getByText(narrowing.title)).toBeVisible();
      await expect(pane.getByText("Notice · Ops policy narrowed")).toBeVisible();
      await expect(pane.getByText(/written by the ops manager/)).toBeVisible();
    });

    await test.step("Read the diff and the judge's line", async () => {
      const pane = page.getByRole("complementary");
      await expect(pane.getByRole("group", { name: "The document before and after" })).toContainText(narrowing.line);
      await expect(pane.getByText(/Written into the Ops policy at \d\d:\d\d\. afk's judge found that it only narrows what the policy allows\./)).toBeVisible();
      await expect(page.getByText("Written · Undo available").first()).toBeVisible();
    });

    await test.step("Open Undo… and give a reason, where the driver may undo it", async () => {
      await openUndoOrSeeWhoMay(page, product.name, "Why undo it? The ops manager hears your reason.", "The fixture repo's branches are scratch.");
      await page.request.post(`/api/sessions/${sessions[0]}/end`, { data: {} });
    });

    await test.step("The ops manager files a new delivery target as narrowing", async () => {
      const filed = await page.request.post(`/api/products/${product.id}/todos`, { data: { title: `Deliver demo-${run}` } });
      expect(filed.status()).toBe(201);
      work = ((await filed.json()) as { todo: { ref: string } }).todo.ref;
      sessions.push(await fileAsOpsManager(page, product.id, { title: target.title, body: "A demo target.", for: [work], old_string: "deliver: argo by ops_manager\n", new_string: `deliver: argo by ops_manager\n${target.line}\n`, narrowing: true }));
    });

    await test.step("The new target arrives in For you as an amendment", async () => {
      await page.getByRole("tab", { name: /^For you/ }).click();
      // The seed's Fixture keeps other Ops policy amendments waiting, so the row is the one with this title.
      const row = page
        .getByRole("listitem")
        .filter({ hasText: target.title })
        .getByRole("link", { name: new RegExp(`^${product.name} ops manager: Ops policy amendment`) })
        .first();
      await expect(row).toBeVisible({ timeout: 10 * 60_000 });
      await row.click();
      const pane = page.getByRole("complementary");
      await expect(pane.getByText(target.title).first()).toBeVisible();
      await expect(pane.getByRole("group", { name: "The document before and after" })).toContainText(target.line);
    });
  } finally {
    for (const session of sessions) await page.request.post(`/api/sessions/${session}/end`, { data: {} });
    const inbox = (await (await page.request.get("/api/inbox?items=lean")).json()) as { items: { ref: string | null; snippet: string }[] };
    const trust = inbox.items.find((i) => i.snippet === target.title)?.ref;
    for (const ref of [trust, work]) if (ref) await page.request.patch(`/api/todos/${ref}`, { data: { state: "closed", outcome: "wont_do" } });
  }
});
