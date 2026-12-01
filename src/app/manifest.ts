import type { MetadataRoute } from "next";

/**
 * afk installs as an app — a standalone window in the macOS Dock, a home
 * screen icon on iOS — so the thing you steer sessions from isn't a tab
 * among forty others.
 *
 * There is a service worker (`public/sw.js`), but only for push: it has no
 * fetch handler and caches nothing — a cache in front of an app whose whole
 * value is live session state is a liability, not a feature. It can only
 * register in a secure context, which every origin afk can be reached at
 * satisfies: a hub's https origin, or `localhost` for a dev server.
 */
export default function manifest(): MetadataRoute.Manifest {
  // Dev is a different origin (:2351) to the deployed instance (:2350), so
  // both are installable side by side. Label the one that dies with the run.
  const dev = process.env.NODE_ENV !== "production";

  return {
    name: dev ? "afk (dev)" : "afk",
    short_name: dev ? "afk (dev)" : "afk",
    description: "Personal code production line — autonomous sessions working a real board",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#11111b",
    theme_color: "#11111b",
    icons: [
      // The dot sits well inside the maskable safe zone and the background
      // bleeds to the edge, so one image serves both purposes.
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
