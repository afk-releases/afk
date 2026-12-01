import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { appJwt } from "../github-app-jwt";
import { afkOwnReady, afkOwnSecret, holdsAfkOwn, writeAfkOwn } from "../openbao";
import { SECRETS_DIR } from "../repo-path";
import { READING_DEADLINE_MS, READING_HOLD_MS } from "../git-of-record";
import { gh, ghError } from "./github-reader";

/**
 * afk's fixture writer App on GitHub (AFK-9602): the App a proof Do's steps
 * lease writes the GitHub fixture organization with, so no proof on staging
 * asks a person to commit, tag, release or close an issue there. It is apart
 * from the landing App (`git-of-record.ts`) and the reader App
 * (`github-reader.ts`). A person names a fixture-only organization on
 * Settings › All clients › Apps and integrations and makes it there, owned by that
 * organization and installable on it alone (`public: false`).
 *
 * It asks for Contents, Issues and Pull requests write and Metadata read,
 * and nothing else: no Administration, so GitHub refuses it any create,
 * visibility change or transfer of a repository, no Workflows, Actions,
 * Secrets, Members or organization permission, and no webhook (the Security
 * standard's *Staging, promotion and rollback*, AFK-9574).
 *
 * Its key is one of afk's own secrets, kept as the reader App's is. No
 * person, session or file holds it; a proof's steps lease puts its
 * installation token in at the session's gateway (`gateway/fixture-writer.ts`).
 */

export const FIXTURE_WRITER_PATH = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "github-fixture-writer-app.json");

/** Where the real board keeps it: one field, `json`. */
export const FIXTURE_WRITER_REF = "openbao:afk/app/github-fixture-writer";

/** What the manifest conversion hands back, as afk keeps it: no client secret, since nothing signs a person in with it. */
export interface FixtureWriterSecret {
  appId: number;
  slug: string;
  name: string;
  htmlUrl: string;
  /** The organization that owns it, as GitHub named it at creation: the one installation it mints for. */
  owner: string;
  pem: string;
  createdAt: string;
}

/** The App without its key, for a browser. */
export type FixtureWriterPublic = Omit<FixtureWriterSecret, "pem">;

export function publicFixtureWriter(app: FixtureWriterSecret): FixtureWriterPublic {
  const { pem: _pem, ...rest } = app;
  return rest;
}

/** What the App asks for, and every installation token it mints carries: nothing more. */
export const FIXTURE_WRITER_PERMISSIONS = { contents: "write", issues: "write", pull_requests: "write", metadata: "read" } as const;

/** A GitHub organization's login. */
const ORG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

export function isOrgLogin(s: string): boolean {
  return ORG.test(s);
}

function parse(json: string): FixtureWriterSecret | null {
  const parsed = JSON.parse(json) as FixtureWriterSecret;
  return parsed.appId && parsed.pem && parsed.owner ? parsed : null;
}

/** The fixture writer App, or null where afk has none; throws on the real board while OpenBao hasn't given afk's secrets up yet. */
export function readFixtureWriter(file = FIXTURE_WRITER_PATH): FixtureWriterSecret | null {
  if (file === FIXTURE_WRITER_PATH && holdsAfkOwn()) {
    const held = afkOwnSecret(FIXTURE_WRITER_REF);
    return held?.json ? parse(held.json) : null;
  }
  if (!existsSync(/*turbopackIgnore: true*/ file)) return null;
  try {
    return parse(readFileSync(/*turbopackIgnore: true*/ file, "utf8"));
  } catch {
    return null;
  }
}

/** `readFixtureWriter`, once afk's own secrets are loaded. */
export async function readFixtureWriterReady(): Promise<FixtureWriterSecret | null> {
  if (holdsAfkOwn()) await afkOwnReady();
  return readFixtureWriter();
}

/** Written whole and renamed into place at mode 600, or into OpenBao on the real board. */
export async function writeFixtureWriter(app: FixtureWriterSecret, file = FIXTURE_WRITER_PATH): Promise<void> {
  forgetFixtureWriterReading();
  if (file === FIXTURE_WRITER_PATH && holdsAfkOwn()) {
    await writeAfkOwn("app/github-fixture-writer", { json: JSON.stringify(app) });
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(app, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** The page GitHub's manifest flow makes an App owned by `org` from. */
export function fixtureWriterAction(org: string, state: string): string {
  return `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new?state=${state}`;
}

/**
 * The manifest that creates the fixture writer App for `org`. No
 * `hook_attributes`, so no webhook; no callback or OAuth, since no person
 * authorises it; `public: false`, so only `org` can install it.
 */
export function fixtureWriterManifest(origin: string, org: string) {
  const base = origin.replace(/\/+$/, "");
  return {
    name: `afk-fixtures-${org}`.slice(0, 34),
    url: "https://github.com/afk-releases/afk",
    description: "afk's proofs write this fixture organization's repositories: contents, issues and pull requests. Never another organization's.",
    redirect_url: `${base}/api/git-of-record/github-fixture-writer/created`,
    public: false,
    default_permissions: { ...FIXTURE_WRITER_PERMISSIONS },
    default_events: [],
  };
}

/** Trade the manifest flow's one-time code for the fixture writer App and its key. */
export async function convertFixtureWriterManifest(code: string): Promise<FixtureWriterSecret> {
  const r = await gh<{ id: number; slug: string; name: string; html_url: string; owner?: { login?: string }; pem: string }>(
    "POST",
    `/app-manifests/${encodeURIComponent(code)}/conversions`,
    null,
  );
  if (r.status !== 201 || !r.data?.pem) throw ghError("Creating afk's fixture writer App from its manifest failed", r);
  const owner = r.data.owner?.login;
  if (!owner) throw new Error("GitHub made the fixture writer App without naming its owner");
  return { appId: r.data.id, slug: r.data.slug, name: r.data.name, htmlUrl: r.data.html_url, owner, pem: r.data.pem, createdAt: new Date().toISOString() };
}

/** Where the App is installed on its owner: the installation's id, and whether it reaches every repo there (AFK-9812 shows which). */
export interface FixtureWriterInstall {
  id: number;
  account: string;
  selection?: "all" | "selected";
}

/** What Settings is told of the App's installation: on its owner or not, when GitHub was read, and why it couldn't be. */
export interface FixtureWriterReading {
  installed: FixtureWriterInstall | null;
  readAt: string | null;
  error: string | null;
}

const g = globalThis as unknown as {
  __afkFixtureWriterReading?: { at: number; reading: FixtureWriterReading; appId: number } | null;
  __afkFixtureWriterInFlight?: { appId: number; promise: Promise<FixtureWriterReading> } | null;
};

/** Forget the kept reading: the App changed. */
export function forgetFixtureWriterReading(): void {
  g.__afkFixtureWriterReading = null;
  g.__afkFixtureWriterInFlight = null;
}

/**
 * The App's installation on its owner organization, as GitHub lists the
 * App's installations, kept for {@link READING_HOLD_MS} as the landing App's
 * coverage is, one reading in flight shared, and each call ended by
 * {@link READING_DEADLINE_MS}. `fresh` reads GitHub whatever is kept, as a
 * lease does, so it never mints for an App since uninstalled. An
 * installation on any account but the owner is never one: a private App
 * can't be installed elsewhere, and one that is mints nothing.
 */
export async function fixtureWriterInstall(app: FixtureWriterSecret, opts: { fresh?: boolean } = {}): Promise<FixtureWriterReading> {
  const kept = g.__afkFixtureWriterReading;
  if (!opts.fresh && kept && kept.appId === app.appId && Date.now() - kept.at < READING_HOLD_MS) return kept.reading;
  const inFlight = g.__afkFixtureWriterInFlight;
  if (inFlight && inFlight.appId === app.appId) return inFlight.promise;
  const promise = readInstall(app).finally(() => {
    if (g.__afkFixtureWriterInFlight?.promise === promise) g.__afkFixtureWriterInFlight = null;
  });
  g.__afkFixtureWriterInFlight = { appId: app.appId, promise };
  return promise;
}

async function readInstall(app: FixtureWriterSecret): Promise<FixtureWriterReading> {
  const readAt = new Date().toISOString();
  const signal = AbortSignal.timeout(READING_DEADLINE_MS);
  let reading: FixtureWriterReading;
  try {
    const r = await gh<{ id: number; account: { login: string }; repository_selection?: "all" | "selected" }[]>("GET", "/app/installations?per_page=100", `Bearer ${appJwt(app)}`, undefined, signal);
    if (r.status !== 200) throw ghError("Listing the fixture writer App's installations failed", r);
    const own = r.data.find((i) => i.account.login.toLowerCase() === app.owner.toLowerCase());
    reading = { installed: own ? { id: own.id, account: own.account.login, ...(own.repository_selection ? { selection: own.repository_selection } : {}) } : null, readAt, error: null };
  } catch (e) {
    const timedOut = (e as Error).name === "TimeoutError" || (e as Error).name === "AbortError";
    const error = timedOut ? `GitHub didn't answer within ${READING_DEADLINE_MS / 1000} s listing the fixture writer App's installations` : (e as Error).message;
    reading = { installed: null, readAt, error };
  }
  g.__afkFixtureWriterReading = { at: Date.now(), reading, appId: app.appId };
  return reading;
}

/**
 * An installation token of the fixture writer App for its owner's
 * installation, carrying only the App's own permissions. Refused where the
 * installation's account isn't the App's owner. It lives an hour.
 */
export async function fixtureWriterToken(app: FixtureWriterSecret, install: FixtureWriterInstall): Promise<{ token: string; expiresAt: string | null }> {
  if (install.account.toLowerCase() !== app.owner.toLowerCase()) {
    throw new Error(`the fixture writer App mints only for its owner, ${app.owner}, and this installation is on ${install.account}`);
  }
  const r = await gh<{ token: string; expires_at?: string }>("POST", `/app/installations/${install.id}/access_tokens`, `Bearer ${appJwt(app)}`, {
    permissions: { ...FIXTURE_WRITER_PERMISSIONS },
  });
  if (r.status !== 201 || !r.data?.token) throw ghError("Minting the fixture writer App's token failed", r);
  return { token: r.data.token, expiresAt: r.data.expires_at ?? null };
}

/**
 * Revoke an installation token of the fixture writer App at GitHub,
 * authenticated with the token itself, as a refresh does with one it minted
 * for a lease that ended while GitHub answered (AFK-9989). Never throws:
 * null once GitHub has revoked it, else why not, ended by
 * {@link READING_DEADLINE_MS}.
 */
export async function revokeFixtureWriterToken(token: string): Promise<string | null> {
  try {
    const r = await gh("DELETE", "/installation/token", `Bearer ${token}`, undefined, AbortSignal.timeout(READING_DEADLINE_MS));
    return r.status === 204 ? null : ghError("Revoking the fixture writer App's token failed", r).message;
  } catch (e) {
    const timedOut = (e as Error).name === "TimeoutError" || (e as Error).name === "AbortError";
    return timedOut ? `GitHub didn't answer within ${READING_DEADLINE_MS / 1000} s revoking the fixture writer App's token` : (e as Error).message;
  }
}
