import { useCallback, useEffect, useRef } from "react";
import type { Sent } from "./useWrite";

/** The words a press reads from afk's first answer that gitleaks is still reading the version (AFK-14964). */
export const CHECKING = "Checking for secrets…";

/** How often a press asks again while afk is checking. */
export const ASK_AGAIN_MS = 3_000;

/**
 * A press's ask, asked again every few seconds while afk answers that
 * gitleaks is still reading the version, up to `until` (AFK-14964): the
 * first answer that isn't `checking`, whole, so a press can read what it
 * says. `onChecking` runs at each `checking` answer, and the press reads
 * *Checking for secrets…* from it, so nothing sets the press's own word
 * again while afk checks. Throws a refusal in afk's words, and `stale`
 * where afk is still checking at `until`. Once `closed` answers true, as
 * its dialog closes, it asks nothing more, so a press closed while afk checks
 * sends nothing once the scan passes (the UX standard's *A dialog's footer
 * opens with its dismiss press and ends with its act*).
 */
export async function askedWhileChecking<T extends { checking?: boolean }>(
  ask: () => Promise<Sent<T>>,
  { until, stale, onChecking, closed }: { until: number; stale: string; onChecking: () => void; closed?: () => boolean },
): Promise<T> {
  for (;;) {
    const res = await ask();
    if (!res.ok) throw new Error(res.line);
    if (!res.data.checking) return res.data;
    if (Date.now() >= until) throw new Error(stale);
    onChecking();
    await new Promise((done) => setTimeout(done, ASK_AGAIN_MS));
    if (closed?.()) throw new Error("Closed while afk was checking the version for secrets, so nothing more was sent.");
  }
}

/** Whether the component holding it has unmounted, as its dialog closes: set again on each mount, so React's second mount in development reads open. */
export function useClosed(): () => boolean {
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);
  return useCallback(() => closed.current, []);
}
