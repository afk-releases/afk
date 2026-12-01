/**
 * The still of AFK-6850: Install now's pop-out on a hub whose prepared
 * release waits on staging, in three states: only the stg-hub step unmet,
 * the step and an overridable gate unmet, and the step met, as Deployments'
 * hub place draws it beside "a Production approver's Install now" (AFK-5520). A copy names no release
 * target, starts no role wake and signs its driver in as no Production
 * approver, nor as an Admin at All clients, whose status bar holds the
 * version's pop-out, so the chrome's, Deployments' and `/api/release`'s
 * answers are rewritten here to each state.
 */
import { expect, test, type Page } from "@playwright/test";
import type { InstallWaits, ReleaseGate } from "../src/lib/domain/releases";

test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const RUNNING = "c964c59";
const SHA = "08bef91" + "a".repeat(33);
const DEPLOY = "d24c01f" + "b".repeat(33);
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const summary = () => ({
  running: RUNNING,
  main: SHA.slice(0, 7),
  checkedAt: ago(1),
  checkError: null,
  phase: "available",
  commits: [{ sha: SHA.slice(0, 7), subject: "A check's output says what its pod does until it prints (AFK-5810)" }],
  install: null,
  failure: null,
  backOff: null,
});

const hub = () => ({
  waiting: [],
  proof: null,
  target: "afk/hub",
  latest: { id: "b34e", sha: SHA, state: "built", createdAt: ago(80), endedAt: ago(60), output: null },
  built: { id: "b34e", sha: SHA, createdAt: ago(80), chart: "0.1.40" },
  building: null,
  prepared: { buildId: "b34e", sha: SHA, deployCommit: DEPLOY, deliveryId: "580f1c35", state: "evaluated", changeText: "~ release afk-hub: image afk/hub:08bef91", judgement: null, output: null, stale: false },
  step: null,
  error: null,
  pressed: null,
});

const step: ReleaseGate = { key: "step", label: "hasn't passed stg-hub", detail: "hasn't passed stg-hub: hub delivers hub only what reached stg-hub first", mark: "not-yet" };
const replay: ReleaseGate = { key: "journeys-replayed", label: "journeys replayed: 1 of 1 failed", detail: "journeys replayed: AFK-3530 failed at step 3 against 08bef91", mark: "not-yet", overridable: true };

function waits(gates: ReleaseGate[], at: "woken" | "evaluating" | null): InstallWaits {
  return {
    waits: gates.map((g) => g.detail ?? g.label),
    waitGates: gates,
    overrideOn: { productId: "afk-id", deliveryId: "580f1c35" },
    ...(at ? { staging: { target: "stg-hub", commit: DEPLOY, at } } : {}),
  };
}

/** The hub's place on Deployments, its next move held on the step, with afk's own Install now among its gates. */
function deployments(productId: string, productName: string, held: boolean) {
  const place = (key: string, rung: string, over: Record<string, unknown> = {}) => ({
    key,
    target: key,
    name: key,
    version: "66bdf4b".padEnd(40, "0"),
    commit: true,
    repo: "afk-deploy",
    since: ago(600),
    tone: "current",
    line: "Up to date",
    more: null,
    next: null,
    quiet: "nothing new",
    serves: true,
    rung,
    ...over,
  });
  return {
    productId,
    productName,
    landed: [],
    groups: [
      {
        name: "hub",
        counts: "1 waiting on staging, 1 up to date",
        rungs: [
          { rung: "staging", boxes: [{ installation: "Staging", places: [place("stg-hub", "staging")] }] },
          {
            rung: "production",
            boxes: [
              {
                installation: "The hub",
                places: [
                  place("hub", "production", {
                    tone: "moving",
                    line: held ? "d24c01f waits on stg-hub" : "d24c01f waits on a Production approver's Install now",
                    quiet: null,
                    next: {
                      version: DEPLOY,
                      commit: true,
                      deliveryId: null,
                      gates: [...(held ? [step] : []), { key: "install", label: "a Production approver's Install now", mark: "not-yet", install: true }],
                    },
                  }),
                ],
              },
            ],
          },
        ],
        outside: [],
      },
    ],
    unplaced: [],
    history: [],
  };
}

async function board(page: Page, state: () => InstallWaits): Promise<string> {
  const { products } = (await (await page.request.get("/api/products")).json()) as { products: { id: string; slug: string; name: string }[] };
  const product = products.find((p) => p.slug === "afk") ?? products[0];
  await page.route(/\/api\/products\/[^/]+\/deployments(\?.*)?$/, (route) =>
    route.fulfill({ json: deployments(product.id, product.name, !!state().waitGates?.some((g) => g.key === "step")) }),
  );
  await page.route(/\/api\/status(\?.*)?$/, async (route) => {
    // Asked afresh, never as a 304 the browser would answer from its own unrewritten copy.
    const { "if-none-match": _etag, "if-modified-since": _since, ...headers } = route.request().headers();
    const res = await route.fetch({ headers });
    const json = await res.json().catch(() => ({}));
    return route.fulfill({ status: 200, json: { ...json, release: summary() } });
  });
  await page.route(/\/api\/release$/, (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: { release: { ...summary(), hub: hub() }, gate: null, evidence: null, ...state() } }) : route.fallback(),
  );
  return product.slug;
}

async function popOut(page: Page, slug: string) {
  await page.goto(`/p/${slug}/deployments`);
  await page.getByRole("button", { name: /^hub\s/ }).first().click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText("a Production approver's Install now", { exact: true })).toBeVisible({ timeout: 30_000 });
  // The sheet has slid in before its still is taken.
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
  return sheet;
}

test("Install now says what staging waits on in its own place, and comes back once the step is met", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  let state = () => waits([step], "woken");
  const slug = await board(page, () => state());

  let pop = await popOut(page, slug);
  await expect(pop.getByText("Staging takes this release first: the ops manager delivers stg-hub at d24c01f, and Install now comes back once stg-hub has it. The ops manager has been woken to deliver it.")).toBeVisible();
  await expect(pop.getByRole("button", { name: "Install now" })).toHaveCount(0);
  await expect(pop.getByRole("button", { name: "Override" })).toHaveCount(0);
  await expect(pop.getByText(/may override/)).toHaveCount(0);
  await testInfo.attach("install-staging-step-only", { body: await page.screenshot(), contentType: "image/png" });

  state = () => waits([step, replay], "evaluating");
  pop = await popOut(page, slug);
  await expect(pop.getByText(/The ops manager is evaluating that delivery\./)).toBeVisible();
  await expect(pop.getByText("Install now waits on these gates. A Production approver may override one on its line.")).toBeVisible();
  await expect(pop.getByRole("button", { name: "Override" })).toHaveCount(1);
  await expect(pop.getByRole("button", { name: "Install now" })).toHaveCount(0);
  await testInfo.attach("install-staging-step-and-replay", { body: await page.screenshot(), contentType: "image/png" });

  state = () => waits([], null);
  pop = await popOut(page, slug);
  await expect(pop.getByRole("button", { name: "Install now" })).toBeVisible();
  await expect(pop.getByText(/Staging takes this release first/)).toHaveCount(0);
  await testInfo.attach("install-staging-step-met", { body: await page.screenshot(), contentType: "image/png" });
});
