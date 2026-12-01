"use client";

import { useCallback, useEffect, useState } from "react";
import type { TodoPane } from "./domain/route-contracts";
import type { ListedTodo, Todo } from "./domain/todos";
import { failureLine, usePollCadence } from "./client-data";
import { behindBuild } from "./build-client";
import { useLive } from "./live-client";
import { refetchHeaders } from "./refetch-mark";

/**
 * A todo's pane as the browser holds it (AFK-724). A list row carries no body
 * or acceptance, so opening one reads `GET /api/todos/[ref]`: once on hover
 * or keyboard focus (`prefetchTodo`), so the row usually opens with it here,
 * and again whenever the platform nudges while it is open.
 *
 * Module state, as the live channel is: every surface that opens a todo
 * shares one cache, so a row prefetched on the board is there on Activity.
 * Keyed by the ref a row or a link names.
 */

/** Enough for every row a session hovers in a while; the oldest go first. */
const KEEP = 200;

const panes = new Map<string, TodoPane>();
const pending = new Map<string, { read: Promise<TodoPane | "missing" | null>; refetch: boolean }>();
/** Refs the server said are no todo, so a link to one says so rather than loading. */
const missing = new Set<string>();
/** Why a ref's last read failed, in failureLine's words, while none has succeeded since (AFK-4652). */
const failures = new Map<string, string>();

function keep(ref: string, pane: TodoPane) {
  panes.delete(ref);
  panes.set(ref, pane);
  while (panes.size > KEEP) panes.delete(panes.keys().next().value!);
}

/**
 * One read of a pane, shared by everyone asking for it at once. A `refetch`
 * reads again a pane that is on screen, at a nudge, the poll or a kept
 * pane's remount, and carries the refetch mark (AFK-6307). Anyone else, a
 * press among them, never waits on a marked read: asked while one is on
 * its way, theirs is a read of its own after it.
 */
function load(ref: string, refetch = false): Promise<TodoPane | "missing" | null> {
  const flying = pending.get(ref);
  if (flying && (refetch || !flying.refetch)) return flying.read;
  if (flying) return flying.read.then(() => load(ref));
  // A page behind the server's build reads nothing more (AFK-2875).
  if (behindBuild()) return Promise.resolve(null);
  const p = (async () => {
    try {
      const url = `/api/todos/${encodeURIComponent(ref)}`;
      const res = await (refetch ? fetch(url, { headers: refetchHeaders() }) : fetch(url));
      if (res.status === 404) {
        missing.add(ref);
        panes.delete(ref);
        return "missing" as const;
      }
      if (!res.ok) {
        failures.set(ref, await failureLine(res));
        return null;
      }
      const pane: TodoPane = await res.json();
      missing.delete(ref);
      failures.delete(ref);
      keep(ref, pane);
      return pane;
    } catch (e) {
      // Transient; the next nudge or poll retries.
      failures.set(ref, await failureLine(e));
      return null;
    } finally {
      pending.delete(ref);
    }
  })();
  pending.set(ref, { read: p, refetch });
  return p;
}

/** Read a row's pane ahead of its opening — on hover, or keyboard focus. Free once it is here. */
export function prefetchTodo(ref: string): void {
  if (panes.has(ref) || pending.has(ref)) return;
  void load(ref);
}

/**
 * A fresh read of a pane, for a press that acts on what it says (AFK-1773):
 * a yield row's Place reads the closure it brings along when it is used.
 * Null where it could not be read.
 */
export async function readTodoPane(ref: string): Promise<TodoPane | null> {
  const got = await load(ref);
  return got === "missing" ? null : got;
}

/** What the cache holds for a pane, read or not. */
export function cachedTodoPane(ref: string): TodoPane | null {
  return panes.get(ref) ?? null;
}

/**
 * The pane for `ref`, kept fresh while it is shown: what the cache holds at
 * once, then a fresh read, then a read on every nudge. `missing` once the
 * server has said there is no such todo, and `failure` why, in failureLine's
 * words, while there is no pane to show and its last read failed (AFK-4652).
 */
export function useTodoPane(ref: string | null): {
  pane: TodoPane | null;
  missing: boolean;
  failure: string | null;
  /** Read it again now — after a write, where a surface cannot wait for the nudge. */
  refresh: () => Promise<void>;
} {
  const [state, setState] = useState<{ ref: string | null; pane: TodoPane | null; missing: boolean; failure: string | null }>(() => ({
    ref,
    pane: ref ? (panes.get(ref) ?? null) : null,
    missing: ref ? missing.has(ref) : false,
    failure: null,
  }));

  const read = useCallback(async (refetch: boolean) => {
    if (!ref) return;
    const got = await load(ref, refetch);
    if (got === null) {
      // A failed read leaves a pane on screen standing, and says why only where there is none.
      const line = failures.get(ref) ?? null;
      setState((was) => (was.ref === ref && (was.pane !== null || was.failure === line) ? was : { ref, pane: panes.get(ref) ?? null, missing: false, failure: line }));
      return;
    }
    setState({ ref, pane: got === "missing" ? null : got, missing: got === "missing", failure: null });
  }, [ref]);
  const refresh = useCallback(() => read(false), [read]);
  // A nudge, the poll or a mount reads again a pane already held: a refetch (AFK-6307).
  const again = useCallback(() => read(ref !== null && panes.has(ref)), [read, ref]);

  const live = useLive(ref ? again : null);
  const cadence = usePollCadence(live);

  useEffect(() => {
    if (!ref) return;
    void again();
    const t = setInterval(again, cadence);
    return () => clearInterval(t);
  }, [ref, again, cadence]);

  // A pane read for another ref is not this one's: what the cache holds for
  // this ref, or nothing yet.
  if (state.ref !== ref) {
    return { pane: ref ? (panes.get(ref) ?? null) : null, missing: ref ? missing.has(ref) : false, failure: null, refresh };
  }
  return { pane: state.pane, missing: state.missing, failure: state.pane ? null : state.failure, refresh };
}

/**
 * A row with its words put back: the row is the fresher read of everything a
 * list carries — it refetches with the list — and the pane adds the body and
 * acceptance the list leaves out.
 */
export function withWords(row: Partial<ListedTodo>, pane: Todo): Todo {
  return { ...pane, ...row, body: pane.body, acceptance: pane.acceptance };
}
