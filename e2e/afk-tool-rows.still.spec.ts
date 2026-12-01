/**
 * The still of AFK-7503: a scripted Do that reaches its tools by shell. Its
 * script runs `afk-tool list`, which stays a Bash row, then `afk-tool
 * read_todo` with its JSON in a quoted heredoc, which shows as the harness
 * call it stands for, `read_todo`, with the todo's JSON as its result. The
 * board this test serves puts `afk-tool` on its sessions' PATH (e2e/serve.sh),
 * as the runner image does in a cell.
 */
import { expect, test } from "@playwright/test";

test("A scripted Do's afk-tool read_todo shows as the read_todo row, beside a Bash row for afk-tool list", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string }[] };
  const product = products.find((p) => p.slug === "journeys")!;
  const read = await page.request.post(`/api/products/${product.id}/todos`, { data: { title: "Find the receipt" } });
  expect(read.status()).toBe(201);
  const { todo: target } = (await read.json()) as { todo: { ref: string } };

  const steps = [
    { shell: "afk-tool list" },
    { shell: `afk-tool read_todo <<'JSON'\n${JSON.stringify({ todo_id: target.ref })}\nJSON` },
    { say: `Read ${target.ref} through afk-tool.` },
  ];
  const made = await page.request.post(`/api/products/${product.id}/todos`, {
    data: { title: "Read a todo through afk-tool", body: `\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\`` },
  });
  expect(made.status()).toBe(201);
  const { todo } = (await made.json()) as { todo: { id: string } };
  const started = await page.request.post(`/api/todos/${todo.id}/sessions`, { data: {} });
  expect(started.status()).toBe(201);
  const session = ((await started.json()) as { id: string }).id;

  try {
    await page.goto(`/sessions/${session}`);
    const row = (name: string) => page.locator(".cc-row").filter({ hasText: name }).first();
    await expect(row("afk-tool list")).toContainText("Bash");
    await expect(row("read_todo")).toContainText(target.ref);
    await expect(page.getByText(`Read ${target.ref} through afk-tool.`)).toBeVisible();
    // The call reads as read_todo over MCP does: no Bash row holds its heredoc.
    await expect(page.locator(".cc-row").filter({ hasText: "<<'JSON'" })).toHaveCount(0);
    await testInfo.attach("afk-tool-rows", { body: await page.screenshot(), contentType: "image/png" });
  } finally {
    await page.request.post(`/api/sessions/${session}/end`, { data: {} });
  }
});
