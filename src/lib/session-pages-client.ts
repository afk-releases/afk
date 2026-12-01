"use client";

import { useCallback, useRef, useState } from "react";
import type { HarnessSession, LandingPick } from "./domain/sessions";
import { useDetail } from "./client-data";

/** A paged session list's response: oldest first, and the token for the page before. */
export interface SessionsPage<T extends HarnessSession = HarnessSession> {
  sessions: T[];
  more: string | null;
  /** A todo's landings, newest first, on its latest page (AFK-10697). */
  landings?: LandingPick[];
}

/** Oldest first, as every session list reads them. */
function byBirth<T extends HarnessSession>(a: T, b: T): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

/**
 * The pages before a session list's latest (AFK-724): `endpoint` answers
 * `before=` with the page before that token, and `first` is the token the
 * latest page came with. Pages are kept once loaded — an older session's row
 * rarely changes — and `merge` lays them under the latest page, which its
 * own read keeps fresh.
 */
export function useOlderSessions<T extends HarnessSession>(endpoint: string, first: string | null) {
  const [older, setOlder] = useState<{ endpoint: string; sessions: T[]; more: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const busy = useRef(false);
  const held = older?.endpoint === endpoint ? older : null;
  const cursor = held ? held.more : first;
  const join = endpoint.includes("?") ? "&" : "?";

  const load = useCallback(async () => {
    if (!cursor || busy.current) return;
    busy.current = true;
    setLoading(true);
    try {
      const res = await fetch(`${endpoint}${join}before=${encodeURIComponent(cursor)}`);
      if (!res.ok) return;
      const page: SessionsPage<T> = await res.json();
      setOlder((now) => ({
        endpoint,
        sessions: [...page.sessions, ...(now?.endpoint === endpoint ? now.sessions : [])],
        more: page.more,
      }));
    } catch {
      // Transient; the row stays, and reaching it again retries.
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, [cursor, endpoint, join]);

  const merge = useCallback(
    (latest: T[]): T[] => {
      const ids = new Set(latest.map((s) => s.id));
      return [...(held?.sessions ?? []).filter((s) => !ids.has(s.id)), ...latest].sort(byBirth);
    },
    [held],
  );

  return { merge, more: cursor ? { load, loading } : null };
}

/**
 * A session list read a page at a time (AFK-724): the latest page refetched
 * on every nudge, as `useDetail` does, and older pages added on `more` and
 * kept. `include` is a session the list must hold whatever its age — the
 * one `?session=` names. `landings` are what a todo's latest page carries
 * beside its sessions (AFK-10697), and none elsewhere.
 */
export function usePagedSessions(endpoint: string, include: string | null = null) {
  const join = endpoint.includes("?") ? "&" : "?";
  const url = include ? `${endpoint}${join}session=${encodeURIComponent(include)}` : endpoint;
  const { data, refresh, missing, failure } = useDetail<SessionsPage>(url);
  const { merge, more } = useOlderSessions<HarnessSession>(endpoint, data?.more ?? null);
  return { sessions: merge(data?.sessions ?? []), landings: data?.landings ?? [], loaded: data !== null, missing, failure, refresh, more };
}
