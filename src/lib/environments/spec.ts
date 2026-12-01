import { parse as parseYaml } from "yaml";
import { INSTALL_WAIT_MAX, INSTALL_WAIT_MINUTES } from "../cells/types";

/**
 * `.afk/environment.yaml`: what a copy of a product runs (AFK-637, part
 * P27 of AFK-634's plan; ADR 0063), once its integration environment, which
 * AFK-10070 retired. One repo of a product carries it. A copy runs what the
 * product deploys, built from its own artefacts (images from its
 * Dockerfiles, its chart), never from the sessions' toolchain in
 * devcontainer.json, so a copy runs what stg runs.
 *
 * ```yaml
 * images:                         # built at the environment's commit, from this repo
 *   web:
 *     dockerfile: Dockerfile      # from the repo's root
 *     context: .                  # `.` when left out
 *     target: runtime             # a stage, optional
 *     args: { COMMIT_SHA: "${sha}", BUNDLE_VERSION: "0.1.${count}" }
 * chart:                          # a Helm chart …
 *   repo: shop-compose            # another repo of the product, at its main; this one at the commit when left out
 *   path: charts/shop
 *   values: [charts/shop/values-integration.yaml]
 *   set: { backOffice.image: "${image.web.repository}", backOffice.tag: "${image.web.tag}" }
 * manifests: deploy/              # … or a directory of plain manifests, applied in name order
 * integration:                    # what a copy adds to the above: integration's values, kept by name
 *   values: [charts/shop/values-integration.yaml]
 *   set: { manager.password: shop }
 * targets:                        # what differs on a delivery target afk rolls out itself (AFK-636)
 *   stg: { set: { replicas: "2" } }
 * open: "http://${host}:${port}/" # the card's Open ↗; this when left out
 * health: /health                 # fetched through the ingress once rolled out
 * install_wait: 25m               # how long a chart's install waits for its pods; 10m when left out
 * by_eye: stg                     # the delivery target by-eye checks look at (AFK-1953)
 * cluster: virtual                # it changes cluster-level things (an operator, a CRD): a virtual cluster of its own
 * ```
 *
 * Every string in `args`, `set`, `open` and a manifest is filled from:
 * `${sha}` and `${short}` (the commit), `${count}` (commits up to it),
 * `${env}` (integration, or a delivery target's name), `${namespace}`, `${host}` (the
 * environment's own name), `${port}` and `${scheme}` (how a browser reaches
 * it), `${origin}` (`${scheme}://${host}`, with the port where it isn't the
 * scheme's own), `${gateway.name}` and `${gateway.namespace}` (the Gateway a
 * route attaches to, where the environment's ingress is Gateway API; empty
 * elsewhere), and for each image
 * `${image.NAME}` (its pull reference, by digest), `${image.NAME.repository}`,
 * `${image.NAME.tag}` (the commit, a tag Zot holds beside the digest) and
 * `${image.NAME.digest}`, `${install.NAME}`, what the installation gives
 * its environments (`installValues`), and in a cell `${hub.environment-key}`,
 * the key the hub signs its products' Dos' driver tokens with (AFK-1367), and
 * `${install_wait}`, the whole minutes of `install_wait` that the install's
 * helm `--timeout` waits too, so a chart's own deadlines (a Deployment's
 * `progressDeadlineSeconds`) are worked out from the same wait (AFK-10057).
 *
 * An environment runs in the cell that serves its product's client (AFK-814,
 * ADR 0070), which decides its names: `${host}` is
 * `<env>-<slug>.<cell>.<domain>`, one label under the cell's wildcard
 * certificate, and a name `<anything>-${host}` is its own too
 * (`auth-${host}`): the cell's admission policy refuses a route for any
 * other name. The ingress is the cell's own, as its clients' production has
 * it: Dev Squad's cell is Gateway API on Envoy, so a route's parent is
 * `${gateway.namespace}` / `${gateway.name}`. It is `https`, on 443.
 *
 * `cluster: virtual` puts the environment in a virtual cluster (vcluster) of
 * its own in a cell, with its own API server, CRDs and operators, its pods
 * still on the cell's nodes. It says what the environment needs, not how afk
 * gives it, so a delivery target reads the same file unchanged.
 *
 * A namespace's default service account pulls from Zot, so nothing in a
 * chart or a manifest names a pull secret.
 *
 * **A `hub:` block is read in place of the top level** where a file has one
 * (AFK-1210): afk's own file kept its environment there, beside a `local:`
 * one that only a Mac's afk read, until AFK-2282 removed the Mac's shape, so
 * a commit of afk from before then still reads as the hub ran it. A file
 * with `local:` and no `hub:` is refused, since nothing runs a local
 * environment now, and `replaces:`, which named the runs an environment
 * retired, is read as nothing.
 *
 * **There is no demo environment** (AFK-1869): journeys and stills are
 * recorded on copies pinned to a commit, and stg moves only by delivery.
 * `demo: true`, or a block of a demo's overrides, is refused with that
 * reason. `demo: false` is still read, and means nothing, while a client
 * product's file still carries it (AFK-7104).
 *
 * **`by_eye`** (AFK-1953) names the delivery target the UX manager's by-eye
 * checks look at, for a product whose devices can't reach its integration
 * environment; left out, they look at integration. It is read from the top
 * level, with a `hub:` block or without, since it says where a person
 * looks, not how the environment runs.
 *
 * **No product keeps a long-lived integration** (AFK-10070, decision 11
 * of the release ladder's plan): no landing and no clock deploys one, and a
 * hub takes down one still standing (`environments/hub.ts`). Pinned copies
 * and a Do's own environment deploy the file's images, chart and values,
 * the `integration:` block's included, which keeps its name. AFK-5519 first
 * retired afk's own with `follows_main: false`: that key is still read, and
 * means nothing, while a file still carries it.
 */

export const ENVIRONMENT_PATH = ".afk/environment.yaml";

/** The port a delivery's own fills name for `${port}` (AFK-1195): the M5's loopback ingress's, kept for the targets that read it. */
export const ENVIRONMENTS_PORT = 2380;

/**
 * Integration, or a short-lived one: a Do's own, `do-<ref>` (AFK-814),
 * or a pinned copy, `do-copy-<sha7>-<hex>` (AFK-1851), which a cell takes as
 * a Do's own (`ENVIRONMENT_NAME` in cells/names.ts).
 */
export type EnvironmentName = "integration" | `do-${string}`;
/** A pinned copy's name prefix (AFK-1851): `copies.ts` ends them, never the Do's own sweep. */
export const COPY_PREFIX = "do-copy-";

/**
 * Whether an environment is a pinned copy (AFK-1851): the whole shape, not
 * the prefix, since a product whose refs start `COPY-` has Dos whose own
 * environments are `do-copy-<n>`, and a ref has one hyphen where a copy's
 * name has two.
 */
export function isCopy(env: string): boolean {
  return /^do-copy-[0-9a-f]{7}-[0-9a-f]{4}$/.test(env);
}
/** `install_wait`, in whole minutes: `25m`, or a bare `25`. */
function installWait(v: unknown): number {
  if (v === undefined || v === null) return INSTALL_WAIT_MINUTES;
  const m = /^\s*(\d+)\s*m?\s*$/.exec(String(v));
  const n = m ? Number(m[1]) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > INSTALL_WAIT_MAX) throw new EnvironmentSpecError(`install_wait is whole minutes from 1 to ${INSTALL_WAIT_MAX}, as \`25m\``);
  return n;
}

export const ENVIRONMENT_NAMES: readonly EnvironmentName[] = ["integration"];

export interface EnvImage {
  name: string;
  dockerfile: string;
  context: string;
  target: string | null;
  args: Record<string, string>;
  /**
   * Named build contexts (AFK-1080), each what afk passes as it: `previous`
   * is the same image built at the nearest earlier commit on main, as
   * a client product's Dockerfile carries the bundle one build back.
   */
  contexts: Record<string, "previous">;
}

export interface EnvOverrides {
  values: string[];
  set: Record<string, string>;
}

export type EnvDeploy =
  | { kind: "chart"; repo: string | null; path: string; values: string[]; set: Record<string, string> }
  | { kind: "manifests"; repo: string | null; path: string };

export interface ClusterSpec {
  kind: "cluster";
  images: EnvImage[];
  deploy: EnvDeploy;
  overrides: Record<EnvironmentName, EnvOverrides>;
  /** What differs on each delivery target afk itself rolls out (AFK-636): `targets.stg`, added to the above as `integration` is. */
  targets: Record<string, EnvOverrides>;
  open: string;
  health: string | null;
  /**
   * `install_wait`: the minutes a chart's install waits for its pods to be
   * ready (AFK-7861), `INSTALL_WAIT_MINUTES` when left out. The hub passes
   * it to the cell agent as helm's `--timeout`, and works the deadline of
   * its own ask out from it (`installAskMs`).
   */
  installWait: number;
  /** `cluster: virtual`: a virtual cluster of its own, for an environment that changes cluster-level things. */
  virtual: boolean;
  /** `by_eye`: the delivery target by-eye checks look at (AFK-1953), or null where none is named, and then they have nowhere to look (AFK-10070). */
  byEye: string | null;
  /**
   * `copy_secrets` (AFK-7610): each Secret a Do may put values into in a
   * copy of its own (`put_in_copy`), by name, with the keys it may write and
   * the workloads restarted once it has. Read from main's declaration only.
   */
  copySecrets: Record<string, CopySecret>;
}

/** One Secret `copy_secrets` lets a Do write in its own copy. */
export interface CopySecret {
  keys: string[];
  /** `deployment/<name>`, `statefulset/<name>` or `daemonset/<name>`, restarted after a write. */
  restart: string[];
}

/** What a product's `.afk/environment.yaml` declares: one cluster environment. */
export type EnvironmentSpec = ClusterSpec;

/** Why a `local:` environment is refused (AFK-2282). */
export const LOCAL_RETIRED =
  "a local environment ran as a process on a Mac's afk, which AFK-2282 removed: declare images and a chart or manifests, deployed in the cell that serves the product's client";

export class EnvironmentSpecError extends Error {}

const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

function record(v: unknown, where: string): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new EnvironmentSpecError(`${where} must be a map`);
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>).map(([k, x]) => {
      if (typeof x !== "string" && typeof x !== "number" && typeof x !== "boolean") throw new EnvironmentSpecError(`${where}.${k} must be a string`);
      return [k, String(x)];
    }),
  );
}

function strings(v: unknown, where: string): string[] {
  if (v === undefined || v === null) return [];
  const list = typeof v === "string" ? [v] : v;
  if (!Array.isArray(list) || list.some((x) => typeof x !== "string" || !x.trim())) throw new EnvironmentSpecError(`${where} must be a list of paths`);
  return list.map((x: string) => x.trim());
}

/** A path inside a repo, never out of it. */
function repoPath(v: unknown, where: string): string {
  if (typeof v !== "string" || !v.trim()) throw new EnvironmentSpecError(`${where} must be a path`);
  const p = v.trim().replace(/^\.\/+/, "") || ".";
  if (p.startsWith("/") || p.split("/").includes("..")) throw new EnvironmentSpecError(`${where} must stay inside the repo`);
  return p;
}

function overrides(v: unknown, where: string): EnvOverrides {
  if (v === undefined || v === null || v === true) return { values: [], set: {} };
  if (typeof v !== "object" || Array.isArray(v)) throw new EnvironmentSpecError(`${where} must be a map`);
  const o = v as Record<string, unknown>;
  return { values: strings(o.values, `${where}.values`).map((p) => repoPath(p, `${where}.values`)), set: record(o.set, `${where}.set`) };
}

function targetOverrides(v: unknown): Record<string, EnvOverrides> {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new EnvironmentSpecError("targets must be a map of target name to its values and set");
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>).map(([name, o]) => {
      if (!NAME.test(name)) throw new EnvironmentSpecError(`targets.${name}: a name is lower-case letters, digits, '.', '_' or '-'`);
      return [name, overrides(o, `targets.${name}`)];
    }),
  );
}

/** Parse the file. Throws {@link EnvironmentSpecError} naming what is wrong. */
export function parseEnvironmentSpec(text: string): EnvironmentSpec {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (e) {
    throw new EnvironmentSpecError(`not YAML: ${(e as Error).message}`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new EnvironmentSpecError("must be a map");
  const d = doc as Record<string, unknown>;
  const byEye = byEyeTarget(d.by_eye);

  // A commit of afk from before AFK-2282 keeps its environment in `hub:` (AFK-1210).
  if (d.hub !== undefined && d.hub !== null) {
    if (typeof d.hub !== "object" || Array.isArray(d.hub)) throw new EnvironmentSpecError("hub must be a map, a cluster environment");
    const h = d.hub as Record<string, unknown>;
    if (h.local !== undefined || h.hub !== undefined) throw new EnvironmentSpecError("hub is a cluster environment: it takes no local or hub of its own");
    return clusterSpec(h, byEye);
  }
  if (d.local !== undefined) throw new EnvironmentSpecError(LOCAL_RETIRED);
  return clusterSpec(d, byEye);
}

/** `by_eye`: a delivery target's name, or null where it is left out or names integration, which no product keeps (AFK-10070). */
function byEyeTarget(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !NAME.test(v.trim())) throw new EnvironmentSpecError("by_eye names a delivery target: lower-case letters, digits, '.', '_' or '-'");
  const name = v.trim();
  return name === "integration" ? null : name;
}

/** Why `demo:` is refused (AFK-1869). */
export const DEMO_RETIRED =
  "the demo environment is retired (AFK-1869): drop `demo:`. Journeys and stills are recorded on copies pinned to a commit, and stg moves only by delivery";

/** A cluster environment: the file's top level, or a hub's own block. */
function clusterSpec(d: Record<string, unknown>, byEye: string | null): ClusterSpec {
  const imagesIn = d.images ?? {};
  if (typeof imagesIn !== "object" || Array.isArray(imagesIn)) throw new EnvironmentSpecError("images must be a map of name to image");
  const images: EnvImage[] = Object.entries(imagesIn as Record<string, unknown>).map(([name, v]) => {
    if (!NAME.test(name)) throw new EnvironmentSpecError(`images.${name}: a name is lower-case letters, digits, '.', '_' or '-'`);
    const i = (v ?? {}) as Record<string, unknown>;
    return {
      name,
      dockerfile: repoPath(i.dockerfile ?? "Dockerfile", `images.${name}.dockerfile`),
      context: repoPath(i.context ?? ".", `images.${name}.context`),
      target: typeof i.target === "string" && i.target.trim() ? i.target.trim() : null,
      args: record(i.args, `images.${name}.args`),
      contexts: Object.fromEntries(
        Object.entries(record(i.contexts, `images.${name}.contexts`)).map(([k, v]) => {
          if (!NAME.test(k)) throw new EnvironmentSpecError(`images.${name}.contexts.${k}: a name is lower-case letters, digits, '.', '_' or '-'`);
          if (v !== "previous") throw new EnvironmentSpecError(`images.${name}.contexts.${k} is \`previous\`, the image built at the commit before, the one context afk passes`);
          return [k, "previous" as const];
        }),
      ),
    };
  });

  let deploy: EnvDeploy;
  if (d.chart !== undefined && d.manifests !== undefined) throw new EnvironmentSpecError("name a chart or manifests, not both");
  if (d.chart !== undefined) {
    const c = (d.chart ?? {}) as Record<string, unknown>;
    deploy = {
      kind: "chart",
      repo: typeof c.repo === "string" && c.repo.trim() ? c.repo.trim() : null,
      path: repoPath(c.path, "chart.path"),
      values: strings(c.values, "chart.values").map((p) => repoPath(p, "chart.values")),
      set: record(c.set, "chart.set"),
    };
  } else if (d.manifests !== undefined) {
    const m = d.manifests;
    if (typeof m === "string") deploy = { kind: "manifests", repo: null, path: repoPath(m, "manifests") };
    else {
      const o = (m ?? {}) as Record<string, unknown>;
      deploy = { kind: "manifests", repo: typeof o.repo === "string" && o.repo.trim() ? o.repo.trim() : null, path: repoPath(o.path, "manifests.path") };
    }
  } else {
    throw new EnvironmentSpecError("name a chart or manifests to deploy");
  }

  if (d.demo !== undefined && d.demo !== false) throw new EnvironmentSpecError(DEMO_RETIRED);

  let virtual = false;
  if (d.cluster !== undefined && d.cluster !== null) {
    if (d.cluster === "virtual") virtual = true;
    else if (d.cluster !== "namespace") throw new EnvironmentSpecError("cluster is `namespace` (the default) or `virtual`");
  }

  return {
    kind: "cluster",
    virtual,
    images,
    deploy,
    overrides: {
      integration: overrides(d.integration, "integration"),
    },
    targets: targetOverrides(d.targets),
    open: typeof d.open === "string" && d.open.trim() ? d.open.trim() : "${origin}/",
    health: typeof d.health === "string" && d.health.trim() ? (d.health.trim().startsWith("/") ? d.health.trim() : `/${d.health.trim()}`) : null,
    installWait: installWait(d.install_wait),
    byEye,
    copySecrets: copySecrets(d.copy_secrets),
  };
}

/** A Secret's name, as Kubernetes takes one: a DNS subdomain. */
export const SECRET_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
/** A key in a Secret's data. */
export const SECRET_KEY = /^[-._a-zA-Z0-9]{1,253}$/;
/** A workload a rollout restarts. */
export const RESTARTABLE = /^(deployment|statefulset|daemonset)\/[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;

/** `copy_secrets`: a map of Secret name to the keys a Do may write there and the workloads to restart (AFK-7610). */
function copySecrets(v: unknown): Record<string, CopySecret> {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new EnvironmentSpecError("copy_secrets must be a map of Secret name to its keys and restart");
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>).map(([name, o]) => {
      if (!SECRET_NAME.test(name)) throw new EnvironmentSpecError(`copy_secrets.${name}: a Secret's name is lower-case letters, digits, '.' or '-'`);
      if (!o || typeof o !== "object" || Array.isArray(o)) throw new EnvironmentSpecError(`copy_secrets.${name} must be a map with keys and restart`);
      const c = o as Record<string, unknown>;
      const keys = Array.isArray(c.keys) ? c.keys : [];
      if (!keys.length || keys.some((k) => typeof k !== "string" || !SECRET_KEY.test(k))) throw new EnvironmentSpecError(`copy_secrets.${name}.keys must list the keys a Do may write: letters, digits, '-', '_' or '.'`);
      const restart = c.restart === undefined || c.restart === null ? [] : c.restart;
      if (!Array.isArray(restart) || restart.some((w) => typeof w !== "string" || !RESTARTABLE.test(w))) throw new EnvironmentSpecError(`copy_secrets.${name}.restart lists workloads: deployment/<name>, statefulset/<name> or daemonset/<name>`);
      return [name, { keys: [...new Set(keys as string[])], restart: [...new Set(restart as string[])] }];
    }),
  );
}

/** What `${…}` placeholders are filled from. */
export interface Fill {
  sha: string;
  count: number;
  /** The environment, or the delivery target's name. */
  env: EnvironmentName | string;
  namespace: string;
  host: string;
  port: number;
  /** `https` in a cell; a delivery's own fill may name another. */
  scheme: string;
  /** The Gateway a route attaches to, where the ingress is Gateway API; empty strings elsewhere. */
  gateway: { name: string; namespace: string };
  images: Record<string, { repository: string; digest: string; tag: string; ref: string }>;
  /** What the installation gives its environments (AFK-1210): `${install.NAME}`, the hub's `AFK_INSTALL_VALUES` where not given. */
  install: Record<string, string>;
  /**
   * What the hub deploying it gives an environment in a cell (AFK-1367):
   * `${hub.environment-key}`, the public key its Dos' driver tokens are
   * signed with (`gateway/environment-token.ts`). Absent on a Mac.
   */
  hub: Record<string, string>;
  /** `${install_wait}`: the minutes the install waits, the very number handed to the cell agent (AFK-10057). */
  installWait: number;
}

/**
 * What an installation gives its products' environments (AFK-1210), so a
 * product's tracked tree names none of an installation's own details: the
 * hub chart's `environments.install`, as `AFK_INSTALL_VALUES` (a JSON map
 * of name to string). afk-integration reads its identity provider's issuer
 * and app, and who its admins are, from it.
 */
export function installValues(env: Record<string, string | undefined> = process.env): Record<string, string> {
  try {
    const v = JSON.parse(env.AFK_INSTALL_VALUES || "{}") as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === "string" ? x : JSON.stringify(x)]));
  } catch {
    return {};
  }
}

/** Fill `${…}` in `text`. An unknown placeholder is an error, never left in place. */
export function fill(text: string, f: Partial<Fill>): string {
  return text.replace(/\$\{([a-zA-Z0-9._-]+)\}/g, (whole, key: string) => {
    const scalar: Record<string, unknown> = {
      sha: f.sha,
      short: f.sha?.slice(0, 7),
      count: f.count,
      env: f.env,
      namespace: f.namespace,
      host: f.host,
      port: f.port,
      scheme: f.scheme,
      origin: f.host === undefined || f.port === undefined || f.scheme === undefined ? undefined : originOf(f.scheme, f.host, f.port),
      "gateway.name": f.gateway?.name,
      "gateway.namespace": f.gateway?.namespace,
      install_wait: f.installWait,
    };
    if (key in scalar) {
      if (scalar[key] === undefined) throw new EnvironmentSpecError(`${whole} isn't known yet where it is used`);
      return String(scalar[key]);
    }
    if (key.startsWith("hub.")) {
      const v = f.hub?.[key.slice("hub.".length)];
      if (v === undefined) throw new EnvironmentSpecError(`${whole} is given only by a hub, to an environment in a cell`);
      return v;
    }
    if (key.startsWith("install.")) {
      const v = (f.install ?? installValues())[key.slice("install.".length)];
      if (v === undefined) throw new EnvironmentSpecError(`${whole} is a value this installation doesn't give its environments`);
      return v;
    }
    const m = /^image\.([a-z0-9._-]+?)(?:\.(repository|tag|digest))?$/.exec(key);
    const image = m && f.images?.[m[1]];
    if (m && image) return m[2] ? image[m[2] as "repository" | "tag" | "digest"] : image.ref;
    throw new EnvironmentSpecError(`${whole} names nothing afk fills`);
  });
}

/** `scheme://host`, with the port only where it isn't the scheme's own. */
export function originOf(scheme: string, host: string, port: number): string {
  const own = (scheme === "https" && port === 443) || (scheme === "http" && port === 80);
  return own ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
}

