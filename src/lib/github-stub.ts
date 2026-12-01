import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { AFK_HOME } from "./repo-path";

/**
 * A stand-in for GitHub on a copy of afk (AFK-9812): what afk's GitHub App
 * talks to where `github-stub.json` sits in the home of a server running
 * as a tier (`AFK_TIER=1`), and nowhere else. No copy reaches GitHub's API,
 * so a Do demos the App's installations, *Give to a client…*, *Land
 * through it* and a landing pushed as the App against this world:
 *
 * - **The App** is the world's `app` (its id, slug, name and owner), with a
 *   key made once a process, since nothing checks its signature here.
 * - **Its installations** (`GET /app/installations`, `GET
 *   /app/installations/:id`), each on an owner with a selection and the
 *   repos it reaches, and **their tokens** (`POST …/access_tokens`), which
 *   name the installation they were minted for, so `GET
 *   /installation/repositories` answers with that installation's repos.
 * - **Git**: each repo is a bare repo under `github-stub/<owner>/<repo>.git`
 *   in afk's home, made empty the first time git asks for it, and git as
 *   the App reaches it in place of `https://github.com/` (`stubGitConfig`).
 *
 * Nothing seeds the world: a Do writes the file into its copy's home.
 *
 * A world that names `standIn`, the origin of the GitHub stand-in
 * (AFK-10410, AFK-10418), sends the App there instead: its
 * installations and their tokens, its pull requests and its git. That
 * stand-in holds the App's half itself, so a demo of landing through pull
 * requests as the App has one world.
 */

export const STUB_FILE = "github-stub.json";

/** The world the stand-in serves. */
export interface GitHubStubWorld {
  app: { appId: number; slug: string; name: string; owner: string | null };
  installations: { id: number; owner: string; selection: "all" | "selected"; repos: string[] }[];
  /** The GitHub stand-in's origin, `http://127.0.0.1:<port>`, where the App goes instead of this stub. */
  standIn?: string;
}

const file = () => path.join(/*turbopackIgnore: true*/ AFK_HOME, STUB_FILE);

/** Whether GitHub is the stand-in here: a tier's server whose home holds the world. */
export function githubStubbed(): boolean {
  return process.env.AFK_TIER === "1" && existsSync(/*turbopackIgnore: true*/ file());
}

/** The world as the file holds it now, read at each call so a Do's edit shows at once. */
export function stubWorld(): GitHubStubWorld {
  return JSON.parse(readFileSync(/*turbopackIgnore: true*/ file(), "utf8")) as GitHubStubWorld;
}

/** The GitHub stand-in's origin where a tier's world names one, else null. */
export function stubStandIn(): string | null {
  if (!githubStubbed()) return null;
  const at = stubWorld().standIn;
  return typeof at === "string" && at ? at.replace(/\/+$/, "") : null;
}

const g = globalThis as unknown as { __afkGitHubStubPem?: string };

/** The stand-in App as afk keeps an App: a key made once a process, which nothing checks. */
export function stubApp() {
  const w = stubWorld().app;
  g.__afkGitHubStubPem ??= generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  return { appId: w.appId, slug: w.slug, name: w.name, htmlUrl: `https://github.com/apps/${w.slug}`, clientId: null, clientSecret: null, owner: w.owner, pem: g.__afkGitHubStubPem, createdAt: "2026-11-25T00:00:00.000Z" };
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

/** GitHub's REST API as the stand-in answers it: the calls afk's App makes, and a 404 for any other. */
export const stubFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = (init?.method ?? "GET").toUpperCase();
  const w = stubWorld();
  const p = url.pathname;
  if (method === "GET" && p === "/app/installations") {
    const page = Number(url.searchParams.get("page") ?? "1");
    return json(page > 1 ? [] : w.installations.map((i) => ({ id: i.id, account: { login: i.owner }, repository_selection: i.selection, permissions: { contents: "write", metadata: "read" } })));
  }
  const one = /^\/app\/installations\/(\d+)$/.exec(p);
  if (method === "GET" && one) {
    const i = w.installations.find((x) => x.id === Number(one[1]));
    return i ? json({ id: i.id, account: { login: i.owner }, repository_selection: i.selection }) : json({ message: "Not Found" }, 404);
  }
  const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p);
  if (method === "POST" && mint) {
    if (!w.installations.some((x) => x.id === Number(mint[1]))) return json({ message: "Not Found" }, 404);
    return json({ token: `ghs_stub${mint[1]}x${randomBytes(8).toString("hex")}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
  }
  if (method === "GET" && p === "/installation/repositories") {
    const id = /ghs_stub(\d+)x/.exec(new Headers(init?.headers).get("authorization") ?? "")?.[1];
    const i = w.installations.find((x) => x.id === Number(id));
    if (!i) return json({ message: "Bad credentials" }, 401);
    const page = Number(url.searchParams.get("page") ?? "1");
    return json({ repositories: page > 1 ? [] : i.repos.map((name) => ({ name })) });
  }
  return json({ message: "Not Found" }, 404);
};

/** Where the stand-in's bare repos live. */
export const stubGitRoot = () => path.join(/*turbopackIgnore: true*/ AFK_HOME, "github-stub");

/**
 * The git config that points git as the App at the stand-in, for the file
 * `gitAsApp` writes, with each repo its args name made empty where it isn't
 * there yet.
 */
export function stubGitConfig(args: string[]): string {
  for (const a of args) {
    const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/.exec(a);
    if (!m) continue;
    const dir = path.join(/*turbopackIgnore: true*/ stubGitRoot(), m[1], `${m[2]}.git`);
    if (!existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, "HEAD"))) {
      mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "--quiet", "--bare", dir]);
    }
  }
  return `[url "file://${stubGitRoot()}/"]\n\tinsteadOf = https://github.com/\n`;
}
