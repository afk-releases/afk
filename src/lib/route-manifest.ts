import type { RoleScope } from "./domain/jobs";
import { routeTable } from "./route-match";
import { guestAt, may, onlyGuest, reachesAny, seesAll, seesClient, type Need, type Sight } from "./sight";

/**
 * The app's route manifest (AFK-1039, P3 of the multi-user plan): every API
 * route and method, every page and afk's git remote, each with what it
 * needs of a person and where the scope it touches comes from. The proxy
 * checks each request a person on a hub makes against it, beside `whoIs`,
 * and `route-manifest.test.ts` holds it to the filesystem: a route or a
 * method with no entry fails the suite, so nothing new is reached unchecked.
 *
 * - **Viewer** (`read`) reads.
 * - **Member** (`steer`) also messages a session, answers its cards,
 *   starts and ends sessions, Starts, files and edits todos, and shares a
 *   design.
 * - **Admin** (`admin`) also changes the scope's Settings, people and runs.
 * - **Admin at All clients** (`adminAll`) also has the Terminal, Install
 *   now, the local cell's ceiling, and what belongs to no product.
 *
 * Where a scope comes from:
 *
 * - `all`: All clients.
 * - a path param naming a product, client, todo, session, design, epic,
 *   asset, stored question, slide, doc or by-eye check: that one's scope. One
 *   that names nothing passes, for the route's own 404.
 * - `query`: the `product=`/`client=` a scoped read names (comma-separated
 *   where several), every one of which must be the person's; neither named
 *   is All clients. One that names nothing is refused, never widened to All.
 * - `body`: only the body says, so the route checks it itself (`refusal`
 *   in `access.ts`), which the test holds it to.
 * - `cut`: a read across products, which sends each person only the rows of
 *   their scopes (`sightFrom`, or `readRoute`'s `sight`), which the test
 *   holds it to as well.
 * - `machine`: a runner's, a Mac's or a cell's, which no person reaches.
 * - `anyone`: a person's own things (their pushes, their usage), anyone
 *   with a role may.
 *
 * A **Guest** (AFK-14304, the Security standard's *Routes*) sits below
 * `read`: no route or page at a scope, `cut` or `all` admits one, but for
 * a rule marked `guest`: `inbox`, the client's Inbox page and the reads it
 * makes, which list a Guest their own items alone; `own`, an act on a
 * thing the store says is theirs (`guestOwns` in `scope-of.ts`).
 *
 * A Mac stays one person, Admin at All clients, so none of this changes
 * anything there; machines are held by their own gate (`whoIs`, `reach.ts`).
 * What a session may reach is AFK-993's, and not this.
 */

/** A thing a route names by id, whose scope is looked up. */
export type Thing = "product" | "client" | "todo" | "session" | "design" | "epic" | "asset" | "question" | "slide" | "doc" | "byEye" | "landing" | "team";

export type Where =
  | { at: "all" }
  | { at: Thing; param: string }
  /** A thing a query names (`/api/docs/doc?id=`, `/api/inbox/asker?question=`). */
  | { at: "byQuery"; thing: Thing; query: string }
  /** With `bare: "anyone"`, a read that names no scope is a catalogue anyone may read (the models). */
  | { at: "query"; bare?: "anyone" }
  | { at: "queryScope"; query: string }
  | { at: "queryOwner" }
  | { at: "git" }
  /** A scope's Settings, or a level above it (`/p/<product>/settings/client`, `…/all`). */
  | { at: "settings"; param: "product" | "client" }
  | { at: "body" }
  | { at: "cut" }
  | { at: "machine" }
  | { at: "anyone" };

/**
 * What a person-facing read's answer holds (AFK-2033), which
 * `route-manifest.test.ts` holds its GET to both ways:
 *
 * - `"scope"`: only the scope its gate checks, and its handler reads no sight.
 * - `"cut"`: what it sends depends on the reader's sight, which its own GET
 *   reads, through readRoute's `sight:` option or `sightFrom(`. A read gated
 *   at a product whose rows name another product's work (a need, an epic, a
 *   filer, a wait) cuts, and so does one that reads the sight only to say
 *   what the reader may do.
 * - `{ leaks, at }`: neither today, naming the open todo that ends the leak,
 *   and the fields of its answer the leak sits in, so the suite's leak walk
 *   reads the rest. The test pins these in a list that only shrinks.
 */
export type Rows = "scope" | "cut" | { leaks: string; at: string[] };

/**
 * A page's need may follow its `[page]` segment: the managers, Spend, Metrics and Settings are a Member's.
 *
 * `fixture` is the rule Proof session, a proof's steps on staging's fixture
 * board, is held to in its place (AFK-13307, the Security standard's
 * amendment AFK-13643): where a person needs Admin at All clients for a
 * replay's fixture setting, the fixture identity needs Admin of the thing's
 * own scope, which its sight holds only at fixture clients. The proxy asks
 * for it only where it names Proof session (`namesProofSession`).
 */
export type Rule = {
  need: Need | "byPage";
  where: Where;
  rows?: Rows;
  fixture?: Rule;
  /**
   * At a client's scope, a `read` also admits a person whose roles are only
   * at that client's products (AFK-14294, the Security standard's *Routes*
   * and *Scopes*): the client's Teams, and its Inbox, which list such a
   * person only what *Scopes* lets them read. No other route takes it.
   */
  under?: true;
  /**
   * Beside the need it keeps for everyone else, also admits the person who
   * holds the team the path names, whatever their role (the `addressed`
   * need, AFK-14291), read from the store at each call. Only on a route
   * whose scope is a team; every such route is in `PERSON_ONLY_ROUTES`.
   */
  addressed?: true;
  /**
   * Admits a Guest below every need (AFK-14304, the Security standard's
   * *Routes*): `inbox` at a client where they hold Guest, for the Inbox's
   * page and its reads, which list them their own items alone; `own`, on a
   * thing the path names that the store says is their own item. Every other
   * rule refuses a Guest.
   */
  guest?: "inbox" | "own";
};

/** A GET's rule: a machine's, or a person's read, which says what its rows are. */
export type ReadRule = (Rule & { where: { at: "machine" } }) | (Rule & { rows: Rows });

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A route's rules by method, a GET's saying its rows. */
export type Methods = { GET?: ReadRule } & Partial<Record<Exclude<Method, "GET">, Rule>>;

const ALL: Where = { at: "all" };
const BODY: Where = { at: "body" };
const CUT: Where = { at: "cut" };
const ANYONE: Where = { at: "anyone" };
const QUERY: Where = { at: "query" };
const product = (param = "id"): Where => ({ at: "product", param });
const client = (param = "id"): Where => ({ at: "client", param });
const todo = (param = "id"): Where => ({ at: "todo", param });
const session = (param = "id"): Where => ({ at: "session", param });
const design = (param = "id"): Where => ({ at: "design", param });
const team = (param = "id"): Where => ({ at: "team", param });
/** A read that also admits a person whose roles are only at the client's products (AFK-14294). */
const under = <R extends Rule>(rule: R): R => ({ ...rule, under: true });
/** A write that also admits the team's holder, whatever their role (`addressed`, AFK-14291). */
const addressed = <R extends Rule>(rule: R): R => ({ ...rule, addressed: true });
/** A rule that also admits a Guest (AFK-14304): to their Inbox's reads (`inbox`), or on their own item (`own`). */
const guest = <R extends Rule>(admits: "inbox" | "own", rule: R): R => ({ ...rule, guest: admits });

function r(need: Need, where: Where): Rule;
function r(need: Need, where: Where, rows: Rows): Rule & { rows: Rows };
function r(need: Need, where: Where, rows?: Rows): Rule {
  return rows === undefined ? { need, where } : { need, where, rows };
}
const machine = { need: "read", where: { at: "machine" } } as const satisfies Rule;

/** Every API route and afk's git remote, by method. */
export const API_ROUTES: Record<string, Methods> = {
  "/api/accounts": { GET: r("read", ALL, "scope"), POST: r("adminAll", ALL) },
  "/api/accounts/[id]": { PATCH: r("adminAll", ALL) },
  // Its holder or an Admin at All clients (AFK-1053): the route checks which.
  "/api/accounts/[id]/holder": { PUT: r("read", ANYONE) },
  // A check replies at once and is read back from GET while it runs (AFK-4711).
  // Proof session's Check, and its read of how it ends, are held by the route to an account a client of its sight may use (AFK-13307, AFK-13737).
  "/api/accounts/[id]/check": { GET: { ...r("adminAll", ALL, "scope"), fixture: r("admin", BODY) }, POST: { ...r("adminAll", ALL), fixture: r("admin", BODY) } },
  "/api/accounts/holds": { GET: r("read", { at: "queryScope", query: "scope" }, "cut") },
  "/api/accounts/check": { GET: r("adminAll", ALL, "scope"), POST: r("adminAll", ALL) },
  "/api/accounts/roles-anywhere-ca": { GET: r("read", ANYONE, "scope") },
  // A Kiro sign-in (AFK-8027): an Admin at All clients on Add, the account's holder again; the routes check which,
  // and a flow is read back or finished by the person who started it alone.
  "/api/accounts/sign-in": { POST: r("read", ANYONE) },
  "/api/accounts/sign-in/[id]": { GET: r("read", ANYONE, "scope"), POST: r("read", ANYONE) },
  "/api/accounts/shares": { GET: r("read", ALL, "scope"), PUT: r("adminAll", ALL) },
  "/api/activity": { GET: r("read", CUT, "cut") },
  "/api/alert-sources": { GET: r("read", QUERY, "scope"), POST: r("admin", BODY) },
  "/api/assets": { POST: r("steer", BODY) },
  "/api/assets/[id]": { GET: r("read", { at: "asset", param: "id" }, "scope") },
  "/api/assets/[id]/meta": { GET: r("read", { at: "asset", param: "id" }, "scope") },
  "/api/approvals-needed": { GET: r("read", { at: "queryScope", query: "scope" }, "scope"), POST: r("admin", BODY) },
  // Audit reads like Spend: a Member's, at the scope its query names (AFK-1041).
  "/api/audit": { GET: r("steer", QUERY, "scope") },
  // The record of changes is an Admin's, at the product its query names, and taking it is recorded (AFK-3776).
  // Asking for it to be built is the same, since a month's build outlasts the door (AFK-5444).
  "/api/audit/changes": { GET: r("admin", QUERY, "scope"), POST: r("admin", QUERY) },
  // afk's own sign-in (AFK-1210): reached before anyone is signed in, so the
  // gate passes them as nobody, and no person's role is read.
  "/api/auth/callback": { GET: machine },
  "/api/auth/sign-in": { GET: machine },
  // An error thrown in a person's own browser (AFK-2872): kept as /api/usage's
  // POST is, with no person on it, and the route bounds its own body.
  "/api/browser-errors": { POST: r("read", ANYONE) },
  // A by-eye check's pane, and its three presses (AFK-1953): a Member's, and
  // a person's alone, since each records the user's word or starts the UX
  // manager's set-up writes; the route refuses a session (`personOnly`).
  "/api/by-eye/[id]": { GET: r("read", { at: "byEye", param: "id" }, "scope") },
  "/api/by-eye/[id]/set-up": { POST: r("steer", { at: "byEye", param: "id" }) },
  "/api/by-eye/[id]/accept": { POST: r("steer", { at: "byEye", param: "id" }) },
  "/api/by-eye/[id]/redirect": { POST: r("steer", { at: "byEye", param: "id" }) },
  "/api/cells": { GET: r("adminAll", ALL, "scope") },
  "/api/cells/[id]": { PATCH: r("adminAll", ALL), DELETE: r("adminAll", ALL) },
  "/api/cells/[id]/shares": { PUT: r("adminAll", ALL) },
  // A drain (AFK-3154): an Admin of the client the body names, never a machine, which the route refuses itself.
  "/api/cells/[id]/release": { POST: r("admin", BODY) },
  "/api/cells/agent/certificate": { POST: machine },
  "/api/cells/agent/gateway-log": { POST: machine },
  "/api/cells/agent/hello": { POST: machine },
  "/api/cells/agent/openbao-jwt": { POST: machine },
  "/api/cells/agent/pod-ends": { POST: machine },
  "/api/cells/agent/poll": { POST: machine },
  "/api/cells/agent/progress": { POST: machine },
  "/api/cells/agent/recording/[token]": { POST: machine },
  "/api/cells/agent/report": { POST: machine },
  "/api/cells/agent/tree/[token]": { GET: machine },
  "/api/cells/agent/wildcard": { POST: machine },
  "/api/cells/join": { POST: machine },
  "/api/cells/join-tokens": { POST: r("adminAll", ALL) },
  "/api/clients": { GET: r("read", CUT, "cut"), POST: r("adminAll", ALL) },
  "/api/clients/[id]": { GET: r("read", client(), "cut"), PATCH: r("admin", client()) },
  // The list names each credential and its jobs, never its content: a Member reads Settings.
  // A client's connections (AFK-9810): never a key, only where each reaches, whose it is and what uses it.
  // Written by the client's own Admin (AFK-9808): the scope is the client in the path, and another client's connection is refused unnamed.
  "/api/clients/[id]/connections": { GET: r("read", client(), "scope"), POST: r("admin", client()) },
  "/api/clients/[id]/connections/[connectionId]": { PATCH: r("admin", client()), DELETE: r("admin", client()) },
  // A deploy key's Confirm this key (AFK-9811): the client from the path, never the body (AFK-9808's term 1).
  "/api/clients/[id]/connections/[connectionId]/host-key": { POST: r("admin", client()) },
  // *Land through it* on the client's installation of afk's GitHub App (AFK-9812): a land use for one of the client's products' repos.
  "/api/clients/[id]/connections/[connectionId]/land": { POST: r("admin", client()) },
  // *+ Connection*'s Check, and a row of New product's *Where it lives* (AFK-2649, AFK-9810): stores nothing.
  "/api/clients/[id]/connections/check": { POST: r("admin", client()) },
  // New product's GitHub rows (AFK-2650): whether they install afk's reader App, and a press of Install, which makes a pending binding.
  "/api/clients/[id]/connections/github": { GET: r("read", client(), "scope"), POST: r("admin", client()) },
  "/api/clients/[id]/credentials": { GET: r("steer", client(), "scope"), POST: r("admin", client()) },
  "/api/clients/[id]/egress": { GET: r("read", client(), "scope") },
  "/api/clients/[id]/credentials/[credentialId]": { PATCH: r("admin", client()), DELETE: r("admin", client()) },
  "/api/clients/[id]/delivery-secrets": { GET: r("steer", client(), "scope"), POST: r("admin", client()) },
  // One delivery secret (AFK-8310): what its Remove dialog says, and the Remove, an Admin's own press (person-only, below).
  "/api/clients/[id]/delivery-secrets/[name]": { GET: r("admin", client(), "scope"), DELETE: r("admin", client()) },
  "/api/clients/[id]/grants": { POST: r("admin", client()) },
  "/api/clients/[id]/siem-export": { GET: r("read", client(), "scope"), POST: r("admin", client()) },
  "/api/clients/[id]/grants/[grant]": { DELETE: r("admin", client()) },
  "/api/clients/[id]/reach": { GET: r("admin", client(), "cut") },
  "/api/clients/[id]/landscape": { GET: r("read", client(), "cut") },
  // A client's teams (AFK-14294): read by anyone with a role at the client or any of its products; added by whoever steers there.
  "/api/clients/[id]/teams": { GET: under(r("read", client(), "cut")), POST: r("steer", client()) },
  // What a team's dialogs choose from (AFK-14294): who may hold a team, to whoever steers there, and its unmanaged products to an Admin.
  "/api/clients/[id]/teams/choices": { GET: r("steer", client(), "cut") },
  // Not adding a team a session proposed (AFK-14771): whoever steers at the client, as adding one.
  "/api/clients/[id]/team-proposals/[proposal]/decline": { POST: r("steer", client()) },
  // GitHub's callback after a person installs afk's reader App (AFK-2650): the route checks the state is this person's own.
  "/api/connections/github/callback": { GET: r("read", ANYONE, "scope") },
  // GitHub's callback after a person installs afk's GitHub App (AFK-9812): the state names the person and client it was issued to.
  "/api/connections/github-app/callback": { GET: r("read", ANYONE, "scope") },
  // All clients › Connections (AFK-9810): every client's connections, read-only, for an Admin at All clients.
  "/api/connections": { GET: r("adminAll", ALL, "scope") },
  // Give to a client… on a connection of no client's (AFK-9811): an Admin at All clients' act alone (AFK-9808's term 2).
  "/api/connections/[connectionId]/give": { POST: r("adminAll", ALL) },
  "/api/designs": { GET: r("read", { at: "queryOwner" }, "scope") },
  "/api/designs/[id]": { GET: r("read", design(), "scope") },
  "/api/designs/[id]/pdf/[version]": { GET: r("read", design(), "scope") },
  "/api/designs/[id]/shares": { GET: r("read", design(), "scope"), POST: r("steer", design()) },
  "/api/designs/[id]/shares/[share]": { DELETE: r("steer", design()) },
  "/api/designs/[id]/stills/[version]/[...board]": { GET: r("read", design(), "scope") },
  // A person only, an Admin at All clients: the route refuses every machine (AFK-6802).
  "/api/doc-purge": { GET: r("adminAll", ALL, "scope"), POST: r("adminAll", ALL) },
  // A person only, an Admin at All clients: the route refuses every machine, and deleting reads the secret back first (AFK-10955).
  "/api/moved-files": { GET: r("adminAll", ALL, "scope"), POST: r("adminAll", ALL) },
  "/api/docs/doc": { GET: r("read", { at: "byQuery", thing: "doc", query: "id" }, "cut") },
  // An artefact's review links (AFK-14486, the Security standard's *Routes*): a person's alone, at the artefact, as a design's share links are.
  "/api/docs/[id]/reviews": { GET: r("read", { at: "doc", param: "id" }, "scope"), POST: r("steer", { at: "doc", param: "id" }) },
  "/api/docs/[id]/reviews/[share]": { DELETE: r("steer", { at: "doc", param: "id" }) },
  // An artefact's publishing to its client's Confluence (AFK-14487): its Confluence row read as the artefact is, and Publish an Admin of the product's press alone.
  "/api/docs/[id]/publish": { GET: r("read", { at: "doc", param: "id" }, "scope"), POST: r("admin", { at: "doc", param: "id" }) },
  // An edit made in Confluence to an artefact's page (AFK-14492): read as the artefact is, and taken in or turned down by a person who steers.
  "/api/docs/[id]/confluence-edit": { GET: r("read", { at: "doc", param: "id" }, "scope"), POST: r("steer", { at: "doc", param: "id" }) },
  // A document's History (AFK-1974): gated at the document, each version cut to where it was written.
  "/api/docs/history": { GET: r("read", { at: "byQuery", thing: "doc", query: "id" }, "cut") },
  "/api/docs/version": { GET: r("read", { at: "byQuery", thing: "doc", query: "id" }, "cut") },
  "/api/epics/[id]": { GET: r("read", { at: "epic", param: "id" }, "cut"), PATCH: r("steer", { at: "epic", param: "id" }) },
  "/api/epics/[id]/spend": { GET: r("read", { at: "epic", param: "id" }, "scope") },
  "/api/explorations": { GET: r("read", QUERY, "cut"), POST: r("steer", BODY) },
  "/api/git-of-record": { GET: r("adminAll", ALL, "scope"), POST: r("adminAll", ALL) },
  "/api/git-of-record/github/created": { GET: r("adminAll", ALL, "scope") },
  "/api/git-of-record/github/manifest": { POST: r("adminAll", ALL) },
  // *Give to a client…* on an installation of afk's GitHub App no client holds (AFK-9812): an Admin at All clients' act alone.
  "/api/git-of-record/github/give": { POST: r("adminAll", ALL) },
  // afk's reader App on GitHub (AFK-2650): created as the landing App is, never its key nor its client secret.
  "/api/git-of-record/github-reader": { GET: r("adminAll", ALL, "scope") },
  "/api/git-of-record/github-reader/created": { GET: r("adminAll", ALL, "scope") },
  "/api/git-of-record/github-reader/manifest": { POST: r("adminAll", ALL) },
  // afk's fixture writer App (AFK-9602), registered as the reader App is, never its key.
  "/api/git-of-record/github-fixture-writer": { GET: r("adminAll", ALL, "scope") },
  "/api/git-of-record/github-fixture-writer/created": { GET: r("adminAll", ALL, "scope") },
  "/api/git-of-record/github-fixture-writer/manifest": { POST: r("adminAll", ALL) },
  // afk's integration on Vercel (AFK-6275): registered as the reader App is, never its client id nor its secret.
  "/api/vercel/integration": { GET: r("adminAll", ALL, "scope"), POST: r("adminAll", ALL) },
  // A press of Connect Vercel under a client's Delivery secrets: a state for this person and this client.
  "/api/clients/[id]/connections/vercel": { POST: r("admin", client()) },
  // Vercel's callback once a team installs afk's integration: one fixed path naming no client, so the route checks the state is this person's own and that they still administer its client.
  "/api/vercel/callback": { GET: r("read", ANYONE, "scope") },
  "/api/in-flight": { GET: machine },
  // A Guest's Inbox lists their own items alone (AFK-14304).
  "/api/inbox": { GET: guest("inbox", r("read", CUT, "cut")) },
  // Assigning an approval or an ask (AFK-13841, the Security standard's *Routes*): anyone who steers at the item's scope, which the route holds the item to.
  "/api/inbox/assigned": { GET: r("steer", { at: "queryScope", query: "scope" }, "scope"), PATCH: r("steer", { at: "queryScope", query: "scope" }) },
  "/api/inbox/asker": { GET: r("read", { at: "byQuery", thing: "question", query: "question" }, "scope") },
  // A client's History also opens to a person whose roles are only at its products (AFK-14294), cut to what they read.
  "/api/inbox/history": { GET: guest("inbox", under(r("read", QUERY, "cut"))) },
  "/api/inbox/opened": { POST: r("read", ANYONE) },
  "/api/inbox/seen": { POST: r("read", ANYONE) },
  "/api/kill-switch": { GET: r("read", ALL, "scope"), POST: r("adminAll", ALL) },
  // One landing in any state, by its id, whatever became of its Do (AFK-4951): read at its product, as a todo's landing is.
  "/api/landings/[id]": { GET: r("read", { at: "landing", param: "id" }, "scope") },
  "/api/macs": { GET: r("adminAll", ALL, "scope") },
  "/api/macs/[id]": { PATCH: r("adminAll", ALL), DELETE: r("adminAll", ALL) },
  "/api/macs/agent-source": { GET: machine },
  "/api/macs/agent/certificate": { POST: machine },
  "/api/macs/agent/hello": { POST: machine },
  "/api/macs/agent/join": { POST: machine },
  "/api/macs/agent/poll": { POST: machine },
  "/api/macs/agent/report": { POST: machine },
  "/api/macs/agent/signing": { POST: machine },
  "/api/macs/agent/whoami": { GET: machine },
  "/api/macs/jobs": { GET: machine, POST: machine },
  "/api/macs/jobs/[id]": { GET: machine, DELETE: machine },
  "/api/macs/jobs/[id]/appium/[[...path]]": { GET: machine, POST: machine, DELETE: machine },
  "/api/macs/jobs/[id]/files/[what]": { GET: machine },
  "/api/macs/jobs/[id]/install": { POST: machine },
  "/api/macs/jobs/[id]/print": { POST: machine },
  "/api/macs/jobs/[id]/reach": { POST: machine },
  "/api/macs/jobs/[id]/recordings": { POST: machine },
  "/api/macs/jobs/[id]/recordings/[recording]/stop": { POST: machine },
  "/api/macs/jobs/[id]/screenshot": { GET: machine },
  "/api/macs/jobs/[id]/sim": { POST: machine },
  "/api/macs/jobs/[id]/till": { POST: machine },
  "/api/macs/join-codes": { POST: r("adminAll", ALL) },
  "/api/macs/mac.mjs": { GET: machine },
  "/api/macs/setup.sh": { GET: machine },
  // The docs store's front door for outside Claude sessions: it reads and
  // writes every product, so only an Admin at All clients.
  "/api/mcp": { GET: r("adminAll", ALL, "scope"), POST: r("adminAll", ALL), DELETE: r("adminAll", ALL) },
  "/api/metrics": { GET: r("steer", QUERY, "scope") },
  "/api/issuer": { GET: r("read", ANYONE, "scope") },
  // afk's issuer documents (AFK-2146), which the door's issuer hostname also reaches unsigned.
  "/api/issuer/jwks": { GET: r("read", ANYONE, "scope") },
  "/api/issuer/openid-configuration": { GET: r("read", ANYONE, "scope") },
  "/api/models": { GET: r("read", { at: "query", bare: "anyone" }, "scope") },
  "/api/overview": { GET: r("read", QUERY, "scope") },
  // A Guardrail approver's answer to a held setting: its group is the gate, which the route checks (AFK-1041).
  // An approval card's gate: the route reads its scope from the key (AFK-1041).
  "/api/gates": { GET: r("read", BODY, "scope") },
  "/api/held-settings/[id]": { POST: r("read", ANYONE), DELETE: r("read", ANYONE) },
  // How long a session's page keeps people waiting in their own browsers
  // (AFK-14906): kept as /api/usage's POST is, with no person on it, and read
  // as its GET is; the route bounds its own body.
  "/api/page-waits": { GET: r("adminAll", ALL, "scope"), POST: r("read", ANYONE) },
  // A Guardrail approver's answer (AFK-1004): the gate checks the group, as a held setting's does.
  "/api/people": { GET: r("read", { at: "queryScope", query: "scope" }, "scope") },
  "/api/pools": { GET: r("read", { at: "queryScope", query: "scope" }, "cut"), PUT: r("admin", { at: "queryScope", query: "scope" }) },
  "/api/people/grants": { POST: r("admin", BODY) },
  "/api/people/grants/[id]": { DELETE: r("admin", BODY) },
  // Taking back a Guest seat named before its first sign-in (AFK-14304): the route checks its client's Admin itself.
  "/api/people/pending/[id]": { DELETE: r("admin", BODY) },
  "/api/products": { GET: r("read", CUT, "cut"), POST: r("admin", BODY) },
  "/api/products/[id]": { GET: r("read", product(), "scope"), PATCH: r("admin", product()) },
  "/api/products/[id]/amendments/[amendmentId]": { GET: r("read", product(), "cut"), POST: r("admin", product()) },
  // An unmanaged product's Overview (AFK-2658): cut to the products the reader sees.
  "/api/products/[id]/asked": { GET: r("read", product(), "cut") },
  // A product's uses of its client's connections (AFK-2649, AFK-9810): never a key, only where each reaches and through which connection; the client's connections to pick from cut to an Admin of the product.
  "/api/products/[id]/connections": { GET: r("read", product(), "cut"), POST: r("admin", product()) },
  "/api/products/[id]/connections/[connectionId]": { PATCH: r("admin", product()), DELETE: r("admin", product()) },
  "/api/products/[id]/credentials": { GET: r("steer", product(), "scope"), POST: r("admin", product()) },
  "/api/products/[id]/credentials/[credentialId]": { PATCH: r("admin", product()), DELETE: r("admin", product()) },
  "/api/products/[id]/decks": { GET: r("read", product(), "scope") },
  "/api/products/[id]/docs": { GET: r("read", product(), "cut") },
  "/api/products/[id]/docs/verification-standard": { POST: r("admin", product()) },
  "/api/products/[id]/environments": { GET: r("read", product(), "scope") },
  "/api/products/[id]/deliveries/[deliveryId]/override": { POST: r("steer", product()) },
  "/api/products/[id]/managers": { GET: r("steer", product(), "cut") },
  "/api/products/[id]/managers/ops": { GET: r("steer", product(), "scope") },
  "/api/products/[id]/managers/sessions": { GET: r("steer", product(), "cut") },
  "/api/products/[id]/money-wait": { GET: r("read", product(), "scope") },
  "/api/products/[id]/pass-schedule": { POST: r("steer", product()) },
  // A proposal's pane, and its person-only presses (AFK-1951): each route refuses anything but a person itself (`notAPersonRefusal`).
  "/api/products/[id]/proposals/[proposalId]": { GET: r("read", product(), "scope") },
  "/api/products/[id]/proposals/[proposalId]/answer": { POST: r("steer", product()) },
  "/api/products/[id]/proposals/[proposalId]/messages": { POST: r("steer", product()) },
  // What to place next's pane, and its person-only presses (AFK-1952): Place in this order and Redirect.
  "/api/products/[id]/place-next/[placeNextId]": { GET: r("read", product(), "scope") },
  "/api/products/[id]/place-next/[placeNextId]/answer": { POST: r("steer", product()) },
  // A product's journeys and one journey's page (AFK-1856), a Viewer's; Retire
  // is a Member's, and a person's press alone (`notAPersonRefusal`).
  "/api/products/[id]/journeys": { GET: r("read", product(), "scope") },
  "/api/products/[id]/journeys/[ref]": { GET: r("read", product(), "scope") },
  "/api/products/[id]/journeys/[ref]/retire": { POST: r("steer", product()) },
  // Accept and Redirect at a step on a changed journey (AFK-1862): a Member's, and a person's alone.
  "/api/products/[id]/journeys/[ref]/accept": { POST: r("steer", product()) },
  "/api/products/[id]/journeys/[ref]/redirect": { POST: r("steer", product()) },
  // A journey recording's clip (AFK-1861), a Viewer's, as its page is.
  "/api/products/[id]/journeys/[ref]/recordings/[recordingId]": { GET: r("read", product(), "scope") },
  // A todo's still (AFK-1866): its pane and its screenshot, a Viewer's; Accept and Redirect, a Member's, and a person's alone.
  "/api/products/[id]/stills/[stillId]": { GET: r("read", product(), "scope") },
  "/api/products/[id]/stills/[stillId]/image": { GET: r("read", product(), "scope") },
  "/api/products/[id]/stills/[stillId]/accept": { POST: r("steer", product()) },
  "/api/products/[id]/stills/[stillId]/redirect": { POST: r("steer", product()) },
  "/api/products/[id]/let-throughs/[letThroughId]": { GET: r("read", product(), "scope"), POST: r("steer", product()) },
  "/api/products/[id]/pace": { GET: r("read", product(), "cut"), PUT: r("admin", product()) },
  // A product's default owner (AFK-13838): only an Admin of the product sets it, the Security lead's term (AFK-13817), and reads what setting it would move.
  "/api/products/[id]/default-owner": { GET: r("admin", product(), "scope"), PUT: r("admin", product()) },
  "/api/products/[id]/repos": { PATCH: r("admin", product()) },
  "/api/products/[id]/repos/push": { POST: r("admin", product()) },
  "/api/products/[id]/roles": { PATCH: r("admin", product()) },
  // The Security lead's rate and the two guardrail switches (AFK-1004); a loosening is held for a Guardrail approver.
  "/api/products/[id]/guardrails": { GET: r("read", product(), "scope"), PATCH: r("admin", product()) },
  "/api/products/[id]/watched": { GET: r("read", product(), "scope") },
  "/api/products/[id]/egress": { GET: r("read", product(), "scope"), POST: r("admin", product()) },
  "/api/products/[id]/releases": { GET: r("read", product(), "cut") },
  "/api/products/[id]/releases/move": { GET: r("read", product(), "cut") },
  // Deployments at product scope (AFK-5512): afk's hub only to an Admin at All clients, as Releases cuts it.
  "/api/products/[id]/deployments": { GET: r("read", product(), "cut") },
  // Plan's read and moves (AFK-3592).
  "/api/products/[id]/plan": { GET: r("read", product(), "cut"), POST: r("steer", product()) },
  // A Plan fold's done todos as it opens (AFK-3814), from Plan's reading kept for the reader's sight.
  "/api/products/[id]/plan/done": { GET: r("read", product(), "cut") },
  // A Plan row's open todos as it unfolds (AFK-4525), from the same reading, or Plan at a tried pace, cut alike.
  "/api/products/[id]/plan/todos": { GET: r("read", product(), "cut") },
  // Place on a pane's menu and its press (AFK-3594).
  "/api/products/[id]/place": { GET: r("read", product(), "cut"), POST: r("steer", product()) },
  // Start the kick-off, and Hold a kick-off (AFK-1955), and every press on the stage (AFK-12520): person-only presses, as below.
  "/api/products/[id]/sittings": { POST: r("steer", product()) },
  "/api/products/[id]/kick-offs": { POST: r("steer", product()) },
  "/api/products/[id]/sittings/answer": { POST: r("steer", product()) },
  "/api/products/[id]/sittings/end": { POST: r("steer", product()) },
  "/api/products/[id]/sittings/feedback": { POST: r("steer", product()) },
  "/api/products/[id]/sittings/finish": { POST: r("steer", product()) },
  "/api/products/[id]/sittings/message": { POST: r("steer", product()) },
  "/api/products/[id]/sittings/place": { POST: r("steer", product()) },
  "/api/products/[id]/spend-ceiling": { PATCH: r("admin", product()) },
  "/api/products/[id]/todos": { GET: r("read", product(), "cut"), POST: r("steer", product()) },
  "/api/products/[id]/tools": { GET: r("read", product(), "scope") },
  "/api/products/[id]/transcript-review": { GET: r("read", product(), "scope"), PATCH: r("admin", product()), POST: r("steer", product()) },
  "/api/products/[id]/vulnerabilities": { GET: r("read", product(), "scope") },
  "/api/products/[id]/delivery-lead": { GET: r("read", product(), "scope") },
  "/api/products/[id]/architect": { GET: r("read", product(), "cut"), PATCH: r("admin", product()), POST: r("steer", product()) },
  "/api/provider-groups": { GET: r("read", ALL, "scope"), POST: r("adminAll", ALL) },
  "/api/provider-groups/[id]": { DELETE: r("adminAll", ALL) },
  // What a proof's steps pressed as Proof session (AFK-13874): no person's read, and the route answers Proof session alone, with the rows of the ref its steps carry.
  "/api/proof-session/records": { GET: { ...r("adminAll", ALL, "scope"), fixture: r("admin", BODY) } },
  "/api/push": { GET: r("read", ANYONE, "scope"), POST: r("read", ANYONE), DELETE: r("read", ANYONE) },
  // A question that names a Guest is theirs to answer (AFK-14304).
  "/api/questions/[id]/answer": { POST: guest("own", r("steer", { at: "question", param: "id" })) },
  "/api/questions/[id]/image": { GET: r("read", { at: "question", param: "id" }, "scope") },
  "/api/record-retention": { GET: r("read", ALL, "scope"), POST: r("adminAll", ALL) },
  "/api/refs": { GET: r("read", CUT, "cut") },
  "/api/siem-export": { GET: r("read", ALL, "scope"), POST: r("adminAll", ALL) },
  "/api/metrics-export": { GET: r("read", ALL, "scope"), POST: r("adminAll", ALL) },
  "/api/release": { GET: r("read", ALL, "scope"), POST: r("adminAll", ALL) },
  // Releases at a client or at All clients (AFK-1662), cut to the products the person reaches.
  "/api/releases": { GET: r("read", CUT, "cut") },
  // Deployments at a client or at All clients (AFK-5512), cut to the products the person reaches.
  "/api/deployments": { GET: r("read", CUT, "cut") },
  "/api/release/review": { POST: r("adminAll", ALL) },
  "/api/revive-hold": { GET: r("read", ALL, "scope"), POST: r("adminAll", ALL) },
  "/api/runner/[id]/account-token": { POST: machine },
  "/api/runner/[id]/call": { POST: machine },
  "/api/runner/[id]/events": { POST: machine },
  "/api/runner/[id]/eval-spend": { POST: machine },
  "/api/runner/[id]/hello": { POST: machine },
  "/api/runner/[id]/inbox": { POST: machine },
  "/api/runner/[id]/mcp/[name]": { POST: machine },
  "/api/runner/[id]/memory": { POST: machine },
  "/api/runner/[id]/transcript": { GET: machine, PUT: machine },
  "/api/runner/[id]/usage": { POST: machine },
  "/api/runner/boot": { POST: machine },
  "/api/sessions": { GET: r("read", CUT, "cut") },
  "/api/sessions/[id]": { GET: r("read", session(), "cut") },
  // What of a round's test waited for room in this board's cell (AFK-8193): a staging place's driver asks it.
  "/api/sessions/room-waits": { GET: r("read", CUT, "cut") },
  "/api/sessions/[id]/answer": { POST: r("steer", session()) },
  "/api/sessions/[id]/attachments/[attachmentId]": { GET: r("read", session(), "scope") },
  "/api/sessions/[id]/details": { GET: r("read", session(), "cut") },
  "/api/sessions/[id]/end": { POST: r("steer", session()) },
  "/api/sessions/[id]/interrupt": { POST: r("steer", session()) },
  "/api/sessions/[id]/let-go": { POST: r("steer", session()) },
  "/api/sessions/[id]/message": { POST: r("steer", session()) },
  "/api/sessions/[id]/model": { GET: r("read", session(), "scope"), POST: r("steer", session()) },
  "/api/sessions/[id]/override": { POST: r("steer", session()) },
  // Assigning work (AFK-13841): anyone who steers, lowered from admin by AFK-13832's amendment; the route refuses every machine.
  "/api/sessions/[id]/owner": { GET: r("steer", session(), "scope"), PATCH: r("steer", session()) },
  "/api/sessions/[id]/permission": { POST: r("steer", session()) },
  "/api/sessions/[id]/question-image": { GET: r("read", session(), "scope") },
  "/api/sessions/[id]/screens": { GET: r("read", session(), "scope") },
  "/api/sessions/[id]/screens/control": { POST: r("steer", session()) },
  "/api/sessions/[id]/screens/rotate": { POST: r("steer", session()) },
  "/api/sessions/[id]/screens/till/[lease]": { GET: r("read", session(), "scope") },
  "/api/sessions/[id]/stored-questions": { GET: r("read", session(), "scope") },
  "/api/sessions/[id]/stream": { GET: r("read", session(), "cut") },
  "/api/settings/models": { GET: r("read", { at: "query", bare: "anyone" }, "scope"), PATCH: r("admin", BODY) },
  "/api/slides/[id]/clip": { GET: r("read", { at: "slide", param: "id" }, "scope") },
  "/api/sign-in-lock": { GET: r("read", ALL, "scope"), POST: r("adminAll", ALL) },
  // The Click ops switch on All clients' Settings (AFK-10220).
  "/api/click-ops": { GET: r("read", ALL, "scope"), POST: r("adminAll", ALL) },
  // The Click-op platforms card on a product's and a client's Settings (AFK-11817): read only.
  // A client's declaration names the product that approved it, cut to who sees that product (AFK-12454).
  "/api/click-ops/products/[id]/platforms": { GET: r("read", product(), "cut") },
  "/api/click-ops/clients/[id]/platforms": { GET: r("read", client(), "scope") },
  "/api/spend": { GET: r("steer", QUERY, "cut") },
  "/api/spend/eval": { POST: machine },
  // The chrome's read: a Guest's own items' counts and their Guest clients' names alone (AFK-14304).
  "/api/status": { GET: guest("inbox", r("read", CUT, "cut")) },
  "/api/status/clocks": { GET: r("adminAll", ALL, "scope") },
  "/api/status/routes": { GET: r("adminAll", ALL, "scope") },
  // A soak's figures for the running version (AFK-5517): the install's, so gated as /api/status is.
  "/api/status/soak": { GET: r("read", CUT, "cut") },
  "/api/status/working": { GET: r("adminAll", ALL, "scope") },
  "/api/terminal": { GET: r("adminAll", ALL, "scope"), POST: r("adminAll", ALL) },
  "/api/terminal/[id]": { DELETE: r("adminAll", ALL) },
  // Any page's live channel takes a ticket; which channel it opens is the
  // websocket's own check (`pty-server.ts`): a shell is an Admin at All clients'.
  "/api/terminal/ticket": { POST: r("read", ANYONE) },
  // An Ask assigned to a Guest takes their Done, and nothing else of theirs (AFK-14304).
  "/api/todos/[id]": { GET: r("read", todo(), "cut"), PATCH: guest("own", r("steer", todo())) },
  "/api/todos/[id]/account": { GET: r("read", todo(), "cut"), PATCH: { ...r("adminAll", ALL), fixture: r("admin", todo()) } },
  "/api/todos/[id]/tools": { GET: r("read", todo(), "scope"), PATCH: { ...r("adminAll", ALL), fixture: r("admin", todo()) } },
  "/api/todos/[id]/activity": { DELETE: r("steer", todo()) },
  "/api/todos/[id]/hand-back": { POST: r("steer", todo()) },
  // A click op's Approve (AFK-10219): a person's press alone (`notAPersonRefusal`), whose gate checks the group the act needs.
  "/api/todos/[id]/approve": { POST: r("steer", todo()) },
  // A click op's driver runs, its Open the sign-in and Try again, and its Stop (AFK-10220).
  "/api/todos/[id]/click-op": { GET: r("read", todo(), "cut") },
  "/api/todos/[id]/click-op/start": { POST: r("steer", todo()) },
  "/api/todos/[id]/click-op/stop": { POST: r("steer", todo()) },
  // The approver's pasted code for a code-back run (AFK-11666), sent to its pod and kept nowhere.
  "/api/todos/[id]/click-op/code": { POST: r("steer", todo()) },
  "/api/todos/[id]/needs": { GET: r("read", todo(), "cut"), DELETE: r("steer", todo()) },
  "/api/todos/[id]/owner": { GET: r("steer", todo(), "scope"), PATCH: r("steer", todo()) },
  "/api/todos/[id]/paste": { POST: r("steer", todo()) },
  "/api/todos/[id]/preview": { GET: r("read", todo(), "cut") },
  "/api/todos/[id]/place": { POST: r("steer", todo()), DELETE: r("steer", todo()) },
  "/api/todos/[id]/references": { GET: r("read", todo(), "cut") },
  // And their Can't do this… (AFK-14304).
  // An Ask as the Guest it is assigned to reads it (AFK-14304): rows of its own scope alone.
  "/api/todos/[id]/guest": { GET: guest("own", r("read", todo(), "scope")) },
  "/api/todos/[id]/send-back": { POST: guest("own", r("steer", todo())) },
  // An ask's ticks (AFK-10866): a Viewer sees them, and only a role that may steer the todo makes them.
  "/api/todos/[id]/tick": { POST: r("steer", todo()) },
  "/api/todos/[id]/sessions": { GET: r("read", todo(), "scope"), POST: r("steer", todo()) },
  "/api/todos/[id]/journey": { GET: r("read", todo(), "scope") },
  "/api/todos/[id]/journey/released": { GET: r("read", todo(), "cut") },
  "/api/todos/[id]/spend": { GET: r("read", todo(), "scope") },
  "/api/todos/bulk": { POST: r("steer", BODY) },
  // A team's record (AFK-14294): read as its client's teams are; its name, people,
  // notes and next conversation by whoever steers at its client or holds it;
  // its holder at steer alone; the products it runs and removing it an Admin's.
  // A Guest holder sets the next conversation on their team's item, and nothing else of the record (AFK-14304).
  "/api/teams/[id]": { GET: under(r("read", team(), "cut")), PATCH: guest("own", addressed(r("steer", team()))), DELETE: r("admin", team()) },
  "/api/teams/[id]/notes": { POST: addressed(r("steer", team())) },
  "/api/teams/[id]/holder": { PUT: r("steer", team()) },
  "/api/teams/[id]/products": { POST: r("admin", team()) },
  // A Guest seat on a team's person row, given and taken back by an Admin of its client alone (AFK-14304).
  "/api/teams/[id]/guests": { POST: r("admin", team()), DELETE: r("admin", team()) },
  // A team's Inbox item (AFK-14296): its brief read as the team is; marking
  // its requests raised and recording or correcting an answer by its holder,
  // whatever their role, or an Admin of its client (`addressed`, AFK-14291).
  // A Guest who holds the team or is one of its people reads its item, and presses on it (AFK-14304).
  "/api/teams/[id]/brief": { GET: guest("own", under(r("read", team(), "cut"))) },
  "/api/teams/[id]/raises": { POST: guest("own", addressed(r("admin", team()))) },
  "/api/teams/[id]/answers": { POST: guest("own", addressed(r("admin", team()))) },
  // Filing a conversation with a team and reading it again (AFK-14297): as
  // its notes are, by whoever steers at its client or holds it.
  // A Guest files a conversation, and reads one again, only on a team they hold (AFK-14460), which the handlers hold them to.
  "/api/teams/[id]/conversations": { POST: guest("own", addressed(r("steer", team()))) },
  "/api/teams/[id]/conversations/[conversation]/read": { POST: guest("own", addressed(r("steer", team()))) },
  "/api/usage": { GET: r("adminAll", ALL, "scope"), POST: r("read", ANYONE) },
  "/api/version": { GET: r("read", ANYONE, "scope") },
  // A person's own clone or fetch, with no session's token; a push takes one.
  "/git/[...path]": { GET: r("read", { at: "git" }, "scope"), POST: r("read", { at: "git" }) },
};

/**
 * Every page. `/p/<product>/<page>` and `/c/<client>/<page>` need what their
 * page does: the managers, Spend, Metrics and Settings a Member's, the rest
 * a Viewer's. Settings is read-only below an Admin (`SettingsScreen`).
 */
/**
 * The routes only a person's own press reaches (AFK-1951, AFK-1909's plan,
 * Derived): each records a person's words or leads to placing work, so beyond
 * its need above it refuses a driver and anything else the proxy did not
 * name as a person (`notAPersonRefusal`), and the suite holds it to that.
 */
export const PERSON_ONLY_ROUTES: readonly string[] = [
  "/api/products/[id]/proposals/[proposalId]/answer",
  "/api/products/[id]/proposals/[proposalId]/messages",
  "/api/products/[id]/place-next/[placeNextId]/answer",
  // Retire, the one way a complete journey leaves the gates (AFK-1856).
  "/api/products/[id]/journeys/[ref]/retire",
  // Accept on a changed journey, the only write of an acceptance, and Redirect at a step, which records a person's words (AFK-1862).
  "/api/products/[id]/journeys/[ref]/accept",
  "/api/products/[id]/journeys/[ref]/redirect",
  // Accept on a todo's still, and Redirect, which records a person's words (AFK-1866).
  "/api/products/[id]/stills/[stillId]/accept",
  "/api/products/[id]/stills/[stillId]/redirect",
  // A person's answer to a Do's ask to let a failed recording or still through, which the landing records (AFK-5870).
  "/api/products/[id]/let-throughs/[letThroughId]",
  "/api/products/[id]/sittings",
  "/api/products/[id]/kick-offs",
  // Every press on the stage (AFK-12520): an answer, a move, a message, feedback, Finish and End each record a person's word or attendance.
  "/api/products/[id]/sittings/answer",
  "/api/products/[id]/sittings/end",
  "/api/products/[id]/sittings/feedback",
  "/api/products/[id]/sittings/finish",
  "/api/products/[id]/sittings/message",
  "/api/products/[id]/sittings/place",
  // Accept on a signed document's amendment or first draft writes it (AFK-3547).
  "/api/products/[id]/amendments/[amendmentId]",
  // Removing a client's delivery secret, which afk can't put back (AFK-8310).
  "/api/clients/[id]/delivery-secrets/[name]",
  // A click op's Approve, which licenses the act it states (AFK-10219, the Security standard's *Click ops*).
  "/api/todos/[id]/approve",
  // A fresh driver on that approval, and its Stop (AFK-10220).
  "/api/todos/[id]/click-op/start",
  "/api/todos/[id]/click-op/stop",
  // The code a code-back run signs in with, the approver's alone (AFK-11666).
  "/api/todos/[id]/click-op/code",
  // A tick on an ask's step, which records a person's progress (AFK-10866).
  "/api/todos/[id]/tick",
  // Turning click ops on or off, which licenses every click op's act (AFK-10220).
  "/api/click-ops",
  // A client's teams (AFK-14294): adding one, and every act on one, a person's alone, the `addressed` need's included (AFK-14291).
  "/api/clients/[id]/teams",
  "/api/teams/[id]",
  "/api/teams/[id]/notes",
  "/api/teams/[id]/holder",
  "/api/teams/[id]/products",
  "/api/teams/[id]/guests",
  // Not adding a proposed team (AFK-14771).
  "/api/clients/[id]/team-proposals/[proposal]/decline",
  // The holder's presses on a team's Inbox item (AFK-14296).
  "/api/teams/[id]/raises",
  "/api/teams/[id]/answers",
  // Filing a conversation and reading it again (AFK-14297).
  "/api/teams/[id]/conversations",
  "/api/teams/[id]/conversations/[conversation]/read",
  // Sending an artefact's version for review, its links and their revoke (AFK-14486, the Security standard's *Routes*).
  "/api/docs/[id]/reviews",
  "/api/docs/[id]/reviews/[share]",
  // Publishing an artefact's version to its client's Confluence (AFK-14487, the same section).
  "/api/docs/[id]/publish",
  // Taking in or turning down an edit made in Confluence to an artefact's page (AFK-14492, the same section).
  "/api/docs/[id]/confluence-edit",
];

export const PAGES: Record<string, Rule> = {
  "/": r("read", ALL),
  "/activity": r("read", ALL),
  "/backlog": r("read", ALL),
  "/explorations": r("read", ALL),
  "/inbox": r("read", ALL),
  "/docs": r("read", ALL),
  "/todos": r("read", ALL),
  "/journeys": r("read", ALL),
  // Not a page at All: teams belong to a client (AFK-14294).
  "/teams": r("read", ALL),
  "/plan": r("read", ALL),
  // Redirects to /plan (AFK-3592).
  "/roadmap": r("read", ALL),
  "/releases": r("read", ALL),
  "/deployments": r("read", ALL),
  "/metrics": r("steer", ALL),
  "/audit": r("steer", ALL),
  "/spend": r("steer", ALL),
  "/settings": r("steer", ALL),
  "/product-manager": r("steer", ALL),
  "/ux-manager": r("steer", ALL),
  "/tech-lead": r("steer", ALL),
  "/ops-manager": r("steer", ALL),
  "/security-lead": r("steer", ALL),
  "/delivery-lead": r("steer", ALL),
  "/architect": r("steer", ALL),
  "/no-role": r("read", ANYONE),
  // A copy's stand-in platform (AFK-10220), which the proxy passes unsigned on a copy alone; anywhere else it answers 404.
  "/stand-in/[page]": r("read", ANYONE),
  // What the proxy rewrites a refused page to (AFK-5740): afk's own page saying why, at the address asked for.
  "/refused/[[...path]]": r("read", ANYONE),
  // Where a hub's door redeems a link code (AFK-1937): what became of it, for whoever signed in.
  "/link": r("read", ANYONE),
  "/c/[client]": r("read", client("client")),
  "/c/[client]/[page]": { need: "byPage", where: client("client") },
  // The client's Teams (AFK-14294), and a team's record, which name their client by its slug.
  "/c/[client]/teams": under(r("read", client("client"))),
  "/c/[client]/teams/[team]": under(r("read", client("client"))),
  "/c/[client]/settings/[[...level]]": r("steer", { at: "settings", param: "client" }),
  // New product for another team's product (AFK-2647): a product is its client's Admin's to make, as POST /api/products says.
  "/c/[client]/products/new": r("admin", client("client")),
  "/clients/[id]": r("read", client()),
  "/p/[product]": r("read", product("product")),
  "/p/[product]/[page]": { need: "byPage", where: product("product") },
  "/p/[product]/settings/[[...level]]": r("steer", { at: "settings", param: "product" }),
  "/p/[product]/todos": r("read", product("product")),
  "/p/[product]/todos/[ref]": r("read", product("product")),
  "/p/[product]/journeys": r("read", product("product")),
  // Teams at a product, which names its client's Teams (AFK-14294).
  "/p/[product]/teams": r("read", product("product")),
  "/p/[product]/journeys/[ref]": r("read", product("product")),
  "/products/[id]": r("read", product()),
  "/sessions/[id]": r("read", session()),
  "/todos/[ref]": r("read", todo("ref")),
  "/todos/[ref]/[section]": r("read", todo("ref")),
  // A landing's own page (AFK-4952), gated as its read is, at the landing's product.
  "/landings/[id]": r("read", { at: "landing", param: "id" }),
  "/docs/[id]": r("read", { at: "doc", param: "id" }),
  "/designs/[id]": r("read", design()),
  "/designs/[id]/boards/[...file]": r("read", design()),
};

/** The pages a Viewer reads at a scope; every other `[page]` is a Member's. */
const VIEWER_PAGES = new Set(["inbox", "backlog", "plan", "roadmap", "releases", "deployments", "activity", "explorations", "docs", "todos", "journeys", "teams"]);

/**
 * The `[page]`s at a client that also open to a person whose roles are only
 * at its products (AFK-14294, the Security standard's *Routes*): its Inbox,
 * which lists them only what *Scopes* lets them read. Teams has pages of its own.
 */
const UNDER_PAGES = new Set(["inbox"]);

/** What a sidebar page needs at its scope (Overview, by its own path, a Viewer's): what the refused page lists by (AFK-5740). */
export function pageNeed(page: string): Need {
  return page === "overview" || VIEWER_PAGES.has(page) ? "read" : "steer";
}

const apiTable = routeTable(API_ROUTES);
const pageTable = routeTable(PAGES);

export type Decision =
  | { ok: true }
  /**
   * Refused. A page's refusal also says what it needed and the scope it was
   * checked at (null where none was found), which the refused page words
   * (AFK-5740); an API route's is the reason alone.
   */
  | { ok: false; reason: string; need?: Need; at?: RoleScope | null }
  /** A page at All clients for a person who holds no role there: their own scope's instead. */
  | { ok: "redirect"; to: string };

export interface Lookups {
  /** A thing's scope, by what its route names; null where it names nothing. */
  scopeOf(kind: Thing, key: string): Promise<RoleScope | null>;
  /** Whether the thing is the person asking's own item as a Guest, read from the store (AFK-14304); absent for anyone who isn't a person. */
  guestOwns?(kind: Thing, key: string): Promise<boolean>;
  /** Whether the person asking holds this team, read from the store (`addressed`, AFK-14291); absent for anyone who isn't a person. */
  holds?(teamId: string): Promise<boolean>;
  /** Where a person who holds no role at All clients lands instead of an All page: their first scope's path. */
  home(sight: Sight): Promise<string | null>;
  /** A product's client, for its Settings' client level. */
  clientOf(productId: string): Promise<string | null>;
}

/** What a request a person makes is: an API route or the git remote (refused unless listed), or a page. */
export function ruleFor(method: string, path: string): { rule: Rule | null; params: Record<string, string | string[]>; api: boolean } {
  const api = path.startsWith("/api/") || path === "/api" || path.startsWith("/git/");
  if (api) {
    const m = apiTable(path);
    const verb = (method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase()) as Method;
    return { rule: m?.value[verb] ?? null, params: m?.params ?? {}, api };
  }
  const m = pageTable(path);
  return { rule: m?.value ?? null, params: m?.params ?? {}, api };
}

/**
 * The route a request is, as the app names it (`/api/products/[id]/todos`,
 * `/p/[product]/[page]`), or null where it is none of them: what route
 * timings key a reading by (AFK-1745), so ten thousand ids read as one route.
 */
export function routePattern(path: string): string | null {
  const api = path.startsWith("/api/") || path === "/api" || path.startsWith("/git/");
  return (api ? apiTable(path) : pageTable(path))?.pattern ?? null;
}

function one(v: string | string[] | undefined): string {
  return Array.isArray(v) ? v.join("/") : (v ?? "");
}

function needOf(rule: Rule, params: Record<string, string | string[]>): Need {
  if (rule.need !== "byPage") return rule.need;
  return VIEWER_PAGES.has(one(params.page)) ? "read" : "steer";
}

/** Whether a rule admits, at a client's scope, a person whose roles are only at its products to read: its own `under`, or a client's `[page]` among `UNDER_PAGES`. */
function admitsUnder(rule: Rule, params: Record<string, string | string[]>, need: Need): boolean {
  if (need !== "read") return false;
  if (rule.under === true) return true;
  return rule.need === "byPage" && UNDER_PAGES.has(one(params.page));
}

/** What one request's gate decides by: who asks, what the route needs, and the lookups. */
type Gate = { sight: Sight; need: Need; rule: Rule; params: Record<string, string | string[]>; lookups: Lookups };

/**
 * Whether the gate lets a request through at a scope: its need met there;
 * else, at a client, a read `under` for a person whose roles are only at its
 * products, or an `addressed` act by the holder of the team the path names
 * (AFK-14294). Each is asked only where the need itself refuses.
 */
async function admitted(g: Gate, scope: RoleScope | null, thing?: Thing, key?: string): Promise<boolean> {
  if (may(g.sight, g.need, scope ?? { kind: "all" })) return true;
  const guest = scope ? await guestDecides(g, scope, thing, key) : null;
  if (guest !== null) return guest;
  if (scope?.kind !== "client") return false;
  if (admitsUnder(g.rule, g.params, g.need) && (await reachesUnder(g.sight, scope.id, g.lookups))) return true;
  return holdsTheTeam(g, scope.id, thing, key);
}

/**
 * Where being a Guest settles the request (AFK-14304): let through to their
 * Inbox or on their own item, as `guestAdmitted` says; refused at a client
 * where they hold Guest and no role under it, even on a team they hold, so
 * `addressed` never admits them; null where the rest of the gate decides.
 */
async function guestDecides(g: Gate, scope: RoleScope, thing: Thing | undefined, key: string | undefined): Promise<boolean | null> {
  if (await guestAdmitted(g, scope, thing, key)) return true;
  if (scope.kind !== "client" || !guestAt(g.sight).includes(scope.id)) return null;
  return (await reachesUnder(g.sight, scope.id, g.lookups)) ? null : false;
}

/** The `[page]`s at a client that open to a Guest there (AFK-14304): their Inbox alone. */
const GUEST_PAGES = new Set(["inbox"]);

/** Whether a rule admits a Guest to the Inbox's page or reads: its own `guest: "inbox"`, or a client's `[page]` among `GUEST_PAGES`. */
function admitsGuestInbox(rule: Rule, params: Record<string, string | string[]>): boolean {
  if (rule.guest === "inbox") return true;
  return rule.need === "byPage" && GUEST_PAGES.has(one(params.page));
}

/**
 * Whether a Guest is let through where every need refuses them (AFK-14304):
 * to the Inbox's page and reads at a client where they hold Guest, or to an
 * act a rule marks `own` on a thing the store says is their own item.
 */
async function guestAdmitted(g: Gate, scope: RoleScope, thing: Thing | undefined, key: string | undefined): Promise<boolean> {
  const clients = guestAt(g.sight);
  if (clients.length === 0) return false;
  if (admitsGuestInbox(g.rule, g.params)) return scope.kind === "client" && clients.includes(scope.id);
  if (g.rule.guest !== "own" || !thing || !key || !g.lookups.guestOwns) return false;
  return g.lookups.guestOwns(thing, key);
}

/** Whether a `body` or `cut` route lets the person reach it: anyone with a role somewhere, or a Guest on the Inbox's reads, cut to their own items. */
function bareAdmits(rule: Rule, params: Record<string, string | string[]>, sight: Sight): boolean {
  return reachesAny(sight) || (admitsGuestInbox(rule, params) && guestAt(sight).length > 0);
}

/** Where under their own scope a page at All clients sends someone: the same page, or from `/` its overview, and for a Guest their Inbox. */
function homeSegment(path: string, sight: Sight): string {
  if (path !== "/") return path;
  return onlyGuest(sight) ? "/inbox" : "";
}

/**
 * Whether an `addressed` rule's team, the one the path names, is the
 * asker's, read from the store by the lookup a person's request alone
 * carries, and whether they still hold a role under its client (AFK-14780),
 * read from this request's sight. A holder whose every role there has gone is
 * refused, as anyone else lacking the need is, whoever the team's row names.
 */
async function holdsTheTeam(g: Gate, clientId: string, thing: Thing | undefined, key: string | undefined): Promise<boolean> {
  if (!g.rule.addressed || thing !== "team") return false;
  if (!key || !g.lookups.holds) return false;
  return (await g.lookups.holds(key)) && heldUnder(g.sight, clientId, g.lookups);
}

/**
 * Whether the person holds a role under a client (AFK-14780): at it or
 * above, or at one of its products. Guest there is `guestDecides`'s, which
 * settles every request from a holder who is only a Guest at the client
 * before this is asked.
 */
async function heldUnder(sight: Sight, clientId: string, lookups: Lookups): Promise<boolean> {
  return seesClient(sight, clientId) || reachesUnder(sight, clientId, lookups);
}

/**
 * Whether the person reaches this client through a role at one of its
 * products alone (AFK-14294): their sight's products, each product's client
 * read through the lookup. Someone who holds a role at the client is
 * decided by `may` before this is asked.
 */
async function reachesUnder(sight: Sight, clientId: string, lookups: Lookups): Promise<boolean> {
  for (const productId of Object.keys(sight.products)) {
    if ((await lookups.clientOf(productId)) === clientId) return true;
  }
  return false;
}

function words(need: Need): string {
  if (need === "adminAll") return "only an Admin at All clients may do this";
  if (need === "admin") return "only an Admin of its scope may do this";
  if (need === "steer") return "only a Member or Admin of its scope may do this, and a Viewer reads";
  return "you hold no role where this is";
}

/** {@link ruleFor}, with a rule's `fixture` in its place where the proxy names Proof session (AFK-13307). */
function ruleAs(method: string, path: string, fixture: boolean): ReturnType<typeof ruleFor> {
  const found = ruleFor(method, path);
  return fixture && found.rule?.fixture ? { ...found, rule: found.rule.fixture } : found;
}

/**
 * Whether a person with this sight may make this request: the proxy's
 * check, beside `whoIs`. An API route with no entry is refused, so a route
 * added without one fails closed (and fails the manifest's test first).
 * `fixture` where the proxy names Proof session for the request, which
 * takes a rule's `fixture` in its place where it has one (AFK-13307).
 */
export async function decide(
  method: string,
  url: URL,
  sight: Sight,
  lookups: Lookups,
  fixture = false,
): Promise<Decision> {
  const path = url.pathname;
  const { rule, params, api } = ruleAs(method, path, fixture);
  if (!rule) return api ? { ok: false, reason: "afk's route manifest names no such route" } : { ok: true };
  const need = needOf(rule, params);
  const refusedAt = (scope: RoleScope | null): Decision => (api ? { ok: false, reason: words(need) } : { ok: false, reason: words(need), need, at: scope });
  const refuse = refusedAt(null);
  // A scope that names nothing passes only for someone who may do this at All
  // clients, so that the route gives its own 404. Anyone else is refused: a
  // key the lookup can't find (an id encoded twice, say) mustn't reach a
  // route that would find it (AFK-1155).
  const at = async (scope: RoleScope | null, thing?: Thing, key?: string): Promise<Decision> => ((await admitted({ sight, need, rule, params, lookups }, scope, thing, key)) ? { ok: true } : refusedAt(scope));
  const w = rule.where;
  switch (w.at) {
    case "anyone":
      return { ok: true };
    case "machine":
      return { ok: false, reason: "this is a machine's route, which no person reaches" };
    case "body":
    case "cut":
      // The route checks the body, or cuts its rows, itself; it needs some role somewhere to be reached. A
      // Guest holds none, and reaches only the Inbox's reads, cut to their own items (AFK-14304).
      return bareAdmits(rule, params, sight) ? { ok: true } : refuse;
    case "all": {
      if (may(sight, need, { kind: "all" })) return { ok: true };
      // A page at All clients for someone who holds no role there goes to their own scope's: for a Guest, its Inbox (AFK-14304).
      if (!api && need !== "adminAll" && !seesAll(sight)) {
        const home = await lookups.home(sight);
        if (home) {
          return { ok: "redirect", to: `${home}${homeSegment(path, sight)}` };
        }
      }
      return refusedAt({ kind: "all" });
    }
    case "query": {
      const named = ["product", "client"].flatMap((kind) =>
        (url.searchParams.get(kind) ?? "")
          .split(",")
          .filter(Boolean)
          .map((id) => ({ kind: kind as "product" | "client", id })),
      );
      if (!named.length) return w.bare === "anyone" ? { ok: true } : at({ kind: "all" });
      for (const n of named) {
        const scope = await lookups.scopeOf(n.kind, n.id);
        // A scope that names nothing would widen to All clients: refused, not widened.
        if (!scope || (await at(scope)).ok !== true) return refuse;
      }
      return { ok: true };
    }
    case "queryScope": {
      const key = url.searchParams.get(w.query) ?? "all";
      const m = /^(client|product):(.+)$/.exec(key);
      if (key === "all" || !m) return at({ kind: "all" });
      const scope = await lookups.scopeOf(m[1] as "client" | "product", m[2]);
      return scope ? at(scope) : refuse;
    }
    case "queryOwner": {
      for (const kind of ["todo", "epic", "session", "product", "client"] as const) {
        const key = url.searchParams.get(kind);
        if (key) {
          const scope = await lookups.scopeOf(kind, key);
          return scope ? at(scope) : refuse;
        }
      }
      return at({ kind: "all" });
    }
    case "byQuery": {
      // A query naming nothing is refused, not passed: there's no path to 404 on.
      const key = url.searchParams.get(w.query) ?? "";
      const scope = key ? await lookups.scopeOf(w.thing, key) : null;
      return scope ? at(scope) : refuse;
    }
    case "settings": {
      const base = await lookups.scopeOf(w.param, one(params[w.param]));
      if (!base || base.kind === "all") return at(base);
      const level = one(params.level);
      if (level === "all") return at({ kind: "all" });
      if (level === "client" && base.kind === "product") {
        const clientId = await lookups.clientOf(base.id);
        return at(clientId ? { kind: "client", id: clientId } : null);
      }
      return at(base);
    }
    case "git": {
      const slug = one(params.path).split("/")[0] ?? "";
      return at(slug ? await lookups.scopeOf("product", slug) : null);
    }
    default:
      return at(await lookups.scopeOf(w.at, one(params[w.param])), w.at, one(params[w.param]));
  }
}
