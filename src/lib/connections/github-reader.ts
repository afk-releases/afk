import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { API, appJwt } from "../github-app-jwt";
import { afkOwnReady, afkOwnSecret, holdsAfkOwn, writeAfkOwn } from "../openbao";
import { SECRETS_DIR } from "../repo-path";
import { ToolAnswered } from "./types";
import { githubStubbed, stubFetch } from "../github-stub";

/**
 * afk's reader App on GitHub (AFK-2650): the App an unmanaged product's
 * team installs so afk reads its code and keeps issues there, as itself.
 * It is apart from the landing App (`git-of-record.ts`, ADR 0057), whose
 * Contents write is never given to a team that only lets afk read. It asks
 * for Contents read, Issues write and Metadata read, has no webhook, and
 * asks the person installing it to authorise afk, so the callback can check
 * what they reach (`github-binding.ts`).
 *
 * One App serves every client, so its key is one of afk's own secrets, kept
 * as the landing App's is, and a connection reaches only the installation
 * its client bound.
 */

export const READER_APP_PATH = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "github-reader-app.json");

/** Where the real board keeps it: one field, `json`. */
export const READER_APP_REF = "openbao:afk/app/github-reader";

export const GITHUB_API = API;

/** What the manifest conversion hands back, as afk keeps it. The client secret trades an authorisation code for a person's token. */
export interface ReaderAppSecret {
  appId: number;
  slug: string;
  name: string;
  htmlUrl: string;
  clientId: string;
  clientSecret: string;
  owner: string | null;
  pem: string;
  createdAt: string;
}

/** The App without its key or client secret, for a browser. */
export type ReaderAppPublic = Omit<ReaderAppSecret, "pem" | "clientSecret">;

export function publicReaderApp(app: ReaderAppSecret): ReaderAppPublic {
  const { pem: _pem, clientSecret: _secret, ...rest } = app;
  return rest;
}

function parse(json: string): ReaderAppSecret | null {
  const parsed = JSON.parse(json) as ReaderAppSecret;
  return parsed.appId && parsed.pem && parsed.clientSecret ? parsed : null;
}

/**
 * The reader App, or null where afk has none. On the real board it is read
 * from afk's own secrets in memory, and throws while OpenBao has not given
 * them up yet.
 */
export function readReaderApp(file = READER_APP_PATH): ReaderAppSecret | null {
  if (file === READER_APP_PATH && holdsAfkOwn()) {
    const held = afkOwnSecret(READER_APP_REF);
    return held?.json ? parse(held.json) : null;
  }
  if (!existsSync(/*turbopackIgnore: true*/ file)) return null;
  try {
    return parse(readFileSync(/*turbopackIgnore: true*/ file, "utf8"));
  } catch {
    return null;
  }
}

/** `readReaderApp`, once afk's own secrets are loaded. */
export async function readReaderAppReady(): Promise<ReaderAppSecret | null> {
  if (holdsAfkOwn()) await afkOwnReady();
  return readReaderApp();
}

/** Written whole and renamed into place at mode 600, or into OpenBao on the real board. */
export async function writeReaderApp(app: ReaderAppSecret, file = READER_APP_PATH): Promise<void> {
  if (file === READER_APP_PATH && holdsAfkOwn()) {
    await writeAfkOwn("app/github-reader", { json: JSON.stringify(app) });
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(app, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** Where GitHub sends the browser back after an install, or after a person authorises afk. */
export const BINDING_CALLBACK_PATH = "/api/connections/github/callback";

/**
 * The manifest that creates the reader App (the user's own act, from
 * Settings › All clients › Apps and integrations). No `hook_attributes`: it
 * has no webhook.
 * `request_oauth_on_install` has GitHub ask the installing person to
 * authorise afk and send the browser to the callback with a code.
 */
export function readerManifest(origin: string, name = "afk-reader-laurence79") {
  const base = origin.replace(/\/+$/, "");
  return {
    name,
    url: "https://github.com/afk-releases/afk",
    description: "afk reads your code and keeps issues in your tracker, as itself. It never writes code.",
    redirect_url: `${base}/api/git-of-record/github-reader/created`,
    callback_urls: [`${base}${BINDING_CALLBACK_PATH}`],
    request_oauth_on_install: true,
    setup_on_update: true,
    public: true,
    default_permissions: { contents: "read", issues: "write", metadata: "read" },
    default_events: [],
  };
}

export type Fetch = typeof fetch;

// The suite swaps GitHub for a fake; nothing else does.
const g = globalThis as unknown as { __afkGitHubReaderFetch?: Fetch | null };

export function setGitHubFetchForTests(f: Fetch | null): void {
  g.__afkGitHubReaderFetch = f;
}

function ghFetch(): Fetch {
  // A tier's stand-in for GitHub (AFK-9812): afk's GitHub App's check asks it here too.
  return g.__afkGitHubReaderFetch ?? (githubStubbed() ? stubFetch : fetch);
}

/** One call to GitHub: its status and its parsed body. */
export async function gh<T>(method: string, url: string, auth: string | null, body?: unknown, signal?: AbortSignal): Promise<{ status: number; data: T }> {
  const res = await ghFetch()(url.startsWith("http") ? url : `${GITHUB_API}${url}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "afk",
      ...(auth ? { authorization: auth } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data: data as T };
}

export function ghError(what: string, r: { status: number; data: unknown }): Error {
  const message = (r.data as { message?: string } | null)?.message ?? JSON.stringify(r.data);
  return new ToolAnswered(`${what}: GitHub said ${r.status} ${message}`, r.status);
}

/** Trade the manifest flow's one-time code for the reader App, its key and its client secret. */
export async function convertReaderManifest(code: string): Promise<ReaderAppSecret> {
  const r = await gh<{
    id: number;
    slug: string;
    name: string;
    html_url: string;
    client_id?: string;
    client_secret?: string;
    owner?: { login?: string };
    pem: string;
  }>("POST", `/app-manifests/${encodeURIComponent(code)}/conversions`, null);
  if (r.status !== 201 || !r.data?.pem || !r.data.client_id || !r.data.client_secret) throw ghError("Creating afk's reader App from its manifest failed", r);
  return {
    appId: r.data.id,
    slug: r.data.slug,
    name: r.data.name,
    htmlUrl: r.data.html_url,
    clientId: r.data.client_id,
    clientSecret: r.data.client_secret,
    owner: r.data.owner?.login ?? null,
    pem: r.data.pem,
    createdAt: new Date().toISOString(),
  };
}

/** What a token is for: reading code, or keeping issues. Each carries only that. */
export type ReaderUse = "code" | "issues";

const PERMISSIONS: Record<ReaderUse, Record<string, string>> = {
  code: { contents: "read", metadata: "read" },
  issues: { issues: "write", metadata: "read" },
};

/**
 * An installation token of the reader App: for one installation, scoped to
 * the named repos (their names, without the owner) and to one use. GitHub
 * refuses (422) a repo the installation doesn't reach. Never cached: each
 * call mints its own, living an hour, and nothing holds it after.
 */
export async function readerToken(app: ReaderAppSecret, installationId: number, repos: string[], use: ReaderUse): Promise<string> {
  if (repos.length === 0) throw new Error("a reader token names its repos");
  const r = await gh<{ token: string }>("POST", `/app/installations/${installationId}/access_tokens`, `Bearer ${appJwt(app)}`, {
    repositories: repos,
    permissions: PERMISSIONS[use],
  });
  if (r.status !== 201) throw ghError("Minting the reader App's token failed", r);
  return r.data.token;
}
