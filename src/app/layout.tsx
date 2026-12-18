import { Suspense } from "react";
import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { Geist, Geist_Mono } from "next/font/google";
import NavRail from "@/components/NavRail";
import PushDeepLink from "@/components/PushDeepLink";
import UsageRecorder from "@/components/UsageRecorder";
import BrowserErrorRecorder from "@/components/BrowserErrorRecorder";
import TabBar from "@/components/TabBar";
import { PhoneSwitcher } from "@/components/Switcher";
import ReleaseBanner from "@/components/ReleaseBanner";
import StatusBar from "@/components/StatusBar";
import TerminalDrawer, { TerminalDrawerProvider } from "@/components/TerminalDrawer";
import TerminalSheet from "@/components/TerminalSheet";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { StatusProvider } from "@/components/StatusProvider";
import { RefPrefixProvider } from "@/components/RefPrefixProvider";
import { RefKindsProvider } from "@/components/RefKindsProvider";
import { ScreensProvider } from "@/components/Screens";
import { ScopeProvider } from "@/components/ScopeProvider";
import { knownTodoPrefixes } from "@/lib/store/bound/identity";
import { keptUntilWritten } from "@/lib/gate-kept";
import { NO_ROLE_HEADER, PERSON_HEADER } from "@/lib/sign-in";
import { whoYouAre } from "@/lib/you";
import { YouProvider } from "@/components/you-context";
import { SightProvider } from "@/components/SightProvider";
import { sightFrom } from "@/lib/access";
import { guestAt, onlyGuest } from "@/lib/sight";
import { boardTimeZone } from "@/lib/board-calendar";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "afk",
  description:
    "Personal code production line — autonomous sessions working a real board",
  // iOS reads none of the manifest pre-16.4 and still prefers these: the touch
  // icon must be a PNG, and `capable` is what drops Safari's chrome.
  appleWebApp: {
    capable: true,
    title: "afk",
    // Not `black-translucent`: that pushes content under the notch, and
    // nothing in the app pads for `env(safe-area-inset-top)` yet.
    statusBarStyle: "default",
  },
  icons: { apple: "/apple-touch-icon.png" },
};

export { viewport } from "@/lib/viewport";

export default async function RootLayout({ children }: LayoutProps<"/">) {
  // Signed in with no role (AFK-1036): the no-role page, bare. None of the
  // board's chrome, whose reads such a person may not make.
  if ((await headers()).get(NO_ROLE_HEADER)) {
    return (
      <html lang="en" data-board-zone={boardTimeZone()} className={`${geistSans.variable} ${geistMono.variable} dark h-full antialiased`}>
        <body className="h-dvh">{children}</body>
      </html>
    );
  }
  // Read on the server so a collapsed tree paints collapsed: seeding this from
  // the client instead would render the sidebar open and snap it shut after
  // hydration, on every navigation.
  const sidebarOpen = (await cookies()).get("sidebar_state")?.value !== "false";
  // Read on the server for the same reason: the prose auto-linker needs the
  // set of ref prefixes to recognise one, and fetching it would leave every
  // ref in every document rendering as plain text until the first response.
  // Who you are (AFK-978), for the sidebar's foot and More: read here so the
  // row paints with the page. The proxy names your person (AFK-1036).
  // Both kept until a table they read is written, and read side by side
  // (AFK-3913): every full page load reads them.
  const person = (await headers()).get(PERSON_HEADER);
  const [refPrefixes, you] = await Promise.all([keptUntilWritten("ref prefixes", () => knownTodoPrefixes()), whoYouAre(person)]);
  // What you can reach (AFK-1039): the proxy's sight, so the chrome draws
  // only your scopes and the pages and controls your roles reach.
  const sight = sightFrom(await headers());

  return (
    // The board's zone (AFK-2778), on <html> so the browser cuts the server's days before anything hydrates.
    <html
      lang="en"
      data-board-zone={boardTimeZone()}
      className={`${geistSans.variable} ${geistMono.variable} dark h-full antialiased`}
    >
      {/* Context providers render no DOM of their own, so the row, the tab bar
          and the status bar are the body's own flex children, in that order —
          which is also their order on screen. */}
      <body className="h-dvh flex flex-col overflow-hidden">
        {/* A notification tap lands anywhere, so what acts on it is mounted
            above every page rather than on the one it happens to hit. */}
        <PushDeepLink />
        {/* Which surfaces are used (AFK-660). In its own boundary because it
            reads the query string, which a static page only has on the client. */}
        <Suspense fallback={null}>
          <UsageRecorder />
        </Suspense>
        {/* One read of /api/status for the whole app: the chrome is mounted
            on every page, and it carries the Inbox's and Explorations'
            counts and the build as well (AFK-723), since each read the
            chrome makes is a refetch in every tab on every nudge. */}
        <StatusProvider>
          {/* What throws in the browser (AFK-2872), inside the status read
              so a report names the server's build beside the page's. */}
          <BrowserErrorRecorder />
          <RefPrefixProvider seed={refPrefixes}>
          {/* What each ref on the page names, for its icon (AFK-1835): one
              request a tick for every ref drawn, asked again on a nudge. */}
          <RefKindsProvider>
            {/* The switcher's scope, from the path (AFK-829): the sidebar,
                the tab bar and the Inbox badge all read it. */}
            <ScopeProvider guest={onlyGuest(sight) ? guestAt(sight) : null}>
            <YouProvider you={you}>
            <SightProvider sight={sight}>
            {/* `min-h-0` overrides the harness's `min-h-svh`: afk's shell is a
                fixed-height column that never scrolls as a whole, and a
                min-height taller than its share would push the bars off. */}
            {/* One terminal, two shapes: the drawer along the bottom at
                `lg` and above, the full-screen sheet below it. Its shells
                and its open state are the provider's, which wraps both the
                buttons that open it and the two things that draw it. */}
            <TerminalDrawerProvider>
              {/* A session's screens (AFK-613): the open view is the app's,
                  since a host page's left side gives it room on desktop and
                  the provider's own sheet is the view on a phone. */}
              <ScreensProvider>
              <SidebarProvider
                defaultOpen={sidebarOpen}
                className="flex-1 min-h-0 overflow-hidden"
              >
                {/* No Suspense boundary of its own, though it reads `?tab=`:
                    every page is dynamic (the cookie above), and a boundary
                    here hydrates the sidebar after the providers' effects
                    have run, which tears it (AFK-829). */}
                <NavRail />
                <SidebarInset className="min-w-0 overflow-hidden">
                  {/* Below `md`, where the sidebar renders nothing, the
                      switcher is the header's title, above every page
                      (AFK-836). */}
                  <PhoneSwitcher />
                  {/* Above every page rather than over it: a released-out-from-under
                      client is told once, at the top, without covering the header. */}
                  <ReleaseBanner />
                  {children}
                  {/* Under every page and outside it, so a shell survives
                      navigation: the drawer is mounted once for the life of
                      the app, not once per page. */}
                  <TerminalDrawer />
                </SidebarInset>
              </SidebarProvider>
              {/* The nav below `md`, where the sidebar renders nothing. */}
              <TabBar />
              {/* Outside the page column and over the tab bar, because
                  below `lg` the terminal takes the screen and its key bar
                  owns the bottom edge. */}
              <TerminalSheet />
              </ScreensProvider>
            </TerminalDrawerProvider>
            {/* Full width beneath the nav, VS Code's shape: it reports on the
                whole app, not on the page. `lg`+ only — on a phone the tab bar
                already owns the bottom edge. */}
            <StatusBar />
            </SightProvider>
            </YouProvider>
            </ScopeProvider>
          </RefKindsProvider>
          </RefPrefixProvider>
        </StatusProvider>
      </body>
    </html>
  );
}
