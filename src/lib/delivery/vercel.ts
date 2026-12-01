import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { ChangeItem } from "../domain/declared-tools";
import type { ProductRepo } from "../domain/products";
import type { VercelTargetSpec } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { archive, WHOLE_REPO } from "./delivery-job";
import { must, run, tool } from "./exec";
import { waitHealthy } from "./health";
import { deliveryToken } from "./secrets";
import { readConnectionCredential } from "../connections/credential";
import { identityLine } from "../connections/check";
import { connectionLabel } from "../connections/place";
import { readVercelToken, vercelTokenOf } from "../connections/vercel";
import { deliverUseOf, writeDeliverUses } from "../store/bound/connections";
import { listDeliveries } from "../store/bound/deliveries";
import { vercelInstallationOf } from "../store/bound/vercel";
import type { ClientConnectionRow } from "../store/connections";
import { vercelStubFetch } from "./vercel-stub";
import type { DeliveryContext, TargetAdapter } from "./types";
import { MAIN_UNREAD, mainNameOf } from "../main-ref";

/**
 * A Vercel project's environment, as a delivery (AFK-6274, ADR 0064's
 * seventh kind): a `vercel` target. afk reaches Vercel with the token of the
 * client's connection to the team, through the target's `deliver` use
 * (AFK-9817): afk's integration's installation, or a person's token held to
 * that team. A target the boot's move hasn't reached yet still reads the
 * delivery secret its declaration names. afk uploads the
 * version's files from afk's remote rather than having Vercel fetch them, so
 * Vercel builds exactly the commit the chain judged.
 *
 * - **Evaluate** reads the project by the team's slug and its name, and pins
 *   Vercel's ids for both. It refuses an environment the project lacks; a
 *   project a Git push could still deploy, unless `vercel.json` at the
 *   version sets `git.deploymentEnabled: false`; and, on production, a
 *   project whose production domains don't follow new builds (pinned, as a
 *   rollback leaves them), unless production serves the commit afk's last
 *   delivery there left, so the pin is afk's own (AFK-11015). The change set
 *   is the build (`vercel`, the environment from the commit it serves to the
 *   version, with the commits it carries), `vercel.json`'s diff
 *   (`vercel-config`), and the names, never the values, of the environment's
 *   variables added or changed since the build it serves was made
 *   (`vercel-env`), which the new build takes. Which commit it serves is read
 *   off the deployment's `meta.afkCommit`, and which deployment from
 *   Vercel's record of the environment (`serving`). A rollback on production
 *   (`earlierBuild`) pins the newest READY production build afk made of the
 *   version for this target whose delivery ended `delivered` (AFK-12324),
 *   where no variable of production changed since it was made, and serves
 *   it again with no rebuild.
 * - **Execute** refuses where an id differs from the one pinned. A rollback
 *   to an earlier build calls Vercel's rollback on it, which leaves
 *   production's domains pinned to it until the next delivery promotes a
 *   build. Otherwise it uploads the tree at the version (its `directory`
 *   alone, less what `.vercelignore` names) and creates the deployment,
 *   `meta` naming the commit and the delivery, `gitMetadata` the commit.
 *   Vercel leaves a build from uploaded files an empty
 *   `VERCEL_GIT_COMMIT_SHA`, so `AFK_COMMIT_SHA` gives it the commit, at
 *   build and at runtime. On production the build is staged
 *   (`autoAssignCustomDomains: false`), and execute waits for READY and
 *   promotes it, so production gets the build that was made, never another.
 *   It is resumable: a restarted execute finds that deployment by the
 *   delivery's id rather than making another, and a promote Vercel answers
 *   409, as the build production already serves, is done.
 * - **Verify** waits for READY, failing on ERROR with the build's last lines;
 *   reads that the environment serves that deployment, waiting since Vercel
 *   applies a promote or a rollback only after it has answered (AFK-8349);
 *   then waits for `health`.
 *
 * Which of Vercel's endpoints answer what is from its documentation as read
 * on 10 Nov 2026; AFK-6277's live delivery confirms or corrects each. Where
 * an environment's serving build can't be read, evaluate refuses rather than
 * guesses. `stub://vercel` is the tier's and the suite's stand-in
 * (`vercel-stub.ts`).
 */

/** How long a build may take to be ready. */
const BUILD_MS = 45 * 60_000;
/** How long a ready build may take to be what the environment serves. */
const SERVE_MS = 3 * 60_000;
/**
 * How many files upload at once: what bounds a delivery's time to upload
 * a large tree against Vercel's rate on POST /v2/files, which afk doesn't
 * read. Past Vercel's rate it answers 429, which fails the delivery in words
 * naming it (`Vercel answered 429 to POST /v2/files`), never silently. afk's
 * own Vercel deliveries upload 7 files (24 Nov 2026, AFK-8998), so none has
 * yet met it: a 429 is the reading that would move it.
 */
const UPLOADS = 8;
/**
 * How many of a version's READY production builds for the target a rollback
 * reads, newest first, for one afk delivered (AFK-12324): one page of
 * Vercel's deployments list, read once at evaluate, which bounds that call
 * and the answer evaluate holds. A build newer than the delivered one is a
 * staged build of the same commit whose delivery never ended delivered, one
 * per failed promote of that commit to that target, so 20 leaves room for
 * far more failed promotes of one commit than afk has seen. Reaching it costs
 * only a fresh staged build and its promote, the fallback where Vercel holds
 * no build at all.
 */
const EARLIER_BUILDS = 20;
/** How many of a build's commits its change set lists by name, as a publication's does. */
const LISTED_COMMITS = 200;
/** The variable a build afk delivers reads its commit from, at build and at runtime. */
export const COMMIT_VARIABLE = "AFK_COMMIT_SHA";

/** How many of a failed build's last lines the delivery's output carries. */
const BUILD_TAIL = 30;

type Fetch = typeof fetch;
let fetchImpl: Fetch = (...a) => fetch(...a);
let sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The suite's Vercel and a clock that doesn't wait; null for the real ones. */
export function setVercelForTests(f: Fetch | null, wait?: (ms: number) => Promise<unknown>): void {
  fetchImpl = f ?? ((...a) => fetch(...a));
  sleep = wait ? async (ms) => void (await wait(ms)) : (ms) => new Promise((r) => setTimeout(r, ms));
}

const specOf = (ctx: DeliveryContext): VercelTargetSpec => {
  if (ctx.target.spec.kind !== "vercel") throw new Error(`${ctx.target.name} is not a Vercel target`);
  return ctx.target.spec;
};

function repoOf(ctx: DeliveryContext, name: string): ProductRepo {
  const repo = ctx.product.repos.find((r) => r.name === name);
  if (!repo) throw new Error(`${ctx.product.name} has no repo ${name}, which ${ctx.target.name} uploads`);
  return repo;
}

interface Api {
  get<T>(p: string, query?: Record<string, string>): Promise<T>;
  post<T>(p: string, body: unknown, query?: Record<string, string>): Promise<T>;
  upload(sha: string, bytes: Buffer, teamId: string): Promise<void>;
}

/**
 * The token a target delivers with (AFK-9817): its `deliver` use's
 * connection's, written first where the client has a connection to the team
 * and the use is missing, else the delivery secret its declaration names.
 * Every call through a connection must name the team it is held to.
 * Refuses a use whose connection reaches another team, and a target with
 * neither.
 */
export async function vercelCredential(ctx: Pick<DeliveryContext, "product" | "target">): Promise<{ token: string; teamId: string | null; source: string }> {
  const spec = specOf(ctx as DeliveryContext);
  let found = await deliverUseOf(ctx.product.id, ctx.target.name);
  if (!found && (await writeDeliverUses(ctx.product.clientId))) found = await deliverUseOf(ctx.product.id, ctx.target.name);
  if (found) {
    const label = found.connection.name ?? connectionLabel("vercel", found.connection.reach);
    if (found.connection.reach !== spec.team) throw new Error(`${ctx.target.name} delivers to Vercel team ${spec.team}, and the connection it goes through, ${label}, reaches ${found.connection.reach}`);
    const token = vercelTokenOf(await readConnectionCredential(found.connection.credentialRef));
    if (!token) throw new Error(`the client's connection ${label} holds no token: an Admin of the client checks it in Settings › Connections`);
    return { token, teamId: await heldTeamId(found.connection, token), source: `the client's connection ${label}, ${identityLine(found.connection.identity)}` };
  }
  if (spec.credential) return { token: await deliveryToken(spec.credential), teamId: null, source: `the delivery secret ${spec.credential}, since the client has no connection to Vercel team ${spec.team}` };
  throw new Error(`${ctx.product.name}'s client has no connection to Vercel team ${spec.team}: an Admin of the client connects it in Settings › Connections`);
}

/**
 * The id of the team a connection holds its token to: afk's integration's
 * installation's, as its row keeps it; a person's token's, read again
 * through it, which also refuses a token that no longer reaches the team.
 */
async function heldTeamId(connection: ClientConnectionRow, token: string): Promise<string> {
  if (connection.identity.kind === "integration") {
    const inst = await vercelInstallationOf(connection.id);
    if (inst) return inst.teamId;
  }
  try {
    return (await readVercelToken(token, connection.reach)).teamId;
  } catch (e) {
    throw new Error(`the client's connection ${connection.name ?? connectionLabel("vercel", connection.reach)} was refused: ${(e as Error).message}`);
  }
}

/**
 * Refuses a call that doesn't name the one team a connection's token is held
 * to (AFK-9817): by id, or by slug where the project is read by name.
 */
function heldToTeam(teamId: string | null, team: string, p: string, query: Record<string, string>): void {
  if (!teamId) return;
  if (query.teamId === teamId || (query.teamId === undefined && query.slug === team)) return;
  throw new Error(`afk holds this Vercel token to team ${team}, and the call ${p} named ${query.teamId ?? query.slug ?? "no team"}, so it wasn't made`);
}

async function api(ctx: DeliveryContext): Promise<Api> {
  const spec = specOf(ctx);
  const stubbed = spec.api.startsWith("stub://");
  if (stubbed && process.env.AFK_TIER !== "1" && !process.env.VITEST) throw new Error(`${spec.api} is the integration tier's stand-in for Vercel, and this afk is not the tier`);
  const { token, teamId, source } = await vercelCredential(ctx);
  // Which token this step reaches Vercel with, so a delivery's output says whether it went through the client's connection (AFK-9817).
  ctx.log(`Vercel token: ${source}`);
  const doFetch: Fetch = stubbed ? vercelStubFetch : fetchImpl;
  const base = spec.api.replace(/\/+$/, "");
  const call = async <T>(method: string, p: string, query: Record<string, string>, body?: BodyInit, headers: Record<string, string> = {}): Promise<T> => {
    heldToTeam(teamId, spec.team, p, query);
    const qs = new URLSearchParams(query).toString();
    const res = await doFetch(`${base}${p}${qs ? `?${qs}` : ""}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/json", ...headers },
      body,
      signal: AbortSignal.timeout(120_000),
    });
    const text = await res.text();
    if (!res.ok) {
      let said = text.slice(0, 500);
      try {
        const e = (JSON.parse(text) as { error?: { code?: string; message?: string } }).error;
        if (e) said = [e.code, e.message].filter(Boolean).join(": ");
      } catch {}
      throw new Error(`Vercel answered ${res.status} to ${method} ${p}: ${said}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  };
  return {
    get: (p, query = {}) => call("GET", p, query),
    post: (p, body, query = {}) => call("POST", p, query, JSON.stringify(body), { "content-type": "application/json" }),
    upload: async (sha, bytes, teamId) =>
      void (await call("POST", "/v2/files", { teamId }, new Uint8Array(bytes), { "content-type": "application/octet-stream", "x-vercel-digest": sha, "content-length": String(bytes.length) })),
  };
}

interface Project {
  id: string;
  accountId: string;
  link?: { type?: string } | null;
  autoAssignCustomDomains?: boolean;
  targets?: { production?: { id?: string } | null } | null;
}

interface Listed {
  uid: string;
  readyState?: string;
  state?: string;
  meta?: Record<string, string>;
  createdAt: number;
}

/** The project by the team's slug and its name: what pins both ids. */
const projectBySlug = (a: Api, spec: VercelTargetSpec) => a.get<Project>(`/v9/projects/${encodeURIComponent(spec.project)}`, { slug: spec.team });

/** Refuse where the team or project Vercel names now isn't the one evaluate pinned, as after a rename and another made in its name. */
async function pinnedProject(a: Api, spec: VercelTargetSpec, pins: Record<string, string>): Promise<Project> {
  const project = await projectBySlug(a, spec);
  if (project.accountId !== pins.teamId) throw new Error(`Vercel's team ${spec.team} is ${project.accountId} now, not ${pins.teamId} as evaluated: nothing was deployed somewhere else; evaluate again`);
  if (project.id !== pins.projectId) throw new Error(`Vercel's project ${spec.team}/${spec.project} is ${project.id} now, not ${pins.projectId} as evaluated: nothing was deployed somewhere else; evaluate again`);
  return project;
}

/** The custom environment's id, or "production"; refused where the project has no such environment. */
async function environmentId(a: Api, spec: VercelTargetSpec, project: Project): Promise<string> {
  if (spec.environment === "production") return "production";
  const res = await a.get<{ environments?: { id: string; slug: string }[] }>(`/v9/projects/${project.id}/custom-environments`, { teamId: project.accountId });
  const envs = res.environments ?? [];
  const env = envs.find((e) => e.slug === spec.environment);
  if (!env) {
    throw new Error(
      `Vercel's project ${spec.team}/${spec.project} has no environment ${spec.environment}; it has production${envs.length ? ` and ${envs.map((e) => e.slug).join(", ")}` : " alone"}. Make it in Vercel, or declare the target at one it has`,
    );
  }
  return env.id;
}

interface Deployment {
  id: string;
  readyState?: string;
  meta?: Record<string, string>;
  createdAt: number;
  customEnvironment?: { id?: string; slug?: string } | null;
}

/**
 * How many pages of the project's READY builds, 100 a page, the fallback
 * reads for one of the environment's own: what bounds an evaluation's reads
 * of Vercel, five calls. Past them it refuses in words naming the 500 it
 * read (AFK-8998), never as an environment that serves nothing.
 */
const LISTED_PAGES = 5;

/**
 * The deployment the environment serves now, or null where it serves none
 * yet, and how that was read (AFK-7037). Production's is the project's
 * `targets.production`. A custom environment's is Vercel's record of the
 * environment: its `currentDeploymentAliases`, the first resolved to its
 * deployment. Where it has no alias, as one with no domain of its own may
 * not, it is the newest READY build whose `customEnvironment.id` names it,
 * which can't tell a build that took the environment from one that didn't.
 * The deployments list takes no environment, and ignores a
 * `customEnvironmentId`, so it is never filtered by one.
 */
async function serving(a: Api, spec: VercelTargetSpec, project: Project, env: string): Promise<{ now: Listed | null; how: string }> {
  const teamId = project.accountId;
  const listed = (d: Deployment): Listed => ({ uid: d.id, readyState: d.readyState, meta: d.meta, createdAt: d.createdAt });
  if (env === "production") {
    const id = project.targets?.production?.id;
    if (!id) return { now: null, how: "the project's production record" };
    return { now: listed(await a.get<Deployment>(`/v13/deployments/${id}`, { teamId })), how: "the project's production record" };
  }
  const record = await a.get<{ currentDeploymentAliases?: string[] }>(`/v9/projects/${project.id}/custom-environments/${env}`, { teamId });
  const alias = record.currentDeploymentAliases?.[0];
  if (alias) {
    const found = await a.get<{ deploymentId?: string | null }>(`/v4/aliases/${encodeURIComponent(alias)}`, { teamId });
    if (!found.deploymentId) throw new Error(`Vercel's alias ${alias} of ${spec.team}/${spec.project} ${spec.environment} names no deployment, so what a delivery would change there can't be read`);
    const d = await a.get<Deployment>(`/v13/deployments/${found.deploymentId}`, { teamId });
    const of = d.customEnvironment?.id;
    if (of && of !== env) throw new Error(`Vercel's alias ${alias} of ${spec.team}/${spec.project} ${spec.environment} points at ${d.id}, a build of environment ${d.customEnvironment?.slug ?? of}, so what ${spec.environment} serves can't be read`);
    return { now: listed(d), how: `its alias ${alias}` };
  }
  const how = `no alias, so its newest READY build`;
  let until: string | undefined;
  for (let page = 0; page < LISTED_PAGES; page++) {
    const res = await a.get<{ deployments?: (Listed & { customEnvironment?: { id?: string } | null })[]; pagination?: { next?: number | null } }>("/v6/deployments", {
      teamId,
      projectId: project.id,
      state: "READY",
      limit: "100",
      ...(until ? { until } : {}),
    });
    if (!Array.isArray(res.deployments)) throw new Error(`Vercel didn't list what ${spec.team}/${spec.project} ${spec.environment} serves, so what a delivery would change there can't be read`);
    const own = res.deployments.filter((d) => d.customEnvironment?.id === env && (d.readyState ?? d.state) === "READY").sort((x, y) => y.createdAt - x.createdAt)[0];
    if (own) return { now: { uid: own.uid, readyState: own.readyState, meta: own.meta, createdAt: own.createdAt }, how };
    if (!res.pagination?.next) return { now: null, how };
    until = String(res.pagination.next);
  }
  throw new Error(`Vercel lists no READY build of ${spec.team}/${spec.project} ${spec.environment} among the project's newest ${LISTED_PAGES * 100}, and the environment has no alias, so what it serves can't be read`);
}

/** A file in the repo at a commit, or null where it isn't there. */
async function fileAt(git: string, commit: string, file: string): Promise<string | null> {
  const r = await run(tool("git"), ["show", `${commit}:${file}`], { cwd: git });
  return r.ok ? r.stdout : null;
}

type VercelJson = Record<string, unknown>;

async function vercelJson(git: string, commit: string, spec: VercelTargetSpec): Promise<VercelJson> {
  const file = spec.directory ? `${spec.directory}/vercel.json` : "vercel.json";
  const text = await fileAt(git, commit, file);
  if (text === null) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as VercelJson;
  } catch {}
  throw new Error(`${file} at ${commit.slice(0, 7)} isn't a JSON object, so Vercel would refuse it too`);
}

/** Whether a push to the project's Git link would still deploy it: `git.deploymentEnabled: false` at the version stops it. */
const pushDeploys = (config: VercelJson) => (config.git as { deploymentEnabled?: unknown } | undefined)?.deploymentEnabled !== false;

type Header = { source: string; key: string; value: string };

function headersOf(config: VercelJson): Header[] {
  const out: Header[] = [];
  for (const h of (Array.isArray(config.headers) ? config.headers : []) as { source?: string; headers?: { key?: string; value?: string }[] }[]) {
    for (const kv of h.headers ?? []) out.push({ source: String(h.source ?? ""), key: String(kv.key ?? ""), value: String(kv.value ?? "") });
  }
  return out;
}

const rewritesOf = (config: VercelJson) =>
  ((Array.isArray(config.rewrites) ? config.rewrites : []) as { source?: string; destination?: string }[]).map((r) => `${r.source ?? ""} to ${r.destination ?? ""}`);

/**
 * `vercel.json`'s diff between two commits, as lines a person and the gate
 * read (`deliveryDangers` in `gate.ts` reads its two forms, and `routes`): a header
 * removed or changed (`- header <Name> at <source>: <value>`, then `+` for
 * what it becomes), a rewrite removed or added (`- rewrite <source> to
 * <destination>`, `+ …`), and any other key's value before and after.
 */
export function vercelConfigDiff(from: VercelJson, to: VercelJson): string[] {
  const out: string[] = [];
  const hk = (h: Header) => `${h.key.toLowerCase()} at ${h.source}`;
  const before = headersOf(from);
  const after = headersOf(to);
  for (const h of before) if (!after.some((x) => hk(x) === hk(h) && x.value === h.value)) out.push(`- header ${h.key} at ${h.source}: ${h.value}`);
  for (const h of after) if (!before.some((x) => hk(x) === hk(h) && x.value === h.value)) out.push(`+ header ${h.key} at ${h.source}: ${h.value}`);
  const rb = rewritesOf(from);
  const ra = rewritesOf(to);
  for (const r of rb) if (!ra.includes(r)) out.push(`- rewrite ${r}`);
  for (const r of ra) if (!rb.includes(r)) out.push(`+ rewrite ${r}`);
  for (const key of [...new Set([...Object.keys(from), ...Object.keys(to)])].filter((k) => k !== "headers" && k !== "rewrites").sort()) {
    const a = JSON.stringify(from[key]);
    const b = JSON.stringify(to[key]);
    if (a === b) continue;
    if (a !== undefined) out.push(`- ${key}: ${a}`);
    if (b !== undefined) out.push(`+ ${key}: ${b}`);
  }
  return out;
}

/** Whether commit `a` is an ancestor of `b`, or `b` itself. */
const isAncestor = async (git: string, a: string, b: string) => (await run(tool("git"), ["merge-base", "--is-ancestor", a, b], { cwd: git })).ok;

/** The commits a build carries from what the environment serves to the version, or takes back where it rolls back. */
async function commitLines(git: string, from: string, to: string, reused = false): Promise<string[]> {
  const ancestor = (a: string, b: string) => isAncestor(git, a, b);
  const list = async (range: string) => {
    const all = (await must(tool("git"), ["log", "--reverse", "--first-parent", "--format=%h %s", range], "listing the commits it carries", { cwd: git })).split("\n").filter(Boolean);
    return all.length > LISTED_COMMITS ? [...all.slice(-LISTED_COMMITS), `…and ${all.length - LISTED_COMMITS} before them`] : all;
  };
  if (await ancestor(from, to)) {
    const lines = await list(`${from}..${to}`);
    return [`${lines.length} commit${lines.length === 1 ? "" : "s"} it carries:`, ...lines];
  }
  if (await ancestor(to, from)) {
    const lines = await list(`${to}..${from}`);
    return [`a rollback: ${lines.length} commit${lines.length === 1 ? "" : "s"} it takes back, ${reused ? "to the build" : "built afresh"} at ${to.slice(0, 7)}:`, ...lines];
  }
  return [`${to.slice(0, 7)} and ${from.slice(0, 7)} aren't on one line of history`];
}

/** The environment's variables added or changed since `since`, by name, never by value. */
async function changedVariables(a: Api, project: Project, env: string, since: number): Promise<string[]> {
  const res = await a.get<{ envs?: { key: string; target?: string[] | string; customEnvironmentIds?: string[]; createdAt?: number; updatedAt?: number }[] }>(`/v9/projects/${project.id}/env`, {
    teamId: project.accountId,
  });
  const applies = (v: { target?: string[] | string; customEnvironmentIds?: string[] }) =>
    env === "production" ? [v.target ?? []].flat().includes("production") : (v.customEnvironmentIds ?? []).includes(env);
  return (res.envs ?? [])
    .filter(applies)
    .filter((v) => (v.createdAt ?? 0) > since || (v.updatedAt ?? 0) > since)
    .map((v) => ((v.createdAt ?? 0) <= since ? `${v.key} (changed)` : `${v.key} (added)`))
    .sort();
}

/** The files of the version's tree to upload, by path from its root, less what `.vercelignore` names. */
async function treeOf(ctx: DeliveryContext, spec: VercelTargetSpec, git: string): Promise<{ root: string; files: string[] }> {
  const dir = path.join(/*turbopackIgnore: true*/ ctx.work, "tree");
  mkdirSync(dir, { recursive: true });
  const tgz = await archive(git, ctx.version, spec.directory ? [spec.directory] : WHOLE_REPO);
  await must("tar", ["-xzf", "-", "-C", dir], "unpacking the version", { input: tgz });
  const root = spec.directory ? path.join(/*turbopackIgnore: true*/ dir, spec.directory) : dir;
  // git's own reading of ignore patterns: every file is untracked in a repo made here, and .vercelignore is read as a .gitignore.
  await must(tool("git"), ["init", "--quiet", root], "reading .vercelignore", { cwd: dir });
  const ignore = existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ root, ".vercelignore")) ? ["--exclude-from=.vercelignore"] : [];
  const listed = await must(tool("git"), ["ls-files", "-z", "--others", ...ignore], "listing the version's files", { cwd: root });
  return { root, files: listed.split("\0").filter(Boolean).sort() };
}

/** The deployment this delivery made, found by its id in `meta`, or null where it made none yet. */
async function deploymentOf(a: Api, pins: Record<string, string>, deliveryId: string): Promise<Listed | null> {
  const res = await a.get<{ deployments?: Listed[] }>("/v6/deployments", { teamId: pins.teamId, projectId: pins.projectId, "meta-afkDelivery": deliveryId, limit: "1" });
  return res.deployments?.[0] ?? null;
}

async function buildTail(a: Api, teamId: string, id: string): Promise<string> {
  try {
    const events = await a.get<{ text?: string; payload?: { text?: string } }[]>(`/v3/deployments/${id}/events`, { teamId, builds: "1", limit: "-1" });
    return events
      .map((e) => e.payload?.text ?? e.text ?? "")
      .filter(Boolean)
      .slice(-BUILD_TAIL)
      .join("\n");
  } catch (e) {
    return `(its build's lines couldn't be read: ${(e as Error).message})`;
  }
}

const stamp = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/**
 * The build a production rollback serves again with no rebuild (AFK-11015):
 * the newest READY production build afk made of the version for this
 * target whose delivery there ended `delivered`, read from afk's own
 * delivery rows, so a staged build whose promote failed, which production
 * never served, is never taken (AFK-12324). Null where Vercel holds no such
 * build, or where a variable of production changed since it was made, since
 * the build keeps the variables it was made with and a fresh build would
 * take the new ones.
 */
async function earlierBuild(a: Api, ctx: DeliveryContext, project: Project): Promise<Listed | null> {
  const delivered = new Set((await listDeliveries(ctx.product.id, { target: ctx.target.name, state: "delivered", version: ctx.version, limit: null })).map((d) => d.id));
  const res = await a.get<{ deployments?: Listed[] }>("/v6/deployments", {
    teamId: project.accountId,
    projectId: project.id,
    target: "production",
    state: "READY",
    "meta-afkCommit": ctx.version,
    "meta-afkTarget": ctx.target.name,
    limit: String(EARLIER_BUILDS),
  });
  const ready = (res.deployments ?? []).filter((d) => (d.readyState ?? d.state) === "READY");
  const found = ready.find((d) => delivered.has(d.meta?.afkDelivery ?? ""));
  const passed = ready.slice(0, found ? ready.indexOf(found) : ready.length).map((d) => d.uid);
  if (passed.length) ctx.log(`Vercel holds ${passed.join(", ")} of ${ctx.version.slice(0, 7)}, whose delivery never ended delivered, so production may never have served it; the rollback doesn't take it`);
  if (!found) return null;
  if ((await changedVariables(a, project, "production", found.createdAt)).length) {
    ctx.log(`Vercel holds ${found.uid}, a build of ${ctx.version.slice(0, 7)}, and production's variables changed since it was made, so the rollback builds it afresh`);
    return null;
  }
  return found;
}

/** Waits for a build to be READY, failing on ERROR or CANCELED with its last lines. */
async function readyBuild(a: Api, ctx: DeliveryContext, teamId: string, uid: string): Promise<void> {
  const until = Date.now() + BUILD_MS;
  for (;;) {
    const d = await a.get<{ readyState?: string }>(`/v13/deployments/${uid}`, { teamId });
    if (d.readyState === "READY") break;
    if (d.readyState === "ERROR" || d.readyState === "CANCELED") {
      throw new Error(`Vercel's build ${uid} of ${ctx.version.slice(0, 7)} ended ${d.readyState}; its last lines:\n${await buildTail(a, teamId, uid)}`);
    }
    if (Date.now() > until) throw new Error(`Vercel's build ${uid} isn't ready after ${BUILD_MS / 60_000} minutes (${d.readyState ?? "no state"})`);
    await sleep(10_000);
  }
  ctx.log(`Vercel's build ${uid} is READY`);
}

/**
 * Promotes a staged production build, with no rebuild. Vercel answers 409
 * where it is the build production already serves, as after a restart once
 * the promote went through, which is done.
 */
async function promote(a: Api, ctx: DeliveryContext, pins: Record<string, string>, uid: string): Promise<void> {
  try {
    await a.post(`/v10/projects/${pins.projectId}/promote/${uid}`, {}, { teamId: pins.teamId });
    ctx.log(`promoted ${uid} to production, with no rebuild`);
  } catch (e) {
    if (!/^Vercel answered 409 /.test((e as Error).message)) throw e;
    ctx.log(`${uid} is already production's, as Vercel answered: ${(e as Error).message}`);
  }
}

/** Uploads the version's tree, less what `.vercelignore` names; each file by its SHA-1, as the deployment lists it. */
async function uploadTree(a: Api, ctx: DeliveryContext, teamId: string, git: string): Promise<{ file: string; sha: string; size: number }[]> {
  const spec = specOf(ctx);
  const { root, files } = await treeOf(ctx, spec, git);
  const listed: { file: string; sha: string; size: number }[] = [];
  for (let i = 0; i < files.length; i += UPLOADS) {
    await Promise.all(
      files.slice(i, i + UPLOADS).map(async (file) => {
        const full = path.join(/*turbopackIgnore: true*/ root, file);
        if (!(await stat(/*turbopackIgnore: true*/ full)).isFile()) return;
        const bytes = await readFile(/*turbopackIgnore: true*/ full);
        const sha = createHash("sha1").update(bytes).digest("hex");
        await a.upload(sha, bytes, teamId);
        listed.push({ file, sha, size: bytes.length });
      }),
    );
  }
  listed.sort((x, y) => x.file.localeCompare(y.file));
  ctx.log(`uploaded ${listed.length} files of ${spec.repo}${spec.directory ? `/${spec.directory}` : ""} at ${ctx.version.slice(0, 7)}`);
  return listed;
}

/**
 * Uploads the version's tree and creates its deployment, staged on
 * production (`autoAssignCustomDomains: false`), so production's domains
 * move only by the promote; its id.
 */
async function createBuild(a: Api, ctx: DeliveryContext, pins: Record<string, string>): Promise<string> {
  const spec = specOf(ctx);
  const git = bareRepoPath(ctx.product.slug, repoOf(ctx, spec.repo).name);
  const listed = await uploadTree(a, ctx, pins.teamId, git);
  const subject = (await must(tool("git"), ["log", "-1", "--format=%s%x00%an", ctx.version], "reading the version's commit", { cwd: git })).trim().split("\0");
  const main = await mainNameOf(git);
  if (!main) throw new Error(`${spec.repo}: ${MAIN_UNREAD}`);
  const created = await a.post<{ id: string; url?: string }>(
    "/v13/deployments",
    {
      name: spec.project,
      project: pins.projectId,
      files: listed,
      ...(spec.environment === "production" ? { target: "production", autoAssignCustomDomains: false } : { customEnvironmentSlugOrId: spec.environment }),
      meta: { afkCommit: ctx.version, afkDelivery: ctx.deliveryId, afkTarget: ctx.target.name },
      // A build from uploaded files gets an empty VERCEL_GIT_COMMIT_SHA whatever gitMetadata says (AFK-6277's live run),
      // so the commit goes in a variable of afk's own, at build and at runtime.
      env: { [COMMIT_VARIABLE]: ctx.version },
      build: { env: { [COMMIT_VARIABLE]: ctx.version } },
      gitMetadata: { commitSha: ctx.version, commitMessage: subject[0] ?? "", commitAuthorName: subject[1] ?? "", commitRef: main, dirty: false },
    },
    { teamId: pins.teamId, skipAutoDetectionConfirmation: "1" },
  );
  ctx.log(`created deployment ${created.id}${created.url ? ` (${created.url})` : ""} of ${ctx.version.slice(0, 7)} for ${spec.environment}${spec.environment === "production" ? ", staged" : ""}`);
  return created.id;
}

/**
 * Serves an earlier production build again by Vercel's rollback, with no
 * rebuild (AFK-11015). Vercel leaves production's domains pinned to it, so
 * they no longer follow new builds until the next delivery promotes one;
 * the output records the pin.
 */
async function rollBack(a: Api, ctx: DeliveryContext, pins: Record<string, string>): Promise<void> {
  const project = await pinnedProject(a, specOf(ctx), pins);
  if (project.targets?.production?.id === pins.reuse) ctx.log(`production already serves ${pins.reuse}; not rolling back again`);
  else {
    await a.post(`/v1/projects/${pins.projectId}/rollback/${pins.reuse}`, {}, { teamId: pins.teamId });
    ctx.log(`rolled production back to ${pins.reuse}, Vercel's build of ${ctx.version.slice(0, 7)}, with no rebuild`);
  }
  ctx.log(`production's domains stay on ${pins.reuse} until the next delivery promotes a build`);
}

/** What an environment serves, and the commit afk's delivery built it from, read as evaluate reads them. */
interface Served {
  project: Project;
  env: string;
  now: Listed | null;
  how: string;
  from: string | null;
  /** Production's domains no longer follow new builds, as a rollback leaves them. */
  pinned: boolean;
}

/**
 * What the environment serves, refused where it was changed in Vercel past
 * afk: a production pinned by anything but afk's own last delivery there
 * (AFK-11015), whose promote then lifts the pin, or a build no delivery of
 * afk's made, after afk has delivered.
 */
async function servedNow(a: Api, ctx: DeliveryContext, project: Project, env: string): Promise<Served> {
  const { now, how } = await serving(a, specOf(ctx), project, env);
  const from = now?.meta?.afkCommit ?? null;
  const pinned = env === "production" && project.autoAssignCustomDomains === false;
  const served = { project, env, now, how, from, pinned };
  refuseMoved(ctx, served);
  return served;
}

function refuseMoved(ctx: DeliveryContext, { now, from, pinned }: Served): void {
  const spec = specOf(ctx);
  if (pinned && from !== ctx.prior?.version) {
    throw new Error(
      `Vercel's project ${spec.team}/${spec.project} doesn't give production's domains to new builds (as a rollback in Vercel's dashboard leaves it), and production serves ${now?.uid ?? "nothing"}, which isn't what afk's last delivery there left. A person promotes in Vercel first`,
    );
  }
  const handMade = now !== null && !from;
  if (handMade && ctx.prior) {
    throw new Error(
      `${spec.team}/${spec.project} ${spec.environment} serves ${now.uid}, which no delivery of afk's made, where afk delivered ${ctx.prior.version.slice(0, 7)} last: it was changed in Vercel. A person decides`,
    );
  }
}

/** The earlier build a production rollback serves again (`earlierBuild`), or null where the version isn't behind what production serves. */
async function rollbackTo(a: Api, ctx: DeliveryContext, git: string, served: Served): Promise<Listed | null> {
  const { env, from } = served;
  if (env !== "production" || !from) return null;
  if (from === ctx.version) return null;
  return (await isAncestor(git, ctx.version, from)) ? earlierBuild(a, ctx, served.project) : null;
}

/** The change set's `vercel` item: the build, or the earlier build a rollback serves again, and the commits either carries or takes back. */
async function buildItem(ctx: DeliveryContext, git: string, served: Served, earlier: Listed | null): Promise<ChangeItem> {
  const spec = specOf(ctx);
  const { now, from } = served;
  const same = from === ctx.version ? ["the same commit, built again for the variables below"] : [];
  const commits = from && from !== ctx.version ? await commitLines(git, from, ctx.version, earlier !== null) : same;
  return { adapter: "vercel", what: spec.environment, where: `Vercel ${spec.team}/${spec.project}`, from: from ?? (now ? `deployment ${now.uid}` : null), to: ctx.version, detail: [headLine(ctx, served.env, earlier), ...commits] };
}

/** The `vercel` item's first line: what is uploaded and built, or which earlier build serves again. */
function headLine(ctx: DeliveryContext, env: string, earlier: Listed | null): string {
  const spec = specOf(ctx);
  const dir = `${spec.repo}${spec.directory ? `/${spec.directory}` : ""}`;
  const at = ctx.version.slice(0, 7);
  if (earlier) {
    return `serves ${earlier.uid} again, Vercel's build of ${dir} at ${at} made ${stamp(earlier.createdAt)}, by Vercel's rollback with no rebuild; production's domains then stay on it until the next delivery promotes a build`;
  }
  return `uploads ${dir} at ${at}, built by Vercel with ${spec.environment}'s variables${env === "production" ? ", staged, and promoted once it is ready" : ""}`;
}

export const vercelTarget: TargetAdapter = {
  resumable: true,

  async evaluate(ctx, recheck) {
    const spec = specOf(ctx);
    const repo = repoOf(ctx, spec.repo);
    const git = bareRepoPath(ctx.product.slug, repo.name);
    const a = await api(ctx);
    const project = recheck ? await pinnedProject(a, spec, recheck) : await projectBySlug(a, spec);
    const env = await environmentId(a, spec, project);
    const config = await vercelJson(git, ctx.version, spec);
    if (project.link?.type && pushDeploys(config)) {
      throw new Error(
        `Vercel's project ${spec.team}/${spec.project} is linked to ${project.link.type}, and ${spec.directory ? `${spec.directory}/` : ""}vercel.json at ${ctx.version.slice(0, 7)} doesn't set git.deploymentEnabled: false, so a push would change ${spec.environment} past every gate. Land that setting, or unlink the project in Vercel`,
      );
    }
    const served = await servedNow(a, ctx, project, env);
    const { now, how, from, pinned } = served;
    // Nothing served yet, nothing to have changed since: a first build's variables are the environment's as it was made.
    const variables = now ? await changedVariables(a, project, env, now.createdAt) : [];
    const where = `Vercel ${spec.team}/${spec.project}`;
    const earlier = await rollbackTo(a, ctx, git, served);
    const pins = { teamId: project.accountId, projectId: project.id, environment: env, serving: now?.uid ?? "", ...(earlier ? { reuse: earlier.uid } : {}) };
    if (from === ctx.version && !variables.length) return { items: [], pins };
    const items: ChangeItem[] = [await buildItem(ctx, git, served, earlier)];
    const diff = vercelConfigDiff(from ? await vercelJson(git, from, spec).catch(() => ({})) : {}, config);
    if (diff.length) items.push({ adapter: "vercel-config", what: spec.directory ? `${spec.directory}/vercel.json` : "vercel.json", where, from: from, to: ctx.version, detail: diff });
    if (variables.length) {
      items.push({
        adapter: "vercel-env",
        what: `${variables.length} variable${variables.length === 1 ? "" : "s"} of ${spec.environment}`,
        where,
        from: now ? `as ${now.uid} was built` : null,
        to: "taken by the new build",
        detail: variables,
      });
    }
    ctx.log(`Vercel: ${spec.team}/${spec.project} is ${project.id} in team ${project.accountId}; ${spec.environment} serves ${now ? `${now.uid}${from ? ` (${from.slice(0, 7)})` : ""}` : "nothing yet"}, read from ${how}`);
    if (pinned) ctx.log(`production's domains are pinned to ${now?.uid}, which afk's last delivery there left${earlier ? "" : "; this delivery's promote has them follow new builds again"}`);
    return { items, pins };
  },

  async execute(ctx, judged) {
    const spec = specOf(ctx);
    if (!ctx.deliveryId) throw new Error("a Vercel deployment is made only for a delivery, which names it");
    const a = await api(ctx);
    await pinnedProject(a, spec, judged.pins);
    if (judged.pins.reuse) return rollBack(a, ctx, judged.pins);
    const made = await deploymentOf(a, judged.pins, ctx.deliveryId);
    if (made) ctx.log(`found deployment ${made.uid}, which this delivery made before a restart; not making another`);
    const uid = made?.uid ?? (await createBuild(a, ctx, judged.pins));
    if (spec.environment !== "production") return;
    // Staged: production takes the build only by its promote, once it is ready (AFK-11015).
    await readyBuild(a, ctx, judged.pins.teamId, uid);
    const project = await pinnedProject(a, spec, judged.pins);
    if (project.targets?.production?.id === uid) return void ctx.log(`production already serves ${uid}; not promoting it again`);
    await promote(a, ctx, judged.pins, uid);
  },

  async verify(ctx, judged) {
    const spec = specOf(ctx);
    if (!ctx.deliveryId) throw new Error("a Vercel deployment is verified only for a delivery, which names it");
    const a = await api(ctx);
    await pinnedProject(a, spec, judged.pins);
    const uid = judged.pins.reuse || (await deploymentOf(a, judged.pins, ctx.deliveryId))?.uid;
    if (!uid) throw new Error(`Vercel lists no deployment this delivery made in ${spec.team}/${spec.project}`);
    await readyBuild(a, ctx, judged.pins.teamId, uid);
    // Vercel applies a promote or a rollback only after it has answered (AFK-8349), so this waits until the environment serves it.
    const serveUntil = Date.now() + SERVE_MS;
    let read = "";
    for (;;) {
      const project = await pinnedProject(a, spec, judged.pins);
      const { now, how } = await serving(a, spec, project, judged.pins.environment);
      read = how;
      if (now?.uid === uid) break;
      if (Date.now() > serveUntil) throw new Error(`${spec.team}/${spec.project} ${spec.environment} serves ${now?.uid ?? "nothing"}, read from ${how}, not ${uid}, ${SERVE_MS / 60_000} minutes after it was ready`);
      await sleep(5_000);
    }
    ctx.log(`${spec.environment} serves ${uid}, read from ${read}`);
    if (spec.health) ctx.log(`health ${spec.health} answered ${await waitHealthy(spec.health)}`);
  },
};
