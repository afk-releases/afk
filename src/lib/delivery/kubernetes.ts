import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parseAllDocuments } from "yaml";
import { treeCheckout, type DeliveryBuildSecret, deliveryRepository } from "../agent-images/build";
import { lastDelivered, listDeliveries } from "../store/bound/deliveries";
import { onHub } from "../hub";
import { isOpenBaoRef } from "../openbao";
import type { ChangeItem } from "../domain/declared-tools";
import { imageFirst, parseKubectlDiff } from "./kubectl-diff";
import type { ProductRepo } from "../domain/products";
import type { KubernetesTargetSpec, TargetConfigStore } from "../domain/releases";
import { declaredEnvironment, hostOf } from "../environments/declared";
import { gitDirOf } from "../environments/deploy";
import { ENVIRONMENT_PATH, ENVIRONMENTS_PORT, EnvironmentSpecError, fill, parseEnvironmentSpec, type ClusterSpec, type EnvironmentName, type Fill } from "../environments/spec";
import { bareRepoPath, prepareBare } from "../git-remote";
import { githubRepoOf } from "../git-of-record";
import { movePointerThroughApp, recordHeadThroughApp } from "../connections/app-routes";
import { repoDirName } from "../repo-path";
import { configChanges, hashOf, HASH_ANNOTATION, keyVaultHashes, writeKeyVault, type DesiredConfig } from "./config";
import { argocdRun } from "./argocd";
import { projectChanges, secretStoreChanges } from "./beyond-workload";
import { kubeAs as kube, must, run, tool } from "./exec";
import { copyImage, digestOf } from "./registry";
import { prunable } from "./retention";
import { waitHealthy } from "./health";
import { valueAt } from "./values";
import { imageCommits } from "./image-commits";
import { DELIVERY_BUILD_ARG, deliveryBuildArgProblem, deliveryBuildArg, readBuildSecret, readDeliverySecret } from "./secrets";
import type { DeliveryContext, Evaluation, TargetAdapter } from "./types";
import { MAIN_UNREAD, mainRefOf } from "../main-ref";

/**
 * A Kubernetes target (AFK-636, ADR 0064): a deploy pointer in one of the
 * product's repos, which only deliveries move, and what follows it.
 *
 * Its change set, in the order it is executed:
 * - `image`: each image `.afk/environment.yaml` names, built at the version
 *   in afk's Zot and copied by digest into the target's own registry. A
 *   target naming `images` (AFK-1080) takes them from another repo instead,
 *   each built at the commit the version's values name for it, and tagged
 *   there with that commit, the tag those values pull it by;
 * - `config`: the keys its own store should hold, by name and hash;
 * - `migration`: what the version would run, from the product's own command,
 *   run in the images repo for a target naming `images` (AFK-11152);
 * - `pointer`: the branch, from the commit it names to the version;
 * - `workload`: what changes in the cluster: ArgoCD's diff for the version,
 *   or, where afk rolls the target out itself, `kubectl diff` of the
 *   declaration rendered for it;
 * - `project` and `secrets`, for a target ArgoCD syncs (AFK-1145): what the
 *   version changes about the AppProject the app runs under and the secret
 *   stores it reads, which its diff leaves out (`beyond-workload.ts`).
 * Migrations run as the version's workload starts, as they always have;
 * the change set is where they are judged.
 */

type Spec = KubernetesTargetSpec;

const specOf = (ctx: DeliveryContext): Spec => {
  if (ctx.target.spec.kind !== "kubernetes") throw new Error(`${ctx.target.name} is not a Kubernetes target`);
  return ctx.target.spec;
};

function repoOf(ctx: DeliveryContext, name: string): ProductRepo {
  const repo = ctx.product.repos.find((r) => r.name === name);
  if (!repo) throw new Error(`${ctx.product.name} has no repo ${name}, which ${ctx.target.name}'s pointer names`);
  return repo;
}

const bare = (ctx: DeliveryContext, repo: ProductRepo) => bareRepoPath(ctx.product.slug, repo.name);

/* ---------- the pointer ---------- */

/** What the pointer names now: on the git of record where the repo has one, else on afk's remote. */
async function pointerHead(ctx: DeliveryContext, repo: ProductRepo, branch: string): Promise<string | null> {
  if (githubRepoOf(repo.remoteUrl)) return recordHeadThroughApp(repo, branch, "claim");
  const r = await run(tool("git"), ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], { cwd: bare(ctx, repo) });
  return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
}

async function pointerItem(ctx: DeliveryContext, spec: Spec): Promise<{ item: ChangeItem | null; head: string | null }> {
  const repo = repoOf(ctx, spec.pointer.repo);
  // A pointer only ever names a commit already on main (AFK-636's rule).
  const main = await mainRefOf(bare(ctx, repo));
  if (!main) throw new Error(`${repo.name}: ${MAIN_UNREAD}`);
  const onMain = await run(tool("git"), ["merge-base", "--is-ancestor", ctx.version, main], { cwd: bare(ctx, repo) });
  if (!onMain.ok) throw new Error(`${ctx.version.slice(0, 7)} is not on ${repo.name}'s main, and a deploy pointer only names a commit on main`);
  const head = await pointerHead(ctx, repo, spec.pointer.branch);
  const item = head === ctx.version ? null : { adapter: "pointer" as const, what: spec.pointer.branch, where: repo.name, from: head, to: ctx.version };
  return { item, head };
}

async function movePointer(ctx: DeliveryContext, spec: Spec, from: string | null): Promise<void> {
  const repo = repoOf(ctx, spec.pointer.repo);
  const ref = `refs/heads/${spec.pointer.branch}`;
  if (githubRepoOf(repo.remoteUrl)) await movePointerThroughApp(repo, spec.pointer.branch, ctx.version, from);
  // afk's remote keeps the pointer too, so every reader sees one place move. Its old value is the lease.
  await must(tool("git"), ["update-ref", ref, ctx.version, ...(from && !githubRepoOf(repo.remoteUrl) ? [from] : [])], `moving ${spec.pointer.branch}`, { cwd: bare(ctx, repo) });
  ctx.log(`moved ${repo.name} ${spec.pointer.branch} → ${ctx.version.slice(0, 7)}`);
}

/* ---------- the version's checkout, its images and how it renders ---------- */

interface Built {
  dir: string;
  spec: ClusterSpec | null;
  fill: Partial<Fill>;
  /** Each image's source on afk's Zot, by digest, the commit its copy is tagged with, and where it was built for which platform. */
  sources: Record<string, { ref: string; digest: string; tag: string; where?: string }>;
}

/**
 * Build the images `declared` names at `sha`, for the target (AFK-1195): for
 * the platform it declares, never the builder's: in the cell that serves the
 * product's client, as a Job in its delivery namespace. The dev server builds
 * none (AFK-2282).
 */
async function buildForTarget(
  ctx: DeliveryContext,
  spec: Spec,
  repo: ProductRepo,
  dir: string,
  sha: string,
  declared: ClusterSpec,
  f: Partial<Fill>,
): Promise<Built["sources"]> {
  const platform = spec.platform;
  if (!platform) throw new Error(`${ctx.target.name} declares no platform, so afk can't tell what to build its images for: declare it with set_target (platform: linux/amd64 or linux/arm64)`);
  const prior = await lastDelivered(ctx.product.id, ctx.target.name);
  const own = deliveryRepository(ctx.product.slug, ctx.target.name);
  // A delivery's own build carries the target's own last delivered image as `previous`, never an environment's (AFK-1168's rule).
  const previous = (image: string): string | null => {
    const ref = prior?.pins[`image.${image}`];
    return ref && ref.includes(`/${own}/${image}@`) ? ref : null;
  };
  // The build secrets the target names (AFK-1168), for its own builds of those images alone.
  const named = spec.buildSecrets ?? {};
  if (!spec.images) {
    for (const image of Object.keys(named)) {
      if (!declared.images.some((i) => i.name === image)) throw new Error(`${ctx.target.name} names a build secret for ${image}, and ${repo.name} at ${sha.slice(0, 7)} declares no image ${image}`);
    }
  }
  // Each image that mounts a secret declares the delivery build's arg, which keys its steps apart from an environment's in BuildKit's cache.
  for (const image of Object.keys(named)) {
    const i = declared.images.find((x) => x.name === image);
    if (!i) continue;
    const file = path.join(/*turbopackIgnore: true*/ dir, i.dockerfile);
    const text = await readIfThere(file);
    const problem = text !== null ? deliveryBuildArgProblem(text) : "it isn't in the version";
    if (problem) {
      throw new Error(
        `${ctx.target.name} names a build secret for ${image}, and ${repo.name}'s ${i.dockerfile} at ${sha.slice(0, 7)} won't key it apart: ${problem}. Each stage that mounts a secret declares ARG ${DELIVERY_BUILD_ARG} after its FROM and before that step, since BuildKit keeps a secret out of its cache key, and without it the build would reuse a step an environment built with no secret`,
      );
    }
  }
  const mounts = (image: string) => {
    const ids = Object.keys(named[image] ?? {}).sort();
    return ids.length ? `, mounting build secret${ids.length > 1 ? "s" : ""} ${ids.map((id) => `${id} from ${named[image][id]}`).join(", ")}` : "";
  };
  if (!onHub()) throw new Error(`${ctx.target.name}'s images build only in a cell, through a hub: this afk is a dev server, which builds none`);
  const { buildForDeliveryInCell } = await import("../cells/delivery-builds");
  const secrets: Record<string, { id: string; ref: string; field: string }[]> = {};
  const args: Record<string, string> = {};
  for (const [image, ids] of Object.entries(named)) {
    if (!declared.images.some((i) => i.name === image)) continue;
    secrets[image] = [];
    const read: Record<string, DeliveryBuildSecret> = {};
    for (const [id, ref] of Object.entries(ids).sort(([a], [b]) => a.localeCompare(b))) {
      if (!isOpenBaoRef(ref)) throw new Error(`${ctx.target.name}'s build secret ${id} is ${ref}, and a cell's build reads a build secret only from OpenBao`);
      // The hub reads which field holds it, and keys the build's arg on it; the value itself goes to the cell's build alone, synced from OpenBao there.
      const got = await readBuildSecret(ref, id);
      secrets[image].push({ id, ref, field: got.field });
      read[id] = { ref, value: got.value };
    }
    args[image] = await deliveryBuildArg(ctx.target.name, read);
  }
  const signed = { ...declared, images: declared.images.map((i) => (args[i.name] ? { ...i, args: { ...i.args, [DELIVERY_BUILD_ARG]: args[i.name] } } : i)) };
  const built = await buildForDeliveryInCell({ product: ctx.product, target: ctx.target.name, platform, repo, gitDir: await gitDirOf(ctx.product, repo), sha, spec: signed, fill: f, previous, secrets: (image) => secrets[image] ?? [], log: ctx.log });
  return Object.fromEntries(Object.entries(built.images).map(([name, x]) => [name, { ref: x.ref, digest: x.digest, tag: sha, where: `built in cell ${built.cell} for ${platform}${built.emulated ? `, emulated on ${built.native}` : ""}${mounts(name)}` }]));
}

export { valueAt } from "./values";

/** The images a cross-repo target takes (AFK-1080): each built in its own repo at the commit the version names. */
/**
 * A redelivery of a version this target ran before, on afk's own Zot
 * (AFK-1144): each image is the exact digest that delivery copied, never a
 * rebuild, which could come out different. From its pinned source while Zot
 * still holds it, else from the target's own copy, which retention keeps for
 * the chain's rollback depth. Null where the target isn't on afk's Zot, never
 * ran the version, or neither copy is there: then it builds as before.
 */
async function redelivered(ctx: DeliveryContext, spec: Spec, names: string[], tagOf: (image: string) => string): Promise<Built["sources"] | null> {
  if (!spec.registry || !prunable(ctx.target)) return null;
  const [before] = await listDeliveries(ctx.product.id, { target: ctx.target.name, state: "delivered", version: ctx.version, limit: 1 });
  if (!before || !names.every((n) => before.pins[`image.${n}`]?.includes("@sha256:"))) return null;
  const sources: Built["sources"] = {};
  for (const name of names) {
    const ref = before.pins[`image.${name}`];
    const digest = ref.split("@")[1];
    const kept = `${targetRepository(spec, name)}@${digest}`;
    const source = (await digestOf(ref, null).catch(() => null)) === digest ? ref : (await digestOf(kept, spec.registry.credential).catch(() => null)) === digest ? kept : null;
    if (!source) return null;
    sources[name] = { ref: source, digest, tag: tagOf(name), where: `as ${ctx.target.name} ran it at ${ctx.version.slice(0, 7)}${source === kept ? ", from its own kept copy" : ""}` };
  }
  ctx.log(`${names.join(", ")}: the digest${names.length === 1 ? "" : "s"} ${ctx.target.name} ran at ${ctx.version.slice(0, 7)}, not rebuilt`);
  return sources;
}

/** The image a target's migrations are judged on runs at every version it takes (AFK-11152): refused before anything builds where the version's value is empty. */
function migratingRuns(ctx: DeliveryContext, spec: Spec, commits: Record<string, string>): void {
  const image = spec.migrations?.image;
  const from = image ? spec.images?.from[image] : undefined;
  if (from === undefined) return;
  if (commits[image!]) return;
  throw new Error(`${from} is empty at ${ctx.version.slice(0, 7)}, and ${ctx.target.name}'s migrations are judged on ${image}, so every version it takes runs ${image}`);
}

async function prepareCrossRepo(ctx: DeliveryContext, spec: Spec, b: Built, pins?: Record<string, string>): Promise<void> {
  const images = spec.images!;
  const imageRepo = repoOf(ctx, images.repo);
  const imageGit = bare(ctx, imageRepo);
  await prepareBare(imageGit, imageRepo.localPath);
  const commits = await imageCommits((file) => readIfThere(path.join(/*turbopackIgnore: true*/ b.dir, file)), images.from, imageGit, imageRepo.name);
  migratingRuns(ctx, spec, commits);
  // The confirming call's look reads the judged sources rather than building again.
  const pinned = pins && Object.keys(commits).every((i) => pins[`image.${i}`]);
  const again = pinned ? null : await redelivered(ctx, spec, Object.keys(commits), (image) => commits[image]);
  const byCommit = new Map<string, string[]>();
  for (const [image, sha] of Object.entries(commits)) byCommit.set(sha, [...(byCommit.get(sha) ?? []), image]);
  for (const [sha, names] of byCommit) {
    if (pinned || again) {
      if (again) {
        for (const name of names) b.sources[name] = again[name];
        continue;
      }
      for (const name of names) b.sources[name] = { ref: pins![`image.${name}`], digest: pins![`image.${name}`].split("@")[1], tag: sha, where: pins![`built.${name}`] || undefined };
      continue;
    }
    const dir = (await treeCheckout(ctx.product, imageRepo, sha, path.join(/*turbopackIgnore: true*/ ctx.work, `${repoDirName(imageRepo.name)}-${sha.slice(0, 12)}`))).dir;
    const file = path.join(/*turbopackIgnore: true*/ dir, ENVIRONMENT_PATH);
    const text = await readIfThere(file);
    if (text === null) throw new Error(`${imageRepo.name} at ${sha.slice(0, 7)} has no ${ENVIRONMENT_PATH} to build ${names.join(", ")} from`);
    const declared = parseEnvironmentSpec(text);
    if (declared.kind !== "cluster") throw new Error(`${imageRepo.name}'s environment at ${sha.slice(0, 7)} is a process on the Mac, which builds no images`);
    for (const name of names) {
      if (!declared.images.some((i) => i.name === name)) throw new Error(`${imageRepo.name} at ${sha.slice(0, 7)} declares no image ${name}`);
    }
    // What a target afk rolls out renders: the declaration at the first image's commit.
    if (!b.spec) b.spec = declared;
    const count = Number((await must(tool("git"), ["rev-list", "--count", sha], "counting commits", { cwd: dir })) || 0);
    ctx.log(`building ${names.join(", ")} from ${imageRepo.name} at ${sha.slice(0, 7)}`);
    const built = await buildForTarget(ctx, spec, imageRepo, dir, sha, { ...declared, images: declared.images.filter((i) => names.includes(i.name)) }, { ...b.fill, sha, count });
    for (const [name, x] of Object.entries(built)) b.sources[name] = x;
  }
  if ((pinned || again) && !b.spec) {
    // The look still renders what a target afk rolls out would apply: the declaration at the first image's commit.
    const first = Object.values(commits)[0];
    if (first) {
      const text = await run(tool("git"), ["show", `${first}:${ENVIRONMENT_PATH}`], { cwd: imageGit });
      if (text.ok) {
        const declared = parseEnvironmentSpec(text.stdout);
        if (declared.kind === "cluster") b.spec = declared;
      }
    }
  }
}

async function prepare(ctx: DeliveryContext, spec: Spec, pins?: Record<string, string>): Promise<Built> {
  const repo = repoOf(ctx, spec.pointer.repo);
  const { dir } = await treeCheckout(ctx.product, repo, ctx.version, path.join(/*turbopackIgnore: true*/ ctx.work, repoDirName(repo.name)));
  const namespace = spec.sync.by === "afk" ? spec.sync.namespace : ctx.target.name;
  const count = Number((await must(tool("git"), ["rev-list", "--count", ctx.version], "counting commits", { cwd: dir })) || 0);
  const f: Partial<Fill> = { sha: ctx.version, count, env: ctx.target.name, namespace, host: hostOf(ctx.product, ctx.target.name as EnvironmentName), port: ENVIRONMENTS_PORT, images: {} };
  const b: Built = { dir, spec: null, fill: f, sources: {} };
  if (spec.images) {
    await prepareCrossRepo(ctx, spec, b, pins);
  } else {
    const declared = await declaredEnvironment(ctx.product);
    const cluster = declared?.spec?.kind === "cluster" && declared.repo.name === repo.name ? declared.spec : null;
    b.spec = cluster;
    if (cluster && cluster.images.length > 0) {
      // The confirming call's look reads the judged sources rather than building again.
      const pinned = pins && cluster.images.every((i) => pins[`image.${i.name}`]);
      if (pinned) {
        for (const i of cluster.images) {
          const ref = pins[`image.${i.name}`];
          b.sources[i.name] = { ref, digest: ref.split("@")[1], tag: ctx.version, where: pins[`built.${i.name}`] || undefined };
        }
      } else {
        const again = await redelivered(ctx, spec, cluster.images.map((i) => i.name), () => ctx.version);
        if (!again) ctx.log(`building ${cluster.images.map((i) => i.name).join(", ")} at ${ctx.version.slice(0, 7)}`);
        const built = again ?? (await buildForTarget(ctx, spec, repo, dir, ctx.version, cluster, f));
        for (const [name, x] of Object.entries(built)) b.sources[name] = x;
      }
    } else if (spec.registry) {
      throw new Error(`${ctx.target.name} names a registry, but ${repo.name} at ${ctx.version.slice(0, 7)} declares no images in .afk/environment.yaml`);
    }
  }
  for (const [name, x] of Object.entries(b.sources)) {
    const ref = spec.registry ? `${targetRepository(spec, name)}@${x.digest}` : x.ref;
    f.images![name] = { ref, repository: ref.split("@")[0], digest: x.digest, tag: x.tag };
  }
  return b;
}

const targetRepository = (spec: Spec, image: string) => `${spec.registry!.host}/${spec.registry!.prefix.replace(/^\/+|\/+$/g, "")}/${image}`;

/** The declaration rendered for the target: every manifest, filled, as one stream. */
async function render(ctx: DeliveryContext, b: Built): Promise<string> {
  try {
    return await renderFilled(ctx, b);
  } catch (e) {
    if (!(e instanceof EnvironmentSpecError)) throw e;
    const sync = specOf(ctx).sync;
    throw new Error(
      `rendering ${ctx.target.name}: ${e.message}${sync.by === "afk" ? ` (afk fills \${scheme}, \${origin} and \${gateway.*} only for an environment in a cell, never for a delivery target such as ${ctx.target.name})` : ""}`,
    );
  }
}

async function renderFilled(ctx: DeliveryContext, b: Built): Promise<string> {
  const cluster = b.spec;
  if (!cluster) throw new Error(`${ctx.product.name} declares no cluster environment in ${specOf(ctx).pointer.repo}, so afk has nothing to roll out to ${ctx.target.name}`);
  const o = cluster.targets[ctx.target.name] ?? { values: [], set: {} };
  const pointerRepo = specOf(ctx).pointer.repo;
  // A cross-repo target's declaration is in its image repo, and names the pointer's repo as where it deploys from.
  if ((cluster.deploy.repo ?? (specOf(ctx).images?.repo ?? pointerRepo)) !== pointerRepo) {
    throw new Error(`the chart is in ${cluster.deploy.repo ?? specOf(ctx).images?.repo}, and a target afk rolls out renders only from the repo its pointer names`);
  }
  if (cluster.deploy.kind === "chart") {
    const values = [...cluster.deploy.values, ...o.values].map((v) => path.join(/*turbopackIgnore: true*/ b.dir, v));
    for (const v of values) if (!(await stat(/*turbopackIgnore: true*/ v).catch(() => null))) throw new Error(`values file ${path.relative(b.dir, v)} doesn't exist`);
    const set = { ...cluster.deploy.set, ...o.set };
    return must(
      tool("helm"),
      [
        "template", ctx.target.name, path.join(/*turbopackIgnore: true*/ b.dir, cluster.deploy.path),
        "--namespace", String(b.fill.namespace),
        ...values.flatMap((v) => ["-f", v]),
        ...Object.entries(set).flatMap(([k, v]) => ["--set", `${k}=${fill(v, b.fill).replace(/,/g, "\\,")}`]),
      ],
      "helm template",
    );
  }
  const dirOf = path.join(/*turbopackIgnore: true*/ b.dir, cluster.deploy.path);
  if (!(await stat(/*turbopackIgnore: true*/ dirOf).catch(() => null))?.isDirectory()) throw new Error(`manifests directory ${cluster.deploy.path} doesn't exist`);
  // One manifest at a time, each awaited: the checkout is on afk-home, a hub's shared volume (AFK-14254).
  const docs: string[] = [];
  for (const n of (await readdir(/*turbopackIgnore: true*/ dirOf)).filter((n) => /\.ya?ml$/.test(n)).sort()) {
    docs.push(fill(await readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dirOf, n), "utf8"), b.fill));
  }
  return docs.join("\n---\n");
}

/** A file of a call's checkout, or null where the version has none, read through `node:fs/promises`, since the checkout is on afk-home (AFK-14254). */
async function readIfThere(file: string): Promise<string | null> {
  try {
    return await readFile(/*turbopackIgnore: true*/ file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw e;
  }
}

/** Each resource a rendered stream holds, as `Kind/name`. */
export function resourcesOf(stream: string): string[] {
  return parseAllDocuments(stream)
    .map((d) => d.toJS() as { kind?: string; metadata?: { name?: string } } | null)
    .filter((d): d is { kind: string; metadata: { name: string } } => !!d?.kind && !!d.metadata?.name)
    .map((d) => `${d.kind}/${d.metadata.name}`);
}

/* ---------- kubectl, as the target ---------- */

async function workloadItems(ctx: DeliveryContext, spec: Spec, b: Built): Promise<ChangeItem[]> {
  if (spec.sync.by === "argocd") return argocdDiff(ctx, spec.sync);
  const sync = spec.sync;
  const stream = await render(ctx, b);
  return kube(sync, async (k) => {
    const ns = await k(["get", "namespace", sync.namespace, "-o", "name"]);
    if (!ns.ok) return resourcesOf(stream).map((r) => ({ adapter: "workload" as const, what: r, where: sync.namespace, from: null, to: "new" }));
    const d = await k(["-n", sync.namespace, "diff", "-f", "-"], stream);
    // kubectl diff exits 1 where there is a difference, and above 1 where it failed.
    if (!d.ok && d.code !== 1) throw new Error(`kubectl diff failed: ${d.out.slice(-1000)}`);
    return parseKubectlDiff(d.stdout, sync.namespace);
  });
}

async function rollOut(ctx: DeliveryContext, spec: Spec, b: Built): Promise<void> {
  const sync = spec.sync;
  if (sync.by !== "afk") return;
  const stream = await render(ctx, b);
  await kube(sync, async (k) => {
    const ok = async (r: ReturnType<typeof k>, what: string) => {
      const x = await r;
      if (!x.ok) throw new Error(`${what} failed: ${x.out.slice(-1000)}`);
      return x.stdout;
    };
    const ns = { apiVersion: "v1", kind: "Namespace", metadata: { name: sync.namespace, labels: { "afk.dev/product": ctx.product.slug, "afk.dev/target": ctx.target.name, "app.kubernetes.io/managed-by": "afk" } } };
    await ok(k(["apply", "-f", "-"], JSON.stringify(ns)), "making the namespace");
    ctx.log(await ok(k(["-n", sync.namespace, "apply", "-f", "-"], stream), "kubectl apply"));
    for (const r of resourcesOf(stream).filter((x) => /^(Deployment|StatefulSet)\//.test(x))) {
      ctx.log(await ok(k(["-n", sync.namespace, "rollout", "status", r, "--timeout=10m"]), `${r}'s rollout`));
    }
  });
}

/* ---------- ArgoCD ---------- */

async function argocd(sync: Extract<Spec["sync"], { by: "argocd" }>, args: string[]): Promise<ReturnType<typeof run>> {
  // The server and token travel in the environment, never in argv (`argocd.ts`).
  let token: string | null = null;
  if (sync.credential) {
    const c = await readDeliverySecret(sync.credential);
    token = c.token ?? c.value ?? "";
  }
  return argocdRun(sync.server, token, args);
}

/** ArgoCD's diff of the app at the version: one item per resource it names. */
export function parseArgocdDiff(out: string, app: string): ChangeItem[] {
  const items: ChangeItem[] = [];
  let current: ChangeItem | null = null;
  for (const line of out.split("\n")) {
    // `===== apps/Deployment shop-prd/back-office ======`: group/Kind, namespace/name.
    const head = /^=====\s+(\S+)\s+(\S+)\s+=+/.exec(line);
    if (head) {
      const kind = head[1].split("/").pop()!;
      const name = head[2].split("/").pop()!;
      current = { adapter: "workload", what: `${kind}/${name}`, where: `argocd ${app}`, from: "running", to: "changed", detail: [] };
      items.push(current);
      continue;
    }
    if (current && /^[<>]/.test(line)) current.detail!.push(line.replace(/\s+$/, ""));
  }
  return items.map((i) => ({ ...i, detail: imageFirst(i.detail ?? []) }));
}

async function argocdDiff(ctx: DeliveryContext, sync: Extract<Spec["sync"], { by: "argocd" }>): Promise<ChangeItem[]> {
  const d = await argocd(sync, ["app", "diff", sync.app, "--revision", ctx.version]);
  // argocd app diff exits 1 where there is a difference.
  if (!d.ok && d.code !== 1) throw new Error(`argocd app diff ${sync.app} failed: ${d.out.slice(-1000)}`);
  return parseArgocdDiff(d.stdout, sync.app);
}

/**
 * The AppProject and secret stores the version changes (AFK-1145): the
 * project's declarations from the pointer's repo, and the stores from what
 * ArgoCD renders at each commit. The manifests stay in this process: only
 * stores, ExternalSecrets and PushSecrets are read out of them.
 */
async function beyondWorkload(ctx: DeliveryContext, spec: Spec, head: string | null): Promise<ChangeItem[]> {
  const sync = spec.sync;
  if (sync.by !== "argocd" || head === ctx.version) return [];
  const got = await argocd(sync, ["app", "get", sync.app, "-o", "json"]);
  if (!got.ok) throw new Error(`reading ${sync.app} failed: ${got.out.slice(-500)}`);
  const project = (JSON.parse(got.stdout) as { spec?: { project?: string } }).spec?.project;
  if (!project) throw new Error(`${sync.app} names no AppProject`);
  const repo = repoOf(ctx, spec.pointer.repo);
  const cwd = bare(ctx, repo);
  const changed = head
    ? await must(tool("git"), ["diff", "--name-only", "--no-renames", head, ctx.version], `listing what ${repo.name} changes`, { cwd })
    : await must(tool("git"), ["ls-tree", "-r", "--name-only", ctx.version], `listing ${repo.name}`, { cwd });
  const at = async (sha: string | null, file: string) => {
    if (!sha) return null;
    const r = await run(tool("git"), ["show", `${sha}:${file}`], { cwd });
    return r.ok ? r.stdout : null;
  };
  const files: Record<string, { before: string | null; after: string | null }> = {};
  for (const file of changed.split("\n").filter((f) => /\.ya?ml$/.test(f))) files[file] = { before: await at(head, file), after: await at(ctx.version, file) };
  const manifests = async (sha: string | null) => {
    if (!sha) return "";
    const r = await argocd(sync, ["app", "manifests", sync.app, "--revision", sha]);
    // Never the output itself: it carries every Secret the app renders.
    if (!r.ok) throw new Error(`argocd app manifests ${sync.app} --revision ${sha.slice(0, 7)} failed (exit ${r.code})`);
    return r.stdout;
  };
  return [...projectChanges(project, files, head, ctx.version, repo.name), ...secretStoreChanges(await manifests(head), await manifests(ctx.version), sync.app)];
}

/* ---------- config ---------- */

async function desired(store: TargetConfigStore): Promise<DesiredConfig> {
  return readDeliverySecret(store.source);
}

async function liveSecretHashes(spec: Spec, store: Extract<TargetConfigStore, { store: "kubernetes-secret" }>): Promise<Record<string, string> | null> {
  if (spec.sync.by !== "afk") throw new Error("a Kubernetes Secret as config needs a target afk rolls out itself; name a Key Vault for one ArgoCD follows");
  const sync = spec.sync;
  return kube(sync, async (k) => {
    // The annotations only: afk writes a target's secrets and never reads their values back.
    const r = await k(["-n", sync.namespace, "get", "secret", store.name, "-o", "jsonpath={.metadata.annotations}"]);
    if (!r.ok) return /not ?found/i.test(r.out) ? null : Promise.reject(new Error(`reading ${store.name}'s hashes failed: ${r.out.slice(-500)}`));
    const annotations = (r.stdout.trim() ? JSON.parse(r.stdout) : {}) as Record<string, string>;
    return Object.fromEntries(Object.entries(annotations).filter(([k2]) => k2.startsWith(HASH_ANNOTATION)).map(([k2, v]) => [k2.slice(HASH_ANNOTATION.length), v]));
  });
}

async function configItems(ctx: DeliveryContext, spec: Spec): Promise<ChangeItem[]> {
  const store = spec.config;
  if (!store) return [];
  const want = await desired(store);
  if (store.store === "kubernetes-secret") return configChanges(want, await liveSecretHashes(spec, store), `Secret ${store.name}`);
  return configChanges(want, await keyVaultHashes(store), `Key Vault ${store.vault}`);
}

async function writeConfig(ctx: DeliveryContext, spec: Spec): Promise<void> {
  const store = spec.config;
  if (!store) return;
  const want = await desired(store);
  if (store.store === "key-vault") return writeKeyVault(store, want);
  const sync = spec.sync;
  if (sync.by !== "afk") throw new Error("a Kubernetes Secret as config needs a target afk rolls out itself");
  const secret = {
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      name: store.name,
      namespace: sync.namespace,
      annotations: Object.fromEntries(Object.entries(want).map(([k, v]) => [`${HASH_ANNOTATION}${k}`, hashOf(v)])),
    },
    data: Object.fromEntries(Object.entries(want).map(([k, v]) => [k, Buffer.from(v).toString("base64")])),
  };
  await kube(sync, async (k) => {
    const ns = await k(["get", "namespace", sync.namespace, "-o", "name"]);
    if (!ns.ok) await k(["create", "namespace", sync.namespace]);
    // Server-side, so no last-applied annotation copies the values into the
    // metadata, and a key afk wrote that the store no longer names is pruned.
    const r = await k(["-n", sync.namespace, "apply", "--server-side", "--force-conflicts", "--field-manager", "afk-delivery", "-f", "-"], JSON.stringify(secret));
    if (!r.ok) throw new Error(`writing ${store.name} failed: ${r.out.slice(-500)}`);
  });
  ctx.log(`wrote ${Object.keys(want).length} key(s) into Secret ${store.name}`);
}

/* ---------- migrations (AFK-636's shape) ---------- */

interface Migration {
  id: string;
  destructive: boolean;
  statements: string[];
}

/** The product's migrations command's output: `[{ id, destructive, statements[] }]`. */
export function parseMigrations(out: string): Migration[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(out.trim() || "[]");
  } catch {
    throw new Error(`the migrations command printed something other than JSON: ${out.slice(0, 300)}`);
  }
  if (!Array.isArray(parsed)) throw new Error("the migrations command must print a JSON array of { id, destructive, statements }");
  return parsed.map((m, i) => {
    const o = (m ?? {}) as Record<string, unknown>;
    if (typeof o.id !== "string" || !o.id) throw new Error(`migration ${i} has no id`);
    return { id: o.id, destructive: o.destructive === true, statements: Array.isArray(o.statements) ? o.statements.map(String) : [] };
  });
}

/**
 * The images repo's commit that `sha` of the pointer repo names for `image`
 * (AFK-11152), read from the pointer's bare as `readBuildPlaces` reads a
 * version's, or why it names none.
 */
async function imageCommitAt(ctx: DeliveryContext, spec: Spec, image: string, sha: string): Promise<{ commit: string } | { none: string }> {
  const images = spec.images!;
  const at = images.from[image];
  const [file, dotted] = at.split("#");
  const shown = await run(tool("git"), ["show", `${sha}:${file}`], { cwd: bare(ctx, repoOf(ctx, spec.pointer.repo)) });
  if (!shown.ok) return { none: `git show ${sha.slice(0, 7)}:${file} failed: ${shown.out.trim().slice(-300)}` };
  const value = valueAt(shown.stdout, dotted);
  if (value === null) return { none: `${at} names nothing at ${sha.slice(0, 7)}` };
  if (!value) return { none: `${at} is empty at ${sha.slice(0, 7)}` };
  const imageRepo = repoOf(ctx, images.repo);
  try {
    const commits = await imageCommits(() => shown.stdout, { [image]: at }, bare(ctx, imageRepo), imageRepo.name);
    return { commit: commits[image] };
  } catch (e) {
    return { none: (e as Error).message };
  }
}

/** The image commit the pointer's head names, passed as the deployed one: empty, with the log saying why, where it names none, which lists every migration and hides none (AFK-11152). */
async function deployedImageCommit(ctx: DeliveryContext, spec: Spec, image: string, head: string | null): Promise<string> {
  const repo = spec.images!.repo;
  if (!head) {
    ctx.log(`${spec.pointer.repo} ${spec.pointer.branch} names nothing yet, so the migrations command is passed no deployed commit of ${repo} and lists every migration`);
    return "";
  }
  const read = await imageCommitAt(ctx, spec, image, head);
  if ("commit" in read) return read.commit;
  ctx.log(`the deployed ${head.slice(0, 7)} gives no commit of ${repo} for ${image} (${read.none}), so the migrations command lists every migration`);
  return "";
}

/**
 * Where the migrations command runs and what it is passed, for a target
 * taking its images from another repo (AFK-11152): the images repo, at the
 * commit the checks' version names for `migrations.image`, or the commit the
 * version builds it at for a target in no chain, passed the commits the
 * pointer's head and the version name for it. A head naming none passes an
 * empty first argument, which lists every migration.
 */
async function imageMigrations(ctx: DeliveryContext, spec: Spec, b: Built, head: string | null): Promise<{ cwd: string; args: [string, string]; where: string }> {
  const images = spec.images!;
  const image = spec.migrations!.image;
  if (!image || !(image in images.from)) {
    throw new Error(`${ctx.target.name} takes its images from ${images.repo}, so its migrations command runs there, in the image migrations.image names, and it names ${image ? `${image}, which isn't one of them` : "none"}: declare one of ${Object.keys(images.from).join(", ")} with set_target`);
  }
  const imageRepo = repoOf(ctx, images.repo);
  const to = b.sources[image]?.tag;
  if (!to) throw new Error(`${images.from[image]} names no commit of ${imageRepo.name} at ${ctx.version.slice(0, 7)}`);
  let at = to;
  if (ctx.checksFrom) {
    const read = await imageCommitAt(ctx, spec, image, ctx.checksFrom);
    if ("none" in read) throw new Error(`the migrations command runs from the commit of ${imageRepo.name} that ${ctx.checksFrom.slice(0, 7)} names for ${image}, never the candidate's, and it names none: ${read.none}`);
    at = read.commit;
  }
  const from = await deployedImageCommit(ctx, spec, image, head);
  const cwd = (await treeCheckout(ctx.product, imageRepo, at, path.join(/*turbopackIgnore: true*/ ctx.work, `migrations-${repoDirName(imageRepo.name)}-${at.slice(0, 12)}`))).dir;
  ctx.log(`the migrations command runs in ${imageRepo.name} at ${at.slice(0, 7)}${ctx.checksFrom ? `, which ${ctx.checksFrom.slice(0, 7)} names for ${image}, not the candidate's ${to.slice(0, 7)}` : `, where the version builds ${image}`}`);
  return { cwd, args: [from, to], where: ` in ${imageRepo.name} at ${at.slice(0, 7)}` };
}

async function migrationItems(ctx: DeliveryContext, spec: Spec, b: Built, from: string | null): Promise<ChangeItem[]> {
  if (!spec.migrations) return [];
  let place: { cwd: string; args: [string, string]; where: string };
  if (spec.images) place = await imageMigrations(ctx, spec, b, from);
  else {
    // A chain step's check runs from what the step runs, or its signed baseline (AFK-1002), never from the candidate.
    const cwd = ctx.checksFrom
      ? (await treeCheckout(ctx.product, repoOf(ctx, spec.pointer.repo), ctx.checksFrom, path.join(/*turbopackIgnore: true*/ ctx.work, `checks-${ctx.checksFrom.slice(0, 12)}`))).dir
      : b.dir;
    if (ctx.checksFrom) ctx.log(`the migrations command runs from ${ctx.checksFrom.slice(0, 7)}, not the candidate`);
    place = { cwd, args: [from ?? "", ctx.version], where: "" };
  }
  const r = await run("/bin/sh", ["-c", `${spec.migrations.command} "$@"`, "afk-migrations", ...place.args], { cwd: place.cwd, timeout: 5 * 60_000 });
  if (!r.ok) throw new Error(`the migrations command failed${place.where}: ${r.out.slice(-1000)}`);
  return parseMigrations(r.stdout).map((m) => ({
    adapter: "migration",
    what: m.id,
    where: ctx.target.name,
    from: null,
    to: "runs",
    ...(m.destructive ? { destructive: true } : {}),
    detail: m.statements,
  }));
}

/* ---------- the adapter ---------- */

export const kubernetesTarget: TargetAdapter = {
  async evaluate(ctx, recheck) {
    const spec = specOf(ctx);
    const pins: Record<string, string> = {};
    const { item: pointer, head } = await pointerItem(ctx, spec);
    pins.pointer = head ?? "";
    const b = await prepare(ctx, spec, recheck);
    const items: ChangeItem[] = [];
    for (const [name, s] of Object.entries(b.sources)) {
      pins[`image.${name}`] = s.ref;
      // Where it was built and for which platform, so the confirming call's look says the same without building again.
      if (s.where) pins[`built.${name}`] = s.where;
      if (!spec.registry) continue;
      const repo = targetRepository(spec, name);
      const live = await digestOf(`${repo}:${ctx.target.name}`, spec.registry.credential, ctx.product.clientId);
      if (!spec.images) {
        if (live !== s.digest) items.push({ adapter: "image", what: name, where: repo, from: live, to: s.digest, ...(s.where ? { detail: [`${s.digest}, ${s.where}`] } : {}) });
        continue;
      }
      // The values pull the image by its commit, so that tag must name the digest too, even where the target's own tag already does.
      const atCommit = live === s.digest ? await digestOf(`${repo}:${s.tag}`, spec.registry.credential, ctx.product.clientId) : null;
      if (live !== s.digest || atCommit !== s.digest) {
        items.push({ adapter: "image", what: name, where: repo, from: live, to: s.digest, detail: [`${s.digest}, built from ${spec.images.repo} at ${s.tag}${s.where ? `, ${s.where.replace(/^built /, "")}` : ""}; tagged ${s.tag} and ${ctx.target.name}`] });
      }
    }
    items.push(...(await configItems(ctx, spec)));
    items.push(...(await migrationItems(ctx, spec, b, head)));
    if (pointer) items.push(pointer);
    items.push(...(await workloadItems(ctx, spec, b)));
    items.push(...(await beyondWorkload(ctx, spec, head)));
    return { items, pins };
  },

  async execute(ctx, judged) {
    const spec = specOf(ctx);
    const b = await prepare(ctx, spec, judged.pins);
    for (const item of judged.items.filter((i) => i.adapter === "image")) {
      const source = judged.pins[`image.${item.what}`];
      ctx.log(`copying ${item.what} ${item.to?.slice(0, 19)}… to ${item.where}`);
      // A cross-repo image is tagged with its own repo's commit, the tag the version's values pull it by (AFK-1080).
      const tag = b.sources[item.what]?.tag ?? ctx.version;
      const copied = await copyImage({ source, target: item.where, tags: [tag, ctx.target.name], credential: spec.registry?.credential ?? null, clientId: ctx.product.clientId });
      if (copied.digest !== item.to) throw new Error(`${item.what} reached ${item.where} as ${copied.digest}, not the judged ${item.to}`);
    }
    if (judged.items.some((i) => i.adapter === "config")) await writeConfig(ctx, spec);
    const migrations = judged.items.filter((i) => i.adapter === "migration");
    if (migrations.length > 0) ctx.log(`${migrations.length} migration(s) run as the version starts: ${migrations.map((m) => m.what).join(", ")}`);
    if (judged.items.some((i) => i.adapter === "pointer")) await movePointer(ctx, spec, judged.pins.pointer || null);
    if (spec.sync.by === "afk") await rollOut(ctx, spec, b);
    else {
      const sync = spec.sync;
      const refreshed = await argocd(sync, ["app", "get", sync.app, "--refresh", "-o", "name"]);
      if (!refreshed.ok) throw new Error(`refreshing ${sync.app} failed: ${refreshed.out.slice(-500)}`);
      const waited = await argocd(sync, ["app", "wait", sync.app, "--sync", "--health", "--timeout", "600"]);
      if (!waited.ok) throw new Error(`${sync.app} didn't sync and turn healthy: ${waited.out.slice(-1000)}`);
      ctx.log(waited.out.split("\n").slice(-5).join("\n"));
    }
  },

  async verify(ctx) {
    const spec = specOf(ctx);
    if (spec.sync.by === "argocd") {
      const sync = spec.sync;
      const r = await argocd(sync, ["app", "get", sync.app, "-o", "json"]);
      if (!r.ok) throw new Error(`reading ${sync.app} failed: ${r.out.slice(-500)}`);
      const status = (JSON.parse(r.stdout) as { status?: { sync?: { revision?: string; status?: string }; health?: { status?: string } } }).status;
      if (status?.sync?.revision !== ctx.version) throw new Error(`${sync.app} runs ${status?.sync?.revision ?? "nothing"}, not ${ctx.version.slice(0, 7)}`);
      if (status?.health?.status !== "Healthy") throw new Error(`${sync.app} is ${status?.health?.status ?? "of unknown health"}`);
      ctx.log(`${sync.app}: Synced at ${ctx.version.slice(0, 7)} and Healthy`);
    }
    if (spec.health) ctx.log(`${spec.health} answered ${await waitHealthy(spec.health)}`);
  },
};
