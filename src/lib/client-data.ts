"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import type { Sent } from "./write-gate";
import type { DocWithWriter } from "./domain/documents";
import { docOwnerHref } from "./doc-href";
import { paced, useIdle, watchIdle } from "./idle-client";
import { behindBuild } from "./build-client";
import { liveConnected, useLive, watchLive } from "./live-client";
import { shareEqual } from "./share-equal";
import { refetchHeaders, SUPERSEDED_HEADER } from "./refetch-mark";

/**
 * The client data seam: every view reads the store through these hooks and
 * writes through mutate(). The store changes under the UI while sessions
 * work, and the platform says so over the live channel (`live-client.ts`,
 * ADR 0032) — so a read refetches when it is nudged, and polls only as a
 * fallback.
 */

/**
 * The fallback cadence, with the channel up. Not zero: the nudge covers the
 * store and the runs, and a minute is short enough that anything nobody
 * thought to wire — a process this app does not own touching the database,
 * some future state held only in memory — still arrives on its own. The
 * question of whether to keep it at all is AFK-274's, to be asked once the
 * nudges have been watched for a while.
 */
export const POLL_MS = 60_000;

/**
 * ...and the cadence with the channel down, which is what every view did at
 * every moment until AFK-274. A page whose websocket cannot be made — an old
 * browser, a proxy that will not upgrade, a side port that never bound — is
 * no worse off than it was.
 */
export const OFFLINE_POLL_MS = 5000;

/**
 * The cadence for a view that times its own poll: the minute with the channel
 * up, five seconds with it down, and the minute either way while nobody is
 * using the page (AFK-2328).
 */
export function usePollCadence(live: boolean): number {
  const idle = useIdle();
  return live || idle ? POLL_MS : OFFLINE_POLL_MS;
}

/**
 * How long a wait has to last before it is worth saying so. A local load lands
 * inside a couple of frames, so announcing it there would be a line that
 * appears and vanishes; a phone on a bad connection waits long enough to want
 * telling.
 */
export const WAIT_ANNOUNCE_MS = 200;

/** `flag`, but only once it has held for `ms` — false the instant it drops. */
export function useDelayed(flag: boolean, ms: number = WAIT_ANNOUNCE_MS): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!flag) {
      setHeld(false);
      return;
    }
    const t = setTimeout(() => setHeld(true), ms);
    return () => clearTimeout(t);
  }, [flag, ms]);
  return held;
}

/**
 * One request in flight at a time, and at most one more after it (AFK-718).
 * A nudge, the poll and a page coming back can all ask while a fetch is on
 * its way; each of them is answered by a fetch that starts after it asked,
 * but however many ask, that is one more fetch, not one each. Under a busy
 * board the live channel nudges about once a second, and a slow endpoint
 * would otherwise have several requests of every hook on the wire at once.
 */
export function singleFlight(load: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let again = false;
  return function ask(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          await load();
        } while (again);
      } finally {
        running = null;
      }
    })();
    return running;
  };
}

/**
 * One URL's data, shared by every `useDetail` showing it (AFK-729): one
 * request per URL however many components read it, ref-counted. The decks on
 * the product manager's stage were fetched three times, a todo pane's spend
 * and references several times per open.
 *
 * When the last of them unmounts the entry is kept (AFK-3083), with its data
 * and ETag, for `KEEP_MS` and among the `KEEP_MAX` URLs left most recently:
 * a page you go back to draws its last answer in its first render, and its
 * mount refetches at once, so what changed swaps in and an unchanged answer
 * is a 304. A kept entry polls nothing and hears no nudge.
 *
 * The entry holds the response's ETag and sends it back as `If-None-Match`:
 * an unchanged answer is a 304 with no body, and keeps what is on screen
 * (ADR 0062). A 304's `res.ok` is false, so it is a success here, never a
 * failure and never missing.
 *
 * A fetch of an answer the entry already draws, asked by a nudge, the poll
 * or a kept answer's remount, carries the refetch mark (`refetch-mark.ts`,
 * AFK-6307), so route timings tally it apart from the looks people wait on.
 * A first look, with nothing drawn yet, carries none, and nor does a fetch
 * `refresh()` asks for, which a press may await: one asked while a marked
 * fetch is on its way makes the fetch after it unmarked.
 */
interface Entry {
  url: string;
  data: unknown;
  missing: boolean;
  /** Why the last read failed, in `failureLine`'s words, while there is nothing to show (AFK-4090). */
  failure: string | null;
  snapshot: { data: unknown; missing: boolean; failure: string | null };
  etag: string | null;
  /** The text last set, so an unchanged response is not set again. */
  lastText: string | null;
  listeners: Set<() => void>;
  refs: number;
  /** Each mounted hook's `pollMs`. */
  polls: Map<symbol, number | null>;
  timer: ReturnType<typeof setInterval> | null;
  /** While kept with no reader: the timer that drops it. */
  dropTimer: ReturnType<typeof setTimeout> | null;
  /** A fetch a person's press may await: never marked a refetch. */
  refresh: () => Promise<void>;
  /** A fetch asked by a nudge, the poll or a remount: marked a refetch where the entry draws an answer. */
  again: () => Promise<void>;
  /** Whether a `refresh()` asked since the last fetch began, so the next is unmarked. */
  pressed: boolean;
  /** A nudge already asked for a fetch in this tick: every hook on the URL hears the same nudge. */
  nudged: boolean;
}

const NOTHING = { data: null, missing: false, failure: null };

/** A response's ETag, if it has one: a stand-in response may carry no headers at all. */
function etagOf(res: Response): string | null {
  return res.headers?.get?.("ETag") ?? null;
}
const entries = new Map<string, Entry>();

/** How long a URL's last answer is kept after its last reader unmounts (AFK-3083, ADR 0062). */
export const KEEP_MS = 5 * 60_000;
/** The most URLs kept with no reader; the one left longest ago goes first. */
export const KEEP_MAX = 20;
/** The URLs kept with no reader, the one left longest ago first. */
const kept = new Set<string>();

function drop(url: string): void {
  const entry = entries.get(url);
  kept.delete(url);
  if (!entry || entry.refs > 0) return;
  if (entry.dropTimer) clearTimeout(entry.dropTimer);
  entries.delete(url);
}

function keep(entry: Entry): void {
  kept.delete(entry.url);
  kept.add(entry.url);
  if (entry.dropTimer) clearTimeout(entry.dropTimer);
  entry.dropTimer = setTimeout(() => drop(entry.url), KEEP_MS);
  while (kept.size > KEEP_MAX) drop(kept.values().next().value as string);
}

/**
 * Drop what is kept for one URL with no reader, so its next reader waits on a
 * fetch of its own rather than drawing what the last read left: a press that
 * asks again for a read that failed draws *Loading…*, never the old failure
 * at once (AFK-11914). A URL something still reads keeps its entry.
 */
export function forget(url: string): void {
  drop(url);
}

/**
 * Drop every answer kept with no reader. After a write of the person's own
 * (`mutate`), so going back to a page never shows it as it was before the
 * write, which would read as the write undone; and when the person signed in
 * changes, since each is sent only their own scopes' rows (ADR 0077).
 */
export function forgetKept(): void {
  for (const url of [...kept]) drop(url);
}

/**
 * Read one URL again for every hook showing it, as its own `refresh` does: a
 * write that changes another view on the page re-reads that view too
 * (AFK-14736). A URL nothing shows, kept or never read, is left unread.
 */
export function reread(url: string): Promise<void> {
  const entry = entries.get(url);
  return entry && entry.refs > 0 ? entry.refresh() : Promise.resolve();
}

// The suite's setup empties the keep after every test of a file that loaded
// this module (`test-setup.ts`), so no test draws another's answer.
(globalThis as { __afkClientDataLoaded?: boolean }).__afkClientDataLoaded = true;

let keptFor: string | null | undefined;
/** Who is signed in, as the page was drawn for them: a different person empties the keep. */
export function keepFor(personId: string | null): void {
  if (keptFor !== undefined && keptFor !== personId) forgetKept();
  keptFor = personId;
}

function tell(entry: Entry): void {
  entry.snapshot = { data: entry.data, missing: entry.missing, failure: entry.failure };
  for (const listener of [...entry.listeners]) listener();
}

function entryFor(url: string): Entry {
  let entry = entries.get(url);
  if (entry) return entry;
  const made: Entry = {
    url,
    data: null,
    missing: false,
    failure: null,
    snapshot: NOTHING,
    etag: null,
    lastText: null,
    listeners: new Set(),
    refs: 0,
    polls: new Map(),
    timer: null,
    dropTimer: null,
    refresh: async () => {},
    again: async () => {},
    pressed: false,
    nudged: false,
  };
  // One request in flight at a time and at most one after it (AFK-718),
  // now per URL rather than per hook.
  const flight = singleFlight(async () => {
    // A page behind the server's build reads nothing more until the person
    // reloads it (AFK-2875): its code may not draw what the new server sends.
    if (behindBuild()) return;
    const refetch = !made.pressed && (made.data !== null || made.missing);
    made.pressed = false;
    try {
      const tag = made.etag ? { "If-None-Match": made.etag } : undefined;
      const res = await fetch(url, refetch ? { headers: refetchHeaders(tag) } : tag ? { headers: tag } : undefined);
      // A response for an entry since dropped is dropped.
      if (entries.get(url) !== made) return;
      if (res.status === 304) {
        if (made.missing || made.failure) {
          made.missing = false;
          made.failure = null;
          tell(made);
        }
        return;
      }
      if (!res.ok) {
        if (res.status === 404 && !made.missing) {
          made.missing = true;
          tell(made);
        } else if (res.status !== 404) {
          await failed(made, res);
        }
        return;
      }
      const body = await res.json();
      if (entries.get(url) !== made) return;
      made.etag = etagOf(res);
      const text = JSON.stringify(body);
      const wasMissing = made.missing || made.failure !== null;
      made.missing = false;
      made.failure = null;
      if (text === made.lastText) {
        if (wasMissing) tell(made);
        return;
      }
      made.lastText = text;
      // What did not change keeps its identity (AFK-725): a memoised row
      // whose data did not move skips the render the rest gets.
      made.data = made.data === null ? body : shareEqual(made.data, body);
      tell(made);
    } catch (e) {
      // Transient network failure; the next poll (or refresh) retries.
      if (entries.get(url) === made) await failed(made, e);
    }
  });
  made.refresh = () => {
    made.pressed = true;
    return flight();
  };
  made.again = flight;
  entries.set(url, made);
  return made;
}

/**
 * A read that failed, a 404 and a `superseded` 409 aside: while the entry
 * has nothing to show it holds why, in `failureLine`'s words, so a region
 * can say so in place of *Loading…* (AFK-4090). A refetch that fails with an answer on screen says
 * nothing (*A refetch leaves the last answer on screen*).
 */
async function failed(entry: Entry, reply: Response | unknown): Promise<void> {
  if (entry.data !== null || superseded(reply)) return;
  const line = await failureLine(reply);
  if (entries.get(entry.url) !== entry || entry.data !== null || line === entry.failure) return;
  entry.failure = line;
  tell(entry);
}

/**
 * The poll the entry's hooks ask for: the shortest, and the offline cadence
 * with the channel down, slowed to the minute while the page is idle
 * (AFK-2328).
 */
function retime(entry: Entry): void {
  if (entry.timer) clearInterval(entry.timer);
  entry.timer = null;
  const asked = [...entry.polls.values()].filter((ms): ms is number => ms !== null);
  if (asked.length === 0 || entry.refs === 0 || entries.get(entry.url) !== entry) return;
  const ms = Math.min(...asked);
  entry.timer = setInterval(() => void entry.again(), paced(liveConnected() ? ms : Math.min(ms, OFFLINE_POLL_MS)));
}

function acquire(url: string, listener: () => void): () => void {
  const entry = entryFor(url);
  entry.listeners.add(listener);
  if (entry.refs++ === 0) {
    // A first reader, of a new entry or a kept one: a mount always refetches,
    // so a kept answer is never drawn without a fetch behind it.
    kept.delete(url);
    if (entry.dropTimer) clearTimeout(entry.dropTimer);
    entry.dropTimer = null;
    retime(entry);
    void entry.again();
  }
  return () => {
    entry.listeners.delete(listener);
    entry.refs--;
    if (entry.refs > 0) return;
    retime(entry);
    keep(entry);
  };
}

/**
 * A nudge, heard by one of the URL's hooks. The channel tells every hook in
 * one synchronous pass, so the first of them asks for the fetch and the rest
 * of that pass are the same nudge: one fetch per URL per change.
 */
function nudged(url: string): void {
  const entry = entries.get(url);
  if (!entry || entry.nudged) return;
  entry.nudged = true;
  queueMicrotask(() => {
    entry.nudged = false;
  });
  void entry.again();
}

// The cadence follows the channel and the page: every entry is retimed as the
// channel goes up or down, and as the page goes idle or comes back.
let watching = false;
function watchCadence(): void {
  if (watching || typeof window === "undefined") return;
  watching = true;
  const retimeAll = () => {
    for (const entry of entries.values()) retime(entry);
  };
  watchLive(retimeAll);
  watchIdle(retimeAll);
}

/**
 * Fetch + nudge + missing state for a view's backing endpoint. `missing`
 * latches on a 404 (the view renders its preamble) and clears on the next
 * success; any other failure leaves what is on screen standing for the next
 * refetch to replace. `data` stays null until the first successful load (the
 * loading state), and keeps the last endpoint's data while a new one loads.
 * `setData` is for optimistic updates — the server is authoritative on the
 * next refresh — and every hook showing the URL sees it. `pollMs: null`
 * fetches once, and a hook that fetches once stays out of the live channel
 * altogether: it means what it says.
 *
 * An explicit `pollMs` is a ceiling rather than a cadence — it is honoured
 * with the channel up, and with it down the hook never waits longer than the
 * old five seconds. While the page is idle every poll slows to the minute
 * (AFK-2328).
 *
 * **One fetch per URL per change** (AFK-718, AFK-729): every hook on a URL
 * shares one entry, which fetches once per nudge however many hooks hear it
 * (`nudged`) and keeps one request in flight (`singleFlight`); a response for a URL whose entry has been
 * dropped is dropped; a 304, or one whose text is what the last one said, is not set,
 * so nothing below it re-renders for a change that was somebody else's.
 */
export function useDetail<T>(
  endpoint: string,
  opts: { pollMs?: number | null } = {},
) {
  const pollMs = opts.pollMs === undefined ? POLL_MS : opts.pollMs;
  const subscribe = useCallback((listener: () => void) => acquire(endpoint, listener), [endpoint]);
  const snapshot = useSyncExternalStore(
    subscribe,
    () => entries.get(endpoint)?.snapshot ?? NOTHING,
    () => NOTHING,
  );
  // The last data shown, so a new endpoint loading keeps the old on screen.
  const shown = useRef<T | null>(null);
  if (snapshot.data !== null) shown.current = snapshot.data as T;
  const data = (snapshot.data ?? shown.current) as T | null;

  useEffect(() => {
    watchCadence();
    const entry = entryFor(endpoint);
    const me = Symbol(endpoint);
    entry.polls.set(me, pollMs);
    retime(entry);
    return () => {
      entry.polls.delete(me);
      retime(entry);
    };
  }, [endpoint, pollMs]);

  // An optimistic write makes the last text and ETag no guide to what is on
  // screen: the next response is set whatever it says.
  const setData = useCallback(
    (next: T | null | ((prev: T | null) => T | null)) => {
      const entry = entries.get(endpoint);
      if (!entry) return;
      const value = typeof next === "function" ? (next as (prev: T | null) => T | null)(entry.data as T | null) : next;
      entry.lastText = null;
      entry.etag = null;
      entry.data = value;
      if (value === null) shown.current = null;
      tell(entry);
    },
    [endpoint],
  );

  const refresh = useCallback(() => entries.get(endpoint)?.refresh() ?? Promise.resolve(), [endpoint]);
  // A hook that fetches once stays out of the live channel altogether.
  const onNudge = useCallback(() => nudged(endpoint), [endpoint]);
  useLive(pollMs === null ? null : onNudge);

  // Why the first read failed, until one succeeds; never while this endpoint's
  // own answer is shown. A new endpoint whose first read fails says so even
  // while the last endpoint's answer stands in for it, as a what-if does (AFK-4652).
  const failure = snapshot.data === null ? snapshot.failure : null;
  return { data, setData, missing: snapshot.missing, failure, refresh };
}

/**
 * How long one attempt of a place's own read may take before it gives up
 * (AFK-9351): past the hub door's 15 seconds, so on a hub the door's 504
 * words it first, and off a hub no attempt hangs and holds the gate shut.
 */
export const ATTEMPT_DEADLINE_MS = 20_000;

/** The gap after a place's first failed read, doubling at each failure in a row up to `POLL_MS` (AFK-9351). */
export const FIRST_GAP_MS = 1000;

/**
 * A request's signal for one attempt: aborted at `ATTEMPT_DEADLINE_MS`, or by
 * `end`, which the attempt's clean-up calls. Ending one that has answered
 * aborts nothing.
 */
export function attemptSignal(): { signal: AbortSignal; end: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ATTEMPT_DEADLINE_MS);
  return {
    signal: controller.signal,
    end: () => {
      clearTimeout(timer);
      controller.abort();
    },
  };
}

/**
 * A count that moves while `failed` holds (AFK-8509), so a place whose read
 * failed, and that otherwise reads only when it opens, reads again by
 * itself, one request at a time (AFK-9351). The place hands each attempt to
 * `reading`; while one is out, a nudge or the minute's tick moves nothing,
 * and once it has ended the next waits out a gap that starts at a second
 * and doubles at each failure in a row up to `POLL_MS`. The first nudge or
 * tick past the gap moves the count once. A success, a new `key` or a
 * reopen (`failed` dropping) starts the gaps again, and only the newest
 * attempt's end opens the gate, since a new key starts an attempt while the
 * last is still out. While nothing has failed it subscribes to nothing, so a
 * fetch-once dialog opens no socket.
 */
export function useAgainWhile(failed: boolean, key?: unknown): { tries: number; reading: <T>(attempt: Promise<T>) => Promise<T> } {
  const [tries, setTries] = useState(0);
  const gate = useRef({ newest: 0, out: false, endedAt: 0, inRow: 0 });
  useEffect(() => {
    gate.current.inRow = 0;
  }, [failed, key]);
  const again = useCallback(() => {
    const g = gate.current;
    if (g.out || Date.now() - g.endedAt < Math.min(POLL_MS, FIRST_GAP_MS * 2 ** g.inRow)) return;
    g.inRow++;
    // Until the attempt this asks for begins, the gap holds the next nudge back.
    g.endedAt = Date.now();
    setTries((n) => n + 1);
  }, []);
  const reading = useCallback(<T>(attempt: Promise<T>): Promise<T> => {
    const g = gate.current;
    const mine = ++g.newest;
    g.out = true;
    const end = () => {
      if (g.newest !== mine) return;
      g.out = false;
      g.endedAt = Date.now();
    };
    attempt.then(end, end);
    return attempt;
  }, []);
  useLive(failed ? again : null);
  useEffect(() => {
    if (!failed) return;
    const t = setInterval(again, POLL_MS);
    return () => clearInterval(t);
  }, [failed, again]);
  return { tries, reading };
}

/**
 * A read a place makes when it opens, outside `useDetail` (AFK-8509): its
 * answer, `missing` where the reply means there is none (a 404 unless `none`
 * says otherwise), and `failure`, why the read failed in `failureLine`'s
 * words, while there is no answer to show. A read that failed reads again,
 * one request at a time and backing off to `POLL_MS` (`useAgainWhile`,
 * AFK-9351), and at the next open of its place; a read that answered reads
 * nothing more until the URL changes. Each attempt gives up at
 * `ATTEMPT_DEADLINE_MS`, and the clean-up aborts it. The reply is afk's JSON
 * (`readReply`), or its text with `text`. A null URL reads nothing.
 */
export function useReadOnce<T>(
  url: string | null,
  opts: { text?: boolean; none?: (status: number) => boolean } = {},
): { data: T | null; missing: boolean; failure: string | null } {
  const [state, setState] = useState<{ url: string | null; data: T | null; missing: boolean; failure: string | null }>({
    url,
    data: null,
    missing: false,
    failure: null,
  });
  const mine = state.url === url ? state : { url, data: null, missing: false, failure: null };
  const { tries, reading } = useAgainWhile(url !== null && mine.failure !== null, url);
  const text = opts.text === true;
  const none = useRef(opts.none);
  none.current = opts.none;

  useEffect(() => {
    if (url === null || behindBuild()) return;
    let live = true;
    const { signal, end } = attemptSignal();
    const fail = (line: string) => {
      if (live) setState((s) => (s.url === url && s.data !== null ? s : { url, data: null, missing: false, failure: line }));
    };
    void reading((async () => {
      let res: Response;
      try {
        res = await fetch(url, { signal });
      } catch (e) {
        fail(await failureLine(e));
        return;
      }
      if (!live) return;
      if (!res.ok && (none.current ?? ((status: number) => status === 404))(res.status)) {
        setState({ url, data: null, missing: true, failure: null });
        return;
      }
      if (text) {
        if (!res.ok) return fail(await failureLine(res));
        let body = "";
        try {
          // A test's stub may carry no body at all.
          if (typeof res.text === "function") body = await res.text();
        } catch (e) {
          return fail(await failureLine(e));
        }
        if (live) setState({ url, data: body as T, missing: false, failure: null });
        return;
      }
      const reply = await readReply<T>(res);
      if (!reply.ok) return fail(reply.line);
      if (live) setState({ url, data: reply.data, missing: false, failure: null });
    })());
    return () => {
      live = false;
      end();
    };
  }, [url, text, tries, reading]);

  return { data: mine.data, missing: mine.missing, failure: mine.data === null ? mine.failure : null };
}

/**
 * One piece of navigation state, held in the query string so a reload — or a
 * shared link — lands back in the same place. The URL is the only copy; the
 * value is read from it and written straight back with `history.replaceState`,
 * which the App Router intercepts and feeds to `useSearchParams` (see
 * `docs/01-app/01-getting-started/04-linking-and-navigating.md`) — no server
 * round-trip, no second source of truth.
 *
 * `replaceState`, not `pushState`: clicking through a doc tree should not cost
 * ten Back presses to leave the page. The fallback is omitted from the URL, so
 * a page sitting at its default keeps a clean address.
 *
 * The setter re-reads `window.location.search` rather than the rendered
 * params, so two writes in one tick (select a doc *and* clear the page) both
 * survive.
 *
 * Anyone can type anything into an address bar, so a param with a fixed set of
 * values passes `values`: an unrecognised one reads as the fallback rather
 * than as a value no branch handles.
 */
/**
 * True when the layout is in its one-column, drill-down mode — below `lg`,
 * the breakpoint every split in the app stacks at.
 *
 * Only safe from an event handler: reading it during render would differ
 * between server and client and tear hydration. Layout itself is done in CSS;
 * this exists for the decisions CSS cannot make, like whether opening a detail
 * is a navigation (and so wants a history entry Back can undo) or just a
 * selection beside the list.
 */
export function isCompactViewport(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia("(max-width: 1023.98px)").matches
  );
}

/** Re-read the viewport as it crosses `lg`. */
function onBreakpoint(change: () => void) {
  const query = window.matchMedia("(max-width: 1023.98px)");
  query.addEventListener("change", change);
  return () => query.removeEventListener("change", change);
}

/**
 * `isCompactViewport` as render state, for a view that draws one layout
 * rather than both with CSS picking (AFK-725). The server and the first
 * client render read wide, and a compact viewport re-renders once hydrated.
 */
export function useCompactViewport(): boolean {
  return useSyncExternalStore(onBreakpoint, isCompactViewport, () => false);
}

/**
 * Whether a media query matches, as render state, read as
 * `useCompactViewport` reads `lg`: false on the server and the first client
 * render. For a row that can't say in CSS what draws in it (AFK-9831).
 */
export function useMediaMatch(query: string): boolean {
  const subscribe = useCallback(
    (change: () => void) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", change);
      return () => list.removeEventListener("change", change);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches, () => false);
}

/**
 * How a URL-state write lands in session history. `replace` (the default) is
 * right for a selection that refines the current view; `push` for one that
 * opens something a Back press should close — a full-screen overlay on a
 * phone, say.
 */
export type UrlHistoryMode = "push" | "replace";

type UrlStateSetter<T> = (value: T, history?: UrlHistoryMode) => void;

export function useUrlState<T extends string>(
  key: string,
  fallback: T,
  values?: readonly T[],
): [T, UrlStateSetter<T>];
export function useUrlState<T extends string = string>(
  key: string,
  fallback: null,
  values?: readonly T[],
): [T | null, UrlStateSetter<T | null>];
export function useUrlState(
  key: string,
  fallback: string | null,
  values?: readonly string[],
): [string | null, UrlStateSetter<string | null>] {
  const searchParams = useSearchParams();
  const raw = searchParams.get(key);
  const value = raw !== null && (!values || values.includes(raw)) ? raw : fallback;

  const set = useCallback(
    (next: string | null, history: UrlHistoryMode = "replace") => {
      const params = new URLSearchParams(window.location.search);
      if (next === null || next === fallback) params.delete(key);
      else params.set(key, next);
      const query = params.toString();
      const url = query
        ? `${window.location.pathname}?${query}`
        : window.location.pathname;
      // Next patches both history methods, so either keeps useSearchParams in
      // step — the only difference is whether Back can undo it.
      if (history === "push") window.history.pushState(null, "", url);
      else window.history.replaceState(null, "", url);
    },
    [key, fallback],
  );

  return [value, set];
}

/**
 * A page asked for what it can't draw drops it from its URL (AFK-3103, the
 * UX standard's *A URL names what its page draws*), as `useDoc` drops
 * `?doc=`. `gone` is what the URL names where the loaded data has no such
 * thing, and null otherwise; `drop` replaces the URL, never adding a
 * history step. Only once a read made since it was asked has answered, so
 * a kept answer from before the thing arrived never drops a link to it:
 * `refresh` resolves after such a read (`singleFlight`), and `drop` runs in
 * the render after it only where the same thing is still gone.
 */
export function useDropWhenGone(gone: string | null, refresh: () => Promise<unknown> | void, drop: () => void): void {
  const [read, setRead] = useState<string | null>(null);
  // A link back to the same thing later reads afresh too.
  if (gone === null && read !== null) setRead(null);
  useEffect(() => {
    if (gone === null) return;
    let live = true;
    void Promise.resolve(refresh()).then(() => {
      if (live) setRead(gone);
    });
    return () => {
      live = false;
    };
  }, [gone, refresh]);
  useEffect(() => {
    if (gone !== null && read === gone) drop();
  }, [gone, read, drop]);
}

/**
 * An open document, kept fresh as sessions edit it: fetch + poll with
 * updatedAt change-detection — the previous object is returned when nothing
 * changed, so Markdown memoisation holds (the renderer-identity comment in
 * Markdown.tsx is load-bearing). A 404 or a 403 drops the selection: the
 * door refuses a document it can't place, a gone one among them, with a 403
 * before the route's 404 (AFK-1155), so either says this reader has nothing
 * to read there (AFK-7208). `onGone` runs just before the drop, and
 * `docGone` stays true until another document is picked.
 *
 * Owner policy is the caller's: pass `owner` to redirect docs owned
 * elsewhere to their own page (docOwnerHref), falling back to inline render
 * when the owner has no page (epic-owned). Omit it to render any owner
 * inline — cross-altitude reads without leaving the page.
 *
 * The selection lives in `?doc=` (useUrlState), so every page that renders a
 * doc tree is deep-linkable and reload-stable without threading anything
 * through the server component.
 *
 * `docFailure` says why, in `failureLine`'s words, while the selected
 * document's first load has failed (AFK-4652); a later load that fails with
 * the article on screen says nothing.
 */
export function useDoc(
  opts: { owner?: { key: "productId" | "clientId"; id: string }; onGone?: () => void } = {},
) {
  const router = useRouter();
  const [selectedDocId, setSelectedDocId] = useUrlState("doc", null);
  const [doc, setDoc] = useState<DocWithWriter | null>(null);
  const [failed, setFailed] = useState<{ id: string; line: string } | null>(null);
  // The document the link named, once its read said it is gone to this reader.
  const [gone, setGone] = useState<string | null>(null);
  if (gone !== null && selectedDocId !== null && selectedDocId !== gone) setGone(null);
  const onGone = useRef(opts.onGone);
  onGone.current = opts.onGone;
  const ownerKey = opts.owner?.key;
  const ownerId = opts.owner?.id;

  // What the selection is *now*, for a response that lands after it moved.
  // The effect below used to hold that in a `cancelled` flag over its own
  // closure; the load is a callback of its own since the live channel calls
  // it too, so the flag becomes a ref. Without it a 404 for the document you
  // just left clears the selection you just made.
  const showing = useRef(selectedDocId);
  showing.current = selectedDocId;
  // The open document's ETag, sent back so an unchanged one is a 304 (AFK-729).
  const etag = useRef<{ id: string; tag: string } | null>(null);

  // Extracted from the effect below so the live channel can call it: an open
  // document being edited by a session is the case this channel exists for,
  // and waiting five seconds to see a paragraph land is what it used to cost.
  // One request at a time, as `useDetail`'s (AFK-718).
  const load = useMemo(() => singleFlight(async () => {
    if (!selectedDocId || behindBuild()) return;
    // A failed load kept only while it is still the selection's.
    const failedLoad = async (id: string, reply: Response | unknown) => {
      const line = await failureLine(reply);
      if (showing.current === id) setFailed((was) => (was?.id === id && was.line === line ? was : { id, line }));
    };
    try {
      // The article on screen is the selection's once its tag is: a fetch
      // then is a refetch, at a nudge, the poll or a cadence's change (AFK-6307).
      const held = etag.current?.id === selectedDocId ? etag.current.tag : null;
      const res = await fetch(
        `/api/docs/doc?id=${encodeURIComponent(selectedDocId)}`,
        held ? { headers: refetchHeaders({ "If-None-Match": held }) } : undefined,
      );
      if (showing.current !== selectedDocId) return;
      // Unchanged: the article on screen stands. Not ok, and not missing.
      if (res.status === 304) return;
      if (!res.ok) {
        // Only a document that is gone, or the door's refusal of one it can't
        // place, drops the selection; a 5xx leaves the article standing for
        // the next load.
        if (res.status === 404 || res.status === 403) {
          onGone.current?.();
          setGone(selectedDocId);
          setSelectedDocId(null);
        } else await failedLoad(selectedDocId, res);
        return;
      }
      const data: { doc: DocWithWriter } = await res.json();
      if (showing.current !== selectedDocId) return;
      if (ownerKey && data.doc[ownerKey] !== ownerId) {
        const target = docOwnerHref(data.doc);
        if (target) {
          router.push(target);
          return;
        }
      }
      // Kept only once the article is on screen, so a 304 never stands for
      // one that was not set.
      const tag = etagOf(res);
      etag.current = tag ? { id: selectedDocId, tag } : null;
      // Only re-render the article when the doc actually changed.
      setDoc((prev) =>
        prev?.id === data.doc.id && prev?.updatedAt === data.doc.updatedAt ? prev : data.doc,
      );
      setFailed(null);
    } catch (e) {
      // Transient network failure; the next nudge or poll retries.
      await failedLoad(selectedDocId, e);
    }
  }), [selectedDocId, setSelectedDocId, ownerKey, ownerId, router]);


  const live = useLive(selectedDocId ? load : null);
  const cadence = usePollCadence(live);

  useEffect(() => {
    if (!selectedDocId) {
      setDoc(null);
      // The article is gone, so its tag no longer stands for one on screen:
      // reopening the same document (Forward, say) would get a 304 and
      // show nothing (AFK-985).
      etag.current = null;
      return;
    }
    load();
    const t = setInterval(load, cadence);
    return () => clearInterval(t);
  }, [selectedDocId, load, cadence]);

  // The doc last fetched may be the one selected before: forget it the moment
  // the selection moves, so the old article never sits under the new pick.
  const current = doc && doc.id === selectedDocId ? doc : null;
  const docFailure = current === null && failed !== null && failed.id === selectedDocId ? failed.line : null;
  const docGone = gone !== null && selectedDocId === null;
  return { doc: current, docLoading: selectedDocId !== null && current === null, docFailure, docGone, selectedDocId, setSelectedDocId };
}

/** A write's body and its type: raw bytes as they are, such as an artefact's send with its diagrams (AFK-14486), anything else as JSON. */
function bodyInit(body: unknown): RequestInit {
  if (body === undefined) return {};
  if (body instanceof Uint8Array) return { headers: { "Content-Type": "application/octet-stream" }, body: body as BodyInit };
  return { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

/**
 * A JSON write: method + Content-Type + body stringify, and the one error
 * shape. Callers branch on `ok` and read the parsed body from `data` (e.g.
 * inline form errors, ids of created things); a failure's `line` is
 * `failureWords`' (AFK-4706), afk's own `{ error }` as it is. A `fetch` that
 * rejects returns rather than throws, `status` 0 and `line` "afk couldn't be
 * reached.", so a press that unlocks after the await always unlocks.
 * A press draws a failure itself, `pressFailure`'s words as `role="alert"`
 * in its region (AFK-11246), never in a dialog or a toast.
 */
export async function mutate<T = unknown>(
  url: string,
  opts: { method?: string; body?: unknown } = {},
): Promise<Sent<T>> {
  let res: Response;
  try {
    res = await fetch(url, { method: opts.method ?? "POST", ...bodyInit(opts.body) });
  } catch (e) {
    const line = await failureLine(e);
    return { ok: false, status: 0, data: {} as T, line };
  }
  forgetKept();
  // Read as text first, so a failure that isn't afk's JSON (the door's 504) still has its words (AFK-2771).
  // A stand-in reply with no text() (a test's) is read by its json() as before.
  const text = typeof res.text === "function" ? await res.text().catch(() => "") : null;
  let data = {} as T;
  if (text === null) data = (await res.json().catch(() => ({}))) as T;
  else {
    try {
      data = JSON.parse(text) as T;
    } catch {
      // Not JSON: `line` says what it was.
    }
  }
  if (res.ok) return { ok: true, status: res.status, data };
  // afk's own `{ error }` reads as it is, whatever the reply's type says; anything else is put in words.
  const error = (data as { error?: unknown } | null)?.error;
  const line = typeof error === "string" && error ? error : failureWords(res.status, res.headers?.get("content-type") ?? "", text ?? "");
  return { ok: false, status: res.status, data, line };
}

/**
 * A failed press's line led by what failed, "Couldn't set the pace: …"
 * (AFK-4706), save for a door's 504, which afk goes on with after the cut, so
 * its words stand alone and end "It may still go through."
 */
export function pressFailure(what: string, failed: { status: number; line: string }): string {
  return mayStillGo(failed) ? failed.line : `${what}: ${failed.line}`;
}

/** Whether a failure is the door's 504, cut while afk goes on with the work, so the press may still have gone through. */
export function mayStillGo(failed: { status: number; line: string }): boolean {
  return failed.status === 504 && failed.line.endsWith(STILL_GOES);
}

/**
 * The line a failed request reads, in the UX standard's words (*A failure
 * reads in afk's words, never the browser's*; AFK-4707). Takes the Response,
 * its body unread, or whatever a `fetch` that never got an answer rejected
 * with. afk's own JSON `{ error }` reads as it is. Any other reply is put in
 * words: its status and first line, the status alone for a page of HTML, or
 * "with nothing more" for an empty one; and a 504 that isn't afk's is the
 * door's, which cuts a request afk goes on with, so it ends "It may still go
 * through." Built here once, so every failure line that adopts it reads the
 * same.
 */
export async function failureLine(reply: Response | unknown): Promise<string> {
  if (!isReply(reply)) return "afk couldn't be reached.";
  let text = "";
  try {
    text = await reply.text();
  } catch {
    // A body cut off mid-read says no more than an empty one.
  }
  return failureWords(reply.status, reply.headers?.get("content-type") ?? "", text);
}

/** A 409 a later ask made moot, such as a tried pace stepped past (AFK-11366): it stays loading, never a failure. */
function superseded(reply: unknown): boolean {
  return isReply(reply) && reply.status === 409 && Boolean(reply.headers?.get?.(SUPERSEDED_HEADER));
}

/** A reply, read by its shape: a test's stub of `fetch` answers with a plain object. */
function isReply(reply: unknown): reply is Response {
  return typeof reply === "object" && reply !== null && typeof (reply as Response).status === "number" && typeof (reply as Response).text === "function";
}

/** How a door's 504 ends: afk goes on with the work after the door cuts the request. */
const STILL_GOES = "It may still go through.";

/** `failureLine`'s words from a reply's status, content type and body, read already. */
export function failureWords(status: number, contentType: string, text: string): string {
  if (contentType.includes("json")) {
    try {
      const error = (JSON.parse(text) as { error?: unknown }).error;
      if (typeof error === "string" && error) return error;
    } catch {
      // Not JSON after all: worded as any other reply.
    }
  }
  const still = status === 504 ? ` ${STILL_GOES}` : "";
  const body = text.trim();
  if (!body) return `afk answered ${status} with nothing more.${still}`;
  if (contentType.includes("html") || /^<(!doctype|html)/i.test(body)) return `afk answered ${status}.${still}`;
  const first = body.split("\n", 1)[0].trim().replace(/[.:;,]+$/, "");
  return `afk answered ${status}: ${first}.${still}`;
}


/**
 * A reply read as afk's JSON, or the line its failure reads (AFK-4624): a
 * reply that isn't ok, or isn't JSON at all (the door's plain-text 504), is
 * put in `failureWords`' words rather than left to the browser's parser,
 * whose error Safari words as "The string did not match the expected
 * pattern." A `fetch` that rejects is the caller's, for `failureLine`.
 */
export async function readReply<T>(reply: Response): Promise<{ ok: true; status: number; data: T } | { ok: false; status: number; line: string }> {
  // A test's stub of `fetch` may answer with a plain object that has `json` alone, as `failureLine` allows.
  if (typeof reply.text !== "function") {
    if (reply.ok) {
      try {
        return { ok: true, status: reply.status, data: (await reply.json()) as T };
      } catch {
        // Not JSON: worded below, as a failure.
      }
    }
    return { ok: false, status: reply.status, line: failureWords(reply.status, "", "") };
  }
  let text = "";
  try {
    text = await reply.text();
  } catch {
    // A body cut off mid-read is read as an empty one.
  }
  const contentType = reply.headers?.get("content-type") ?? "";
  if (reply.ok) {
    try {
      return { ok: true, status: reply.status, data: JSON.parse(text) as T };
    } catch {
      // Not JSON: worded below, as a failure.
    }
  }
  return { ok: false, status: reply.status, line: failureWords(reply.status, contentType, text) };
}
