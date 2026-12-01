import { standInsAllowed } from "../afk-tools/types";
import { testAdapter } from "./test-adapter";
import { githubCode, githubIssues, githubReaderHere } from "./github";
import { githubAppAdapter } from "./github-app";
import { jiraAdapter } from "./jira";
import { confluenceAdapter } from "./confluence";
import { gitHttps, readGitPlace } from "./git-https";
import { readVercelToken, vercelAdapter, vercelTokenOf } from "./vercel";
import { readReach, reachOf, refuseOutside, refuseOutsideReach, wholeScope, connectionLabel } from "./place";
import type { ClientConnectionRow } from "../store/connections";
import type { HostKey } from "../git-hosts";
import { isDeployKey } from "./deploy-key";
import {
  ConnectionRefused,
  isConnectionKind,
  isConnectionTool,
  missingCapability,
  TOOLS,
  type ConnectionAdapter,
  type ConnectionContext,
  type ConnectionKind,
  type ConnectionTool,
  type Connecting,
  type Identity,
  type TrackerPort,
  type CodeHostPort,
  type WikiPort,
} from "./types";

/**
 * Which adapter plays each tool, and the identity check every connection
 * passes (AFK-2649).
 */

/**
 * The real adapters, by tool: GitHub's on the reader App (AFK-2650),
 * Jira's and Confluence's as a site's service account (AFK-2652), and Git
 * over HTTPS with a token (AFK-9786). Each registers here.
 */
const ADAPTERS: Record<ConnectionTool, ConnectionAdapter> = {
  github: githubCode,
  "github-issues": githubIssues,
  jira: jiraAdapter,
  confluence: confluenceAdapter,
  git: gitHttps,
  vercel: vercelAdapter,
  "github-app": githubAppAdapter,
};

/**
 * Whether a tool's own adapter plays it here: GitHub's where afk has its
 * reader App, or no stand-in may play it; Jira's and Confluence's wherever
 * no stand-in may, since each connection brings its own key and the suite
 * and the integration tier connect them with the test adapter's. Git over
 * HTTPS plays itself everywhere: a fixture is a repo served on this
 * machine, which only an Admin at All clients names.
 */
function ownHere(tool: ConnectionTool, standIns: boolean): boolean {
  // Vercel's own adapter plays it everywhere: its calls go to the tier's stand-in where Vercel is stubbed (`vercelCall`).
  // afk's GitHub App's own adapter plays it everywhere: an installation is claimed, never connected with a stand-in's key (AFK-9812).
  if (tool === "git" || tool === "vercel" || tool === "github-app") return true;
  return tool === "github" || tool === "github-issues" ? githubReaderHere(standIns) : !standIns;
}

/**
 * The adapter for a tool: its own where one is built and plays it here,
 * else the test adapter where stand-ins are allowed (the suite and the
 * integration tier), else none.
 */
export function adapterFor(tool: ConnectionTool): ConnectionAdapter | null {
  const standIns = standInsAllowed();
  if (ownHere(tool, standIns)) return ADAPTERS[tool];
  return standIns ? testAdapter(tool) : null;
}

/** Whether a GitHub row connects by installing afk's reader App rather than with a key (AFK-2650). */
export function githubInstalls(): boolean {
  return adapterFor("github") === githubCode;
}

/** The adapter for a tool, or the refusal that says afk can't reach it yet. */
export function requireAdapter(tool: ConnectionTool): ConnectionAdapter {
  const adapter = adapterFor(tool);
  if (!adapter) throw new ConnectionRefused(`afk can't connect to ${TOOLS[tool].name} yet.`);
  return adapter;
}

/** A connection's port, or the refusal naming what the tool can't do. */
export function codeHostOf(adapter: ConnectionAdapter): CodeHostPort {
  if (!adapter.code) throw missingCapability(adapter.tool, "read a repo");
  return adapter.code;
}

export function trackerOf(adapter: ConnectionAdapter): TrackerPort {
  if (!adapter.tracker) throw missingCapability(adapter.tool, "keep issues");
  return adapter.tracker;
}

export function wikiOf(adapter: ConnectionAdapter): WikiPort {
  if (!adapter.wiki) throw missingCapability(adapter.tool, "keep pages");
  return adapter.wiki;
}

/** Files by the tracker's confidential route, or refuses where it has none (AFK-2655 sends a stored card instead). */
export function confidentialFiler(adapter: ConnectionAdapter): NonNullable<TrackerPort["fileConfidentially"]> {
  const tracker = trackerOf(adapter);
  if (!adapter.capabilities.confidential || !tracker.fileConfidentially) throw missingCapability(adapter.tool, "file an issue only some people see");
  return tracker.fileConfidentially.bind(tracker);
}

/** What a person asks to connect: one row of *Where it lives*, or Settings › Connections. */
export interface ConnectionInput {
  kind: ConnectionKind;
  tool: ConnectionTool;
  place: string;
  /** Whether the tracker is public, as the person says it. A tool that reads it says instead. */
  public: boolean;
  /** The pasted credential: its text, or a JSON object's fields. */
  credential: Record<string, string>;
  /** When the credential lapses, as the person says it (an ISO date), where the tool doesn't. */
  lapsesAt: string | null;
}

const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const ATLASSIAN = /^([a-z0-9][a-z0-9-]{0,62})\.atlassian\.net\/([A-Za-z][A-Za-z0-9_~-]{0,254})$/;

/**
 * A place, tidied, or the refusal saying what it should be. GitHub's code
 * place may name several repos of one owner, since the reader App binds
 * by installation and scopes its tokens to the repos named (AFK-2650). Git
 * over HTTPS names repo URLs on one host, and plain HTTP to this machine
 * only where `fixtures` says an Admin at All clients names it (AFK-9786).
 */
export function readPlace(tool: ConnectionTool, place: string, fixtures = false): string {
  const raw = place.trim();
  if (!raw) throw new ConnectionRefused(`Say where it is: ${TOOLS[tool].placeLabel.toLowerCase()}, such as ${TOOLS[tool].placeExample}.`);
  if (tool === "git") return readGitPlace(raw, fixtures);
  if (tool === "github") {
    const repos = [...new Set(raw.split(/[\s,]+/).filter(Boolean))];
    const bad = repos.find((r) => !REPO.test(r));
    if (bad) throw new ConnectionRefused(`${bad} is not a repo: name each as owner/repo, such as ${TOOLS[tool].placeExample}.`);
    const owners = new Set(repos.map((r) => r.split("/")[0].toLowerCase()));
    if (owners.size > 1) throw new ConnectionRefused("Name repos of one owner only: a code connection reaches one installation.");
    return repos.join(", ");
  }
  if (tool === "github-issues") {
    if (!REPO.test(raw)) throw new ConnectionRefused(`${raw} is not a repo: name it as owner/repo, such as ${TOOLS[tool].placeExample}.`);
    return raw;
  }
  const m = ATLASSIAN.exec(raw.replace(/^https?:\/\//, "").replace(/\/+$/, ""));
  if (!m) throw new ConnectionRefused(`${raw} is not a site and ${tool === "jira" ? "project" : "space"}: name it as ${TOOLS[tool].placeExample}.`);
  return `${m[1]}.atlassian.net/${m[2]}`;
}

/** What a check found: whose the credential is, and what the tool said beside it. */
export interface CheckFound {
  place: string;
  identity: Identity;
  /** When the credential lapses: the tool's word, else the person's, else null where neither says. */
  lapsesAt: string | null;
  /** True where the lapse is a date the person typed, kept as midnight UTC of that date (AFK-10616). */
  lapseTyped?: boolean;
  /** Whether the tracker is public: the tool's word where it reads it, else the person's. */
  public: boolean;
  /** Whether the credential lapses at all, so its renewal goes in the expiry register. */
  lapses: boolean;
  /** A classic GitHub token, which reaches every organization its login belongs to (AFK-9810). */
  classic?: boolean;
  /**
   * Where the adapter binds (GitHub, AFK-2650): the credential afk keeps,
   * and the installation it is bound to. Only a write's check, which
   * consumed what the bind proved, sets it; never sent to a browser.
   */
  bound?: { credential: Record<string, string>; installationId: number | null };
  /** True where the adapter binds and this check only read the binding, so a write must check again. */
  bindOwed: boolean;
  /** The keys a deploy key's host shows now (AFK-9811). */
  hostKeys?: HostKey[];
}

/** What a page may be sent of a check: never the bound credential. */
export function checkView(found: CheckFound, tool?: ConnectionTool) {
  return {
    place: found.place,
    identity: found.identity,
    lapsesAt: shownLapse(found),
    public: found.public,
    // A Vercel token's check names the team afk holds it to (AFK-9817).
    identityLine: tool === "vercel" ? `${identityLine(found.identity)} · team ${found.place}` : identityLine(found.identity),
    ...(found.classic && found.identity.kind === "user" ? { classicLine: classicLine(found.identity.name, found.place) } : {}),
    ...(found.hostKeys ? { hostKeys: found.hostKeys.map((k) => ({ type: k.type, fingerprint: k.fingerprint, line: k.line })) } : {}),
  };
}

/** The classic token's line (AFK-9810's words): afk holds it to the owner its connection names. */
export function classicLine(login: string, reach: string): string {
  const owner = reach.replace(/^https:\/\/github\.com\//i, "").split("/")[0];
  return `A classic token reaches every organization ${login} belongs to. afk uses it only on ${owner}, and a session reading through it reaches only ${owner}'s repos.`;
}

/**
 * The identity check (AFK-2649): asks the tool who the credential is, and
 * refuses a tool afk has no adapter for and an adapter that can't say. A
 * person's credential is named as theirs and never refused: a login Git
 * over HTTPS reads (AFK-9786), and a person's Atlassian API token
 * (AFK-9813). Stores nothing, so New product runs it on each row before
 * anything is made, and every write runs it again.
 */
export async function checkConnection(input: ConnectionInput, connecting?: Connecting): Promise<CheckFound> {
  if (!isConnectionKind(input.kind) || !isConnectionTool(input.tool)) throw new ConnectionRefused("Choose a tool.");
  if (TOOLS[input.tool].kind !== input.kind) throw new ConnectionRefused(`${TOOLS[input.tool].name} is not a ${input.kind === "code" ? "code host" : input.kind}.`);
  const place = readPlace(input.tool, input.place, connecting?.fixtures === true);
  const reach = reachOf(input.tool, place);
  // The place and the fence (AFK-9810): every repo inside the one reach, and none another client's product names.
  if (connecting?.clientId) await refuseOutside({ tool: input.tool, reach, clientId: connecting.clientId }, place);
  else refuseOutsideReach(input.tool, reach, place);
  return checkAt(input, place, reach, connecting);
}

/**
 * What a client's connection is asked before it is written (AFK-9810): its
 * reach, as the person typed it, and whose the credential is there. A
 * GitHub token's check also says whether it is classic.
 */
export interface ReachInput {
  tool: ConnectionTool;
  reach: string;
  credential: Record<string, string>;
  lapsesAt: string | null;
  /** A deploy key's host key, as the line its Admin confirmed in the dialog (AFK-9811): held to a fresh scan before it is pinned. */
  hostKey?: string | null;
}

/** The identity check of a client's connection, at its reach: stores nothing. `place` on what it found is the reach, tidied. */
export async function checkClientConnection(input: ReachInput, connecting?: Connecting): Promise<CheckFound> {
  if (!isConnectionTool(input.tool) || input.tool === "github-issues") throw new ConnectionRefused("Choose a system and how afk signs in.");
  if (input.tool === "vercel") return checkVercelToken(input);
  const reach = readReach(input.tool, input.reach, connecting?.fixtures === true);
  return checkAt({ kind: TOOLS[input.tool].kind, tool: input.tool, place: reach, public: false, credential: input.credential, lapsesAt: input.lapsesAt }, reach, reach, connecting);
}

/**
 * A person's Vercel token (AFK-9817): whose it is, named and never refused
 * as a person's, and the team afk holds it to, which the reach names where
 * the token reaches several. The key afk keeps is the token alone, as a
 * delivery secret's was (AFK-7112), and a delivery reads the team's id
 * again through it, holding every call to that team (`delivery/vercel.ts`).
 */
async function checkVercelToken(input: ReachInput): Promise<CheckFound> {
  const token = vercelTokenOf(input.credential);
  if (!token) throw new ConnectionRefused("Paste the token.");
  const read = await readVercelToken(token, input.reach.trim() || null);
  return {
    place: read.teamSlug,
    identity: { kind: "vercel", name: read.login },
    ...(read.lapsesAt ? { lapsesAt: read.lapsesAt } : readLapse(input.lapsesAt)),
    public: false,
    lapses: true,
    bound: { credential: { token }, installationId: null },
    bindOwed: false,
  };
}

/** The tool a use of a connection plays: afk's reader App keeps issues as GitHub Issues, and reads code as GitHub. */
export function toolForUse(tool: ConnectionTool, kind: ConnectionKind): ConnectionTool {
  if (tool === "github" && kind === "tracker") return "github-issues";
  if (tool === "github-issues" && kind === "code") return "github";
  return tool;
}

/** What a product asks of a connection: what for, where inside its reach, and whether a tracker is public. */
export interface UseInput {
  kind: ConnectionKind;
  place: string;
  public: boolean;
}

/**
 * A use's check (AFK-9810): its scope tidied, inside the connection's reach
 * and outside the fence, then read with the credential afk keeps, as the
 * tool says: each repo, the project, the space. Stores nothing, and the
 * connection's identity stands as it is.
 */
export async function checkUse(conn: ClientConnectionRow, credential: Record<string, string>, use: UseInput, fixtures = false): Promise<{ tool: ConnectionTool; place: string; public: boolean }> {
  if (!isConnectionKind(use.kind)) throw new ConnectionRefused("Choose what it is for.");
  const tool = toolForUse(conn.tool, use.kind);
  if (TOOLS[tool].kind !== use.kind) throw new ConnectionRefused(`${connectionLabel(conn.tool, conn.reach)} can't be a ${use.kind === "code" ? "code host" : use.kind}.`);
  const place = readPlace(tool, wholeScope(conn.tool, conn.reach, use.place), fixtures);
  await refuseOutside({ tool, reach: conn.reach, clientId: conn.clientId }, place);
  const adapter = requireAdapter(tool);
  // A deploy key's read holds its host to the pinned key, and only a fixture's may be this machine (AFK-10066).
  const ctx: ConnectionContext = { tool, place, reach: conn.reach, credential, clientId: conn.clientId, hostKey: conn.hostKey, fixtures: conn.fixture };
  let who;
  try {
    who = await adapter.whoAmI(ctx);
  } catch (e) {
    if (e instanceof ConnectionRefused) throw e;
    throw new ConnectionRefused(`${TOOLS[tool].name} didn't answer for ${place}: ${(e as Error).message}`);
  }
  const isPublic = adapter.capabilities.publicTracker === "reads" && who.public !== undefined ? who.public : use.kind === "tracker" && (who.public ?? use.public);
  return { tool, place, public: isPublic };
}

/** The identity check proper, at `place` inside `reach`. */
async function checkAt(input: ConnectionInput, place: string, reach: string, connecting?: Connecting): Promise<CheckFound> {
  const adapter = requireAdapter(input.tool);
  if (!adapter.bind && Object.values(input.credential).every((v) => !v.trim())) {
    throw new ConnectionRefused(input.tool !== "git" ? "Paste the key afk connects with." : isDeployKey(reach) ? "Paste the deploy key's private key." : "Paste the token.");
  }
  const name = TOOLS[input.tool].name;
  if (!adapter.capabilities.identity) {
    throw new ConnectionRefused(`${name} can't say who a key belongs to, so afk can't name whose it is.`);
  }
  let ctx: ConnectionContext = { tool: input.tool, place, reach, credential: input.credential, clientId: connecting?.clientId, fixtures: connecting?.fixtures === true };
  if (adapter.bind) {
    // A binding adapter checks what the person reaches before anything asks
    // the tool who afk is, and a write consumes the binding only once the
    // tool has answered, so a refusal there leaves it to try again.
    if (!connecting) throw new Error(`${name}'s check names who is connecting`);
    ctx = { ...ctx, credential: await adapter.bind(ctx, { ...connecting, consume: false }) };
  }
  let who;
  try {
    who = await adapter.whoAmI(ctx);
  } catch (e) {
    if (e instanceof ConnectionRefused) throw e;
    throw new ConnectionRefused(`${name} didn't say who this key belongs to: ${(e as Error).message}`);
  }
  let bound: CheckFound["bound"];
  if (adapter.bind && connecting?.consume) {
    const credential = await adapter.bind({ ...ctx, credential: input.credential }, connecting);
    bound = { credential, installationId: Number(credential.installationId) || null };
  }
  const { lapsesAt, lapseTyped } = who.lapsesAt ? { lapsesAt: who.lapsesAt, lapseTyped: false } : readLapse(input.lapsesAt);
  const isPublic = adapter.capabilities.publicTracker === "reads" && who.public !== undefined ? who.public : input.kind === "tracker" && (who.public ?? input.public);
  return {
    place,
    identity: { kind: who.kind, name: who.name },
    lapsesAt,
    ...(lapseTyped ? { lapseTyped } : {}),
    public: isPublic,
    // A deploy key never lapses on its own (AFK-9811).
    lapses: adapter.capabilities.lapses !== false && who.kind !== "key",
    ...(who.classic ? { classic: true } : {}),
    ...(who.hostKeys ? { hostKeys: who.hostKeys } : {}),
    bound,
    bindOwed: !!adapter.bind && !bound,
  };
}

const DATE_ALONE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A lapse as a person gave it, as an ISO date-time, or the refusal. A date
 * alone, as the dialog's date field sends, is kept as midnight UTC of that
 * date and marked typed, so a page reads it as that date wherever its
 * reader is (AFK-10616); a date-time is an instant like a provider's.
 */
function readLapse(lapsesAt: string | null): { lapsesAt: string | null; lapseTyped: boolean } {
  if (!lapsesAt?.trim()) return { lapsesAt: null, lapseTyped: false };
  const t = Date.parse(lapsesAt);
  if (Number.isNaN(t)) throw new ConnectionRefused(`${lapsesAt} is not a date.`);
  return { lapsesAt: new Date(t).toISOString(), lapseTyped: DATE_ALONE.test(lapsesAt.trim()) };
}

/**
 * A lapse as a page is sent it (AFK-10616): a typed date as the date alone,
 * `2027-03-12`, which `lapseWords` reads as that calendar date in every
 * zone, and a provider's instant as it is, read where its reader is. Check
 * again sends a typed lapse back the same way, so it stays typed.
 */
export function shownLapse(c: { lapsesAt: string | null; lapseTyped?: boolean }): string | null {
  return c.lapsesAt && c.lapseTyped ? c.lapsesAt.slice(0, 10) : c.lapsesAt;
}

/**
 * How a connection's identity reads on a row: "afk-payments, a service
 * account", "laurence79, a GitHub user", "Sam Okafor, an Atlassian user"
 * (AFK-9813), or "A token gitlab.acme.dev doesn't name", whose name is the
 * host (AFK-9786). On Vercel (AFK-9817) afk's integration reads
 * "afk-harbour-vercel, an integration" and a person's token "laurence79, a
 * Vercel user": one kind for each issuer, so the line reads from the kind
 * alone. A kind this release doesn't know reads as its name alone.
 */
export function identityLine(identity: Identity): string {
  switch (identity.kind) {
    case "app":
      return `${identity.name}, an app installation`;
    case "integration":
      return `${identity.name}, an integration`;
    case "vercel":
      return `${identity.name}, a Vercel user`;
    case "service":
      return `${identity.name}, a service account`;
    case "user":
      return `${identity.name}, a GitHub user`;
    case "atlassian":
      return `${identity.name}, an Atlassian user`;
    case "unnamed":
      return `A token ${identity.name} doesn't name`;
    case "key":
      return `A deploy key for ${identity.name}`;
    default:
      return identity.name;
  }
}
