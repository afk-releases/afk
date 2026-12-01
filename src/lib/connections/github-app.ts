import { API, appJwt, readAppReady, type GitHubAppSecret } from "../git-of-record";
import { claimGitHubInstallation, getGitHubBinding, githubInstallationClient, takeGitHubBinding } from "../store/bound/github-bindings";
import { GIVE_ONLY } from "./github-binding";
import { gh, ghError } from "./github-reader";
import { ConnectionRefused, type ConnectionAdapter, type ConnectionContext, type Connecting } from "./types";

/**
 * afk's GitHub App as a client's connection (AFK-9812): one installation,
 * on one owner, held by one client. Its credential is the installation it
 * is bound to, never a key: the App's own key stays afk's, and each git call
 * mints a token for that installation and one repo (`git-of-record.ts`). A
 * client's Admin claims an installation through GitHub's checked flow, as
 * the reader App's binding does (`github-binding.ts`), and one bound to
 * another client is refused without naming it (AFK-9808's term 3). Where
 * the App can't run that flow, an Admin at All clients gives it instead.
 */

/** What afk keeps for an installation, in place of a key. */
interface Bound {
  installationId: number;
  owner: string;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function boundOf(credential: Record<string, string>): Bound | null {
  const id = Number(credential.installationId);
  if (!Number.isInteger(id) || id <= 0 || !credential.owner) return null;
  return { installationId: id, owner: credential.owner };
}

/** The refusal where an installation another client holds is asked for: it never names the client (AFK-9808's term 3). */
export const HELD_ELSEWHERE = "That installation of afk's GitHub App is held by another client, so afk can't use it here.";

const INSTALL_FIRST = "Install afk's GitHub App from this row: on GitHub, afk lands through its App, never a key.";

async function requireApp(): Promise<GitHubAppSecret> {
  const app = await readAppReady();
  if (!app) throw new ConnectionRefused("afk has no GitHub App yet: an Admin at All clients creates it in Settings › Apps and integrations.");
  return app;
}

/**
 * The bind: a pending binding the callback filled for afk's GitHub App
 * (taken once, at a write), or the installation a connection already holds
 * (Check). Refuses an installation another client holds.
 */
async function bind(ctx: ConnectionContext, who: Connecting): Promise<Record<string, string>> {
  const owner = (ctx.reach || ctx.place).split("/")[0] ?? "";
  let bound: Bound;
  const state = ctx.credential.binding?.trim();
  if (state) {
    const pending = who.consume ? await takeGitHubBinding(state, who.clientId, who.personId, "landing") : await getGitHubBinding(state);
    if (!pending || pending.app !== "landing" || pending.installationId === null || pending.clientId !== who.clientId || pending.personId !== who.personId) {
      throw new ConnectionRefused("afk's GitHub App isn't installed from this row yet, or the install is more than an hour old: install it again.");
    }
    if (!same(pending.owner, owner)) throw new ConnectionRefused(`The install was on ${pending.owner}, and this connection is ${owner}'s: install it on ${owner}.`);
    bound = { installationId: pending.installationId, owner: pending.owner };
  } else {
    // Only what afk kept for this very connection passes as bound: a request's own words never do.
    const held = who.held ? boundOf(ctx.credential) : null;
    if (!held) {
      const app = await readAppReady();
      throw new ConnectionRefused(app && !app.clientSecret ? GIVE_ONLY : INSTALL_FIRST);
    }
    if (!same(held.owner, owner)) throw new ConnectionRefused(`This connection is bound on ${held.owner}: a connection reaches one installation.`);
    bound = held;
  }
  const holder = await githubInstallationClient(bound.installationId);
  if (holder !== null && holder !== who.clientId) throw new ConnectionRefused(HELD_ELSEWHERE);
  if (who.consume && (await claimGitHubInstallation(bound.installationId, who.clientId, bound.owner)) !== who.clientId) throw new ConnectionRefused(HELD_ELSEWHERE);
  return { installationId: String(bound.installationId), owner: bound.owner };
}

/** Who afk is there: the App, where GitHub still shows the installation on the owner the connection is bound to. */
async function whoAmI(ctx: ConnectionContext) {
  const held = boundOf(ctx.credential);
  if (!held) throw new ConnectionRefused(INSTALL_FIRST);
  if (ctx.clientId) {
    const holder = await githubInstallationClient(held.installationId);
    if (holder !== null && holder !== ctx.clientId) throw new ConnectionRefused(HELD_ELSEWHERE);
  }
  const app = await requireApp();
  const r = await gh<{ account?: { login?: string } }>("GET", `${API}/app/installations/${held.installationId}`, `Bearer ${appJwt(app)}`);
  if (r.status === 404) throw new ConnectionRefused(`afk's GitHub App is no longer installed on ${held.owner}: install it again from this row.`);
  if (r.status !== 200) throw ghError("Reading the installation of afk's GitHub App failed", r);
  const login = r.data?.account?.login ?? "";
  if (!same(login, held.owner)) throw new ConnectionRefused(`That installation of afk's GitHub App is on ${login || "another owner"} now, not ${held.owner}.`);
  return { kind: "app" as const, name: app.slug, lapsesAt: null };
}

export const githubAppAdapter: ConnectionAdapter = {
  tool: "github-app",
  capabilities: { identity: true, confidential: null, publicTracker: null, lapses: false },
  whoAmI,
  bind,
};
