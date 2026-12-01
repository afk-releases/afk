import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "../child-output";
import { promisify } from "node:util";
import { deleteImages, listBuiltImages } from "../store/bound/images";
import type { AgentImage, ImageKind } from "../domain/delivery-chains";
import { isReleaseVersion } from "../release-state";
import { shellEnv } from "../shell-env";
import { imagesEnabled, runnerOfCommit, ZOT_PULL_HOST, zotPushLogin } from "./build";
import { log } from "../log";

/**
 * What Zot keeps of afk's agent images (AFK-792). Every build pushes a new
 * manifest, and Zot keeps untagged manifests on purpose (anything held by
 * digest stays), so nothing ever freed them: Zot wrote 31 GB on 11 Oct 2026
 * onto the VM disk that holds the board's database.
 *
 * afk's server prunes, because only it knows which digests it still names.
 * Of the builds in the `images` table it keeps, per image (kind, product,
 * repo, service):
 *
 * - the newest {@link KEEP} that built;
 * - the runner of the commit this server runs (`runnerOfCommit`), which a
 *   spawn pulls, however far main has moved past the release;
 * - any build whose digest a workload in the cluster names.
 *
 * It deletes every other build's manifest through Zot's API, by digest, and
 * forgets the row, so no lookup names a digest Zot no longer holds; a kept
 * row whose manifest is gone (deleted by hand) is forgotten too. Zot's GC
 * then frees the blobs nothing refers to. It touches only digests the table
 * names, so what other instances built (the tier's environments), Mac
 * outputs and `delivered/**` are never its to delete.
 *
 * The registry is a parameter, so a cell's Zot (AFK-811) is pruned the same
 * way by whoever records its builds.
 */

const exec = promisify(execFile);

/** How many built images of each kind Zot keeps per image, newest first. */
export const KEEP: Record<ImageKind, number> = { runner: 5, default: 3, toolchain: 3, service: 3 };

/** The prune runs at most this often, from the images sweep. */
export const PRUNE_EVERY_MS = 60 * 60_000;

const keyOf = (i: AgentImage) => [i.kind, i.productId ?? "", i.repoName ?? "", i.name].join("\u0000");

export interface PrunePlan {
  /** The builds kept, whose manifests should still be in Zot. */
  keep: AgentImage[];
  /** Builds to forget whose digest Zot should delete. */
  remove: AgentImage[];
  /** Builds to forget whose digest stays, because a kept build or a workload names it too. */
  forget: AgentImage[];
}

/**
 * Which builds stay: the newest `keep` of each image, the ids in `pinned`,
 * and any whose digest is in `inUse`. `images` are built ones, newest first.
 */
export function prunePlan(images: AgentImage[], pinned: Set<string>, inUse: Set<string>, keep: Record<ImageKind, number> = KEEP): PrunePlan {
  const seen = new Map<string, number>();
  const kept: AgentImage[] = [];
  const rest: AgentImage[] = [];
  for (const image of images) {
    const k = keyOf(image);
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    if (n < keep[image.kind] || pinned.has(image.id) || (image.digest && inUse.has(image.digest))) kept.push(image);
    else rest.push(image);
  }
  const held = new Set(kept.map((i) => `${i.repository}@${i.digest}`));
  const plan: PrunePlan = { keep: kept, remove: [], forget: [] };
  for (const image of rest) {
    const ref = `${image.repository}@${image.digest}`;
    (held.has(ref) ? plan.forget : plan.remove).push(image);
  }
  return plan;
}

/** Every `sha256:` digest an image field in `text` names: a workload pulling by digest. */
export function digestsNamed(text: string): Set<string> {
  return new Set([...text.matchAll(/@(sha256:[0-9a-f]{64})/g)].map((m) => m[1]));
}

/** The digests the cluster's workloads name, pods and their controllers' templates alike. */
export async function digestsInUse(): Promise<Set<string>> {
  const env = await shellEnv().catch(() => ({ ...(process.env as Record<string, string>) }));
  const { stdout } = await exec(
    "kubectl",
    ["--context", "colima", "get", "pods,deployments,statefulsets,daemonsets,replicasets,jobs,cronjobs", "--all-namespaces", "-o", "json"],
    { env: env as NodeJS.ProcessEnv, timeout: 60_000, maxBuffer: CHILD_OUTPUT_BYTES },
  ).catch(rethrowNamed);
  return digestsNamed(stdout);
}

/** Zot's API, as the prune uses it. */
export interface Registry {
  /** Whether it holds the manifest; null where it would not say. */
  has(repository: string, digest: string): Promise<boolean | null>;
  /** Delete the manifest: true once it is gone, whether or not it was there. */
  remove(repository: string, digest: string): Promise<boolean>;
}

/** afk's Zot, signed in as `push`. The sign-in stays in this process: never an argument or an environment. */
export function zotRegistry(base: string, login: { username: string; password: string }): Registry {
  const authorization = `Basic ${Buffer.from(`${login.username}:${login.password}`).toString("base64")}`;
  const accept = ["application/vnd.oci.image.index.v1+json", "application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json", "application/vnd.docker.distribution.manifest.list.v2+json"].join(", ");
  const url = (repository: string, digest: string) => `${base}/v2/${repository}/manifests/${digest}`;
  return {
    async has(repository, digest) {
      const res = await fetch(url(repository, digest), { method: "HEAD", headers: { authorization, accept } });
      return res.ok ? true : res.status === 404 ? false : null;
    },
    async remove(repository, digest) {
      const res = await fetch(url(repository, digest), { method: "DELETE", headers: { authorization } });
      return res.status === 202 || res.status === 404;
    },
  };
}

export interface PruneResult {
  kept: number;
  deleted: number;
  forgotten: number;
  failed: number;
}

/** Carry out a plan against a registry, forgetting each row once its digest is dealt with. */
export async function applyPrune(plan: PrunePlan, registry: Registry, forget: (ids: string[]) => Promise<unknown>): Promise<PruneResult> {
  const gone: string[] = plan.forget.map((i) => i.id);
  let deleted = 0;
  let failed = 0;
  let missing = 0;
  for (const image of plan.remove) {
    if (await registry.remove(image.repository, image.digest!).catch(() => false)) {
      gone.push(image.id);
      deleted++;
    } else failed++;
  }
  for (const image of plan.keep) {
    if ((await registry.has(image.repository, image.digest!).catch(() => null)) === false) {
      gone.push(image.id);
      missing++;
    }
  }
  await forget(gone);
  return { kept: plan.keep.length - missing, deleted, forgotten: plan.forget.length + missing, failed };
}

const g = globalThis as unknown as { __afkImagesPrunedAt?: number };

/** One prune of afk's Zot, at most every {@link PRUNE_EVERY_MS}: what the images sweep calls each tick. */
export async function pruneImages(now = Date.now()): Promise<PruneResult | null> {
  if (!imagesEnabled()) return null;
  if (g.__afkImagesPrunedAt && now - g.__afkImagesPrunedAt < PRUNE_EVERY_MS) return null;
  g.__afkImagesPrunedAt = now;
  // A cluster we cannot read might be running anything: prune nothing.
  const inUse = await digestsInUse();
  const running = process.env.NEXT_PUBLIC_AFK_VERSION;
  const own = isReleaseVersion(running) ? await runnerOfCommit(running).catch(() => null) : null;
  const plan = prunePlan(await listBuiltImages(), new Set(own ? [own.id] : []), inUse);
  const result = await applyPrune(plan, zotRegistry(`http://${ZOT_PULL_HOST}`, await zotPushLogin()), (ids) => deleteImages(ids));
  if (result.deleted + result.forgotten + result.failed > 0) {
    log.info("images", `pruned Zot: ${result.deleted} deleted, ${result.forgotten} forgotten, ${result.kept} kept${result.failed ? `, ${result.failed} failed` : ""}`);
  }
  return result;
}
