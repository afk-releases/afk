// A toolchain build's reads of a public registry, through its cell's Zot
// (AFK-14923). On a cell with registries of its own, the hub's orders drop
// the public registries from the cell's base list, and the fenced BuildKit
// pulls every FROM through Zot's mirrors (`buildkit-fenced.yaml`). The
// devcontainers CLI reads a base image and its Features itself, though, and a
// Feature's `dependsOn` and `installsAfter` name more Features by their own
// ids, so no rewrite of the config reaches every read, and the CLI has no
// mirror setting. So the builder loads this into the CLI's Node
// (`NODE_OPTIONS=--import`), where the agent names the cell's mirrors in
// AFK_IMAGE_MIRRORS: each read of a registry Zot mirrors goes to the agent's
// push forwarder as a read of `mirror/<registry>/`, on the build's own
// sign-in, and each read of a public image registry it doesn't mirror is
// written down, so the build fails naming that limit. Every other request,
// and every request on a cell that names no mirrors, goes as it did.
//
// Read against @devcontainers/cli 0.90.0, the builder's Dockerfile's pin,
// whose registry reads go through follow-redirects over node:https's
// `request`; registry-mirror.test.ts holds the pin to it.

import { appendFileSync, readFileSync } from "node:fs";
import http, { type ClientRequest, type IncomingMessage, type OutgoingHttpHeaders, type RequestOptions } from "node:http";
import https from "node:https";

/** The variable the agent names the cell's mirrored registries in, comma-separated (`imageMirrorEnv` in cell-agent/templates.mts). */
export const MIRRORS_VAR = "AFK_IMAGE_MIRRORS";
/** The push forwarder's `host:port`, which the builder names for the CLI. */
export const FORWARDER_VAR = "AFK_MIRROR_FORWARDER";
/** The file the refused reads are written to, one image a line. */
export const REFUSALS_VAR = "AFK_MIRROR_REFUSALS";

/** Docker Hub's names for itself: the CLI reads `docker.io` images from registry-1.docker.io. */
const DOCKER_HUB = new Set(["docker.io", "index.docker.io", "registry-1.docker.io", "registry.docker.io"]);

/**
 * The public image registries a cell with registries of its own reads
 * nothing from but through its Zot: those `PUBLIC_REGISTRIES` in
 * src/lib/gateway/base-list.ts drops, which registry-mirror.test.ts holds
 * this to. A read of one the cell's Zot doesn't mirror, such as MCR, which
 * no ECR cache serves, is refused by name.
 */
export const PUBLIC_IMAGE_REGISTRIES = ["docker.io", "ghcr.io", "quay.io", "mcr.microsoft.com", "mirror.gcr.io"];

export type Route = { path: string } | { refused: string } | null;

/** The builder's environment, or the part of it these read. */
type Env = Record<string, string | undefined>;

/** The registries a builder's env names as mirrored; none where it names none. */
export function mirrorsOf(env: Env): string[] {
  return (env[MIRRORS_VAR] ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

/**
 * Where a registry read goes: under `mirror/<registry>/` on the forwarder
 * where Zot mirrors the host, refused as `<registry>/<name>:<ref>` where it
 * is a public image registry Zot doesn't mirror, and null, as it was, for
 * anything else: another host, or a path outside the registry API.
 */
export function mirrorRoute(host: string, path: string, mirrors: string[]): Route {
  if (!path.startsWith("/v2/")) return null;
  const registry = registryOf(host);
  const rest = path.slice("/v2/".length);
  if (mirrors.includes(registry)) return { path: rest ? `/v2/mirror/${registry}/${rest}` : "/v2/" };
  return PUBLIC_IMAGE_REGISTRIES.includes(registry) ? { refused: refusedName(registry, rest) } : null;
}

/** A registry by the name its mirror is kept under: Docker Hub's hosts as docker.io. */
function registryOf(host: string): string {
  const h = host.toLowerCase();
  return DOCKER_HUB.has(h) ? "docker.io" : h;
}

/** A refused read as the image it is of, `<registry>/<name>:<tag>` or `@<digest>`; the registry alone for any other path. */
function refusedName(registry: string, rest: string): string {
  const m = /^(.+)\/(manifests|blobs)\/([^?]+)/.exec(rest);
  if (!m) return registry;
  const byTag = m[2] === "manifests" && !m[3].startsWith("sha256:");
  return `${registry}/${m[1]}${byTag ? `:${m[3]}` : `@${m[3]}`}`;
}

/**
 * A Compose service's image as its mirror in Zot names it, where Zot mirrors
 * its registry: `mirror/<registry>/<name>` and its tag, so the builder pins
 * it by the digest its mirror's tag names. Null for any other registry.
 */
export function mirrorReference(image: string, mirrors: string[]): { repository: string; ref: string } | null {
  if (image.includes("@")) return null;
  const { registry, rest } = imageParts(image);
  if (!mirrors.includes(registry)) return null;
  const colon = rest.lastIndexOf(":");
  const [name, ref] = colon > rest.lastIndexOf("/") ? [rest.slice(0, colon), rest.slice(colon + 1)] : [rest, "latest"];
  const official = registry === "docker.io" && !name.includes("/");
  return { repository: `mirror/${registry}/${official ? `library/${name}` : name}`, ref };
}

/** An image's registry, as {@link registryOf} names it, and the rest of its name: a first part with no dot, colon or `localhost` is Docker Hub's. */
function imageParts(image: string): { registry: string; rest: string } {
  const slash = image.indexOf("/");
  const first = slash < 0 ? "" : image.slice(0, slash);
  const named = /[.:]/.test(first) || first === "localhost";
  return named ? { registry: registryOf(first), rest: image.slice(slash + 1) } : { registry: "docker.io", rest: image };
}

/** The forwarder's sign-in from a docker config.json, as `Basic …`; null where it holds none for that host. */
export function forwarderAuth(configText: string, forwarder: string): string | null {
  const auth = (JSON.parse(configText) as { auths?: Record<string, { auth?: string }> }).auths?.[forwarder]?.auth;
  return auth ? `Basic ${auth}` : null;
}

type Request = typeof https.request;
type Callback = (res: IncomingMessage) => void;

/** A request's URL, options and callback, from any of node:https's `request` forms. */
function partsOf(args: unknown[]): { url: URL | null; opts: RequestOptions; cb: Callback | undefined } {
  const url = args.find((a) => typeof a === "string" || a instanceof URL);
  const opts = args.find((a) => typeof a === "object" && a !== null && !(a instanceof URL)) as RequestOptions | undefined;
  return { url: url ? new URL(String(url)) : null, opts: opts ?? {}, cb: args.find((a) => typeof a === "function") as Callback | undefined };
}

/** The host and path a request names, its options over its URL. */
function targetOf(url: URL | null, opts: RequestOptions): { host: string; path: string } {
  const host = String(opts.hostname ?? opts.host ?? url?.hostname ?? "").replace(/:\d+$/, "");
  return { host, path: opts.path ?? (url ? `${url.pathname}${url.search}` : "/") };
}

/**
 * The plain HTTP request a rerouted registry read becomes on the forwarder:
 * its method, headers (but its host and any sign-in, which become the
 * build's) and timeout, at the mirror's path. No agent: the forwarder is
 * off the proxy, as the builder's NO_PROXY says.
 */
export function rerouted(opts: RequestOptions, path: string, forwarder: string, auth: string): RequestOptions {
  const [hostname, port] = forwarder.split(":");
  const headers: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) if (v !== undefined && !["host", "authorization"].includes(k.toLowerCase())) headers[k] = v;
  headers.authorization = auth;
  return { method: opts.method ?? "GET", hostname, port: Number(port || 80), path, headers, ...(opts.timeout ? { timeout: opts.timeout } : {}) };
}

/**
 * Puts the reroute in place on `mod` (node:https), from the env the builder
 * gave the CLI; nothing where it names no mirrors. Returns what puts it back.
 */
export function routeRegistryReads(env: Env, mod: { request: Request; get: typeof https.get } = https, send: Request = http.request): () => void {
  const mirrors = mirrorsOf(env);
  const forwarder = env[FORWARDER_VAR]?.trim();
  const refusals = env[REFUSALS_VAR]?.trim();
  if (mirrors.length === 0 || !forwarder) return () => {};
  const auth = forwarderAuth(readFileSync(`${env.DOCKER_CONFIG ?? `${env.HOME}/.docker`}/config.json`, "utf8"), forwarder);
  if (!auth) throw new Error(`the build's docker config holds no sign-in for ${forwarder}`);
  const { request, get } = mod;
  const routed = (...args: unknown[]): ClientRequest => {
    const { url, opts, cb } = partsOf(args);
    const { host, path } = targetOf(url, opts);
    const route = mirrorRoute(host, path, mirrors);
    if (route && "path" in route) return send(rerouted({ ...opts, method: opts.method ?? "GET" }, route.path, forwarder, auth), cb);
    if (route && refusals) appendFileSync(refusals, `${route.refused}\n`);
    return (request as (...a: unknown[]) => ClientRequest)(...args);
  };
  mod.request = routed as Request;
  mod.get = ((...args: unknown[]) => {
    const req = routed(...args);
    req.end();
    return req;
  }) as typeof https.get;
  return () => {
    mod.request = request;
    mod.get = get;
  };
}

/** The env the CLI runs with: the reroute loaded where the cell names mirrors, and the env as it was otherwise. */
export function cliEnv<E extends Env>(env: E, forwarder: string, refusals: string, preload = new URL(import.meta.url).pathname): E {
  if (mirrorsOf(env).length === 0) return env;
  return { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ` : ""}--import=${preload}`, [FORWARDER_VAR]: forwarder, [REFUSALS_VAR]: refusals } as E;
}

/** Why a build that read an unmirrored registry failed, naming that limit: each image by the first reference read of it; null where it read none. */
export function refusalWords(refused: string[], mirrors: string[]): string | null {
  const first = new Map<string, string>();
  for (const r of refused.map((x) => x.trim()).filter(Boolean)) {
    const repository = r.replace(/@sha256:[0-9a-f]+$/, "").replace(/:[^/:]+$/, "");
    if (!first.has(repository)) first.set(repository, r);
  }
  const images = [...first.values()];
  if (images.length === 0) return null;
  const registries = [...new Set(images.map((i) => i.split("/")[0]))];
  return `${images.join(", ")} ${images.length === 1 ? "is" : "are"} on ${registries.join(" and ")}, which this cell's Zot doesn't mirror: a cell with registries of its own reads images and Features only through its mirrors of ${mirrors.join(", ")} (the AWS pack's Known limits)`;
}

// Loaded by `--import` into the CLI's Node, where the builder named the mirrors.
if (process.env[MIRRORS_VAR] && process.env[FORWARDER_VAR]) routeRegistryReads(process.env);
