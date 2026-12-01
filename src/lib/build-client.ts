"use client";

import { useSyncExternalStore } from "react";

/**
 * Is this page's build still the server's? (AFK-2875)
 *
 * A tab left open keeps the build it loaded, and an install swaps the server
 * underneath it: the old bundle's lazy chunks are gone, and the old code is
 * about to render the new server's data. So before a page that comes back
 * refetches anything (`live-client.ts`: shown again, back from idle, or the
 * live channel reopening), it asks `/api/version` which build answers now.
 *
 * Where the builds differ (the plan's Decided 9):
 * - with nothing typed on the page, it reloads onto the new build, at most
 *   once for each server build this tab has seen, kept in `sessionStorage`,
 *   so a hub's rolling update answering with two builds by turns can't loop it;
 * - with something typed, or once that one reload is spent, the page stays as
 *   it is and `ReleaseBanner` shows its strip.
 *
 * Either way the page is then *behind*, and stays so until it reloads: every
 * shared read (`client-data.ts`) stops, whichever path found it out, the
 * chrome's own `/api/status` read included. The old build rendering the new
 * server's data is the hazard, on a page in use as on one coming back. A page
 * found behind while it was away, which a hidden tab's own polls find, still
 * reloads when it comes back with nothing typed, under the same once-a-build
 * rule.
 *
 * A chunk the page fails to load is the same news arriving another way: an
 * old build asking a new server for code it no longer has, as a link followed
 * on a page held across an install does. Next shows "This page couldn't
 * load" for it, and the page then checks its build as a returning one does,
 * so it reloads onto the new build or shows the strip.
 *
 * A dev server bakes "dev" and serves "dev", and an unbaked build can never be
 * sure it is behind, so neither checks anything.
 */

const BAKED = process.env.NEXT_PUBLIC_AFK_VERSION;

/** The `sessionStorage` key listing the server builds this tab reloaded for. */
export const RELOADED_KEY = "afk:reloaded-for";

let behind: string | null = null;
const watchers = new Set<() => void>();
let checking: Promise<boolean> | null = null;

/** A version worth comparing: a release's, not a dev server's or an unknown one. */
function comparable(version: string | null | undefined): version is string {
  return !!version && version !== "unknown" && version !== "dev";
}

/** Does this build check at all? Only a baked release does. */
export function checksBuild(): boolean {
  return comparable(BAKED);
}

/** The newer build the server answers with, once this page is known to be behind. */
export function behindBuild(): string | null {
  return behind;
}

/**
 * The server answers with `version`: where that is another build than this
 * page's, the page is behind from now on. Latched, so a server that flaps or
 * goes away mid-swap can't talk it back down.
 */
export function sawServerBuild(version: string | null | undefined): void {
  if (behind || !checksBuild() || !comparable(version) || version === BAKED) return;
  behind = version;
  for (const watcher of [...watchers]) watcher();
}

function subscribe(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
}

/** The newer build, once this page is behind: what `ReleaseBanner` shows. */
export function useBehindBuild(): string | null {
  return useSyncExternalStore(subscribe, behindBuild, () => null);
}

/** Each field's value when it was first focused, for a field React controls. */
const focused = new WeakMap<Element, string>();

if (typeof document !== "undefined") {
  // A field React controls has its `defaultValue` kept equal to its value on
  // every render, so "differs from its default" never holds for it. Its value
  // when the person first went into it is the default that counts.
  document.addEventListener(
    "focusin",
    (event) => {
      const target = event.target;
      if (isTextField(target) && !focused.has(target)) focused.set(target, target.value);
    },
    true,
  );
}

const CHUNK_LOSS =
  /Failed to load chunk|Loading chunk [\w-]+ failed|Failed to fetch dynamically imported module/;

/** Is this thrown thing a chunk the bundler failed to fetch? */
export function isChunkLoss(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { name, message } = error as { name?: unknown; message?: unknown };
  if (name === "ChunkLoadError") return true;
  return typeof message === "string" && CHUNK_LOSS.test(message);
}

if (typeof window !== "undefined") {
  // One pair of listeners for the window, whichever copy of this module added
  // it last: a dev server's hot reload, or a test's fresh import, runs the
  // module again, and an earlier copy would check a build of its own.
  const held = window as {
    afkChunkLoss?: { error: (e: ErrorEvent) => void; rejection: (e: PromiseRejectionEvent) => void };
  };
  if (held.afkChunkLoss) {
    window.removeEventListener("error", held.afkChunkLoss.error);
    window.removeEventListener("unhandledrejection", held.afkChunkLoss.rejection);
  }
  const onLoss = (error: unknown) => {
    if (isChunkLoss(error)) void checkBuild();
  };
  held.afkChunkLoss = { error: (e) => onLoss(e.error), rejection: (e) => onLoss(e.reason) };
  window.addEventListener("error", held.afkChunkLoss.error);
  window.addEventListener("unhandledrejection", held.afkChunkLoss.rejection);
}

const TEXT_TYPES = new Set(["", "text", "search", "url", "email", "tel", "password", "number"]);

function isTextField(el: unknown): el is HTMLTextAreaElement | HTMLInputElement {
  if (typeof HTMLTextAreaElement !== "undefined" && el instanceof HTMLTextAreaElement) return true;
  return (
    typeof HTMLInputElement !== "undefined" &&
    el instanceof HTMLInputElement &&
    TEXT_TYPES.has(el.getAttribute("type")?.toLowerCase() ?? "")
  );
}

/**
 * Has the person typed something a reload would lose? A textarea or text
 * input whose value differs from its default, or a contenteditable holding
 * text.
 */
export function somethingTyped(root: ParentNode = document): boolean {
  for (const el of root.querySelectorAll("textarea, input")) {
    if (!isTextField(el)) continue;
    if (el.value !== el.defaultValue) return true;
    const first = focused.get(el);
    if (first !== undefined && el.value !== first) return true;
  }
  for (const el of root.querySelectorAll("[contenteditable]")) {
    if (el.getAttribute("contenteditable") === "false") continue;
    if ((el.textContent ?? "").trim() !== "") return true;
  }
  return false;
}

/**
 * Spend this tab's one reload for `version`: true where it hasn't reloaded
 * for that build yet. Where `sessionStorage` can't be read or written, the
 * reload couldn't be counted, so none is spent and the strip shows instead.
 */
export function reloadOnceFor(version: string): boolean {
  try {
    const raw = sessionStorage.getItem(RELOADED_KEY);
    const seen: unknown = raw ? JSON.parse(raw) : [];
    const list = Array.isArray(seen) ? seen.filter((v): v is string => typeof v === "string") : [];
    if (list.includes(version)) return false;
    sessionStorage.setItem(RELOADED_KEY, JSON.stringify([...list, version].slice(-20)));
    return true;
  } catch {
    return false;
  }
}

/** Stood in for by the tests, which can't reload jsdom's page. */
export const page = { reload: () => window.location.reload() };

/**
 * Before a page that comes back refetches anything: is it still on the
 * server's build? True where it may carry on and refetch; false where it is
 * behind (the strip shows) or reloading. A server that doesn't answer is a
 * server restarting or a browser offline, and the refetch that follows fails
 * as harmlessly as it always has, so that carries on. Two returns at once
 * share one read.
 */
export function checkBuild(): Promise<boolean> {
  if (behind) {
    // Found behind while away, most often by the chrome's own `/api/status`
    // poll, which a hidden tab still runs: coming back is the moment to
    // reload, where nothing is typed and this build's reload isn't spent.
    if (!somethingTyped() && reloadOnceFor(behind)) page.reload();
    return Promise.resolve(false);
  }
  if (!checksBuild()) return Promise.resolve(true);
  checking ??= read().finally(() => {
    checking = null;
  });
  return checking;
}

async function read(): Promise<boolean> {
  let version: string | undefined;
  try {
    const res = await fetch("/api/version", { cache: "no-store" });
    if (!res.ok) return true;
    version = (await res.json())?.version;
  } catch {
    return true;
  }
  if (!comparable(version) || version === BAKED) return true;
  if (!somethingTyped() && reloadOnceFor(version)) {
    page.reload();
    return false;
  }
  sawServerBuild(version);
  return false;
}
