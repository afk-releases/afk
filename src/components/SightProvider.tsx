"use client";

import { createContext, useContext, type ReactNode } from "react";
import type { RoleScope } from "@/lib/domain/jobs";
import { EVERYTHING, may, type Need, type Sight } from "@/lib/sight";
import type { Scope } from "@/lib/scope";
import { useScope } from "./ScopeProvider";

/**
 * What you can reach (AFK-1039), for the chrome: the sight the proxy worked
 * out for this request, read in the root layout. The switcher offers only
 * your scopes, the sidebar only the pages your role there reaches, and a
 * control you may not use isn't drawn. The server checks every request
 * against the same sight, so this only decides what is drawn.
 */
const SightContext = createContext<Sight>(EVERYTHING);

export function SightProvider({ sight, children }: { sight: Sight; children: ReactNode }) {
  return <SightContext.Provider value={sight}>{children}</SightContext.Provider>;
}

export function useSight(): Sight {
  return useContext(SightContext);
}

/** A switcher's scope as a role's scope. */
export function roleScopeOf(scope: Scope): RoleScope {
  return scope.kind === "all" ? { kind: "all" } : { kind: scope.kind, id: scope.id };
}

/** A scope's key, `all`, `client:<id>` or `product:<id>`, as a role's scope: All clients for anything else. */
export function roleScopeOfKey(key: string): RoleScope {
  const m = /^(client|product):(.+)$/.exec(key);
  return m ? { kind: m[1] as "client" | "product", id: m[2] } : { kind: "all" };
}

/** Whether you may do what `need` names at a scope. */
export function useMay(need: Need, scope: Scope | RoleScope): boolean {
  const sight = useSight();
  const at: RoleScope = scope.kind === "all" ? { kind: "all" } : { kind: scope.kind, id: scope.id };
  return may(sight, need, at);
}

/**
 * Whether you may do what `need` names to a product's things (AFK-1267):
 * what a page reads before it draws a write, so that nobody is offered a
 * press the gate refuses them — a Viewer no Start, Place, todo edit, New
 * todo or design Share…, a Member none of the Admin's repo, run or pace
 * controls. Each control reads the need its route has in the route
 * manifest. Absent a product, the switcher's scope decides.
 */
export function useMayOn(need: Need, productId?: string | null): boolean {
  const sight = useSight();
  const { scope } = useScope();
  return may(sight, need, productId ? { kind: "product", id: productId } : roleScopeOf(scope));
}

/** Whether you steer a product's things: a Member's or an Admin's, never a Viewer's. */
export function useSteers(productId?: string | null): boolean {
  return useMayOn("steer", productId);
}
