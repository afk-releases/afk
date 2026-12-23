import type { ConnectionKind, ConnectionTool, Identity } from "../store/connections";
import type { HandPage } from "../domain/artefact-publishes";
export type { ConnectionKind, ConnectionTool, Identity } from "../store/connections";

/**
 * A client's connections (AFK-2649, U2 of AFK-2418's plan; AFK-9810): its
 * products' code hosts, trackers and wikis, and its Vercel teams (AFK-9817),
 * each reached through an adapter, as
 * a delivery target is through its `TargetAdapter` (`delivery/types.ts`).
 * A connection says where afk can reach; what afk may do there is the
 * Working agreement's (AFK-2654).
 *
 * On connecting, and whenever a credential is replaced, the adapter asks the
 * tool who the credential is, and afk names it on every row: an app
 * installation, a service account, a login the host names, or a token it
 * doesn't name (AFK-9786), or a person's Atlassian API token (AFK-9813). The
 * credential stays on afk's server
 * (`credential.ts`) and never reaches a session, so every write a session
 * asks for goes through afk's code.
 */

/** What a product picks a connection for in its own Settings: a Vercel target's `deliver` use comes with the target (AFK-9817). */
export type ProductKind = Exclude<ConnectionKind, "deliver">;

export const CONNECTION_KINDS: readonly ProductKind[] = ["code", "tracker", "wiki"];

export interface ToolInfo {
  kind: ConnectionKind;
  /** How a person names it: "GitHub", "Jira". */
  name: string;
  /** What its place is, as the form's label says it. */
  placeLabel: string;
  /** An example place, as the form's placeholder shows it. */
  placeExample: string;
}

export const TOOLS: Record<ConnectionTool, ToolInfo> = {
  github: { kind: "code", name: "GitHub", placeLabel: "Repos", placeExample: "harbour-foods/payments-api" },
  "github-issues": { kind: "tracker", name: "GitHub Issues", placeLabel: "Repo", placeExample: "harbour-foods/payments-api" },
  jira: { kind: "tracker", name: "Jira", placeLabel: "Site and project", placeExample: "harbour-foods.atlassian.net/PAY" },
  confluence: { kind: "wiki", name: "Confluence", placeLabel: "Site and space", placeExample: "harbour-foods.atlassian.net/PAY" },
  git: {
    kind: "code",
    name: "Git over HTTPS",
    placeLabel: "Repos, by their HTTPS URLs on one host",
    placeExample: "https://github.com/acme/payments-api, https://github.com/acme/ledger",
  },
  vercel: { kind: "deliver", name: "Vercel", placeLabel: "Team", placeExample: "harbour-foods" },
  // An installation of afk's GitHub App (AFK-9812): it lands and imports, and no product picks it for code it reads.
  "github-app": { kind: "code", name: "GitHub", placeLabel: "Owner", placeExample: "harbour-foods" },
};

export function isConnectionTool(tool: unknown): tool is ConnectionTool {
  return typeof tool === "string" && Object.hasOwn(TOOLS, tool);
}

export function isConnectionKind(kind: unknown): kind is ConnectionKind {
  return typeof kind === "string" && (CONNECTION_KINDS as readonly string[]).includes(kind);
}

/** The tools of one kind, in the order a form lists them. */
export function toolsOfKind(kind: ConnectionKind): ConnectionTool[] {
  return (Object.keys(TOOLS) as ConnectionTool[]).filter((t) => TOOLS[t].kind === kind);
}

/** One key a git host shows over SSH, as ssh-keyscan reads it (AFK-9811). */
export interface HostKey {
  type: string;
  fingerprint: string;
  /** The known_hosts line that pins it. */
  line: string;
}

/** What the adapter's identity check found, beside the identity. */
export interface WhoAmI extends Identity {
  /** When the credential lapses, where the tool says (an ISO date-time). */
  lapsesAt?: string | null;
  /** A classic GitHub token, which reaches every organization its login belongs to (AFK-9810). */
  classic?: boolean;
  /** Whether the tracker is public, where the tool can say. */
  public?: boolean;
  /** The keys a deploy key's host shows now, for its Admin to compare and confirm (AFK-9811). */
  hostKeys?: HostKey[];
}

/**
 * What an adapter can do, which it declares rather than assumes. A missing
 * capability is a refusal or a named fallback (`missingCapability`), never
 * a silent one.
 */
export interface ConnectionCapabilities {
  /** Whether the tool says who a credential is, or that it can't. Without it afk can't name whose the key is, so it refuses to connect. */
  identity: boolean;
  /**
   * A tracker's confidential route, as the tool names it (Jira's restricted
   * security level), or null where it has none (GitHub). A finding there
   * goes by stored card instead (AFK-2655).
   */
  confidential: string | null;
  /**
   * Whether a tracker's publicness is read from the tool at each filing
   * (`reads`: GitHub's repo visibility) or taken from the connection's word
   * (`declared`).
   */
  publicTracker: "reads" | "declared" | null;
  /**
   * Whether the credential lapses, so its renewal goes in the expiry
   * register. False for GitHub's reader App, whose installation never does.
   * True where absent.
   */
  lapses?: boolean;
}

/**
 * What one call to an adapter works from: the place it acts on (a use's
 * scope, or the connection's reach where it checks the connection alone),
 * the place the connection reaches, and its credential, read on afk's
 * server (AFK-9810).
 */
export interface ConnectionContext {
  tool: ConnectionTool;
  place: string;
  /** The place the connection reaches (`place.ts`): a read outside it is refused, whatever the credential can read. */
  reach: string;
  credential: Record<string, string>;
  /** The client whose connection it is, where an adapter's reach is bound to one (GitHub's reader App, AFK-2650). */
  clientId?: string;
  /** A loopback fixture an Admin at All clients names, or one marked so: a deploy key's host check passes it (AFK-9811). */
  fixtures?: boolean;
  /** A deploy key's pinned host key, the known_hosts line its Admin confirmed (AFK-9811): a read over SSH holds the host to it (AFK-10066). */
  hostKey?: string | null;
  /** The client's name, for the words that send a person to its Settings. */
  clientName?: string;
}

/** Who is connecting, for an adapter that binds the connection to what they can reach (`ConnectionAdapter.bind`). */
export interface Connecting {
  clientId: string;
  /** The person pressing Connect, or null for a Mac's own person. */
  personId: string | null;
  /** True at a write, which consumes what the bind proved; false at a check, which only reads it. */
  consume: boolean;
  /**
   * True where the person is an Admin at All clients, who alone may name a
   * code host by plain HTTP on this machine, for a fixture (AFK-9786).
   */
  fixtures?: boolean;
  /**
   * True where the credential is the one afk keeps for this connection,
   * read from its store (a Change with no new key). A credential a request
   * carries is never taken as one afk kept.
   */
  held?: boolean;
}

/** How a repo is fetched: what the read-only mirror (AFK-2651) runs `git fetch` against. */
export interface RepoRead {
  url: string;
  /** An `http.extraHeader` the fetch carries, where the URL needs one. */
  header?: string;
  /**
   * Config the fetch runs with, as `key=value` pairs that are never a
   * credential: a Git over HTTPS read's redirects off, and the addresses its
   * host was checked at (AFK-9786).
   */
  config?: string[];
  /**
   * A deploy key's read over SSH (AFK-10066): the key, and the one
   * known_hosts line its host is pinned to, which git gets as mode-600
   * files beside a `core.sshCommand` naming them, never argv, the
   * environment or the URL. `address` is where the host was checked to be.
   */
  ssh?: { privateKey: string; knownHosts: string; type: string; host: string; address: string | null };
}

/** An issue as afk files it. */
export interface IssueDraft {
  title: string;
  body: string;
  /** The tracker's own fields, as the Working agreement names them (issue type, component, label). GitHub reads `labels`, comma-separated. */
  fields?: Record<string, string>;
}

/** An issue afk filed, as the tracker names it. */
export interface IssueRef {
  /** PAY-1482, or a GitHub issue's number. */
  key: string;
  url: string;
}

/** The three states a linked todo follows (AFK-2656). */
export type IssueState = "open" | "done" | "wont_do";

/** One issue of afk's that moved since a look. */
export interface IssueChange {
  key: string;
  state: IssueState;
  /** The tracker's own word for its state. */
  raw: string;
  updatedAt: string;
  /** Why it closed as won't do, where the tracker says more than its state: Jira's "Duplicate of PAY-12", so the filer can re-point the need. */
  reason?: string;
  /** Comments since the look, oldest first. */
  comments: { author: string; body: string; at: string }[];
}

/**
 * One of afk's issues looked up by its key (AFK-2656), for what no list of
 * changes shows: `found` where it stands, under the key it has now, which
 * differs where the tool moved it and the connection still reaches it;
 * `gone` where it was deleted or moved out of the connection's reach.
 */
export type IssueLook = { found: true; key: string; url: string } | { found: false; why: string };

/** A wiki page, as the wiki names it. */
export interface PageRef {
  id: string;
  url: string;
}

/** The code host's port: read a repo. */
export interface CodeHostPort {
  readRepo(ctx: ConnectionContext, repo: string): Promise<RepoRead>;
  /**
   * How big the repo is, in bytes, as the tool says before a fetch, so the
   * mirror (AFK-2651) can stop short of its bound rather than fetch past it.
   * Absent, or null, where the tool can't say: the mirror then measures
   * what it fetched.
   */
  sizeOf?(ctx: ConnectionContext, repo: string): Promise<number | null>;
}

/**
 * What a tracker says of itself, for the Working agreement's draft
 * (AFK-2654): its issue types, each with the fields it requires and, where
 * the tracker has them, the security levels it offers (AFK-12389), and its
 * labels. The team's own words, so whoever reads it treats it as untrusted.
 */
export interface TrackerShape {
  issueTypes: { name: string; required: string[]; securityLevels?: string[] }[];
  labels: string[];
}

/** The tracker's port. */
export interface TrackerPort {
  /** What the tracker says of itself at the place (AFK-2654). Absent where the adapter can't say. */
  describe?(ctx: ConnectionContext): Promise<TrackerShape>;
  file(ctx: ConnectionContext, issue: IssueDraft): Promise<IssueRef>;
  /** Files by the confidential route the capabilities name. Absent where there is none. */
  fileConfidentially?(ctx: ConnectionContext, issue: IssueDraft): Promise<IssueRef>;
  comment(ctx: ConnectionContext, key: string, body: string): Promise<void>;
  /**
   * afk's own issues that moved since `since` (an ISO date-time): those the
   * connection's account filed, and `also`, the keys of afk's issues at the
   * place filed under another account before the product's tracker moved to
   * this one (AFK-12404). With `alone`, only the keys `also` names: the
   * issues a use filed at a place it pointed at before *Change where…*,
   * where the account's other issues may be another product's (AFK-12462).
   */
  changedSince(ctx: ConnectionContext, since: string, also?: readonly string[], alone?: boolean): Promise<IssueChange[]>;
  /** The tracker's word for a state, mapped to the three a linked todo follows. */
  stateOf(raw: string): IssueState;
  /**
   * The key of one of afk's open issues that carries `label`, the team's
   * stop label, or null where none does (AFK-2656). The terms gate asks it
   * before each write, so a pause holds at once. Absent where the tracker
   * can't say, where afk then reads no pause from the tracker. `also` names
   * more of afk's issues, and `alone` asks of those only, as `changedSince`
   * takes them.
   */
  pausedBy?(ctx: ConnectionContext, label: string, also?: readonly string[], alone?: boolean): Promise<string | null>;
  /** Look one of afk's issues up by its key (AFK-2656). Absent where the tracker can't, where afk never reads one as gone. */
  look?(ctx: ConnectionContext, key: string): Promise<IssueLook>;
  /** Close one of afk's issues as done or won't do, in the tracker's own words for each. Absent where the tracker can't. */
  close?(ctx: ConnectionContext, key: string, as: Exclude<IssueState, "open">): Promise<void>;
}

/** The wiki's port: afk's own pages under a parent, and reading a page. */
export interface WikiPort {
  /** Create afk's page under `parent`, or update it where `page` names one afk made. */
  putPage(ctx: ConnectionContext, page: { parent: string; title: string; body: string; id?: string }): Promise<PageRef>;
  readPage(ctx: ConnectionContext, id: string): Promise<{ title: string; body: string }>;
}

/**
 * Publishing an artefact's version as a page (AFK-14487), on the site its
 * connection reaches, at a place the artefact names: a space and the page
 * it goes under. afk deletes nothing there, and a refusal comes back in the
 * tool's own words.
 */
export interface PublishPort {
  /** The page `parent` in `space`, by its title: refused where the space or the page isn't one the key sees, or the page is in another space. */
  parent(ctx: ConnectionContext, space: string, parent: string): Promise<{ title: string }>;
  /** A page by its id, as it stands: its version, and who changed it last and when; null where it is gone. */
  page(ctx: ConnectionContext, id: string): Promise<PublishedPage | null>;
  /** A page someone made by hand that an artefact takes over (AFK-14937), by its id: its title, space, parent, who made it, and its version with who changed it last and when; null where it is gone. */
  handPage(ctx: ConnectionContext, id: string): Promise<HandPage | null>;
  /** A page's body as Confluence's storage format, read under `maxBytes` and refused past it (AFK-14492); null where the page is gone. */
  body(ctx: ConnectionContext, id: string, maxBytes: number): Promise<string | null>;
  /** A new page under `parent`, at version 1. */
  create(ctx: ConnectionContext, page: { space: string; parent: string; title: string; body: string }): Promise<{ id: string; version: number; url: string }>;
  /** The page `id` written at `version`, the one after the version it stands at. */
  update(ctx: ConnectionContext, page: { id: string; space: string; parent: string; title: string; body: string; version: number }): Promise<{ version: number; url: string }>;
  /** A file on the page, made or written again under its name. */
  attach(ctx: ConnectionContext, pageId: string, file: { name: string; bytes: Uint8Array }): Promise<void>;
}

/** A page as publishing reads it before writing it again. */
export interface PublishedPage {
  version: number;
  space: string;
  /** Who made the page's newest version, by the name the tool shows. */
  by: string | null;
  /** When, an ISO time. */
  at: string | null;
  url: string;
}

/** A page a wiki search found (AFK-9816). */
export interface WikiHit {
  id: string;
  title: string;
  /** The space's key. */
  space: string;
  /** A short excerpt, as text. */
  excerpt: string;
  url: string;
  /** When the page last changed, an ISO time, where the wiki says (AFK-10335). */
  changedAt?: string;
  /** What it is: a page, or a blog post where the search asked for them (AFK-10336). */
  type: "page" | "blog post";
}

/**
 * What a wiki search narrows to beside its spaces (AFK-10336), each value
 * checked against its pattern before a call: labels all of which a page
 * carries, an exact title, a day it changed on or after (`YYYY-MM-DD`), a
 * page whose descendants it finds, blog posts beside pages, and the newest
 * first rather than the most relevant.
 */
export interface WikiFilters {
  labels?: string[];
  title?: string;
  since?: string;
  under?: string;
  blogPosts?: boolean;
  newestFirst?: boolean;
}

/** One page whole, as text, with the pages under it (AFK-9816). */
export interface WikiPage {
  id: string;
  title: string;
  space: string;
  text: string;
  url: string;
  /** The page's version number (AFK-10335). */
  version: number;
  /** When that version was made, an ISO time, where the wiki says. */
  changedAt?: string;
  /** The titles of the pages above it, the root first. */
  ancestors: string[];
  /** Its labels, as its readers see them under it: never one person's own. */
  labels: string[];
  children: { id: string; title: string }[];
  /** True where it has more children than are listed. */
  moreChildren: boolean;
  /** The files attached to it, at most 100 (AFK-10338). */
  attachments: WikiAttachment[];
  /** True where it has more attachments than are listed. */
  moreAttachments: boolean;
}

/** A file attached to a wiki page (AFK-10338), as the wiki describes it. */
export interface WikiAttachment {
  id: string;
  name: string;
  mediaType: string;
  /** Its size in bytes, as the wiki states it; null where it states none. */
  size: number | null;
}

/** An attachment with the page it hangs on and that page's space, read before any of its bytes. */
export interface WikiAttachmentFile extends WikiAttachment {
  page: { id: string; title: string };
  space: string;
}

/**
 * Reading a wiki for every session of the client (AFK-9816): the context's
 * place is the site, and each call names the spaces the client's `read` use
 * holds it to. A page in another space comes back as `outside`, with nothing
 * of its text.
 */
export interface WikiReadPort {
  /** A search held to `spaces`, for `query` where one is given, narrowed by `filters`. */
  search(ctx: ConnectionContext, spaces: string[], query: string | null, limit: number, filters?: WikiFilters): Promise<WikiHit[]>;
  /** One page's (or blog post's) title and space, with nothing of its text: what a search `under` it reads first (AFK-10336). */
  pageSpace(ctx: ConnectionContext, id: string): Promise<{ id: string; title: string; space: string } | null>;
  page(ctx: ConnectionContext, which: { id: string } | { space: string; title: string }, spaces: string[]): Promise<WikiPage | { outside: string; title: string } | null>;
  /**
   * An attachment's metadata, named by its id or by its page's id and its
   * name (AFK-10338). Its page's space is read first: a file on a page in
   * another space comes back as `outside`, naming the page, and nothing
   * more of it is read. Null where the key sees no such file.
   */
  attachment(ctx: ConnectionContext, which: { id: string } | { page: string; name: string }, spaces: string[]): Promise<WikiAttachmentFile | { outside: string; page: string; name: string } | null>;
  /** The file's bytes, refused past `maxBytes` without holding more of them. */
  download(ctx: ConnectionContext, file: WikiAttachmentFile, maxBytes: number): Promise<Uint8Array>;
}

/**
 * One tool's adapter. It answers who a credential is, and carries the port
 * of its connection's kind.
 */
export interface ConnectionAdapter {
  tool: ConnectionTool;
  capabilities: ConnectionCapabilities;
  /** Asks the tool who the credential is. Throws where the tool refuses it or can't be reached. */
  whoAmI(ctx: ConnectionContext): Promise<WhoAmI>;
  /**
   * Where the credential a person gives is not a key but proof of what they
   * reach (GitHub's install, AFK-2650): checks it against the place, and
   * hands back the credential afk keeps in its place. Throws a
   * `ConnectionRefused` naming what it refused.
   */
  bind?(ctx: ConnectionContext, who: Connecting): Promise<Record<string, string>>;
  code?: CodeHostPort;
  tracker?: TrackerPort;
  wiki?: WikiPort;
  /** Reading the wiki for the client's sessions (AFK-9816). */
  wikiRead?: WikiReadPort;
  /** Publishing a managed product's artefacts (AFK-14487). */
  publish?: PublishPort;
}

/** A refusal a connection's check or call gives, which a route answers with 409 and a form shows on the row. */
export class ConnectionRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectionRefused";
  }
}

/**
 * A host check's refusal where the host's name found no address (AFK-10701):
 * the name's own fault or its resolver's, never what afk was asked to send.
 * Every reader of a `ConnectionRefused` still reads it as one; a caller
 * that holds work while a host is out of reach tells it from a host refused
 * for its address.
 */
export class HostUnresolved extends ConnectionRefused {
  constructor(message: string) {
    super(message);
    this.name = "HostUnresolved";
  }
}

/**
 * The refusal for a confidential filing where the tracker's place offers
 * afk no confidential route, though the tool has one: a Jira project with
 * no security level afk may set (Jira Free has none). AFK-2655 sends the
 * finding by stored card on it.
 */
export class NoConfidentialRoute extends ConnectionRefused {
  constructor(message: string) {
    super(message);
    this.name = "NoConfidentialRoute";
  }
}

/**
 * A call whose outcome afk can't know (AFK-2655): the tool didn't answer in
 * time, so a write it was asked for may still have been made. A caller
 * undoes nothing on it and says it may have happened. Still a refusal to a
 * connection's check, which only reads.
 */
export class OutcomeUnknown extends ConnectionRefused {
  constructor(message: string) {
    super(message);
    this.name = "OutcomeUnknown";
  }
}

/** A tool's answer that wasn't the one asked for, with its HTTP status, so a caller can tell a refusal (4xx) from a failure whose outcome it can't know (5xx). */
export class ToolAnswered extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ToolAnswered";
  }
}

/**
 * Whether an error from a write is a definite no, so nothing was written:
 * a refusal afk's adapter made before the call (`ConnectionRefused`), or the
 * tool's 4xx. A timeout, a broken connection, a 5xx or anything else may
 * have written, so it is never undone.
 */
export function definiteRefusal(e: unknown): boolean {
  if (e instanceof OutcomeUnknown) return false;
  if (e instanceof ToolAnswered) return e.status >= 400 && e.status < 500;
  return e instanceof ConnectionRefused;
}

/** The refusal for a capability an adapter doesn't declare, naming it, so nothing falls back silently. */
export function missingCapability(tool: ConnectionTool, what: string): ConnectionRefused {
  return new ConnectionRefused(`${TOOLS[tool].name} can't ${what}, so afk didn't.`);
}
