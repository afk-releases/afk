/**
 * What each person's pages draw (AFK-1267), walked in a browser on a hub
 * tier beside `walk-reach.mts`: every page of *Other* each person reaches,
 * opened as Tom (a Viewer of *Other*), Jo (a Member) and Sam (an Admin).
 * Which pages each reaches is the route manifest's `decide` over every page
 * a product has (AFK-2034), so a page added to the manifest is walked
 * without this list changing.
 *
 * As Tom and as Jo it presses every enabled control on each page, and every
 * control a press opens (a menu, a dialog), and records each write the gate
 * refuses. A page should draw nobody a press the gate refuses them, so any
 * such write is a miss, named with the control that sent it. A text box Tom
 * can type in is a miss too. Pressing changes nothing: the gate refuses Tom
 * every write before any route runs, and Jo's writes are judged by the
 * same `decide` here and answered here, never sent to the tier.
 *
 * Kim (AFK-2771), a Member of Other's client and at All clients, walks the
 * client's Settings and All clients' as Jo walks Other's pages: pressing
 * everything, her writes judged by `decide` here.
 *
 * As Sam it only reads: the enabled controls each page draws, by label.
 * Jo's are read the same way. Saved with `--save <file>` from a tier of main and compared with
 * `--baseline <file>` on a tier of the change, it says whether a Member's
 * and an Admin's pages are unchanged.
 *
 *   npx tsx scripts/walk-controls.mts <tier url> <issuer dir> <issuer port> [--save f] [--baseline f]
 *
 * Run `walk-reach.mts` first, or let this make the same grants: as Ada it
 * gives Tom, Jo and Sam Viewer, Member and Admin on *Other*. It drives
 * playwright-core's headless Chromium (`AFK_PLAYWRIGHT_CORE`, else the one
 * under `~/.npm/_npx`), never a headed browser. Exits 1 on any miss.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { decide, type Lookups } from "../src/lib/route-manifest";
import { MANAGER_PAGES, SCOPED_PAGES } from "../src/lib/scope";
import type { Sight } from "../src/lib/sight";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return null;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const saveTo = flag("--save");
const baselineFrom = flag("--baseline");
const [base, issuerDir, issuerPort] = args;
if (!base || !issuerDir || !issuerPort) {
  console.error("usage: walk-controls.mts <tier url> <issuer dir> <issuer port> [--save f] [--baseline f]");
  process.exit(2);
}

const here = path.dirname(new URL(import.meta.url).pathname);
function mint(subject: string, name: string): string {
  return execFileSync("npx", ["tsx", path.join(here, "test-issuer.mts"), "mint", issuerDir, issuerPort, subject, name, `${subject}@fixture.example`, "[]"], {
    encoding: "utf8",
  }).trim();
}
const tokens: Record<string, string> = {
  ada: mint("ada", "Ada Okafor"),
  tom: mint("tom", "Tom Reed"),
  jo: mint("jo", "Jo Bell"),
  sam: mint("sam", "Sam Okafor"),
  kim: mint("kim", "Kim Lane"),
};
const door = (who: string) => ({ "x-afk-door": "people", "x-afk-id-token": tokens[who] });

async function api<T>(who: string, method: string, url: string, body?: unknown): Promise<{ status: number; data: T; text: string }> {
  const res = await fetch(new URL(url, base), {
    method,
    headers: { ...door(who), origin: base, "sec-fetch-site": "same-origin", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: T = null as T;
  try {
    data = JSON.parse(text) as T;
  } catch {}
  return { status: res.status, data, text };
}

/** Every object in a JSON value that has all these keys. */
function find(value: unknown, keys: string[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (keys.every((k) => k in o)) out.push(o);
      Object.values(o).forEach(walk);
    }
  };
  walk(value);
  return out;
}

/* ---------------------------------------------------------------------------
 * The board: Tom, Jo and Sam on Other, and a key of each kind there.
 * ------------------------------------------------------------------------- */

for (const who of ["tom", "jo", "sam", "kim"]) await api(who, "GET", "/api/version");
const { data: plist } = await api<{ products: { id: string; name: string; slug: string; clientId: string }[] }>("ada", "GET", "/api/products");
const held = plist.products.find((p) => p.name === "Other");
if (!held) throw new Error("the tier has no Other product: is it seeded?");
const people = find((await api("ada", "GET", "/api/people?scope=all")).data, ["person"]).map((r) => r.person as { id: string; name: string });
for (const [name, role] of [["Tom Reed", "viewer"], ["Jo Bell", "member"], ["Sam Okafor", "admin"]] as const) {
  const person = people.find((p) => p.name === name);
  if (!person) throw new Error(`${name} hasn't signed in`);
  const res = await api("ada", "POST", "/api/people/grants", { personId: person.id, scope: `product:${held.id}`, role });
  if (res.status >= 300 && !/already/.test(res.text)) throw new Error(`granting ${name} ${role}: ${res.status} ${res.text}`);
}
// Kim is a Member of Other's client and at All clients (AFK-2771), and walks those two Settings, which no product's role reaches.
{
  const kim = people.find((p) => p.name === "Kim Lane");
  if (!kim) throw new Error("Kim Lane hasn't signed in");
  for (const scope of [`client:${held.clientId}`, "all"]) {
    const res = await api("ada", "POST", "/api/people/grants", { personId: kim.id, scope, role: "member" });
    if (res.status >= 300 && !/already/.test(res.text)) throw new Error(`granting Kim Lane member at ${scope}: ${res.status} ${res.text}`);
  }
}
const clientList = find((await api("ada", "GET", "/api/clients")).data, ["id", "slug"]) as unknown as { id: string; slug: string }[];
const clientSlug = clientList.find((c) => c.id === held.clientId)?.slug;
if (!clientSlug) throw new Error("Other's client has no slug in /api/clients");

const heldTodos = (await api<{ todoEpic?: Record<string, { ref: string; productId: string }> }>("ada", "GET", `/api/products/${held.id}/todos`)).data;
const open = find(heldTodos, ["ref", "productId", "title"]) as unknown as {
  ref: string;
  title: string;
}[];
const crossing = open.find((t) => t.title === "Other's work that needs Fixture's");
const todoRefs = [...new Set([crossing?.ref, open[0]?.ref].filter(Boolean) as string[])];
const sessions = todoRefs.length ? find((await api("ada", "GET", `/api/todos/${encodeURIComponent(todoRefs[0])}/sessions`)).data, ["id", "altitude"]) : [];
const designs = find((await api("ada", "GET", `/api/designs?product=${held.id}`)).data, ["id", "title"]);
const docs = find((await api("ada", "GET", `/api/products/${held.id}/docs`)).data, ["id", "title"]);
// An epic homed here, from the Todos tab's map: a member here may be in another product's (AFK-1131).
const epic = Object.values(heldTodos.todoEpic ?? {}).find((e) => e.productId === held.id)?.ref;
const explorations = find((await api("ada", "GET", `/api/explorations?product=${held.id}`)).data, ["ref", "title", "where"]);

const slug = encodeURIComponent(held.slug);
/** Every page of Other's there is; each person walks those `decide` lets them reach. */
const every: string[] = [
  `/p/${slug}`,
  ...[...SCOPED_PAGES, ...MANAGER_PAGES, "plan", "releases", "docs", "todos"].map((p) => `/p/${slug}/${p}`),
  `/p/${slug}/settings`,
  ...todoRefs.flatMap((ref) => [`/p/${slug}/todos/${encodeURIComponent(ref)}`, `/todos/${encodeURIComponent(ref)}`]),
  ...(epic ? [`/p/${slug}/todos?epic=${encodeURIComponent(epic)}`] : []),
  ...(sessions[0] ? [`/sessions/${sessions[0].id}`] : []),
  ...(explorations[0] ? [`/p/${slug}/explorations?session=${encodeURIComponent(String(explorations[0].ref))}`] : []),
  ...(designs[0] ? [`/designs/${designs[0].id}`] : []),
  ...(docs[0] ? [`/docs/${docs[0].id}`] : []),
  `/products/${held.id}`,
];

/* ---------------------------------------------------------------------------
 * What each person reaches: the gate's own `decide`, with each one's role on
 * Other. Every page and write walked here is Other's, so every key a route
 * names is read as Other's scope.
 * ------------------------------------------------------------------------- */

const sights: Record<string, Sight> = {
  tom: { all: null, clients: {}, products: { [held.id]: "viewer" } },
  jo: { all: null, clients: {}, products: { [held.id]: "member" } },
  sam: { all: null, clients: {}, products: { [held.id]: "admin" } },
  kim: { all: "member", clients: { [held.clientId]: "member" }, products: {} },
};
const lookups: Lookups = {
  scopeOf: async () => ({ kind: "product", id: held.id }),
  home: async () => null,
  clientOf: async () => held.clientId,
};
const reaches = async (who: string, method: string, url: string) => (await decide(method, new URL(url, base), sights[who], lookups)).ok === true;
const pagesOf: Record<string, string[]> = {};
for (const who of Object.keys(sights)) {
  pagesOf[who] = [];
  if (who === "kim") continue;
  for (const url of every) if (await reaches(who, "GET", url)) pagesOf[who].push(url);
}
// Kim's are the client's Settings and All clients', each as a Member.
pagesOf.kim = [`/c/${encodeURIComponent(clientSlug)}/settings`, "/settings"];
console.log(`walk-controls: ${Object.entries(pagesOf).map(([who, p]) => `${who} ${p.length}`).join(", ")} pages on ${held.name}`);

/* ---------------------------------------------------------------------------
 * The browser.
 * ------------------------------------------------------------------------- */

function findCore(): string {
  if (process.env.AFK_PLAYWRIGHT_CORE) return process.env.AFK_PLAYWRIGHT_CORE;
  const npx = path.join(homedir(), ".npm", "_npx");
  for (const d of existsSync(npx) ? readdirSync(npx) : []) {
    const f = path.join(npx, d, "node_modules", "playwright-core", "index.mjs");
    if (existsSync(f)) return f;
  }
  // The checkout's own, which @playwright/test brings.
  const pnpm = path.join(here, "..", "node_modules", ".pnpm");
  for (const d of (existsSync(pnpm) ? readdirSync(pnpm) : []).filter((x) => x.startsWith("playwright-core@")).sort().reverse()) {
    const f = path.join(pnpm, d, "node_modules", "playwright-core", "index.mjs");
    if (existsSync(f)) return f;
  }
  throw new Error("no playwright-core: set AFK_PLAYWRIGHT_CORE");
}
function findChromium(): string {
  if (process.env.AFK_CHROMIUM) return process.env.AFK_CHROMIUM;
  // A Mac's cache, then a cell pod's browsers (PLAYWRIGHT_BROWSERS_PATH, else /opt/ms-playwright).
  const places = [
    [path.join(homedir(), "Library", "Caches", "ms-playwright"), "chrome-headless-shell-mac-arm64"],
    // Playwright names the x64 build's directory linux64, the arm64 one linux-arm64.
    [process.env.PLAYWRIGHT_BROWSERS_PATH ?? "/opt/ms-playwright", process.arch === "arm64" ? "chrome-headless-shell-linux-arm64" : "chrome-headless-shell-linux64"],
  ];
  for (const [cache, dir] of places) {
    for (const d of (existsSync(cache) ? readdirSync(cache) : []).filter((x) => x.startsWith("chromium_headless_shell-")).sort().reverse()) {
      const f = path.join(cache, d, dir, "chrome-headless-shell");
      if (existsSync(f)) return f;
    }
  }
  throw new Error("no chrome-headless-shell under ~/Library/Caches/ms-playwright or /opt/ms-playwright: set AFK_CHROMIUM");
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { chromium } = (await import(findCore())) as any;
const browser = await chromium.launch({ headless: true, executablePath: findChromium() });

/** What counts as a control: anything a person presses, types in or drags. */
const CONTROLS =
  'button, [role="button"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="switch"], [role="checkbox"], [role="tab"], input:not([type="hidden"]), textarea, select, [contenteditable="true"], [draggable="true"]';
/** Never pressed: leaving the board, or a press that ends the page's sign-in. */
const SKIP = /sign out|log out/i;

interface Control {
  label: string;
  kind: string;
  typed: boolean;
}

/** The enabled, visible controls on the page now, in document order. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function controls(page: any): Promise<Control[]> {
  return await page.evaluate((sel: string) => {
    const out: { label: string; kind: string; typed: boolean }[] = [];
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (r.width === 0 || r.height === 0 || style.visibility === "hidden" || style.display === "none") continue;
      if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") continue;
      if (el.closest("[inert]")) continue;
      const input = el as HTMLInputElement;
      const typable =
        (el.tagName === "TEXTAREA" || el.isContentEditable || (el.tagName === "INPUT" && /^(text|email|url|number|)$/.test(input.type))) &&
        !input.readOnly &&
        input.type !== "search" &&
        el.getAttribute("role") !== "searchbox" &&
        el.getAttribute("role") !== "combobox";
      const label = (
        el.getAttribute("aria-label") ||
        el.getAttribute("title") ||
        input.placeholder ||
        (el.innerText || el.textContent || "").trim().split("\n")[0] ||
        el.getAttribute("name") ||
        el.tagName.toLowerCase()
      )
        .replace(/\s+/g, " ")
        .slice(0, 80);
      out.push({ label, kind: el.getAttribute("role") || el.tagName.toLowerCase(), typed: typable });
    }
    return out;
  }, CONTROLS);
}

/** A label without the numbers and times that move from one run to the next. */
const norm = (label: string) =>
  label
    // An id the seed makes afresh each time, such as a pool radio's product (AFK-2771), reads alike in every walk.
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\b[A-Z]{2,5}-\d+\b/g, "REF")
    .replace(/\$?\d[\d.,:]*\s*(%|[smhd]\b|min\b|ago\b)?/g, "#")
    .trim();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function open_(who: string, writes?: (method: string, url: string) => void): Promise<{ ctx: any; page: any }> {
  // No service worker: its own fetches carry no door headers.
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  // The door's two headers on every request to the tier, as the front door
  // hands them on. A route rather than `setExtraHTTPHeaders`, which a
  // headless shell newer than playwright-core drops from navigations.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await ctx.route(`${new URL(base).origin}/**`, async (route: any) => {
    const req = route.request();
    // A write `writes` takes is answered here: what it is goes to the caller, and nothing reaches the tier.
    if (writes && req.method() !== "GET" && req.method() !== "HEAD" && new URL(req.url()).pathname.startsWith("/api/")) {
      writes(req.method(), req.url());
      return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    }
    return route.continue({ headers: { ...req.headers(), ...door(who) } });
  });
  return { ctx, page: await ctx.newPage() };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function load(page: any, url: string) {
  const res = await page.goto(new URL(url, base).href, { waitUntil: "domcontentloaded", timeout: 30000 });
  if (res && res.status() >= 400) misses.push(`${url}: the page answered ${res.status()}`);
  // The board polls and streams, so it never goes idle: wait for the page's
  // first reads to land instead.
  await page.waitForLoadState("load", { timeout: 15000 }).catch(() => {});
  // Long enough for a page's first reads to land on a loaded tier, so a walk compares pages, not load times.
  await page.waitForTimeout(3000);
}

const misses: string[] = [];
const drawn: Record<string, Record<string, string[]>> = {};

/* ---------------------------------------------------------------------------
 * Jo and Sam: what each page draws.
 * ------------------------------------------------------------------------- */

for (const who of ["jo", "sam", "tom", "kim"]) {
  const { ctx, page } = await open_(who);
  drawn[who] = {};
  for (const url of pagesOf[who]) {
    await load(page, url);
    drawn[who][url] = (await controls(page)).map((c) => `${c.kind}: ${norm(c.label)}`).sort();
  }
  await ctx.close();
}

/* ---------------------------------------------------------------------------
 * Tom: press everything, and everything a press opens; nothing may send a
 * request the gate refuses.
 * ------------------------------------------------------------------------- */

let pressed = 0;
const gateRefusal = /afk refused this request/;

/**
 * Press everything on each page `who` reaches, and everything a press opens,
 * recording each write the gate refuses them. Tom's go to the tier, whose
 * gate refuses every one; Jo's are judged by `decide` and answered here.
 */
async function pressAll(who: "tom" | "jo" | "kim") {
  const pages = pagesOf[who];
  const chrome = new Set(drawn[who][pages[0]]);
  let refused: string[] = [];
  const judged: Promise<void>[] = [];
  const { ctx, page } = await open_(
    who,
    who !== "tom"
      ? (method, url) =>
          void judged.push(
            reaches(who, method, url).then((ok) => {
              if (!ok) refused.push(`${method} ${new URL(url).pathname}`);
            }),
          )
      : undefined,
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page.on("response", async (res: any) => {
    const req = res.request();
    if (req.method() === "GET" || res.status() !== 403) return;
    const text = await res.text().catch(() => "");
    if (gateRefusal.test(text)) refused.push(`${req.method()} ${new URL(req.url()).pathname}`);
  });
  page.on("dialog", (d: { dismiss: () => Promise<void> }) => void d.dismiss().catch(() => {}));

  for (const url of pages) {
    await load(page, url);
    const first = await controls(page);
    if (who === "tom") for (const c of first) if (c.typed) misses.push(`tom ${url}: a box to type in, "${c.label}"`);
    for (let i = 0; i < first.length; i++) {
      if (SKIP.test(first[i].label)) continue;
      // The chrome is on every page: what the first page drew is pressed there alone.
      const key = `${first[i].kind}: ${norm(first[i].label)}`;
      if (url !== pages[0] && chrome.has(key)) continue;
      await load(page, url);
      const before = await controls(page);
      if (!before[i] || before[i].label !== first[i].label) continue;
      refused = [];
      if (!(await press(page, i))) continue;
      // One level deeper: whatever the press opened (a menu's items, a dialog's buttons).
      if (new URL(page.url()).pathname === new URL(url, base).pathname) {
        const after = await controls(page);
        const opened = after.filter((c) => !before.some((b) => b.label === c.label && b.kind === c.kind));
        if (who === "tom") for (const c of opened) if (c.typed) misses.push(`tom ${url} › ${first[i].label}: a box to type in, "${c.label}"`);
        for (const c of opened) {
          if (SKIP.test(c.label) || c.kind === "select") continue;
          const now = await controls(page);
          const j = now.findIndex((x) => x.label === c.label && x.kind === c.kind);
          if (j >= 0) await press(page, j);
          if (new URL(page.url()).pathname !== new URL(url, base).pathname) break;
        }
      }
      await page.waitForTimeout(300);
      await Promise.all(judged.splice(0));
      for (const r of refused) misses.push(`${who} ${url} › "${first[i].label}" sent ${r}, which the gate refuses`);
    }
  }
  await ctx.close();
}

/** Press the nth enabled, visible control as `controls` counts it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function press(page: any, n: number): Promise<boolean> {
  const marked = await page.evaluate(
    ({ sel, n }: { sel: string; n: number }) => {
      document.querySelectorAll("[data-walk]").forEach((el) => el.removeAttribute("data-walk"));
      let seen = -1;
      for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        if (r.width === 0 || r.height === 0 || style.visibility === "hidden" || style.display === "none") continue;
        if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true" || el.closest("[inert]")) continue;
        if (++seen === n) {
          if (el.tagName === "SELECT") return false;
          el.setAttribute("data-walk", "1");
          return true;
        }
      }
      return false;
    },
    { sel: CONTROLS, n },
  );
  if (!marked) return false;
  try {
    await page.locator('[data-walk="1"]').first().click({ timeout: 2000 });
    pressed++;
    await page.waitForTimeout(500);
    return true;
  } catch {
    return false;
  }
}

await pressAll("tom");
await pressAll("jo");
await pressAll("kim");
await browser.close();

/* ---------------------------------------------------------------------------
 * Jo's and Sam's pages against a baseline.
 * ------------------------------------------------------------------------- */

const strip = (u: string) => u.replace(/\/(todos|sessions|designs|docs|products)\/[^/?]+/, "/$1/<key>").replace(/=[^&]+/, "=<key>");
const keyed = (who: string) => Object.fromEntries(Object.entries(drawn[who]).map(([u, c]) => [strip(u), c]));
const snapshot = { jo: keyed("jo"), sam: keyed("sam"), tom: keyed("tom"), kim: keyed("kim") };
if (saveTo) writeFileSync(saveTo, JSON.stringify(snapshot, null, 2));
/**
 * What a Member loses against main, by design: each control hides by the
 * need its route has, so the Admin's own (a product's goals, repos, runs,
 * environments, pace and policy changes, a client's New product…) go for a
 * Member too. Anything else a Member or an Admin loses, or anything gained,
 * is a miss.
 */
const ADMIN_ONLY = /^button: (Add repo…|Push|Restore|Restart|Stop|Start|Run|Deploy|Reseed|More for .+|Use .+ a day|Run unpaced|Accept|Decline…|Change it…|New product…)$|^switch: /;
if (baselineFrom) {
  const was = JSON.parse(readFileSync(baselineFrom, "utf8")) as typeof snapshot;
  for (const who of ["jo", "sam", "kim"] as const) {
    for (const [url, now] of Object.entries(snapshot[who])) {
      const before = was[who]?.[url];
      if (!before) continue;
      const gone = before.filter((c) => !now.includes(c) && !(who !== "sam" && ADMIN_ONLY.test(c)));
      const expected = before.filter((c) => !now.includes(c) && who !== "sam" && ADMIN_ONLY.test(c));
      if (expected.length) console.log(`walk-controls: ${who} ${url} no longer offers the Admin's ${expected.join("; ")}`);
      const added = now.filter((c) => !before.includes(c));
      if (gone.length || added.length) misses.push(`${who} ${url} changed: ${gone.length ? `lost ${gone.join("; ")}` : ""} ${added.length ? `gained ${added.join("; ")}` : ""}`);
    }
  }
}

for (const url of Object.keys(snapshot.tom)) {
  const hidden = snapshot.jo[url]?.filter((c) => !snapshot.tom[url].includes(c)) ?? [];
  console.log(`walk-controls: ${url}: tom ${snapshot.tom[url].length} controls, jo ${snapshot.jo[url]?.length ?? 0}${hidden.length ? ` (jo's alone: ${hidden.join("; ")})` : ""}`);
}
console.log(`walk-controls: pressed ${pressed} controls as tom, jo and kim`);
if (misses.length) {
  console.log(`walk-controls: ${misses.length} misses`);
  for (const m of misses) console.log(`  ✗ ${m}`);
  process.exit(1);
}
console.log(`walk-controls: no page draws Tom, Jo or Kim a control the gate refuses${baselineFrom ? ", and the pages of Jo, Kim and Sam are as the baseline's" : ""}`);
process.exit(0);
