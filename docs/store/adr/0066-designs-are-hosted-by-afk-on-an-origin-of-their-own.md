<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0066 Designs are hosted by afk on an origin of their own" (06e29572-21bf-44f8-8df4-0c78373d6fb9); change it there. -->

# 0066 Designs are hosted by afk on an origin of their own

**Accepted**, AFK-845 (epic AFK-844), 13 Oct 2026. Drawn by exploration AFK-827 with the user (the plan, its record).

## Context

A design is HTML a session wrote. afk now stores, versions and serves designs itself, rather than leaving them on claude.ai, where they need a Claude subscription to draw. Served from the board's own origin, such a page could read the board's storage and call every API route as the user, including the one that mints a terminal ticket. afk's gate trusts Tailscale's identity header and loopback ([ADR 0055](0055-one-sign-in-gate-decides-who-every-request-is.md)), not a credential a page would have to steal.

AFK-827's probe served a hostile page that tried thirteen thefts, in headless Chromium and WebKit. From the board's origin, with no sandbox and no CSP, it read every token, called the API as the user, posted a cross-site write, sent everything to an attacker's sink and navigated the top window away. Hardened as below, every theft was blocked, in both browsers, whether the design origin was same-site or cross-site.

## Decision

**A listener of its own** (`src/lib/design-origin.ts`), bound at the end of `takeOver()` in `instrumentation.ts`, which awaits the bind, so a hub's new leader answers on it before the door is pointed there (AFK-8312).
- **Ports.** 2354 in production, which a hub's chart and the chart of afk's copies (`deploy/integration/chart`) set as `AFK_DESIGN_PORT`. The dev server (`scripts/serve.sh`) and the suites get an ephemeral port. The integration tier's 2355, which `scripts/tier.sh` set, went with AFK-2282. Only on a hub (`AFK_HUB=1`) does `AFK_DESIGN_HOST` bind it wider, for the front door to reach.
- **Off a hub** it binds 127.0.0.1, like the side port, so nothing on the network reaches it. `design-links.ts` still points a request that came through Tailscale Serve at the host's 8443 (`TAILNET_DESIGN_PORT`). Until AFK-2282, `scripts/install-tailscale-serve.sh` put that Serve mapping in front of the M5's listener; the script is gone.
- **On a hub** it is `https://designs.<the hub's domain>`, routed by the front door with no sign-in, GET and HEAD only ([ADR 0068](0068-a-hubs-front-door-decides-who-people-and-machines-are-and-afks-server-trusts-its-headers.md), AFK-810). The door's route drops the `cookie` header on every hub (AFK-8589). Where the origin shares the board's name on another port, as the local sample's does over a tailnet (`https://<tailnet name>:8443`), the browser sends the door's sign-in cookies there too, since a cookie ignores the port, and the refresh token among them never reaches afk's server.

**Signed path tokens, never cookies** (`src/lib/design-links.ts`).
- **What a token holds.** The board mints one for a signed-in viewer as it renders the design page. It names the design, the version and an expiry (four hours), and is signed with a key under `AFK_HOME` (`design-links.key`).
- **Where it goes.** In the path, `/d/<token>/<file>`, so a board's relative links carry it.
- **Share tokens.** The share page mints tokens naming their share, and the origin checks that the share is live on every request. Revoking a share closes its page and every one of its frames at once.
- **No cookies.** The origin sets no cookie and reads none.

**A frame, never a page.** A request for a design's HTML (or an SVG as a document) whose `Sec-Fetch-Dest` is not `iframe` gets a 303 to `/designs/<id>?v=<n>` on the board.

**Headers on every design response:**
- the CSP: `default-src 'none'`, `script-src 'unsafe-inline'`, styles from itself, inline and Google Fonts, fonts from itself, Google Fonts and `data:`, images and media from itself, `data:` and `blob:`, `connect-src 'none'`, `form-action 'none'`, `base-uri 'none'`, `frame-src 'none'`, `worker-src blob:`, `frame-ancestors` (the board and the design origin), and `sandbox allow-scripts`;
- `X-Content-Type-Options: nosniff`;
- `Referrer-Policy: no-referrer`;
- a restrictive `Permissions-Policy`.

**`frame-ancestors` names the design origin outright.** Under `sandbox`, the framed document's origin is opaque, so `'self'` matches nothing in Chromium, and the share page's frames would be refused without it.

**So do `style-src`, `font-src`, `img-src` and `media-src`** (AFK-971), beside `'self'`. Safari 26.5 (system WebKit) matches `'self'` in those against the frame's opaque origin too. With `'self'` alone, it refused every file a board linked: its own CSS, `/fonts/geist.css` and Geist, and every `assets/` image. Designs rendered unstyled, with only inline `<style>` applied. Chromium and Playwright's WebKit, a trunk build, match `'self'` against the URL, so neither showed it. `serveDesignFile` passes the origin the request reached (`ownOrigin`, from `designOriginFor`) to `designCsp`. An IPv6 literal is left out, since a CSP source can't name one; the listener binds IPv4 loopback, and a hub names itself with `AFK_DESIGN_ORIGIN`. A non-HTML file also carries `Cross-Origin-Resource-Policy: cross-origin` and `Access-Control-Allow-Origin: *`, because a sandboxed frame's images and fonts are cross-origin requests.

**The frame** is `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">`, and nothing more. afk's pages register no `message` listener for a design's frame: designs are for viewing only (the plan's decision 2), so afk adds no script to them.

**The share page** is at `/s/<token>`.
- It is afk's own HTML, the one page a person opens on the origin.
- Its CSP is its own: script and style from itself only, no inline script, frames from itself, `connect-src 'none'`, `frame-ancestors 'none'`.
- It shows the shared version's boards, captions and notes, with no afk chrome and no session or todo names.
- A share is a stored random token (`design_shares`), not a signature, so revoking takes effect at once. Only a person makes one, from the design page; no tool does.

**The still page** is at `/still/<token>/<board>` (AFK-846). It is what renders a design's stills, and nothing else opens it.
- **What it is.** afk's own HTML: one board alone, in the same locked-down frame, at its manifest size. Its CSP has no `script-src` at all, frames from itself only, and `frame-ancestors 'none'`.
- **Who can open it.** Only a viewer's token, never a share's. A token that already opens the board, so the page grants nothing the token did not.
- **Why it is here.** The renderer's browser loads the frame from the same address space it loads the page from. When the holding page was one CDP made up on the board's origin, Chrome's local-network check refused the loopback frame inside it (`ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS`).
- **The rest is in** `src/lib/design-stills.ts`: the still page's frame is loaded in the publishing session's own headless Chrome over CDP, or in a headless browser afk finds on the machine (`AFK_STILLS_BROWSER`, then Playwright's cached `chrome-headless-shell`, then Google Chrome). No browser is bundled.

**The print page** is at `/print/<token>` (AFK-973, 14 Oct 2026). It is what a version's PDF is printed from, and nothing else opens it.
- **What it is.** afk's own HTML, under the still page's CSP: every board in reading order, each in the same locked-down frame at its manifest size, on a page of its own. A named `@page` per board size, with margins of 0, gives each page its own size. A heading per board sits behind its frame (transparent, 1px), and that heading is what Chromium's document outline turns into the PDF's bookmarks.
- **Who can open it.** Only a viewer's token, never a share's, as for the still page and for the same reason.
- **The print.** `renderStills` prints it after the stills with `Page.printToPDF` (`preferCSSPageSize`, `printBackground`, `generateDocumentOutline`, `generateTaggedPDF`). A board's text stays text, including text its own script wrote. Chromium rounds a page's size to under a pixel: 390×844 px prints as 293.04×633.12 pt, not 292.5×633. The PDF is stored per version (`design_pdfs`). Nothing on the board or a hub prints, since printing runs the boards' pages. A boot-and-hourly sweep off a hub (`design-pdf-backfill.ts`) prints every version that lacks one.
- **Only in a browser afk launches** (AFK-975, 14 Oct 2026). The stills still take the session's own browser first, but the PDF never does.
  - **Why.** A full Chrome (a session's browser is Playwright's Chrome for Testing, and Google Chrome is the last fallback) runs a sandboxed frame in a process of its own, and then prints it with no backgrounds, whatever `printBackground` says: white pages, text darkened. The headless shell doesn't, and screenshots composite the frame correctly either way.
  - **How.** Every launch passes `--disable-features=IsolateSandboxedIframes`, so a full Chrome afk launches keeps the frame in its page's process and prints it whole.
  - **What that weakens: nothing that matters.** The frame stays `sandbox="allow-scripts"` on an opaque origin under the design CSP; only the process it runs in changes. The browser is a throwaway with a temporary profile. The print page has no script, and holds nothing the board doesn't: the viewer token is already in the board's own URL.
  - **Every PDF printed before** was cleared by migration 132 (Postgres 36), so the backfill reprinted each from its version's own files.
  - `src/lib/design-stills.browser.test.ts` prints a dark board in Chrome for Testing, both launched and beside a session's own, and finds the board's fill in the PDF's content streams. Run it on the Mac with the origin tests.

**A share's PDF** is at `/s/<token>/pdf` (AFK-973). It is stored bytes, served as an attachment, and the share is checked as live on every request, so revoking or expiring a share closes its PDF with the closed share's 410 page. The share page links to it with a plain `<a download>`, shown only where the version has a PDF, so `SHARE_PAGE_CSP` is unchanged. On the board, the design page's *Download PDF* is `/api/designs/<id>/pdf/<version>`, behind the gate under `storedFileHeaders`.

**An artefact's review page** is at `/r/<token>` (AFK-14486), from the `hub` delivery that carried AFK-14486's change at 10:47 UTC on 22 Dec 2026: one version of an artefact sent for review, with its diagrams at `/r/<token>/d/<hash>.png`.
- **What it is.** From the `hub` delivery that carried AFK-14486's change at 10:47 UTC on 22 Dec 2026, the page is afk's own HTML (`review-page.ts`) under `SHARE_PAGE_CSP`, with `no-store` and `noindex` (the header and the meta tag), drawing the version's storage body through the converter's HTML half (`storageHtml`) on white paper, with a byline of *Version n · For review · day*, its one script the static `/review.js` (its *Print or save as PDF* press, and a print once loaded where the URL asks `?print`), and no source, ref or person's name. Until then the design origin answers `/r/<token>` with its 404.
- **Its link.** From the `hub` delivery that carried AFK-14486's change at 10:47 UTC on 22 Dec 2026, a link is a stored random token of 32 bytes (`artefact_shares`), so a revoke takes effect at once; one a person makes lasts 30 days unless told otherwise, at most 90, and *Print for review*'s lasts an hour and no list shows it; the page and every diagram read the link afresh on every request, and a revoked or expired one gets a 410 page in words of its own.
- **Its diagrams.** From the `hub` delivery that carried AFK-14486's change at 10:47 UTC on 22 Dec 2026, the PNGs the sender's browser drew in the print colours are stored by the SHA-256 of each mermaid fence's source (`artefact_diagrams`) and served only here (from the `hub` delivery that carried AFK-14935's change at 00:48 UTC on 24 Dec 2026, a Publish press's where no send kept any, and a version's stored set is never replaced), as `image/png` with `nosniff` and `no-store`.
- **Who sends one.** From the `hub` delivery that carried AFK-14486's change at 10:47 UTC on 22 Dec 2026, only a person sends one, from the artefact's page (`POST /api/docs/[id]/reviews`, a person's press alone), and no tool does.

**afk's fonts.** Geist and Geist Mono are served at `/fonts/geist.css` from `design-fonts/`, which `next.config.ts` traces into the build. afk's own designs need nothing from outside.

## Accepted residue

Confirmed in both browsers by the probe:
- **WebRTC.** A design can still send STUN packets to another site, and CSP has nothing that stops it.
- **Self-navigation.** A design can still navigate its own frame away.

Neither can carry a token. The most either reveals is that a design was opened, and when.

## Consequences

- `src/lib/design-origin.browser.test.ts` ports the hostile page against `handleDesignRequest` itself, in Chromium and WebKit.
  - It runs where playwright-core and its browsers are on the machine, the Mac, and is skipped in the lander's container, which has neither.
  - `src/lib/design-origin.test.ts` holds the same rules without a browser, and runs everywhere.
  - `src/components/DesignView.test.tsx` pins every frame afk puts a design in to exactly `sandbox="allow-scripts"` and `referrerpolicy="no-referrer"`, and on the design page and in a board's full screen `inert` too (AFK-13188): the design page, the board alone and the share page. From the `hub` delivery that carried AFK-11930's change at 03:38 UTC on 5 Dec 2026, a board's own address (`/designs/<id>/boards/<file>`) draws the design page with that board full screen over it, in the same locked-down frame, and the board alone is gone, so the pins name the design page, a board full screen and the share page. `src/lib/design-stills.test.ts` pins the still page's frame the same way. It also checks that no afk page listens for a `message`. So a change that loosens a frame fails in the lander too.
  - `src/lib/design-origin.safari.test.ts` (AFK-971) loads a board, framed as the design page frames it, in a WKWebView, which is Safari's own engine. It compiles `design-origin.safari.swift` with `xcrun swiftc`. The board reports whether its linked stylesheet, afk's Geist and an `assets/` image loaded. It runs on a Mac with Xcode or the Command Line Tools, and is skipped elsewhere, the lander's container included.
  - **Whenever the origin, its headers or its frames change, run `npx vitest run src/lib/design-origin.browser.test.ts src/lib/design-origin.safari.test.ts` on the Mac before landing.** Only the browser test watches the thefts themselves, and only the Safari test watches what Safari loads.
- The board needs nothing new from the gate. The design origin is outside it and answers only GET and HEAD.
- A hub (AFK-805) gives the design origin a hostname of its own on the front door, routed without the identity provider (AFK-810). The `afk-hub` chart names its origins with `AFK_DESIGN_ORIGIN` and `AFK_BOARD_ORIGIN`. A pinned copy's chart names `designs-<host>` the same way, at a commit carrying AFK-13013's change ([ADR 0090](0090-afk-integration-on-a-hub-is-a-hub-and-a-slim-cell-in-a-virtual-cluster-signing-people-in-itself.md)).
