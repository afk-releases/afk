"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { openInboxItems, type LeanInboxItem, type LeanInboxPayload } from "@/lib/domain/activity";
import { useDetail } from "@/lib/client-data";
import { useAppStatus } from "./StatusProvider";
import { clientAt, inboxCountAt, inboxItemAt, type PageScope } from "@/lib/scope";
import { useScope } from "./ScopeProvider";
import { useOnlyGuest } from "./SightProvider";

/**
 * One read of `/api/inbox` for the page that mounts it (AFK-685): the Inbox
 * page and Activity's "in your Inbox" line, the two places its items are
 * shown (AFK-723). Every other page has only the count, which rides
 * `/api/status` as the items' keys. Refreshed by the server's nudges, as
 * every read is.
 *
 * `null` until the first answer, so nothing says "nothing needs you" before
 * it knows, with `failure` saying why while that first read has failed (AFK-4652).
 */
type InboxValue = { inbox: LeanInboxPayload | null; failure: string | null; refresh: () => Promise<void> };

const InboxContext = createContext<InboxValue>({ inbox: null, failure: null, refresh: async () => {} });

export function InboxProvider({ children, scope }: { children: ReactNode; scope?: PageScope }) {
  const { data, failure, refresh } = useDetail<LeanInboxPayload>("/api/inbox?items=lean");
  // Only the scope's items (AFK-829), as `inboxItemAt` places them (AFK-2031).
  const productIds = scope?.productIds ?? null;
  const key = productIds?.join(",") ?? null;
  const at = scope ? clientAt(scope.scope) : null;
  const onlyGuest = useOnlyGuest();
  // The same object until the Inbox or the scope changes (AFK-718).
  const value = useMemo(() => {
    const products = key === null ? null : new Set(key.split(",").filter(Boolean));
    // A Guest's own items list at the client they reach each at (AFK-14304), since no product of it is theirs.
    const listed = (i: LeanInboxItem) => (onlyGuest ? (i.to?.guestClient ?? i.client?.id) === at : inboxItemAt(i.product?.id ?? null, i.client?.id ?? null, products, at, i.team?.places));
    const inbox = data && products ? { ...data, items: data.items.filter(listed) } : data;
    return { inbox, failure, refresh };
  }, [data, failure, refresh, key, at, onlyGuest]);
  return <InboxContext.Provider value={value}>{children}</InboxContext.Provider>;
}

export function useInbox(): InboxValue {
  return useContext(InboxContext);
}

/**
 * Everything still open in the Inbox at the switcher's scope (AFK-829): the
 * only badge for what needs you, off the chrome's read. Settled rows are not
 * counted (AFK-760).
 */
export function useInboxCount(): number {
  const inbox = useAppStatus()?.inbox;
  const { scope, products } = useScope();
  return inbox ? inboxCountAt(inbox, products, clientAt(scope)) : 0;
}

/**
 * The Inbox item an Activity card in Needs you is waiting on, or null: its
 * own (a stuck Do, its Do's questions), or the ask or amendment it waits
 * on — the one its Do's `wait_for` names (`waitRef`), or one that names it
 * among what it unblocks, which only a need does (AFK-1177). Only an open
 * item: a settled one waits on nobody.
 */
export function inboxItemFor(inbox: LeanInboxPayload | null, ref: string, waitRef: string | null = null): LeanInboxItem | null {
  if (!inbox) return null;
  const open = openInboxItems(inbox);
  return (
    open.find((item) => item.ref === ref && (item.kind === "stuck" || item.kind === "question")) ??
    (waitRef ? open.find((item) => item.ref === waitRef && (item.kind === "ask" || item.kind === "amendment")) : undefined) ??
    open.find((item) => item.unblocks.some((u) => u.ref === ref)) ??
    null
  );
}

/** Where an Inbox item opens: the Inbox, with it selected. */
export function inboxHref(key: string): string {
  return `/inbox?item=${encodeURIComponent(key)}`;
}
