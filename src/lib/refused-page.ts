import type { ReachRole } from "./domain/delivery-chains";
import type { RoleScope } from "./domain/jobs";
import { pageNeed } from "./route-manifest";
import { MANAGER_PAGES, pageAtScope, pageOnProduct, scopeOfPath, UNDER_CLIENT_PAGES, type ManagerPage, type Scope, type SidebarPage } from "./scope";
import { meets, type Need } from "./sight";
import { PAGE_TITLE } from "./tab-title";

/**
 * A page a person's role doesn't reach (AFK-5740), drawn inside afk: the
 * proxy rewrites it to `/refused` followed by the address asked for, with
 * status 403, and the page there words why from what the route manifest
 * decided. Pure, for that page and its test.
 */

/** Where the proxy rewrites a refused page (its own `REFUSED_PATH`, since it doesn't load this file). */
export const REFUSED_PATH = "/refused";

/**
 * The sidebar's pages, in its order (`NavRail`), each by its name there:
 * what the refused page offers in its place.
 */
export const SIDEBAR_ORDER: readonly SidebarPage[] = [
  "overview",
  "inbox",
  "plan",
  "activity",
  "releases",
  "deployments",
  "explorations",
  "journeys",
  "docs",
  "teams",
  "todos",
  ...MANAGER_PAGES,
  "spend",
  "metrics",
  "audit",
  "settings",
];

/** A sidebar page's name, as the sidebar and the page's header say it. */
export function sidebarLabel(page: SidebarPage): string {
  return page === "overview" ? "Overview" : PAGE_TITLE[page];
}

/** One thing's page, named by what its address says alone: nothing read from the store. */
const THING_TITLE: Record<string, string> = {
  sessions: "Session",
  docs: "Doc",
  designs: "Design",
  landings: "Landing",
  products: "Product",
  clients: "Client",
};

/**
 * What the refused page's header says: the page's own name, its sidebar
 * page where it is one, and the parent its own header passes, where it has
 * one (New product's, up to its client's Overview). A page of one thing is
 * named by its address alone: a todo by its ref, anything else by its kind.
 */
export function refusedHeader(path: string): { title: string; page: SidebarPage | null; parent?: { href: string; label: string } } {
  const parts = path.split("/").filter(Boolean).map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  });
  const [head, key, sub, more] = parts;
  if (head === "c" && key && sub === "products" && more === "new") {
    return { title: "New product", page: null, parent: { href: `/c/${encodeURIComponent(key)}`, label: "Overview" } };
  }
  if (head === "todos" && key) return { title: key, page: "todos" };
  if (head && key && THING_TITLE[head]) return { title: THING_TITLE[head], page: null };
  const { page } = scopeOfPath(path);
  return page ? { title: sidebarLabel(page), page } : { title: "This page", page: null };
}

/**
 * A Guest's refused page's title (AFK-14304), from the address alone: the
 * ref it names where it names one, so `/p/acme-shop/todos/ACME-145` reads
 * "ACME-145" whether or not ACME-145 exists, and otherwise the page's name.
 */
export function guestTitle(path: string): string {
  const parts = path.split("/").filter(Boolean).map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  });
  const ref = [...parts].reverse().find((p) => /^[A-Z][A-Z0-9]*-\d+$/.test(p));
  return ref ?? refusedHeader(path).title;
}

/** The Guest client a refused page names (AFK-14304): the one whose slug the address opens with, else their first by name. */
export function guestClientOf<C extends { slug: string; name: string }>(path: string, mine: C[]): C | undefined {
  const [head, key] = path.split("/").filter(Boolean).map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  });
  const sorted = [...mine].sort((a, b) => a.name.localeCompare(b.name));
  return (head === "c" && sorted.find((c) => c.slug === key)) || sorted[0];
}

/**
 * What a Guest's refused page says (AFK-14304, the Guest design's
 * out-of-reach board, and the Security standard's *Who is let in*): the
 * same words for any page past their seat, whether or not it exists, and
 * no person's name, only "an Admin of ⟨client⟩".
 */
export function guestRefusal(title: string, client: string): { line: string; seat: string; more: string } {
  return {
    line: `${title} is outside what your Guest seat reaches.`,
    seat: `At ${client} you see what is addressed to you: the teams you hold, the asks assigned to you and the questions that name you. Your Inbox holds them.`,
    more: `To reach more of ${client}, ask an Admin of ${client}.`,
  };
}

/** Whether a page is a manager's, which exists only at a product (`NotAtScope` says why elsewhere). */
export function isManagerPage(page: SidebarPage | null): page is ManagerPage {
  return page !== null && (MANAGER_PAGES as readonly string[]).includes(page);
}

const A_ROLE: Record<ReachRole, string> = { viewer: "a Viewer", member: "a Member", admin: "an Admin" };

/**
 * The line saying why: which role reaches the page at the scope its need
 * was checked at, and which the person holds there. With no role there, it
 * names neither the scope nor the page's need.
 */
export function refusalLine(title: string, need: Need, at: RoleScope, scopeName: string | null, role: ReachRole | null): string {
  if (!role) return "You hold no role where this page is.";
  const who = need === "steer" || need === "read" ? "a Member or an Admin" : "an Admin";
  const where = at.kind === "all" || need === "adminAll" ? "at All clients" : `of ${scopeName}`;
  return `${title} is for ${who} ${where}, and you're ${A_ROLE[role]} there.`;
}

/**
 * The line for a person whose roles are only at the client's products
 * (AFK-14294, UX manager AFK-14301): who the page is for at the client, by
 * what it needs, and that they hold a role only at its products.
 */
export function underLine(title: string, need: Need, clientName: string): string {
  const who = need === "read" ? "anyone with a role at" : need === "steer" ? "a Member or an Admin of" : "an Admin of";
  return `${title} is for ${who} ${clientName}, and you hold a role only at its products.`;
}

/** The pages such a person opens at the client, the refused one left out: Inbox and Teams. */
export function underPages(refused: SidebarPage | null): SidebarPage[] {
  return UNDER_CLIENT_PAGES.filter((page) => page !== refused);
}

/** What the links are headed with: the scope, as the switcher names it. */
export function reachedLead(scope: Scope): string {
  return `At ${scope.kind === "all" ? "All clients" : scope.name} you can open:`;
}

/**
 * The pages the person reaches at the scope, in the sidebar's order and
 * words, the refused page left out: each that exists there, on that kind of
 * product, and whose need their role meets.
 */
export function reachedPages(scope: Scope, managed: boolean, role: ReachRole | null, refused: SidebarPage | null): SidebarPage[] {
  if (!role) return [];
  return SIDEBAR_ORDER.filter(
    (page) =>
      page !== refused &&
      pageAtScope(page, scope) &&
      (scope.kind !== "product" || pageOnProduct(page, managed)) &&
      meets(role, pageNeed(page)),
  );
}
