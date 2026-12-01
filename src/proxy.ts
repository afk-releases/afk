import { NextResponse, type NextRequest } from "next/server";
import { onHub } from "@/lib/hub";
import { movedAway } from "@/lib/moved-mark";
import type { TokenVerdict } from "@/lib/id-token";
import { SIGHT_HEADER } from "@/lib/access";
import { boardCsp, boardHeaders, newNonce } from "@/lib/board-headers";
import { ID_TOKEN_HEADER } from "@/lib/id-token";
import { COOKIE_OPTIONS, expiresAt, ID_COOKIE, isSignInPath, ownSignIn, provider, redeem, REFRESH_COOKIE, signInConfig, SIGN_IN_PATH, tokenCookies, type Tokens } from "@/lib/own-sign-in";
import { ENVIRONMENT_TOKEN_PREFIX, driverOf, isStagingHub, takesDriver } from "@/lib/gateway/environment-driver";
import type { Sight } from "@/lib/sight";
import { configuredUser, crossSiteRefusal, DOOR_HEADER, namesProofSession, NO_ROLE_HEADER, PERSON_HEADER, personOf, whoIs } from "@/lib/sign-in";
import { PRESSED_BY_HEADER } from "@/lib/proof-session";
import { log } from "@/lib/log";
import { enterStage } from "@/lib/request-note";
import { WARM_UP_PERSON, warmUpVerdict } from "@/lib/warm-up-key";
import { waitForWarmUp } from "@/lib/warm-up";
import { admitted, RETRY_AFTER_S } from "@/lib/leader-gate";
import { servesStandIn, STAND_IN_PATH } from "@/lib/click-op-platforms";

/**
 * The sign-in gate (AFK-651): every page, API route and asset, `/api/mcp`
 * included, is reached only by afk's one user over the tailnet, by this Mac,
 * or by a runner's token. Who the request is rides on to the route in
 * {@link PERSON_HEADER}, which is what an answer records as the person who
 * gave it. A Mac service agent's token (AFK-646) lets its Mac in the same
 * way a runner's does. The websocket side port is gated by the same `whoIs` on its
 * upgrade (`pty-server.ts`).
 *
 * The socket's own address is not offered to a proxy, so loopback is read
 * from `X-Forwarded-For`, which Next fills from the socket where no proxy set
 * it — see `sign-in.ts`.
 *
 * On a hub (AFK-810) the front door is the only way in, and the ID token it
 * forwards says who, once afk has verified it too (AFK-1036). A person
 * signed in there with no role sees the no-role page and reaches nothing
 * else. Every person, on a hub or a Mac, rides on as `person:<id>`.
 *
 * Nor is a role somewhere enough (AFK-1039): a person on a hub reaches only
 * what their roles reach, at the scope each route touches, as the app's route
 * manifest (`route-manifest.ts`) says. A page at All clients takes someone
 * who holds no role there to their own scope's.
 *
 * Who it is is not enough: a request that changes state must also come from
 * afk's own pages or from no browser at all (AFK-842, `crossSiteRefusal`), so
 * another site's page open in the user's browser cannot act as them.
 *
 * Nor can another site's page frame the board to steal a click on a card's
 * Allow or Accept (AFK-1154): every response, refusals included, carries
 * what `board-headers.ts` says. Its script nonce (AFK-1245) is made here, one
 * per request, and rides on to the page on the request's own CSP, which is
 * where Next reads it.
 *
 * Where a hub has no door to sign people in (AFK-1210: a pinned copy in a
 * cell, as afk-integration was until AFK-5519), afk does it itself (`own-sign-in.ts`): the ID token comes from its
 * own cookie rather than the door's header, refreshed here once it expires,
 * and a page with none goes to the provider.
 *
 * There, too, a product's Dos drive it (AFK-1367): a request bearing the
 * driver token the real hub signed for this environment's host, which that
 * hub's cell's gateway put in, is a machine at Member everywhere, held to the
 * route manifest as a person at Member would be; on a pinned copy, which its
 * deploy marks, an Admin of the copy's clients (AFK-4347). It never signs
 * in, so it is never sent to.
 *
 * A server's own warm-up (AFK-4636) passes as a Viewer at All clients, by
 * GET from loopback to the routes it warms, with the key only that process
 * holds (`warm-up-key.ts`). While it runs, every other request waits for it
 * to end, at most 5 s, so a single server's first person meets it warm.
 *
 * On a hub, a server that doesn't lead or hasn't finished taking over
 * answers everything else 503 at once, with `Retry-After` (AFK-5772,
 * `leader-gate.ts`): a container restarted in place keeps the address the
 * door's slice names. Its warm-up still passes. The kubelet's startup and
 * liveness probes are TCP, and its readiness probe tests a file the server
 * writes (`ready-mark.ts`, AFK-7701), so none of them meets the gate.
 * A warm standby that a stopping leader pointed the door at holds the
 * request until it leads and serves, at most 10 s (AFK-8527), so an
 * install's handover answers no request 503; once it serves, the request
 * meets everything below as it would have at the leader.
 *
 * A copy of afk (`servesStandIn`) serves a stand-in platform under
 * `/stand-in/` (AFK-10220) that a click op's driver signs in to as it would
 * to GitHub: those paths pass unsigned there, as nobody, and the route
 * answers 404 on any afk that isn't a copy.
 */
export async function proxy(req: NextRequest) {
  // Its time is split apart from the render in a slow look's reading (AFK-7934).
  const leave = enterStage("proxy");
  try {
    return await gated(req);
  } finally {
    leave();
  }
}

/** What the proxy answers, or passes on to the route. */
async function gated(req: NextRequest) {
  const csp = boardCsp(newNonce());
  // A store marked as moved to another hub (AFK-3354): this server serves nothing, and says where the board went.
  const moved = movedAway();
  if (moved) {
    const res = req.nextUrl.pathname.startsWith("/api/")
      ? NextResponse.json({ error: `afk is not serving here: ${moved}.` }, { status: 503 })
      : new NextResponse(`afk is not serving here: ${moved}.`, { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } });
    for (const [name, value] of Object.entries(boardHeaders(req.nextUrl.pathname, csp))) res.headers.set(name, value);
    return res;
  }
  const warm = warmUpVerdict({ method: req.method, path: req.nextUrl.pathname, headers: req.headers });
  if (warm.kind !== "none") {
    const res = warm.kind === "warm-up" ? warmUpPass(req, csp) : refuse(req, warm.reason);
    for (const [name, value] of Object.entries(boardHeaders(req.nextUrl.pathname, csp))) res.headers.set(name, value);
    return res;
  }
  // Nothing the door sends, until this process leads and has taken over
  // (AFK-5772); a warm standby the door was pointed at holds it till then (AFK-8527).
  const away = await admitted();
  if (away) {
    const res = req.nextUrl.pathname.startsWith("/api/") || req.nextUrl.pathname.startsWith("/git/")
      ? NextResponse.json({ error: `${away}. Ask again.` }, { status: 503 })
      : new NextResponse(`${away}. Ask again.`, { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } });
    res.headers.set("retry-after", String(RETRY_AFTER_S));
    for (const [name, value] of Object.entries(boardHeaders(req.nextUrl.pathname, csp))) res.headers.set(name, value);
    return res;
  }
  // Behind the warm-up while it runs, bounded by it (AFK-4636).
  const warming = waitForWarmUp();
  if (warming) await warming;
  // A copy's stand-in platform (AFK-10220): a click op driver's browser reaches it as a platform's own pages, signed in to nothing of afk's.
  if (servesStandIn() && req.nextUrl.pathname.startsWith(STAND_IN_PATH)) {
    const res = standInPass(req);
    for (const [name, value] of Object.entries(boardHeaders(req.nextUrl.pathname, csp))) res.headers.set(name, value);
    return res;
  }
  const driven = (req.headers.get("authorization") ?? "").startsWith(`Bearer ${ENVIRONMENT_TOKEN_PREFIX}`);
  const own = onHub() && ownSignIn() && !driven && req.headers.get(DOOR_HEADER)?.trim() === "people" ? await ownToken(req) : null;
  const res = own && "redirect" in own ? own.redirect : own && "pass" in own ? signInPass(req) : await gate(req, csp, own?.headers ?? req.headers);
  if (own && "refreshed" in own && own.refreshed) for (const c of tokenCookies(own.refreshed)) res.cookies.set(c.name, c.value, { ...COOKIE_OPTIONS, maxAge: c.maxAge });
  for (const [name, value] of Object.entries(boardHeaders(req.nextUrl.pathname, csp))) res.headers.set(name, value);
  return res;
}

/**
 * The ID token afk's own sign-in keeps (AFK-1210), as the header the door
 * would have set: the cookie's while it lasts, then one its refresh token
 * buys. A page with neither is sent to sign in; a route is gated without one,
 * and refused. The sign-in's own routes pass as they are.
 */
async function ownToken(req: NextRequest): Promise<{ headers: Headers; refreshed: Tokens | null } | { redirect: NextResponse } | { pass: true } | null> {
  const path = req.nextUrl.pathname;
  if (isSignInPath(path)) return req.method === "GET" ? { pass: true } : null;
  let token = req.cookies.get(ID_COOKIE)?.value ?? null;
  let refreshed: Tokens | null = null;
  if (!token || (expiresAt(token) ?? 0) < Date.now() + 30_000) {
    token = null;
    const refreshToken = req.cookies.get(REFRESH_COOKIE)?.value;
    const cfg = signInConfig();
    if (refreshToken && !("missing" in cfg)) {
      try {
        refreshed = await redeem(await provider(cfg.issuer), cfg, { refreshToken });
        token = refreshed.idToken;
      } catch (e) {
        log.warn("sign-in", `a refresh was refused: ${(e as Error).message}`);
      }
    }
  }
  if (!token) {
    if (req.method === "GET" && !path.startsWith("/api/") && !path.startsWith("/git/") && !path.startsWith("/_next/")) {
      const to = new URL(SIGN_IN_PATH, req.url);
      to.searchParams.set("next", `${path}${req.nextUrl.search}`);
      return { redirect: NextResponse.redirect(to) };
    }
    return null;
  }
  const headers = new Headers(req.headers);
  headers.set(ID_TOKEN_HEADER, token);
  return { headers, refreshed };
}

/** The warm-up's own request (AFK-4636): a machine that reads as a Viewer at All clients, and nothing a person sent survives. */
function warmUpPass(req: NextRequest, csp: string) {
  const headers = new Headers(req.headers);
  for (const h of [ID_TOKEN_HEADER, NO_ROLE_HEADER, "tailscale-user-login"]) headers.delete(h);
  headers.set("content-security-policy", csp);
  headers.set(PERSON_HEADER, WARM_UP_PERSON);
  headers.set(SIGHT_HEADER, JSON.stringify(WARM_UP_SIGHT));
  return NextResponse.next({ request: { headers } });
}

/** What a warm-up reads: everything, as a Viewer, and it steers nothing. */
const WARM_UP_SIGHT: Sight = { all: "viewer", clients: {}, products: {} };

/** A copy's stand-in platform's page (AFK-10220): reached as nobody, so nothing of the board's is reachable through it. */
function standInPass(req: NextRequest) {
  const headers = new Headers(req.headers);
  for (const h of [PERSON_HEADER, NO_ROLE_HEADER, SIGHT_HEADER, ID_TOKEN_HEADER, PRESSED_BY_HEADER, "tailscale-user-login"]) headers.delete(h);
  return NextResponse.next({ request: { headers } });
}

/** A sign-in's own route, which nobody is yet: reached as nobody, so it can only start or finish one. */
function signInPass(req: NextRequest) {
  const headers = new Headers(req.headers);
  for (const h of [PERSON_HEADER, NO_ROLE_HEADER, SIGHT_HEADER, ID_TOKEN_HEADER]) headers.delete(h);
  return NextResponse.next({ request: { headers } });
}

async function gate(req: NextRequest, csp: string, requestHeaders: Headers) {
  const hub = onHub();
  const verdict = await whoIs(requestHeaders, null, {
    // A hub's front door (AFK-810) is its only way in.
    door: hub,
    user: configuredUser,
    // A person is a row of afk's own (AFK-1036): the Mac's one, or whoever
    // a hub's verified ID token names.
    macPerson: hub ? undefined : async () => await (await import("@/lib/people")).macPerson(),
    idToken: hub ? idTokenCheck : undefined,
    signIn: hub ? async (signedIn, linkCode) => await (await import("@/lib/hub-sign-in")).signInOnHub(signedIn, linkCode) : undefined,
    // Only an off-Mac request with a bearer gets this far, so the store is
    // loaded only then.
    runner: async (hash) => await (await import("@/lib/store/bound/sessions")).sessionWithRunnerToken(hash),
    // A runner this server holds a link for says hello without the store
    // (AFK-2837), so it is answered through an outage. On a hub, whose
    // runners must also come from the cell that serves their client, only
    // with the cell token last verified for its link (AFK-2960).
    heldRunner: hub ? undefined : async (sessionId, bearer) => (await import("@/lib/runner-auth")).heldRunner(sessionId, bearer),
    heldInCell: hub ? async (sessionId, bearer, cellToken) => (await import("@/lib/runner-auth")).heldInCell(sessionId, bearer, cellToken) : undefined,
    mac: async (token) => await (await import("@/lib/mac-service/joining")).macInPool(token),
    cell: async (token) => await (await import("@/lib/cells/joining")).cellInPool(token),
    macJoinCode: hub ? async (code) => await (await import("@/lib/mac-service/joining")).joinCodeLive(code) : undefined,
    runnerInCell: async (sessionId, cellToken, bearer) => await (await import("@/lib/cells/runner-in-cell")).runnerInCell(sessionId, cellToken, bearer),
    research: async (hash) => (await import("@/lib/research/tokens")).researchWithToken(hash),
    researchInCell: async (id, cellToken) => await (await import("@/lib/cells/runner-in-cell")).researchInCell(id, cellToken),
    driver: hub && takesDriver() ? (token) => driverOf(token) : undefined,
    staging: isStagingHub(),
    request: { method: req.method, path: req.nextUrl.pathname, linkCode: linkCodeOf(req) },
  });
  if (!verdict.ok && verdict.linkWaiting) return heldForLink(req, csp);
  if (!verdict.ok) return refuse(req, verdict.reason);
  const crossSite = crossSiteRefusal(req.method, req.headers);
  if (crossSite) return refuse(req, crossSite);
  const headers = new Headers(req.headers);
  headers.delete(ID_TOKEN_HEADER);
  headers.set("content-security-policy", csp);
  headers.set(PERSON_HEADER, personOf(verdict.who));
  // A tailnet login reaches a route only where the gate took it as Serve's
  // (AFK-2407), so one sent to loopback never reads as the tailnet's there.
  if (!(verdict.who.kind === "person" && verdict.who.via === "tailnet")) headers.delete("tailscale-user-login");
  headers.delete(NO_ROLE_HEADER);
  // Only the proxy says what a person can reach (AFK-1039): never the request.
  headers.delete(SIGHT_HEADER);
  // Nor who pressed as Proof session (AFK-9601).
  headers.delete(PRESSED_BY_HEADER);
  const who = verdict.who;
  // A person on a hub; a Mac's one person is Admin at All clients, and a
  // machine is held by its own gate, so neither has a sight of its own.
  if (who.kind === "person" && who.identity) {
    const path = req.nextUrl.pathname;
    const roles = await import("@/lib/roles");
    // Kept until a table it read is written (AFK-3913): every request reads it.
    const world = await roles.keptRoleWorld(hub);
    // Signed in with no role (AFK-1036): the no-role page, and nothing else.
    // A role is Admin, Member or Viewer anywhere, from the chart, a provider
    // group or a role grant (AFK-1037); an approver group alone isn't one.
    if (!roles.holdsAnyRole(world, who.person.id)) {
      if (path.startsWith("/api/") || path.startsWith("/git/")) return refuse(req, `${who.person.name} has no role on this AFK`);
      headers.set(NO_ROLE_HEADER, "1");
      // The page's own scripts, styles and fonts, and the app's icons, still load.
      if (path.startsWith("/_next/") || STATIC_FILE.test(path)) return NextResponse.next({ request: { headers } });
      // The rewrite comes through this gate again (AFK-1460), so it keeps the
      // token, which is checked again there: never a person header alone.
      if (path !== NO_ROLE_PATH) {
        const token = requestHeaders.get(ID_TOKEN_HEADER);
        if (token) headers.set(ID_TOKEN_HEADER, token);
        return NextResponse.rewrite(new URL(NO_ROLE_PATH, req.url), { request: { headers } });
      }
      return NextResponse.next({ request: { headers } });
    }
    // What each person can reach (AFK-1039): every page, route and stream,
    // and the git remote, checked against the route manifest at the scope
    // it touches. The route reads the same sight to cut what it lists.
    const held = await heldTo(req, headers, roles.sightIn(world, who.person.id), requestHeaders.get(ID_TOKEN_HEADER));
    if (held) return held;
  }
  // An environment's driver (AFK-1367): a Member everywhere; on a pinned
  // copy, as its deploy says, an Admin of the copy's clients (AFK-4347). A
  // proof's read-only driver (AFK-6794) stays a Member. A proof's steps
  // (AFK-7224) are an Admin of a staging board's clients only where the
  // board's store holds the fixture seed's stamp, its own record that it
  // holds fixtures alone, and are refused everywhere else. Steps whose token
  // carries the leasing session's ref press as Proof session, the board's
  // fixture identity, on the routes `namesProofSession` names (AFK-9601).
  if (who.kind === "driver") {
    const { driverIsCopyAdmin } = await import("@/lib/gateway/environment-driver");
    let sight = DRIVER_SIGHT;
    if (who.steps) {
      const [{ keptUntilWritten }, { getSetting }, { SEED_STAMP_KEY }] = await Promise.all([import("@/lib/gate-kept"), import("@/lib/store/bound/settings"), import("@/lib/hub-seed-keep")]);
      const stamp = await keptUntilWritten(`setting ${SEED_STAMP_KEY}`, () => getSetting(SEED_STAMP_KEY));
      if (!stamp) return refuse(req, "a proof's steps are taken on a fixture board alone, and this board's store holds no fixture seed's stamp");
    }
    let fixture: { personId: string } | null = null;
    if ((driverIsCopyAdmin() && !who.proof) || who.steps) {
      const roles = await import("@/lib/roles");
      const [world, clientIds] = await Promise.all([roles.keptRoleWorld(hub), roles.keptClientIds()]);
      sight = roles.copyDriverSight(world, clientIds);
      fixture = world.fixture ?? null;
    }
    const held = await heldTo(req, headers, sight);
    if (held) return held;
    // Steps carrying their session's ref answer as Proof session on the routes sign-in.ts names (AFK-9601), each press recorded with that ref first.
    if (who.steps && who.session && namesProofSession(req.nextUrl.pathname, req.method)) {
      if (!fixture) return refuse(req, "this board has no Proof session, so a proof's steps answer nothing here");
      const { recordProofSessionPress } = await import("@/lib/store/bound/people");
      try {
        await recordProofSessionPress({ ref: who.session, personId: fixture.personId, method: req.method, path: req.nextUrl.pathname });
      } catch (e) {
        log.warn("proof-session", `${who.session}'s press on ${req.method} ${req.nextUrl.pathname} was not recorded, so it is refused: ${(e as Error).message}`);
        return refuse(req, "Proof session's press could not be recorded, so it is refused: try again");
      }
      log.info("proof-session", `${who.session} pressed ${req.method} ${req.nextUrl.pathname} as Proof session`);
      headers.set(PERSON_HEADER, `person:${fixture.personId}`);
      headers.set(PRESSED_BY_HEADER, who.session);
    }
  }
  return NextResponse.next({ request: { headers } });
}

/** What an environment's driver reaches where it isn't a copy's Admin, as on staging's hub, and on afk-integration until AFK-5519 (AFK-1367): steering, never Settings, people, credentials or trust. */
const DRIVER_SIGHT: Sight = { all: "member", clients: {}, products: {} };

/**
 * Hold a request to what `sight` reaches, as the route manifest says at the
 * scope it touches, and hand the route that sight: a redirect or a refusal,
 * or null where it passes. `token` is the person's verified ID token, which
 * a refused page's rewrite keeps.
 */
async function heldTo(req: NextRequest, headers: Headers, sight: Sight, token: string | null = null): Promise<NextResponse | null> {
  headers.set(SIGHT_HEADER, JSON.stringify(sight));
  const path = req.nextUrl.pathname;
  if (path.startsWith("/_next/") || STATIC_FILE.test(path)) return null;
  const { decide } = await import("@/lib/route-manifest");
  const { clientOfProduct, homeOf, scopeOfThing } = await import("@/lib/scope-of");
  const { keptUntilWritten } = await import("@/lib/gate-kept");
  // Each kept until a table it read is written (AFK-3913): a page's every request asks again.
  const decision = await decide(req.method, req.nextUrl, sight, {
    scopeOf: (kind, key) => keptUntilWritten(`scope of ${kind} ${key}`, () => scopeOfThing(kind, key)),
    home: (s) => keptUntilWritten(`home of ${JSON.stringify(s)}`, () => homeOf(s)),
    clientOf: (id) => keptUntilWritten(`client of ${id}`, () => clientOfProduct(id)),
  });
  if (decision.ok === "redirect") return NextResponse.redirect(new URL(`${decision.to}${req.nextUrl.search}`, req.url));
  if (!decision.ok) return refusedPage(req, headers, token) ?? refuse(req, decision.reason);
  // The refused page's rewrite, come through again: it answers 403, which the rewrite's own status doesn't carry past this pass.
  if (path === REFUSED_PATH || path.startsWith(`${REFUSED_PATH}/`)) return NextResponse.next({ request: { headers }, status: 403 });
  return null;
}

/**
 * A page the person's role doesn't reach (AFK-5740): afk's own page saying
 * why, at the address asked for and with status 403, which decides the
 * address again for the sight handed on here. Only a page's GET: an API
 * route's refusal stays its JSON, and anything else the plain line.
 */
function refusedPage(req: NextRequest, headers: Headers, token: string | null): NextResponse | null {
  const path = req.nextUrl.pathname;
  if ((req.method !== "GET" && req.method !== "HEAD") || path.startsWith("/api/") || path === "/api" || path.startsWith("/git/")) return null;
  if (path === REFUSED_PATH || path.startsWith(`${REFUSED_PATH}/`)) return null;
  // The rewrite comes through this gate again, as the no-role page's does (AFK-1460), so it keeps the token, checked again there.
  if (token) headers.set(ID_TOKEN_HEADER, token);
  return NextResponse.rewrite(new URL(path === "/" ? REFUSED_PATH : `${REFUSED_PATH}${path}`, req.url), { status: 403, request: { headers } });
}

/** Where a refused page is drawn (AFK-5740); `REFUSED_PATH` in `refused-page.ts`, which the proxy doesn't load. */
const REFUSED_PATH = "/refused";

/**
 * The link code a hub's `/link?code=…` page load carries (AFK-1937), which
 * the door's sign-in redeems: on that one page, by GET, and nowhere else.
 */
function linkCodeOf(req: NextRequest): string | null {
  if (req.method !== "GET" || req.nextUrl.pathname !== LINK_PATH) return null;
  return req.nextUrl.searchParams.get("code")?.trim() || null;
}

/**
 * A chart Admin's first sign-in while a link code waits (AFK-3294), which
 * is no person yet: `/link` and what its page loads, as nobody, so its form
 * can take the code; any other page sent there; anything else refused.
 */
function heldForLink(req: NextRequest, csp: string) {
  const path = req.nextUrl.pathname;
  const page = req.method === "GET" && !path.startsWith("/api/") && !path.startsWith("/git/");
  if (page && (path === LINK_PATH || path.startsWith("/_next/") || STATIC_FILE.test(path))) {
    const headers = new Headers(req.headers);
    for (const h of [PERSON_HEADER, SIGHT_HEADER, ID_TOKEN_HEADER]) headers.delete(h);
    headers.set("content-security-policy", csp);
    // Bare, as the no-role page is: none of the board's chrome, whose reads nobody may make.
    headers.set(NO_ROLE_HEADER, "1");
    return NextResponse.next({ request: { headers } });
  }
  if (page) return NextResponse.redirect(new URL(LINK_PATH, req.url));
  return refuse(req, "a link code waits for this sign-in, so it signs in at /link first");
}

/** The page a signed-in person with no role sees (AFK-1036), whatever page they asked for. */
const NO_ROLE_PATH = "/no-role";

/** Where a hub's door redeems a link code (AFK-1937); `LINK_PATH` in `hub-sign-in.ts`, which the proxy doesn't load. */
const LINK_PATH = "/link";

/**
 * A file from `public/`, or the app's icons and manifest: one segment at the
 * root, of a static kind. Nothing deeper, so no route that serves data (afk's
 * git remote, say) passes for one.
 */
const STATIC_FILE = /^\/[^/]+\.(png|svg|ico|js|webmanifest)$/i;

/** A hub's check of the ID token its door forwarded: against the provider the chart names, or none. */
async function idTokenCheck(token: string): Promise<TokenVerdict> {
  const { idTokenConfig, verifyIdToken } = await import("@/lib/id-token");
  const config = idTokenConfig();
  if (!config) return { ok: false, reason: "this hub names no identity provider" };
  return verifyIdToken(token, config);
}

function refuse(req: NextRequest, reason: string) {
  const body = `afk refused this request: ${reason}.`;
  return req.nextUrl.pathname.startsWith("/api/")
    ? NextResponse.json({ error: body }, { status: 403 })
    : new NextResponse(body, { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } });
}
