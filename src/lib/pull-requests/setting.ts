import { PULL_REQUEST_MERGES, PULL_REQUEST_METHODS, type Product, type ProductRepo, type PullRequestMode } from "../domain/products";
import type { HostRoute } from "../git-hosts";
import { landReach } from "../connections/app-routes";
import { installations, NO_APP, readAppReady, type RecordRoute } from "../git-of-record";
import { isPlatformProduct } from "../history/reach";
import { appPullHost, github, mainRules, pullHostOf, type MainRules, type PullHost } from "./github";
import { mergeWhen, methodWords } from "./record";

/**
 * Whether a repo may land through pull requests on the client's own GitHub
 * (AFK-10411), and the words that say so. The setting itself is
 * `product_repos.pull_requests`, written by `update_repo` on an Accept and
 * by an Admin's `PATCH /api/products/<id>/repos`; the Security standard's
 * *Delivery and landing gates* (AFK-10392) sets its terms.
 */

/** The default mode, which R2 built. */
export const CHECKS_BY_REBASE: PullRequestMode = { merge: "checks", method: "rebase" };

/** A mode as the Inbox item's value blocks show it. */
export function modeWords(mode: PullRequestMode | null): string | null {
  if (!mode) return null;
  return `merge ${mergeWhen(mode.merge, mode.method)}`;
}

/** Refused where `merge: auto` meets a repo that doesn't allow auto-merge (AFK-10417). */
export function autoMergeOffWords(repo: string): string {
  return `${repo} doesn't allow auto-merge on GitHub, so afk can't turn it on: allow it in the repo's settings there, or choose merge: checks or rules`;
}

/** Refused where main's merge queue merges by another method than the one asked (AFK-10372's answer on AFK-10417). */
export function queueMethodWords(repo: string, queue: string, method: string): string {
  return `main on GitHub needs a merge queue for ${repo}, and the queue merges by ${methodWords(queue)}, not ${methodWords(method)}: a queue merges by its own method, so set main's merge queue on GitHub to merge by ${methodWords(method)}, or choose method: ${queue}`;
}

/** Refused where GitHub says the repo doesn't allow the method (AFK-10416), in the words GitHub refuses such a merge with. */
export function methodOffWords(repo: string, method: string): string {
  const said = { merge: "Merge commits are not allowed on this repository.", squash: "Squash merges are not allowed on this repository.", rebase: "Rebase merges are not allowed on this repository." }[method] ?? `${method} merges are not allowed on this repository.`;
  return `GitHub says of ${repo}: ${said} Allow it in the repo's settings there, or choose another method`;
}

/** Refused where a ruleset on main leaves the method out (AFK-12366), naming the ruleset, by its id where GitHub gave no name. */
export function rulesetMethodWords(repo: string, method: string, ruleset: { id: number; source: string; name: string | null }): string {
  const named = ruleset.name ? `ruleset "${ruleset.name}"` : `ruleset ${ruleset.id}`;
  return `GitHub's ${named} on ${ruleset.source} doesn't allow merging ${repo}'s main by ${methodWords(method)}: allow ${methodWords(method)} in that ruleset on GitHub, or choose another method`;
}

/** Why main on GitHub refuses `method`: a ruleset leaving it out, named, or the repo's own setting, in GitHub's words; null where neither says so. */
async function methodRefusal(host: PullHost, repo: string, method: PullRequestMode["method"], rules: MainRules): Promise<string | null> {
  const limited = rules.limitedBy?.[method];
  if (limited) return rulesetMethodWords(repo, method, { ...limited, name: await rulesetName(host, limited.id) });
  return rules.methods[method] === false ? methodOffWords(repo, method) : null;
}

/** A ruleset's name, read once as the setting is judged, or null where GitHub refuses it: the repo's own, or one its organization or enterprise applies. */
async function rulesetName(host: PullHost, id: number): Promise<string | null> {
  try {
    return (await github<{ name?: string } | null>(host, "GET", `/rulesets/${id}?includes_parents=true`))?.name || null;
  } catch {
    return null;
  }
}

/** Two modes alike, nulls included. */
export function sameMode(a: PullRequestMode | null, b: PullRequestMode | null): boolean {
  return (a?.merge ?? null) === (b?.merge ?? null) && (a?.method ?? null) === (b?.method ?? null);
}

/** The refusal beside a push branch or a release branch, from either side. */
export function besideBranchWords(repo: string, branch: string): string {
  return `${repo} pushes to ${branch} instead of main. Clear that first: a repo lands through pull requests or pushes a branch of its own, never both.`;
}

export { besidePullRequestsWords } from "./record";

export const OWN_PRODUCT_WORDS = "afk's own repos land straight onto main, never through pull requests.";

/** Refused while afk's main holds commits main on GitHub lacks (Decided 12 of AFK-10372's plan). */
export function aheadWords(repo: string, count: number, branch: string | null): string {
  return `afk's main has ${count} commit${count === 1 ? "" : "s"} that main on GitHub lacks, on ${branch ?? "afk's main"}. Once they are merged into main there, ${repo} can land through pull requests.`;
}

/** What an installation of afk's App must grant for a repo to land through pull requests as the App (AFK-10418), as GitHub names each permission. */
export const APP_PULL_PERMISSIONS = [
  { key: "pull_requests", name: "Pull requests", needs: "write" },
  { key: "checks", name: "Checks", needs: "read" },
  { key: "statuses", name: "Commit statuses", needs: "read" },
] as const;

/** The permissions an installation's grant lacks for the mode, each with what it holds: none where it grants them all. */
export function appPullLacks(granted: Record<string, string> | undefined): { name: string; needs: string; holds: string | null }[] {
  const rank = (level: string | undefined) => (level === "write" || level === "admin" ? 2 : level === "read" ? 1 : 0);
  return APP_PULL_PERMISSIONS.filter((p) => rank(granted?.[p.key]) < rank(p.needs)).map((p) => ({ name: p.name, needs: p.needs, holds: granted?.[p.key] ?? null }));
}

/** Refused where the installation lacks a permission the mode needs, naming each. */
export function appLacksWords(repo: string, owner: string, lacks: { name: string; needs: string; holds: string | null }[]): string {
  const each = lacks.map((l) => `${l.name} (${l.needs}), where it holds ${l.holds ? `${l.name} (${l.holds})` : "none"}`);
  const list = each.length === 1 ? each[0] : `${each.slice(0, -1).join("; ")}; and ${each.at(-1)}`;
  return `afk's GitHub App on ${owner} lacks ${list}. ${repo} lands through pull requests as the App only where its installation grants Pull requests (write), Checks (read) and Commit statuses (read): ${owner}'s owner grants them on the App's installation in GitHub first`;
}

/** What the refusal reads, so a test stands in for the network and the lander. */
export interface ModeReads {
  /** The route the lander takes to the repo's git of record. */
  route(product: Product, repo: ProductRepo): Promise<RecordRoute>;
  /** The product's land routes through its client's connections. */
  routes(product: Product): Promise<HostRoute[]>;
  /** How many commits afk's main holds that main on GitHub lacks. */
  ahead(product: Product, repo: ProductRepo): Promise<number>;
  /** Main's rules on GitHub: auto-merge and each merge method allowed, its merge queue. */
  rules?(host: PullHost): Promise<MainRules>;
  /** Where the App lands the repo (AFK-10418): its host, and what its installation grants, as GitHub lists it. */
  app?(product: Product, repo: ProductRepo): Promise<{ host: PullHost; permissions: Record<string, string> | undefined }>;
}

/** The lander's reads, loaded only when a setting is judged, so a route that writes the setting doesn't bundle the lander. */
async function realReads(): Promise<ModeReads> {
  const [{ recordRouteOf, aheadOfRecord }, { readLandRoutes }] = await Promise.all([import("../lander"), import("../connections/land-routes")]);
  return { route: recordRouteOf, routes: readLandRoutes, ahead: aheadOfRecord, app: appReads };
}

/** The App's host on a repo, and its installation's grant read fresh from GitHub, since an owner grants a permission there at any time. */
async function appReads(_product: Product, repo: ProductRepo): Promise<{ host: PullHost; permissions: Record<string, string> | undefined }> {
  const app = await readAppReady();
  if (!app) throw new Error(NO_APP);
  const reach = await landReach(repo);
  const installs = await installations({ app, fresh: true });
  return { host: appPullHost(reach, app.name), permissions: installs.find((i) => i.id === reach.installationId)?.permissions };
}

/**
 * Why `repo` may not land through pull requests as `mode`, or null where it
 * may: never on afk's own product, only on afk's lander with its push on,
 * only through a token connection on github.com or a GitHub Enterprise host
 * whose API answers for the repo, or through afk's App on an installation
 * granting Pull requests (write), Checks (read) and Commit statuses (read), never by a method GitHub says the repo
 * or a ruleset on main doesn't allow, never while afk's main holds commits main on GitHub lacks,
 * and never beside a push branch or a release branch.
 */
export async function pullRequestsRefusal(product: Product, repo: ProductRepo, mode: PullRequestMode, reads?: ModeReads): Promise<string | null> {
  if (!PULL_REQUEST_MERGES.includes(mode.merge)) return `afk merges a pull request by its checks (merge: checks), by GitHub's rules alone (rules) or through GitHub's auto-merge (auto), not ${String(mode.merge)}`;
  if (!PULL_REQUEST_METHODS.includes(mode.method)) return `afk merges a pull request by rebase (method: rebase), squash (squash) or a merge commit (merge), not ${String(mode.method)}`;
  if (isPlatformProduct(product)) return OWN_PRODUCT_WORDS;
  if (!repo.lander) return `${repo.name} isn't on afk's lander, so nothing would open its pull requests: put it on the lander first`;
  if (!repo.autoPush) return `${repo.name} holds its push for a person, so afk writes nothing on its git of record: switch auto_push on first`;
  const r = reads ?? (await realReads());
  const route = await r.route(product, repo);
  if (route === "own") {
    return `${repo.name} reaches its git of record through its own remote, through no connection of afk's: a repo lands through pull requests only through afk's GitHub App or a token connection on github.com or a GitHub Enterprise host`;
  }
  let host: PullHost;
  try {
    if (route === "app-main") {
      // Through afk's App (AFK-10418), only where the installation grants what the mode calls, which its owner grants on GitHub.
      const app = await (r.app ?? appReads)(product, repo);
      const lacks = appPullLacks(app.permissions);
      if (lacks.length > 0) return appLacksWords(repo.name, app.host.owner, lacks);
      host = app.host;
    } else host = pullHostOf(repo, await r.routes(product));
  } catch (e) {
    return `${(e as Error).message}`;
  }
  // The branch pull requests merge into: GitHub's default branch, which every repo it answers for names.
  let base: string | null = null;
  try {
    base = (await github<{ default_branch?: string } | null>(host, "GET", ""))?.default_branch || null;
  } catch (e) {
    return `${host.hostName} didn't answer for ${host.path} as GitHub does at ${host.api}, so afk can't open pull requests there: ${(e as Error).message}`;
  }
  // What main on GitHub asks of a merge (AFK-10417): a merge queue's own method, and auto-merge allowed where afk would turn it on.
  let rules: MainRules;
  try {
    if (!base) throw new Error(`GitHub named no default branch for ${host.path}`);
    const branch = base;
    rules = await (r.rules ?? ((h: PullHost) => mainRules(h, branch)))(host);
  } catch (e) {
    return `afk couldn't read main's rules on GitHub for ${host.path}: ${(e as Error).message}`;
  }
  const methodOff = await methodRefusal(host, repo.name, mode.method, rules);
  if (methodOff) return methodOff;
  if (rules.queue && rules.queue.method !== mode.method) return queueMethodWords(repo.name, rules.queue.method, mode.method);
  if (mode.merge === "auto" && !rules.queue && !rules.autoMerge) return autoMergeOffWords(repo.name);
  const ahead = await r.ahead(product, repo).catch((e: unknown) => {
    throw new Error(`afk couldn't read main on GitHub to compare it with afk's: ${(e as Error).message}`);
  });
  if (ahead > 0) return aheadWords(repo.name, ahead, repo.pushBranch);
  if (repo.pushBranch) return besideBranchWords(repo.name, repo.pushBranch);
  if (repo.releaseBranch) return besideBranchWords(repo.name, repo.releaseBranch);
  return null;
}
