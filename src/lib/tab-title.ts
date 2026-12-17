import type { Scope, SidebarPage } from "./scope";
import { MANAGER_LABEL } from "./scope";

/**
 * A browser tab's title (AFK-867), built from what the page's header shows.
 * The most specific thing leads: what is selected in place, else the page's
 * name and then its scope. "afk" never rides along — the favicon already
 * says whose tab it is — and is only what a tab reads where nothing is named.
 */
export const FALLBACK_TITLE = "afk";

export interface TabTitleParts {
  /** The page, as its header names it: "Backlog", "Ops manager", a product's name. */
  name?: string | null;
  /**
   * What is selected in place — a todo's ref and title, an Inbox item's
   * subject, a doc's title. It leads alone: the scope is what the page is
   * filtered to, not where the thing lives.
   */
  selected?: string | null;
  /** The scope the path names; null on a page that ignores it, and at All. */
  scope?: string | null;
  /** The Inbox's open count, "(3)" ahead of the rest; nothing at zero. */
  count?: number | null;
}

export function tabTitle({ name, selected, scope, count }: TabTitleParts): string {
  const lead = count && count > 0 ? `(${count}) ` : "";
  const picked = selected?.trim();
  if (picked) return lead + picked;
  const page = name?.trim();
  if (!page) return FALLBACK_TITLE;
  // A client's or a product's own page is named by it, and says so once.
  const where = scope?.trim() && scope.trim() !== page ? ` · ${scope.trim()}` : "";
  return lead + page + where;
}

/** A thing with a ref reads ref first, as its header's chip and title do. */
export function refTitle(ref: string | null | undefined, title: string | null | undefined): string {
  return [ref, title].map((s) => s?.trim()).filter(Boolean).join(" ");
}

/** The scope a title names: nothing at All. */
export function scopeName(scope: Scope | null | undefined): string | null {
  return scope && scope.kind !== "all" ? scope.name : null;
}

/** The pages by the name their headers give them, for a title the server builds. */
export const PAGE_TITLE: Record<Exclude<SidebarPage, "overview">, string> = {
  inbox: "Inbox",
  plan: "Plan",
  releases: "Releases",
  deployments: "Deployments",
  activity: "Activity",
  explorations: "Explorations",
  spend: "Spend",
  metrics: "Metrics",
  audit: "Audit",
  docs: "Docs",
  todos: "Todos",
  journeys: "Journeys",
  teams: "Teams",
  settings: "Settings",
  ...MANAGER_LABEL,
};
