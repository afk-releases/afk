import type { ClockSpec } from "./clock";
import type { BrowserFlag } from "./domain/delivery-chains";
import type { Product } from "./domain/products";
import { findingTell, READINGS, registerOwner, tellOnce, type FindingTell } from "./findings";
import { BROWSER_TARGET, readBrowserTarget } from "./quality-targets";
import { afkOf, DAY_MS, runningVersion } from "./route-timings";
import { browserWords } from "./wakes";

/**
 * Q5's browser reading (AFK-2873): the second production reading of Q5, beside
 * the route check's 5xx. Every five minutes on the leader, it reads how often
 * afk's error pages caught a page breaking in people's browsers, against
 * people's page views, install by install, keeps each install past the browser
 * target in `browser_flags` for Overview's *Worth a look*, and tells Q5's
 * owner, the ops manager, once per install (`READINGS.browser`).
 *
 * **An install's window is its whole life,** from its server's start to the
 * next install's, or now. `browser_errors` counts each fault for a build's
 * whole life, with no time per throw, and a trailing day would mix builds.
 * Breaks are people's `page` and `app` throws on its build; views are
 * people's page views in its window (`ui_usage`, which keeps no software's).
 * A page left open across an install keeps its build, so its breaks count
 * against the install that built it while its views count in the window it
 * was viewed in: the rare tab that does both reads a little either way.
 *
 * **When an install is judged** (AFK-2852's answer of 3 Nov 2026): the running
 * one once its window holds `MIN_VIEWS`, about a day's views on the board,
 * so one throw in its first few views raises nothing; and the install before
 * it once the running one has started, whatever its views, so a short install
 * that broke pages is still judged. Past the target, its row stands; back
 * under it, its row clears. A row of any older install clears, so *Worth a
 * look* shows only what the last two installs did.
 *
 * The target is the register's `Q5 <n>% of an install's page views broken`
 * part, 0.1% where it signs none (`readBrowserTarget`).
 */
export const CHECK_MS = 5 * 60_000;
/** Installs cleared this long ago are gone. */
export const KEEP_MS = 30 * DAY_MS;
/** People's views an install's window holds before the running install is judged: about a day's on the board (26 Oct to 2 Nov 2026). */
export const MIN_VIEWS = 300;

type Counts = Pick<BrowserFlag, "version" | "breaks" | "views" | "target">;

export interface BrowserCheckWorld {
  version: () => string;
  /** In the order their servers started: when, where kept, and the hour of each's first reading (`routeInstalls`). */
  routeInstalls: () => Promise<{ version: string; started?: string | null; first: string; last: string }[]>;
  peoplePageBreaks: (build: string) => Promise<number>;
  pageViews: (q: { from: string; to: string }) => Promise<number>;
  openBrowserFlags: () => Promise<BrowserFlag[]>;
  noteBrowserFlag: (f: Counts, at: string) => Promise<void>;
  clearBrowserFlags: (versions: string[], at: string) => Promise<void>;
  claimBrowserFlags: (versions: string[], role: string, at: string) => Promise<BrowserFlag[]>;
  unclaimBrowserFlags: (versions: string[], role: string, at: string) => Promise<void>;
  pruneBrowserFlags: (beforeIso: string) => Promise<void>;
  /** The product whose register it reads against: afk's own. */
  afkProduct: () => Promise<Product | null>;
  /** The browser target its accepted Quality register signs, else 0.1%. */
  browserTarget: (productId: string) => Promise<number>;
  /** Words to the owner through the one door, as every told-once reading's (`FindingTell`). */
  tell: FindingTell;
}

/** Whether an install's counts pass the target: more breaks than the target's share of its views. */
export const pastTarget = (c: Pick<Counts, "breaks" | "views" | "target">) => c.breaks > c.target * c.views;

export async function checkBrowser(world: BrowserCheckWorld, now: Date): Promise<{ judged: number; standing: number; told: number }> {
  const at = now.toISOString();
  const version = world.version();
  const installs = await world.routeInstalls();
  const mine = installs.findIndex((i) => i.version === version);
  const startOf = (i: { started?: string | null; first: string }) => i.started ?? i.first;
  const product = await world.afkProduct();
  const target = product ? await world.browserTarget(product.id) : BROWSER_TARGET;

  // The running install over its life so far, and the one before it over
  // its whole life, from its start to the running one's.
  const windows: { version: string; from: string; to: string; ended: boolean }[] = [];
  if (mine >= 0) {
    windows.push({ version, from: startOf(installs[mine]), to: at, ended: false });
    if (mine > 0) windows.push({ version: installs[mine - 1].version, from: startOf(installs[mine - 1]), to: startOf(installs[mine]), ended: true });
  }
  const judged: Counts[] = [];
  for (const w of windows) {
    const views = await world.pageViews({ from: w.from, to: w.to });
    if (!w.ended && views < MIN_VIEWS) continue;
    judged.push({ version: w.version, breaks: await world.peoplePageBreaks(w.version), views, target });
  }

  const past = judged.filter(pastTarget);
  const pastSet = new Set(past.map((c) => c.version));
  const open = await world.openBrowserFlags();
  // Cleared: an install judged back under the target, and any install
  // older than the two read here.
  const read = new Set(windows.map((w) => w.version));
  const judgedSet = new Set(judged.map((c) => c.version));
  await world.clearBrowserFlags(open.filter((f) => !pastSet.has(f.version) && (judgedSet.has(f.version) || !read.has(f.version))).map((f) => f.version), at);
  for (const c of past) await world.noteBrowserFlag(c, at);
  await world.pruneBrowserFlags(new Date(now.getTime() - KEEP_MS).toISOString());

  const role = product ? registerOwner(READINGS.browser.owner, product.rolesOn) : null;
  if (!product || !role) return { judged: judged.length, standing: past.length, told: 0 };
  const told = await tellOnce(world.tell, product.id, role, {
    reading: "browser",
    due: async () => (await world.openBrowserFlags()).filter((f) => f.wokenAt === null),
    claim: (due, r, at) => world.claimBrowserFlags(due.map((f) => f.version), r, at),
    unclaim: (claimed, r, at) => world.unclaimBrowserFlags(claimed.map((f) => f.version), r, at),
    words: (flags) => ({
      message: browserWords(flags),
      event: { type: "browser_breaks", payload: { installs: flags.map(({ version, breaks, views, target }) => ({ version, breaks, views, target })), label: READINGS.browser.label } },
    }),
  });
  return { judged: judged.length, standing: past.length, told };
}

async function platformWorld(): Promise<BrowserCheckWorld> {
  const db = { ...(await import("./store/bound/browser-errors")), ...(await import("./store/bound/browser-flags")), ...(await import("./store/bound/products")), ...(await import("./store/bound/route-readings")), ...(await import("./store/bound/usage")) };
  const { roleWakes } = await import("./role-wakes");
  return {
    version: runningVersion,
    routeInstalls: db.routeInstalls,
    peoplePageBreaks: db.peoplePageBreaks,
    pageViews: db.pageViews,
    openBrowserFlags: db.openBrowserFlags,
    noteBrowserFlag: db.noteBrowserFlag,
    clearBrowserFlags: db.clearBrowserFlags,
    claimBrowserFlags: db.claimBrowserFlags,
    unclaimBrowserFlags: db.unclaimBrowserFlags,
    pruneBrowserFlags: db.pruneBrowserFlags,
    afkProduct: async () => afkOf(await db.listProducts("active")),
    browserTarget: async (productId) => (await readBrowserTarget(productId)).target,
    tell: findingTell(roleWakes, "browser"),
  };
}

export const browserCheckClock: ClockSpec = {
  name: "browser errors reading",
  everyMs: CHECK_MS,
  tick: async (now) => await checkBrowser(await platformWorld(), now),
};
