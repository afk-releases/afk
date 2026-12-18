import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import type { Actor } from "./domain/jobs";
import { ENVIRONMENT_TOKEN_PREFIX } from "./gateway/environment-driver.ts";
import { ID_TOKEN_HEADER, type SignedIn, type TokenVerdict } from "./id-token.ts";
import { BOOT_TICKET_PREFIX } from "./runner-protocol.ts";
import { log } from "./log.ts";

/**
 * Who a request is (AFK-651): the one seam every way into afk passes through
 * — every page and API route by `src/proxy.ts`, and the websocket side port
 * (ADR 0031) by `pty-server.ts`'s upgrade.
 *
 * **On a hub** (AFK-810) none of the Mac's ways in below count: the front
 * door is the only way in. It signs people in with the AFK's identity
 * provider and checks machines' certificates, and says which in
 * {@link DOOR_HEADER}; see `throughTheDoor`. A person there is whoever the
 * ID token the door forwards names, which afk verifies itself (AFK-1036).
 *
 * **A person is a row of afk's own** (AFK-1036, ADR 0075): an issuer and a
 * subject, found or made at sign-in, and a verdict for a person carries
 * their id and name. On a Mac there is one, made from {@link configuredUser},
 * and the tailnet's sign-in and loopback are both that person.
 *
 * **Three ways in, on one Mac.**
 * - **A person**, through Tailscale Serve: Serve puts the tailnet login of
 *   whoever is on the other end in `Tailscale-User-Login`, and it must be
 *   afk's one user ({@link configuredUser}). Serve removes any such header a
 *   client sends, so on that path it cannot be forged. It is the tailnet only
 *   on Serve's hop (AFK-2407): one sent to loopback is loopback, and the
 *   proxy drops it, so no route downstream mistakes it for Serve's.
 * - **Loopback**, trusted on afk's own port: anything running on this
 *   machine as the user could open the database directly anyway.
 * - **A runner's token** (AFK-659): the bearer a session's runner carries,
 *   whose hash is on its session row. Runners are on loopback today; the
 *   token is what gets them in once they are not (P25).
 * - **A Mac's token** (AFK-646): the bearer the Mac service's agent carries,
 *   `afkmac.…`, signed by the coordinator for a Mac still in the pool. An
 *   agent on another Mac is let in by it.
 * - **A cell's token** (AFK-811): the bearer a cell's agent carries,
 *   `afkcell.…`, signed by the hub for a cell still joined. Cells reach a
 *   hub only through its door's machines hostname.
 *
 * **Why loopback has to be read from `X-Forwarded-For`.** afk binds
 * 127.0.0.1, and Serve proxies to it, so *every* request — the phone's
 * included — arrives on a loopback socket. What tells them apart is the hop
 * Serve records: Go's reverse proxy drops whatever `X-Forwarded-For` the
 * client sent and sets the client's own tailnet address. Next fills the
 * header from the socket only where it is absent, so a direct request reads
 * 127.0.0.1 and a proxied one reads the tailnet address. The last hop is the
 * one read, being the nearest proxy's.
 *
 * Nothing here makes loopback safer from a page open in a browser on this
 * Mac; the side port's ticket and the eval route's `Origin` rule still do
 * that, as before.
 */
export type Who =
  /**
   * A person: on a hub, whoever the verified ID token names (`identity`, and
   * the token's `groups`); on a Mac, its one person, by the tailnet or from
   * loopback.
   */
  | { kind: "person"; person: Actor; via: "tailnet" | "loopback" | "door"; identity?: SignedIn }
  /** Loopback where afk can't name the Mac's person: a test, a script. */
  | { kind: "loopback" }
  | { kind: "runner"; sessionId: string }
  /** A research pod's runner (AFK-1007): its own requests and answers, nothing else. */
  | { kind: "research"; researchId: string }
  | { kind: "mac"; macId: string }
  | { kind: "cell"; cellId: string }
  /**
   * On the door's join hostname: a cell trading its join token (AFK-811), or
   * a Mac trading its join code or fetching its setup with it (AFK-1931).
   * Those routes, nothing else.
   */
  | { kind: "joining" }
  /** A probe reading the hub's version on the door's probe route, with no sign-in: that one route, nothing else (AFK-2141). */
  | { kind: "probe" }
  /**
   * Anyone fetching afk's own issuer documents on the door's issuer
   * hostname (AFK-2146), a cloud verifying a keyless account's token: its
   * discovery document and JWKS, public keys, nothing else.
   */
  | { kind: "issuer" }
  /** A pod's runner trading its one-time ticket for its boot (AFK-639): that one route, nothing else. */
  | { kind: "boot" }
  /**
   * A product's Dos driving its environment's board (AFK-1367): a token the
   * hub that deployed it signed for this host, put in by that hub's cell's
   * gateway. A machine at Member, never a person; see {@link driverReaches}.
   * `proof` where the token is a proof's read-only one (AFK-6794), leased
   * to one Do session on afk's own product: GET and HEAD alone. `steps`
   * where it is a proof's steps (AFK-7224), leased the same way: on a
   * staging hub alone, Admin of its fixture clients, short of
   * {@link STEPS_NEVER}. `session` where the steps token carries the
   * leasing session's ref (AFK-9601): on {@link namesProofSession}'s
   * routes the proxy names Proof session for it.
   */
  | { kind: "driver"; host: string; proof?: true; steps?: true; session?: string };

/**
 * A refusal may say a link code waits for this sign-in (AFK-3294): a hub's
 * chart Admin, never met, while a code is unspent. The gate sends a page
 * load to `/link` rather than refuse it.
 */
export type Verdict = { ok: true; who: Who } | { ok: false; reason: string; linkWaiting?: true };

/** The name of the error `signIn` throws for a sign-in held at `/link` (AFK-3294, `LinkWaiting` in `hub-sign-in.ts`). */
export const LINK_WAITING = "LinkWaiting";

/** The request header the proxy hands routes the verdict in. Never trusted from the client. */
export const PERSON_HEADER = "x-afk-person";

/**
 * Set by the proxy where the request's person holds no role (AFK-1036), so
 * the root layout draws the no-role page bare, without the board's chrome.
 * Never trusted from the client: the proxy removes any a request sent.
 */
export const NO_ROLE_HEADER = "x-afk-no-role";

/**
 * Set by a cell agent's runner forwarder on every request a session's pod
 * makes (AFK-639): the agent's own cell token, which no pod holds. On a hub,
 * a runner's token is taken only with the token of the cell that serves its
 * session's client, so one client's cell can't speak for another's sessions.
 */
export const CELL_HEADER = "x-afk-cell";

/**
 * The routes a session's token reaches (AFK-639): its own runner's, and
 * afk's remote, where git holds it to its own namespace. Named beside them
 * (AFK-965), what a session's scripts lease and drive on the Mac service
 * with: `/api/macs/jobs` and everything under it, each of which holds a job
 * to the bearer's own session, and `mac.mjs`, the helper that calls them; and
 * on the side port, its own simulator sockets' pipe from its pod, a
 * page of its own browser's (AFK-963), a Mac's connection to a port of
 * its own (AFK-1157), and a person's shell in its pod (AFK-964).
 */
export function runnerReaches(sessionId: string, path: string, method = "GET"): boolean {
  if (path.startsWith(`/api/runner/${sessionId}/`) || path.startsWith("/git/")) return true;
  if (path === "/api/macs/jobs" || path.startsWith("/api/macs/jobs/")) return true;
  if (path === "/api/macs/mac.mjs") return method.toUpperCase() === "GET";
  return ["sim", "cdp", "fwd", "pty"].some((pipe) => path.startsWith(`/runner/${sessionId}/${pipe}/`));
}

/**
 * Set by a hub's front door (AFK-810) on every request it forwards, by the
 * route the request came in on: `people` (afk's own hostname, behind the AFK's
 * identity provider) or `machines` (the machines hostname, behind a client
 * certificate from the hub's CA), or `join` (the join hostname, which routes
 * only a cell's join, AFK-811), or `probe` (afk's own hostname's one route
 * past sign-in, {@link PROBE_PATH}, AFK-2141), or `issuer` (the issuer
 * hostname's two documents, {@link ISSUER_PATHS}, AFK-2146), or `stand-in`
 * (the stand-in identity provider's four machine calls, on a full copy
 * alone, AFK-11432). The door sets it whatever the client sent, and the
 * hub's server takes requests from the door alone (its NetworkPolicy), so
 * on a hub it cannot be forged.
 */
export const DOOR_HEADER = "x-afk-door";

/**
 * What a hub's front door once named a person in (AFK-810), read from the ID
 * token's name claim. Since AFK-1036 afk reads the token itself and never
 * this, which a request may say what it likes in; the door still removes it.
 */
export const DOOR_PERSON_HEADER = "x-afk-door-person";

/** What a driver token reads as (`driverOf`): its host, and whether it is a proof's read or a proof's steps. */
export interface DriverRead {
  host: string;
  proof: boolean;
  steps?: boolean;
  /** The leasing session's ref a proof's steps token carries (AFK-9601), where it carries one. */
  session?: string;
}

export interface Lookups {
  /**
   * True on a hub (AFK-810): the front door is the only way in, so neither
   * Tailscale's header nor loopback counts, and who a request is comes from
   * the door's headers.
   */
  door?: boolean;
  /** afk's one user's tailnet login, or null where it cannot be known. */
  user: () => Promise<string | null>;
  /**
   * On a Mac, its one person (AFK-1036), whom the tailnet's sign-in and
   * loopback both are. Absent, loopback is only `loopback`.
   */
  macPerson?: () => Promise<Actor | null>;
  /**
   * On a hub: verify the ID token the door forwarded (AFK-1036), and say who
   * signed in, or why not.
   */
  idToken?: (token: string) => Promise<TokenVerdict>;
  /**
   * On a hub: the person this verified sign-in is, made at their first, or,
   * given a link code at an identity's first sign-in, the code's person
   * (AFK-1937). Throws where a link code is refused, and with
   * {@link LINK_WAITING} where a chart Admin's first sign-in is held for one
   * (AFK-3294).
   */
  signIn?: (signedIn: SignedIn, linkCode?: string | null) => Promise<Actor>;
  /** The session whose runner's token hashes to this, or null. */
  runner: (tokenHash: string) => string | null | Promise<string | null>;
  /**
   * Off a hub's door (AFK-2837): whether this bearer is the token of the
   * runner link this server holds for the session now, from memory. A hello
   * from a held runner passes on it before any lookup the store answers.
   */
  heldRunner?: (sessionId: string, bearer: string) => boolean | Promise<boolean>;
  /**
   * On a hub's machines route (AFK-2960): whether this bearer is the token of
   * the runner link this server holds for the session now, and this cell
   * token the one `runnerInCell` last verified for that link, from memory. A
   * hello from it passes before any lookup the store answers.
   */
  heldInCell?: (sessionId: string, bearer: string, cellToken: string | null) => boolean | Promise<boolean>;
  /** The research pod whose token hashes to this, or null (AFK-1007). */
  research?: (tokenHash: string) => string | null | Promise<string | null>;
  /** On a hub: whether this cell serves the client of the research pod's parent session (AFK-1007). */
  researchInCell?: (researchId: string, cellToken: string | null) => boolean | Promise<boolean>;
  /** The Mac in the pool this agent token is signed for, or null. */
  mac?: (token: string) => string | null | Promise<string | null>;
  /** The cell joined to this hub this agent token is signed for, or null (AFK-811). */
  cell?: (token: string) => string | null | Promise<string | null>;
  /** Whether a Mac's join code still buys a join: signed, unexpired, unspent (AFK-1931). */
  macJoinCode?: (code: string) => boolean | Promise<boolean>;
  /**
   * On an environment that takes its Dos' driver (AFK-1367): the host this
   * `afkenv1.` token is signed for, where it is this environment's own, and
   * whether it is a proof's read-only one (AFK-6794) or a proof's steps
   * (AFK-7224); or null.
   */
  driver?: (token: string) => DriverRead | null | Promise<DriverRead | null>;
  /** This board is a staging hub (AFK-6584): its driver reaches less (`driverReaches`). */
  staging?: boolean;
  /**
   * The request's method and path: the door's join route admits one route
   * alone. `linkCode` is the code a hub's `/link?code=…` carries (AFK-1937).
   */
  request?: { method: string; path: string; linkCode?: string | null };
  /**
   * On a hub (AFK-639): whether the cell whose token its forwarder added
   * serves this session's client. A runner's token is refused without it.
   * The bearer rides along, so a yes is recorded for a held link (AFK-2960).
   */
  runnerInCell?: (sessionId: string, cellToken: string | null, bearer?: string) => boolean | Promise<boolean>;
}

/** The one route the door's join hostname reaches for a cell (AFK-811). */
export const CELL_JOIN_PATH = "/api/cells/join";

/** Where a Mac trades its join code, on the join hostname on a hub (AFK-1931). */
export const MAC_JOIN_PATH = "/api/macs/agent/join";

/**
 * What a Mac fetches on the join hostname before it holds a certificate
 * (AFK-1931): the setup script and the agent, each only with a live join
 * code in {@link JOIN_CODE_HEADER}.
 */
export const MAC_SETUP_PATHS = ["/api/macs/setup.sh", "/api/macs/agent-source"];

/** The header a Mac's first fetches carry its join code in (AFK-1931): the door removes any bearer on the join hostname. */
export const JOIN_CODE_HEADER = "x-afk-join-code";

/**
 * The one route the door lets past sign-in on afk's own hostname (AFK-2141),
 * by GET or HEAD (AFK-11492), which an outside monitor sends by default: the
 * build's version, so a probe reads the hub itself rather than the door's
 * redirect to sign-in.
 */
export const PROBE_PATH = "/api/version";

/** The methods the door lets past sign-in on {@link PROBE_PATH} (AFK-11492). */
const PROBE_METHODS = ["GET", "HEAD"];

/**
 * What the door's issuer hostname reaches of afk's own issuer (AFK-2146),
 * by GET: its discovery document and its JWKS, which the door rewrites
 * `/.well-known/openid-configuration` and `/jwks` to. Public keys only.
 */
export const ISSUER_PATHS = ["/api/issuer/openid-configuration", "/api/issuer/jwks"];

interface HeaderLike {
  get(name: string): string | null;
}

export function isLoopbackAddress(address: string): boolean {
  const a = address.trim().toLowerCase();
  return a === "::1" || a === "localhost" || /^(::ffff:)?127\.\d+\.\d+\.\d+$/.test(a);
}

/** The nearest hop: the last address in `X-Forwarded-For`, or the socket's where there is none. */
export function nearestHop(forwardedFor: string | null, socketAddress: string | null): string | null {
  const hops = (forwardedFor ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  return hops.at(-1) ?? socketAddress;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** What a research pod's token starts with (AFK-1007), so the gate knows which lookup is its. */
export const RESEARCH_TOKEN_PREFIX = "afkresearch.";

/**
 * The routes a research pod's token reaches (AFK-1007): its own inbox, for
 * the next request, and its own events, for the answer. Never a session's
 * MCP, git, Mac jobs or pipes: a research pod holds no afk tools.
 */
export function researchReaches(researchId: string, path: string, method = "GET"): boolean {
  return method.toUpperCase() === "POST" && (path === `/api/runner/${researchId}/inbox` || path === `/api/runner/${researchId}/events`);
}

/**
 * The routes an environment's driver reaches (AFK-1367): the board's pages
 * and API, as a Member's sight lets it, and never a machine's own route —
 * a runner's, a cell agent's or its join, the Mac service's, the side
 * port's pipes, the sessions' MCP — nor afk's git remote.
 */
export function driverReaches(path: string, staging = false, method = "GET", proof = false, steps = false, named = false): boolean {
  const machines = ["/api/runner/", "/api/cells/", "/api/macs/", "/api/mcp", "/runner/", "/git/"];
  if (machines.some((p) => path === p.replace(/\/$/, "") || path.startsWith(p))) return false;
  // A proof's steps (AFK-7224) are taken on a staging hub alone, short of what stays a person's.
  if (steps) {
    if (!staging) return false;
    // Steps carrying their session's ref answer as Proof session on these (AFK-9601).
    if (named && namesProofSession(path, method)) return true;
    if (STEPS_NEVER.some((r) => r.test(path))) return false;
    if (STEPS_READS_ALONE.some((r) => r.test(path))) return PROOF_METHODS.includes(method.toUpperCase());
    // Held to the replay driver's list too (AFK-9140), bar the Settings pages, whose cards' calls that list holds.
    return STEPS_SETTINGS_PAGES.some((r) => r.test(path)) || !STAGING_DRIVER_NEVER.some((r) => r.test(path));
  }
  // A proof's driver (AFK-6794) reads alone, wherever it is taken.
  if (proof && !PROOF_METHODS.includes(method.toUpperCase())) return false;
  if (proof && staging && PROOF_READS.some((r) => r.test(path))) return true;
  return !(staging && STAGING_DRIVER_NEVER.some((r) => r.test(path)));
}

/** The methods a proof's driver is served (AFK-6794): it reads, and answers nothing. */
const PROOF_METHODS: readonly string[] = ["GET", "HEAD"];

/**
 * What a proof's driver reads on a staging hub past {@link STAGING_DRIVER_NEVER}
 * (AFK-6794, the Security standard's *Staging, promotion and rollback*): the
 * Claude accounts and pools cards and a product's connections, each route
 * named whole, since some GETs behind those cards write (the GitHub
 * callback). Each answers a driver with no token, secret, path or provider
 * settings (`accounts/route.ts`); sign-in.test.ts holds the list route by route.
 */
const PROOF_READS: readonly RegExp[] = [
  /^\/api\/accounts$/,
  /^\/api\/accounts\/(holds|shares|check|roles-anywhere-ca)$/,
  /^\/api\/pools$/,
  /^\/api\/products\/[^/]+\/connections$/,
];

/**
 * What a proof's steps never reach on a staging hub, by any method (AFK-7224,
 * the Security standard's *Staging, promotion and rollback*), besides a
 * machine's routes and git, the installation's own Admin routes, which the
 * driver's sight never holds (`proxy.ts`), and the person-only routes, which
 * refuse it themselves (`notAPersonRefusal`):
 *
 * - every answer to an Inbox item, its read marks, and a message to a
 *   session, which stay a person's own acts: an ask's paste and a by-eye
 *   check's set-up among them, and Done, Decline or reopening on an ask or
 *   a trust todo, which the todo routes refuse themselves (`stepsRefusal`),
 *   since the path alone can't tell an ask from any other todo. A press
 *   that acts on the thing an item names, as that thing's own page does
 *   (ending a session, taking a todo off Activity, switching a role on),
 *   is a step;
 * - people, grants, provider groups and invitations, sign-in and its lock;
 * - egress, Connections, git hosts and Vercel, credentials, delivery
 *   secrets, declared tools and the spend ceiling;
 * - the kill switch, retention, the doc purge and every export;
 * - the installation's Settings and its held settings.
 *
 * - everything {@link STAGING_DRIVER_NEVER} holds from the replay driver
 *   but {@link STEPS_READS_ALONE}'s reads and {@link STEPS_SETTINGS_PAGES}
 *   (AFK-9140), and a push from a product's repos. A repo's settings route
 *   is reached, and refuses the steps every setting but its toolchain
 *   itself (`stepsRepoRefusal`, AFK-12862): push, lander, public and the
 *   rest stay refused (AFK-9217).
 *
 * sign-in.test.ts walks the route manifest so a route added under these
 * names is held too, and the Settings cards and the routes that reach a
 * forge so one they call is held too.
 */
const STEPS_NEVER: readonly RegExp[] = [
  /^\/settings(\/|$)/,
  /^\/(link|no-role)$/,
  /^\/api\/(settings|held-settings|people|provider-groups|auth|sign-in-lock|kill-switch|connections|git-of-record|vercel|record-retention|doc-purge|moved-files|siem-export|metrics-export|push|terminal|revive-hold|release\/review|click-ops)(\/|$)/,
  /^\/api\/inbox\/(opened|seen|assigned)$/,
  // A Kiro sign-in is a person's own (AFK-8027).
  /^\/api\/accounts\/sign-in(\/|$)/,
  /^\/api\/questions\/[^/]+\/answer$/,
  /^\/api\/sessions\/[^/]+\/(answer|permission|override|message|let-go|owner|screens\/control)$/,
  /^\/api\/todos\/[^/]+\/(hand-back|send-back|owner|paste|tick)$/,
  /^\/api\/by-eye\/[^/]+\/(accept|redirect|set-up)$/,
  /^\/api\/clients\/[^/]+\/(credentials|delivery-secrets|connections|grants|siem-export|egress)(\/|$)/,
  /^\/api\/products\/[^/]+\/(credentials|connections|egress|tools|spend-ceiling|default-owner|sittings|kick-offs|amendments|let-throughs)(\/|$)/,
  // A push over afk's App or another host (AFK-9140): a git host's reach.
  /^\/api\/products\/[^/]+\/repos\/push$/,
  /^\/api\/products\/[^/]+\/(place-next|proposals)\/[^/]+\/(answer|messages)$/,
  /^\/api\/products\/[^/]+\/(journeys|stills)\/[^/]+\/(accept|redirect|retire)$/,
  /^\/api\/products\/[^/]+\/deliveries\/[^/]+\/override$/,
];

/**
 * What a proof's steps answer as Proof session (AFK-9601, AFK-9525's plan,
 * part A 5; the Security standard's *Staging, promotion and rollback*),
 * lifted from {@link STEPS_NEVER} for steps whose token carries the leasing
 * session's ref: what records a decision about fixture work on the board.
 *
 * - the Inbox's read marks;
 * - a Question, stored or live;
 * - a fixture product's *Pull requests* item, stored or live (AFK-11839):
 *   the answer routes refuse every other Delivery-tool item, and the vote
 *   (`proofSessionMayVote` in `approvals.ts`) takes it only for a repo on
 *   the GitHub owner of the board's own afk App;
 * - an ask's Send back (its Done and Decline are `PATCH /api/todos/[id]`,
 *   named below);
 * - an Amendment's or First draft's Accept, Decline or Change it;
 * - a journey's or still's Accept, Redirect or Retire, and a let-through;
 * - Let it go on a finding, and a message to a session, on Laurence's call
 *   (the plan's 1c), drawn and told as a peer session's;
 * - a session's start (`POST /api/explorations`, AFK-12497), its first
 *   words put in as Proof session's message, a peer's, with no owner;
 * - Hold a kick-off, and its sitting's start, answers, place, message,
 *   Finish and End, and a proposal's or What to place next's answer and
 *   messages (AFK-9887): each tells the product manager, or the architect,
 *   who pressed, Proof session named as a session and never the user.
 * - a replay's fixture settings (AFK-13307, on Laurence's call; the
 *   Security standard's amendment AFK-13643): a fixture product's pool and
 *   model dials, a fixture todo's Runs on pin and its Kiro model, its Tools
 *   row, and a Check on an account a fixture client may use. Each is named
 *   below by method, with the reads the Do takes them from. The route
 *   manifest holds Proof session to the fixture's own scope where a person
 *   needs Admin at All clients (`fixture` on a rule), and the routes keep a
 *   pool and the dials to a product's level and a Check to an account a
 *   client of its sight may use.
 *
 * A sitting's feedback on the demo itself stays refused (AFK-9887, on
 * AFK-9525's answer): a person's look, as a by-eye check is.
 *
 * Everything else {@link STEPS_NEVER} holds stays refused, a token without
 * a ref included: any other Delivery or tool's permission, an override, an
 * owner, a screen's control, an ask's paste and hand-back, a by-eye check,
 * Settings but a replay's fixture settings above and a fixture product's
 * connections below, people and every key. sign-in.test.ts holds both lists route by
 * route.
 */
const PROOF_SESSION_LIFTS: readonly RegExp[] = [
  /^\/api\/inbox\/(opened|seen)$/,
  /^\/api\/questions\/[^/]+\/answer$/,
  /^\/api\/sessions\/[^/]+\/(answer|message|let-go)$/,
  // A fixture repo's Pull requests item, live (AFK-11839): the route refuses every other card, and the vote checks the repo.
  /^\/api\/sessions\/[^/]+\/permission$/,
  /^\/api\/todos\/[^/]+\/send-back$/,
  /^\/api\/products\/[^/]+\/(amendments|let-throughs)(\/|$)/,
  /^\/api\/products\/[^/]+\/(journeys|stills)\/[^/]+\/(accept|redirect|retire)$/,
  /^\/api\/products\/[^/]+\/kick-offs$/,
  /^\/api\/products\/[^/]+\/sittings(\/(answer|place|message|finish|end))?$/,
  /^\/api\/products\/[^/]+\/(place-next|proposals)\/[^/]+\/(answer|messages)$/,
];

/**
 * What a proof's steps carrying a ref (AFK-9601) press as Proof session by
 * one method alone: its own Inbox's reads, so the
 * steps see what waits for it, a todo's PATCH, which only the route can
 * tell an ask's Done or Decline from any other edit by (`stepsRefusal`
 * still refuses a trust todo's), a session's start (AFK-12497), whose
 * list stays a machine's read, a replay's fixture settings (AFK-13307),
 * which a token without a ref stays refused, reads included, a fixture
 * product's egress write (AFK-13476), which takes only `stepsEgress`'s two
 * acts from them, and a fixture product's uses of its client's connections
 * (AFK-13709, the Security standard's amendment AFK-13725), which take only
 * `steps-connections.ts`'s three acts from them: every client-level
 * connection route and callback stays in {@link STEPS_NEVER}. The connections
 * GET sends the steps `addedBy` on the uses their ref added alone, and the
 * records their presses left read back from `/api/proof-session/records`
 * (AFK-13874, the Security standard's amendment AFK-13882), which every
 * other driver is refused in {@link STAGING_DRIVER_NEVER}.
 */
const PROOF_SESSION_NAMED: readonly { method: string; path: RegExp }[] = [
  { method: "GET", path: /^\/api\/inbox(\/(history|asker))?$/ },
  { method: "PATCH", path: /^\/api\/todos\/[^/]+$/ },
  { method: "POST", path: /^\/api\/explorations$/ },
  // A replay's fixture settings (AFK-13307), and the reads the Do takes them from.
  { method: "PUT", path: /^\/api\/pools$/ },
  { method: "GET", path: /^\/api\/settings\/models$/ },
  { method: "PATCH", path: /^\/api\/settings\/models$/ },
  { method: "GET", path: /^\/api\/todos\/[^/]+\/(account|tools)$/ },
  { method: "PATCH", path: /^\/api\/todos\/[^/]+\/(account|tools)$/ },
  { method: "GET", path: /^\/api\/accounts\/[^/]+\/check$/ },
  { method: "POST", path: /^\/api\/accounts\/[^/]+\/check$/ },
  // A fixture product's egress list (AFK-13476): an entry afk's own product lists, under the hub's seal, or the removal of one the steps added (`stepsEgress`).
  { method: "POST", path: /^\/api\/products\/[^/]+\/egress$/ },
  // A fixture product's uses of its client's connections (AFK-13709), and the read the Do picks them from: a code, tracker or wiki use, or a managed product's publish use (AFK-14488), changed or stopped only where the steps added it (`steps-connections.ts`).
  { method: "GET", path: /^\/api\/products\/[^/]+\/connections$/ },
  { method: "POST", path: /^\/api\/products\/[^/]+\/connections$/ },
  { method: "PATCH", path: /^\/api\/products\/[^/]+\/connections\/[^/]+$/ },
  { method: "DELETE", path: /^\/api\/products\/[^/]+\/connections\/[^/]+$/ },
  // What the steps' own presses recorded (AFK-13874): their `proof_session_presses` rows and Proof session's `setting_writes` under their ref.
  { method: "GET", path: /^\/api\/proof-session\/records$/ },
];

/**
 * Whether a proof's steps carrying their session's ref press as Proof
 * session here (AFK-9601): {@link PROOF_SESSION_LIFTS} by any method, or
 * {@link PROOF_SESSION_NAMED} by its own. Everywhere else they stay a machine.
 */
export function namesProofSession(path: string, method = "GET"): boolean {
  const m = method.toUpperCase();
  return PROOF_SESSION_LIFTS.some((r) => r.test(path)) || PROOF_SESSION_NAMED.some((n) => (n.method === m || (n.method === "GET" && m === "HEAD")) && n.path.test(path));
}

/**
 * What a proof's steps read and never write (AFK-7224): the Claude accounts
 * and pools, whose writes carry or move keys, and a product's guardrails,
 * whose writes change what lands. The reads answer a staging hub's driver
 * with no token, secret, path or provider settings (`accounts/route.ts`).
 */
const STEPS_READS_ALONE: readonly RegExp[] = [/^\/api\/(accounts|pools)(\/|$)/, /^\/api\/products\/[^/]+\/guardrails$/];

/**
 * The Settings pages a proof's steps open (AFK-7224, AFK-9140): a client's
 * and a product's, so a proof can open a fixture client's Claude accounts
 * card. Each renders SettingsScreen's client shell and no data of its own;
 * every card's call is held by route.
 */
const STEPS_SETTINGS_PAGES: readonly RegExp[] = [/^\/[cp]\/[^/]+\/settings(\/|$)/];

/**
 * What a staging hub's driver never reaches besides (AFK-6584, the Security
 * standard's *Staging, promotion and rollback*): Settings at any level, and
 * every read or write behind a Settings card: accounts and pools, people,
 * grants and provider groups, sign-in's lock and the approvals it waits on,
 * connections, git hosts and Vercel, credentials and delivery secrets (not
 * even their names), egress, declared tools, the spend ceiling, the kill
 * switch, the revive hold, the Click ops switch (AFK-10220), retention, the doc purge, the installation's
 * exports, the account a todo is pinned to, how its Dos reach afk's tools
 * and a product's default owner (AFK-13838). A Member's sight already keeps
 * it from every Admin's route, and the list holds whether or not the
 * driver's sight widens; a replay drives none of these. sign-in.test.ts
 * walks the Settings cards for every route they call (AFK-7249), so a
 * card's new route is held too, or opened there with why.
 */
const STAGING_DRIVER_NEVER: readonly RegExp[] = [
  /^\/settings(\/|$)/,
  /^\/[cp]\/[^/]+\/settings(\/|$)/,
  /^\/api\/(settings|held-settings|accounts|pools|people|provider-groups|sign-in-lock|approvals-needed|kill-switch|revive-hold|connections|git-of-record|vercel|record-retention|doc-purge|moved-files|siem-export|metrics-export|click-ops)(\/|$)/,
  /^\/api\/clients\/[^/]+\/(credentials|delivery-secrets|connections|grants|siem-export|egress)(\/|$)/,
  /^\/api\/products\/[^/]+\/(credentials|connections|egress|tools|spend-ceiling|default-owner)(\/|$)/,
  // The account a todo's Do runs on (AFK-7264): which todos a model account reaches is a Settings decision too.
  /^\/api\/todos\/[^/]+\/account(\/|$)/,
  // How a todo's Dos reach afk's tools (AFK-7507): a Settings decision, as the pin is.
  /^\/api\/todos\/[^/]+\/tools(\/|$)/,
  // What a proof's steps pressed as Proof session (AFK-13874): read back only by steps carrying that ref, which `PROOF_SESSION_NAMED` names ahead of this.
  /^\/api\/proof-session(\/|$)/,
];

/**
 * The routes a Mac's token reaches (AFK-1138): its agent's own, the agent's
 * source it updates from, afk's remote, which it fetches a job's commit from
 * and which takes a push only with a session's token, and on the side port a
 * viewer's stream and a session's forward it was asked to dial.
 */
export function macReaches(path: string): boolean {
  if (path.startsWith("/api/macs/agent/") || MAC_SETUP_PATHS.includes(path) || path.startsWith("/git/")) return true;
  return path.startsWith("/mac-stream/") || path.startsWith("/mac-forward/");
}

/** The routes a cell's token reaches: its agent's own, and nothing else of afk's (AFK-811). */
export const CELL_AGENT_PATHS = "/api/cells/agent/";

export async function whoIs(
  headers: HeaderLike,
  socketAddress: string | null,
  lookups: Lookups,
): Promise<Verdict> {
  const verdict = await whoIsAnywhere(headers, socketAddress, lookups);
  // A cell is let in to speak as its agent, and to nothing else: unlike a
  // Mac's, a cell's agent runs in a cluster afk does not own.
  if (verdict.ok && verdict.who.kind === "cell" && lookups.request && !lookups.request.path.startsWith(CELL_AGENT_PATHS)) {
    return { ok: false, reason: "a cell's token reaches only the routes of its agent" };
  }
  // A Mac's agent runs on a machine afk does not watch, so its token is held
  // to the Mac service's own routes, as a cell's is (AFK-1138).
  if (verdict.ok && verdict.who.kind === "mac" && !(lookups.request && macReaches(lookups.request.path))) {
    return { ok: false, reason: "a Mac's token reaches only the routes of its agent, afk's remote and its side-port streams" };
  }
  // A session's token is its pod's only key (AFK-639), so it reaches its own
  // runner's routes, its MCP among them, its git and its Mac service jobs
  // (AFK-965), and nothing else: not
  // another session's runner, an answer or a permission, nor a terminal.
  if (verdict.ok && verdict.who.kind === "runner" && !(lookups.request && runnerReaches(verdict.who.sessionId, lookups.request.path, lookups.request.method))) {
    return { ok: false, reason: "a session's token reaches only the routes of its own runner, its git and its Mac service jobs" };
  }
  if (verdict.ok && verdict.who.kind === "research" && !(lookups.request && researchReaches(verdict.who.researchId, lookups.request.path, lookups.request.method))) {
    return { ok: false, reason: "a research pod's token reaches only its own requests and answers" };
  }
  if (verdict.ok && verdict.who.kind === "driver" && !(lookups.request && driverReaches(lookups.request.path, lookups.staging, lookups.request.method, verdict.who.proof, verdict.who.steps, !!verdict.who.session))) {
    return {
      ok: false,
      reason: verdict.who.steps
        ? verdict.who.session
          ? "a proof's steps reach a staging board's pages and API as Admin of its fixture clients, and answer as Proof session only what records a decision about fixture work: never a Delivery's or tool's permission, an override, an owner, an ask's paste or hand-back, a by-eye check, a screen's control, people, sign-in, egress, Connections, git hosts, keys, the kill switch, retention, exports or a machine's routes"
          : "a proof's steps reach a staging board's pages and API as Admin of its fixture clients, never an answer to an Inbox item, a message to a session, people, sign-in, egress, Connections, git hosts, keys, the kill switch, retention, exports or a machine's routes"
        : verdict.who.proof
        ? "a proof's driver reads alone: GET and HEAD on the pages and API it may read, never a write, Settings, people, credentials or a machine's routes"
        : lookups.staging
        ? "a staging hub's driver reaches the pages and API a replay drives, never Settings, people, credentials or a machine's routes"
        : "an environment's driver reaches the pages and API of its board, never a machine's routes or the git remote",
    };
  }
  if (verdict.ok && verdict.who.kind === "boot" && lookups.request?.path !== BOOT_PATH) {
    return { ok: false, reason: "a boot ticket reaches only the boot's trade" };
  }
  return verdict;
}

async function whoIsAnywhere(
  headers: HeaderLike,
  socketAddress: string | null,
  lookups: Lookups,
): Promise<Verdict> {
  if (lookups.door) return throughTheDoor(headers, lookups);
  const held = await heldHello(headers, lookups.request, lookups.heldRunner);
  if (held) return held;
  const login = headers.get("tailscale-user-login")?.trim();
  const hop = nearestHop(headers.get("x-forwarded-for"), socketAddress);
  if (login) {
    const user = await lookups.user();
    if (!user) return { ok: false, reason: "afk does not know the tailnet login of its user, so no one signs in over the tailnet" };
    if (login.toLowerCase() !== user.toLowerCase()) {
      return { ok: false, reason: `signed in to the tailnet as ${login}, who is not afk's user` };
    }
    const person = lookups.macPerson ? await lookups.macPerson() : null;
    if (!person) return { ok: false, reason: "afk could not name its person on this Mac" };
    // Only Serve's hop makes it the tailnet (AFK-2407): anything on this Mac
    // can send the header to loopback, where it is loopback and no more.
    if (hop && !isLoopbackAddress(hop)) return { ok: true, who: { kind: "person", person, via: "tailnet" } };
  }
  if (hop && isLoopbackAddress(hop)) {
    const person = lookups.macPerson ? await lookups.macPerson() : null;
    return { ok: true, who: person ? { kind: "person", person, via: "loopback" } : { kind: "loopback" } };
  }
  const bearer = /^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1];
  if (bearer) return byToken(bearer, lookups);
  return { ok: false, reason: "no tailnet identity on the request, and it is not from this Mac" };
}

/**
 * A hello from a runner this server holds a live link for (AFK-2837): that
 * runner, on the token match `authorise` makes in memory, before the Mac's
 * person or the token's hash is read from the store. Only the hello, which
 * is all that keeps a runner from giving up on its server through a store
 * outage; the rest of its calls write the store anyway. Null for any other
 * request, which is let in or refused as before. `held` says whether the
 * runner is held: off a hub, by its token alone; on a hub (AFK-2960), by its
 * token and the cell token last verified for its link.
 */
async function heldHello(headers: HeaderLike, r: Lookups["request"], held: ((sessionId: string, bearer: string) => boolean | Promise<boolean>) | undefined): Promise<Verdict | null> {
  if (!held || !r || r.method.toUpperCase() !== "POST") return null;
  const sessionId = /^\/api\/runner\/([^/]+)\/hello$/.exec(r.path)?.[1];
  const bearer = /^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1];
  if (!sessionId || !bearer) return null;
  return (await held(sessionId, bearer)) ? { ok: true, who: { kind: "runner", sessionId } } : null;
}

/** Where a pod's runner trades its ticket (AFK-639). */
export const BOOT_PATH = "/api/runner/boot";

async function byToken(bearer: string, lookups: Lookups): Promise<Verdict> {
  // Checked by its route, once, against the cell its session was sent to.
  if (bearer.startsWith(BOOT_TICKET_PREFIX)) return { ok: true, who: { kind: "boot" } };
  if (bearer.startsWith("afkcell.")) {
    const cellId = lookups.cell ? await lookups.cell(bearer) : null;
    if (cellId) return { ok: true, who: { kind: "cell", cellId } };
    return { ok: false, reason: "that token is no cell's joined to this hub" };
  }
  if (bearer.startsWith("afkmac.")) {
    const macId = lookups.mac ? await lookups.mac(bearer) : null;
    if (macId) return { ok: true, who: { kind: "mac", macId } };
    return { ok: false, reason: "that token is no Mac's in afk's pool" };
  }
  if (bearer.startsWith(RESEARCH_TOKEN_PREFIX)) {
    const researchId = lookups.research ? await lookups.research(hashToken(bearer)) : null;
    if (researchId) return { ok: true, who: { kind: "research", researchId } };
    return { ok: false, reason: "that token is no live research pod's" };
  }
  const sessionId = await lookups.runner(hashToken(bearer));
  if (sessionId) return { ok: true, who: { kind: "runner", sessionId } };
  return { ok: false, reason: "that token is no live session's" };
}

/**
 * On a hub, by the route the front door says the request came in on. A
 * person only on `people`, as the ID token the door forwarded says once afk
 * has verified it too (AFK-1036): never by a name in a header, so a forged
 * one changes nothing. A machine only on `machines`, where the door has
 * checked its certificate and afk still checks its token. Anything else did
 * not come through the door.
 */
async function throughTheDoor(headers: HeaderLike, lookups: Lookups): Promise<Verdict> {
  const route = headers.get(DOOR_HEADER)?.trim();
  const bearer = /^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1]?.trim();
  const driven = async (token: string): Promise<Verdict> => {
    const read = lookups.driver ? await lookups.driver(token) : null;
    if (read) return { ok: true, who: read.steps ? { kind: "driver", host: read.host, steps: true, ...(read.session ? { session: read.session } : {}) } : read.proof ? { kind: "driver", host: read.host, proof: true } : { kind: "driver", host: read.host } };
    return { ok: false, reason: lookups.driver ? "that driver token is not this environment's, or has expired" : "this AFK takes no environment's driver" };
  };
  if (route === "driver") {
    // A staging hub's door past sign-in (AFK-6584): the delivering hub's
    // journey replays, by a driver token alone. Never a person here, whatever
    // else the request carries.
    if (bearer?.startsWith(ENVIRONMENT_TOKEN_PREFIX)) return await driven(bearer);
    return { ok: false, reason: "the driver route takes a driver token and nothing else" };
  }
  if (route === "people") {
    // A product's Dos driving this environment (AFK-1367): only where it
    // takes a driver, and only a token signed for its own host.
    if (bearer?.startsWith(ENVIRONMENT_TOKEN_PREFIX)) return await driven(bearer);
    const token = headers.get(ID_TOKEN_HEADER)?.trim();
    if (!token) return { ok: false, reason: "the front door forwarded no ID token" };
    if (!lookups.idToken || !lookups.signIn) return { ok: false, reason: "this hub has no identity provider configured" };
    const verdict = await lookups.idToken(token);
    if (!verdict.ok) return { ok: false, reason: verdict.reason };
    // A link code (AFK-1937) is redeemed at the identity's first sign-in, or
    // the request is refused with why: never a new person in its place.
    const linkCode = lookups.request?.linkCode ?? null;
    let person: Actor;
    try {
      person = await lookups.signIn(verdict.signedIn, linkCode);
    } catch (e) {
      // A chart Admin's first sign-in while a link code waits (AFK-3294):
      // no person, and the gate sends a page load to /link.
      if ((e as Error).name === LINK_WAITING) return { ok: false, reason: (e as Error).message, linkWaiting: true };
      if (linkCode) return { ok: false, reason: (e as Error).message };
      throw e;
    }
    return { ok: true, who: { kind: "person", person, via: "door", identity: verdict.signedIn } };
  }
  if (route === "machines") {
    // A held runner's hello from the cell last verified for its link
    // (AFK-2960), without the store.
    const heldInCell = lookups.heldInCell;
    const held = await heldHello(headers, lookups.request, heldInCell && ((sessionId, bearer) => heldInCell(sessionId, bearer, headers.get(CELL_HEADER))));
    if (held) return held;
    const bearer = /^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1];
    if (bearer) {
      const verdict = await byToken(bearer, lookups);
      if (verdict.ok && verdict.who.kind === "runner") {
        const inCell = lookups.runnerInCell ? await lookups.runnerInCell(verdict.who.sessionId, headers.get(CELL_HEADER), bearer) : false;
        if (!inCell) return { ok: false, reason: "a session's token is taken only from the cell that serves its client" };
      }
      if (verdict.ok && verdict.who.kind === "research") {
        const inCell = lookups.researchInCell ? await lookups.researchInCell(verdict.who.researchId, headers.get(CELL_HEADER)) : false;
        if (!inCell) return { ok: false, reason: "a research pod's token is taken only from the cell that serves the client of its parent" };
      }
      return verdict;
    }
    return { ok: false, reason: "a machine must carry its token as well as its certificate" };
  }
  if (route === "join") {
    // The door routes only the joins here; afk holds it to them too. A trade
    // carries its token or code in its body, which its route checks; a Mac's
    // setup fetches carry a live code, checked here (AFK-1931).
    const r = lookups.request;
    const method = r?.method.toUpperCase();
    if (r && method === "POST" && (r.path === CELL_JOIN_PATH || r.path === MAC_JOIN_PATH)) return { ok: true, who: { kind: "joining" } };
    if (r && method === "GET" && MAC_SETUP_PATHS.includes(r.path)) {
      const code = headers.get(JOIN_CODE_HEADER)?.trim();
      if (code && lookups.macJoinCode && (await lookups.macJoinCode(code))) return { ok: true, who: { kind: "joining" } };
      return { ok: false, reason: "a Mac's setup is fetched on the join hostname only with a live join code: make a new one with Add a Mac…" };
    }
    return { ok: false, reason: "the join hostname reaches a cell's or a Mac's join and nothing else" };
  }
  if (route === "probe") {
    // The door routes only the version's GET and HEAD here, unsigned; afk holds it to them too.
    const r = lookups.request;
    if (r && PROBE_METHODS.includes(r.method.toUpperCase()) && r.path === PROBE_PATH) return { ok: true, who: { kind: "probe" } };
    return { ok: false, reason: "the probe route reaches the version and nothing else" };
  }
  if (route === "issuer") {
    // The door routes only the issuer's two documents here, unsigned; afk holds it to them too.
    const r = lookups.request;
    if (r && r.method.toUpperCase() === "GET" && ISSUER_PATHS.includes(r.path)) return { ok: true, who: { kind: "issuer" } };
    return { ok: false, reason: "the issuer hostname reaches afk's issuer documents and nothing else" };
  }
  return { ok: false, reason: "on a hub, every request comes through its front door" };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Why a request is refused as another site's (AFK-842), or null where it is
 * not. `whoIs` says who is on the other end; this says whether that person
 * meant it. Tailscale Serve adds the user's login to whatever their browser
 * sends, so a page on any other site — another loopback port included — that
 * fires a `no-cors` POST would otherwise land as the user. Route handlers
 * read JSON whatever the content type, so such a request is "simple" and
 * reaches the route without a preflight.
 *
 * Only a request that changes state is judged; GET, HEAD and OPTIONS change
 * nothing, which is why no GET route may have a side effect — or, where its
 * client only speaks GET, must call {@link fromAnotherSite} itself.
 * - **`Sec-Fetch-Site`**, which every current browser sends and no page can
 *   set: `same-origin` and `none` (the user's own navigation) pass;
 *   `same-site` and `cross-site` are refused. A page on another port of the
 *   same host is `same-site`, so that is refused too.
 * - **`Origin`, where there is no `Sec-Fetch-Site`**: an older browser. It must
 *   name the request's own host and port (`X-Forwarded-Host`, else `Host`),
 *   which a page cannot forge either; `null` is refused.
 * - **Neither header** is no browser — curl, a runner, the Mac agent, git —
 *   and passes.
 * - **A bearer token** passes whatever else the request says. `Authorization`
 *   is not a CORS-safelisted header: `no-cors` drops it, and a `cors` request
 *   carrying it needs a preflight afk never answers (no route sends
 *   `Access-Control-*`, and none may), so no other site's page can send one.
 */
export function crossSiteRefusal(method: string, headers: HeaderLike): string | null {
  return SAFE_METHODS.has(method.toUpperCase()) ? null : fromAnotherSite(headers);
}

/**
 * {@link crossSiteRefusal}'s judgement whatever the method: why this request
 * is another site's, or null. For the few GETs that must act and cannot move
 * off GET, because their client only speaks it — the session stream, which an
 * `EventSource` opens and which counts a viewer and marks a rest read, and
 * afk's git remote, whose `info/refs` syncs the bare repo — so each refuses
 * another site's page itself.
 */
export function fromAnotherSite(headers: HeaderLike): string | null {
  if (/^Bearer /.test(headers.get("authorization") ?? "")) return null;
  const site = headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (site) {
    return site === "same-origin" || site === "none" ? null : `a ${site} request may not act in afk`;
  }
  const origin = headers.get("origin");
  if (origin === null) return null;
  const own = (headers.get("x-forwarded-host") ?? headers.get("host") ?? "").split(",")[0].trim().toLowerCase();
  let from: string | null = null;
  try {
    from = new URL(origin).host.toLowerCase();
  } catch {
    // `null`, or nothing a browser would send: refused below.
  }
  return from && from === own ? null : `a request from ${origin} may not act in afk`;
}

/** How a proof's steps (AFK-7224) open in {@link PERSON_HEADER}, a driver's still. */
export const STEPS_DRIVER = "driver:steps:";

/**
 * How the verdict reads in {@link PERSON_HEADER}: `person:<id>` for a person
 * (AFK-1036), `loopback` where afk can't name the Mac's person, or a
 * machine's `runner:<session>`, `research:<id>`, `mac:<id>`, `cell:<id>` or
 * `driver:<host>`, and `driver:steps:<host>` for a proof's steps (AFK-7224),
 * so a route can refuse them what it lets other drivers do
 * (`stepsRefusal` in `person-only.ts`).
 */
export function personOf(who: Who): string {
  if (who.kind === "person") return `person:${who.person.id}`;
  if (who.kind === "runner") return `runner:${who.sessionId}`;
  if (who.kind === "research") return `research:${who.researchId}`;
  if (who.kind === "mac") return `mac:${who.macId}`;
  if (who.kind === "cell") return `cell:${who.cellId}`;
  if (who.kind === "joining") return "joining";
  if (who.kind === "probe") return "probe";
  if (who.kind === "issuer") return "issuer";
  if (who.kind === "boot") return "boot";
  if (who.kind === "driver") return who.steps ? `${STEPS_DRIVER}${who.host}` : `driver:${who.host}`;
  return "loopback";
}

/** Who gave an answer, as the proxy told the route; null where nothing did (a test, a script calling a function). */
export function personFrom(req: Request): string | null {
  return req.headers.get(PERSON_HEADER) || null;
}

/** The person id in a {@link PERSON_HEADER} value, or null where it names no person (a machine, loopback, nothing). */
export function personIdOf(header: string | null | undefined): string | null {
  const m = /^person:(.+)$/.exec(header ?? "");
  return m ? m[1] : null;
}

/**
 * Whether a hub's side port opens a page's channel for `who` on a ticket
 * minted for `ticketPerson` (AFK-1124): a person's channels for that very
 * person; and for an environment's driver, a machine at Member that drives
 * its board's pages, the live channel alone, so those pages follow the
 * nudges, never a shell or a session's screen (AFK-5085).
 */
export function hubSidePortOpens(who: Who, channel: string, ticketPerson: string | null | undefined): boolean {
  const mayOpen = who.kind === "person" ? personIdOf(personOf(who)) !== null : who.kind === "driver" && channel === "live";
  return mayOpen && ticketPerson === personOf(who);
}

const TAILSCALE = ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "tailscale"];

/** How long an unknown user is remembered before Tailscale is asked again. */
const RETRY_MS = 60_000;

const g = globalThis as unknown as {
  __afkUser?: { login: string | null; at: number };
  __afkUserName?: { login: string; name: string | null; at: number };
};

/**
 * afk's one user: `AFK_USER` where it is set, otherwise the tailnet login
 * that owns this Mac's node, read once from `tailscale status --json`. A
 * tagged node, or no Tailscale at all, has no owner, and then nobody signs
 * in over the tailnet — loopback still works, so the gate fails closed
 * without locking the Mac out.
 */
export async function configuredUser(): Promise<string | null> {
  const set = process.env.AFK_USER?.trim();
  if (set) return set;
  const held = g.__afkUser;
  if (held && (held.login || Date.now() - held.at < RETRY_MS)) return held.login;
  const status = await tailnetStatus();
  const login = status ? ownerOf(status) : null;
  if (!login) log.warn("sign-in", "no tailnet owner for this Mac and no AFK_USER: tailnet sign-ins are refused");
  g.__afkUser = { login, at: Date.now() };
  if (status && login) g.__afkUserName = { login, name: displayNameOf(status, login), at: Date.now() };
  return login;
}

/**
 * The display name the tailnet gives `login` (AFK-978), from the same
 * `tailscale status --json` read as {@link configuredUser}; null where the
 * tailnet names no such user or gives it no name. Only the user menu reads
 * it: nothing about who may sign in turns on a name.
 */
export async function configuredUserName(login: string): Promise<string | null> {
  const held = g.__afkUserName;
  if (held && held.login === login && (held.name || Date.now() - held.at < RETRY_MS)) return held.name;
  const status = await tailnetStatus();
  const name = status ? displayNameOf(status, login) : null;
  g.__afkUserName = { login, name, at: Date.now() };
  return name;
}

const run = promisify(execFile);

type TailnetStatus = {
  Self?: { UserID?: number; Tags?: string[] | null; DNSName?: string };
  User?: Record<string, { LoginName?: string; DisplayName?: string }>;
};

async function tailnetStatus(): Promise<TailnetStatus | null> {
  for (const bin of TAILSCALE) {
    try {
      const { stdout } = await run(bin, ["status", "--json"], { cwd: tmpdir(), timeout: 5_000 });
      return JSON.parse(stdout) as TailnetStatus;
    } catch {
      // The next candidate, or none.
    }
  }
  return null;
}

/**
 * This Mac's own name on the tailnet (`Self.DNSName`, its trailing dot
 * dropped), or null with no Tailscale: the last guess at the board's host
 * where nothing names it (AFK-1042, `commit-identity.ts`).
 */
export async function tailnetHost(): Promise<string | null> {
  const name = (await tailnetStatus())?.Self?.DNSName?.trim().replace(/\.$/, "");
  return name || null;
}

/** The login owning the node `tailscale status --json` describes; null for a tagged node. */
export function ownerOf(status: TailnetStatus): string | null {
  const self = status.Self;
  if (!self || (self.Tags && self.Tags.length > 0) || self.UserID === undefined) return null;
  return status.User?.[String(self.UserID)]?.LoginName ?? null;
}

/** `User[id].DisplayName` for the tailnet user whose login is `login`, matched as sign-in matches it; null where there is none. */
export function displayNameOf(status: TailnetStatus, login: string): string | null {
  const user = Object.values(status.User ?? {}).find((u) => u.LoginName?.toLowerCase() === login.toLowerCase());
  return user?.DisplayName?.trim() || null;
}
