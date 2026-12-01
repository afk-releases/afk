<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0055 One sign-in gate decides who every request is" (27b2c1f2-13d6-4670-8b5c-ff267fefedc8); change it there. -->

# 0055 One sign-in gate decides who every request is

**Status:** accepted, AFK-651 (part P13 of AFK-634's plan), 9 Oct 2026.

## Decision

Every way into afk passes one function, `whoIs` in `src/lib/sign-in.ts`:

- **every page, API route and asset**, `/api/mcp` included, through `src/proxy.ts` (Next's proxy, which has no matcher, so it covers everything);
- **the websocket side port** ([ADR 0031](0031-the-terminal-is-a-loopback-websocket-on-a-side-port-opened-with-a-one-time-ticket.md)) on its upgrade, in `pty-server.ts`, before the ticket is checked.

Off a hub, on the M5 until the switch and on the dev server now, there are three ways in, taken in this order:

1. **A person, through Tailscale Serve.** Serve puts the tailnet login in `Tailscale-User-Login`. It must equal afk's user: `AFK_USER` where it is set, otherwise the login that owns this Mac's node, read once from `tailscale status --json`. A tagged node, or no Tailscale, has no owner, and then no person signs in over the tailnet (it fails closed, and loopback still works). It is the tailnet only on Serve's hop, the nearest `X-Forwarded-For` hop off loopback (AFK-2407): the same login sent straight to loopback is loopback, and the proxy drops `Tailscale-User-Login` from every request it did not let in as the tailnet, so no route downstream reads one as Serve's. A local process that forges a `100.x` hop as well still passes; that goes with the one-server Mac shape (AFK-2282).
2. **Loopback, on afk's own port only** (2350; a dev server's own), off a hub.
3. **A runner's token** (AFK-659): a bearer whose hash is a session's `runner_token_hash`. Runners are on loopback today; the token is what lets them in once they are not (P25). A Mac service agent's `afkmac.…` token (AFK-646) lets its Mac in the same way.

## Which listener trusts what (AFK-691, 10 Oct 2026)

*Since AFK-2282 (10 Nov 2026) the pod listener and `x-afk-listener` are gone, with the M5's VM: nothing forwards a pod's traffic to afk as loopback, so loopback is trusted on afk's own port, on the dev server only, and a hub is reached only through its door. What follows is why the listener was made.*

"Loopback" stopped meaning "this Mac's own processes" once a VM ran on it. Lima delivered whatever a pod or container in the M5's VM sends to Lima's host gateway to the Mac's 127.0.0.1, with no forwarded hop. Nothing on such a request tells it apart from a real local one. The port it came in on can, because the VM lets nothing reach the gateway except one port (The M5's cluster, *What the cluster reaches on the Mac*).

| Listener | Bound | Who gets in |
|---|---|---|
| afk's HTTP port, 2350 | 127.0.0.1 | Tailscale's person, loopback (the Mac's own browser and processes), a runner's or a Mac's token |
| The side port, 2352 | 127.0.0.1 | as 2350, plus the ticket and `Origin` check |
| **The design origin, 2354** (`src/lib/design-origin.ts`, AFK-845) | 127.0.0.1 | **nobody, by identity**: it is outside the gate, answers GET and HEAD only, and serves a design file only for a signed path token the board minted, or a live share's ([ADR 0066](0066-designs-are-hosted-by-afk-on-an-origin-of-their-own.md)). Reached on the M5 at `https://<host>.ts.net:8443` |

Until AFK-2282 a third listener, the pod listener on 2353 (`pod-listener.ts`), let in a token only, and forwarded with `x-afk-listener: pod` set, which turned the Tailscale and loopback ways in off.

Anything else is refused with a 403 that says why: another tailnet user, a tagged device (Serve sends no login for one), or a request with no identity that is not from this Mac.

The proxy hands the verdict to routes in `x-afk-person`, replacing any value the client sent: `person:<id>` for a person, or a machine's `runner:<session>`, `mac:<id>` or `cell:<id>`. **The user's answers record it as `person`**: a question card's answer (on the resolution in the transcript), a permission decision (`permission_resolved`), a sitting's answer (`slide_answered`), and a stored card's or question slide's (`deferred_questions.person`). `answeredBy` keeps its meaning, *not the user*, so nothing that reads it changes. Before AFK-1036 that value was a login or `loopback`, and older rows keep it.

*Amended 16 Oct 2026 by AFK-1036 ([ADR 0075](0075-a-person-is-an-issuer-and-a-subject-read-from-a-verified-id-token.md)).* **A Mac still has three ways in, and both a person's are its one person.** At boot afk makes the Mac's person from `configuredUser()`: the tailnet login, `AFK_USER`, or the macOS account where neither names one (`macPerson` in `src/lib/people.ts`). A tailnet sign-in and loopback both resolve to that person, so `x-afk-person` reads `person:<id>` for either, and everything single-user works as it did. Whichever of the Mac's identities names it (`tailnet` and the login, or `mac` and the account), it is the same person: an identity met for the first time on a Mac that already has its person is linked to them. Only where afk can't name its person (a test, a script calling `whoIs` with no `macPerson`) is loopback `loopback`. Every act a person does records the person's id and their name then (`actorFrom`), beside whatever it recorded before.

*Amended 16 Oct 2026 by AFK-1039 ([ADR 0077](0077-what-each-person-can-reach-is-one-route-manifest-checked-at-the-gate-at-the-scope-each-route-touches.md)).* **Who it is, then what they may reach.** On a hub, once `whoIs` names a person, the proxy works out their sight from their roles and checks the app's route manifest (`route-manifest.ts`) at the scope each request touches. It hands the sight on in `x-afk-sight`, replacing any value the client sent. A Mac's person and machines carry none, so nothing changes on a Mac.

## Why loopback is read from `X-Forwarded-For`

afk binds 127.0.0.1, and Serve proxies to it, so every request, the phone's included, arrives on a loopback socket. What tells them apart is the hop Serve records. Serve's Go reverse proxy drops whatever `X-Forwarded-For` and `Tailscale-User-*` headers the client sent, and sets the client's own tailnet address and identity. Next fills `X-Forwarded-For` from the socket only where it is absent. So a direct request reads `127.0.0.1` and a proxied one reads a `100.x` address. The gate reads the **last** hop, the nearest proxy's.

This was measured through a real Serve listener on 9 Oct 2026. Serve sent `Tailscale-User-Login: laurence79@github` and `X-Forwarded-For` naming the client's tailnet address, the same on a websocket upgrade. A forged login and a forged `127.0.0.1` hop sent by the client were both replaced.

This relies on afk binding loopback only. Bound to a LAN address, a forged `X-Forwarded-For: 127.0.0.1` would read as this Mac.

## Who it is, and whether they meant it (AFK-842, 13 Oct 2026)

`whoIs` says who is on the other end, but Serve adds the user's login to whatever their browser sends, so a page on any other site could act as them. The proof on the integration tier: a `no-cors` POST with a `text/plain` JSON body, sent from `http://localhost:4877` to `127.0.0.1:2351`, created a todo in both Chromium and WebKit. Route handlers read JSON whatever the content type, so such a request is "simple" and goes out with no preflight.

So once `whoIs` admits a request, the proxy also asks `crossSiteRefusal` (`sign-in.ts`), and refuses with 403 any request that changes state (every method but GET, HEAD and OPTIONS) when:

- **`Sec-Fetch-Site`** is `cross-site` or `same-site`. `same-origin` and `none` (the user's own navigation) pass. A page on another port of the same host is `same-site`, so it is refused.
- **There is no `Sec-Fetch-Site`, and `Origin` does not name the request's own host and port** (`X-Forwarded-Host`, else `Host`). `Origin: null` is refused.

Two kinds of request always pass:

- **A request with neither header** is not from a browser: curl, a runner's `http.request`, Node's `fetch` (which sends `Sec-Fetch-Mode` and nothing else), the Mac agent, git.
- **A request carrying `Authorization: Bearer`**, whatever else it says. `Authorization` is not CORS-safelisted, so a page can only send it after a preflight, and afk answers none. No route sends `Access-Control-*` headers, and none may.

**No GET may act.** The two that must stay GET call `fromAnotherSite` themselves, on every method:

- the session stream, because `EventSource` only speaks GET. Opening it counts a viewer, which holds pushes back, and marks a rest read.
- the git remote, because smart HTTP's `info/refs` is a GET and `prepareBare` makes and syncs the bare repo.

The GitHub App's manifest callback (`/api/git-of-record/github/created`) is the deliberate exception. It is a top-level navigation from github.com, so it is cross-site by design, and its one-time `state` is what guards it. Minting the VAPID pair and refreshing the model list on GET are idempotent and spend nothing, so they stay.

This check does not depend on cookies. It holds whatever sits in front of the gate, including the hub's front door ([ADR 0068](0068-a-hubs-front-door-decides-who-people-and-machines-are-and-afks-server-trusts-its-headers.md)).

## Nothing frames the board (AFK-1154, 18 Oct 2026)

`crossSiteRefusal` can't see a click a lure page steals from a framed board: the request is the board's own, from the same origin. So the proxy stamps every response it makes or passes, including pages, API routes, `/_next/` assets and its own 403s, with `src/lib/board-headers.ts`'s headers:

- `Content-Security-Policy: script-src 'nonce-<per request>' 'strict-dynamic'; worker-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'`;
- `X-Frame-Options: DENY`;
- `Referrer-Policy: same-origin`.

`'none'`, not `'self'`: the board frames designs, which come from their own origin with their own CSP, and nothing of afk's frames the board.

**Script runs only by the response's nonce** (AFK-1245, 18 Oct 2026), so HTML injected into a page can't run script, which has the whole API on this origin. The proxy makes a fresh 128-bit nonce for each request and sets the same CSP on the request it passes on, replacing any the client sent. Next reads the nonce from the request's `content-security-policy` and stamps it on every script it renders, and `'strict-dynamic'` trusts what those scripts load. Every page was already dynamic (the root layout reads a cookie), so the nonce changes no page's rendering. The consequences:
- A hand-written inline `<script>`, an inline event handler, `eval` or `Function()` in browser code is refused.
- So is a client bundle that pulls in Node's built-ins: Next's `util` polyfill feature-tests with `Function()`. The Metrics page's recorded-from dates moved to `metrics-recorded.ts` so the page stopped bundling the store's `node:crypto`.
- `worker-src 'self'` is named because `register("/sw.js")` can't carry a nonce.

A header set from the proxy, or from `next.config.ts` `headers()`, *replaces* the header a route sets. So the proxy leaves the CSP off the routes that serve stored bytes (`OWN_CSP`). Their sandbox CSP (`stored-file-headers.ts`, AFK-843) names `frame-ancestors 'none'` itself. A test holds `OWN_CSP` to exactly the routes that call `storedFileHeaders(`, so a new one must be added there.

## What it does not do

- It does not make a GET safe from a page open in a browser on this Mac, beyond the two above. The side port's ticket and `Origin` check, and the eval route's `Origin` rule, still guard those two routes.
- It mints no token for an outside MCP client. A client on this Mac gets in as loopback. A long-lived personal token is a standing liability, so one is minted when the move off the M5, or a real off-Mac client, needs it.
- **Signing people in** isn't `whoIs`'s: on a hub, the front door signs people in with the AFK's identity provider and checks machines' certificates. `whoIs` reads the door's route header, and on `people` verifies the ID token the door forwards itself and takes the person from it (`throughTheDoor`, AFK-810, AFK-1036). The Mac's ways in above don't count there. See [ADR 0068](0068-a-hubs-front-door-decides-who-people-and-machines-are-and-afks-server-trusts-its-headers.md).
