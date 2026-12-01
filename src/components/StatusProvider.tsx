"use client";

import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import type { AppStatus } from "@/lib/domain/chrome-status";
import { useDetail } from "@/lib/client-data";
import { StatusFailureContext } from "./useStatusFailure";

/**
 * One poll of `/api/status` for the whole app chrome: the sidebar's tree and
 * every pill on the desktop status bar. Both are mounted on every page, so
 * separate fetches would each become a permanent poll for the sake of a strip
 * 24px tall.
 *
 * `null` until the first response. A reader that draws a claim off it draws
 * *Loading…* in that claim's place until then, never the claim its empty
 * shape would make, and `useStatusFailure` says why a first read failed
 * (AFK-4708, AFK-8508).
 */
/** The chrome's poll, asking for only what the chrome draws of the release (AFK-3924): the panel reads the rest off `/api/release`. */
export const STATUS_URL = "/api/status?release=chrome";

type StatusValue = { status: AppStatus | null; refresh: () => void };

const StatusContext = createContext<StatusValue>({
  status: null,
  refresh: () => {},
});

/**
 * Close this device's Inbox notifications whose items have all left the
 * Inbox (AFK-686): acted on here or anywhere. The server's close push does
 * this for every device but Apple's; on those, it happens here, whenever
 * the app is open, on whichever page, from the chrome's keys (AFK-723).
 */
async function closeLeftNotifications(present: Set<string>): Promise<void> {
  if (!("serviceWorker" in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration) return;
    for (const n of await registration.getNotifications()) {
      const keys = (n.data as { keys?: unknown } | null)?.keys;
      if (!Array.isArray(keys) || keys.length === 0) continue;
      if (keys.every((k) => !present.has(k))) n.close();
    }
  } catch {
    // Notifications are this device's to keep; the next read tries again.
  }
}

export function StatusProvider({ children }: { children: ReactNode }) {
  const { data, failure, refresh } = useDetail<AppStatus>(STATUS_URL);
  // The same object until the status changes, so a nudge that changed
  // nothing re-renders none of its readers (AFK-718).
  const value = useMemo(() => ({ status: data, refresh }), [data, refresh]);
  const keys = data?.inbox.keys;
  useEffect(() => {
    if (keys) void closeLeftNotifications(new Set(keys));
  }, [keys]);
  return (
    <StatusContext.Provider value={value}>
      <StatusFailureContext.Provider value={failure}>{children}</StatusFailureContext.Provider>
    </StatusContext.Provider>
  );
}

export function useAppStatus(): AppStatus | null {
  return useContext(StatusContext).status;
}

/**
 * Re-read the status now rather than at the next poll — for the pills that
 * act, where waiting up to five seconds to see your own click land reads as
 * the click not having worked.
 */
export function useStatusRefresh(): () => void {
  return useContext(StatusContext).refresh;
}
