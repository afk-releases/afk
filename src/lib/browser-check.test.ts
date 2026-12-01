import { describe, expect, it } from "vitest";
import type { RoleJob } from "./domain/jobs";
import type { Product } from "./domain/products";
import { checkBrowser, MIN_VIEWS, pastTarget, type BrowserCheckWorld } from "./browser-check";
import { BROWSER_TARGET, parseBrowserTarget, parseTargetsLine, readBrowserTarget, unreadTargetParts } from "./quality-targets";
import { openStore } from "./store";
import { TEST_DB } from "./store/test-store";

/**
 * Q5's browser reading (AFK-2873): an install whose people's page breaks pass
 * the browser target against people's page views raises a row, tells the ops
 * manager once, and clears when the share falls back. Read against stand-in
 * rows of people's errors (`browser_errors`) and views (`ui_usage`), each test
 * on builds and a window of its own, so the shared store's rows are its own.
 */

const store = openStore(TEST_DB);
const H = 3_600_000;

/** A window of its own for each test: a day in the past nothing else writes to. */
function clock(day: string) {
  const t0 = Date.parse(`${day}T00:00:00.000Z`);
  return (hours: number) => new Date(t0 + hours * H).toISOString();
}

async function views(n: number, at: string) {
  for (let i = 0; i < n; i++) await store.recordUsage({ kind: "view", route: "/todos", action: null, viewport: "desktop", at });
}

async function breaks(build: string, n: number, kind: "page" | "app" | "window" = "page", automated = false) {
  for (let i = 0; i < n; i++) {
    await store.recordBrowserError({
      kind, name: "TypeError", message: "x is undefined", stack: "TypeError: x is undefined\n    at Page (/_next/a.js:1:1)", digest: null,
      route: "/todos", build, serverBuild: build, viewport: "desktop", hidden: false, automated,
    });
  }
}

/** A world over the store, with installs, the running version and the tell scripted. */
function world(installs: { version: string; started: string }[], running: string, rolesOn: RoleJob[] = ["ops_manager", "tech_lead"]) {
  const told: { role: RoleJob; installs: string[] }[] = [];
  const t: { running: string; installs: typeof installs; told: typeof told; startFails: boolean; w: BrowserCheckWorld } = {
    running,
    installs,
    told,
    startFails: false,
    w: {
      version: () => t.running,
      routeInstalls: async () => t.installs.map((i) => ({ ...i, first: i.started, last: i.started })),
      peoplePageBreaks: store.peoplePageBreaks,
      pageViews: store.pageViews,
      openBrowserFlags: async () => (await store.openBrowserFlags()).filter((f) => t.installs.some((i) => i.version === f.version)),
      noteBrowserFlag: store.noteBrowserFlag,
      clearBrowserFlags: store.clearBrowserFlags,
      claimBrowserFlags: store.claimBrowserFlags,
      unclaimBrowserFlags: store.unclaimBrowserFlags,
      pruneBrowserFlags: async () => {},
      afkProduct: async () => ({ id: "afk-product", rolesOn }) as unknown as Product,
      browserTarget: async () => BROWSER_TARGET,
      tell: async (_productId, role, say, untell) => {
        const said = await say();
        if (!said) return "dropped";
        if (t.startFails) {
          await untell();
          return "woke";
        }
        const { installs } = said.event.payload as { installs: { version: string }[] };
        told.push({ role, installs: installs.map((i) => i.version) });
        return "told";
      },
    },
  };
  return t;
}

describe("Q5's browser reading", () => {
  it("passes the target only on more breaks than its share of views", () => {
    expect(pastTarget({ breaks: 0, views: 0, target: 0.001 })).toBe(false);
    expect(pastTarget({ breaks: 1, views: 1000, target: 0.001 })).toBe(false);
    expect(pastTarget({ breaks: 1, views: 999, target: 0.001 })).toBe(true);
    expect(pastTarget({ breaks: 1, views: 0, target: 0.001 })).toBe(true);
  });

  it("judges the running install once it holds MIN_VIEWS, raises its row, tells the ops manager once, and clears it when the share falls back", async () => {
    const at = clock("2025-03-02");
    const t = world([{ version: "brw-run-a", started: at(0) }], "brw-run-a");
    await breaks("brw-run-a", 2);
    // Software's throws and the window kind count for nothing.
    await breaks("brw-run-a", 5, "page", true);
    await breaks("brw-run-a", 5, "window");
    await views(MIN_VIEWS - 1, at(1));

    // Under MIN_VIEWS, the running install isn't judged, however it broke.
    expect(await checkBrowser(t.w, new Date(at(2)))).toEqual({ judged: 0, standing: 0, told: 0 });
    expect(await t.w.openBrowserFlags()).toEqual([]);

    await views(1, at(2));
    expect(await checkBrowser(t.w, new Date(at(3)))).toEqual({ judged: 1, standing: 1, told: 1 });
    expect(t.told).toEqual([{ role: "ops_manager", installs: ["brw-run-a"] }]);
    expect(await t.w.openBrowserFlags()).toEqual([
      expect.objectContaining({ version: "brw-run-a", breaks: 2, views: MIN_VIEWS, target: BROWSER_TARGET, since: at(3), wokenRole: "ops_manager" }),
    ]);

    // Standing, it is told once: the next check says nothing.
    expect(await checkBrowser(t.w, new Date(at(4)))).toEqual({ judged: 1, standing: 1, told: 0 });
    expect(t.told).toHaveLength(1);

    // The share falls under the target (2 in 2,000): cleared.
    await views(2000 - MIN_VIEWS, at(4));
    expect(await checkBrowser(t.w, new Date(at(5)))).toEqual({ judged: 1, standing: 0, told: 0 });
    expect(await t.w.openBrowserFlags()).toEqual([]);

    // Past it again under the same install: back on its old spell and stamp, told nobody.
    await breaks("brw-run-a", 1);
    expect(await checkBrowser(t.w, new Date(at(6)))).toEqual({ judged: 1, standing: 1, told: 0 });
    expect(await t.w.openBrowserFlags()).toEqual([expect.objectContaining({ version: "brw-run-a", breaks: 3, since: at(3), wokenRole: "ops_manager" })]);
    expect(t.told).toHaveLength(1);
  });

  it("judges the install before once the next starts, whatever its views, and clears any older install's row", async () => {
    const at = clock("2025-03-04");
    const t = world([{ version: "brw-old-a", started: at(0) }, { version: "brw-old-b", started: at(2) }], "brw-old-b");
    await breaks("brw-old-a", 1, "app");
    await views(20, at(1));
    // Views after b started count in b's window, not a's.
    await views(5, at(3));

    expect(await checkBrowser(t.w, new Date(at(4)))).toEqual({ judged: 1, standing: 1, told: 1 });
    expect(await t.w.openBrowserFlags()).toEqual([expect.objectContaining({ version: "brw-old-a", breaks: 1, views: 20 })]);
    expect(t.told).toEqual([{ role: "ops_manager", installs: ["brw-old-a"] }]);

    // Two installs on, a is no longer read, so its row clears.
    t.installs.push({ version: "brw-old-c", started: at(5) });
    t.running = "brw-old-c";
    expect(await checkBrowser(t.w, new Date(at(6)))).toEqual({ judged: 1, standing: 0, told: 0 });
    expect(await t.w.openBrowserFlags()).toEqual([]);
  });

  it("tells nobody where Q5's owner is off, and puts the claim back where the words never arrive", async () => {
    const at = clock("2025-03-06");
    const off = world([{ version: "brw-tell-a", started: at(0) }, { version: "brw-tell-b", started: at(1) }], "brw-tell-b", ["tech_lead"]);
    await breaks("brw-tell-a", 1);
    await views(10, at(0.5));
    expect(await checkBrowser(off.w, new Date(at(2)))).toEqual({ judged: 1, standing: 1, told: 0 });
    expect(await off.w.openBrowserFlags()).toEqual([expect.objectContaining({ version: "brw-tell-a", wokenAt: null })]);

    const t = world(off.installs, "brw-tell-b");
    t.startFails = true;
    expect(await checkBrowser(t.w, new Date(at(3)))).toEqual({ judged: 1, standing: 1, told: 0 });
    expect(await t.w.openBrowserFlags()).toEqual([expect.objectContaining({ version: "brw-tell-a", wokenAt: null })]);
    t.startFails = false;
    expect(await checkBrowser(t.w, new Date(at(4)))).toEqual({ judged: 1, standing: 1, told: 1 });
    expect(t.told).toEqual([{ role: "ops_manager", installs: ["brw-tell-a"] }]);
  });
});

describe("Q5's browser target on the register's targets: line", () => {
  const line = "targets: Q1 1 s p95; Q2 2 s p95; Q5 0.1% of a route's requests in a day; Q5 0.2% of an install's page views broken";

  it("reads the browser part apart from the route targets, and counts it read", () => {
    expect(parseBrowserTarget(line)).toBe(0.002);
    expect(parseTargetsLine(line)).toEqual(expect.objectContaining({ ok: true, targets: { Q1: 1000, Q2: 2000, Q5: 0.001 } }));
    expect(unreadTargetParts(line)).toEqual([]);
    expect(parseBrowserTarget("targets: Q1 1 s p95; Q2 2 s p95; Q5 0.1% of a route's requests in a day")).toBeNull();
  });

  it("reads 0.1% where no accepted register signs one", async () => {
    const meta = { id: "reg", acceptedAt: "2026-11-01T00:00:00.000Z" } as never;
    const signed = { signedDocFor: async () => meta, getDoc: async () => ({ content: line }) };
    expect(await readBrowserTarget("p", signed)).toEqual({ target: 0.002, signed: true });
    const unaccepted = { signedDocFor: async () => ({ id: "reg", acceptedAt: null }) as never, getDoc: async () => ({ content: line }) };
    expect(await readBrowserTarget("p", unaccepted)).toEqual({ target: BROWSER_TARGET, signed: false });
    expect(await readBrowserTarget("p", { signedDocFor: async () => null, getDoc: async () => null })).toEqual({ target: BROWSER_TARGET, signed: false });
  });
});
