/*
 * afk's service worker. One job: receive a push and put you back in front of
 * what is waiting on you — or, for an Inbox item acted on elsewhere, take
 * its notification back.
 *
 * Deliberately no fetch handler and no cached assets. A cache in front of an
 * app whose whole value is live session state is a liability, not a feature —
 * and a service worker that does not intercept fetch cannot serve you anything
 * stale. Registering one at all is the price of push, nothing more. The one
 * Cache entry below is state, not a cache: a pending deep link, read once and
 * deleted, which no request is ever answered from.
 *
 * Served from public/ so its scope is the whole origin without needing a
 * Service-Worker-Allowed header.
 */

// No cached assets means no reason to wait for the old worker to drain.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);

/** Close every notification shown under `tag`. */
async function closeTagged(tag) {
  const shown = await self.registration.getNotifications({ tag });
  for (const n of shown) n.close();
}

self.addEventListener("push", (event) => {
  // A push with no readable payload still has to show something: iOS revokes
  // the subscription of an app that receives a push and shows no notification.
  let data = { title: "afk", body: "A session needs you.", url: "/" };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch {
    // Not our payload shape — fall through to the generic notification.
  }

  // An Inbox item was acted on somewhere else (AFK-686): close its
  // notification and show nothing. The server never sends this to Apple's
  // push service, for the revocation above.
  if (typeof data.close === "string") {
    event.waitUntil(closeTagged(data.close));
    return;
  }

  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      // One live notification per session: a second prompt from the same
      // session replaces the first rather than stacking behind it.
      tag: data.tag || "afk",
      renotify: true,
      // The point is to interrupt you; a session waits until you answer.
      requireInteraction: true,
      // An Inbox push's items (AFK-686): an open app closes it once they
      // have all left the Inbox.
      data: { url: data.url || "/", keys: Array.isArray(data.keys) ? data.keys : undefined },
    }),
  );
});

/* ---------------------------------------------------------------------------
 * Landing you in the session
 *
 * The obvious way to move an already-open window — `WindowClient.navigate()` —
 * is the one thing here we cannot rely on. It is optional in practice, it
 * fails silently, and when it does the tap merely focuses the app on whatever
 * page it was last showing, which is exactly what TODO-114 reported.
 *
 * So the worker does not move the window. It *tells the app where to go* and
 * lets the app navigate itself with its own router — our code, running
 * wherever the page is alive. `client.navigate()` survives only as the last
 * resort for a window that never answers.
 *
 * The stash covers the other half. On iOS a tap launches the PWA, restoring
 * whatever page it last showed, and that launch races this handler: run before
 * the document exists and there is nobody to tell, run after and the message
 * lands. Writing the target down first makes the race stop mattering — a page
 * that boots at any point during it asks for the target and goes there.
 * ------------------------------------------------------------------------- */

const PENDING_CACHE = "afk-pending-deeplink";
/** Not a real route; a Cache needs a Request-shaped key and this is the key. */
const PENDING_KEY = "/__afk/pending-deeplink";
/**
 * How long a written-down target stays honourable. Long enough to survive a
 * cold app launch on a tired phone; short enough that a tap you abandoned
 * cannot yank you into a session when you come back to the app much later.
 */
const PENDING_TTL_MS = 120_000;
/**
 * How long the worker waits for a window to say "I've got it". Generous
 * because the window it is talking to may be frozen and thawing.
 */
const ACK_TIMEOUT_MS = 2_000;

async function writePending(url) {
  try {
    const cache = await caches.open(PENDING_CACHE);
    await cache.put(
      PENDING_KEY,
      new Response(JSON.stringify({ url, at: Date.now() })),
    );
  } catch {
    // Storage refused; the live-client path below is unaffected.
  }
}

async function clearPending() {
  try {
    const cache = await caches.open(PENDING_CACHE);
    await cache.delete(PENDING_KEY);
  } catch {
    // It expires on its own.
  }
}

/** Read and consume the pending target; null once it is gone or stale. */
async function takePending() {
  try {
    const cache = await caches.open(PENDING_CACHE);
    const hit = await cache.match(PENDING_KEY);
    if (!hit) return null;
    await cache.delete(PENDING_KEY);
    const { url, at } = await hit.json();
    return Date.now() - at > PENDING_TTL_MS ? null : url;
  } catch {
    return null;
  }
}

/** Hand a window the target and wait for it to acknowledge; false if it doesn't. */
function tellWindow(client, url) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(false), ACK_TIMEOUT_MS);
    channel.port1.onmessage = () => {
      clearTimeout(timer);
      resolve(true);
    };
    try {
      client.postMessage({ type: "afk:navigate", url }, [channel.port2]);
    } catch {
      clearTimeout(timer);
      resolve(false);
    }
  });
}

async function landInSession(url) {
  // Written down before anything else, so a window that boots at any point in
  // what follows can still find out where it was meant to go.
  await writePending(url);

  const windows = (
    await self.clients.matchAll({ type: "window", includeUncontrolled: true })
  ).filter((client) => {
    try {
      return new URL(client.url).origin === self.location.origin;
    } catch {
      return false;
    }
  });

  // Nothing open: the URL is the whole message, and openWindow carries it.
  if (windows.length === 0) {
    await self.clients.openWindow(url);
    return;
  }

  // Reuse the installed window rather than opening a second copy of a
  // standalone app. Only the one we focus is told to move — the others are
  // someone else's view and moving them would be a second surprise.
  const client = windows[0];
  try {
    await client.focus();
  } catch {
    // Focus is not granted everywhere; being told where to go is the point.
  }

  if (await tellWindow(client, url)) {
    // It is going there itself, so nothing should find the note later.
    await clearPending();
    return;
  }

  // Never answered — frozen, or too old to know about `afk:navigate`.
  if ("navigate" in client) {
    try {
      await client.navigate(url);
    } catch {
      // Focused, just not moved. The note stands: the window will ask on show.
    }
  }
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(landInSession(event.notification.data?.url || "/"));
});

// The other end of the stash: a window asking, on boot or on becoming visible,
// whether a tap happened that it has not acted on yet.
self.addEventListener("message", (event) => {
  if (event.data?.type !== "afk:take-pending") return;
  const port = event.ports[0];
  if (!port) return;
  event.waitUntil(takePending().then((url) => port.postMessage({ url })));
});
