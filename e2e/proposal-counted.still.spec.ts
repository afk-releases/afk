/**
 * The still of AFK-11795: an architecture proposal's pane after an Accept
 * that afk counts while the change waits for more approvals. The note reads
 * muted as a status above the foot, never in destructive red as an alert.
 *
 * This board is a Mac's, whose one person holds every group, so no Accept
 * here waits on a second approver: the proposal's reads and the Accept's 202
 * are answered here, in the shapes their routes answer.
 */
import { expect, test, type Page } from "@playwright/test";
import type { LeanInboxItem, Proposal, ProposalArchitecture } from "../src/lib/domain/activity";

// Their handlers fetch, so they come off before the page closes (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const PROPOSAL = "e2e0proposal11795";

type Product = { id: string; name: string };

/** The board's first product, which the proposal is read at. */
async function firstProduct(page: Page): Promise<Product> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: Product[] };
  expect(products.length, "a product on the board").toBeGreaterThan(0);
  return products[0];
}

function proposalOf(product: Product): Proposal {
  return {
    id: PROPOSAL,
    productId: product.id,
    title: "Split the menus out of the Order API",
    line: "A menu service of its own, so a menu change ships without the till.",
    points: ["Menus and prices in one place", "One more service to run"],
    designId: null,
    version: 1,
    versions: [{ version: 1, changed: [], at: ago(30), answer: null, note: null, answeredAt: null, answeredBy: null }],
    messages: [],
    state: "open",
    placePosition: null,
    epicId: null,
    slideId: null,
    architectureTrustTodoId: "e2e0trust11795",
    fromJob: "architect",
    figures: null,
    createdAt: ago(30),
    updatedAt: ago(30),
    settledAt: null,
    settledBy: null,
    settledNote: null,
  };
}

const before = ["C4Container", '  Person(staff, "Staff", "Takes orders at the till")', '  Container(api, "Order API", "Node 24", "Takes and prices orders")', '  Rel(staff, api, "Takes orders on")'].join("\n");
const architecture: ProposalArchitecture = {
  trust: { ref: "FIX-9", title: "Add a menu service" },
  state: "pending",
  views: {
    before,
    after: before.replace('  Rel(staff', '  Container(menu, "Menu service", "Go 1.25", "Serves menus and prices")\n  Rel(api, menu, "Prices orders with")\n  Rel(staff'),
  },
};

function item(product: Product): LeanInboxItem {
  const p = proposalOf(product);
  return {
    key: `proposal:${PROPOSAL}`,
    kind: "proposal",
    ref: null,
    title: p.title,
    product: { id: product.id, name: product.name },
    client: null,
    from: { lead: `${product.name} architect`, trail: null },
    subject: p.title,
    snippet: p.line,
    count: 1,
    at: ago(30),
    due: null,
    unblocks: [],
    behind: 0,
    // Read already, so opening it marks nothing on this board.
    unread: false,
    settled: null,
    tab: "you",
    place: "yours",
    why: "",
    proposal: { id: PROPOSAL, version: 1, versions: 1, designId: null, state: "open", fromJob: "architect" },
  };
}

async function counted(page: Page, product: Product) {
  await page.route(/\/api\/inbox(\?.*)?$/, (route) => route.fulfill({ json: { items: [item(product)] } }));
  await page.route(/\/api\/inbox\/(seen|opened)$/, (route) => route.fulfill({ json: {} }));
  await page.route(`**/api/products/${product.id}/proposals/${PROPOSAL}`, (route) =>
    route.fulfill({ json: { proposal: proposalOf(product), boards: {}, epic: null, architecture } }),
  );
  await page.route(`**/api/products/${product.id}/proposals/${PROPOSAL}/answer`, (route) =>
    route.fulfill({ status: 202, json: { ok: true, waiting: "1 of 2 approved · Sam Okafor", proposal: proposalOf(product) } }),
  );
}

test("an architecture proposal's counted Accept reads muted as a status, never as an alert", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const product = await firstProduct(page);
  await counted(page, product);
  await page.goto(`/inbox?item=${encodeURIComponent(`proposal:${PROPOSAL}`)}`);
  const pane = page.getByRole("complementary");
  await pane.getByRole("button", { name: "Accept" }).click();
  const note = pane.getByRole("status").filter({ hasText: "Your Accept is counted" });
  await expect(note).toHaveText("Your Accept is counted: 1 of 2 approved · Sam Okafor. The architecture change needs more approvals before either goes ahead.", { timeout: 30_000 });
  await expect(note).toHaveClass(/text-muted-foreground/);
  await expect(pane.getByRole("alert")).toHaveCount(0);
  await note.scrollIntoViewIfNeeded();
  await testInfo.attach("still", { body: await page.screenshot(), contentType: "image/png" });
});
