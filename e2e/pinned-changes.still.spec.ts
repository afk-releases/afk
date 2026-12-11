/**
 * The still of AFK-7276: a Terraform target's saved plan held to the list of
 * changes pinned in its root. Where the plan matches, the delivery's stored
 * card in the Inbox says so; where it doesn't, nothing is saved or applied,
 * and Releases gives the move a gate saying why, its differing lines beneath
 * in the move's sheet.
 *
 * This board has no Terraform target and runs no Job, so the reads are
 * answered here: the Inbox with one stored delivery card from the ops
 * manager's session (its stream and stored cards too), and Releases with a
 * version whose delivery to `hub-bootstrap` failed on its pinned list.
 */
import { expect, test, type Page } from "@playwright/test";
import type { LeanInboxItem, LeanInboxPayload } from "../src/lib/domain/activity";
import type { StoredCard } from "../src/lib/domain/cards";
import type { ReleaseGate, ReleaseMoveSheet, ReleasesPayload, VersionRow, VersionRung, VersionsPayload } from "../src/lib/domain/releases";
import type { DeliveryApproval } from "../src/lib/session-channels";

/** The slot a delivery's card parks under, as `transcript.ts` names it: written out rather than importing that module and all it pulls in; its type holds the two equal. */
const DELIVERY_TOOL: typeof import("../src/lib/transcript").DELIVERY_TOOL = "mcp__harness__delivery";

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

const PINNED = "0123456" + "ab".repeat(16) + "c";
const BEFORE = "9b02c47" + "1".repeat(33);
const SESSION = "e2e0pinned01";
const QUESTION = "e2e0pinnedq01";
const FILE = "terraform/bootstrap/expected-changes";

// Its handlers come off before the page closes, as a fetching one must (AFK-4988).
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

/* ---------- The Inbox: a delivery card whose plan matched its pinned list ---------- */

const where = "terraform/bootstrap (afk-hub)";
const approval: DeliveryApproval = {
  kind: "delivery",
  product: "afk",
  target: "hub-bootstrap",
  version: PINNED,
  changeSet: [
    `[terraform] azurerm_role_assignment.backup in ${where}: + create`,
    `[terraform] azurerm_storage_container.backups in ${where}: + create`,
    `[terraform] azurerm_key_vault_access_policy.backup in ${where}: exists → update`,
  ].join("\n"),
  what: "to hub-bootstrap",
  pinned: { file: FILE, lines: 3 },
};

const card: StoredCard = {
  id: QUESTION,
  question: `Deliver ${PINNED.slice(0, 7)} to hub-bootstrap on afk`,
  header: null,
  multiSelect: false,
  options: [{ label: "Accept" }, { label: "Decline" }],
  forwardedBy: null,
  why: null,
  canvasUrl: null,
  design: null,
  hasImage: false,
  hand: null,
  card: { tool: DELIVERY_TOOL, proposal: { ...approval } },
};

function inboxItem(product: { id: string; name: string }): LeanInboxItem {
  return {
    key: `questions:${SESSION}`,
    kind: "question",
    ref: null,
    title: card.question,
    product,
    client: null,
    from: { lead: "afk ops manager", trail: null },
    subject: card.question,
    snippet: card.question,
    count: 1,
    at: ago(0.2),
    due: null,
    unblocks: [],
    behind: 0,
    // Read already, so opening it marks nothing on this board.
    unread: false,
    settled: null,
    tab: "you",
    place: "yours",
    why: "Waiting on you · the Ops policy reserves hub-bootstrap to you",
    question: { ...card, sessionId: SESSION, sessionHref: null, todoId: null },
    session: { id: SESSION, title: "afk ops manager", href: null },
  };
}

/** What the ops manager's session said before it stored the card, as its stream carries it. */
function said() {
  const at = ago(0.2);
  const text = `Evaluated ${PINNED.slice(0, 7)} for hub-bootstrap: the saved plan matches ${FILE}. The Ops policy reserves this target, so it waits on your card.`;
  return [{ seq: 1, sessionId: SESSION, type: "sdk", createdAt: at, payload: { type: "assistant", message: { content: [{ type: "text", text }] } } }];
}

async function inbox(page: Page, product: { id: string; name: string }) {
  await page.route(/\/api\/inbox(\?.*)?$/, (route) => route.fulfill({ json: { items: [inboxItem(product)] } satisfies LeanInboxPayload }));
  // Nothing on this board stands for the item, so seeing it records nothing.
  await page.route(/\/api\/inbox\/(seen|opened)$/, (route) => route.fulfill({ json: {} }));
  await page.route(`**/api/sessions/${SESSION}/stored-questions`, (route) => route.fulfill({ json: { questions: [card], queued: null } }));
  const events = said();
  await page.route(`**/api/sessions/${SESSION}/stream**`, (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      body: `id: ${events.length}\nevent: state\ndata: ${JSON.stringify({ kind: "delta", seq: events.length, events })}\n\n`,
    }),
  );
}

/* ---------- Releases: the mismatch on the move to hub-bootstrap ---------- */

const rung = (state: VersionRung["state"], at: number | null = null, line: string | null = null): VersionRung => ({ state, at: at === null ? null : ago(at), until: null, line });

const versions: VersionRow[] = [
  {
    key: `afk@${PINNED}`,
    repo: "afk",
    sha: PINNED,
    at: ago(1.5),
    carries: 2,
    rungs: { built: rung("done", 1.4), staging: rung("absent"), production: rung("refused", 0.6, "its delivery failed"), released: rung("absent") },
    stands: "Refused for production: its delivery failed",
    tone: "refused",
  },
  {
    key: `afk@${BEFORE}`,
    repo: "afk",
    sha: BEFORE,
    at: ago(30),
    carries: 4,
    rungs: { built: rung("done", 30), staging: rung("absent"), production: rung("done", 28), released: rung("absent") },
    stands: "In production",
    tone: "settled",
  },
];

/** The gate `failedGate` makes of a delivery whose plan didn't match its pinned list, as the grid's move has it. */
const failed: ReleaseGate = {
  key: "failed",
  label: "0123456 didn't match its pinned changes: nothing applied",
  detail: "The delivery of 0123456 failed: the plan at 0123456 doesn't match the 3 changes pinned in expected-changes, so nothing was saved or applied:",
  mark: "not-yet",
  lines: ["+ create azurerm_role_assignment.new (in the plan, not in expected-changes)"],
};
const built: ReleaseGate = { key: "built", label: "built", mark: "met" };

function places(productId: string): ReleasesPayload {
  return {
    productId,
    productName: "afk",
    source: "chains",
    placed: true,
    groups: [
      {
        key: "hub-bootstrap",
        heading: "hub-bootstrap",
        places: [
          { key: "workshop", label: "Workshop", line: "", health: null, url: null },
          { key: "hub-bootstrap", label: "hub-bootstrap", line: "", health: null, url: null },
        ],
        rows: [
          {
            key: "hub-bootstrap",
            name: "hub-bootstrap",
            line: null,
            repo: "afk",
            chain: null,
            takes: ["afk"],
            places: [
              { name: "Workshop", target: null, carries: { by: "commit", repo: "afk" } },
              { name: "hub-bootstrap", target: "hub-bootstrap", carries: { by: "target", target: "hub-bootstrap" } },
            ],
            cells: [
              { version: PINNED, commit: true, at: null, line: null, empty: null, building: null },
              { version: BEFORE, commit: true, at: ago(28), line: null, empty: null, building: null },
            ],
            moves: [{ version: PINNED, commit: true, gates: [built, failed], quiet: null, reason: null, deliveryId: null }],
            waitsOnYou: false,
            onTheWay: false,
          },
        ],
      },
    ],
    environmentError: null,
    serves: [],
  };
}

/** The move's sheet, as `readMove` hands its gates on: each with its reading and its lines. */
function sheet(): ReleaseMoveSheet {
  return {
    row: "hub-bootstrap",
    index: 0,
    name: "hub-bootstrap",
    from: "Workshop",
    to: "hub-bootstrap",
    version: PINNED,
    here: BEFORE,
    line: `2 commits since ${BEFORE.slice(0, 7)}, which hub-bootstrap runs now.`,
    gates: [
      { ...built, reading: "built", lines: [], overridable: false, override: null },
      { ...failed, reading: failed.detail!, lines: failed.lines!, overridable: false, override: null },
    ],
    recordedAt: null,
    deliveryId: null,
    waiting: [],
    links: [],
    carries: {
      line: `2 commits since ${BEFORE.slice(0, 7)}: 2 verified at their Do`,
      range: { label: "range reviewed", met: true },
      ok: true,
      commits: [
        { sha: PINNED, subject: "A Terraform target holds its saved plan to a pinned list", at: ago(1.5), how: "do" },
        { sha: "4d7a1e2" + "3".repeat(33), subject: "The backup job gets its own role", at: ago(3), how: "do" },
      ],
      reviewing: false,
      askable: false,
    },
    carriesWhy: null,
    rollbacks: [],
  };
}

async function releases(page: Page, productId: string) {
  await page.route(/\/api\/products\/[^/]+\/releases(\?.*)?$/, async (route) => {
    const q = new URL(route.request().url()).searchParams;
    if (q.get("todos")) return route.fulfill({ json: { view: "todos", key: q.get("todos"), train: false, todos: [] } });
    if (q.get("versions")) return route.fulfill({ json: { view: "versions", productId, productName: "afk", placed: true, groups: [{ name: "afk", train: false, versions }] } satisfies VersionsPayload });
    return route.fulfill({ json: places(productId) });
  });
  await page.route(/\/api\/products\/[^/]+\/releases\/move(\?.*)?$/, (route) => route.fulfill({ json: sheet() }));
}

test("A Terraform target's saved plan held to its pinned list: the match's card and the mismatch on Releases", async ({ page }, testInfo) => {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string }[] };
  const product = products[0];
  expect(product).toBeTruthy();
  await page.setViewportSize({ width: 1440, height: 900 });

  await inbox(page, { id: product.id, name: "afk" });
  await page.goto(`/inbox?item=${encodeURIComponent(`questions:${SESSION}`)}`);
  await expect(page.getByText(`The plan matches the 3 changes pinned in ${FILE}, and Yes applies that plan alone.`)).toBeVisible({ timeout: 30_000 });
  await testInfo.attach("pinned-match-card", { body: await page.screenshot(), contentType: "image/png" });
  // The same pane on a phone (1.2.7).
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/inbox?item=${encodeURIComponent(`questions:${SESSION}`)}`);
  await expect(page.getByText(`The plan matches the 3 changes pinned in ${FILE}, and Yes applies that plan alone.`)).toBeVisible({ timeout: 30_000 });
  await page.getByText(`The plan matches the 3 changes pinned in ${FILE}, and Yes applies that plan alone.`).scrollIntoViewIfNeeded();
  await testInfo.attach("pinned-match-card-phone", { body: await page.screenshot(), contentType: "image/png" });
  await page.setViewportSize({ width: 1440, height: 900 });

  await releases(page, product.id);
  await page.goto(`/p/${product.slug}/releases?v=${PINNED}`);
  const panel = page.getByRole("region", { name: "Gates for production" });
  await expect(panel.getByText(failed.label)).toBeVisible({ timeout: 30_000 });
  await panel.getByRole("button", { name: /Each gate, what it carries and what waits on it/ }).click();
  const moveSheet = page.getByRole("dialog");
  await expect(moveSheet.getByText(failed.label)).toBeVisible({ timeout: 30_000 });
  await moveSheet.getByRole("button", { name: "1 more" }).click();
  await expect(moveSheet.getByText(failed.lines![0])).toBeVisible();
  await testInfo.attach("pinned-mismatch-releases", { body: await page.screenshot(), contentType: "image/png" });

  // The same release on a phone, open in place with its gate (1.2.7).
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/p/${product.slug}/releases?v=${PINNED}`);
  const phoneGates = page.getByRole("region", { name: "Gates for production" });
  await expect(phoneGates.getByText(failed.label)).toBeVisible({ timeout: 30_000 });
  await phoneGates.scrollIntoViewIfNeeded();
  await testInfo.attach("pinned-mismatch-releases-phone", { body: await page.screenshot(), contentType: "image/png" });
});
