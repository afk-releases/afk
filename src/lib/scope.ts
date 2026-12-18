import { type NavTree } from "./domain/chrome-status";
import { ROLE_JOBS, type RoleJob } from "./domain/jobs";
import { ROLE_TAB } from "./domain/sessions";
import { UNMANAGED_ROLES } from "./unmanaged";

/* ---------------------------------------------------------------------------
 * The scope (AFK-829): All, one client, or one product, picked in the
 * switcher at the top of the sidebar and carried in the path — `/activity`
 * is All, `/c/<client>/activity` and `/p/<product>/activity` are scoped, each
 * named by its slug. Switching keeps you on the same page.
 *
 * Pure, so the sidebar, the switcher and the server's pages read one
 * spelling. Overview is the scope's own path — `/`, `/c/<client>`,
 * `/p/<product>` — and Docs is `/c/<client>/docs` or `/p/<product>/docs`
 * (AFK-834). The client page and the product page they replaced,
 * `/clients/<id>` and `/products/<id>`, only redirect there now.
 * ------------------------------------------------------------------------- */

/**
 * The pages that filter by the scope, at a scoped path: the four desk pages
 * (AFK-829), and Spend and Metrics (AFK-830).
 */
export const SCOPED_PAGES = ["inbox", "activity", "explorations", "spend", "metrics", "audit"] as const;
export type ScopedPage = (typeof SCOPED_PAGES)[number];

/** The managers' pages, by their path segment. */
export const MANAGER_PAGES = ["product-manager", "ux-manager", "tech-lead", "ops-manager", "security-lead", "delivery-lead", "architect"] as const;
export type ManagerPage = (typeof MANAGER_PAGES)[number];

/** Every page the sidebar reaches. */
export type SidebarPage =
  | ScopedPage
  | "overview"
  | "plan"
  | "releases"
  | "deployments"
  | "docs"
  | "todos"
  | "journeys"
  | "teams"
  | ManagerPage
  | "settings";

export const MANAGER_LABEL: Record<ManagerPage, string> = {
  "product-manager": "Product manager",
  "ux-manager": "UX manager",
  "tech-lead": "Tech lead",
  "ops-manager": "Ops manager",
  "security-lead": "Security lead",
  "delivery-lead": "Delivery lead",
  architect: "Architect",
};

/** A scope as a path names it: by slug, or by id where only the id is known. */
export type ScopeRef =
  | { kind: "all" }
  | { kind: "client" | "product"; by: "slug" | "id"; key: string };

/** A scope with its names: what the switcher shows and the pages filter by. */
export type Scope =
  | { kind: "all" }
  | { kind: "client"; id: string; slug: string; name: string }
  | { kind: "product"; id: string; slug: string; name: string; clientId: string; clientName: string };

export const ALL: Scope = { kind: "all" };

/**
 * A scope as a page renders it: the scope, and the products it holds, which
 * is what the four scoped pages filter by. Resolved on the server, so a
 * scoped page never draws its whole list before the scope is known.
 */
export interface PageScope {
  scope: Scope;
  /** The products it holds — a client's live ones, or the one — or null at All. */
  productIds: string[] | null;
}

export const ALL_SCOPE: PageScope = { scope: ALL, productIds: null };

/**
 * Which page a path is, and at which scope. `scope` is null on a page whose
 * path names none (a todo alone): the sidebar keeps the scope you came with
 * there. `page` is null on a path the sidebar does not reach (a resolver, a
 * git URL). Settings is a page of the scope (AFK-980): `/settings` is All,
 * and a level above a scope — `/p/<product>/settings/client` — is still that
 * scope's Settings, so the switcher stays where it was.
 */
export function scopeOfPath(pathname: string): { page: SidebarPage | null; scope: ScopeRef | null } {
  const parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
  // The refused page (AFK-5740) draws at `/refused/<path>` on the server and at `<path>` in the browser:
  // both read the address asked for, so the chrome hydrates as it drew (React #418, AFK-14394).
  if (parts[0] === "refused") parts.shift();
  const [head, key, sub] = parts;
  if (parts.length === 0) return { page: "overview", scope: { kind: "all" } };
  if ((head === "c" || head === "p") && key) {
    const scope: ScopeRef = { kind: head === "c" ? "client" : "product", by: "slug", key };
    return { page: sub ? pageOf(sub) : "overview", scope };
  }
  // `/docs/<id>` resolves onward, and the page it lands on says the scope;
  // `/sessions/<id>` and `/todos/<ref>` are pages whose server read holds
  // their owner's scope (`HoldScope`, AFK-831, AFK-833). A todo alone is
  // still Todos, so the sidebar lights it.
  if (head === "todos" && key) return { page: "todos", scope: null };
  if (key) return { page: null, scope: null };
  const page = pageOf(head);
  return page ? { page, scope: { kind: "all" } } : { page: null, scope: null };
}

/** The sidebar's pages that are neither scoped nor a manager's, by their path segment. */
const OTHER_PAGES: ReadonlySet<string> = new Set(["todos", "journeys", "docs", "settings", "plan", "releases", "deployments", "teams"]);

function pageOf(segment: string): SidebarPage | null {
  if ((SCOPED_PAGES as readonly string[]).includes(segment)) return segment as ScopedPage;
  if ((MANAGER_PAGES as readonly string[]).includes(segment)) return segment as ManagerPage;
  return OTHER_PAGES.has(segment) ? (segment as SidebarPage) : null;
}

/** Whether a page exists at a scope; the sidebar hides it where it does not. */
export function pageAtScope(page: SidebarPage, scope: Scope | ScopeRef): boolean {
  if (page === "docs") return scope.kind !== "all";
  // A client's teams (AFK-14294): a record of the client's alone.
  if (page === "teams") return scope.kind === "client";
  // Plan orders one product's work (AFK-1185, AFK-3592): no order reaches
  // across products. Journeys belong to a product, as todos do (AFK-1856).
  if (page === "todos" || page === "journeys" || page === "plan" || (MANAGER_PAGES as readonly string[]).includes(page)) {
    return scope.kind === "product";
  }
  return true;
}

/**
 * The pages an unmanaged product lists (AFK-2647): Overview, Inbox and
 * Explorations; Docs; its four managers; Spend, Audit and Settings. The rest
 * (Plan, Activity, Releases, Deployments, Journeys, Todos, Metrics and the other managers)
 * are about work afk builds, which a product another team runs has none of.
 */
const UNMANAGED_PRODUCT_PAGES: ReadonlySet<SidebarPage> = new Set<SidebarPage>([
  "overview",
  "inbox",
  "explorations",
  "docs",
  ...UNMANAGED_ROLES.map((job) => ROLE_TAB[job] as ManagerPage),
  "spend",
  "audit",
  "settings",
]);

/**
 * The pages a person whose roles are only at a client's products reaches at
 * that client (AFK-14294, UX manager AFK-14301): its Inbox and its Teams.
 * Their sidebar lists these alone there, as a Viewer's hides what it
 * can't reach (AFK-1039).
 */
export const UNDER_CLIENT_PAGES: readonly SidebarPage[] = ["inbox", "teams"];

/** Whether a product's sidebar lists this page: every page on a managed product, and only some on an unmanaged one. */
export function pageOnProduct(page: SidebarPage, managed: boolean): boolean {
  return managed || UNMANAGED_PRODUCT_PAGES.has(page);
}

/** The managers a product's sidebar lists, in order: every role on a managed product, and the four an unmanaged one can have (AFK-2647). */
export function managersOn(managed: boolean): { page: ManagerPage; job: RoleJob }[] {
  return (managed ? ROLE_JOBS : UNMANAGED_ROLES).map((job) => ({ page: ROLE_TAB[job] as ManagerPage, job }));
}

function scoped(scope: Scope, segment: string): string {
  if (scope.kind === "all") return `/${segment}`;
  return `/${scope.kind === "client" ? "c" : "p"}/${encodeURIComponent(scope.slug)}/${segment}`;
}

/**
 * Where a sidebar item goes at a scope. A page that does not exist there goes
 * to its not-at-this-scope page, which says why and where you can go.
 */
export function pageHref(page: SidebarPage, scope: Scope): string {
  if ((SCOPED_PAGES as readonly string[]).includes(page)) return scoped(scope, page);
  if (page === "overview") {
    if (scope.kind === "all") return "/";
    return `/${scope.kind === "client" ? "c" : "p"}/${encodeURIComponent(scope.slug)}`;
  }
  // Docs (AFK-834), Todos (AFK-833) and the managers' own pages (AFK-832),
  // which say where they are not — Docs at All, the rest below product scope.
  return scoped(scope, page);
}

/**
 * A role's own page at its product's scope (AFK-832) — that role's place,
 * on or off, named by the product's slug. Here rather than beside
 * `hrefForSession` so the client spells it the same way.
 */
export function roleHref(productSlug: string, role: RoleJob): string {
  return `/p/${encodeURIComponent(productSlug)}/${ROLE_TAB[role]}`;
}

/**
 * A scope as a scoped page asks its read for it (AFK-830): `client=<id>` or
 * `product=<id>`, which `readScope` on the server answers; nothing at All.
 */
export function scopeParams(scope: Scope, query = new URLSearchParams()): URLSearchParams {
  if (scope.kind !== "all") query.set(scope.kind, scope.id);
  return query;
}

/** Resolve a path's scope against the nav: names for the switcher, ids for the filters. Null where it names nothing live. */
export function resolveScope(ref: ScopeRef, nav: NavTree): Scope | null {
  if (ref.kind === "all") return ALL;
  for (const c of nav.clients) {
    if (ref.kind === "client" && (ref.by === "slug" ? c.slug : c.id) === ref.key) {
      return { kind: "client", id: c.id, slug: c.slug, name: c.name };
    }
    if (ref.kind === "product") {
      const p = c.products.find((x) => (ref.by === "slug" ? x.slug : x.id) === ref.key);
      if (p) return { kind: "product", id: p.id, slug: p.slug, name: p.name, clientId: c.id, clientName: c.name };
    }
  }
  return null;
}

/**
 * The products a scope holds, or null at All, which holds everything: a
 * client's live products, or the one product.
 */
export function scopeProductIds(scope: Scope, nav: NavTree): Set<string> | null {
  if (scope.kind === "all") return null;
  if (scope.kind === "product") return new Set([scope.id]);
  return new Set(nav.clients.find((c) => c.id === scope.id)?.products.map((p) => p.id) ?? []);
}

/**
 * Whether something owned by a product shows at a scope. Something with no
 * product (an install, a sealed OpenBao) shows at every scope.
 */
export function inScope(productId: string | null, products: Set<string> | null): boolean {
  return productId === null || products === null || products.has(productId);
}

/** The client a scope is, where it is one: what a client's own Inbox item shows at (`inboxItemAt`). */
export function clientAt(scope: Scope): string | null {
  return scope.kind === "client" ? scope.id : null;
}

/**
 * Where an Inbox item shows and counts (AFK-2031), decided once for the
 * Inbox's list and History, the rail's count, the switcher and Overview: a
 * product's at All clients and every scope holding that product; a client's
 * own, which no product holds, at All clients and at that client, and, for a
 * team's item, at each scope holding one of its `places` too (AFK-14296):
 * the client's products its requests are about; and one nothing owns (an
 * install, a sealed OpenBao) at every scope. `products` and `clientId` are
 * the scope's, null at All clients.
 */
export function inboxItemAt(productId: string | null, clientId: string | null, products: Set<string> | null, at: string | null, places: readonly string[] = []): boolean {
  if (products === null) return true;
  if (productId) return products.has(productId);
  if (!clientId) return true;
  return clientId === at || places.some((p) => products.has(p));
}

/** The chrome's open items as their counts read them: each one's product, its client where a client owns it, and where a team's item lists too. */
type CountedItems = { products: (string | null)[]; clients?: (string | null)[]; places?: (readonly string[] | null)[] };

/**
 * The Inbox's open items, as the chrome's read carries them, counted for the
 * scope (`inboxItemAt`): what the Inbox lists there, unowned items included.
 */
export function inboxCountAt(inbox: CountedItems, products: Set<string> | null, at: string | null = null): number {
  return inbox.products.filter((p, i) => inboxItemAt(p, inbox.clients?.[i] ?? null, products, at, inbox.places?.[i] ?? [])).length;
}

/**
 * The switcher's counts (AFK-829): each product its own items, each client
 * its products' items and its own (AFK-2031), and All every item, those
 * with no product included. A row counts what is owned or listed there,
 * each item once however many of its places the row holds (AFK-14296), so
 * a team's item listed at three of a client's products counts once on the
 * client's row, once on each of those products' rows and once on All, and
 * an install never lights up every row.
 */
export function switcherCounts(inbox: CountedItems, nav: NavTree): {
  all: number;
  clients: Map<string, number>;
  products: Map<string, number>;
} {
  const clientOf = new Map(nav.clients.flatMap((c) => c.products.map((p) => [p.id, c.id] as const)));
  const products = new Map<string, number>();
  const clients = new Map<string, number>(nav.clients.map((c) => [c.id, 0]));
  const bump = (m: Map<string, number>, id: string) => m.set(id, (m.get(id) ?? 0) + 1);
  inbox.products.forEach((_, i) => {
    const { at, rows } = rowsOf(inbox, i, clientOf);
    for (const id of at) bump(products, id);
    for (const c of rows) if (clients.has(c)) bump(clients, c);
  });
  return { all: inbox.products.length, clients, products };
}

/** The product rows and client rows one item counts on, each once: its product's, or a client's own item's places, and the clients of those and its own. */
function rowsOf(inbox: CountedItems, i: number, clientOf: Map<string, string>): { at: Set<string>; rows: Set<string> } {
  const p = inbox.products[i];
  const own = p === null ? (inbox.clients?.[i] ?? null) : null;
  const at = new Set(p !== null ? [p] : own !== null ? (inbox.places?.[i] ?? []) : []);
  const rows = new Set([...at].flatMap((id) => (clientOf.has(id) ? [clientOf.get(id)!] : [])));
  if (own !== null) rows.add(own);
  return { at, rows };
}

type Search = Record<string, string | string[] | undefined>;

/**
 * Where an old `/products/<id>?tab=…` or `/clients/<id>` link goes now
 * (AFK-834), the owner named by its slug. The pages they were are gone, and
 * their links are in pushes already sent and in prose, so each is redirected
 * permanently, every other parameter riding along:
 *
 * - a product's Overview, and no tab, to `/p/<slug>` — and `explorations`, a
 *   tab that went in AFK-323, there too, as it always resolved;
 * - Docs, and `details`, its old name, to `/p/<slug>/docs`, as is a link
 *   naming a document with no tab, since that is where the document opens;
 * - Todos to `/p/<slug>/todos` (AFK-833), `?todo=` as its path's last segment;
 * - a role's tab, and `managers`, the tab they replaced, to that manager's
 *   own page (AFK-832);
 * - a client's page to its Overview, or to its Docs where the link names a
 *   document, which is what the tree beside the page opened.
 */
export function oldPagePath(owner: "product" | "client", slug: string, search: Search): string {
  const tab = owner === "product" && typeof search.tab === "string" ? search.tab : "";
  const rest = new URLSearchParams();
  for (const [name, value] of Object.entries(search)) {
    if (owner === "product" && (name === "tab" || (tab === "todos" && name === "todo"))) continue;
    for (const v of Array.isArray(value) ? value : [value ?? ""]) rest.append(name, v);
  }
  let page = "";
  if (tab === "managers") page = "/product-manager";
  else if ((MANAGER_PAGES as readonly string[]).includes(tab)) page = `/${tab}`;
  else if (tab === "todos") {
    page = typeof search.todo === "string" && search.todo ? `/todos/${encodeURIComponent(search.todo)}` : "/todos";
  } else if (tab === "docs" || tab === "details" || (!tab && rest.get("doc"))) page = "/docs";
  return `/${owner === "product" ? "p" : "c"}/${encodeURIComponent(slug)}${page}${rest.size > 0 ? `?${rest}` : ""}`;
}

/**
 * A level of Settings (AFK-980): the product's own, its client's, or All
 * clients'. Each setting lives at the level it applies to.
 */
export type SettingsLevel = "product" | "client" | "all";

/**
 * The tabs above a scope's Settings, narrowest first: a product, its client
 * and All clients at a product; the client and All clients at a client; none
 * at All. Each is a path under the scope you are at, so stepping up a level
 * leaves the switcher where it was.
 */
export function settingsTabs(scope: Scope): { level: SettingsLevel; href: string }[] {
  if (scope.kind === "all") return [];
  const base = pageHref("settings", scope);
  const tabs: { level: SettingsLevel; href: string }[] = [{ level: scope.kind, href: base }];
  if (scope.kind === "product") tabs.push({ level: "client", href: `${base}/client` });
  tabs.push({ level: "all", href: `${base}/all` });
  return tabs;
}

/** Where a level's Settings is, seen from a scope: its tab, or `/settings` for All at All. */
export function settingsHref(scope: Scope, level: SettingsLevel, section?: string): string {
  const href = settingsTabs(scope).find((t) => t.level === level)?.href ?? "/settings";
  return section ? `${href}#${section}` : href;
}
