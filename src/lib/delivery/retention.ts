import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "../child-output";
import { promisify } from "node:util";
import { ZOT_PULL_HOST, zotDeliverLogin } from "../agent-images/build";
import { digestsNamed } from "../agent-images/prune";
import { shellEnv } from "../shell-env";
import { listDeliveries, listDeliveryTargets } from "../store/bound/deliveries";
import type { Delivery } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { chainOf, rollbackDepth } from "./chain";

/**
 * What afk's Zot keeps of a target's delivered copies (AFK-1144, split from
 * T10 of AFK-988's plan). Only a delivery changes `delivered/**` there
 * (AFK-792's lesson), so AFK-1001's prune never touches it, and nothing
 * freed it either: every delivery added a copy. After a delivery verifies,
 * the delivery code frees that target's copies but:
 *
 * - what the target runs: its newest delivered version, and whatever its
 *   moving tag (the target's name) names;
 * - the last N other versions it was delivered, N its chain's `rollback`
 *   ({@link rollbackDepth}, 3 where it says none or there's no chain), so a
 *   rollback always finds its image;
 * - anything another of the product's targets on the same registry and
 *   prefix keeps by the same rule, or a delivery to it in flight names;
 * - any digest a workload in the M5's cluster could run ({@link digestsRunningIn});
 * - any manifest carrying a tag a delivery didn't write (a commit or the
 *   target's name), so what it doesn't know of is never its to delete.
 *
 * Only a target whose registry is afk's own Zot, under `delivered/`, is
 * pruned: a client's registry is the delivered environment's, and its
 * retention is the client's. It deletes as Zot's `deliver` sign-in, the one
 * user that may delete in `delivered/**`; where that sign-in doesn't exist
 * yet it frees nothing and says so. A failure here never fails the delivery.
 */

const COMMIT = /^[0-9a-f]{40}$/;
const digestOf = (ref: string | undefined) => ref?.split("@")[1] ?? null;

/** Whether a target's delivered copies are afk's to prune: its registry is afk's own Zot, under `delivered/`. */
export function prunable(target: Pick<DeliveryTarget, "spec">): { host: string; prefix: string } | null {
  if (target.spec.kind !== "kubernetes" || !target.spec.registry) return null;
  const { host, prefix } = target.spec.registry;
  const p = prefix.replace(/^\/+|\/+$/g, "");
  if (host !== ZOT_PULL_HOST || !p.startsWith("delivered/")) return null;
  return { host, prefix: p };
}

/**
 * The image digests a target keeps by its own history: those of its newest
 * delivered version and of the `depth` distinct versions delivered before
 * it, newest first, plus what a delivery in flight pins. `history` is the
 * target's deliveries, newest first.
 */
export function keptByHistory(history: Delivery[], depth: number): Set<string> {
  const kept = new Set<string>();
  const versions: string[] = [];
  for (const d of history) {
    const inFlight = d.state === "evaluated" || d.state === "running";
    if (d.state === "delivered") {
      if (!versions.includes(d.version)) {
        if (versions.length > depth) continue;
        versions.push(d.version);
      }
    } else if (!inFlight) continue;
    for (const [key, ref] of Object.entries(d.pins)) {
      const digest = key.startsWith("image.") ? digestOf(ref) : null;
      if (digest) kept.add(digest);
    }
  }
  return kept;
}

/**
 * The digests the cluster's workloads could run, read from `kubectl get -o
 * json`'s items: every pod and controller, but a Deployment's old ReplicaSet
 * scaled to zero, whose template names what a target ran before and runs
 * nothing. afk rolls a target back by delivering again, never by `rollout
 * undo`, so those copies are the rollback depth's to keep, not the cluster's.
 */
export function digestsRunningIn(items: { kind?: string; spec?: { replicas?: number } }[]): Set<string> {
  return digestsNamed(JSON.stringify(items.filter((i) => !(i.kind === "ReplicaSet" && i.spec?.replicas === 0))));
}

async function digestsRunning(): Promise<Set<string>> {
  const env = await shellEnv().catch(() => ({ ...(process.env as Record<string, string>) }));
  const { stdout } = await promisify(execFile)(
    "kubectl",
    ["--context", "colima", "get", "pods,deployments,statefulsets,daemonsets,replicasets,jobs,cronjobs", "--all-namespaces", "-o", "json"],
    { env: env as NodeJS.ProcessEnv, timeout: 60_000, maxBuffer: CHILD_OUTPUT_BYTES },
  ).catch(rethrowNamed);
  return digestsRunningIn((JSON.parse(stdout) as { items?: { kind?: string; spec?: { replicas?: number } }[] }).items ?? []);
}

/** One manifest in a delivered repository: its digest and every tag naming it. */
export interface DeliveredManifest {
  repository: string;
  digest: string;
  tags: string[];
}

/**
 * Which manifests go: those no rule keeps. `targets` are the names of every
 * target sharing the prefix, whose moving tags always stay.
 */
export function retentionPlan(manifests: DeliveredManifest[], kept: Set<string>, inUse: Set<string>, targets: string[]): { keep: DeliveredManifest[]; remove: DeliveredManifest[] } {
  const keep: DeliveredManifest[] = [];
  const remove: DeliveredManifest[] = [];
  for (const m of manifests) {
    const foreign = m.tags.some((t) => !COMMIT.test(t));
    if (kept.has(m.digest) || inUse.has(m.digest) || foreign || targets.some((t) => m.tags.includes(t))) keep.push(m);
    else remove.push(m);
  }
  return { keep, remove };
}

/** afk's Zot as retention reads and deletes it. */
export interface DeliveredRegistry {
  /** Every repository under `prefix/`. */
  repositories(prefix: string): Promise<string[]>;
  /** Each manifest a repository's tags name. */
  manifests(repository: string): Promise<DeliveredManifest[]>;
  /** Delete a manifest by digest: true once it is gone. */
  remove(repository: string, digest: string): Promise<boolean>;
}

const ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
].join(", ");

/** afk's Zot, signed in as `deliver`. The sign-in stays in this process. */
export function zotDelivered(base: string, login: { username: string; password: string }): DeliveredRegistry {
  const authorization = `Basic ${Buffer.from(`${login.username}:${login.password}`).toString("base64")}`;
  const get = async (url: string, method = "GET") => {
    const res = await fetch(`${base}${url}`, { method, headers: { authorization, accept: ACCEPT } });
    if (!res.ok && res.status !== 404) throw new Error(`Zot answered ${res.status} to ${method} ${url}`);
    return res;
  };
  return {
    async repositories(prefix) {
      const out: string[] = [];
      let url: string | null = "/v2/_catalog?n=1000";
      while (url) {
        const res = await get(url);
        const body = (await res.json().catch(() => ({}))) as { repositories?: string[] };
        out.push(...(body.repositories ?? []).filter((r) => r.startsWith(`${prefix}/`)));
        const next = res.headers.get("link")?.match(/<([^>]+)>/)?.[1] ?? null;
        url = next && next !== url ? next : null;
      }
      return out;
    },
    async manifests(repository) {
      const res = await get(`/v2/${repository}/tags/list`);
      if (res.status === 404) return [];
      const tags = ((await res.json()) as { tags?: string[] | null }).tags ?? [];
      const byDigest = new Map<string, string[]>();
      for (const tag of tags) {
        const head = await get(`/v2/${repository}/manifests/${tag}`, "HEAD");
        const digest = head.headers.get("docker-content-digest");
        if (!head.ok || !digest) continue;
        byDigest.set(digest, [...(byDigest.get(digest) ?? []), tag]);
      }
      return [...byDigest].map(([digest, t]) => ({ repository, digest, tags: t.sort() }));
    },
    async remove(repository, digest) {
      const res = await fetch(`${base}/v2/${repository}/manifests/${digest}`, { method: "DELETE", headers: { authorization } });
      return res.status === 202 || res.status === 404;
    },
  };
}

export interface RetentionResult {
  kept: number;
  freed: string[];
  failed: string[];
}

export interface RetentionWorld {
  registry: () => Promise<DeliveredRegistry | null>;
  inUse: () => Promise<Set<string>>;
  targets: (productId: string) => Promise<DeliveryTarget[]>;
  history: (productId: string, target: string) => Promise<Delivery[]>;
  depth: (productId: string, target: string) => Promise<number>;
}

export const platformRetention: RetentionWorld = {
  async registry() {
    const login = await zotDeliverLogin();
    return login ? zotDelivered(`http://${ZOT_PULL_HOST}`, login) : null;
  },
  inUse: () => digestsRunning(),
  targets: async (productId) => listDeliveryTargets(productId),
  history: async (productId, target) => listDeliveries(productId, { target, limit: 500 }),
  async depth(productId, target) {
    const place = await chainOf(productId, target);
    return rollbackDepth(place?.chain.spec ?? {});
  },
};

/**
 * Free a target's delivered copies after a delivery to it verified, logging
 * each line. Null where the target's registry isn't afk's to prune.
 */
export async function freeDeliveredCopies(product: Product, target: DeliveryTarget, log: (line: string) => void, world: RetentionWorld = platformRetention): Promise<RetentionResult | null> {
  const where = prunable(target);
  if (!where) return null;
  const registry = await world.registry();
  if (!registry) {
    log(`retention: frees nothing in ${where.prefix}, since Zot has no deliver sign-in yet`);
    return { kept: 0, freed: [], failed: [] };
  }
  // Every target of the product on the same prefix keeps its own, and a cluster we can't read might be running anything.
  const sharing = (await world.targets(product.id)).filter((t) => {
    const w = prunable(t);
    return w?.host === where.host && w.prefix === where.prefix;
  });
  const kept = new Set<string>();
  for (const t of sharing) {
    const depth = await world.depth(product.id, t.name);
    for (const d of keptByHistory(await world.history(product.id, t.name), depth)) kept.add(d);
  }
  const inUse = await world.inUse();
  const result: RetentionResult = { kept: 0, freed: [], failed: [] };
  for (const repository of await registry.repositories(where.prefix)) {
    const plan = retentionPlan(await registry.manifests(repository), kept, inUse, sharing.map((t) => t.name));
    result.kept += plan.keep.length;
    for (const m of plan.remove) {
      const ref = `${m.repository}@${m.digest.slice(0, 19)}… (${m.tags.map((t) => t.slice(0, 7)).join(", ")})`;
      if (await registry.remove(m.repository, m.digest).catch(() => false)) result.freed.push(ref);
      else result.failed.push(ref);
    }
  }
  const depth = await world.depth(product.id, target.name);
  log(
    `retention: ${where.prefix} keeps ${result.kept} cop${result.kept === 1 ? "y" : "ies"} (what ${target.name} runs and the ${depth} version${depth === 1 ? "" : "s"} before)` +
      (result.freed.length ? `, freed ${result.freed.length}: ${result.freed.join("; ")}` : ", freed none") +
      (result.failed.length ? `; couldn't free ${result.failed.join("; ")}` : ""),
  );
  return result;
}
