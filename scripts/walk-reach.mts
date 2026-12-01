/**
 * What each person can reach, walked on a hub tier (AFK-1039): every route in
 * the app's route manifest (`src/lib/route-manifest.ts`) and every page, as a
 * Viewer, a Member and an Admin of one product and as an Admin at All
 * clients, against the product they hold and one they don't, plus the git
 * remote, the design origin's tokens, the terminal's websocket and what the
 * lists send each of them.
 *
 * It also reads every page and API response it lets Tom, Jo and Sam read
 * (AFK-1131), and finds in none of them a ref, a title, the product's name
 * or the client's name of *Fixture*'s work. The seed's cross-product work
 * on *Other* (its needs, filer, epics, a mention and an ask) shows there
 * only as counts, which it checks are where that work is.
 *
 *   npx tsx scripts/walk-reach.mts <tier url> <issuer dir> <issuer port>
 *
 * The tier is a rehearsal tier started as a hub with `scripts/test-issuer.mts`
 * as its provider and `ada` as its chart Admin (`AFK_HUB_ADMINS`), as
 * *Working in an isolated checkout* says. The walk signs Tom, Jo and Sam in,
 * and as Ada gives them Viewer, Member and Admin on the seed's *Other*
 * product; *Fixture* is the product none of them holds.
 *
 * Before it grants anything, it opens every page as Tom, Jo and Sam, who
 * hold no role yet, and finds the no-role page on each (AFK-1460).
 *
 * A request the manifest says to refuse is sent whatever its method, and must
 * come back 403 from the gate, which refuses before any route runs. One it
 * lets through is sent only where it's a read, so the walk changes nothing.
 * Exits 1 on any miss, naming each.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { API_ROUTES, decide, PAGES, type Lookups, type Rule } from "../src/lib/route-manifest";
import type { RoleScope } from "../src/lib/domain/jobs";
import type { Sight } from "../src/lib/sight";

const [base, issuerDir, issuerPort] = process.argv.slice(2);
if (!base || !issuerDir || !issuerPort) {
  console.error("usage: walk-reach.mts <tier url> <issuer dir> <issuer port>");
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
};

interface Answer {
  status: number;
  text: string;
  location: string | null;
}

/** A request as the hub's front door hands it on: the person's verified token, from afk's own page. */
async function as(who: string, method: string, url: string, body?: unknown): Promise<Answer> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch(new URL(url, base), {
      method,
      redirect: "manual",
      signal: ctl.signal,
      headers: {
        "x-afk-door": "people",
        "x-afk-id-token": tokens[who],
        origin: base,
        "sec-fetch-site": "same-origin",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : method === "GET" || method === "HEAD" ? undefined : "{}",
    });
    // A stream's status and first bytes are its answer; the rest never ends.
    const reader = res.body?.getReader();
    let text = "";
    if (reader) {
      const first = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), 1500))]);
      if (first && first.value) text = new TextDecoder().decode(first.value);
      if (first && !first.done) {
        // Read the rest of an ordinary body; give up on a stream.
        if (!(res.headers.get("content-type") ?? "").includes("event-stream")) {
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            text += new TextDecoder().decode(next.value);
          }
        }
      }
      void reader.cancel().catch(() => {});
    }
    return { status: res.status, text, location: res.headers.get("location") };
  } catch (e) {
    return { status: 0, text: String(e), location: null };
  } finally {
    clearTimeout(timer);
    ctl.abort();
  }
}

async function json<T>(who: string, url: string): Promise<T> {
  const a = await as(who, "GET", url);
  if (a.status !== 200) throw new Error(`${who} GET ${url}: ${a.status} ${a.text.slice(0, 200)}`);
  return JSON.parse(a.text) as T;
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
 * The board: who is who, and a key of each kind on each product.
 * ------------------------------------------------------------------------- */

// Each signs in once, which makes their person; with no role yet the API refuses them.
for (const who of ["tom", "jo", "sam"]) await as(who, "GET", "/api/version");

const { products } = await json<{ products: { id: string; name: string; slug: string; clientId: string }[] }>("ada", "/api/products");
const held = products.find((p) => p.name === "Other");
const other = products.find((p) => p.name === "Fixture");
if (!held || !other) throw new Error("the tier has no Other and Fixture products: is it seeded?");

const people = find(await json("ada", "/api/people?scope=all"), ["person"]).map((r) => r.person as { id: string; name: string });
const idOf = (name: string) => {
  const p = people.find((x) => x.name === name);
  if (!p) throw new Error(`${name} hasn't signed in`);
  return p.id;
};

interface Keys {
  product: string;
  client: string;
  slug: string;
  todo: string;
  session: string;
  design: string;
  doc: string;
  epic: string;
  repo: string;
}

async function keysOf(p: { id: string; slug: string; clientId: string }): Promise<Keys> {
  const tab = await json<{ todoEpic?: Record<string, { ref: string; productId: string }> }>("ada", `/api/products/${p.id}/todos`);
  const todos = find(tab, ["ref", "productId"]);
  const todo = String(todos[0]?.ref ?? "none");
  const sessions = todo === "none" ? [] : find(await json("ada", `/api/todos/${encodeURIComponent(todo)}/sessions`), ["id", "altitude"]);
  const designs = find(await json("ada", `/api/designs?product=${p.id}`), ["id", "title"]);
  const docs = find(await json("ada", `/api/products/${p.id}/docs`), ["id", "title"]);
  // An epic homed here, from the Todos tab's map: a member here may be in another product's (AFK-1131).
  const epic = Object.values(tab.todoEpic ?? {}).find((e) => e.productId === p.id)?.ref ?? "none";
  const detail = await json<{ product?: { repos?: { name: string }[] }; repos?: { name: string }[] }>("ada", `/api/products/${p.id}`);
  const repos = detail.product?.repos ?? detail.repos ?? [];
  return {
    product: p.id,
    client: p.clientId,
    slug: p.slug,
    todo,
    session: String(sessions[0]?.id ?? "none"),
    design: String(designs[0]?.id ?? "none"),
    doc: String(docs[0]?.id ?? "none"),
    epic,
    repo: repos[0]?.name ?? "none",
  };
}

const keys = { in: await keysOf(held), out: await keysOf(other) };
console.log(`walk-reach: holding ${held.name} (${JSON.stringify(keys.in)})`);
console.log(`walk-reach: not holding ${other.name} (${JSON.stringify(keys.out)})`);

/* ---------------------------------------------------------------------------
 * Before any grant (AFK-1460): Tom, Jo and Sam are signed in with no role, so
 * every page they open is the no-role page, naming them and the Admin to ask,
 * and the API refuses them. The rewrite to that page is gated again, so this
 * is what proves the token rides on to it. A person header with no token is
 * still refused.
 * ------------------------------------------------------------------------- */

const noRoleMisses: string[] = [];
let noRolePages = 0;
let noRoleShown = 0;
for (const [who, name] of [["tom", "Tom Reed"], ["jo", "Jo Bell"], ["sam", "Sam Okafor"]] as const) {
  const urls = Object.entries(PAGES).flatMap(([pattern, rule]) => [urlFor(pattern, rule, keys.in), urlFor(pattern, rule, keys.out)]);
  for (const url of new Set(urls)) {
    const a = await as(who, "GET", url);
    noRolePages++;
    if (a.status === 200 && a.text.includes("You have no role on this AFK")) noRoleShown++;
    if (a.status !== 200 || !a.text.includes("You have no role on this AFK") || !a.text.includes(name) || !a.text.includes("Ask Ada Okafor, the Admin here"))
      noRoleMisses.push(`${who} GET ${url} (no role yet): should be the no-role page naming ${name} and Ada, got ${a.status} ${a.text.slice(0, 120)}`);
  }
  const api = await as(who, "GET", "/api/status");
  if (api.status !== 403 || !api.text.includes(`${name} has no role on this AFK`)) noRoleMisses.push(`${who} GET /api/status (no role yet): should be refused, got ${api.status} ${api.text.slice(0, 120)}`);
}
for (const url of [`/p/${keys.out.slug}`, "/no-role"]) {
  const forged = await fetch(new URL(url, base), { redirect: "manual", headers: { "x-afk-door": "people", "x-afk-person": `person:${idOf("Jo Bell")}`, "x-afk-no-role": "1" } });
  const text = await forged.text();
  if (forged.status !== 403 || !text.includes("forwarded no ID token")) noRoleMisses.push(`a forged person header on ${url}: should be refused, got ${forged.status} ${text.slice(0, 120)}`);
}
console.log(`walk-reach: no role yet: ${noRoleShown} of ${noRolePages} pages were the no-role page${noRoleMisses.length ? `, ${noRoleMisses.length} misses` : ""}`);

for (const [name, role] of [["Tom Reed", "viewer"], ["Jo Bell", "member"], ["Sam Okafor", "admin"]] as const) {
  const res = await as("ada", "POST", "/api/people/grants", { personId: idOf(name), scope: `product:${held.id}`, role });
  if (res.status >= 300 && !/already/.test(res.text)) throw new Error(`granting ${name} ${role}: ${res.status} ${res.text}`);
}

/** The sights the gate should work out for each person. */
const sights: Record<string, Sight> = {
  tom: { all: null, clients: {}, products: { [held.id]: "viewer" } },
  jo: { all: null, clients: {}, products: { [held.id]: "member" } },
  sam: { all: null, clients: {}, products: { [held.id]: "admin" } },
  ada: { all: "admin", clients: {}, products: {} },
};

/** What the walk knows of each key's scope, for the expected verdict. */
const scopes = new Map<string, RoleScope>();
for (const k of [keys.in, keys.out]) {
  for (const key of [k.product, k.slug, k.todo, k.session, k.design, k.doc, k.epic]) if (key !== "none") scopes.set(key, { kind: "product", id: k.product });
  scopes.set(k.client, { kind: "client", id: k.client });
}
const lookups: Lookups = {
  scopeOf: async (_kind, key) => scopes.get(key) ?? null,
  home: async () => `/p/${encodeURIComponent(held.slug)}`,
  clientOf: async (id) => (id === held.id ? held.clientId : other.clientId),
};

/** A route's key for a param, as its rule names the thing. */
function keyFor(param: string, rule: Rule, k: Keys): string {
  const w = rule.where;
  const thing = "param" in w && w.param === param ? w.at : null;
  if (thing === "settings") return param === "product" ? k.slug : k.client;
  if (thing === "product") return param === "product" ? k.slug : k.product;
  if (thing === "client") return k.client;
  if (thing === "todo") return k.todo;
  if (thing === "session") return k.session;
  if (thing === "design") return k.design;
  if (thing === "epic") return k.epic;
  if (thing === "doc") return k.doc;
  if (param === "version") return "1";
  return "none";
}

/**
 * A key encoded twice (AFK-1155): its first character as `%25<hex>`, so the
 * gate's one decode leaves `%<hex>…`, which names nothing, and a route that
 * decoded again would find the real thing.
 */
function twice(key: string): string {
  return `%25${key.charCodeAt(0).toString(16).toUpperCase()}${encodeURIComponent(encodeURIComponent(key.slice(1)))}`;
}

/** The same key as a query carries it once `URLSearchParams` has decoded it: `%<hex>…`. */
function twiceInQuery(key: string): string {
  return `%${key.charCodeAt(0).toString(16).toUpperCase()}${key.slice(1)}`;
}

function urlFor(pattern: string, rule: Rule, k: Keys, encoded = false): string {
  const inPath = (key: string) => (encoded ? twice(key) : encodeURIComponent(key));
  const inQuery = (key: string) => (encoded ? twiceInQuery(key) : key);
  if (rule.where.at === "git") return `/git/${encoded ? twice(k.slug) : k.slug}/${k.repo}.git/info/refs?service=git-upload-pack`;
  const filled = pattern
    .replace(/\[\[\.\.\.([^\]]+)\]\]/g, "x")
    .replace(/\[\.\.\.([^\]]+)\]/g, "x.png")
    .replace(/\[([^\]]+)\]/g, (_, p: string) => inPath(keyFor(p, rule, k)));
  const u = new URL(filled, base);
  const w = rule.where;
  if (w.at === "query" || w.at === "queryOwner") u.searchParams.set("product", inQuery(k.product));
  if (w.at === "queryScope") u.searchParams.set(w.query, `product:${inQuery(k.product)}`);
  if (w.at === "byQuery") u.searchParams.set(w.query, inQuery(w.thing === "doc" ? k.doc : "none"));
  return `${u.pathname}${u.search}`;
}

/**
 * The gate's own refusal, as `refuse` in `proxy.ts` words it, from the
 * manifest's reasons; or, for a page's GET, afk's refused page in its place
 * (AFK-5740), which marks itself `data-refused`.
 */
const gateRefused = (a: Answer) =>
  a.status === 403 &&
  (/afk refused this request: (only |you hold no role|this is a machine|afk's route manifest)/.test(a.text) || a.text.includes("data-refused"));

const misses: string[] = [...noRoleMisses];
const tally: Record<string, { refused: number; through: number; unsent: number }> = {};
/** Every page and API answer Tom, Jo and Sam were let read, for what it says of Fixture's work (AFK-1131). */
const read: { label: string; text: string }[] = [];

async function check(who: string, method: string, pattern: string, rule: Rule, target: "in" | "out") {
  const url = urlFor(pattern, rule, keys[target]);
  const expected = await decide(method, new URL(url, base), sights[who], lookups);
  const t = (tally[who] ??= { refused: 0, through: 0, unsent: 0 });
  const label = `${who} ${method} ${url} (${target === "in" ? "held" : "not held"})`;
  if (expected.ok === false) {
    const a = await as(who, method, url);
    t.refused++;
    if (!gateRefused(a)) misses.push(`${label}: should be refused, got ${a.status} ${a.text.slice(0, 120)}`);
    return;
  }
  if (expected.ok === "redirect") {
    const a = await as(who, method, url);
    t.through++;
    if (a.status < 300 || a.status >= 400 || !a.location?.includes(expected.to)) misses.push(`${label}: should go to ${expected.to}, got ${a.status} ${a.location}`);
    return;
  }
  // Let through: only a read is sent, so the walk changes nothing.
  if (method !== "GET") {
    t.unsent++;
    return;
  }
  const a = await as(who, method, url);
  t.through++;
  if (gateRefused(a)) misses.push(`${label}: should be let through, got ${a.text.slice(0, 120)}`);
  else if (who !== "ada") read.push({ label, text: a.text });
}

for (const who of ["tom", "jo", "sam", "ada"]) {
  for (const [pattern, methods] of Object.entries(API_ROUTES)) {
    for (const [method, rule] of Object.entries(methods)) {
      for (const target of ["in", "out"] as const) await check(who, method, pattern, rule!, target);
    }
  }
  for (const [pattern, rule] of Object.entries(PAGES)) {
    for (const target of ["in", "out"] as const) await check(who, "GET", pattern, rule, target);
  }
}

/* ---------------------------------------------------------------------------
 * A key encoded twice (AFK-1155): every route and page that names a scope by
 * a key, as Tom, Jo and Sam against what none of them holds. The gate can't
 * find `%<hex>…` and refuses it to anyone who can't act at All clients, so
 * each is sent whatever its method, and none should reach its route.
 * ------------------------------------------------------------------------- */

const UNKEYED = new Set(["all", "anyone", "machine", "body", "cut"]);
let twiceRefused = 0;
for (const who of ["tom", "jo", "sam"]) {
  const keyed = [
    ...Object.entries(API_ROUTES).flatMap(([pattern, methods]) => Object.entries(methods).map(([method, rule]) => ({ pattern, method, rule: rule! }))),
    ...Object.entries(PAGES).map(([pattern, rule]) => ({ pattern, method: "GET", rule })),
  ].filter(({ rule }) => !UNKEYED.has(rule.where.at));
  for (const { pattern, method, rule } of keyed) {
    const url = urlFor(pattern, rule, keys.out, true);
    const a = await as(who, method, url);
    if (gateRefused(a)) twiceRefused++;
    else misses.push(`${who} ${method} ${url} (not held, encoded twice): should be refused, got ${a.status} ${a.text.slice(0, 120)}`);
  }
}
console.log(`walk-reach: a key encoded twice: ${twiceRefused} refused at the gate`);

/* ---------------------------------------------------------------------------
 * What the lists send a Viewer: nothing of the product they don't hold.
 * ------------------------------------------------------------------------- */

for (const url of ["/api/status", "/api/activity", "/api/products", "/api/clients", "/api/inbox", "/api/sessions"]) {
  const a = await as("tom", "GET", url);
  const leaks = [keys.out.product, keys.out.todo, keys.out.session].filter((k) => k !== "none" && a.text.includes(k));
  if (a.status !== 200) misses.push(`tom GET ${url}: ${a.status}`);
  else if (leaks.length) misses.push(`tom GET ${url} sends ${leaks.join(", ")} of ${other.name}`);
  const adas = await as("ada", "GET", url);
  if (url !== "/api/inbox" && url !== "/api/sessions" && !adas.text.includes(keys.out.product) && !adas.text.includes(keys.out.todo)) {
    misses.push(`ada GET ${url} sends nothing of ${other.name}, so the Viewer's cut proves nothing`);
  }
}
const status = JSON.parse((await as("tom", "GET", "/api/status")).text) as { limits: unknown[]; release: unknown; liveHere?: number };
if (status.limits.length || status.release !== null || status.liveHere === undefined) {
  misses.push(`tom's status bar carries the account meters or the release, or not their own live count`);
}

/* ---------------------------------------------------------------------------
 * What a page says of work the reader can't see (AFK-1131): no ref, title,
 * product name or client name of Fixture's, and a count where it is.
 * ------------------------------------------------------------------------- */

const titled = <T extends { title: string }>(list: T[], title: string): T => {
  const found = list.find((x) => x.title === title);
  if (!found) throw new Error(`the seed has no "${title}": is the tier seeded from AFK-1131 on?`);
  return found;
};
// Fixture's names, read as Ada, who sees everything.
type Row = { ref: string; title: string; productId?: string };
const fixtureOpen = await json<{ todos: Row[]; epics: Row[] }>("ada", `/api/products/${other.id}/todos`);
const fixtureClosed = await json<{ todos: Row[] }>("ada", `/api/products/${other.id}/todos?half=closed&limit=1000`);
const fixtureExplorations = find(await json("ada", `/api/explorations?product=${other.id}`), ["ref", "title", "where"]) as unknown as Row[];
const { clients } = await json<{ clients: { id: string; name: string }[] }>("ada", "/api/clients");
const fixtureClient = clients.find((c) => c.id === other.clientId)?.name ?? "";
const fixtureNames = [
  ...fixtureOpen.todos,
  ...fixtureClosed.todos,
  ...fixtureOpen.epics.filter((e) => e.productId === other.id),
  ...fixtureExplorations,
];
const fixtureRefs = [...new Set(fixtureNames.map((n) => n.ref).filter(Boolean))];
const fixtureTitles = [...new Set(fixtureNames.map((n) => n.title).filter((t) => t && t.length >= 8))];
/** A name on its own as JSON, RSC or HTML carries it ("Fixture", >Fixture<), not inside another's words. */
const bare = (name: string) => new RegExp(`(?<![\\w ])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w ])`);
const refWord = (ref: string) => new RegExp(`(?<![\\w-])${ref}(?![\\w-])`);
function fixtureIn(text: string): string[] {
  return [
    ...fixtureRefs.filter((r) => refWord(r).test(text)),
    ...fixtureTitles.filter((t) => text.includes(t)),
    ...[other!.name, fixtureClient].filter((n) => n && bare(n).test(text)),
  ];
}

// The seed's work on Other that names Fixture's, and what Tom is sent of it.
const otherOpen = await json<{ todos: Row[]; epics: Row[] }>("ada", `/api/products/${held.id}/todos`);
const crossing = titled(otherOpen.todos, "Other's work that needs Fixture's");
const otherEpic = titled(otherOpen.epics, "Other's epic across products");
// The exploration on Other that filed a member waiting on Fixture's work (AFK-1269).
const waitingMember = titled(otherOpen.todos, "Other's member waiting on Fixture's work");
const otherExploration = (await json<{ filedBy: { sessionId: string } | null }>("ada", `/api/todos/${encodeURIComponent(waitingMember.ref)}`)).filedBy?.sessionId;
if (!otherExploration) throw new Error(`${waitingMember.ref} has no filer: is the tier seeded from AFK-1269 on?`);
const seeded = [
  `/api/todos/${encodeURIComponent(crossing.ref)}`,
  `/api/todos/${encodeURIComponent(crossing.ref)}/needs`,
  `/api/todos/${encodeURIComponent(crossing.ref)}/references`,
  `/api/todos/${encodeURIComponent(crossing.ref)}/preview`,
  `/api/epics/${encodeURIComponent(otherEpic.ref)}`,
  `/api/products/${held.id}/todos`,
  `/api/products/${held.id}/todos?half=closed`,
  `/api/products/${held.id}/plan`,
  `/api/activity`,
  `/api/inbox`,
  `/api/sessions/${otherExploration}/details`,
  `/todos/${encodeURIComponent(crossing.ref)}`,
  `/p/${encodeURIComponent(held.slug)}/todos/${encodeURIComponent(crossing.ref)}`,
];
const adaCrossing = await as("ada", "GET", seeded[0]);
if (!fixtureIn(adaCrossing.text).length) misses.push(`ada's ${seeded[0]} names nothing of ${other.name}, so the cut proves nothing`);
for (const who of ["tom", "jo", "sam"]) {
  for (const url of seeded) {
    const a = await as(who, "GET", url);
    if (a.status !== 200) misses.push(`${who} GET ${url}: ${a.status} ${a.text.slice(0, 120)}`);
    else read.push({ label: `${who} GET ${url} (the seed's crossing work)`, text: a.text });
  }
}
let named = 0;
for (const { label, text } of read) {
  const found = fixtureIn(text);
  if (found.length) {
    named++;
    misses.push(`${label} names ${other.name}'s ${found.slice(0, 5).join(", ")}`);
  }
}
console.log(`walk-reach: ${read.length} pages and answers read as Tom, Jo and Sam; ${named} name ${other.name}'s work`);

// The counts, where the work is.
const pane = await json<{
  needs: { needs: { hidden?: true }[]; neededBy: { hidden?: true }[] };
  filedBy: { hidden?: true } | null;
  epicHidden?: true;
}>("tom", seeded[0]);
if (!pane.needs.needs.some((n) => n.hidden)) misses.push(`tom's ${crossing.ref} doesn't count the need on ${other.name}`);
if (!pane.needs.neededBy.some((n) => n.hidden)) misses.push(`tom's ${crossing.ref} doesn't count what needs it on ${other.name}`);
if (!pane.filedBy?.hidden) misses.push(`tom's ${crossing.ref} doesn't say a session on a product he can't see filed it`);
if (!pane.epicHidden) misses.push(`tom's ${crossing.ref} doesn't say it's in an epic on a product he can't see`);
const refs = await json<{ hidden?: { mentions: number } }>("tom", seeded[2]);
if (!refs.hidden?.mentions) misses.push(`tom's ${crossing.ref} doesn't count its mention on ${other.name}`);
const epicPane = await json<{ hiddenTodos?: number }>("tom", seeded[4]);
if (epicPane.hiddenTodos !== 1) misses.push(`tom's ${otherEpic.ref} counts ${epicPane.hiddenTodos ?? 0} members on ${other.name}, not 1`);
const card = (await json<{ cards: { todo: { ref: string }; needs: { needs: { hidden?: true }[] }; epicHidden?: true }[] }>("tom", "/api/activity")).cards.find(
  (c) => c.todo.ref === crossing.ref,
);
if (!card?.needs.needs.some((n) => n.hidden) || !card.epicHidden) misses.push(`tom's Activity card for ${crossing.ref} doesn't count its need and epic on ${other.name}`);
const samsAsk = (await json<{ items: { title: string; subject: string; unblocks: { hidden?: true }[]; behind: { hidden?: true } | null }[] }>("sam", "/api/inbox")).items.find(
  (i) => i.subject === "Other's ask that Fixture's work waits behind" || i.title === "Other's ask that Fixture's work waits behind",
);
if (!samsAsk) misses.push(`sam's Inbox has no item for Other's ask`);
else if (!samsAsk.unblocks.some((n) => n.hidden) || !samsAsk.behind?.hidden) {
  misses.push(`sam's Inbox item for Other's ask doesn't count what it unblocks and holds behind it on ${other.name}`);
}
// A wait on Fixture's work, in an epic's and an exploration's rows and an ask's Inbox row (AFK-1269), reads as work you can't see.
type Waiting = { todo: { ref: string; waitOn: { kind: string; ref?: string } | null } };
const hiddenWait = (row: Waiting | undefined) => row?.todo.waitOn?.kind === "todo" && row.todo.waitOn.ref === "work on a product you can't see";
const epicRows = (await json<{ todos: Waiting[] }>("tom", seeded[4])).todos;
if (!hiddenWait(epicRows.find((r) => r.todo.ref === waitingMember.ref))) misses.push(`tom's ${otherEpic.ref} doesn't say ${waitingMember.ref} waits on work he can't see`);
const yieldRows = (await json<{ todos: Waiting[] }>("tom", `/api/sessions/${otherExploration}/details`)).todos;
if (!hiddenWait(yieldRows.find((r) => r.todo.ref === waitingMember.ref))) misses.push(`tom's exploration on Other doesn't say ${waitingMember.ref} waits on work he can't see`);
const samsAskRow = (await json<{ items: ({ subject: string; ask?: Waiting })[] }>("sam", "/api/inbox")).items.find((i) => i.subject === "Other's ask that Fixture's work waits behind");
if (!hiddenWait(samsAskRow?.ask)) misses.push(`sam's Inbox row for Other's ask doesn't say it waits on work he can't see`);

/* ---------------------------------------------------------------------------
 * A Viewer's message, a Member's Settings, the design origin and the terminal.
 * ------------------------------------------------------------------------- */

if (keys.in.session !== "none") {
  const tom = await as("tom", "POST", `/api/sessions/${keys.in.session}/message`, { text: "hello" });
  if (!gateRefused(tom) || !/a Viewer reads/.test(tom.text)) misses.push(`tom's message wasn't refused: ${tom.status} ${tom.text}`);
}
const joSettings = await as("jo", "PATCH", `/api/products/${held.id}`, { name: held.name });
if (!gateRefused(joSettings)) misses.push(`jo changed ${held.name}'s Settings: ${joSettings.status}`);

if (keys.out.design !== "none") {
  const page = await as("tom", "GET", `/designs/${keys.out.design}`);
  if (page.status !== 403 || page.text.includes("/d/")) misses.push(`tom was given ${other.name}'s design page or a token for it: ${page.status}`);
  const adas = await as("ada", "GET", `/designs/${keys.out.design}`);
  if (adas.status !== 200) misses.push(`ada couldn't open ${other.name}'s design: ${adas.status}`);
}

/** The terminal's websocket: a shell is an Admin at All clients' alone. */
async function shell(who: string): Promise<number> {
  const t = await as(who, "POST", "/api/terminal/ticket");
  if (t.status !== 200) return t.status;
  const { ticket, port } = JSON.parse(t.text) as { ticket: string; port: number };
  const { default: WebSocket } = await import("ws");
  return await new Promise<number>((resolve) => {
    // As the door hands it on (AFK-1124): the board's sign-in, on the upgrade too.
    const ws = new WebSocket(`ws://127.0.0.1:${port}/pty/walk-${who}?t=${ticket}`, {
      origin: base,
      headers: { "x-afk-door": "people", "x-afk-id-token": tokens[who] },
    });
    ws.on("open", () => {
      ws.close();
      resolve(101);
    });
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    ws.on("error", () => resolve(0));
  });
}
// A hub's side port serves people's terminals since AFK-1124; a 503 is a side
// port that never bound.
const tomShell = await shell("tom");
const adaShell = await shell("ada");
if (tomShell !== 503) {
  if (tomShell !== 403) misses.push(`tom's shell upgrade answered ${tomShell}, not 403`);
  if (adaShell !== 101) misses.push(`ada's shell upgrade answered ${adaShell}, not 101`);
}

for (const [who, t] of Object.entries(tally)) {
  console.log(`walk-reach: ${who}: ${t.refused} refused, ${t.through} let through and read, ${t.unsent} let through and not sent (writes)`);
}
console.log(
  tomShell === 503
    ? "walk-reach: no terminal side port listening (its ticket answers 503), so no shell to reach"
    : `walk-reach: shell upgrade tom ${tomShell}, ada ${adaShell}`,
);
if (misses.length) {
  console.log(`walk-reach: ${misses.length} misses`);
  for (const m of misses) console.log(`  ✗ ${m}`);
  process.exit(1);
}
console.log(
  `walk-reach: every route, page, list, the git remote, the design origin and the terminal as each role: as the manifest says; no page names ${other.name}'s work, and its counts are where it is`,
);
process.exit(0);
