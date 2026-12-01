/**
 * Branch protection for the git of record (AFK-649, ADR 0057), on exactly the
 * repos afk's GitHub App already lands: one ruleset, *afk: main through afk's
 * App* — only the App may update, delete or force-push the default branch.
 * GitHub is a mirror only the App writes, and every repo lands direct
 * (AFK-742), so there is no pull-request ruleset: AFK-742 deleted *afk: held
 * merges need a code owner*, and nothing here makes it again.
 *
 *   npx tsx scripts/git-of-record-rulesets.mts [--afk http://127.0.0.1:2350] [--apply] [--only owner/repo,...] [--owner-bypass] [--reapply]
 *
 * It reads afk's own view (`GET /api/git-of-record?fresh=1`): the App's id and
 * every product repo's route. It never reads the App's key. A repo lands
 * through the App only once opted in, and `--only … --apply` opts the repos
 * it names in first (`POST /api/git-of-record`), so their briefings move
 * before their main is locked. Without `--only` it covers only repos
 * already opted in. It writes with the
 * user's own `gh` login, under afk's Ops policy:
 * - org rulesets on an owner GitHub says is an organization, naming its
 *   repos (never `~ALL`, so a repo joins only by a deliberate re-run);
 * - repo rulesets on a personal account's repos, which it needs (and which
 *   GitHub Free refuses on a private repo).
 * It only ever adds repos to a ruleset, never takes one out or loosens a
 * rule, and it declares every parameter, including the ones it means to
 * leave off, because GitHub's defaults change under it. Without `--apply` it
 * prints what it would do and changes nothing. `--only` narrows it to the
 * repos named, for moving one product at a time. `--owner-bypass` gives the
 * org owner (a repo's admins, on a personal account) a pull-request bypass,
 * as break-glass, once the user has granted it. `--reapply` writes the
 * ruleset whole even where it already names every repo, so a ruleset made
 * before a parameter was declared takes it.
 *
 * A repo a `publish` target names (AFK-1652) is covered too, once the App
 * reaches it: main reaches it only by that delivery, as the App, so the same
 * ruleset locks it. It is never opted in, since nothing lands on it.
 */
import { execFileSync } from "node:child_process";

const MAIN = "afk: main through afk's App";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const apply = args.includes("--apply");
const ownerBypass = args.includes("--owner-bypass");
const reapply = args.includes("--reapply");
const afk = (flag("--afk") ?? "http://127.0.0.1:2350").replace(/\/+$/, "");
const only = flag("--only")?.split(",").map((s) => s.trim().toLowerCase());

type Route = "app-main" | "own";
type View = {
  app: { appId: number; slug: string } | null;
  repos: { github: string; reached: boolean; listed: boolean; route: Route; routeIfOptedIn: Route }[];
  published?: { github: string; target: string; reached: boolean }[];
  error: string | null;
};

async function look(): Promise<View> {
  const res = await fetch(`${afk}/api/git-of-record?fresh=1`);
  if (!res.ok) throw new Error(`afk answered ${res.status} at ${afk}/api/git-of-record`);
  const view = (await res.json()) as View;
  if (view.error) throw new Error(`afk couldn't read GitHub: ${view.error}`);
  if (!view.app) throw new Error("afk has no GitHub App yet; create it from Settings first");
  return view;
}

let view = await look();
const appId = view.app!.appId;

// A repo `--only` names moves onto the App first, so its briefings say
// push_main before its main is locked.
const toOptIn = only ? view.repos.filter((r) => only.includes(r.github.toLowerCase()) && r.reached && !r.listed) : [];
if (toOptIn.length > 0) {
  if (apply) {
    const res = await fetch(`${afk}/api/git-of-record`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repos: toOptIn.map((r) => r.github) }),
    });
    if (!res.ok) throw new Error(`afk refused to opt in ${toOptIn.map((r) => r.github).join(", ")}: ${await res.text()}`);
    console.log(`did opt in ${toOptIn.map((r) => r.github).join(", ")}`);
    view = await look();
  } else {
    console.log(`would opt in ${toOptIn.map((r) => r.github).join(", ")}`);
  }
}

/** owner → the repos the App lands (or would, once opted in). */
const byOwner = new Map<string, string[]>();
for (const raw of view.repos) {
  const r = apply ? raw : { ...raw, route: toOptIn.includes(raw) ? raw.routeIfOptedIn : raw.route };
  if (r.route === "own") continue;
  if (only && !only.includes(r.github.toLowerCase())) continue;
  const [owner, repo] = r.github.split("/");
  if (!byOwner.has(owner)) byOwner.set(owner, []);
  byOwner.get(owner)!.push(repo);
}
// A published repo's main moves only by its delivery, as the App (AFK-1652).
for (const p of view.published ?? []) {
  if (!p.reached) {
    console.log(`${p.github}: afk's App doesn't reach it yet, so publish target ${p.target}'s repo gets no ruleset`);
    continue;
  }
  if (only && !only.includes(p.github.toLowerCase())) continue;
  const [owner, repo] = p.github.split("/");
  if (!byOwner.has(owner)) byOwner.set(owner, []);
  if (!byOwner.get(owner)!.includes(repo)) byOwner.get(owner)!.push(repo);
}
if (byOwner.size === 0) {
  console.log("No repo lands through afk's App yet, so no ruleset is set.");
  process.exit(0);
}

function gh(method: string, path: string, body?: unknown): unknown {
  const out = execFileSync("gh", ["api", "--method", method, path, ...(body ? ["--input", "-"] : [])], {
    input: body ? JSON.stringify(body) : undefined,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  return out.trim() ? JSON.parse(out) : null;
}

type Actor = { actor_id: number; actor_type: string; bypass_mode: string };
type Spec = { name: string; rules: unknown[]; bypass: (org: boolean) => Actor[] };

// The owner's break-glass: an org's owners, or a repo's admins (role 5).
const breakGlass = (org: boolean): Actor[] =>
  ownerBypass
    ? [org ? { actor_id: 1, actor_type: "OrganizationAdmin", bypass_mode: "pull_request" } : { actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "pull_request" }]
    : [];

const SPEC: Spec = {
  name: MAIN,
  rules: [
    { type: "update", parameters: { update_allows_fetch_and_merge: false } },
    { type: "deletion" },
    { type: "non_fast_forward" },
  ],
  bypass: (org) => [{ actor_id: appId, actor_type: "Integration", bypass_mode: "always" }, ...breakGlass(org)],
};

const ref = { include: ["~DEFAULT_BRANCH"], exclude: [] as string[] };

type Ruleset = { id: number; name: string; conditions?: { repository_name?: { include?: string[] } } };

function step(what: string, act: () => void) {
  if (!apply) return console.log(`would ${what}`);
  try {
    act();
    console.log(`did ${what}`);
  } catch (e) {
    console.log(`FAILED to ${what}: ${String((e as { stderr?: string }).stderr ?? e).trim()}`);
    process.exitCode = 1;
  }
}

function orgRuleset(owner: string, spec: Spec, repos: string[]) {
  const existing = (gh("GET", `/orgs/${owner}/rulesets`) as Ruleset[]).find((r) => r.name === spec.name);
  const had = existing
    ? ((gh("GET", `/orgs/${owner}/rulesets/${existing.id}`) as Ruleset).conditions?.repository_name?.include ?? [])
    : [];
  const include = [...new Set([...had, ...repos])].sort();
  if (existing && include.length === had.length && !ownerBypass && !reapply) {
    console.log(`${owner}: "${spec.name}" already names ${repos.join(", ")}`);
    return;
  }
  const body = {
    name: spec.name,
    target: "branch",
    enforcement: "active",
    bypass_actors: spec.bypass(true),
    conditions: { ref_name: ref, repository_name: { include, exclude: [], protected: false } },
    rules: spec.rules,
  };
  if (existing) step(`set ${owner}'s "${spec.name}" to name ${include.join(", ")}`, () => gh("PUT", `/orgs/${owner}/rulesets/${existing.id}`, body));
  else step(`create ${owner}'s "${spec.name}" naming ${include.join(", ")}`, () => gh("POST", `/orgs/${owner}/rulesets`, body));
}

function repoRuleset(owner: string, repo: string, spec: Spec) {
  let rulesets: Ruleset[];
  try {
    rulesets = gh("GET", `/repos/${owner}/${repo}/rulesets`) as Ruleset[];
  } catch (e) {
    // GitHub Free refuses rulesets on a private repo: say so, and go on.
    console.log(`${owner}/${repo}: no ruleset possible: ${String((e as { stderr?: string }).stderr ?? e).trim().split("\n")[0]}`);
    return;
  }
  const existing = rulesets.find((r) => r.name === spec.name);
  if (existing && !ownerBypass && !reapply) {
    console.log(`${owner}/${repo}: already has "${spec.name}"`);
    return;
  }
  const body = {
    name: spec.name,
    target: "branch",
    enforcement: "active",
    bypass_actors: spec.bypass(false),
    conditions: { ref_name: ref },
    rules: spec.rules,
  };
  if (existing) step(`set ${owner}/${repo}'s "${spec.name}"`, () => gh("PUT", `/repos/${owner}/${repo}/rulesets/${existing.id}`, body));
  else step(`create ${owner}/${repo}'s "${spec.name}"`, () => gh("POST", `/repos/${owner}/${repo}/rulesets`, body));
}

for (const [owner, repos] of byOwner) {
  const { type } = gh("GET", `/users/${owner}`) as { type: string };
  if (type === "Organization") orgRuleset(owner, SPEC, repos);
  else for (const repo of repos) repoRuleset(owner, repo, SPEC);
}
