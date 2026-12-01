/**
 * An Ask's circles sit on their steps' first lines (AFK-11179): the centre
 * of each step's circle, numbered or ticked, within 1px of the centre of the
 * first line of the step's words, at 1280px and at 390px, on the todo's own
 * page, in the Inbox pane and in a click op's Do it myself. The press stays
 * 44pt below lg and 24px at desk, and a step's first paragraph draws with
 * no top margin. The Ask is `ask-lines-seed.ts`'s, its first step ticked;
 * the click op is `click-op-seed.ts`'s.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { ASK_LINES_TITLE } from "./ask-lines-seed";
import { CLICK_OP_TITLE } from "./click-op-seed";

type Line = { step: string; off: number; press: number; margin: string | null };

/** Each step of the list: how far its circle's centre sits from its first line's, the press's height, and its words' first margin. */
async function lines(steps: Locator): Promise<Line[]> {
  await expect(steps.locator(":scope > li").first()).toBeVisible({ timeout: 30_000 });
  return await steps.evaluate((ol) =>
    [...ol.querySelectorAll(":scope > li")].map((li) => {
      const press = li.querySelector('[role="checkbox"]');
      const circle = (press ?? li).querySelector("span[aria-hidden]")!;
      // The first line of words beside the circle: the first text outside it.
      const walk = document.createTreeWalker(li, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => (circle.contains(n) || n.parentElement!.closest(".sr-only") || !n.textContent!.trim() ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_ACCEPT),
      });
      const text = walk.nextNode()!;
      const range = document.createRange();
      range.setStart(text, text.textContent!.search(/\S/));
      range.setEnd(text, text.textContent!.search(/\S/) + 1);
      const line = range.getClientRects()[0];
      const c = circle.getBoundingClientRect();
      const first = li.querySelector(".prose-doc > :first-child");
      return {
        step: (text.textContent ?? "").trim().slice(0, 24),
        off: Math.round((c.top + c.height / 2 - (line.top + line.height / 2)) * 10) / 10,
        press: press ? Math.round(press.getBoundingClientRect().height) : 0,
        margin: first ? getComputedStyle(first).marginTop : null,
      };
    }),
  );
}

function expectLevel(read: Line[], width: number, where: string) {
  expect(read.length, `the steps drawn ${where}`).toBeGreaterThan(1);
  const wrong = read.flatMap((l) => [
    ...(Math.abs(l.off) > 1 ? [`step "${l.step}": circle ${l.off}px off its first line`] : []),
    ...(l.press !== (width >= 1024 ? 24 : 44) ? [`step "${l.step}": the press is ${l.press}px`] : []),
    ...(l.margin !== null && l.margin !== "0px" ? [`step "${l.step}": its first paragraph's top margin is ${l.margin}`] : []),
  ]);
  expect(wrong, `${where} at ${width}px`).toEqual([]);
}

async function askRef(page: Page): Promise<string> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; name: string }[] };
  const product = products.find((p) => p.name === "Ask lines")!;
  expect(product, "the seed's Ask lines product").toBeTruthy();
  const { todos } = (await (await page.request.get(`/api/products/${product.id}/todos`)).json()) as { todos: { ref: string; title: string }[] };
  return todos.find((t) => t.title === ASK_LINES_TITLE)!.ref;
}

for (const [width, height] of [[1280, 900], [390, 844]] as const) {
  test(`An Ask's circles sit on their first lines at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const ref = await askRef(page);

    // The todo's own page.
    await page.goto(`/todos/${encodeURIComponent(ref)}`);
    const own = page.locator("ol", { has: page.getByRole("checkbox", { name: "Step 2 done" }) }).first();
    expectLevel(await lines(own), width, "on the todo's page");
    await page.screenshot({ path: `test-results/ask-circle-line-todo-${width}.png` });

    // The Inbox pane.
    await page.goto("/inbox");
    await page.getByRole("link", { name: new RegExp(ASK_LINES_TITLE) }).first().click();
    // At desk the item opens in a pane beside the list; on a phone it takes the screen.
    const pane = width >= 1024 ? page.getByRole("complementary", { name: new RegExp(ASK_LINES_TITLE) }) : page.locator("body");
    expectLevel(await lines(pane.locator("ol", { has: page.getByRole("checkbox", { name: "Step 2 done" }) }).first()), width, "in the Inbox pane");
    await page.screenshot({ path: `test-results/ask-circle-line-inbox-${width}.png` });

    // A click op's Do it myself.
    await page.goto("/inbox");
    await page.getByRole("link", { name: new RegExp(CLICK_OP_TITLE) }).first().click();
    const op = width >= 1024 ? page.getByRole("complementary", { name: new RegExp(CLICK_OP_TITLE) }) : page.locator("body");
    await op.getByRole("button", { name: "Do it myself" }).click();
    expectLevel(await lines(op.locator("ol", { has: page.getByRole("checkbox", { name: "Step 1 done" }) }).first()), width, "in a click op's Do it myself");
    await page.screenshot({ path: `test-results/ask-circle-line-click-op-${width}.png` });
  });
}
