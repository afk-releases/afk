import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import type { ReachRole } from "./domain/delivery-chains";
import type { RoleScope } from "./domain/jobs";
import { API_ROUTES, decide, PAGES, PERSON_ONLY_ROUTES, ruleFor, type Lookups, type Rule, type Thing } from "./route-manifest";
import type { Sight } from "./sight";
import { namesProofSession } from "./sign-in";

const APP = join(__dirname, "..", "app");

function walk(dir: string, name: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return walk(path, name);
    return entry === name ? [path] : [];
  });
}

/** A file's route as the manifest names it: `src/app/api/products/[id]/route.ts` is `/api/products/[id]`. */
function routeOf(file: string): string {
  const rel = relative(APP, file).split(sep).slice(0, -1).join("/");
  return `/${rel}`.replace(/\/$/, "") || "/";
}

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

function methodsOf(source: string): string[] {
  return METHODS.filter((m) => new RegExp(`export\\s+(const|async\\s+function|function)\\s+${m}\\b`).test(source));
}

/**
 * The routes whose answer is neither "scope" nor "cut" today (AFK-2033), by
 * the open todo that ends each leak and the fields it sits in. Each leak's
 * Do gives its route the value its fix makes true and takes it off.
 */
const KNOWN_LEAKS: Record<string, { leaks: string; at: string[] }> = {};

/** A source with its comments blanked and its strings kept, so a comment saying `sightFrom(` is no cut. */
function withoutComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const [c, n] = [src[i], src[i + 1]];
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      out += " ";
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const STATEMENT = /^(?:export\s+)?(?:async\s+function|function|const|let|type|interface|class)\s+(\w+)/gm;

/**
 * What a route's GET runs, as written (AFK-2033): its export, and any
 * module-level `readRoute` it is or wraps, as `/api/status`'s GET wraps the
 * one above it. Never the whole file, so a helper's cut counts only where the
 * GET hands it the sight, and a POST's `sightFrom(` isn't the GET's.
 */
function getSource(file: string): string {
  const src = withoutComments(file);
  const starts = [...src.matchAll(STATEMENT)].map((m) => ({ name: m[1], at: m.index! }));
  const all = new Map(starts.map((s, k) => [s.name, src.slice(s.at, starts[k + 1]?.at ?? src.length)]));
  const get = all.get("GET") ?? "";
  const wrapped = [...all].filter(([name, text]) => name !== "GET" && /=\s*readRoute\b/.test(text) && new RegExp(`\\b${name}\\b`).test(get));
  return [get, ...wrapped.map(([, text]) => text)].join("\n");
}

/** Whether a GET reads the reader's sight: readRoute's `sight:` option or `sightFrom(`, never a `sight: Sight` annotation. */
function readsSight(source: string): boolean {
  return /\bsightFrom\(/.test(source) || /\bsight:\s*(?!Sight\b)[\w(]/.test(source);
}

describe("the route manifest names every route (AFK-1039)", () => {
  const files = [...walk(join(APP, "api"), "route.ts"), ...walk(join(APP, "git"), "route.ts")];

  it("has an entry for every route file and every method it exports, and none for a route that isn't there", () => {
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      const route = routeOf(file);
      seen.add(route);
      for (const method of methodsOf(readFileSync(file, "utf8"))) {
        if (!API_ROUTES[route]?.[method as keyof (typeof API_ROUTES)[string]]) missing.push(`${method} ${route}`);
      }
    }
    expect(missing).toEqual([]);
    expect(Object.keys(API_ROUTES).filter((r) => !seen.has(r))).toEqual([]);
    expect(files.length).toBeGreaterThan(150);
  });

  it("names no method a route doesn't export", () => {
    const extra: string[] = [];
    for (const file of files) {
      const route = routeOf(file);
      const exported = new Set(methodsOf(readFileSync(file, "utf8")));
      for (const method of Object.keys(API_ROUTES[route] ?? {})) {
        if (!exported.has(method)) extra.push(`${method} ${route}`);
      }
    }
    expect(extra).toEqual([]);
  });

  it("holds a route that checks its own body to doing so", () => {
    const unchecked: string[] = [];
    for (const file of files) {
      const route = routeOf(file);
      const source = readFileSync(file, "utf8");
      for (const [method, rule] of Object.entries(API_ROUTES[route] ?? {})) {
        if (rule.where.at === "body" && !/\brefusal\(|\badminOf\(/.test(source)) unchecked.push(`${method} ${route} (body)`);
      }
    }
    expect(unchecked).toEqual([]);
  });

  it("has every person-facing GET say what its rows are, and a cut where its gate passes everyone (AFK-2033)", () => {
    const unsaid: string[] = [];
    for (const [route, methods] of Object.entries(API_ROUTES)) {
      const get = methods.GET;
      if (!get || get.where.at === "machine") continue;
      if (get.rows === undefined) unsaid.push(`${route} says no rows`);
      else if (get.where.at === "cut" && get.rows !== "cut") unsaid.push(`${route} is gated as a cut but says ${JSON.stringify(get.rows)}`);
    }
    expect(unsaid).toEqual([]);
  });

  it("holds each GET to its rows both ways: it reads the reader's sight exactly when it says \"cut\" (AFK-2033)", () => {
    const wrong: string[] = [];
    for (const file of files) {
      const route = routeOf(file);
      const get = API_ROUTES[route]?.GET;
      if (!get || get.where.at === "machine" || typeof get.rows !== "string") continue;
      const cuts = readsSight(getSource(readFileSync(file, "utf8")));
      if (get.rows === "cut" && !cuts) wrong.push(`${route} says "cut", and its GET reads no sight`);
      if (get.rows === "scope" && cuts) wrong.push(`${route} says "scope", and its GET reads the sight: say "cut"`);
    }
    expect(wrong).toEqual([]);
  });

  it("reads a GET's cut only where its GET makes it (AFK-2033)", () => {
    const cuts = (src: string) => readsSight(getSource(src));
    // A readRoute's `sight:` option, on the export or on the readRoute it wraps.
    expect(cuts(`export const GET = readRoute(async () => x, { memo: true, sight: rowsFor });`)).toBe(true);
    expect(cuts(`const read = readRoute(async () => x, { sight: rowsFor });\nexport const GET: typeof read = async (...a) => read(...a);`)).toBe(true);
    expect(cuts(`export async function GET(req: Request) {\n  return json(cut(rows, sightFrom(req)));\n}`)).toBe(true);
    // An annotation, a comment, a helper the GET doesn't hand the sight, and a POST's are not the GET's cut.
    expect(cuts(`export const GET = readRoute(async () => x, { memo: true });\nasync function rowsFor(body: B, sight: Sight) { return body; }`)).toBe(false);
    expect(cuts(`export async function GET(req: Request) {\n  // sightFrom(req) would cut it\n  return json(rows);\n}`)).toBe(false);
    expect(cuts(`function reachOf(req: Request) { return sightFrom(req); }\nexport async function GET(req: Request) {\n  return json(await reachOf(req));\n}`)).toBe(false);
    expect(cuts(`export async function GET() { return json(rows); }\nexport async function POST(req: Request) { return json(cut(sightFrom(req))); }`)).toBe(false);
  });

  it("marks only the known leaks, each naming the todo that ends it, in a list that only shrinks (AFK-2033)", () => {
    const marked = Object.entries(API_ROUTES).flatMap(([route, m]) => (m.GET?.rows && typeof m.GET.rows === "object" ? [[route, m.GET.rows]] : []));
    // A route leaves this list when its todo's fix makes it "scope" or "cut"; a new leak joins it only with its security todo.
    expect(Object.fromEntries(marked)).toEqual(KNOWN_LEAKS);
  });

  it("holds a person-only route to refusing anything but a person (AFK-1951)", () => {
    const routes = new Map(files.map((f) => [routeOf(f), readFileSync(f, "utf8")]));
    const loose = PERSON_ONLY_ROUTES.filter((r) => {
      const source = routes.get(r);
      const m = API_ROUTES[r];
      return !source || !(m?.POST || m?.PUT || m?.PATCH || m?.DELETE) || !/\bnotAPersonRefusal\(req\b/.test(source);
    });
    expect(loose).toEqual([]);
  });

  it("has an entry for every page", () => {
    // A route outside /api and /git answers as a page does: a copy's stand-in platform (AFK-10220).
    const handlers = walk(APP, "route.ts").filter((f) => !f.startsWith(join(APP, "api")) && !f.startsWith(join(APP, "git")));
    const pages = [...walk(APP, "page.tsx"), ...handlers].map(routeOf);
    expect(pages.filter((p) => !PAGES[p])).toEqual([]);
    expect(Object.keys(PAGES).filter((p) => !pages.includes(p))).toEqual([]);
  });

  it("names only params its route's path has", () => {
    const wrong: string[] = [];
    const rules = [
      ...Object.entries(API_ROUTES).flatMap(([pattern, methods]) => Object.values(methods).map((rule) => ({ pattern, rule: rule! }))),
      ...Object.entries(PAGES).map(([pattern, rule]) => ({ pattern, rule })),
    ];
    for (const { pattern, rule } of rules) {
      const param = "param" in rule.where ? rule.where.param : null;
      if (param && !pattern.includes(`[${param}]`)) wrong.push(`${pattern} names [${param}]`);
    }
    expect(wrong).toEqual([]);
  });

  it("matches a static segment over a dynamic one, and a catch-all last", () => {
    expect(ruleFor("POST", "/api/cells/join").rule?.where.at).toBe("machine");
    expect(ruleFor("DELETE", "/api/cells/c1").rule?.need).toBe("adminAll");
    expect(ruleFor("GET", "/git/globex/web.git/info/refs").rule?.where.at).toBe("git");
    expect(ruleFor("GET", "/p/globex/settings/client").rule?.where.at).toBe("settings");
    expect(ruleFor("GET", "/p/globex/backlog").rule?.need).toBe("byPage");
  });
});

/* ---------------------------------------------------------------------------
 * The walk: every route in the manifest, as each role, on a board of two
 * clients. Tom is a Viewer on Globex Website alone, Jo a Member there, Sam an
 * Admin there, and Ada an Admin at All clients.
 * ------------------------------------------------------------------------- */

const GLOBEX = "p-globex"; // Globex's product, the one Tom, Jo and Sam hold
const GLOBEX_CLIENT = "c-globex";
const OTHER = "p-till"; // Acme's, which none of them hold
const OTHER_CLIENT = "c-acme";

const sightOf = (role: ReachRole | null, all: ReachRole | null = null): Sight => ({
  all,
  clients: {},
  products: role ? { [GLOBEX]: role } : {},
});
const TOM = sightOf("viewer");
const JO = sightOf("member");
const SAM = sightOf("admin");
const ADA = sightOf(null, "admin");

/** Every thing a route can name resolves to GLOBEX's ("in") or Acme's ("out"), by its key. */
const lookups: Lookups = {
  async scopeOf(_kind: Thing, key: string): Promise<RoleScope | null> {
    if (key === "nothing") return null;
    if (key === GLOBEX_CLIENT) return { kind: "client", id: GLOBEX_CLIENT };
    if (key === OTHER_CLIENT) return { kind: "client", id: OTHER_CLIENT };
    return { kind: "product", id: key === "in" || key === GLOBEX ? GLOBEX : OTHER };
  },
  async home(sight) {
    return sight.products[GLOBEX] ? "/p/globex-website" : null;
  },
  async clientOf(productId) {
    return productId === GLOBEX ? GLOBEX_CLIENT : OTHER_CLIENT;
  },
};

/** A route pattern filled in: each dynamic segment with `key`, a catch-all with one segment. */
function fill(pattern: string, key: string): string {
  return pattern
    .replace(/\[\[\.\.\.[^\]]+\]\]/g, key)
    .replace(/\[\.\.\.[^\]]+\]/g, key)
    .replace(/\[[^\]]+\]/g, key);
}

/** The query a scoped read names, for a route whose scope is its query. */
function withQuery(pattern: string, path: string, key: string): URL {
  const url = new URL(`http://afk.test${path}`);
  const rule = Object.values(API_ROUTES[pattern] ?? {})[0] ?? PAGES[pattern];
  const at = rule?.where.at;
  if (at === "query" || at === "queryOwner") url.searchParams.set("product", key);
  if (at === "queryScope") url.searchParams.set("scope", `product:${key}`);
  if (rule?.where.at === "byQuery") url.searchParams.set(rule.where.query, key);
  return url;
}

async function verdict(method: string, pattern: string, key: string, sight: Sight) {
  const path = fill(pattern, pattern.startsWith("/git/") ? `${key}/web.git` : key);
  return decide(method, withQuery(pattern, path, key), sight, lookups);
}

describe("every route as each role (AFK-1039)", () => {
  const routes = Object.entries(API_ROUTES).flatMap(([pattern, methods]) =>
    Object.entries(methods).map(([method, rule]) => ({ pattern, method, rule: rule! })),
  );

  it("refuses a Viewer on one product everything outside it, through every route and the git remote", async () => {
    const reached: string[] = [];
    for (const { pattern, method, rule } of routes) {
      // A route that checks its body or cuts its rows does so itself; the next tests drive those.
      if (rule.where.at === "body" || rule.where.at === "cut" || rule.where.at === "anyone") continue;
      if ((await verdict(method, pattern, "out", TOM)).ok === true) reached.push(`${method} ${pattern}`);
    }
    expect(reached).toEqual([]);
  });

  it("lets a Viewer read their own product, and change nothing there", async () => {
    const wrong: string[] = [];
    for (const { pattern, method, rule } of routes) {
      if (["body", "cut", "anyone", "machine", "all"].includes(rule.where.at)) continue;
      const ok = (await verdict(method, pattern, "in", TOM)).ok === true;
      // A Viewer reads, and nothing else; Spend, Metrics and the managers are a Member's.
      if (ok !== (rule.need === "read")) wrong.push(`${method} ${pattern}: ${ok ? "let through" : "refused"}`);
    }
    expect(wrong).toEqual([]);
  });

  it("lets a Member steer their product but change none of its Settings", async () => {
    const wrong: string[] = [];
    for (const { pattern, method, rule } of routes) {
      if (["body", "cut", "anyone", "machine", "all"].includes(rule.where.at)) continue;
      const ok = (await verdict(method, pattern, "in", JO)).ok === true;
      if (ok !== (rule.need === "read" || rule.need === "steer")) wrong.push(`${method} ${pattern}: ${ok ? "let through" : "refused"}`);
    }
    expect(wrong).toEqual([]);
    expect((await verdict("PATCH", "/api/products/[id]", "in", JO)).ok).toBe(false);
    expect((await verdict("PATCH", "/api/products/[id]/spend-ceiling", "in", JO)).ok).toBe(false);
    expect((await verdict("POST", "/api/products/[id]/repos/push", "in", JO)).ok).toBe(false);
  });

  it("lets an Admin of the product change it, and nothing at All clients", async () => {
    const wrong: string[] = [];
    for (const { pattern, method, rule } of routes) {
      if (["body", "cut", "anyone", "machine"].includes(rule.where.at)) continue;
      const ok = (await verdict(method, pattern, "in", SAM)).ok === true;
      const expected = rule.where.at === "all" ? false : rule.need !== "adminAll";
      if (ok !== expected) wrong.push(`${method} ${pattern}: ${ok ? "let through" : "refused"}`);
    }
    expect(wrong).toEqual([]);
  });

  it("lets an Admin at All clients reach every person's route, and no machine's", async () => {
    const wrong: string[] = [];
    for (const { pattern, method, rule } of routes) {
      const ok = (await verdict(method, pattern, "out", ADA)).ok === true;
      if (ok !== (rule.where.at !== "machine")) wrong.push(`${method} ${pattern}`);
    }
    expect(wrong).toEqual([]);
  });

  it("refuses a Viewer's message, and a Member's change to Settings", async () => {
    expect(await verdict("POST", "/api/sessions/[id]/message", "in", TOM)).toMatchObject({ ok: false, reason: expect.stringMatching(/Viewer reads/) });
    expect((await verdict("POST", "/api/sessions/[id]/message", "in", JO)).ok).toBe(true);
    expect((await verdict("PATCH", "/api/cells/[id]", "in", SAM)).ok).toBe(false);
  });

  it("never widens a scoped read naming nothing to All clients", async () => {
    const url = new URL("http://afk.test/api/overview?product=nothing");
    expect((await decide("GET", url, TOM, lookups)).ok).toBe(false);
    expect((await decide("GET", new URL("http://afk.test/api/overview"), TOM, lookups)).ok).toBe(false);
    expect((await decide("GET", new URL("http://afk.test/api/overview"), ADA, lookups)).ok).toBe(true);
  });

  it("refuses an API route the manifest doesn't name, and passes a page it doesn't (Next's 404)", async () => {
    expect((await decide("GET", new URL("http://afk.test/api/nope"), ADA, lookups)).ok).toBe(false);
    expect((await decide("GET", new URL("http://afk.test/nope/deeper"), TOM, lookups)).ok).toBe(true);
  });
});

describe("every page as each role (AFK-1039)", () => {
  const page = (path: string, sight: Sight) => decide("GET", new URL(`http://afk.test${path}`), sight, lookups);

  it("takes someone with no role at All clients from an All page to their own scope's", async () => {
    expect(await page("/", TOM)).toEqual({ ok: "redirect", to: "/p/globex-website" });
    expect(await page("/backlog", TOM)).toEqual({ ok: "redirect", to: "/p/globex-website/backlog" });
    expect((await page("/backlog", ADA)).ok).toBe(true);
  });

  it("gives a Viewer the work pages of their product, and none of a Member's", async () => {
    for (const p of ["/p/in", "/p/in/inbox", "/p/in/backlog", "/p/in/activity", "/p/in/explorations", "/p/in/docs", "/p/in/todos", "/p/in/todos/X-1", "/sessions/in", "/todos/in", "/docs/in", "/designs/in"]) {
      expect([p, (await page(p, TOM)).ok]).toEqual([p, true]);
    }
    for (const p of ["/p/in/spend", "/p/in/metrics", "/p/in/product-manager", "/p/in/settings"]) {
      expect([p, (await page(p, TOM)).ok]).toEqual([p, false]);
    }
    for (const p of ["/p/out", "/p/out/backlog", "/sessions/out", "/todos/out", "/docs/out", "/designs/out", "/c/c-acme", "/c/c-globex"]) {
      expect([p, (await page(p, TOM)).ok]).toEqual([p, false]);
    }
  });

  it("gives a Member their product's Settings, and not its client's or All clients'", async () => {
    expect((await page("/p/in/settings", JO)).ok).toBe(true);
    expect((await page("/p/in/settings/client", JO)).ok).toBe(false);
    expect((await page("/p/in/settings/all", JO)).ok).toBe(false);
    expect((await page("/p/in/settings/all", ADA)).ok).toBe(true);
  });
});

/* ---------------------------------------------------------------------------
 * An id encoded twice (AFK-1155): `/api/todos/%2541FK-1/sessions` reaches the
 * manifest as `%41FK-1`, which names no todo. A route that decoded it again
 * would act on `AFK-1`, so the gate refuses a key it can't find to anyone who
 * can't act at All clients, and no route or page decodes its params again.
 * ------------------------------------------------------------------------- */

describe("an id encoded twice (AFK-1155)", () => {
  /** Only the keys the board has resolve; anything else names nothing, as the store's lookups do. */
  const strict: Lookups = {
    ...lookups,
    async scopeOf(kind, key) {
      return ["in", "out", GLOBEX, OTHER, GLOBEX_CLIENT, OTHER_CLIENT].includes(key) ? lookups.scopeOf(kind, key) : null;
    },
  };
  /** Acme's key, "out", encoded twice: the path carries `%256Fut`, which decodes once to `%6Fut`. */
  const TWICE = "%256Fut";
  const ONCE = "%6Fut";
  const KEYED = new Set(["all", "anyone", "machine", "body", "cut"]);

  function twice(pattern: string): URL {
    const path = fill(pattern, pattern.startsWith("/git/") ? `${TWICE}/web.git` : TWICE);
    return withQuery(pattern, path, ONCE);
  }

  const entries = [
    ...Object.entries(API_ROUTES).flatMap(([pattern, methods]) =>
      Object.entries(methods).map(([method, rule]) => ({ pattern, method, rule: rule! })),
    ),
    ...Object.entries(PAGES).map(([pattern, rule]) => ({ pattern, method: "GET", rule })),
  ].filter(({ rule }) => !KEYED.has(rule.where.at));

  it("drives a route or page for every kind of key the manifest looks up", () => {
    const kinds = new Set(entries.map(({ rule }) => rule.where.at));
    expect(entries.length).toBeGreaterThan(100);
    for (const k of ["todo", "epic", "design", "session", "doc", "product", "client", "settings", "git", "query", "byQuery"]) expect(kinds).toContain(k);
  });

  it("refuses every parametrised route and page to a Viewer, a Member and an Admin of another product", async () => {
    const reached: string[] = [];
    for (const sight of [TOM, JO, SAM]) {
      for (const { pattern, method, rule } of entries) {
        if ((await decide(method, twice(pattern), sight, strict)).ok !== false) reached.push(`${method} ${pattern}`);
      }
    }
    expect(reached).toEqual([]);
  });

  it("refuses a Viewer of one client starting a Do on another's todo by its ref encoded twice", async () => {
    const url = new URL("http://afk.test/api/todos/%2541CME-1/sessions");
    expect(await decide("POST", url, sightOf("viewer"), strict)).toMatchObject({ ok: false });
    expect(await decide("POST", url, { all: null, clients: { [GLOBEX_CLIENT]: "admin" }, products: {} }, strict)).toMatchObject({ ok: false });
  });

  it("lets a key that names nothing through to its route's 404 only for someone who may act at All clients", async () => {
    const url = new URL("http://afk.test/api/todos/NOPE-1/sessions");
    expect((await decide("POST", url, ADA, strict)).ok).toBe(true);
    expect((await decide("GET", new URL("http://afk.test/api/todos/NOPE-1/spend"), sightOf(null, "viewer"), strict)).ok).toBe(true);
    expect((await decide("POST", url, sightOf(null, "viewer"), strict)).ok).toBe(false);
  });

  it("has no route or page decode its params a second time", () => {
    const again = [...walk(APP, "route.ts"), ...walk(APP, "page.tsx"), ...walk(APP, "layout.tsx")]
      .filter((file) => /decodeURIComponent\(/.test(readFileSync(file, "utf8")))
      .map((file) => relative(APP, file));
    expect(again).toEqual([]);
  });
});

/* ---------------------------------------------------------------------------
 * The query a route reads (AFK-1156): the gate checks the parameters its
 * rule names, so a route that reads a scope from any other one acts where the
 * gate never looked. `/api/alert-sources` checked `product=` and read
 * `productId=`; `/api/explorations` read `session=` unchecked.
 * ------------------------------------------------------------------------- */

describe("the query each route reads is the one its rule checks (AFK-1156)", () => {
  /** A query parameter whose value names something with a scope of its own. */
  const SCOPED = new Set([
    "product", "productId", "client", "clientId", "todo", "todoId", "session", "sessionId", "epic", "epicId",
    "design", "designId", "doc", "docId", "question", "scope", "owner", "id", "ref", "candidate", "asset", "slide",
  ]);
  /** A route that reads a scoped parameter its rule doesn't name, checking it itself: which, and how. */
  const CHECKS_ITSELF: Record<string, { reads: string[]; how: RegExp }> = {
    // Refused before the memo unless the person reads that session's scope, and cut by sight after it.
    "/api/explorations": { reads: ["session"], how: /scopeOfSession\(named\)[\s\S]*sight: explorationsFor/ },
    // A need is cut only from the path's own todo, which the manifest checks.
    "/api/todos/[id]/needs": { reads: ["ref"], how: /removeTodoNeed\([^,]+, todo\.id, ref\)/ },
  };

  /** The parameters a route's source reads, by name: `searchParams.get("x")`, `params.get("x")`, a `list("x")` of them, and `readScope`'s. */
  function readsOf(source: string): string[] {
    const names = new Set<string>();
    const receiver = /\b(?:searchParams|search|params|query|q|sp)\.(?:get|getAll|has)\(\s*["']([\w-]+)["']\s*\)/g;
    for (const m of source.matchAll(receiver)) names.add(m[1]);
    for (const m of source.matchAll(/\blist\(\s*["']([\w-]+)["']\s*\)/g)) names.add(m[1]);
    if (/\breadScope\(/.test(source)) ["product", "client"].forEach((n) => names.add(n));
    return [...names];
  }

  /** The parameters a rule checks, or every one where it checks no scope from the query at all. */
  function checked(where: Rule["where"]): Set<string> | "any" {
    switch (where.at) {
      case "query":
        return new Set(["product", "client"]);
      case "queryScope":
      case "byQuery":
        return new Set([where.query]);
      case "queryOwner":
        return new Set(["todo", "epic", "session", "product", "client"]);
      // All clients, a machine's, and a cut that sends each person only their rows, whatever the query.
      case "all":
      case "machine":
      case "cut":
        return "any";
      default:
        return new Set();
    }
  }

  /**
   * A route's source by method: from each method's export to the next one's.
   * What comes before the first (helpers, a shared reader) is every method's.
   */
  function byMethod(source: string): Record<string, string> {
    const at = METHODS.flatMap((m) => {
      const found = new RegExp(`export\\s+(const|async\\s+function|function)\\s+${m}\\b`).exec(source);
      return found ? [{ m, i: found.index }] : [];
    }).sort((a, b) => a.i - b.i);
    const shared = source.slice(0, at[0]?.i ?? source.length);
    return Object.fromEntries(at.map(({ m, i }, k) => [m, shared + source.slice(i, at[k + 1]?.i ?? source.length)]));
  }

  const files = [...walk(join(APP, "api"), "route.ts"), ...walk(join(APP, "git"), "route.ts")];

  it("finds the parameters routes read", () => {
    const read = (route: string) => readsOf(readFileSync(join(APP, route.slice(1), "route.ts"), "utf8"));
    expect(read("/api/alert-sources")).toEqual(["product"]);
    expect(read("/api/explorations")).toEqual(expect.arrayContaining(["session", "product", "client"]));
    expect(read("/api/overview")).toEqual(expect.arrayContaining(["product", "client"]));
  });

  it("reads no scoped parameter its rule doesn't check, save where the route checks it itself", () => {
    const unchecked: string[] = [];
    for (const file of files) {
      const route = routeOf(file);
      const sources = byMethod(readFileSync(file, "utf8"));
      const own = CHECKS_ITSELF[route];
      for (const [method, rule] of Object.entries(API_ROUTES[route] ?? {})) {
        const ok = checked(rule!.where);
        if (ok === "any") continue;
        for (const name of readsOf(sources[method] ?? "").filter((n) => SCOPED.has(n))) {
          if (ok.has(name) || own?.reads.includes(name)) continue;
          unchecked.push(`${method} ${route} reads ${name}=`);
        }
      }
    }
    expect(unchecked).toEqual([]);
  });

  it("holds a route that checks a parameter itself to the check", () => {
    for (const [route, { how }] of Object.entries(CHECKS_ITSELF)) {
      expect([route, how.test(readFileSync(join(APP, route.slice(1), "route.ts"), "utf8"))]).toEqual([route, true]);
    }
  });

  it("refuses a one-product Viewer another product's alert sources, Overview, Spend and Metrics", async () => {
    for (const path of ["/api/alert-sources", "/api/overview", "/api/spend", "/api/metrics"]) {
      for (const query of ["", "?productId=out", "?product=out", "?product=in,out", "?product=nothing", "?client=c-acme"]) {
        expect([path + query, (await decide("GET", new URL(`http://afk.test${path}${query}`), TOM, lookups)).ok]).toEqual([path + query, false]);
      }
    }
    expect((await decide("GET", new URL("http://afk.test/api/alert-sources?product=in"), TOM, lookups)).ok).toBe(true);
  });
});

// AFK-4951: a landing's own read, gated `read` at its product by the `landing` kind, as a todo's landing is.
describe("a landing's read", () => {
  it("is a Viewer's read at the landing's product, refused outside it and for an id no landing has", async () => {
    expect(API_ROUTES["/api/landings/[id]"].GET).toEqual({ need: "read", where: { at: "landing", param: "id" }, rows: "scope" });
    expect((await decide("GET", new URL("http://afk.test/api/landings/in"), TOM, lookups)).ok).toBe(true);
    expect((await decide("GET", new URL("http://afk.test/api/landings/out"), TOM, lookups)).ok).toBe(false);
    expect((await decide("GET", new URL("http://afk.test/api/landings/nothing"), TOM, lookups)).ok).toBe(false);
  });

  // AFK-4953: Activity's region reads a landing by its id, so a todo's own landing read is gone.
  it("has no read of a todo's landing beside it", () => {
    expect(Object.keys(API_ROUTES)).not.toContain("/api/todos/[id]/landing");
  });

  // AFK-4952: the landing's own page is gated as its read is.
  it("opens the landing's page to a Viewer at its product alone", async () => {
    expect(PAGES["/landings/[id]"]).toEqual({ need: "read", where: { at: "landing", param: "id" } });
    expect((await decide("GET", new URL("http://afk.test/landings/in"), TOM, lookups)).ok).toBe(true);
    expect((await decide("GET", new URL("http://afk.test/landings/out"), TOM, lookups)).ok).toBe(false);
    expect((await decide("GET", new URL("http://afk.test/landings/nothing"), TOM, lookups)).ok).toBe(false);
  });
});

/**
 * Proof session's own rule (AFK-13307, the Security standard's amendment
 * AFK-13643): where a person needs Admin at All clients for a replay's
 * fixture setting, the fixture identity needs Admin of the thing's scope,
 * and only where the proxy names it.
 */
describe("a rule's fixture, Proof session's in its place", () => {
  /** As `copyDriverSight` makes it, here over Globex alone: a Member at All clients, Admin of the board's clients and products. */
  const PROOF: Sight = { all: "member", clients: { [GLOBEX_CLIENT]: "admin" }, products: { [GLOBEX]: "admin" } };
  const at = (method: string, path: string, sight: Sight, fixture: boolean) => decide(method, new URL(`http://afk.test${path}`), sight, lookups, fixture);

  it("lets Proof session pin a todo, set its Tools row and check an account on a product it is Admin of, and nobody else by it", async () => {
    for (const path of ["/api/todos/in/account", "/api/todos/in/tools"]) {
      expect([path, (await at("PATCH", path, PROOF, true)).ok, (await at("PATCH", path, PROOF, false)).ok]).toEqual([path, true, false]);
      // Another client's todo, which its sight doesn't hold.
      expect((await at("PATCH", path.replace("/in/", "/out/"), PROOF, true)).ok).toBe(false);
      // A product's Admin as a person stays refused, and an Admin at All clients passes either way.
      expect([(await at("PATCH", path, SAM, false)).ok, (await at("PATCH", path, ADA, false)).ok, (await at("PATCH", path, ADA, true)).ok]).toEqual([false, true, true]);
    }
    // A Check's account names no scope, so its route holds Proof session to an account a client of its sight may run on.
    for (const m of ["POST", "GET"]) {
      expect([m, (await at(m, "/api/accounts/a1/check", PROOF, true)).ok, (await at(m, "/api/accounts/a1/check", PROOF, false)).ok]).toEqual([m, true, false]);
    }
  });

  it("lets Proof session bind, change and stop a use on a product of its sight's clients alone, by the product's own Admin rule (AFK-13709)", async () => {
    for (const [method, path] of [["POST", "/api/products/in/connections"], ["PATCH", "/api/products/in/connections/u1"], ["DELETE", "/api/products/in/connections/u1"]]) {
      expect([method, path, (await at(method, path, PROOF, true)).ok, (await at(method, path.replace("/in/", "/out/"), PROOF, true)).ok]).toEqual([method, path, true, false]);
    }
    // The read the Do picks a connection from is a Member's, whose route sends the client's connections to the product's Admin alone.
    expect((await at("GET", "/api/products/in/connections", PROOF, true)).ok).toBe(true);
  });

  it("puts a fixture only on a route and method the proxy names Proof session for, never asking for less than Admin", () => {
    const withFixture = Object.entries(API_ROUTES).flatMap(([route, methods]) =>
      Object.entries(methods as Record<string, Rule>).filter(([, rule]) => rule.fixture).map(([method, rule]) => ({ route, method, rule: rule.fixture! })),
    );
    expect(withFixture.map((f) => `${f.method} ${f.route}`).sort()).toEqual(["GET /api/accounts/[id]/check", "GET /api/proof-session/records", "PATCH /api/todos/[id]/account", "PATCH /api/todos/[id]/tools", "POST /api/accounts/[id]/check"]);
    for (const f of withFixture) {
      expect([f.route, namesProofSession(f.route.replace(/\[[^\]]+\]/g, "x"), f.method), f.rule.need]).toEqual([f.route, true, "admin"]);
    }
  });
});

/* ---------------------------------------------------------------------------
 * A client's teams (AFK-14294, the Security standard's *Routes* and *Scopes*
 * as AFK-14291 amended them). Jo holds a role only at Globex's product; a
 * team is its client's, and "t-globex" is held by Jo, "t-other" by nobody.
 * ------------------------------------------------------------------------- */

describe("a client's teams, its Inbox and the `addressed` need (AFK-14294)", () => {
  // Each client and team by its key: Globex's team is held by Jo.
  const CLIENTS: Record<string, RoleScope> = {
    "client:globex": { kind: "client", id: GLOBEX_CLIENT },
    [`client:${GLOBEX_CLIENT}`]: { kind: "client", id: GLOBEX_CLIENT },
    "client:acme": { kind: "client", id: OTHER_CLIENT },
    [`client:${OTHER_CLIENT}`]: { kind: "client", id: OTHER_CLIENT },
    "team:t-globex": { kind: "client", id: GLOBEX_CLIENT },
    "team:t-other": { kind: "client", id: OTHER_CLIENT },
  };
  const teamLookups = (person: string | null): Lookups => ({
    ...lookups,
    scopeOf: async (kind: Thing, key: string) => CLIENTS[`${kind}:${key}`] ?? lookups.scopeOf(kind, key),
    ...(person ? { holds: async (teamId: string) => `${person}:${teamId}` === "jo:t-globex" } : {}),
  });
  const ask = (method: string, path: string, sight: Sight, person: string | null = null) =>
    decide(method, new URL(`http://afk.test${path}`), sight, teamLookups(person));
  const CLIENT_VIEWER: Sight = { all: null, clients: { [GLOBEX_CLIENT]: "viewer" }, products: {} };
  const CLIENT_MEMBER: Sight = { all: null, clients: { [GLOBEX_CLIENT]: "member" }, products: {} };
  const CLIENT_ADMIN: Sight = { all: null, clients: { [GLOBEX_CLIENT]: "admin" }, products: {} };

  it("opens a client's Teams, each record and its Inbox to a role at any of its products, and none of its other pages", async () => {
    for (const path of ["/c/globex/teams", "/c/globex/teams/t-globex", "/c/globex/inbox"]) {
      expect([path, (await ask("GET", path, TOM)).ok]).toEqual([path, true]);
    }
    for (const path of ["/api/clients/globex/teams", "/api/teams/t-globex", `/api/inbox/history?client=${GLOBEX_CLIENT}&product=${GLOBEX}`]) {
      expect([path, (await ask("GET", path, TOM)).ok]).toEqual([path, true]);
    }
    for (const path of ["/c/globex", "/c/globex/activity", "/c/globex/explorations", "/c/globex/docs", "/c/globex/releases", "/c/globex/spend", "/c/globex/settings", "/api/clients/globex", "/api/clients/globex/landscape"]) {
      expect([path, (await ask("GET", path, JO)).ok]).toEqual([path, false]);
    }
    // Another client's, where no role of theirs is, stays shut.
    for (const path of ["/c/acme/teams", "/c/acme/inbox", "/api/clients/acme/teams", "/api/teams/t-other", `/api/inbox/history?client=${OTHER_CLIENT}`]) {
      expect([path, (await ask("GET", path, TOM)).ok]).toEqual([path, false]);
    }
  });

  it("refuses a product-only reader a client's History that names a product of the client they don't hold", async () => {
    expect((await ask("GET", `/api/inbox/history?client=${GLOBEX_CLIENT}&product=${GLOBEX},${OTHER}`, TOM)).ok).toBe(false);
  });

  it("lets whoever steers at the client add a team and name its holder, an Admin alone remove one or tie its products", async () => {
    const asks: [string, string, Sight, string | null, boolean][] = [
      ["POST", "/api/clients/globex/teams", CLIENT_MEMBER, null, true],
      ["POST", "/api/clients/globex/teams", CLIENT_VIEWER, null, false],
      ["POST", "/api/clients/globex/teams", JO, "jo", false],
      ["PUT", "/api/teams/t-globex/holder", CLIENT_MEMBER, null, true],
    ];
    const answers = await Promise.all(asks.map(async ([method, path, sight, person]) => (await ask(method, path, sight, person)).ok === true));
    expect(answers).toEqual(asks.map((a) => a[4]));
    for (const [method, path] of [["DELETE", "/api/teams/t-globex"], ["POST", "/api/teams/t-globex/products"]]) {
      expect([method, (await ask(method, path, CLIENT_MEMBER)).ok, (await ask(method, path, CLIENT_ADMIN)).ok]).toEqual([method, false, true]);
    }
  });

  it("lets a team's holder edit its record whatever their role, and nobody else below steer", async () => {
    for (const [method, path] of [["PATCH", "/api/teams/t-globex"], ["POST", "/api/teams/t-globex/notes"]]) {
      const ok = async (sight: Sight, person: string | null, at = path) => (await ask(method, at, sight, person)).ok === true;
      // Jo holds it with a role only at Globex's product, and a Viewer at the client holds it too where the store says so;
      // a Viewer who holds no team, anyone the proxy named no person, and the holder on another team are refused.
      const got = [await ok(JO, "jo"), await ok(CLIENT_VIEWER, "jo"), await ok(CLIENT_VIEWER, "tom"), await ok(CLIENT_VIEWER, null), await ok(JO, "jo", path.replace("t-globex", "t-other"))];
      expect([path, got]).toEqual([path, [true, true, false, false, false]]);
    }
    // Naming its holder, tying its products and removing it are never the holder's as such.
    for (const [method, path] of [["PUT", "/api/teams/t-globex/holder"], ["POST", "/api/teams/t-globex/products"], ["DELETE", "/api/teams/t-globex"]]) {
      expect([method, path, (await ask(method, path, JO, "jo")).ok]).toEqual([method, path, false]);
    }
  });

  // AFK-14780: the team's row still names Jo, but `addressed` admits the holder only while they hold a role under its client.
  it("refuses a team's holder once they hold no role under its client, whatever they hold elsewhere", async () => {
    const ACME_MEMBER: Sight = { all: null, clients: { [OTHER_CLIENT]: "member" }, products: {} };
    const GUEST_AT_ACME: Sight = { all: null, clients: {}, products: {}, guest: [OTHER_CLIENT] };
    const ACME_PRODUCT: Sight = { all: null, clients: {}, products: { [OTHER]: "admin" } };
    const GUEST_HERE: Sight = { all: null, clients: {}, products: {}, guest: [GLOBEX_CLIENT] };
    const paths: [string, string][] = [["PATCH", "/api/teams/t-globex"], ["POST", "/api/teams/t-globex/notes"], ["POST", "/api/teams/t-globex/raises"], ["POST", "/api/teams/t-globex/answers"], ["POST", "/api/teams/t-globex/conversations"], ["POST", "/api/teams/t-globex/conversations/c-1/read"]];
    for (const [method, path] of paths) {
      const ok = async (sight: Sight) => (await ask(method, path, sight, "jo")).ok === true;
      // Removed from Globex but a Member at Acme; Guest at Acme with Globex's seat gone; a role only at Acme's product.
      // Then still admitted: a role at Globex's product, a Viewer at Globex, and Admin at All clients.
      const got = [await ok(ACME_MEMBER), await ok(GUEST_AT_ACME), await ok(ACME_PRODUCT), await ok(JO), await ok(CLIENT_VIEWER), await ok(ADA)];
      expect([method, path, got]).toEqual([method, path, [false, false, false, true, true, true]]);
      // Guest at Globex itself is the Guest's own presses' to decide (AFK-14304), never `addressed`'s, before and after.
      expect([method, path, await ok(GUEST_HERE)]).toEqual([method, path, false]);
    }
  });

  // AFK-14296: the team's Inbox item's presses are its holder's whatever their role, and an Admin's of its client, nobody else's.
  it("lets a team's holder and its client's Admins raise and answer its requests, and nobody else", async () => {
    for (const path of ["/api/teams/t-globex/raises", "/api/teams/t-globex/answers"]) {
      const ok = async (sight: Sight, person: string | null, at = path) => (await ask("POST", at, sight, person)).ok === true;
      // Jo holds it with a role only at Globex's product; a Viewer at the client holding it; an Admin; then a Member
      // at the client who holds nothing, a Viewer who holds nothing, no person, and the holder on another team.
      const got = [
        await ok(JO, "jo"),
        await ok(CLIENT_VIEWER, "jo"),
        await ok(CLIENT_ADMIN, null),
        await ok(CLIENT_MEMBER, "tom"),
        await ok(CLIENT_VIEWER, "tom"),
        await ok(CLIENT_VIEWER, null),
        await ok(JO, "jo", path.replace("t-globex", "t-other")),
      ];
      expect([path, got]).toEqual([path, [true, true, true, false, false, false, false]]);
    }
    // The brief reads as the team does: a role at any of the client's products, and nobody at another client.
    expect([(await ask("GET", "/api/teams/t-globex/brief", TOM)).ok, (await ask("GET", "/api/teams/t-other/brief", TOM)).ok]).toEqual([true, false]);
  });

  it("keeps `under` to the client's Teams and Inbox, and `addressed` to a team's own routes", () => {
    const under = [
      ...Object.entries(API_ROUTES).flatMap(([p, ms]) => Object.entries(ms as Record<string, Rule>).filter(([, r]) => r.under).map(([m]) => `${m} ${p}`)),
      ...Object.entries(PAGES).filter(([, r]) => r.under).map(([p]) => p),
    ];
    expect(under.sort()).toEqual(["/c/[client]/teams", "/c/[client]/teams/[team]", "GET /api/clients/[id]/teams", "GET /api/inbox/history", "GET /api/teams/[id]", "GET /api/teams/[id]/brief"]);
    const addressed = Object.entries(API_ROUTES).flatMap(([p, ms]) => Object.entries(ms as Record<string, Rule>).filter(([, r]) => r.addressed).map(([m, r]) => ({ at: `${m} ${p}`, where: r.where.at })));
    expect(addressed.map((a) => a.at).sort()).toEqual(["PATCH /api/teams/[id]", "POST /api/teams/[id]/answers", "POST /api/teams/[id]/conversations", "POST /api/teams/[id]/conversations/[conversation]/read", "POST /api/teams/[id]/notes", "POST /api/teams/[id]/raises"]);
    for (const a of addressed) {
      expect(a.where).toBe("team");
      expect(PERSON_ONLY_ROUTES).toContain(a.at.split(" ")[1]);
    }
  });
});

/* ---------------------------------------------------------------------------
 * A Guest (AFK-14304, the Security standard's *Routes*): Maria holds Guest at
 * Acme and nothing else. Every route and page refuses her, but an `anyone`
 * route, the Inbox's page and reads at Acme, and a route marked `own` on a
 * thing the store says is hers ("mine"; "out" is anyone else's).
 * ------------------------------------------------------------------------- */

describe("a Guest, below `read` on every route (AFK-14304)", () => {
  const MARIA: Sight = { all: null, clients: {}, products: {}, guest: [OTHER_CLIENT] };
  const guestLookups: Lookups = {
    ...lookups,
    scopeOf: async (kind, key) => (kind === "client" && (key === "acme" || key === OTHER_CLIENT) ? { kind: "client", id: OTHER_CLIENT } : kind === "team" ? { kind: "client", id: OTHER_CLIENT } : lookups.scopeOf(kind, key)),
    guestOwns: async (_kind, key) => key === "mine",
    async home(sight) {
      return sight.guest?.includes(OTHER_CLIENT) ? "/c/acme" : null;
    },
  };
  const as = (method: string, path: string, sight: Sight = MARIA) => decide(method, new URL(`http://afk.test${path}`), sight, guestLookups);
  const routes = Object.entries(API_ROUTES).flatMap(([pattern, methods]) =>
    Object.entries(methods).map(([method, rule]) => ({ pattern, method, rule: rule! })),
  );

  /** Whether the gate should let Maria through a rule, on her own item (`mine`) or another's. */
  function guestExpected(rule: (typeof routes)[number]["rule"], key: string): boolean {
    if (rule.where.at === "anyone") return true;
    if (rule.guest === "inbox") return rule.where.at === "cut";
    return rule.guest === "own" && key === "mine";
  }

  /** Every route and method the gate decides for Maria otherwise than `guestExpected`. */
  async function guestWalk(): Promise<string[]> {
    const wrong: string[] = [];
    for (const { pattern, method, rule } of routes) {
      for (const key of ["mine", "out"]) {
        const path = fill(pattern, pattern.startsWith("/git/") ? `${key}/web.git` : key);
        const ok = (await decide(method, withQuery(pattern, path, key), MARIA, guestLookups)).ok === true;
        if (ok !== guestExpected(rule, key)) wrong.push(`${method} ${pattern} as ${key}: ${ok ? "let through" : "refused"}`);
      }
    }
    return wrong;
  }

  it("walks every route and method: only `anyone`, her Inbox's reads and her own items let her through", async () => {
    expect(await guestWalk()).toEqual([]);
  });

  it("walks every page: refused at every scope, but her Inbox at her Guest client, and an All page sends her there", async () => {
    const reached: string[] = [];
    for (const [pattern, rule] of Object.entries(PAGES)) {
      // A page anyone signed in reaches (no-role, refused, link) admits her as one holding no role.
      if (rule.where.at === "anyone") continue;
      for (const key of ["mine", "out", "acme"]) {
        const got = await as("GET", fill(pattern, key));
        if (got.ok === true) reached.push(`${pattern} as ${key}`);
      }
    }
    // The client's `[page]` filled with its key names no Inbox, so nothing here lets her through.
    expect(reached).toEqual([]);
    expect((await as("GET", "/c/acme/inbox")).ok).toBe(true);
    for (const path of ["/c/acme", "/c/acme/teams", "/c/acme/teams/t-1", "/c/acme/activity", "/c/acme/docs", "/c/globex/inbox", "/p/out/inbox", "/p/out/todos/ACME-1", "/todos/ACME-1"]) {
      expect([path, (await as("GET", path)).ok]).toEqual([path, false]);
    }
    expect(await as("GET", "/")).toEqual({ ok: "redirect", to: "/c/acme/inbox" });
    expect(await as("GET", "/inbox")).toEqual({ ok: "redirect", to: "/c/acme/inbox" });
  });

  it("reads her Inbox's History at her Guest client alone", async () => {
    expect((await as("GET", `/api/inbox/history?client=${OTHER_CLIENT}&product=`)).ok).toBe(true);
    expect((await as("GET", `/api/inbox/history?client=${GLOBEX_CLIENT}&product=`)).ok).toBe(false);
    expect((await as("GET", `/api/inbox/history?client=${OTHER_CLIENT}&product=${OTHER}`)).ok).toBe(false);
    expect((await as("GET", "/api/inbox/history")).ok).toBe(false);
  });

  it("lets a role elsewhere decide where it reaches, and Guest add nothing past her own items", async () => {
    // Maria also a Viewer of Globex's product: she reads it, and at Acme is still only a Guest.
    const both: Sight = { ...MARIA, products: { [GLOBEX]: "viewer" } };
    expect((await as("GET", "/p/in/todos", both)).ok).toBe(true);
    expect((await as("PATCH", "/api/todos/out", both)).ok).toBe(false);
    expect((await as("PATCH", "/api/todos/mine", both)).ok).toBe(true);
  });

  it("holds a team she holds to the Guest's presses: never its record's other routes", async () => {
    const holding: Lookups = { ...guestLookups, holds: async () => true };
    const ok = async (method: string, path: string) => (await decide(method, new URL(`http://afk.test${path}`), MARIA, holding)).ok === true;
    // `addressed` admits a team's holder whatever their role, but a Guest only where the route is also hers (`own`): filing a conversation and reading one again too (AFK-14460).
    expect(await ok("POST", "/api/teams/out/notes")).toBe(false);
    expect(await ok("POST", "/api/teams/out/raises")).toBe(false);
    expect(await ok("POST", "/api/teams/mine/raises")).toBe(true);
    expect(await ok("PUT", "/api/teams/mine/holder")).toBe(false);
    expect(await ok("POST", "/api/teams/mine/guests")).toBe(false);
    expect(await ok("POST", "/api/teams/mine/conversations")).toBe(true);
    expect(await ok("POST", "/api/teams/mine/conversations/c-1/read")).toBe(true);
    expect(await ok("POST", "/api/teams/out/conversations")).toBe(false);
    expect(await ok("POST", "/api/teams/out/conversations/c-1/read")).toBe(false);
  });

  it("marks `own` only on the presses and reads the Security standard lets a Guest make", () => {
    const own = Object.entries(API_ROUTES).flatMap(([p, ms]) => Object.entries(ms as Record<string, Rule>).filter(([, r]) => r.guest === "own").map(([m]) => `${m} ${p}`));
    expect(own.sort()).toEqual([
      "GET /api/teams/[id]/brief",
      "GET /api/todos/[id]/guest",
      "PATCH /api/teams/[id]",
      "PATCH /api/todos/[id]",
      "POST /api/questions/[id]/answer",
      "POST /api/teams/[id]/answers",
      "POST /api/teams/[id]/conversations",
      "POST /api/teams/[id]/conversations/[conversation]/read",
      "POST /api/teams/[id]/raises",
      "POST /api/todos/[id]/send-back",
    ]);
    const inbox = [
      ...Object.entries(API_ROUTES).flatMap(([p, ms]) => Object.entries(ms as Record<string, Rule>).filter(([, r]) => r.guest === "inbox").map(([m]) => `${m} ${p}`)),
      ...Object.entries(PAGES).filter(([, r]) => r.guest).map(([p]) => p),
    ];
    expect(inbox.sort()).toEqual(["GET /api/inbox", "GET /api/inbox/history", "GET /api/status"]);
  });
});
