"use client";

import { useCallback, useMemo } from "react";
import type { RoleScope } from "@/lib/domain/jobs";
import { mutate } from "@/lib/client-data";
import { addressedWrite, guestOwnWrite, mayWrite, sameRoute, type Sender, type Sent, type Writer } from "@/lib/write-gate";
import { roleScopeOf, useSight } from "./SightProvider";
import { guestAt } from "@/lib/sight";
import { useScope } from "./ScopeProvider";

export type { Sender, Sent, Writer };

/**
 * A write control's sender (AFK-2034): `mutate` bound to its method and
 * route, or null where the route manifest's need for that route isn't met at
 * the scope — a product's where `scope` is its id, a client's or All
 * clients' where it is a role's scope, the switcher's where it is absent.
 * Where the route reads its scope from the body, a named scope is the one
 * the body carries, and absent, the route checks it alone (AFK-2771). A
 * control is drawn only when it has a sender, so nobody is
 * offered a press the gate refuses them, and the need is the manifest's,
 * never typed in beside the control. The route still checks every request;
 * this only decides what is drawn.
 */
export function useWrite(method: string, url: string, scope?: string | RoleScope | null, opts: { holds?: boolean; own?: boolean } = {}): Sender | null {
  const sight = useSight();
  const switcher = useScope().scope;
  const at: RoleScope = typeof scope === "string" ? { kind: "product", id: scope } : (scope ?? roleScopeOf(switcher));
  // A route that reads its scope from the body is drawn by its need at the scope named here, where one is;
  // an `addressed` route also for whoever holds the team it names (AFK-14294), and a Guest's own item's for them (AFK-14304).
  const allowed = mayWrite(sight, method, url, at, scope == null ? undefined : at) || forHolder(opts.holds, method, url) || (opts.own === true && guestOwnWrite(method, url));
  return useMemo(() => (allowed ? senderFor(method, url) : null), [allowed, method, url]);
}

/**
 * `useWriter` for a Guest's own item (AFK-14304): a press is given a sender
 * where the person's role allows it, as `useWriter` gives one, or where its
 * route admits a Guest on their own item (`guest: "own"`), which the route
 * checks against the store again.
 */
export function useOwnWriter(): Writer {
  const writer = useWriter();
  const guest = guestAt(useSight()).length > 0;
  return useCallback(
    (method: string, url: string, scope?: string | RoleScope | null) => writer(method, url, scope) ?? (guest && guestOwnWrite(method, url) ? senderFor(method, url) : null),
    [writer, guest],
  );
}

/**
 * Whether the person may read a route that answers at All clients, as the
 * route manifest's need for its GET says (AFK-5740). A card whose read the
 * person's role refuses makes no read, and says who sees it instead: never
 * *Loading…* for good, nor the refusal's words.
 */
export function useReadsAtAll(url: string): boolean {
  return mayWrite(useSight(), "GET", url, { kind: "all" });
}

/** Whether a press is drawn for the holder of the team its route names, an `addressed` route's (AFK-14294). */
function forHolder(holds: boolean | undefined, method: string, url: string): boolean {
  return holds === true && addressedWrite(method, url);
}

/** `mutate` bound to a method and route; another URL at the press must be the same route. */
function senderFor(method: string, url: string): Sender {
  return <T>(opts: Parameters<Sender>[0] = {}) => {
    if (opts.url && !sameRoute(opts.url, url)) throw new Error(`${opts.url} is not ${url}'s route`);
    return mutate<T>(opts.url ?? url, { method, body: opts.body });
  };
}


/**
 * `useWrite` for a hook that writes to many things (AFK-2771): the todo acts,
 * which reach any todo a surface draws, each at its own product. Each press
 * asks for its sender with the route and scope it writes, and is given one
 * only where the route manifest's need is met there. Its surface draws the
 * control by the same need, through `useWrite`.
 */
export function useWriter(): Writer {
  const sight = useSight();
  const switcher = useScope().scope;
  return useCallback(
    (method: string, url: string, scope?: string | RoleScope | null) => {
      const at: RoleScope = typeof scope === "string" ? { kind: "product", id: scope } : (scope ?? roleScopeOf(switcher));
      return mayWrite(sight, method, url, at, scope == null ? undefined : at) ? senderFor(method, url) : null;
    },
    [sight, switcher],
  );
}
