import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "./child-output";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { listAllDeliveryTargets } from "./store/bound/deliveries";
import { listProducts } from "./store/bound/products";
import { listAllConnections } from "./store/bound/connections";
import type { ProductRepo } from "./domain/products";
import { hostOf, type HostRoute } from "./git-hosts";
import { serverFaultOf } from "./push-fault";
import { gitIncludeEnv } from "./git-remote";
import { afkOwnReady, afkOwnSecret, holdsAfkOwn, writeAfkOwn } from "./openbao";
import { parseRepoUrl, SECRETS_DIR } from "./repo-path";
import { log } from "./log";
import { nudge } from "./live";
import { outsideRequest } from "./request-note";
import { outsideCount } from "./store/connection";
import { API, appJwt } from "./github-app-jwt";
import { githubStubbed, stubApp, stubFetch, stubGitConfig, stubStandIn } from "./github-stub";

/**
 * The git of record (AFK-649, part P15 of AFK-634's plan; ADR 0057).
 *
 * afk's own remote (ADR 0056) is where work happens; the git of record is the
 * durable copy clients see and can take over. It sits behind a host adapter,
 * and GitHub is the one host today: a mirror only afk's App writes. afk's
 * identity there is a GitHub App: Contents (write), Metadata (read) and,
 * for Reading CI's tokens (AFK-1006), Actions (read); never Administration. Branch protection lets only the App update main, so every
 * landing reaches GitHub through {@link pushMain}: the workspace checkout's
 * branch to the same branch on GitHub, fast-forward only — never a force
 * push. Every repo lands direct (AFK-742): no pull requests, no reviews.
 *
 * Each installation of the App is a connection one client holds
 * (AFK-9812, `connections/app-routes.ts`), and a repo lands as the App only
 * where a land use on its client's connection names it. This module is the
 * adapter alone: it reads the installations, mints their tokens and runs
 * git with them, for the {@link LandReach} its caller resolved through the
 * use. The App reads repos on {@link gitOfRecordOwners}: each owner a
 * product's repo lives under, or a client's connection holds. The App is
 * public (a private App installs only on its owner's account), so an
 * installation anywhere else is listed for Settings alone (AFK-8605).
 *
 * The App is made from {@link appManifest} through Settings › All clients ›
 * *Apps and integrations*, in a person's own browser, and installed on each
 * owner from there or from a client's Connections.
 *
 * The App's private key is one of afk's own secrets: on the real board in
 * OpenBao at {@link GITHUB_APP_REF} (AFK-643), elsewhere at
 * {@link GITHUB_APP_PATH}. afk's server reads it; nothing hands it to a
 * session, and nothing here prints it. Installation tokens live for an hour
 * and are scoped to the one repo they act on.
 */

/**
 * The owners afk's App acts on: the GitHub owners of its active products'
 * repos, read from the store (AFK-1051; a fixed list since AFK-630 before
 * that), and each owner a client's connection to the App holds (AFK-9812),
 * so a client that claimed an owner can import its first repo there. afk
 * acts on an owner because a product of its own lives there, or a client
 * holds it.
 */
export async function gitOfRecordOwners(): Promise<string[]> {
  const owners = new Map<string, string>();
  const add = (owner: string | undefined) => {
    if (owner && !owners.has(owner.toLowerCase())) owners.set(owner.toLowerCase(), owner);
  };
  for (const product of await listProducts()) {
    if (product.status !== "active") continue;
    for (const repo of product.repos) add(githubRepoOf(repo.remoteUrl)?.owner);
  }
  for (const c of await listAllConnections()) if (c.tool === "github-app") add(c.reach);
  return [...owners.values()].sort((a, b) => a.localeCompare(b));
}

export const GITHUB_APP_PATH = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "github-app.json");

/** Where the real board keeps the App (AFK-643): one field, `json`, the file's contents. */
export const GITHUB_APP_REF = "openbao:afk/app/github";

export { API, appJwt };

/**
 * Where the App reaches GitHub's REST API: GitHub's own, but for a tier
 * whose stand-in world names the GitHub stand-in (`standIn` in
 * `github-stub.json`, AFK-10418), where the App's installations, tokens and
 * pull requests go, as its git does ({@link gitAsApp}).
 */
export function githubApi(): string {
  const standIn = stubStandIn();
  return standIn ? `${standIn}/api/v3` : API;
}

/**
 * What the manifest conversion hands back, as afk keeps it. The client
 * secret trades a person's authorisation code for their token in GitHub's
 * checked flow (AFK-9812): an App made before afk kept it has none, and its
 * installations are given to a client at All clients instead.
 */
export interface GitHubAppSecret {
  appId: number;
  slug: string;
  name: string;
  htmlUrl: string;
  clientId: string | null;
  clientSecret?: string | null;
  owner: string | null;
  pem: string;
  createdAt: string;
}

/** The App without its key or client secret, for anything a browser or a session sees. */
export type GitHubAppPublic = Omit<GitHubAppSecret, "pem" | "clientSecret">;

/**
 * The App, or null where afk has none. On the real board it is read from
 * afk's own secrets in memory, and throws while OpenBao has not given them
 * up yet: a sealed store is not "no App", which would send landings down the
 * other route.
 */
export function readApp(file = GITHUB_APP_PATH): GitHubAppSecret | null {
  // A copy demos the App against a stand-in for GitHub (AFK-9812, `github-stub.ts`).
  if (file === GITHUB_APP_PATH && githubStubbed()) return stubApp();
  if (file === GITHUB_APP_PATH && holdsAfkOwn()) {
    const held = afkOwnSecret(GITHUB_APP_REF);
    if (!held?.json) return null;
    const parsed = JSON.parse(held.json) as GitHubAppSecret;
    return parsed.appId && parsed.pem ? parsed : null;
  }
  if (!existsSync(/*turbopackIgnore: true*/ file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(/*turbopackIgnore: true*/ file, "utf8")) as GitHubAppSecret;
    return parsed.appId && parsed.pem ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * `readApp`, once afk's own secrets are loaded: what every server path calls,
 * so the seconds after a boot read as a short wait, not as "no App" or a
 * throw (AFK-643).
 */
export async function readAppReady(): Promise<GitHubAppSecret | null> {
  if (holdsAfkOwn()) await afkOwnReady();
  return readApp();
}

/** Written whole and renamed into place, at mode 600 in a directory of 700, or into OpenBao on the real board. */
export async function writeApp(app: GitHubAppSecret, file = GITHUB_APP_PATH): Promise<void> {
  if (file === GITHUB_APP_PATH && holdsAfkOwn()) {
    await writeAfkOwn("app/github", { json: JSON.stringify(app) });
    return;
  }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(app, null, 2), { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
}

export function publicApp(app: GitHubAppSecret): GitHubAppPublic {
  const { pem: _pem, clientSecret: _secret, ...rest } = app;
  return rest;
}

/** Whether a client's Admin can claim an installation through GitHub's checked flow: only an App that kept its client secret (AFK-9812). */
export function checksInstalls(app: Pick<GitHubAppSecret, "clientId" | "clientSecret"> | null): boolean {
  return !!app?.clientId && !!app.clientSecret;
}

/** Where GitHub sends the browser back after a person installs afk's App, or authorises it where it is installed already (AFK-9812). */
export const APP_CALLBACK_PATH = "/api/connections/github-app/callback";

/**
 * The manifest afk hands GitHub to create its App (the user's own act). It
 * carries no `hook_attributes`: the App has no webhook, and GitHub refuses a
 * hook URL it can't reach from the public Internet, which afk's is not.
 * `request_oauth_on_install` has GitHub ask the installing person to
 * authorise afk and send the browser to the callback with a code, so a
 * client's Admin claims an installation through the checked flow
 * (AFK-9812), as the reader App's binding does.
 */
export function appManifest(origin: string, name = "afk-laurence79") {
  const base = origin.replace(/\/+$/, "");
  return {
    name,
    url: "https://github.com/afk-releases/afk",
    description: "afk's identity on the git of record: it pushes main for afk's sessions.",
    redirect_url: `${base}/api/git-of-record/github/created`,
    setup_url: `${base}/settings#apps-and-integrations`,
    callback_urls: [`${base}${APP_CALLBACK_PATH}`],
    request_oauth_on_install: true,
    setup_on_update: true,
    public: true,
    // Actions (read) is Reading CI's (AFK-1006): a token put in at a cell's
    // gateway for GET on a product's own repos' runs, never handed to a session.
    default_permissions: { contents: "write", metadata: "read", actions: "read" },
    default_events: [],
  };
}

// The manifest's `state`, checked when GitHub sends the browser back. On
// globalThis so a dev reload between the two keeps it.
const g = globalThis as unknown as {
  __afkManifestStates?: Map<string, number>;
  /** The installations as last read; `stale` once a write has changed what a reading would find, until the next reading lands (AFK-12686). */
  __afkGitHubCoverage?: { at: number; installs: Installation[]; elsewhere?: InstalledElsewhere[]; stale?: boolean } | null;
  /** The last reading that failed, kept beside the reading before it (AFK-5336). */
  __afkGitHubCoverageError?: { at: number; message: string } | null;
  /** The reading in flight, which every caller for the same owners shares, and the generation it started under. */
  __afkGitHubReading?: { gen: number; owners: string; promise: Promise<Installation[]> } | null;
  __afkGitHubGen?: number;
  __afkGitHubTokens?: Map<string, { token: string; expires: number }>;
  /** The App's owner as GitHub last answered it (AFK-11839), kept beside the App it was read for. */
  __afkAppOwner?: { appId: number; at: number; owner: string } | null;
};
const manifestStates = (g.__afkManifestStates ??= new Map());

export function newManifestState(now = Date.now()): string {
  for (const [s, at] of manifestStates) if (now - at > 3_600_000) manifestStates.delete(s);
  const state = randomBytes(16).toString("hex");
  manifestStates.set(state, now);
  return state;
}

export function takeManifestState(state: string | null): boolean {
  if (!state || !manifestStates.has(state)) return false;
  manifestStates.delete(state);
  return true;
}

export type Fetch = typeof fetch;

async function gh<T>(
  doFetch: Fetch,
  method: string,
  url: string,
  auth: string | null,
  body?: unknown,
  signal?: AbortSignal,
): Promise<{ status: number; data: T }> {
  // A tier's stand-in for GitHub answers where the caller asked GitHub itself (AFK-9812).
  // One that names the GitHub stand-in sends the App there instead (AFK-10418).
  const standIn = stubStandIn();
  if (doFetch === fetch && githubStubbed() && !standIn) doFetch = stubFetch;
  const unreached = (e: unknown) => new AppCallFailed(`${method} ${url.split("?")[0]}: GitHub wasn't reached: ${(e as Error).cause instanceof Error ? ((e as Error).cause as Error).message : (e as Error).message}`, null, "");
  const res = await doFetch(url.startsWith("http") ? url : `${githubApi()}${url}`, {
    method,
    ...(signal ? { signal } : {}),
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "afk",
      ...(auth ? { authorization: auth } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }).catch((e) => {
    throw unreached(e);
  });
  const text = await res.text().catch((e) => {
    throw unreached(e);
  });
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data: data as T };
}

/**
 * A call afk made as its GitHub App itself (AFK-10980): minting an
 * installation's token, or listing the installations and what each reaches.
 * `status` is GitHub's answer, null where none came (the connection lost, or
 * the call's deadline passed), and `said` GitHub's own words, which are data.
 */
export class AppCallFailed extends Error {
  /** What {@link isAppCallFailed} reads, since the installations reading's promise, on globalThis, hands one bundle's copy to another's callers (Verification standard 2.15). */
  readonly appCall = true;
  constructor(
    message: string,
    readonly status: number | null,
    readonly said: string,
  ) {
    super(message);
  }
}

/** An {@link AppCallFailed} from any bundle's copy of this module, read by the field it carries rather than by instanceof. */
export function isAppCallFailed(e: unknown): e is AppCallFailed {
  return e instanceof Error && (e as Partial<AppCallFailed>).appCall === true;
}

function ghError(what: string, r: { status: number; data: unknown }): AppCallFailed {
  const message = (r.data as { message?: string } | null)?.message ?? JSON.stringify(r.data);
  return new AppCallFailed(`${what}: GitHub said ${r.status} ${message}`, r.status, String(message));
}

/** Trade the manifest flow's one-time code for the App and its key. */
export async function convertManifest(code: string, doFetch: Fetch = fetch): Promise<GitHubAppSecret> {
  const r = await gh<{
    id: number;
    slug: string;
    name: string;
    html_url: string;
    client_id?: string;
    client_secret?: string;
    owner?: { login?: string };
    pem: string;
  }>(doFetch, "POST", `/app-manifests/${encodeURIComponent(code)}/conversions`, null);
  if (r.status !== 201 || !r.data?.pem) throw ghError("Creating afk's App from its manifest failed", r);
  return {
    appId: r.data.id,
    slug: r.data.slug,
    name: r.data.name,
    htmlUrl: r.data.html_url,
    clientId: r.data.client_id ?? null,
    clientSecret: r.data.client_secret ?? null,
    owner: r.data.owner?.login ?? null,
    pem: r.data.pem,
    createdAt: new Date().toISOString(),
  };
}

/** One installation of the App, with the repos it reaches. */
export interface Installation {
  id: number;
  owner: string;
  /** "all" reaches every repo the owner has; otherwise `repos` names them. */
  selection: "all" | "selected";
  repos: string[];
  /** What the installation was granted, as GitHub lists it (`contents: "write"`, …). */
  permissions?: Record<string, string>;
}

/**
 * An installation of the App on an owner no product names (AFK-8605): only
 * what GitHub's listing of installations gives, since afk mints no token on
 * an owner it acts on nothing under. Settings shows it; nothing acts on it.
 */
export interface InstalledElsewhere {
  id: number;
  owner: string;
  selection: "all" | "selected";
}

function allowedOwner(owners: string[], owner: string): string | null {
  return owners.find((o) => o.toLowerCase() === owner.toLowerCase()) ?? null;
}

async function installationToken(
  app: GitHubAppSecret,
  installationId: number,
  doFetch: Fetch,
  repo?: string,
  fresh = false,
  signal?: AbortSignal,
  permissions?: Record<string, string>,
): Promise<string> {
  const tokens = (g.__afkGitHubTokens ??= new Map());
  const key = `${app.appId}/${installationId}/${repo ?? "*"}${permissions ? `/${JSON.stringify(permissions)}` : ""}`;
  const cached = tokens.get(key);
  if (!fresh && cached && cached.expires - Date.now() > 5 * 60_000) return cached.token;
  const r = await gh<{ token: string; expires_at: string }>(
    doFetch,
    "POST",
    `/app/installations/${installationId}/access_tokens`,
    `Bearer ${appJwt(app)}`,
    repo || permissions ? { ...(repo ? { repositories: [repo] } : {}), ...(permissions ? { permissions } : {}) } : undefined,
    signal,
  );
  if (r.status !== 201) throw ghError("Minting the App's installation token failed", r);
  tokens.set(key, { token: r.data.token, expires: Date.parse(r.data.expires_at) });
  return r.data.token;
}

/**
 * A token that reads only these repos' GitHub Actions (AFK-1006's Reading
 * CI): `actions: read` and nothing else, on the named repos of one
 * installation, living an hour. GitHub refuses it (422) where the App was
 * never granted Actions (read), which its owner accepts in GitHub.
 */
export async function actionsReadToken(
  installationId: number,
  repos: string[],
  opts: { app?: GitHubAppSecret | null; doFetch?: Fetch } = {},
): Promise<{ token: string; expiresAt: string }> {
  const app = opts.app === undefined ? await readAppReady() : opts.app;
  if (!app) throw new Error("afk has no GitHub App yet (Settings › All clients › Apps and integrations)");
  const r = await gh<{ token: string; expires_at: string }>(
    opts.doFetch ?? fetch,
    "POST",
    `/app/installations/${installationId}/access_tokens`,
    `Bearer ${appJwt(app)}`,
    { repositories: repos, permissions: { actions: "read" } },
  );
  if (r.status !== 201) throw ghError("Minting a token that reads Actions failed", r);
  return { token: r.data.token, expiresAt: r.data.expires_at };
}

/**
 * The account that owns the App now, as GitHub answers `GET /app` signed as
 * the App (AFK-11839): the record's `owner` is the account the App was made
 * under, which a transfer leaves behind. Kept for {@link READING_HOLD_MS};
 * throws where GitHub gives no owner within {@link READING_DEADLINE_MS}.
 */
export async function appOwnerNow(app: GitHubAppSecret, doFetch: Fetch = fetch): Promise<string> {
  const kept = keptOwner(app);
  if (kept) return kept;
  const r = await gh<{ owner?: { login?: string } }>(doFetch, "GET", "/app", `Bearer ${appJwt(app)}`, undefined, AbortSignal.timeout(READING_DEADLINE_MS));
  const owner = r.status === 200 ? r.data?.owner?.login : undefined;
  if (!owner) throw ghError("Reading the App's owner failed", r);
  g.__afkAppOwner = { appId: app.appId, at: Date.now(), owner };
  return owner;
}

/** The owner {@link appOwnerNow} last read for this App, while it is fresh. */
function keptOwner(app: GitHubAppSecret): string | null {
  const kept = g.__afkAppOwner;
  if (kept?.appId !== app.appId) return null;
  return Date.now() - kept.at < READING_HOLD_MS ? kept.owner : null;
}

/** How long a reading's GitHub calls may take together, so a look that waits on one still answers inside the door's 15 s (AFK-5336). */
export const READING_DEADLINE_MS = 10_000;

/** How long a reading of the installations holds before a caller that acts on it asks GitHub again. */
export const READING_HOLD_MS = 5 * 60_000;

/**
 * Every installation of the App on an owner afk acts on, with the repos each
 * reaches. Cached for five minutes: installing the App on another owner, or
 * on more repos, shows within that. Every caller for the same owners shares
 * one reading in flight (AFK-5336), a fresh one included, so a tab's `focus`
 * and `visibilitychange` ask GitHub once, and the reading's calls all end by
 * {@link READING_DEADLINE_MS}, so a hung GitHub holds nobody past it.
 */
export async function installations(
  opts: { app?: GitHubAppSecret | null; doFetch?: Fetch; fresh?: boolean; owners?: string[] } = {},
): Promise<Installation[]> {
  const app = opts.app === undefined ? await readAppReady() : opts.app;
  if (!app) return [];
  const cache = g.__afkGitHubCoverage;
  if (!opts.fresh && cache && !lapsed(cache)) return cache.installs;
  const gen = g.__afkGitHubGen ?? 0;
  const owners = opts.owners?.join("\n") ?? "";
  const inFlight = g.__afkGitHubReading;
  if (inFlight && inFlight.gen === gen && inFlight.owners === owners) return inFlight.promise;
  const promise = readInstallations(app, opts.doFetch ?? fetch, opts.owners, gen).finally(() => {
    if (g.__afkGitHubReading?.promise === promise) g.__afkGitHubReading = null;
  });
  g.__afkGitHubReading = { gen, owners, promise };
  return promise;
}

async function readInstallations(app: GitHubAppSecret, doFetch: Fetch, ownersGiven: string[] | undefined, gen: number): Promise<Installation[]> {
  const signal = AbortSignal.timeout(READING_DEADLINE_MS);
  try {
    // Every page, until GitHub answers a short one (AFK-8984): the reading's deadline bounds the walk.
    type Listed = { id: number; account: { login: string }; repository_selection: "all" | "selected"; permissions?: Record<string, string> };
    const listed: Listed[] = [];
    for (let page = 1; ; page++) {
      const r = await gh<Listed[]>(doFetch, "GET", `/app/installations?per_page=100&page=${page}`, `Bearer ${appJwt(app)}`, undefined, signal);
      if (r.status !== 200) throw ghError("Listing the App's installations failed", r);
      listed.push(...r.data);
      if (r.data.length < 100) break;
    }
    const owners = ownersGiven ?? (await gitOfRecordOwners());
    const out: Installation[] = [];
    const elsewhere: InstalledElsewhere[] = [];
    for (const inst of listed) {
      const owner = allowedOwner(owners, inst.account.login);
      if (!owner) {
        elsewhere.push({ id: inst.id, owner: inst.account.login, selection: inst.repository_selection });
        continue;
      }
      const token = await installationToken(app, inst.id, doFetch, undefined, false, signal);
      const repos: string[] = [];
      for (let page = 1; ; page++) {
        const rr = await gh<{ repositories: { name: string }[] }>(
          doFetch,
          "GET",
          `/installation/repositories?per_page=100&page=${page}`,
          `token ${token}`,
          undefined,
          signal,
        );
        if (rr.status !== 200) throw ghError(`Listing what the App reaches on ${owner} failed`, rr);
        repos.push(...rr.data.repositories.map((x) => x.name));
        if (rr.data.repositories.length < 100) break;
      }
      out.push({ id: inst.id, owner, selection: inst.repository_selection, repos, permissions: inst.permissions ?? {} });
    }
    // A reading that began before forgetInstallations or rereadInstallations writes nothing after it.
    if ((g.__afkGitHubGen ?? 0) === gen) {
      const before = g.__afkGitHubCoverage;
      g.__afkGitHubCoverage = { at: Date.now(), installs: out, elsewhere };
      // What a client's Connections list under each installation is read from this (AFK-9812), in no table: a changed reading tells the pages, and the memo.
      if (!before || JSON.stringify([before.installs, before.elsewhere]) !== JSON.stringify([out, elsewhere])) nudge();
      g.__afkGitHubCoverageError = null;
    }
    return out;
  } catch (e) {
    const message = signal.aborted
      ? `GitHub didn't answer within ${READING_DEADLINE_MS / 1000} s listing the App's installations`
      : (e as Error).message;
    if ((g.__afkGitHubGen ?? 0) === gen) g.__afkGitHubCoverageError = { at: Date.now(), message };
    throw signal.aborted ? new AppCallFailed(message, null, "") : e;
  }
}

/** Forget the cached installations, and any reading in flight, so the next look waits on GitHub again: where a test starts from. A write that changes what a reading finds calls {@link rereadInstallations}. */
export function forgetInstallations(): void {
  g.__afkGitHubGen = (g.__afkGitHubGen ?? 0) + 1;
  g.__afkGitHubCoverage = null;
  g.__afkGitHubCoverageError = null;
  g.__afkGitHubReading = null;
}

/**
 * After a write that changes what a reading finds (a give, a claim, the
 * App's creation: AFK-12686): a reading begun before it writes nothing
 * after it, the held reading stays for a look but is stale, so a caller
 * that acts on it reads GitHub again, and a fresh reading starts off the
 * caller. `none` holds an empty reading in its place, for a new App, which
 * has no installation yet and none of an older App's.
 */
export function rereadInstallations(opts: { app?: GitHubAppSecret | null; doFetch?: Fetch; owners?: string[]; none?: boolean } = {}): void {
  g.__afkGitHubGen = (g.__afkGitHubGen ?? 0) + 1;
  g.__afkGitHubCoverageError = null;
  g.__afkGitHubReading = null;
  const held = opts.none ? { at: Date.now(), installs: [], elsewhere: [] } : g.__afkGitHubCoverage;
  g.__afkGitHubCoverage = held ? { ...held, stale: true } : null;
  refreshInstallations({ app: opts.app, doFetch: opts.doFetch, owners: opts.owners });
}

/** Whether a held reading wants reading again: past {@link READING_HOLD_MS}, or stale since a write (AFK-12686). */
function lapsed(cache: { at: number; stale?: boolean }): boolean {
  return cache.stale === true || Date.now() - cache.at >= READING_HOLD_MS;
}

/** The installations the server's held reading lists, of any age, or none where it holds no reading. */
export function installationsHeld(): Installation[] {
  return g.__afkGitHubCoverage?.installs ?? [];
}

/** When the server last read the installations, or null where it holds no reading. */
export function installationsReadAt(): number | null {
  return g.__afkGitHubCoverage?.at ?? null;
}

/** The installations on owners no product names, as the reading the server holds lists them. */
export function installationsElsewhere(): InstalledElsewhere[] {
  return g.__afkGitHubCoverage?.elsewhere ?? [];
}

/** What a look shows of the installations: the reading, when it was taken, the last refusal since, and whether a reading is in flight. */
export interface KeptInstallations {
  installs: Installation[];
  /** Installations on owners no product names, for Settings alone. */
  elsewhere: InstalledElsewhere[];
  /** When the reading was taken, or null where the server holds none. */
  at: number | null;
  /** Why the last reading after it failed, or null. */
  error: string | null;
  refreshing: boolean;
}

function kept(): KeptInstallations {
  const cache = g.__afkGitHubCoverage;
  const err = g.__afkGitHubCoverageError;
  return {
    installs: cache?.installs ?? [],
    elsewhere: cache?.elsewhere ?? [],
    at: cache?.at ?? null,
    error: err && (!cache || err.at >= cache.at) ? err.message : null,
    refreshing: !!g.__afkGitHubReading,
  };
}

/**
 * Start a fresh reading off the caller, sharing one in flight, outside the
 * caller's request and count, which never wait on it. A failure is logged
 * and kept beside the reading before it, which stays.
 */
export function refreshInstallations(opts: { app?: GitHubAppSecret | null; doFetch?: Fetch; owners?: string[] } = {}): void {
  outsideRequest(() =>
    outsideCount(() => void installations({ ...opts, fresh: true }).catch((e: Error) => log.warn("git-of-record", `the App's installations weren't read again: ${e.message}`))),
  );
}

/**
 * The installations for a look a person waits on (AFK-5336): the reading
 * this server holds, of any age, with a fresh one started off the look
 * where it is past {@link READING_HOLD_MS}, stale, or `refresh` asks; it waits on
 * GitHub only where the server holds no reading yet. Only looks take a
 * reading of any age: callers that act on it, the lander and a clone among
 * them, keep {@link installations}' five-minute hold.
 */
export async function keptInstallations(
  opts: { app?: GitHubAppSecret | null; doFetch?: Fetch; owners?: string[]; refresh?: boolean } = {},
): Promise<KeptInstallations> {
  const app = opts.app === undefined ? await readAppReady() : opts.app;
  if (!app) return { installs: [], elsewhere: [], at: null, error: null, refreshing: false };
  const cache = g.__afkGitHubCoverage;
  if (!cache) {
    const installs = await installations({ app, doFetch: opts.doFetch, owners: opts.owners });
    return { ...kept(), installs };
  }
  if (opts.refresh || lapsed(cache)) refreshInstallations({ app, doFetch: opts.doFetch, owners: opts.owners });
  return kept();
}

/**
 * The installations as this server last read them, for a look that must not
 * wait on GitHub (a client's Connections, AFK-9812): empty where it holds no
 * reading, with a fresh one started off the look where it holds none, a
 * stale one or one past {@link READING_HOLD_MS}.
 */
export async function heldInstallations(): Promise<Installation[]> {
  const app = await readAppReady().catch(() => null);
  if (!app) return [];
  const cache = g.__afkGitHubCoverage;
  if (!cache || lapsed(cache)) refreshInstallations({ app });
  return cache?.installs ?? [];
}

/** A GitHub repo by its remote URL, or null for any other host. */
export function githubRepoOf(remoteUrl: string | null): { owner: string; repo: string } | null {
  if (!remoteUrl) return null;
  const { host, owner, name } = parseRepoUrl(remoteUrl);
  return host.toLowerCase() === "github.com" ? { owner, repo: name } : null;
}

/** The installation that reaches this repo, among `installs`, or null. */
export function reachOf(
  remoteUrl: string | null,
  installs: Installation[],
): { owner: string; repo: string; installationId: number } | null {
  const gr = githubRepoOf(remoteUrl);
  if (!gr) return null;
  const inst = installs.find((i) => i.owner.toLowerCase() === gr.owner.toLowerCase());
  if (!inst) return null;
  if (!inst.repos.some((r) => r.toLowerCase() === gr.repo.toLowerCase())) return null;
  return { owner: inst.owner, repo: gr.repo, installationId: inst.id };
}

/**
 * How a repo reaches its git of record:
 * - `app-main`: the App pushes main (direct to main, pushed), through the
 *   client's installation whose land use names the repo (AFK-9812);
 * - `host`: afk pushes main to another host through the client's git
 *   connection whose land use names the repo (AFK-2635, AFK-9811,
 *   `git-hosts.ts`);
 * - `own`: as before, with the repo's own remote — no App and no
 *   connection, an owner afk doesn't act on, a repo that holds its push for
 *   a human, or one no land use names yet.
 *
 * A repo moves onto the App only when a land use names it: *Land through
 * it* on the client's connection, or the rulesets script's opt-in, one
 * product at a time once its own Ops policy says it lands that way. The
 * rulesets script's `--only … --apply` writes the use before it locks main,
 * so a product's briefings and its rulesets move together (settled with
 * AFK-630, 10 Oct 2026). Installing the App on an owner moves nothing.
 */
export type RecordRoute = "app-main" | "host" | "own";

/**
 * The settings key that held the opted-in repos, a JSON list of
 * `owner/repo`, before each installation became a client's connection
 * (AFK-9812). The move reads it once into land uses, and nothing writes it
 * since; the first boot at a build after the move's deletes it (AFK-10557).
 */
export const OPT_IN_SETTING = "git_of_record_repos";

/**
 * The opted-in repos from the setting's value, lower-cased; junk reads as
 * none. An absent setting is `null`, which opted in every repo the App
 * reaches: how afk ran before the list existed.
 */
export function parseOptIn(value: string | null): Set<string> | null {
  if (value === null) return null;
  try {
    const list = JSON.parse(value);
    return new Set(Array.isArray(list) ? list.filter((x) => typeof x === "string").map((x) => x.toLowerCase()) : []);
  } catch {
    return new Set();
  }
}

/**
 * One land use of a client's installation (AFK-9812), as a route reads it:
 * the installation, its owner, and the repos the use names under it, by
 * name, lower-cased.
 */
export interface AppLand {
  installationId: number;
  owner: string;
  repos: string[];
}

/** The land use that names this repo, among `lands`, or null. */
export function appLandOf<L extends AppLand>(remoteUrl: string | null, lands: L[]): L | null {
  const gr = githubRepoOf(remoteUrl);
  if (!gr) return null;
  return lands.find((l) => l.owner.toLowerCase() === gr.owner.toLowerCase() && l.repos.includes(gr.repo.toLowerCase())) ?? null;
}

/** One repo as an installation reaches it: what every git call as the App acts on. */
export interface LandReach {
  owner: string;
  repo: string;
  installationId: number;
}

/** The reach of a land use on a repo, where the installation it names reaches the repo among `installs`, else null. */
export function landReachOf(remoteUrl: string | null, lands: AppLand[], installs: Installation[]): LandReach | null {
  const land = appLandOf(remoteUrl, lands);
  const gr = githubRepoOf(remoteUrl);
  if (!land || !gr) return null;
  const inst = installs.find((i) => i.id === land.installationId);
  if (!inst || !inst.repos.some((r) => r.toLowerCase() === gr.repo.toLowerCase())) return null;
  return { owner: inst.owner, repo: gr.repo, installationId: inst.id };
}

/**
 * The App first, where a land use of the product's client names the repo
 * and its installation reaches it; then a git connection's land use; otherwise
 * the repo's own remote. A repo that holds its push stays held on either.
 */
export function recordRoute(
  repo: Pick<ProductRepo, "remoteUrl" | "autoPush">,
  installs: Installation[],
  lands: AppLand[],
  hosts: Pick<HostRoute, "host" | "repos">[] = [],
): RecordRoute {
  if (landReachOf(repo.remoteUrl, lands, installs)) return repo.autoPush ? "app-main" : "own";
  if (hostOf(repo.remoteUrl, hosts)) return repo.autoPush ? "host" : "own";
  return "own";
}

/**
 * The installations as they stand, without waiting long on GitHub: a
 * briefing asks for this, and a slow or failing GitHub must not hold a
 * session's start. Empty when there is no App or GitHub didn't answer.
 */
export async function installationsForBriefing(timeoutMs = 3000): Promise<Installation[]> {
  if (!(await readAppReady())) return [];
  const timeout = new Promise<Installation[]>((resolve) => setTimeout(() => resolve(g.__afkGitHubCoverage?.installs ?? []), timeoutMs));
  return Promise.race([installations().catch(() => g.__afkGitHubCoverage?.installs ?? []), timeout]);
}

const exec = promisify(execFile);

/**
 * Git with the installation token in a file of afk's own, never its argv or
 * its environment (AFK-859): the header goes in a mode-600 git config under
 * {@link SECRETS_DIR}, which the environment includes by path, as a
 * session's token is (`cli-secret-files.ts`), and the file goes once the call
 * ends. `ps -E` in any session would otherwise print a token that can push
 * `main`. The header goes only to github.com, and no credential helper is
 * asked. The file is made, written and removed through `node:fs/promises`:
 * on a hub {@link SECRETS_DIR} is on the replicas' shared volume, where a new
 * leader's first calls wait seconds (AFK-14248).
 */
export async function gitAsApp(args: string[], cwd: string, token: string): Promise<{ stdout: string; stderr: string }> {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  const dir = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "git-as-app");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(/*turbopackIgnore: true*/ dir, `${randomBytes(8).toString("hex")}.gitconfig`);
  // A tier's stand-in for GitHub takes the App's git in GitHub's place (AFK-9812), the GitHub stand-in where its world names one (AFK-10418).
  const standIn = stubStandIn();
  const stub = standIn ? `[url "${standIn}/"]\n\tinsteadOf = https://github.com/\n[http "${standIn}/"]\n\textraHeader = Authorization: Basic ${basic}\n` : githubStubbed() ? stubGitConfig(args) : "";
  await writeFile(file, `[http "https://github.com/"]\n\textraHeader = Authorization: Basic ${basic}\n${stub}`, { mode: 0o600 });
  await chmod(file, 0o600);
  try {
    return await exec("git", ["-c", "credential.helper=", ...args], {
      cwd,
      timeout: 300_000,
      maxBuffer: CHILD_OUTPUT_BYTES,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        ...gitIncludeEnv(file, process.env),
      },
    }).catch(rethrowNamed);
  } finally {
    await rm(file, { force: true });
  }
}

/**
 * The pauses before each fresh token where GitHub's git refuses the App's
 * (AFK-3044). GitHub has minted installation tokens its REST API honours and
 * its git endpoint answers "Repository not found" for, on repos the App
 * reaches, for as long as the token lives; a token minted after it may be
 * good. Two retries, then the refusal stands. Tests set it to nothing.
 */
export const refusedTokenRetry = { delaysMs: [3_000, 10_000] };

/** Whether git failed because GitHub wouldn't show the App the repo, rather than refusing what was pushed. */
export function refusedRepo(e: unknown): boolean {
  const err = e as { stderr?: string; message?: string } | null;
  return /Repository not found/i.test(`${err?.stderr ?? ""}\n${err?.message ?? ""}`);
}

/**
 * git as the App on one repo, with `token` first. Where GitHub answers
 * "Repository not found", the cached token is dropped and a fresh one minted
 * after each pause in {@link refusedTokenRetry}, and kept in `held` for the
 * next call; the last refusal is thrown, its stderr saying how many fresh
 * tokens were refused too.
 */
export async function gitWithFreshTokens(
  reach: { app: GitHubAppSecret; installationId: number; repo: string; permissions?: Record<string, string> },
  held: { token: string },
  doFetch: Fetch,
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string }> {
  for (let i = 0; ; i++) {
    try {
      return await gitAsApp(args, cwd, held.token);
    } catch (e) {
      const wait = refusedTokenRetry.delaysMs[i];
      if (!refusedRepo(e)) throw e;
      if (wait === undefined) {
        if (i > 0) {
          const err = e as { stderr?: string };
          err.stderr = `${err.stderr ?? ""}\n(GitHub refused ${i} fresh token${i === 1 ? "" : "s"} after it too)`;
        }
        throw e;
      }
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      held.token = await installationToken(reach.app, reach.installationId, doFetch, reach.repo, true, undefined, reach.permissions);
    }
  }
}

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, timeout: 60_000 });
  return stdout.trim();
}

function httpsUrl(owner: string, repo: string): string {
  return `https://github.com/${owner}/${repo}.git`;
}

/** What a stderr says, with anything token-shaped taken out. */
function scrub(text: string): string {
  return text.replace(/(gh[sopu]_|x-access-token:)[A-Za-z0-9_]+/g, "$1[token]").trim();
}

/** One repo as the App reaches it: its token, and git run with it that retries a refused token (AFK-3044). */
interface AppReach {
  app: GitHubAppSecret;
  owner: string;
  repo: string;
  token: string;
  git(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }>;
}

function appReach(app: GitHubAppSecret, reach: { owner: string; repo: string; installationId: number }, token: string, doFetch: Fetch, permissions?: Record<string, string>): AppReach {
  const held = { token };
  return {
    app,
    owner: reach.owner,
    repo: reach.repo,
    token,
    git: (args, cwd) => gitWithFreshTokens({ app, installationId: reach.installationId, repo: reach.repo, permissions }, held, doFetch, args, cwd),
  };
}

/** The words where afk has no App (the words table of AFK-9812). */
export const NO_APP = "afk has no GitHub App yet: an Admin at All clients creates it in Settings › Apps and integrations";

/**
 * The App's git on one repo, at the reach its caller resolved through the
 * land use (`connections/app-routes.ts`, AFK-9812): a token minted for that
 * installation and that repo alone.
 */
async function reachOrThrow(reach: LandReach, doFetch: Fetch, fresh = false): Promise<AppReach> {
  const app = await readAppReady();
  if (!app) throw new Error(NO_APP);
  return appReach(app, reach, await installationToken(app, reach.installationId, doFetch, reach.repo, fresh), doFetch);
}

/**
 * Clone a GitHub repo into `into` as the App, where an installation reaches
 * it (AFK-2672): how a hub, whose git holds no login, imports a private
 * repo. The token goes as {@link gitAsApp}'s header, retried fresh where
 * GitHub's git refuses it (AFK-3044), so the clone's argv,
 * environment and `.git/config` never hold it, and `origin` is set to the
 * URL as given afterwards. False where there is no App, or none of its
 * installations reaches the repo, for the caller's plain clone to try.
 */
export async function cloneAsApp(
  remoteUrl: string,
  into: string,
  opts: { app?: GitHubAppSecret | null; doFetch?: Fetch; owners?: string[]; installationIds: number[] },
): Promise<boolean> {
  if (!githubRepoOf(remoteUrl)) return false;
  const app = opts.app === undefined ? await readAppReady() : opts.app;
  if (!app) return false;
  const doFetch = opts.doFetch ?? fetch;
  // Only the installations the importing product's client holds (AFK-9812).
  const held = (installs: Installation[]) => installs.filter((i) => opts.installationIds.includes(i.id));
  const look = (fresh: boolean) => installations({ app, doFetch, fresh, owners: opts.owners }).then(held, () => []);
  // The repo's row is written before its clone, so its owner may be one afk
  // acts on only from now: a cached list from before never looked there.
  const reach = reachOf(remoteUrl, await look(false)) ?? reachOf(remoteUrl, await look(true));
  if (!reach) return false;
  const asApp = appReach(app, reach, await installationToken(app, reach.installationId, doFetch, reach.repo), doFetch);
  try {
    await asApp.git(["clone", "--quiet", httpsUrl(reach.owner, reach.repo), into], path.dirname(into));
    await git(["remote", "set-url", "origin", remoteUrl.trim()], into);
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new Error(`Cloning ${reach.owner}/${reach.repo} as afk's App ${app.slug} failed: ${scrub(String(err.stderr || err.message))}`);
  }
  return true;
}

/**
 * What a GitHub repo's failed plain clone says in place of git's own error
 * (AFK-2672): the App to install and the owner to install it on. Null for
 * any other host.
 */
export async function appCloneRefusal(remoteUrl: string, opts: { app?: GitHubAppSecret | null; clientName: string }): Promise<string | null> {
  const gr = githubRepoOf(remoteUrl);
  if (!gr) return null;
  const app = opts.app === undefined ? await readAppReady().catch(() => null) : opts.app;
  const repo = `${gr.owner}/${gr.repo}`;
  if (!app) {
    return `afk could not clone ${repo} without a credential, and has no GitHub App to clone it with: an Admin at All clients makes one in Settings › Apps and integrations. Then ${opts.clientName}'s Settings › Connections installs it on ${gr.owner} with access to ${gr.repo}, and you add the repo again`;
  }
  return `afk could not clone ${repo} without a credential, and its GitHub App ${app.slug} doesn't reach it: install ${app.slug} on ${gr.owner} (${app.htmlUrl}/installations/new) with access to ${gr.repo} from ${opts.clientName}'s Settings › Connections, then add the repo again`;
}

/**
 * The App's token for one repo's git of record, and the owner and name it
 * reaches it by, for a reader that runs git itself: the delivery gate's read
 * of the record's main (`delivery/reviewed-main.ts`, AFK-1495). `fresh`
 * mints a new token in place of the cached one, for a reader whose git
 * GitHub refused (AFK-3048).
 */
export async function recordToken(reach: LandReach, doFetch: Fetch = fetch, fresh = false): Promise<{ owner: string; repo: string; token: string }> {
  const { owner, repo: name, token } = await reachOrThrow(reach, doFetch, fresh);
  return { owner, repo: name, token };
}

/**
 * What a token of the pull-request mode may do as the App (AFK-10418): push
 * the landing's branch, and open, read and merge its pull request, its
 * checks and its statuses, on the one repo it is minted for, whatever more
 * the installation grants (the Security lead's answer on AFK-10418).
 */
export const PULL_TOKEN_PERMISSIONS: Record<string, string> = { contents: "write", pull_requests: "write", checks: "read", statuses: "read", metadata: "read" };

/** How long the pull-request mode waits on GitHub minting its token, as long as it waits on any of its REST calls. */
const PULL_MINT_DEADLINE_MS = 60_000;

/** The App's reach on one repo for the pull-request mode: a token minted with {@link PULL_TOKEN_PERMISSIONS} alone, for that repo alone. */
async function pullReach(reach: LandReach, doFetch: Fetch, fresh = false): Promise<AppReach> {
  const app = await readAppReady();
  if (!app) throw new Error(NO_APP);
  // Bounded as each REST call of the mode is, so a mint GitHub never answers is GitHub's fault rather than a landing that waits for good (AFK-10980).
  const token = await installationToken(app, reach.installationId, doFetch, reach.repo, fresh, AbortSignal.timeout(PULL_MINT_DEADLINE_MS), PULL_TOKEN_PERMISSIONS);
  return appReach(app, reach, token, doFetch, PULL_TOKEN_PERMISSIONS);
}

/** The pull-request mode's token as the App on one repo (AFK-10418): read on afk's server for each call, never handed to a session. */
export async function pullToken(reach: LandReach, doFetch: Fetch = fetch): Promise<string> {
  return (await pullReach(reach, doFetch)).token;
}

/**
 * git as the App on one repo for the pull-request mode, at the reach its
 * caller resolved through the land use, retrying a token GitHub's git
 * refuses as every git call as the App does (AFK-3044): the push of a
 * landing's branch and the fetch of a pull request's head (AFK-10418).
 */
export async function gitThroughReach(reach: LandReach, args: string[], cwd: string, doFetch: Fetch = fetch): Promise<{ stdout: string; stderr: string }> {
  return (await pullReach(reach, doFetch)).git(args, cwd);
}

/** What a stderr or GitHub's words say, with anything token-shaped taken out. */
export const scrubAppToken = (text: string): string => scrub(text);

export interface PushMainResult {
  repo: string;
  branch: string;
  pushed: string;
  before: string | null;
  upToDate: boolean;
}

/**
 * Push the workspace checkout's branch (main) to the same branch on GitHub,
 * as the App. No `+`, so GitHub refuses anything but a fast-forward, and
 * that refusal comes back as the error. The checkout's `origin/<branch>`
 * moves with it, where `origin` is that GitHub repo.
 */
export async function pushMain(
  repo: Pick<ProductRepo, "name" | "localPath">,
  reach: LandReach,
  doFetch: Fetch = fetch,
  opts: { to?: string | null } = {},
): Promise<PushMainResult> {
  const { owner, repo: name, git: asApp } = await reachOrThrow(reach, doFetch);
  const local = await git(["symbolic-ref", "--quiet", "HEAD"], repo.localPath).catch(() => {
    throw new Error(`${repo.name}'s checkout is on no branch, so there is no main to push`);
  });
  // A repo with a release branch (AFK-1060) pushes its main to the line's
  // branch instead, and main moves only by a release a person approves.
  const ref = opts.to ? `refs/heads/${opts.to}` : local;
  const branch = ref.replace(/^refs\/heads\//, "");
  const sha = await git(["rev-parse", local], repo.localPath);
  const url = httpsUrl(owner, name);
  const remote = await asApp(["ls-remote", url, ref], repo.localPath).catch((e) => {
    throw new Error(`Reading ${owner}/${name} as the App failed: ${scrub(String(e.stderr ?? e.message))}`);
  });
  const before = remote.stdout.split(/\s+/)[0] || null;
  if (before === sha) return { repo: `${owner}/${name}`, branch, pushed: sha, before, upToDate: true };
  try {
    await asApp(["push", "--porcelain", url, `${sha}:${ref}`], repo.localPath);
  } catch (e) {
    const err = e as { stderr?: string; stdout?: string; message: string };
    const said = scrub(`${err.stdout ?? ""}\n${err.stderr ?? err.message}`);
    // GitHub's own fault (AFK-4946) is no sign of a stray write: the lander tries it again.
    throw new Error(
      serverFaultOf(said)
        ? `GitHub answered the push of ${owner}/${name} ${branch} → ${sha.slice(0, 7)} with a server error: ${said}`
        : `GitHub refused ${owner}/${name} ${branch} → ${sha.slice(0, 7)}: ${said}. A rejected non-fast-forward means something other than afk's App wrote ${branch} on GitHub: never force or follow it; where afk's main is behind, catch_up_main brings it back, and otherwise a person decides.`,
    );
  }
  await alignOrigin(repo.localPath, owner, name, branch, sha);
  return { repo: `${owner}/${name}`, branch, pushed: sha, before, upToDate: false };
}

/**
 * Fetch GitHub's `branch` into `gitDir` at `into`, as the App, and say what
 * it is: null where GitHub has no such branch. The lander reads it before
 * each landing and on its sweep (AFK-737), since only the App may write main
 * and a commit there afk lacks is a stray write to stop on.
 */
export async function fetchRecordAsApp(reach: LandReach, gitDir: string, branch: string, into: string, doFetch: Fetch = fetch): Promise<string | null> {
  const { owner, repo: name, git: asApp } = await reachOrThrow(reach, doFetch);
  const url = httpsUrl(owner, name);
  try {
    const remote = await asApp(["ls-remote", url, `refs/heads/${branch}`], gitDir);
    const sha = remote.stdout.split(/\s+/)[0] || null;
    if (!sha) return null;
    await asApp(["fetch", "--quiet", "--no-tags", url, `+refs/heads/${branch}:${into}`], gitDir);
    return sha;
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new Error(`Reading ${owner}/${name} ${branch} as the App failed: ${scrub(String(err.stderr || err.message))}`);
  }
}

/** Move `origin/<branch>` to what GitHub now holds, where origin is it. */
async function alignOrigin(checkout: string, owner: string, repo: string, branch: string, sha: string): Promise<void> {
  const origin = await git(["remote", "get-url", "origin"], checkout).catch(() => null);
  const gr = githubRepoOf(origin);
  if (!gr || gr.owner.toLowerCase() !== owner.toLowerCase() || gr.repo.toLowerCase() !== repo.toLowerCase()) return;
  await git(["update-ref", `refs/remotes/origin/${branch}`, sha], checkout).catch(() => {});
}

/** What `branch` names on the git of record now, as the App reads it: null where there is no such branch. */
export async function recordBranchHead(
  repo: Pick<ProductRepo, "localPath">,
  reach: LandReach,
  branch: string,
  doFetch: Fetch = fetch,
): Promise<string | null> {
  const { owner, repo: name, git: asApp } = await reachOrThrow(reach, doFetch);
  try {
    const remote = await asApp(["ls-remote", httpsUrl(owner, name), `refs/heads/${branch}`], repo.localPath);
    return remote.stdout.split(/\s+/)[0] || null;
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new Error(`Reading ${owner}/${name} ${branch} as the App failed: ${scrub(String(err.stderr || err.message))}`);
  }
}

/**
 * Move a deploy pointer on the git of record, as the App (AFK-636): `branch`
 * to `sha`, which must be a commit the checkout holds, only where it still
 * names `before` (null: where it doesn't exist yet). Forwards or back, since
 * a rollback is a delivery too, but never over a move nobody judged: the
 * lease refuses a pointer someone else moved since the change set was
 * evaluated.
 */
export async function movePointerAsApp(
  repo: Pick<ProductRepo, "localPath">,
  reach: LandReach,
  branch: string,
  sha: string,
  before: string | null,
  doFetch: Fetch = fetch,
): Promise<void> {
  const { owner, repo: name, git: asApp } = await reachOrThrow(reach, doFetch);
  const ref = `refs/heads/${branch}`;
  try {
    await asApp(["push", "--porcelain", `--force-with-lease=${ref}:${before ?? ""}`, httpsUrl(owner, name), `${sha}:${ref}`], repo.localPath);
  } catch (e) {
    const err = e as { stderr?: string; stdout?: string; message: string };
    throw new Error(`GitHub refused moving ${owner}/${name} ${branch} to ${sha.slice(0, 7)}: ${scrub(`${err.stdout ?? ""}\n${err.stderr ?? err.message}`)}`);
  }
}

/* ---------- a published repo (AFK-1652, ADR 0057) ---------- */

/**
 * Every repo a `publish` target of an active product names (AFK-1652), as
 * `owner/repo`: the one place afk's App reaches beyond a product repo's
 * remote. The tier's `stub://` stand-ins are no GitHub repo, so never listed.
 */
export async function publishedRepos(): Promise<{ product: string; productSlug: string; target: string; repo: string; github: string; branch: string }[]> {
  const out: { product: string; productSlug: string; target: string; repo: string; github: string; branch: string }[] = [];
  // Every product's targets in one read, not one a product (AFK-2129).
  const [products, targets] = await Promise.all([listProducts(), listAllDeliveryTargets()]);
  for (const product of products) {
    if (product.status !== "active") continue;
    for (const t of targets.filter((x) => x.productId === product.id)) {
      if (t.spec.kind !== "publish" || t.spec.to.startsWith("stub://")) continue;
      out.push({ product: product.name, productSlug: product.slug, target: t.name, repo: t.spec.repo, github: t.spec.to, branch: t.spec.branch });
    }
  }
  return out;
}

/**
 * The installation that reaches a published repo, or null: `to` must be
 * named by a declared `publish` target (`declared`, as `owner/repo`), and
 * then it is reached as a product repo's remote is, under the same owner
 * rule, since `installations` lists only the owners afk acts on. A repo no
 * remote and no target names is never reached.
 */
export function publishReachOf(to: string, declared: string[], installs: Installation[]): { owner: string; repo: string; installationId: number } | null {
  if (!declared.some((d) => d.toLowerCase() === to.toLowerCase())) return null;
  const [owner, repo] = to.split("/");
  return reachOf(httpsUrl(owner, repo), installs);
}

/**
 * The App's token for a published repo, for the `publish` adapter alone,
 * through an installation the target's client holds (`installationIds`,
 * AFK-9812): `push_main` and the lander resolve only a product repo's
 * remote, through its land use, and never come here.
 */
async function publishReachOrThrow(to: string, installationIds: number[], doFetch: Fetch): Promise<AppReach> {
  const app = await readAppReady();
  if (!app) throw new Error(NO_APP);
  const declared = (await publishedRepos()).map((p) => p.github);
  const held = (installs: Installation[]) => installs.filter((i) => installationIds.includes(i.id));
  let reach = publishReachOf(to, declared, held(await installations({ app, doFetch })));
  if (!reach) reach = publishReachOf(to, declared, held(await installations({ app, doFetch, fresh: true })));
  if (!reach) {
    throw new Error(
      declared.some((d) => d.toLowerCase() === to.toLowerCase())
        ? `No installation of afk's GitHub App that this product's client holds reaches ${to}`
        : `no publish target names ${to}, so afk's App doesn't act on it`,
    );
  }
  return appReach(app, reach, await installationToken(app, reach.installationId, doFetch, reach.repo), doFetch);
}

/** What a published repo's `branch` names now, as the App reads it: null where there is no such branch. */
export async function publishedHead(to: string, branch: string, gitDir: string, installationIds: number[], doFetch: Fetch = fetch): Promise<string | null> {
  const { owner, repo, git: asApp } = await publishReachOrThrow(to, installationIds, doFetch);
  try {
    const remote = await asApp(["ls-remote", httpsUrl(owner, repo), `refs/heads/${branch}`], gitDir);
    return remote.stdout.split(/\s+/)[0] || null;
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new Error(`Reading ${owner}/${repo} ${branch} as the App failed: ${scrub(String(err.stderr || err.message))}`);
  }
}

/**
 * Publish `sha`, a commit `gitDir` holds, to a published repo's `branch`, as
 * the App (AFK-1652). No `+` and no lease, so GitHub itself refuses anything
 * but a fast-forward; never a deletion, a tag or a force push, so nothing
 * published is taken back.
 */
export async function publishAsApp(to: string, branch: string, sha: string, gitDir: string, installationIds: number[], doFetch: Fetch = fetch): Promise<void> {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`${sha} isn't a full commit id, and only a commit is published`);
  const { owner, repo, git: asApp } = await publishReachOrThrow(to, installationIds, doFetch);
  try {
    await asApp(["push", "--porcelain", "--no-follow-tags", httpsUrl(owner, repo), `${sha}:refs/heads/${branch}`], gitDir);
  } catch (e) {
    const err = e as { stderr?: string; stdout?: string; message: string };
    throw new Error(`GitHub refused publishing ${owner}/${repo} ${branch} → ${sha.slice(0, 7)}: ${scrub(`${err.stdout ?? ""}\n${err.stderr ?? err.message}`)}`);
  }
}

/* ---------- releases into a protected main (AFK-1060, ADR 0093) ---------- */

/**
 * Whether afk's App, where it reaches this repo, may open and merge pull
 * requests there: a repo's release branch refuses to turn on without it.
 * afk's own App's manifest never asks for it (AFK-778); an installation that
 * wants releases grants its App Pull requests (write) itself.
 */
export async function releasePermission(
  repo: Pick<ProductRepo, "name" | "remoteUrl">,
  lands: AppLand[],
  opts: { app?: GitHubAppSecret | null; doFetch?: Fetch; fresh?: boolean; owners?: string[] } = {},
): Promise<string | null> {
  const app = opts.app === undefined ? await readAppReady() : opts.app;
  if (!app) return "afk has no GitHub App, so nothing pushes this repo's git of record as the App";
  const installs = await installations({ app, doFetch: opts.doFetch, fresh: opts.fresh ?? true, owners: opts.owners });
  // Through the land use that names the repo (AFK-9812), as its landings are.
  const reach = landReachOf(repo.remoteUrl, lands, installs);
  if (!reach) return `no land use of an installation of afk's App reaches ${repo.name} (${repo.remoteUrl ?? "no remote"})`;
  const granted = installs.find((i) => i.id === reach.installationId)?.permissions?.pull_requests;
  if (granted !== "write") {
    return `afk's App on ${reach.owner} holds Pull requests ${granted ? `(${granted})` : "(none)"}, and a release needs Pull requests (write): its owner grants it on the App's installation in GitHub first`;
  }
  return null;
}

/** A pull request as the release loop reads it. */
export interface RecordPull {
  number: number;
  url: string;
  state: "open" | "closed";
  merged: boolean;
  mergedSha: string | null;
  headSha: string;
}

/** A review on a pull request, by a person: GitHub's latest state per reviewer is what counts. */
export interface RecordReview {
  id: number;
  user: string;
  /** GitHub's `author_association`: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE and the like (AFK-1514). */
  association: string;
  state: string;
  body: string;
  url: string;
  submittedAt: string | null;
}

/** A review comment on a line of the change. */
export interface RecordReviewComment {
  reviewId: number | null;
  user: string;
  path: string;
  line: number | null;
  body: string;
  url: string;
}

/** The record's side of the release loop, as afk's App: what `releases.ts` drives, and a test stands in for. */
export interface RecordHost {
  /** What `branch` names on the record, or null where it doesn't exist. */
  head(branch: string): Promise<string | null>;
  /** Fetch the record's `branch` into the checkout at `into`; null where it doesn't exist. */
  fetch(branch: string, into: string): Promise<string | null>;
  /** Create `branch` on the record at `sha`, which the checkout holds; never moves an existing one. */
  createBranch(branch: string, sha: string): Promise<void>;
  /** Fast-forward `branch` on the record to `sha`, as a plain push: the record's rules decide. */
  fastForward(branch: string, sha: string): Promise<{ ok: true } | { ok: false; error: string }>;
  openPull(input: { head: string; base: string; title: string; body: string }): Promise<RecordPull>;
  pull(number: number): Promise<RecordPull>;
  reviews(number: number): Promise<RecordReview[]>;
  reviewComments(number: number): Promise<RecordReviewComment[]>;
  /** `user`'s role on the repo (admin, maintain, write, triage, read, none), or null where the record won't say (AFK-1514). */
  permission(user: string): Promise<string | null>;
  /** Merge with a merge commit, only while the head is still `sha`. */
  merge(number: number, sha: string): Promise<{ ok: true; sha: string } | { ok: false; error: string }>;
  comment(number: number, body: string): Promise<void>;
  close(number: number): Promise<void>;
  deleteBranch(branch: string): Promise<void>;
}

/** The record as afk's App reaches it, for one repo, reading into and pushing from `gitDir` (the lander's clone). */
export async function recordHost(repo: Pick<ProductRepo, "localPath">, reach: LandReach, gitDir: string, doFetch: Fetch = fetch): Promise<RecordHost> {
  const { owner, repo: name, token, git: asApp } = await reachOrThrow(reach, doFetch);
  const url = httpsUrl(owner, name);
  const base = `/repos/${owner}/${name}`;
  const call = <T>(method: string, path: string, body?: unknown) => gh<T>(doFetch, method, `${base}${path}`, `token ${token}`, body);
  type Pull = { number: number; html_url: string; state: "open" | "closed"; merged?: boolean; merged_at?: string | null; merge_commit_sha?: string | null; head: { sha: string } };
  const toPull = (p: Pull): RecordPull => ({
    number: p.number,
    url: p.html_url,
    state: p.state,
    merged: !!(p.merged ?? p.merged_at),
    mergedSha: (p.merged ?? p.merged_at) ? (p.merge_commit_sha ?? null) : null,
    headSha: p.head.sha,
  });
  const pushErr = (e: unknown) => {
    const err = e as { stderr?: string; stdout?: string; message: string };
    return scrub(`${err.stdout ?? ""}\n${err.stderr ?? err.message}`);
  };
  return {
    head: (branch) => recordBranchHead({ ...repo, localPath: gitDir }, reach, branch, doFetch),
    fetch: (branch, into) => fetchRecordAsApp(reach, gitDir, branch, into, doFetch),
    async createBranch(branch, sha) {
      try {
        await asApp(["push", "--porcelain", `--force-with-lease=refs/heads/${branch}:`, url, `${sha}:refs/heads/${branch}`], gitDir);
      } catch (e) {
        throw new Error(`GitHub refused creating ${owner}/${name} ${branch} at ${sha.slice(0, 7)}: ${pushErr(e)}`);
      }
    },
    async fastForward(branch, sha) {
      try {
        await asApp(["push", "--porcelain", url, `${sha}:refs/heads/${branch}`], gitDir);
        return { ok: true };
      } catch (e) {
        return { ok: false, error: pushErr(e) };
      }
    },
    async openPull(input) {
      const r = await call<Pull>("POST", "/pulls", { ...input, maintainer_can_modify: false });
      if (r.status !== 201) throw ghError(`Opening a release pull request on ${owner}/${name} failed`, r);
      return toPull(r.data);
    },
    async pull(number) {
      const r = await call<Pull>("GET", `/pulls/${number}`);
      if (r.status !== 200) throw ghError(`Reading ${owner}/${name}#${number} failed`, r);
      return toPull(r.data);
    },
    async reviews(number) {
      const out: RecordReview[] = [];
      for (let page = 1; ; page++) {
        const r = await call<{ id: number; user: { login: string } | null; author_association?: string; state: string; body: string | null; html_url: string; submitted_at?: string | null }[]>(
          "GET",
          `/pulls/${number}/reviews?per_page=100&page=${page}`,
        );
        if (r.status !== 200) throw ghError(`Reading ${owner}/${name}#${number}'s reviews failed`, r);
        out.push(...r.data.map((v) => ({ id: v.id, user: v.user?.login ?? "ghost", association: v.author_association ?? "NONE", state: v.state, body: v.body ?? "", url: v.html_url, submittedAt: v.submitted_at ?? null })));
        if (r.data.length < 100) break;
      }
      return out;
    },
    async reviewComments(number) {
      const out: RecordReviewComment[] = [];
      for (let page = 1; ; page++) {
        const r = await call<{ pull_request_review_id: number | null; user: { login: string } | null; path: string; line?: number | null; original_line?: number | null; body: string; html_url: string }[]>(
          "GET",
          `/pulls/${number}/comments?per_page=100&page=${page}`,
        );
        if (r.status !== 200) throw ghError(`Reading ${owner}/${name}#${number}'s review comments failed`, r);
        out.push(...r.data.map((c) => ({ reviewId: c.pull_request_review_id, user: c.user?.login ?? "ghost", path: c.path, line: c.line ?? c.original_line ?? null, body: c.body, url: c.html_url })));
        if (r.data.length < 100) break;
      }
      return out;
    },
    async permission(user) {
      const r = await call<{ permission?: string; role_name?: string }>("GET", `/collaborators/${encodeURIComponent(user)}/permission`);
      if (r.status !== 200) return null;
      return r.data?.role_name ?? r.data?.permission ?? null;
    },
    async merge(number, sha) {
      const r = await call<{ sha?: string; merged?: boolean; message?: string }>("PUT", `/pulls/${number}/merge`, { sha, merge_method: "merge" });
      if (r.status === 200 && r.data?.sha) return { ok: true, sha: r.data.sha };
      return { ok: false, error: ghError(`Merging ${owner}/${name}#${number}`, r).message };
    },
    async comment(number, body) {
      const r = await call("POST", `/issues/${number}/comments`, { body });
      if (r.status !== 201) throw ghError(`Commenting on ${owner}/${name}#${number} failed`, r);
    },
    async close(number) {
      const r = await call("PATCH", `/pulls/${number}`, { state: "closed" });
      if (r.status !== 200) throw ghError(`Closing ${owner}/${name}#${number} failed`, r);
    },
    async deleteBranch(branch) {
      await asApp(["push", "--porcelain", url, `:refs/heads/${branch}`], gitDir).catch(() => {});
    },
  };
}
