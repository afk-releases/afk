"use client";

import { useLayoutEffect } from "react";
import { usePathname } from "next/navigation";
import { scopeOfPath } from "@/lib/scope";
import { scopeName, tabTitle, type TabTitleParts } from "@/lib/tab-title";
import { useScope } from "./ScopeProvider";

/**
 * Names the browser tab (AFK-867). The page's header mounts one with the
 * page's name; whatever is selected in place mounts another, ranked above
 * it, and the highest-ranked, newest one names the tab. Selecting moves the
 * tab and clearing puts it back, because unmounting takes a name away.
 *
 * The name is kept in a `<title>` of afk's own, first in `<head>` since
 * `document.title` reads the first. Next's metadata `<title>` — the server's
 * name for a page, there on first paint — is never written to, so when no
 * name is held it reads again as it was, and React's reconciliation of it
 * stays true. Ours carries `itemprop`, which React reads as not the
 * document's title, so a metadata `<title>` React hydrates late makes one of
 * its own rather than taking ours, the first in the head, and writing the
 * server's name into it (AFK-13313); the observer puts ours back ahead of it.
 */

/** A page's own name, what is selected on it, and a doc opened over either. */
export const TAB_RANK = { page: 0, selected: 1, doc: 2 } as const;

type Held = { id: number; rank: number; text: string };

const held: Held[] = [];
let nextId = 0;
let element: HTMLTitleElement | null = null;
let observer: MutationObserver | null = null;

function apply() {
  const top = held.reduce<Held | null>(
    (best, h) => (!best || h.rank > best.rank || (h.rank === best.rank && h.id > best.id) ? h : best),
    null,
  );
  if (!top) {
    observer?.disconnect();
    observer = null;
    element?.remove();
    return;
  }
  if (!element) {
    element = document.createElement("title");
    element.dataset.afkTab = "";
    element.setAttribute("itemprop", "name");
  }
  if (element.textContent !== top.text) element.textContent = top.text;
  // Next hoists a `<title>` of its own into `<head>` on navigation; keep ours
  // ahead of it.
  if (document.head.querySelector("title") !== element) document.head.prepend(element);
  if (!observer) {
    observer = new MutationObserver(() => {
      if (element && document.head.querySelector("title") !== element) document.head.prepend(element);
    });
    observer.observe(document.head, { childList: true });
  }
}

export default function TabTitle({
  rank,
  ...parts
}: Omit<TabTitleParts, "scope"> & { rank?: number }) {
  const pathname = usePathname();
  const { scope } = useScope();
  // The scope only where the path names one: a page that ignores it keeps the
  // one you came with, which is not what it shows.
  const named = scopeOfPath(pathname).scope !== null;
  // A scope still being resolved is spelled by its slug: hold off, and let
  // the server's name stand, rather than flash the slug.
  const pending = named && scope.kind !== "all" && !scope.id;
  const text = pending || (!parts.name?.trim() && !parts.selected?.trim())
    ? null
    : tabTitle({ ...parts, scope: named ? scopeName(scope) : null });
  const r = rank ?? (parts.selected ? TAB_RANK.selected : TAB_RANK.page);

  useLayoutEffect(() => {
    if (text === null) return;
    const entry = { id: nextId++, rank: r, text };
    held.push(entry);
    apply();
    return () => {
      held.splice(held.indexOf(entry), 1);
      apply();
    };
  }, [text, r]);

  return null;
}
