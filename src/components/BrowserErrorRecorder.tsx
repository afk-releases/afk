"use client";

import { useEffect } from "react";
import {
  BROWSER_ERROR_MESSAGE_MAX,
  BROWSER_ERROR_REPORTS_PER_LOAD,
  BROWSER_ERROR_STACK_MAX,
  BROWSER_ERROR_TOKEN,
  faultKey,
  type BrowserErrorKind,
} from "@/lib/browser-errors";
import { routePattern, viewportClass } from "@/lib/usage";
import { useAppStatus } from "./StatusProvider";

/**
 * The browser's half of the browser error record (AFK-2872): what throws in
 * a person's browser reaches `/api/browser-errors`, where nothing else in
 * afk would ever see it. What a report may say is `browser-errors.ts`'s
 * business; this only notices and sends.
 *
 * **Two listeners, on `window`,** for `error` and `unhandledrejection`, and
 * `reportBrowserError` for what afk's error pages catch, which never reaches
 * either. All three go through one send, which a page load lets through at
 * most five times, and once for each fault (its key).
 *
 * Mounted inside `StatusProvider`, so a report can say which build the
 * server was last seen running, beside the one baked into this page.
 *
 * Fire and forget, as `UsageRecorder` is: a report lost to a dropped request
 * costs a count, and a report that throws must never throw again.
 */

const g = globalThis as typeof globalThis & {
  __afkBrowserErrors?: { sent: number; keys: Set<string>; serverBuild: string | null; hidden: boolean };
};

function state() {
  return (g.__afkBrowserErrors ??= {
    sent: 0,
    keys: new Set(),
    serverBuild: null,
    hidden: typeof document !== "undefined" && document.visibilityState === "hidden",
  });
}

const token = (v: string | null | undefined) => (v && BROWSER_ERROR_TOKEN.test(v) ? v : null);

/** What a thrown value says, whatever was thrown. */
function described(thrown: unknown): { name: string; message: string; stack: string } {
  if (thrown instanceof Error) {
    return { name: thrown.name || "Error", message: thrown.message ?? "", stack: thrown.stack ?? "" };
  }
  let message: string;
  try {
    message = typeof thrown === "string" ? thrown : JSON.stringify(thrown) ?? String(thrown);
  } catch {
    message = String(thrown);
  }
  return { name: "NonError", message, stack: "" };
}

/**
 * Report what a page caught: `page` for a page's error page, `app` for the
 * app's. `digest` is Next's, where the error came from the server.
 */
export function reportBrowserError(kind: BrowserErrorKind, thrown: unknown, digest?: string | null): void {
  try {
    const s = state();
    if (s.sent >= BROWSER_ERROR_REPORTS_PER_LOAD) return;
    const e = described(thrown);
    const key = faultKey(e);
    if (s.keys.has(key)) return;
    s.keys.add(key);
    s.sent++;
    void fetch("/api/browser-errors", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind,
        name: e.name.slice(0, 120),
        message: e.message.slice(0, BROWSER_ERROR_MESSAGE_MAX),
        stack: e.stack.slice(0, BROWSER_ERROR_STACK_MAX),
        digest: token(digest),
        route: routePattern(window.location.pathname, window.location.search.slice(1)),
        build: token(process.env.NEXT_PUBLIC_AFK_VERSION) ?? "unknown",
        serverBuild: token(s.serverBuild),
        viewport: viewportClass(),
        hidden: s.hidden,
      }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // A report that can't be made is lost; it never throws in its turn.
  }
}

export default function BrowserErrorRecorder() {
  const version = useAppStatus()?.version;

  useEffect(() => {
    if (version && version !== "unknown") state().serverBuild = version;
  }, [version]);

  useEffect(() => {
    const s = state();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") s.hidden = true;
    };
    const onError = (e: ErrorEvent) => {
      // A cross-origin script's throw carries no error, only "Script error.".
      reportBrowserError("window", e.error ?? new Error(e.message || "Script error."));
    };
    const onRejection = (e: PromiseRejectionEvent) => reportBrowserError("rejection", e.reason);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);

  return null;
}
