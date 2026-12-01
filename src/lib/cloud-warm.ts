"use client";

import { useEffect } from "react";

/**
 * A command card on screen warms its person's terminal (AFK-4625).
 *
 * On a hub, pressing Open in terminal waits for the person's shell pod to be
 * made and their repos brought up to main. A card asks for that as soon as it
 * is on a visible page, with `POST /api/terminal` and `warm: true`, so the
 * press that follows finds it done. Only a card on screen warms: a hidden
 * page sends nothing until it is shown, and a page that comes back after more
 * than ten minutes away warms again, since main may have moved and the pod
 * may have ended for an hour idle.
 *
 * Two cards for the same place on one page send one warm-up between them:
 * each place's last warm-up is kept here, for ten minutes.
 */

/** How long away, or since the last warm-up of a place, before it warms again. */
export const WARM_AGAIN_MS = 10 * 60 * 1000;

const warmedAt = new Map<string, number>();

/** Forget every warm-up sent, so a test starts from a page just loaded. */
export function forgetWarmUps(): void {
  warmedAt.clear();
}

function warm(productId: string, repo: string | null): void {
  const key = `${productId}/${repo ?? ""}`;
  const last = warmedAt.get(key);
  if (last !== undefined && Date.now() - last < WARM_AGAIN_MS) return;
  warmedAt.set(key, Date.now());
  // Nothing is shown for a warm-up: a press opens afresh and says its own failure.
  void fetch("/api/terminal", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ productId, ...(repo ? { repo } : {}), warm: true }),
  }).catch(() => {});
}

/**
 * Warm the person's terminal for a card's place while the card is mounted: once on
 * a visible page, or when its page is first shown, and again when the page
 * comes back after more than ten minutes hidden. `onHub` is false off a hub,
 * and until the terminal list has said which.
 */
export function useWarmTerminal(onHub: boolean, productId: string, repo: string | null): void {
  useEffect(() => {
    if (!onHub) return;
    let warmedHere = false;
    let hiddenAt: number | null = null;
    const look = () => {
      if (document.visibilityState !== "visible") {
        hiddenAt ??= Date.now();
        return;
      }
      const away = hiddenAt === null ? 0 : Date.now() - hiddenAt;
      hiddenAt = null;
      if (warmedHere && away <= WARM_AGAIN_MS) return;
      warmedHere = true;
      warm(productId, repo);
    };
    look();
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, [onHub, productId, repo]);
}
