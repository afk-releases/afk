/**
 * The still of AFK-3935: an approval refused where nobody is in its group
 * says who can fill it. First, a Security standard amendment in the Inbox
 * after an Admin presses Accept: its refusal line says they can make a Policy
 * approver on People, with the link. Second, a stored delivery card after a
 * Member presses Accept: its refused line names the Admins who can.
 *
 * This board is a Mac's, whose one person holds every group, so no press here
 * is refused: the reads and each press's 403 are answered here, the words
 * written by `emptyGroupRefusal`, the function the refusal itself is worded
 * by. The two are shot one beside the other, as one still.
 */
import { expect, test, type Page } from "@playwright/test";
import type { AmendmentDetail, LeanInboxItem } from "../src/lib/domain/activity";
import type { StoredCard } from "../src/lib/domain/cards";
import { emptyGroupRefusal } from "../src/lib/refusal-words";

/** The slot a delivery's card parks under, as `transcript.ts` names it: written out rather than importing that module and all it pulls in; its type holds the two equal. */
const DELIVERY_TOOL: typeof import("../src/lib/transcript").DELIVERY_TOOL = "mcp__harness__delivery";

// Their handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const AMENDMENT = "e2e0amend3935";
const SESSION = "e2e0session3935";
const QUESTION = "e2e0question3935";
const ADMINS = ["Sam Okafor"];

type Product = { id: string; name: string; slug: string };

/** The board's first product, which the press's sight is read at. */
async function firstProduct(page: Page): Promise<Product> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: Product[] };
  expect(products.length, "a product on the board").toBeGreaterThan(0);
  return products[0];
}

function base(product: Product, over: Partial<LeanInboxItem>): LeanInboxItem {
  return {
    key: "",
    kind: "question",
    ref: null,
    title: "",
    product: { id: product.id, name: product.name },
    client: null,
    from: { lead: `${product.name} security lead`, trail: null },
    subject: "",
    snippet: "",
    count: 1,
    at: ago(12),
    due: null,
    unblocks: [],
    behind: 0,
    // Read already, so opening it marks nothing on this board.
    unread: false,
    settled: null,
    tab: "you",
    place: "yours",
    why: "",
    ...over,
  };
}

/* ---------- An amendment, refused for an Admin ---------- */

function amendmentItem(product: Product): LeanInboxItem {
  const title = "Secrets: a recording never shows a token";
  return {
    ...base(product, {
      key: `amendment:${AMENDMENT}`,
      kind: "amendment",
      ref: "FIX-21",
      title,
      subject: "Security standard amendment",
      snippet: title,
      why: `No Policy approver at ${product.name} · add one on People`,
    }),
    amendment: { id: AMENDMENT, document: "security_lead" },
  };
}

const detail: AmendmentDetail = {
  id: AMENDMENT,
  document: "security_lead",
  oldString: "## Secrets\n",
  newString: "## Secrets\n\n- A journey's recording never shows a token.\n",
  replaceAll: false,
  why: "A recording is a screenshot too, and a person reads it in the Inbox.",
  held: [],
};

async function amendment(page: Page, product: Product) {
  await page.route(/\/api\/inbox(\?.*)?$/, (route) => route.fulfill({ json: { items: [amendmentItem(product)] } }));
  await page.route(/\/api\/inbox\/(seen|opened)$/, (route) => route.fulfill({ json: {} }));
  await page.route(`**/api/products/${product.id}/amendments/${AMENDMENT}`, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: detail })
      : route.fulfill({
          status: 403,
          json: {
            error: emptyGroupRefusal({ label: "Policy approver", where: product.name, readerIsAdmin: true, admins: [] }),
            people: `/p/${product.slug}/settings#people`,
          },
        }),
  );
}

/* ---------- A stored delivery card, refused for a Member ---------- */

const cardOf = (product: Product): StoredCard => ({
  id: QUESTION,
  question: "Deliver 4c1e9a2 to prd",
  header: null,
  multiSelect: false,
  options: [{ label: "Accept" }, { label: "Decline" }],
  forwardedBy: null,
  why: null,
  canvasUrl: null,
  design: null,
  hasImage: false,
  hand: null,
  card: { tool: DELIVERY_TOOL, proposal: { kind: "delivery", product: product.name, target: "prd", version: "4c1e9a2", changeSet: "", what: "to prd" } },
});

function cardItem(product: Product): LeanInboxItem {
  const card = cardOf(product);
  return base(product, {
    key: `questions:${SESSION}`,
    title: card.question,
    from: { lead: `${product.name} ops manager`, trail: null },
    subject: card.question,
    snippet: card.question,
    why: `No Production approver at ${product.name} · add one on People`,
    question: { ...card, sessionId: SESSION, sessionHref: null, todoId: null },
    session: { id: SESSION, title: `${product.name} ops manager`, href: null },
  });
}

async function delivery(page: Page, product: Product) {
  await page.route(/\/api\/inbox(\?.*)?$/, (route) => route.fulfill({ json: { items: [cardItem(product)] } }));
  await page.route(/\/api\/inbox\/(seen|opened)$/, (route) => route.fulfill({ json: {} }));
  await page.route(`**/api/sessions/${SESSION}/stored-questions`, (route) => route.fulfill({ json: { questions: [cardOf(product)], queued: null } }));
  const text = "The Ops policy reserves prd to its Production approvers, so the delivery waits on this card.";
  const events = [{ seq: 1, sessionId: SESSION, type: "sdk", createdAt: ago(12), payload: { type: "assistant", message: { content: [{ type: "text", text }] } } }];
  await page.route(`**/api/sessions/${SESSION}/stream**`, (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      body: `id: ${events.length}\nevent: state\ndata: ${JSON.stringify({ kind: "delta", seq: events.length, events })}\n\n`,
    }),
  );
  await page.route(/\/api\/gates\?/, (route) =>
    route.fulfill({ json: { group: "production", needed: 1, approvals: [], approvers: [], hub: true, scope: product.name, you: { id: "e2e0tom", name: "Tom Reed", as: null, approved: false } } }),
  );
  await page.route(`**/api/questions/${QUESTION}/answer`, (route) =>
    route.fulfill({ status: 403, json: { error: emptyGroupRefusal({ label: "Production approver", where: product.name, readerIsAdmin: false, admins: ADMINS }) } }),
  );
}

test("an approval refused for an empty group says who can fill it, for an Admin and for a Member", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const product = await firstProduct(page);

  await amendment(page, product);
  await page.goto(`/inbox?item=${encodeURIComponent(`amendment:${AMENDMENT}`)}`);
  const pane = page.getByRole("complementary");
  await pane.getByRole("button", { name: "Accept" }).click();
  await expect(pane.getByText(`Nobody is a Policy approver at ${product.name} yet`)).toBeVisible({ timeout: 30_000 });
  await expect(pane.getByRole("link", { name: "Open People" })).toHaveAttribute("href", `/p/${product.slug}/settings#people`);
  const adminShot = await page.screenshot();
  await page.unrouteAll({ behavior: "ignoreErrors" });

  await delivery(page, product);
  await page.goto(`/inbox?item=${encodeURIComponent(`questions:${SESSION}`)}`);
  // A delivery's card answers Yes or No.
  await page.getByRole("complementary").getByRole("button", { name: "Yes" }).click();
  await expect(page.getByText(/Sam Okafor, an Admin of .*, can make someone one on People/).first()).toBeVisible({ timeout: 30_000 });
  const memberShot = await page.screenshot();

  // Both frames, one beside the other, as the still.
  await page.setViewportSize({ width: 2880, height: 900 });
  await page.setContent(
    `<body style="margin:0;display:flex;background:#888">${[adminShot, memberShot].map((s) => `<img style="width:1440px" src="data:image/png;base64,${s.toString("base64")}">`).join("")}</body>`,
  );
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await testInfo.attach("still", { body: await page.screenshot(), contentType: "image/png" });
});
