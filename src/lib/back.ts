"use client";

import { useSyncExternalStore } from "react";

/**
 * Where each page was arrived from, so the page header's one back control
 * (`BackControl`, AFK-984) can say where Back goes and go there as a real
 * step in the browser's history.
 *
 * Every history entry this tab makes carries an id and its index in
 * `history.state` (`__afkBack`, `__afkIdx`). Next 16 rewrites
 * `history.state` on every router commit and keeps a key of ours only on a
 * traversal, and `useUrlState` writes `null` on every selection change, so
 * neither would keep it on its own: `install` wraps `pushState` and
 * `replaceState` beneath and above whatever Next patches, so every write
 * carries the entry's id onto a replace and mints a new one for a push. A
 * reload keeps `history.state`, so it keeps the back. A tab opened by
 * ⌘-click starts with no state, so it arrives cold.
 *
 * The Navigation API's own entry key would have done this with no wrapping,
 * but Safari 26.5's WebKit neither fires `currententrychange` for a
 * `pushState` nor moves `currentEntry` to the pushed entry, so a key read
 * there names the page you left.
 *
 * The record itself is in `sessionStorage`, keyed by entry id:
 *
 * - `names`: what each entry's page calls itself, as its header names it,
 *   written by `PageHeader` (`useNamePlace`).
 * - `from`: for an entry pushed from another page, the entry it came from,
 *   with that page's name and URL.
 *
 * - `step`: for an entry pushed within one page, the entry it was pushed
 *   from, so a view that opens inside a page (`InPlaceBack`, AFK-985) can
 *   step back to it.
 *
 * A push within one page (a selection pushed so Back closes it) keeps the
 * record of the entry it came from, since the page was arrived at the same
 * way. A push that follows a click in the sidebar, the tab bar, More or the
 * switcher (`data-nav-place`) is navigating *to* a place, and records
 * nothing: it arrives cold, as an iOS tab bar does (the plan's Decided 6).
 * A push marked going up (`goingUp`) records no step within a page and no
 * `from` across pages, so going up never offers a way back down (Decided 9).
 */

type State = Record<string, unknown> | null;

export type BackFrom = {
  /** The entry it came from. */
  id: string;
  /** That entry's index, so going back is `history.go(from.idx - idx)`. */
  idx: number;
  /** That page's name, as its header named it. */
  label: string;
  /** That page's URL, for a ⌘-click on the control. */
  href: string;
};

type Name = { path: string; label: string };
/** An entry, by id and index. */
export type Entry = { id: string; idx: number };
type Record_ = {
  names: Record<string, Name>;
  from: Record<string, BackFrom>;
  step: Record<string, Entry>;
  order: string[];
};

const KEY = "afk.back";
const ID = "__afkBack";
const IDX = "__afkIdx";
/** Entries remembered; older ones go first. A tab rarely makes this many. */
const KEEP = 400;
/** How long a click by place stays waiting for the push it starts. A cold compile on a dev server can take seconds. */
const PLACE_MS = 10_000;

function load(): Record_ {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (raw) {
      const r = JSON.parse(raw) as Partial<Record_>;
      return { names: r.names ?? {}, from: r.from ?? {}, step: r.step ?? {}, order: r.order ?? [] };
    }
  } catch {}
  return { names: {}, from: {}, step: {}, order: [] };
}

function save(r: Record_) {
  while (r.order.length > KEEP) {
    const old = r.order.shift()!;
    delete r.names[old];
    delete r.from[old];
    delete r.step[old];
  }
  try {
    sessionStorage.setItem(KEY, JSON.stringify(r));
  } catch {}
}

function touch(r: Record_, id: string) {
  const i = r.order.indexOf(id);
  if (i >= 0) r.order.splice(i, 1);
  r.order.push(id);
}

function mint(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function current(): { id: string | null; idx: number } {
  const s = window.history.state as State;
  const id = s && typeof s[ID] === "string" ? (s[ID] as string) : null;
  const idx = s && typeof s[IDX] === "number" ? (s[IDX] as number) : 0;
  return { id, idx };
}

/**
 * The page a path is on. Todos names its selection in the path rather than
 * the query (`useTodoPath`): `/p/<slug>/todos/<ref>` is a todo drilled into
 * on `/p/<slug>/todos`, the same page, so opening one is a step within it
 * (AFK-986).
 */
export function pageOf(pathname: string): string {
  const todo = /^(\/p\/[^/]+\/todos)\/[^/]+\/?$/.exec(pathname);
  return todo ? todo[1] : pathname;
}

function pathOf(url: string | URL | null | undefined): URL {
  return new URL(url == null ? window.location.href : String(url), window.location.href);
}

let placeAt = 0;
let upAt = 0;
const listeners = new Set<() => void>();
// Deferred: a push is made from Next's insertion effect, where React allows
// no update.
function notify() {
  queueMicrotask(() => listeners.forEach((l) => l()));
}

let installed = false;

/**
 * Wrap the history methods so every entry keeps its id, and listen for clicks
 * by place. Idempotent; called at module load in the browser, before Next's
 * router patches the same methods, and again harmlessly after.
 */
export function install() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  const push = window.history.pushState.bind(window.history);
  const replace = window.history.replaceState.bind(window.history);

  window.history.replaceState = function (data: unknown, unused: string, url?: string | URL | null) {
    const { id, idx } = current();
    const next = { ...((data as State) ?? {}) } as Record<string, unknown>;
    if (typeof next[ID] !== "string") {
      next[ID] = id ?? mint();
      next[IDX] = idx;
    }
    replace(next, unused, url);
    notify();
  };

  window.history.pushState = function (data: unknown, unused: string, url?: string | URL | null) {
    const was = current();
    const before = pathOf(null);
    const after = pathOf(url);
    const id = mint();
    const idx = was.idx + 1;
    const r = load();
    const byPlace = placeAt > Date.now() - PLACE_MS;
    placeAt = 0;
    const up = upAt > Date.now() - PLACE_MS;
    upAt = 0;
    if (!byPlace && was.id) {
      if (pageOf(after.pathname) === pageOf(before.pathname)) {
        // A step within one page keeps how the page was arrived at, and
        // remembers the entry it stepped from, for a view's own back.
        const inherited = r.from[was.id];
        if (inherited) r.from[id] = inherited;
        // Not for a push up to a view's place, though: that place's own back
        // would step back down into the view it came up from (AFK-986).
        if (!up) r.step[id] = { id: was.id, idx: was.idx };
      } else if (!up) {
        // A push up to another page (the page back's link to its parent)
        // records nothing, so the parent reads as if arrived at cold and
        // never offers a way back down (the plan's Decided 9, AFK-1019).
        const name = r.names[was.id];
        r.from[id] = {
          id: was.id,
          idx: was.idx,
          label: name && name.path === before.pathname ? name.label : "Back",
          href: before.pathname + before.search,
        };
      }
      touch(r, id);
      save(r);
    }
    push({ ...((data as State) ?? {}), [ID]: id, [IDX]: idx }, unused, url);
    notify();
  };

  // Every click says whether the next push is by place: the last click is
  // the one that started it.
  document.addEventListener(
    "click",
    (e) => {
      const t = e.target as Element | null;
      const plain = e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
      placeAt = plain && t?.closest?.("[data-nav-place]") ? Date.now() : 0;
    },
    true,
  );
  window.addEventListener("popstate", notify);

  // The entry this document opened on gets its id now, so a page that
  // names itself before Next's first commit has somewhere to write.
  if (!current().id) window.history.replaceState(window.history.state, "");
}

if (typeof window !== "undefined") install();

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

const snapshot = () => current().id;
const serverSnapshot = () => null;

/** The current entry's id, live across pushes, replaces and traversals; null on the server. */
export function useEntryId(): string | null {
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot);
}

/** Where the current entry was arrived from inside afk in this tab, or null when it was arrived at cold. */
export function backFrom(id: string | null): BackFrom | null {
  if (!id || typeof window === "undefined") return null;
  return load().from[id] ?? null;
}

/** Record what the current entry's page calls itself, for a page arrived at from it. */
export function namePlace(label: string) {
  const { id } = current();
  if (!id) return;
  const r = load();
  const path = window.location.pathname;
  const was = r.names[id];
  if (was && was.path === path && was.label === label) return;
  r.names[id] = { path, label };
  touch(r, id);
  save(r);
}

/** Go back to where the current entry came from: a step in the browser's history. */
export function goBack(from: BackFrom) {
  const delta = from.idx - current().idx;
  if (delta < 0) window.history.go(delta);
  else window.history.back();
}

/** For an entry pushed within one page, the entry it was pushed from; null for one arrived at any other way. */
export function stepFrom(id: string | null): Entry | null {
  if (!id || typeof window === "undefined") return null;
  return load().step[id] ?? null;
}

/**
 * Say the next push goes up: out of a view to the place it sits in (an
 * `InPlaceBack` with no step to take), so it records no step, or from a page
 * to its parent (`BackControl`'s up-link), so it records no `from`. A place
 * reached by going up must not offer a way back down to where you left.
 */
export function goingUp() {
  upAt = Date.now();
}

/** Go to an earlier entry of this tab: a step back in the browser's history. */
export function goTo(entry: Pick<Entry, "idx">) {
  const delta = entry.idx - current().idx;
  if (delta < 0) window.history.go(delta);
  else window.history.back();
}
