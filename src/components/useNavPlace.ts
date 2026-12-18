"use client";

import { pageAtScope, pageOnProduct, UNDER_CLIENT_PAGES, type Scope, type SidebarPage } from "@/lib/scope";
import { useScope } from "./ScopeProvider";
import { useOnlyAtProducts, useOnlyGuest } from "./SightProvider";
import { useAppStatus } from "./StatusProvider";
import { useStatusFailure } from "./useStatusFailure";

/**
 * The place the sidebar, the tab bar and More list pages for: the switcher's
 * scope, and at a product which kind it is and which roles are on. A product
 * another team runs lists only what applies to it (AFK-2647), and until the
 * status says which kind it is, only what every product has (AFK-8508). At a
 * client reached only through its products, Inbox and Teams alone
 * (AFK-14294, UX manager AFK-14301); to a Guest and nothing more, the
 * Inbox alone (AFK-14304).
 */
export function useNavPlace() {
  const status = useAppStatus();
  const { scope } = useScope();
  const statusFailure = useStatusFailure();
  const onlyAtProducts = useOnlyAtProducts();
  const onlyGuest = useOnlyGuest();
  const navProduct =
    scope.kind === "product" ? status?.nav.clients.flatMap((c) => c.products).find((p) => p.id === scope.id) : undefined;
  const kindKnown = scope.kind !== "product" || status !== null;
  const managed = kindKnown && navProduct?.managed !== false;
  return {
    status,
    scope,
    statusFailure,
    kindKnown,
    managed,
    onlyAtProducts,
    onlyGuest,
    rolesOn: navProduct?.rolesOn ?? null,
    /** The conversations you are in that wait on your turn, Explorations' count. */
    explorations: status?.explorationsWaiting ?? 0,
    /** Whether a page is listed here: it exists at the scope, on this kind of product, and the reader reaches it. */
    shows: (page: SidebarPage) => (onlyGuest ? page === "inbox" : listedAt(page, scope, managed, onlyAtProducts)),
  };
}

function listedAt(page: SidebarPage, scope: Scope, managed: boolean, onlyAtProducts: boolean): boolean {
  if (!pageAtScope(page, scope)) return false;
  if (!pageOnProduct(page, managed)) return false;
  return !onlyAtProducts || UNDER_CLIENT_PAGES.includes(page);
}
