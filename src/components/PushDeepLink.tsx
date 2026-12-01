"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/**
 * The app's half of a notification tap: the worker says where, this navigates.
 *
 * `public/sw.js` deliberately does not move the window itself —
 * `WindowClient.navigate()` fails silently often enough that a tap could leave
 * you focused on whatever page the app last showed, which is all TODO-114 ever
 * was. Our own router cannot fail that way, so the worker hands over a target
 * and this takes it.
 *
 * Two ways it arrives, because a tap can find the app in two states:
 *
 *  - **A message**, when the window was already alive. Acknowledged, which is
 *    what tells the worker not to fall back to `navigate()`.
 *  - **A pending target**, asked for on mount and every time the page becomes
 *    visible. This is the iOS case: the tap launches the PWA restoring its
 *    last page, and whether the document existed when the worker looked is a
 *    race. The worker writes the target down before it looks, so asking is
 *    always enough.
 *
 * Mounted in the root layout and renders nothing: a tap can land on any page,
 * so the listener has to outlive all of them.
 */
export default function PushDeepLink() {
  const router = useRouter();

  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
      return;
    }
    let cancelled = false;

    function go(url: unknown) {
      if (cancelled) return;
      // Same-origin paths only. The worker relays what a push payload said,
      // and a push payload is not a thing this app should navigate anywhere on.
      if (typeof url !== "string" || !url.startsWith("/") || url.startsWith("//")) {
        return;
      }
      // Already there — the message and the pending target are two routes to
      // the same place, and only one of them should cost a history entry.
      if (url === window.location.pathname + window.location.search) return;
      // Pushed, like the bell's session links: a tap is reversible, and Back
      // returns you to whatever you were doing.
      router.push(url);
    }

    function onMessage(event: MessageEvent) {
      if (event.data?.type !== "afk:navigate") return;
      // Acknowledge before navigating: the worker is waiting to hear whether
      // it needs its own fallback, and it should not wait on a render.
      event.ports[0]?.postMessage({ ok: true });
      go(event.data.url);
    }

    navigator.serviceWorker.addEventListener("message", onMessage);
    // addEventListener alone does not drain the queue the browser has been
    // holding messages in — only setting `onmessage` or this does. Without it
    // a tap that lands while the page is still booting is silently dropped.
    navigator.serviceWorker.startMessages();

    async function askForPending() {
      // Not `.ready`: it never settles when nothing is registered, which is
      // every browser that has not been through the push toggle.
      const registration = await navigator.serviceWorker.getRegistration();
      const worker = registration?.active;
      if (!worker || cancelled) return;
      const channel = new MessageChannel();
      const answer = new Promise<unknown>((resolve) => {
        channel.port1.onmessage = (event) => resolve(event.data?.url);
        setTimeout(() => resolve(null), 2_000);
      });
      worker.postMessage({ type: "afk:take-pending" }, [channel.port2]);
      go(await answer);
    }

    function onVisible() {
      if (document.visibilityState === "visible") void askForPending();
    }

    void askForPending();
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      cancelled = true;
      navigator.serviceWorker.removeEventListener("message", onMessage);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [router]);

  return null;
}
