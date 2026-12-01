import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afkHome } from "../repo-path";

/**
 * Vercel, as the integration tier and the suite see it (AFK-6274): what a
 * target whose `api` is `stub://vercel` talks to, since no tier holds a real
 * Vercel token.
 *
 * It answers only the calls `vercel.ts` makes, in the shapes it reads: a
 * project by name with `?slug=`, its custom environments and variables,
 * deployments listed by project, environment and `meta-*`, one deployment
 * and its build's events, a file's upload and a deployment's creation, a
 * custom environment's own record and an alias by its host. It also answers
 * a promote or rollback of a ready production build, which `vercel.ts`
 * calls to deliver production (AFK-11015): a project's `forbids` answers
 * 403 after looking the build up, as Vercel did live; a promote of the
 * build production serves answers 409, and a project that `lags` applies a
 * switch only at the next read of it (AFK-8349). Like Vercel, its
 * deployments list takes no environment (AFK-7037): a `customEnvironmentId`
 * there is ignored, and each listed build names its own in
 * `customEnvironment`. Its
 * "build" reads the uploaded `package.json`: a `build` script that runs
 * `exit 1` ends in ERROR with that script in its last lines, and anything
 * else is READY on the next read. A ready production build takes
 * production's domains unless the project or the create says
 * `autoAssignCustomDomains: false`, a staged build; a ready custom environment's build takes the environment unless
 * the environment says `follows: false`, and its `domains` are the aliases
 * the environment's record lists for the build it serves.
 *
 * Its world is `vercel-stub.json` in afk's home, read and written on every
 * request, so the tier's seed makes the teams and projects, a Do driving the
 * tier edits them by editing the file, and a deployment outlives a restart.
 * An uploaded file's bytes are held in memory only. Only `stub://` reaches
 * it, and only on the tier or in the suite.
 */

export interface StubVar {
  key: string;
  /** Vercel's own environments it applies to: production, preview, development. */
  target: string[];
  customEnvironmentIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface StubDeployment {
  uid: string;
  readyState: "QUEUED" | "BUILDING" | "READY" | "ERROR";
  /** "production", or null for a custom environment's. */
  target: string | null;
  customEnvironmentId: string | null;
  meta: Record<string, string>;
  /** The variables the create gave the build's runtime (`env`) and its build (`build.env`). */
  env: Record<string, string>;
  buildEnv: Record<string, string>;
  createdAt: number;
  /** What the build prints, its last lines on an ERROR. */
  events: string[];
  files: number;
  /** false: created staged, so it takes production's domains only by a promote. */
  autoAssignCustomDomains?: boolean;
}

export interface StubEnvironment {
  id: string;
  slug: string;
  /** Domains of its own, which point at the build it serves; none where it has no domain. */
  domains?: string[];
  /** false: a ready build leaves the environment where it was, as a failed switch would. */
  follows?: boolean;
  /** The deployment it serves, or null for none yet. */
  serving?: string | null;
}

export interface StubProject {
  id: string;
  /** A Git link, where a push would deploy it; null for none. */
  link: { type: string; repo: string } | null;
  autoAssignCustomDomains: boolean;
  environments: StubEnvironment[];
  env: StubVar[];
  /** The deployment production's domains point at. */
  production: string | null;
  deployments: StubDeployment[];
  /** The switches the token may not call, each answered 403 (AFK-7039). */
  forbids?: ("promote" | "rollback")[];
  /** Answer a switch at once and apply it at the next read of the project, as Vercel did live (AFK-8349). */
  lags?: boolean;
  /** A switch answered and not yet applied, where the project `lags`. */
  switching?: { production: string; follows: boolean } | null;
}

export interface VercelStubWorld {
  teams: Record<string, { id: string; projects: Record<string, StubProject> }>;
  /** People's tokens the OAuth side answers for (`vercel-oauth-stub.ts`, AFK-9817). */
  people?: Record<string, { username: string; teams: string[]; scoped?: boolean; expiresAt?: number | null }>;
}

const FILE = "vercel-stub.json";

let override: VercelStubWorld | null = null;
const g = globalThis as unknown as { __afkVercelStubFiles?: Map<string, Buffer>; __afkVercelStubSeq?: number };
const files = () => (g.__afkVercelStubFiles ??= new Map());

/** For the suite: the world, in place of the file; null goes back to the file. */
export function setVercelStubForTests(world: VercelStubWorld | null): void {
  override = world;
  g.__afkVercelStubFiles = new Map();
}

/** A world of one team and one project, as the tier's seed and the suite make it. */
export function vercelStubWorld(team: string, project: string, environments: string[], at = Date.now()): VercelStubWorld {
  const id = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 16);
  return {
    teams: {
      [team]: {
        id: `team_${id(team)}`,
        projects: {
          [project]: {
            id: `prj_${id(`${team}/${project}`)}`,
            link: null,
            autoAssignCustomDomains: true,
            environments: environments.map((slug) => ({ id: `env_${id(`${team}/${project}/${slug}`)}`, slug })),
            env: [{ key: "DATABASE_URL", target: ["production"], customEnvironmentIds: [], createdAt: at, updatedAt: at }],
            production: null,
            deployments: [],
          },
        },
      },
    },
  };
}

/** The stand-in's world as it stands: the suite's, or `vercel-stub.json` in afk's home, empty where there is none. */
export function readVercelStub(): VercelStubWorld {
  if (override) return override;
  const file = path.join(/*turbopackIgnore: true*/ afkHome(), FILE);
  if (!existsSync(/*turbopackIgnore: true*/ file)) return { teams: {} };
  return JSON.parse(readFileSync(/*turbopackIgnore: true*/ file, "utf8")) as VercelStubWorld;
}

function save(world: VercelStubWorld): void {
  if (world === override) return;
  writeFileSync(path.join(/*turbopackIgnore: true*/ afkHome(), FILE), JSON.stringify(world, null, 2) + "\n");
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const notFound = (what: string) => json(404, { error: { code: "not_found", message: `the tier's Vercel has no ${what}` } });

/** The team a request names by `teamId`, or by `slug` before afk has pinned its id. */
function teamOf(world: VercelStubWorld, url: URL) {
  const slug = url.searchParams.get("slug");
  const teamId = url.searchParams.get("teamId");
  const entry = Object.entries(world.teams).find(([s, t]) => (slug ? s === slug : t.id === teamId));
  return entry ? entry[1] : null;
}

function projectOf(team: NonNullable<ReturnType<typeof teamOf>>, idOrName: string): StubProject | null {
  return team.projects[idOrName] ?? Object.values(team.projects).find((p) => p.id === idOrName) ?? null;
}

/** The custom environment a deployment was made for, as Vercel names it on the deployment, or undefined for none. */
function envOf(p: StubProject, d: StubDeployment): { id: string; slug: string } | undefined {
  const env = p.environments.find((e) => e.id === d.customEnvironmentId);
  return env ? { id: env.id, slug: env.slug } : undefined;
}

/** Whether a ready production build takes production's domains: not where the project or the build's create says no. */
function takesDomains(p: StubProject, d: StubDeployment): boolean {
  return p.autoAssignCustomDomains ? d.autoAssignCustomDomains !== false : false;
}

/** Move a deployment one step on at each read, as a build does. */
function advance(p: StubProject, d: StubDeployment): void {
  if (d.readyState === "QUEUED") d.readyState = "BUILDING";
  else if (d.readyState === "BUILDING") {
    d.readyState = "READY";
    d.events.push("Build Completed", "Deployment completed");
    if (d.target === "production" && takesDomains(p, d)) p.production = d.uid;
    const env = p.environments.find((e) => e.id === d.customEnvironmentId);
    if (env && env.follows !== false) env.serving = d.uid;
  }
}

function build(packageJson: Buffer | undefined): { fails: boolean; lines: string[] } {
  let script = "";
  try {
    script = (JSON.parse(packageJson?.toString("utf8") ?? "{}") as { scripts?: { build?: string } }).scripts?.build ?? "";
  } catch {}
  const lines = ["Cloning completed", "Running \"install\"", `Running "build": ${script || "(none)"}`];
  return /\bexit 1\b/.test(script) ? { fails: true, lines: [...lines, "Error: Command \"npm run build\" exited with 1"] } : { fails: false, lines };
}

/** What `vercel.ts` sends to create a deployment: always its files, `meta` and both sets of variables. */
interface CreateBody {
  project?: string;
  target?: string;
  customEnvironmentSlugOrId?: string;
  files: { file: string; sha: string; size: number }[];
  meta: Record<string, string>;
  env: Record<string, string>;
  build: { env: Record<string, string> };
  autoAssignCustomDomains?: boolean;
}

/** The deployment a create makes, its "build" read from the uploaded package.json: queued, or ERROR at once where the build script fails. */
function madeDeployment(body: CreateBody, customEnvironmentId: string | null): StubDeployment {
  const pkg = body.files.find((f) => f.file === "package.json");
  const built = build(pkg ? files().get(pkg.sha) : undefined);
  g.__afkVercelStubSeq = (g.__afkVercelStubSeq ?? 0) + 1;
  return {
    uid: `dpl_${createHash("sha1").update(`${Date.now()}-${g.__afkVercelStubSeq}-${Math.random()}`).digest("hex").slice(0, 20)}`,
    readyState: built.fails ? "ERROR" : "QUEUED",
    target: body.target === "production" ? "production" : null,
    customEnvironmentId,
    meta: body.meta,
    env: body.env,
    buildEnv: body.build.env,
    createdAt: Date.now(),
    events: built.lines,
    files: body.files.length,
    autoAssignCustomDomains: body.autoAssignCustomDomains,
  };
}

/** The id of the custom environment a create names by slug or id: null for none named, undefined where the project has no such environment. */
function customEnvironment(project: StubProject, slugOrId: string | undefined): string | null | undefined {
  if (!slugOrId) return null;
  return project.environments.find((e) => e.slug === slugOrId || e.id === slugOrId)?.id;
}

/** A deployment's create: its files must all be uploaded, and its "build" reads the uploaded package.json. */
function createDeployment(world: VercelStubWorld, team: NonNullable<ReturnType<typeof teamOf>>, init: RequestInit | undefined): Response {
  const body = JSON.parse(String(init?.body ?? "{}")) as CreateBody;
  const project = projectOf(team, body.project ?? "");
  if (!project) return notFound(`project ${body.project}`);
  const missing = body.files.filter((f) => !files().has(f.sha));
  if (missing.length) return json(400, { error: { code: "missing_files", message: "some files were not uploaded", missing: missing.map((f) => f.sha) } });
  const env = customEnvironment(project, body.customEnvironmentSlugOrId);
  if (env === undefined) return notFound(`custom environment ${body.customEnvironmentSlugOrId}`);
  const d = madeDeployment(body, env);
  project.deployments.push(d);
  save(world);
  return json(200, { id: d.uid, readyState: d.readyState, url: `${d.uid}.vercel.stub` });
}

export const vercelStubFetch: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const p = url.pathname.replace(/^\/+/, "/");
  const method = (init?.method ?? "GET").toUpperCase();
  const world = readVercelStub();

  if (method === "POST" && p === "/v2/files") {
    const sha = new Headers(init?.headers).get("x-vercel-digest") ?? "";
    const bytes = Buffer.from(init?.body as Uint8Array);
    if (createHash("sha1").update(bytes).digest("hex") !== sha) return json(400, { error: { code: "invalid_digest", message: "x-vercel-digest is not the file's SHA-1" } });
    files().set(sha, bytes);
    return json(200, { urls: [] });
  }

  const team = teamOf(world, url);
  if (!team) return notFound(`team ${url.searchParams.get("slug") ?? url.searchParams.get("teamId")}`);

  let m = /^\/v9\/projects\/([^/]+)$/.exec(p);
  if (m && method === "GET") {
    const project = projectOf(team, decodeURIComponent(m[1]));
    if (!project) return notFound(`project ${m[1]}`);
    const name = Object.entries(team.projects).find(([, x]) => x === project)![0];
    if (project.switching) {
      project.production = project.switching.production;
      project.autoAssignCustomDomains = project.switching.follows;
      project.switching = null;
      save(world);
    }
    return json(200, {
      id: project.id,
      name,
      accountId: team.id,
      link: project.link,
      autoAssignCustomDomains: project.autoAssignCustomDomains,
      targets: project.production ? { production: { id: project.production } } : {},
    });
  }
  m = /^\/v9\/projects\/([^/]+)\/custom-environments$/.exec(p);
  if (m) {
    const project = projectOf(team, decodeURIComponent(m[1]));
    if (!project) return notFound(`project ${m[1]}`);
    return json(200, { environments: project.environments.map((e) => ({ id: e.id, slug: e.slug, type: "preview" })) });
  }
  m = /^\/v9\/projects\/([^/]+)\/custom-environments\/([^/]+)$/.exec(p);
  if (m && method === "GET") {
    const project = projectOf(team, decodeURIComponent(m[1]));
    if (!project) return notFound(`project ${m[1]}`);
    const env = project.environments.find((e) => e.id === m![2] || e.slug === m![2]);
    if (!env) return notFound(`custom environment ${m[2]}`);
    const domains = env.domains ?? [];
    return json(200, {
      id: env.id,
      slug: env.slug,
      type: "preview",
      domains: domains.map((name) => ({ name, apexName: name, projectId: project.id, verified: true })),
      currentDeploymentAliases: env.serving ? domains : [],
    });
  }
  m = /^\/v4\/aliases\/([^/]+)$/.exec(p);
  if (m && method === "GET") {
    const host = decodeURIComponent(m[1]);
    for (const project of Object.values(team.projects)) {
      const env = project.environments.find((e) => (e.domains ?? []).includes(host));
      if (env) return json(200, { uid: `alias_${host}`, alias: host, projectId: project.id, deploymentId: env.serving ?? null });
    }
    return notFound(`alias ${host}`);
  }
  m = /^\/v9\/projects\/([^/]+)\/env$/.exec(p);
  if (m) {
    const project = projectOf(team, decodeURIComponent(m[1]));
    if (!project) return notFound(`project ${m[1]}`);
    return json(200, { envs: project.env.map((v) => ({ ...v, id: `env-var-${v.key}`, type: "encrypted", value: "" })) });
  }

  if (method === "GET" && p === "/v6/deployments") {
    const project = projectOf(team, url.searchParams.get("projectId") ?? "");
    if (!project) return notFound(`project ${url.searchParams.get("projectId")}`);
    const target = url.searchParams.get("target");
    const state = url.searchParams.get("state");
    const meta = [...url.searchParams].filter(([k]) => k.startsWith("meta-")).map(([k, v]) => [k.slice(5), v] as const);
    for (const d of project.deployments) advance(project, d);
    save(world);
    const found = project.deployments
      .filter((d) => (!target || d.target === target) && (!state || d.readyState === state) && meta.every(([k, v]) => d.meta[k] === v))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, Number(url.searchParams.get("limit") ?? 20));
    return json(200, { deployments: found.map((d) => ({ uid: d.uid, state: d.readyState, readyState: d.readyState, target: d.target, customEnvironment: envOf(project, d), meta: d.meta, createdAt: d.createdAt })), pagination: { count: found.length, next: null, prev: null } });
  }

  m = /^\/v13\/deployments\/([^/]+)$/.exec(p);
  if (m && method === "GET") {
    for (const project of Object.values(team.projects)) {
      const d = project.deployments.find((x) => x.uid === m![1]);
      if (!d) continue;
      advance(project, d);
      save(world);
      return json(200, { id: d.uid, readyState: d.readyState, target: d.target, customEnvironment: envOf(project, d), meta: d.meta, createdAt: d.createdAt, url: `${d.uid}.vercel.stub` });
    }
    return notFound(`deployment ${m[1]}`);
  }
  m = /^\/v3\/deployments\/([^/]+)\/events$/.exec(p);
  if (m) {
    const d = Object.values(team.projects).flatMap((x) => x.deployments).find((x) => x.uid === m![1]);
    if (!d) return notFound(`deployment ${m[1]}`);
    return json(200, d.events.map((text, i) => ({ type: "stdout", created: d.createdAt + i, payload: { text } })));
  }

  if (method === "POST" && p === "/v13/deployments") return createDeployment(world, team, init);

  // Promote and rollback point production at a READY build of the project, with no rebuild. A rollback leaves
  // production's domains no longer following new builds, and a promote has them follow again (AFK-7039).
  m = /^\/(?:v10\/projects\/([^/]+)\/(promote)|v1\/projects\/([^/]+)\/(rollback))\/([^/]+)$/.exec(p);
  if (m && method === "POST") {
    const switched = (m[2] ?? m[4]) as "promote" | "rollback";
    const project = projectOf(team, decodeURIComponent(m[1] ?? m[3]));
    if (!project) return notFound(`project ${m[1] ?? m[3]}`);
    const d = project.deployments.find((x) => x.uid === m![5]);
    if (!d) return json(404, { error: { code: "not_found", message: "Deployment not found." } });
    if (project.forbids?.includes(switched)) return json(403, { error: { code: "forbidden", message: `Not authorized to ${switched}` } });
    if (d.readyState !== "READY" || d.target !== "production") return json(400, { error: { code: "bad_request", message: `${d.uid} isn't a ready production build` } });
    if (switched === "promote" && project.production === d.uid) {
      return json(409, { error: { code: "conflict", message: `The provided deploymentId (${d.uid}) is already the current production deployment.` } });
    }
    if (project.lags) project.switching = { production: d.uid, follows: switched === "promote" };
    else {
      project.production = d.uid;
      project.autoAssignCustomDomains = switched === "promote";
    }
    save(world);
    return json(201, {});
  }

  return notFound(`${method} ${p}`);
};
