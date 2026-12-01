"use client";

import { useEffect, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * What a region says while the first reading after a boot is still under
 * way (AFK-5438): the server answers that it is being read rather than
 * holding the look past the door's cut, and nudges once the reading is in,
 * so the region draws it then with no reload. Where that reading failed, the
 * region says so here too, with when afk reads it again (AFK-8041, AFK-8806),
 * and asks again then (`useReadAgainAt`).
 */
export default function ReadingWords({ children, className, inline = false }: { children: ReactNode; className?: string; inline?: boolean }) {
  const Tag = inline ? "span" : "p";
  return (
    <Tag role="status" className={cn("text-sm text-muted-foreground", className)}>
      {children}
    </Tag>
  );
}

/** How long past a failed reading's `retryAt` a page asks again, so its look is the one that starts the read. */
const RETRY_SLACK_MS = 500;
/** How long a page waits before it asks again while a failed reading is still the answer. */
const UNREAD_AGAIN_MS = 3_000;
/** The longest a timer waits: past it, `setTimeout` fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Ask again just past `retryAt`, when afk reads a failed reading again
 * (AFK-8781, AFK-8806), and every few seconds after while the answer is
 * still the failure: nothing nudges a page when a reading fails, so the
 * page's own ask is what starts the read again. Null asks nothing.
 */
export function useReadAgainAt(retryAt: string | null | undefined, refresh: () => Promise<unknown>): void {
  useEffect(() => {
    if (!retryAt) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const again = () => {
      const due = Math.min(MAX_TIMER_MS, Math.max(UNREAD_AGAIN_MS, Date.parse(retryAt) - Date.now() + RETRY_SLACK_MS));
      timer = setTimeout(() => void Promise.resolve(refresh()).finally(() => live && again()), due);
    };
    again();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [retryAt, refresh]);
}
