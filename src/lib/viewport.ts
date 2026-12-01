import type { Viewport } from "next";

// The root layout's viewport, apart from the layout so a test can read it
// without loading the app (AFK-2087).
//
// No `maximumScale` and no `userScalable`: either stops a person zooming
// (WCAG 1.4.4, axe's `meta-viewport`), and Chrome on Android honours both.
// iOS used to need the pin only to stop it zooming into a field under 16px
// on focus; every field is 16px or more below `md` instead, as
// `ui/input.tsx` is.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // The nav bar sits on the bottom edge below `md`; cover lets it paint into
  // the home-indicator area, which it pads for with `env(safe-area-inset-*)`.
  viewportFit: "cover",
  // Paints the iOS status bar strip and the macOS window chrome in the app's
  // own ground, so an installed afk reads as one surface.
  themeColor: "#11111b",
};
