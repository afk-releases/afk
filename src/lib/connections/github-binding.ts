import { randomBytes } from "node:crypto";
import { fillGitHubBinding, getGitHubBinding, newGitHubBinding } from "../store/bound/github-bindings";
import type { BindingApp } from "../store/github-bindings";
import { checksInstalls, readAppReady } from "../git-of-record";
import { gh, ghError, readReaderAppReady } from "./github-reader";
import { ConnectionRefused } from "./types";
import { placeRepos } from "./place";

/**
 * Binding a GitHub connection to the installation its team made (AFK-2650,
 * AFK-2418's plan, *GitHub, and the Atlassian tools*). The reader App is one
 * App for every client, and anyone can call its setup callback with any
 * installation id, so afk never trusts that id alone:
 *
 * 1. *Install afk's reader App* makes a pending binding: a state afk issued
 *    for this person, this client and the GitHub owner the place names.
 * 2. GitHub sends the person's browser to the callback with that state and
 *    a code. The callback refuses a state afk didn't issue, or one issued to
 *    someone else, trades the code for the person's token, confirms through
 *    `GET /user/installations` that they reach the installation and that it
 *    is on that owner, and lists every repo they reach in it, page by page.
 *    It keeps those names on the pending binding, and the token is revoked
 *    and dropped: it is used for those checks alone and never acts.
 * 3. That person's Connect, within the hour, takes the binding once and
 *    binds the connection to every repo GitHub listed, and each use's
 *    scope must lie among them (`github.ts`, AFK-9810).
 *
 * afk's own GitHub App, the one that lands, is claimed the same way
 * (AFK-9812, `github-app.ts`): each binding names which App it was issued
 * for, and only that App's callback fills it.
 */

export { placeRepos } from "./place";

/** The owner a place names: the owner itself at a client (AFK-9810), or the owner of its first `owner/repo`. */
function ownerOf(place: string): string {
  const first = placeRepos(place)[0];
  if (!first) throw new ConnectionRefused("Say which owner first, so afk knows where to install its reader App.");
  return first.replace(/^https:\/\/github\.com\//i, "").split("/")[0];
}

/** What the checked flow needs of an App: its slug for the install page, and its OAuth client. */
interface OAuthApp {
  slug: string;
  clientId: string;
  clientSecret: string;
}

/** What each App is called in a refusal. */
const APP_WORDS: Record<BindingApp, string> = { reader: "afk's reader App", landing: "afk's GitHub App" };

async function requireApp(which: BindingApp = "reader"): Promise<OAuthApp> {
  if (which === "reader") {
    const app = await readReaderAppReady();
    if (!app) throw new ConnectionRefused("afk has no reader App on GitHub yet: an Admin at All clients creates it in Settings › Apps and integrations.");
    return app;
  }
  const app = await readAppReady();
  if (!app) throw new ConnectionRefused("afk has no GitHub App yet: an Admin at All clients creates it in Settings › Apps and integrations.");
  // An App made before afk kept its client secret can't check who installs it (AFK-9778's answer to AFK-9812).
  if (!checksInstalls(app)) throw new ConnectionRefused(GIVE_ONLY);
  return { slug: app.slug, clientId: app.clientId!, clientSecret: app.clientSecret! };
}

/** Where afk's GitHub App can't check who installs it: its installations are given at All clients. */
export const GIVE_ONLY =
  "afk's GitHub App was made before afk could check who installs it, so an Admin at All clients gives each installation to a client, from Settings › All clients › Apps and integrations.";

/** What the Install button opens: GitHub's install page, or its authorise page where the App is installed already. */
export interface BindingStart {
  state: string;
  owner: string;
  installUrl: string;
  authorizeUrl: string;
}

/** A pending binding for one press of *Install afk's reader App*, or of afk's GitHub App (`app: "landing"`, AFK-9812). */
export async function startBinding(b: { clientId: string; personId: string | null; place: string; app?: BindingApp }): Promise<BindingStart> {
  const app = await requireApp(b.app);
  const owner = ownerOf(b.place);
  const state = randomBytes(24).toString("hex");
  await newGitHubBinding({ state, clientId: b.clientId, personId: b.personId, owner, app: b.app ?? "reader" });
  return {
    state,
    owner,
    installUrl: `https://github.com/apps/${encodeURIComponent(app.slug)}/installations/new?state=${state}`,
    authorizeUrl: `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(app.clientId)}&state=${state}`,
  };
}

/** Why the callback refused, as the page it sends the browser says it. */
export class BindingRefused extends Error {
  constructor(
    message: string,
    readonly status = 403,
  ) {
    super(message);
    this.name = "BindingRefused";
  }
}

/** Every page of a GitHub list, as a person's token reads it. */
async function pages<T>(url: string, auth: string, key: string, what: string): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= 100; page++) {
    const r = await gh<Record<string, T[]>>("GET", `${url}${url.includes("?") ? "&" : "?"}per_page=100&page=${page}`, auth);
    if (r.status !== 200) throw ghError(what, r);
    const items = r.data?.[key] ?? [];
    all.push(...items);
    if (items.length < 100) return all;
  }
  throw new Error(`${what}: GitHub listed more than 10,000`);
}

async function personToken(app: OAuthApp, code: string): Promise<string> {
  const r = await gh<{ access_token?: string; error?: string; error_description?: string }>("POST", "https://github.com/login/oauth/access_token", null, {
    client_id: app.clientId,
    client_secret: app.clientSecret,
    code,
  });
  if (r.status !== 200 || !r.data?.access_token) {
    throw new BindingRefused(`GitHub didn't let afk check who installed it: ${r.data?.error_description ?? r.data?.error ?? `status ${r.status}`}. Install again from afk.`, 400);
  }
  return r.data.access_token;
}

/** The person's token goes as soon as the checks are done: revoked on GitHub, never stored. */
async function revoke(app: OAuthApp, token: string): Promise<void> {
  const basic = Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64");
  await gh("DELETE", `/applications/${encodeURIComponent(app.clientId)}/token`, `Basic ${basic}`, { access_token: token }).catch(() => {});
}

/**
 * What the callback says where GitHub sends a person back with no state
 * after they installed an App, or changed an installation, on GitHub's own
 * pages (`setup_on_update`, `request_oauth_on_install`, AFK-11546): GitHub
 * kept it, and afk binds nothing from the request, since the installation
 * id alone is never trusted. It names the press in afk that takes it up.
 * Null for any other request, which `completeBinding` refuses as ever.
 */
export function keptOnGitHub(which: BindingApp, setupAction: string | null): string | null {
  const confirm = "It’s installed: confirm on GitHub";
  if (setupAction === "update") {
    return `GitHub kept your change to the installation of ${APP_WORDS[which]}. afk binds nothing from this page: it uses a repo you added there once someone confirms it from afk, with ⋯ › Install on more repos › ${confirm} on the client's connection.`;
  }
  if (setupAction !== "install") return null;
  if (which === "landing") {
    return `GitHub kept the installation of ${APP_WORDS.landing}. afk binds nothing from this page: its row under Apps and integrations on All clients' Settings reads Not claimed yet until an Admin gives it to a client there, with Give to a client….`;
  }
  return `GitHub kept the installation of ${APP_WORDS.reader}. afk binds nothing from this page: a client uses it once someone confirms it from afk, with ${confirm} on the client's connection to that owner, or on a new one from + Connection.`;
}

/**
 * GitHub's callback: check the state, then what the person who installed
 * it can reach, and keep that on the pending binding. Returns the owner it
 * was bound on; throws a `BindingRefused` saying why it wasn't.
 */
export async function completeBinding(c: { state: string | null; code: string | null; installationId: string | null; personId: string | null; app?: BindingApp }): Promise<{ owner: string; repos: number }> {
  const which = c.app ?? "reader";
  const binding = c.state ? await getGitHubBinding(c.state) : null;
  // A binding issued for one App is never filled by the other's callback.
  if (!binding || binding.installationId !== null || binding.app !== which) {
    throw new BindingRefused("This link didn't come from an Install button in afk, it has been used, or it is more than an hour old. Start again from afk.", 400);
  }
  if (binding.personId !== c.personId) throw new BindingRefused("This install was started by someone else in afk. Start your own from afk.");
  if (!c.code) throw new BindingRefused("GitHub sent no code back, so afk can't check who installed it. An owner may still have to approve the install on GitHub.", 400);
  const app = await requireApp(which);
  const token = await personToken(app, c.code);
  try {
    const auth = `Bearer ${token}`;
    const installs = await pages<{ id: number; account: { login: string } }>("/user/installations", auth, "installations", "Listing the installations you reach failed");
    const wanted = c.installationId ? Number(c.installationId) : null;
    const owner = binding.owner.toLowerCase();
    const inst = wanted !== null ? installs.find((i) => i.id === wanted) : installs.find((i) => i.account.login.toLowerCase() === owner);
    if (!inst) {
      throw new BindingRefused(
        wanted !== null
          ? `You can't reach that installation of ${APP_WORDS[which]} on GitHub, so afk didn't bind it.`
          : `${APP_WORDS[which]} isn't installed on ${binding.owner} where you can reach it. Install it there first.`,
      );
    }
    if (inst.account.login.toLowerCase() !== owner) {
      throw new BindingRefused(`That installation is on ${inst.account.login}, not ${binding.owner}, so afk didn't bind it.`);
    }
    const repos = await pages<{ full_name: string }>(`/user/installations/${inst.id}/repositories`, auth, "repositories", "Listing the repos you reach in the installation failed");
    const names = repos.map((r) => r.full_name);
    if (!(await fillGitHubBinding(binding.state, inst.id, names))) throw new BindingRefused("This link has been used, or it is more than an hour old. Start again from afk.", 400);
    return { owner: inst.account.login, repos: names.length };
  } finally {
    await revoke(app, token);
  }
}
