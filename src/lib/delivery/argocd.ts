import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afkHome } from "../repo-path";
import { run, tool, type Ran } from "./exec";

/**
 * The argocd CLI as afk runs it: for a delivery to a target ArgoCD syncs
 * (`kubernetes.ts`), and for `mint-argocd-token` (AFK-1081). The server and
 * token travel in the environment, never in argv.
 *
 * A server of `stub://argocd` is the integration tier's stand-in, reached
 * only there and in the suite: an ArgoCD in a file under
 * `<AFK_HOME>/stub-argocd/`, which answers the commands afk runs as the CLI
 * prints them. It keeps AppProject roles and the tokens each was issued, and
 * refuses a token it didn't sign, one past its expiry, one revoked, or one
 * whose role can't do what the command asks (`projects` for minting and
 * revoking, `applications` for an app of its project). Each app follows a
 * branch of a bare repo, as ArgoCD follows the pointer.
 */
export async function argocdRun(server: string, token: string | null, args: string[], timeout = 11 * 60_000): Promise<Ran> {
  if (server.startsWith("stub://")) return argocdStub(server, token, args);
  const env: Record<string, string> = { ARGOCD_SERVER: server, ARGOCD_OPTS: "--grpc-web" };
  if (token !== null) env.ARGOCD_AUTH_TOKEN = token;
  return run(tool("argocd"), args, { env, timeout });
}

/** Whether a stand-in ArgoCD may be reached: on the integration tier and in the suite only. */
export function argocdStandInAllowed(): boolean {
  return process.env.AFK_TIER === "1" || !!process.env.VITEST;
}

/* ---------- the stand-in ---------- */

type Can = "projects" | "applications";
interface StubRole {
  can: Can[];
  /** The tokens issued, as ArgoCD keeps them in the project's status: id, issued-at and expiry, in seconds. */
  tokens: { id: string; iat: number; exp: number }[];
}
interface StubApp {
  project: string;
  /** The bare repo and branch it follows. */
  repo: string;
  branch: string;
  revision: string | null;
  /** The directory of manifests it renders, as `app manifests` prints them (AFK-1145): `deploy` where unnamed. */
  path?: string;
}
export interface StubArgocd {
  key: string;
  projects: Record<string, { roles: Record<string, StubRole> }>;
  apps: Record<string, StubApp>;
}

const stubFile = (server: string) => path.join(/*turbopackIgnore: true*/ afkHome(), "stub-argocd", `${server.slice("stub://".length).replace(/[^a-z0-9.-]/gi, "_")}.json`);

export function readStubArgocd(server: string): StubArgocd {
  try {
    return JSON.parse(readFileSync(stubFile(server), "utf8")) as StubArgocd;
  } catch {
    return { key: randomBytes(32).toString("hex"), projects: {}, apps: {} };
  }
}

export function writeStubArgocd(server: string, state: StubArgocd): void {
  mkdirSync(path.dirname(stubFile(server)), { recursive: true, mode: 0o700 });
  writeFileSync(stubFile(server), JSON.stringify(state, null, 2), { mode: 0o600 });
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** Issue a token of `project`'s `role`, as ArgoCD signs one: the seed's admin token, and what create-token does. */
export function stubIssue(state: StubArgocd, project: string, role: string, seconds: number, id: string, now = Date.now()): string {
  const r = state.projects[project]?.roles[role];
  if (!r) throw new Error(`no role ${role} in project ${project}`);
  const iat = Math.floor(now / 1000);
  const exp = iat + seconds;
  r.tokens.push({ id, iat, exp });
  const head = `${b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64url(JSON.stringify({ exp, iat, iss: "argocd", jti: id, nbf: iat, sub: `proj:${project}:${role}` }))}`;
  return `${head}.${createHmac("sha256", state.key).update(head).digest("base64url")}`;
}

/** The project and role a token is of, or why the stand-in refuses it. */
function authorise(state: StubArgocd, token: string | null, project: string, can: Can): string | null {
  if (!token) return "rpc error: code = Unauthenticated desc = no session information";
  const [h, p, s] = token.split(".");
  if (!h || !p || !s) return "rpc error: code = Unauthenticated desc = invalid session: token contains an invalid number of segments";
  const want = createHmac("sha256", state.key).update(`${h}.${p}`).digest();
  const got = Buffer.from(s, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return "rpc error: code = Unauthenticated desc = invalid session: signature is invalid";
  const claims = JSON.parse(Buffer.from(p, "base64url").toString()) as { sub?: string; iat?: number; exp?: number; jti?: string };
  if (typeof claims.exp === "number" && claims.exp * 1000 < Date.now()) return "rpc error: code = Unauthenticated desc = invalid session: token has invalid claims: token is expired";
  const m = /^proj:([^:]+):(.+)$/.exec(claims.sub ?? "");
  const role = m ? state.projects[m[1]]?.roles[m[2]] : undefined;
  // Validated from the project's status alone, as ArgoCD does: a revoked token is gone from it.
  if (!m || !role || !role.tokens.some((t) => t.iat === claims.iat && t.id === claims.jti)) return "rpc error: code = Unauthenticated desc = invalid session: token is revoked or was never issued";
  if (m[1] !== project || !role.can.includes(can)) return `rpc error: code = PermissionDenied desc = permission denied: ${can}, ${project}, sub: ${claims.sub}`;
  return null;
}

const ran = (code: number, stdout: string, stderr = ""): Ran => ({ ok: code === 0, code, stdout, out: `${stdout}${stderr ? `\n${stderr}` : ""}`.trim() });
const fatal = (msg: string) => ran(20, "", `FATA[0000] ${msg}`);

function argocdStub(server: string, token: string | null, args: string[]): Ran {
  if (!argocdStandInAllowed()) return fatal(`${server} is the integration tier's stand-in for ArgoCD, and this afk is not the tier`);
  const state = readStubArgocd(server);
  const flag = (name: string, short?: string) => {
    const i = args.findIndex((a) => a === name || (short !== undefined && a === short));
    return i >= 0 ? args[i + 1] : undefined;
  };
  const [noun, verb, ...rest] = args;
  if (noun === "proj" && verb === "role") {
    const [action, project, role] = rest;
    const why = authorise(state, token, project, "projects");
    if (why) return fatal(why);
    const r = state.projects[project]?.roles[role];
    if (!r) return fatal(`rpc error: code = NotFound desc = role '${role}' does not exist in project '${project}'`);
    if (action === "create-token") {
      const expires = flag("--expires-in", "-e");
      const m = /^(\d+)([dhms])$/.exec(expires ?? "");
      if (!m) return fatal("the stand-in mints only tokens that expire: --expires-in <n>d");
      const seconds = Number(m[1]) * { d: 86400, h: 3600, m: 60, s: 1 }[m[2] as "d"];
      const id = flag("--id", "-i") ?? randomBytes(8).toString("hex");
      const minted = stubIssue(state, project, role, seconds, id);
      writeStubArgocd(server, state);
      return args.includes("-t") || args.includes("--token-only") ? ran(0, `${minted}\n`) : ran(0, `Create token succeeded for proj:${project}:${role}.\n  ID: ${id}\n  Token: ${minted}\n`);
    }
    if (action === "delete-token") {
      const iat = Number(rest[3]);
      const before = r.tokens.length;
      r.tokens = r.tokens.filter((t) => t.iat !== iat);
      if (r.tokens.length === before) return fatal(`rpc error: code = NotFound desc = token with issued-at ${rest[3]} does not exist in role '${role}'`);
      writeStubArgocd(server, state);
      return ran(0, "");
    }
    return fatal(`the stand-in doesn't answer proj role ${action}`);
  }
  if (noun === "app") {
    const name = rest[0];
    const app = state.apps[name];
    if (!app) return fatal(`rpc error: code = NotFound desc = applications.argoproj.io "${name}" not found`);
    const why = authorise(state, token, app.project, "applications");
    if (why) return fatal(why);
    if (verb === "diff") return ran(0, "");
    if (verb === "get" && args.includes("--refresh")) {
      try {
        app.revision = execFileSync("git", ["-C", app.repo, "rev-parse", `refs/heads/${app.branch}`], { cwd: tmpdir(), encoding: "utf8" }).trim();
      } catch {
        return fatal(`rpc error: code = Unknown desc = ${app.repo} has no branch ${app.branch}`);
      }
      writeStubArgocd(server, state);
      return ran(0, `application.argoproj.io/${name}\n`);
    }
    if (verb === "wait") {
      if (!app.revision) return fatal(`${name} has never synced`);
      return ran(0, `Name:  argocd/${name}\nProject:  ${app.project}\nSync Status:  Synced to ${app.revision.slice(0, 7)}\nHealth Status:  Healthy\n`);
    }
    if (verb === "manifests") {
      // Each YAML file under the app's path at the revision, as ArgoCD renders a directory of plain manifests.
      const at = flag("--revision") ?? app.revision ?? `refs/heads/${app.branch}`;
      const dir = app.path ?? "deploy";
      try {
        const files = execFileSync("git", ["-C", app.repo, "ls-tree", "-r", "--name-only", at, "--", dir], { cwd: app.repo, encoding: "utf8" })
          .split("\n")
          .filter((f) => /\.ya?ml$/.test(f))
          .sort();
        return ran(0, files.map((f) => execFileSync("git", ["-C", app.repo, "show", `${at}:${f}`], { cwd: app.repo, encoding: "utf8" }).trim()).join("\n---\n") + "\n");
      } catch {
        return fatal(`rpc error: code = Unknown desc = ${app.repo} has no revision ${at}`);
      }
    }
    if (verb === "get") return ran(0, JSON.stringify({ metadata: { name }, spec: { project: app.project }, status: { sync: { status: app.revision ? "Synced" : "OutOfSync", revision: app.revision ?? "" }, health: { status: app.revision ? "Healthy" : "Missing" } } }));
  }
  return fatal(`the stand-in doesn't answer ${args.slice(0, 3).join(" ")}`);
}
