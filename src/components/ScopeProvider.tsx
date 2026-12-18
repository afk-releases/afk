"use client";

import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import type { NavTree } from "@/lib/domain/chrome-status";
import { ALL, resolveScope, scopeOfPath, scopeProductIds, type Scope, type ScopeRef } from "@/lib/scope";
import { useAppStatus } from "./StatusProvider";

/**
 * The switcher's scope for the whole chrome (AFK-829): read from the path,
 * so a reload or a link keeps it. A page whose path names no scope (a todo
 * alone) keeps the one you came with, and picking another there moves only
 * the switcher.
 */
type ScopeValue = {
  scope: Scope;
  /** The products it holds, or null at All. */
  products: Set<string> | null;
  /** Picked in the switcher: what a page that ignores the scope keeps. */
  choose: (scope: Scope) => void;
};

const ScopeContext = createContext<ScopeValue>({ scope: ALL, products: null, choose: () => {} });

const EMPTY_NAV: NavTree = { clients: [] };

/**
 * A scope the nav has not confirmed yet — before the first status read, or
 * one it does not list (an archived product) — named by what the path says.
 */
function provisional(ref: ScopeRef): Scope {
  if (ref.kind === "all") return ALL;
  const id = ref.by === "id" ? ref.key : "";
  const slug = ref.by === "slug" ? ref.key : "";
  const name = slug || "…";
  return ref.kind === "client"
    ? { kind: "client", id, slug, name }
    : { kind: "product", id, slug, name, clientId: "", clientName: "" };
}

export function ScopeProvider({ children, guest = null }: { children: ReactNode; guest?: string[] | null }) {
  const pathname = usePathname();
  const nav = useAppStatus()?.nav ?? EMPTY_NAV;
  const [held, setHeld] = useState<Scope>(ALL);
  const ref = scopeOfPath(pathname).scope;
  const fromPath = ref ? (resolveScope(ref, nav) ?? provisional(ref)) : null;
  // The path's scope is the one to keep for the pages that have none.
  if (fromPath && !sameScope(fromPath, held) && (fromPath.kind === "all" || fromPath.id)) setHeld(fromPath);
  const scope = (guest && guestScope(guest, fromPath, nav)) || fromPath || held;
  const key = scope.kind === "all" ? "all" : `${scope.kind}:${scope.id}:${scope.name}`;
  const choose = useCallback((next: Scope) => setHeld(next), []);
  const value = useMemo(
    () => ({ scope, products: scopeProductIds(scope, nav), choose }),
    // `scope` is rebuilt each render from what `key` spells.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, nav, choose],
  );
  return <ScopeContext.Provider value={value}>{children}</ScopeContext.Provider>;
}

/**
 * A Guest and nothing more's scope (AFK-14304): always a client where they
 * hold Guest, the one the path names or their first, since no other scope
 * holds a page of theirs. A path naming anything else, such as a todo
 * they followed a link to, keeps the switcher on their Guest client, and
 * names nothing the address asked for. Null until the status lists it.
 */
function guestScope(guest: string[], fromPath: Scope | null, nav: NavTree): Scope | null {
  const clients = nav.clients.filter((c) => guest.includes(c.id));
  const here = fromPath?.kind === "client" ? clients.find((c) => c.id === fromPath.id) : undefined;
  const c = here ?? clients[0];
  return c ? { kind: "client", id: c.id, slug: c.slug, name: c.name } : null;
}

export function useScope(): ScopeValue {
  return useContext(ScopeContext);
}

/**
 * Moves the switcher to an entity's owner on a page whose path names no
 * scope (AFK-831): a session's own page, `/sessions/<id>`, which the server
 * resolved to its product or client. Held, as a pick in the switcher is, so
 * the sidebar's items follow it; before paint, so a navigation never shows
 * the scope you came from.
 */
export function HoldScope({ scope }: { scope: Scope }) {
  const { choose } = useScope();
  const key = scope.kind === "all" ? "all" : `${scope.kind}:${scope.id}`;
  useLayoutEffect(() => {
    choose(scope);
    // `scope` is rebuilt by every render of the server page; `key` is what it says.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, choose]);
  return null;
}

export function sameScope(a: Scope, b: Scope): boolean {
  if (a.kind === "all" || b.kind === "all") return a.kind === b.kind;
  return a.kind === b.kind && a.id === b.id && a.name === b.name;
}
