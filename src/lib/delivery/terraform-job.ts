import type { ChangeItem } from "../domain/declared-tools";
import type { ProductRepo } from "../domain/products";
import type { TerraformJobTargetSpec } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { type Rules, redactText } from "../redaction";
import { currentRules } from "../redaction-rules";
import { repoDirName } from "../repo-path";
import { archive, deliveryJobName, jobEnded, type Kube, ownJob, pack, startJob, waitForJob } from "./delivery-job";
import { kubeAs, must, run, tool } from "./exec";
import { waitHealthy } from "./health";
import { resolveSource } from "./source";
import { resourceItem } from "./terraform";
import { executorEntrypoint, executorJob, expectedReading, JOB_DEADLINE_S, mismatchLines, parseRootSpec, type RootSpec } from "./terraform-executor";
import { evaluateDeviceCode, executeDeviceCode, verifyDeviceCode } from "./terraform-device";
import type { DeliveryContext, Evaluation, TargetAdapter } from "./types";
import { MAIN_UNREAD, mainRefOf } from "../main-ref";

/**
 * A Terraform root applied by its job in a cluster (AFK-906): a hub's own
 * infrastructure, run by AFK-807's job as its workload identity, and any
 * other root an installation keeps, each by its own credential. The job runs
 * afk's executor (AFK-2016, terraform-executor.ts): this build's entrypoint,
 * in a Job built here with the one pinned image, shaped by the root's own
 * `job/spec.json` at the version (its credential kind, the resource types it
 * protects, its burst pools). So the parser below and the line it parses
 * always come from the same build.
 *
 * - **Evaluate** packs the root at the version into a ConfigMap and runs the
 *   job in `save` mode: it plans, refuses what the job refuses (destroying
 *   a type the root's spec protects), prints the change set's addresses, actions and
 *   changed attribute names (never a value), and keeps the plan, which holds
 *   secret values, as a Secret in the job's namespace. That Secret's name is
 *   pinned.
 * - **The confirming call's look** plans again without saving: a root whose
 *   state or Azure moved reads as a different change set. A saved plan that
 *   is gone reads as one too.
 * - **Execute** runs the job in `apply-saved` mode, which mounts the pinned
 *   Secret and applies exactly that plan, on the pool the evaluation pinned
 *   where the root's spec lists any (AFK-1810): the first its plan neither
 *   rolls nor makes, so a drain the apply starts never evicts the apply. Terraform refuses it where the
 *   state moved since, and the delivery fails; deliver again. The Secret is
 *   deleted after, however it went. The record keeps the apply's lines and
 *   the root's outputs (AFK-3632): each by name and value, a sensitive one by
 *   name alone, since the executor drops its value in the Job. The apply
 *   Job is named after its delivery (AFK-2553), so an afk restart leaves it running and the afk
 *   that comes up resumes the delivery as any other (`resumable`), on
 *   `judgeDelivery`'s resume phase: **settle** waits for the target's
 *   running applies, the look reads the target afresh, and execute finds
 *   the Job rather than starting it again, and reads how it ended.
 *   Evaluate is refused while an apply of the target runs.
 * - **Verify** plans afresh and finds nothing to change.
 *
 * A target that names `expectedChanges` (AFK-7276), a file in its root, holds
 * every saved plan that changes anything to that pinned list, as afk-deploy's
 * terraform/apply.sh does a person's run: the executor's save lists the
 * plan's `<actions> <address>` lines and compares them with the file at the
 * version (deploy/terraform/job/expected-changes.sh), and keeps no plan
 * where they differ, so the evaluation fails naming the lines, before any
 * card, and nothing is applied. A match pins the file and its line count,
 * which the card says, and apply-saved holds the saved plan to the file
 * again before applying it. A target that names none runs as before.
 *
 * An installation repo's root (AFK-1049) names afk as its `source`: the
 * job's ConfigMap also carries `source.paths` of afk at the commit the
 * installation's pin file names, as `afk.tgz` under `afk/`, so the root's
 * modules are afk's at a commit the delivery records, and the job's
 * `AFK_SOURCE` is that commit. The executor is not packed from the pin: a
 * pin can lag the build parsing what the job prints.
 *
 * Any update to the cluster resource itself is marked destructive, so a
 * target under `ask-destructive` puts it on the user's card: an in-place
 * change there (its version, its default pool, its windows) can roll every
 * node, and with them the hub's afk-pg and OpenBao. So is an update to a node
 * pool (AFK-1055) unless it changes only its counts, autoscale bounds or
 * tags: AKS applies a pool's VM size, OS, disk, zones, kubelet or version by
 * rotating every node in it, and a cell's pool holds live sessions. An EKS
 * node group (AFK-2145) reads as an AKS pool, its scaling_config's sizes
 * standing for a pool's counts. So is a
 * change to how many nodes an always-on pool runs, or a new one (AFK-1961):
 * only a burst pool's maximum moves without the user. So is any change to an
 * azapi resource (AFK-2168), whatever it patches: see azapiPatch.
 */

type Spec = TerraformJobTargetSpec;

const specOf = (ctx: DeliveryContext): Spec => {
  if (ctx.target.spec.kind !== "terraform-job") throw new Error(`${ctx.target.name} is not a terraform-job target`);
  return ctx.target.spec;
};

/** Resource types an in-place update of which is the user's under `ask-destructive`: a hub's AKS cluster, a client's OVH cell's (AFK-813), and an EKS cluster (AFK-2145), whose version or settings can roll its nodes. */
const ROLLS_NODES = new Set(["azurerm_kubernetes_cluster", "ovh_cloud_project_kube", "aws_eks_cluster"]);

/**
 * Node pools, each with the attributes an update can change without rolling
 * its nodes (AFK-1055). Any other change rolls them, or may: the list is of
 * what is safe, so an attribute nobody named fails closed onto the card.
 */
const POOL_SIZING: Record<string, ReadonlySet<string>> = {
  azurerm_kubernetes_cluster_node_pool: new Set(["node_count", "min_count", "max_count", "auto_scaling_enabled", "enable_auto_scaling", "tags"]),
  ovh_cloud_project_kube_nodepool: new Set(["desired_nodes", "min_nodes", "max_nodes", "autoscale"]),
  // The entrypoint names what in a node group's scaling_config changes; a bare scaling_config fails closed (AFK-2145).
  aws_eks_node_group: new Set(["scaling_config.desired_size", "scaling_config.min_size", "scaling_config.max_size", "tags", "tags_all"]),
};

/** Why an update of this type that changes these attributes is the user's, or null where it isn't. */
function rollsNodes(type: string, changed: string[]): string | null {
  if (ROLLS_NODES.has(type)) return "an update to the cluster can roll every node: the user's";
  const sizing = POOL_SIZING[type];
  if (!sizing) return null;
  const rolling = changed.length ? changed.filter((k) => !sizing.has(k)) : ["unnamed attributes"];
  return rolling.length ? `an update to the pool's ${rolling.join(", ")} can roll its nodes: the user's` : null;
}

/**
 * A pool's attributes that say how many nodes it runs (AFK-1961). The Ops
 * policy keeps every always-on part on the user's card, so a change to these
 * on any pool but a burst one is the user's, and so is a new pool. The job
 * marks each entry `burst` from its root's own spec's `burst` list, so afk names
 * no installation's pools, and a pool nobody listed fails closed onto the
 * card. A burst pool's maximum alone moves free, as the policy's pace rule
 * allows; a new burst pool doesn't, since a create's line names what it sets,
 * never the values, so it can't show the pool resting at zero (AFK-2007). An entry with no `burst`, from an entrypoint before AFK-1961, reads
 * as it did.
 */
const POOL_COUNTS: Record<string, { counts: ReadonlySet<string>; max: string }> = {
  azurerm_kubernetes_cluster_node_pool: { counts: new Set(["node_count", "min_count", "max_count", "auto_scaling_enabled", "enable_auto_scaling"]), max: "max_count" },
  ovh_cloud_project_kube_nodepool: { counts: new Set(["desired_nodes", "min_nodes", "max_nodes", "autoscale"]), max: "max_nodes" },
  // Cluster Autoscaler moves an EKS group's desired_size, which its module leaves to it (AFK-2145).
  aws_eks_node_group: { counts: new Set(["scaling_config.desired_size", "scaling_config.min_size", "scaling_config.max_size", "scaling_config"]), max: "scaling_config.max_size" },
};

/** Why a pool's change is spend the user decides, or null where it isn't. */
function poolSpend(type: string, actions: string[], changed: string[], burst: boolean | undefined): string | null {
  const pool = POOL_COUNTS[type];
  if (!pool || burst === undefined) return null;
  if (actions.includes("create") && !actions.includes("delete"))
    return burst ? "a new burst pool is the user's: the change set doesn't show what it rests at" : "a new always-on pool is spend: the user's";
  if (!actions.includes("update")) return null;
  const counts = changed.filter((k) => pool.counts.has(k) && !(burst && k === pool.max));
  if (!counts.length) return null;
  return burst
    ? `a burst pool moves only its ${pool.max} without the user; its ${counts.join(", ")} is the user's`
    : `an always-on pool's ${counts.join(", ")} is spend: the user's`;
}

/**
 * What the card says of an azapi resource's patch, by its address with no
 * module or instance key: the ones afk's own modules keep, where what it does
 * is known.
 */
const AZAPI_KNOWN: Record<string, string> = {
  "azapi_update_resource.transit_encryption": "it changes the AKS cluster's network profile: Cilium restarts on every node, and Advanced Container Networking bills each node per hour",
};

/**
 * Why a change to an azapi resource is the user's, or none where the type is
 * no azapi one (AFK-2168). Its body can change anything about the Azure
 * resource it names, and the change set shows only that `body` changes, never
 * what in it, so no azapi change passes: one added later fails closed onto
 * the card. aks-hub's transit encryption patches the cluster, which the
 * cluster's own ignore_changes hides from its check.
 */
function azapiPatch(c: JobChange): string[] {
  if (!typeOf(c).startsWith("azapi_")) return [];
  const known = AZAPI_KNOWN[c.address.replace(/\[[^\]]*\]/g, "").split(".").slice(-2).join(".")];
  return ["an azapi patch reaches Azure past what the change set shows: the user's", ...(known ? [known] : [])];
}

type JobChange = { address: string; type?: string; actions: string[]; changed?: string[]; recomputed?: string[]; burst?: boolean; pools?: string[]; rises?: string[]; importing?: { id: string } };

function jobChanges(log: string): JobChange[] {
  const line = log.split("\n").find((l) => l.startsWith("AFK-CHANGES: "));
  if (!line) throw new Error("the job printed no AFK-CHANGES line, so it made no plan to judge");
  return JSON.parse(line.slice("AFK-CHANGES: ".length)) as JobChange[];
}

const typeOf = (c: JobChange) => c.type ?? c.address.replace(/\[[^\]]*\]/g, "").split(".").at(-2) ?? "";

/**
 * What an update may change and still leave a pool for an apply to run on, by
 * type: a tag, or a count the entrypoint's `rises` says goes up (AFK-8052,
 * AFK-8107), since a rise adds a node and drains none. A falling count may
 * remove the node the apply runs on, a switch of autoscaling may too, and a
 * cluster's tags reach its default pool's nodes, so none of those are here.
 */
const RESIZES: Record<string, { counts: ReadonlySet<string>; tags: ReadonlySet<string> }> = {
  azurerm_kubernetes_cluster: { counts: new Set(["default_node_pool.node_count"]), tags: new Set() },
  azurerm_kubernetes_cluster_node_pool: { counts: new Set(["node_count", "min_count", "max_count"]), tags: new Set(["tags"]) },
  ovh_cloud_project_kube_nodepool: { counts: new Set(["desired_nodes", "min_nodes", "max_nodes"]), tags: new Set() },
  aws_eks_node_group: { counts: new Set(["scaling_config.desired_size", "scaling_config.min_size", "scaling_config.max_size"]), tags: new Set(["tags", "tags_all"]) },
};

/**
 * The pools an apply of this plan can't run on (AFK-1810): every pool a
 * change names (`pools`, the entrypoint's) unless the change only raises its
 * counts or changes its tags, since anything else can roll or drain its nodes
 * or makes or deletes it. A cluster's update names its default pool and its
 * rotation pool, and fails closed: any attribute of it may roll them, bar a
 * rising default pool count alone. A line with no `rises`, from an entrypoint
 * before AFK-8107, reads every count as falling.
 */
export function poolsRolled(log: string): Set<string> {
  const rolled = new Set<string>();
  for (const c of jobChanges(log)) {
    const free = RESIZES[typeOf(c)];
    const changed = c.changed ?? [];
    const update = c.actions.length === 1 && c.actions[0] === "update";
    const resizes = update && !!free && changed.length > 0 && changed.every((k) => free.tags.has(k) || (free.counts.has(k) && !!c.rises?.includes(k)));
    if (!resizes) for (const p of c.pools ?? []) rolled.add(p);
  }
  return rolled;
}

/** Where a plan's apply runs: the first of the spec's `place` it doesn't roll, none where the spec lists none, and refused where it rolls them all. */
export function placeFor(spec: RootSpec, log: string): RootSpec["place"][number] | undefined {
  if (!spec.place.length) return undefined;
  const rolled = poolsRolled(log);
  const place = spec.place.find((p) => !rolled.has(p.pool));
  if (!place) throw new Error(`this plan rolls or makes every pool its apply may run on (${spec.place.map((p) => p.pool).join(", ")}), and a drain would evict the apply mid-way: split the change so one of them stays`);
  return place;
}

/**
 * The job's `AFK-CHANGES:` line as change-set items. `changed` names every
 * attribute the change may touch; `recomputed` (AFK-1075), where the line has
 * it, names those of them whose value only the apply knows, which the card
 * shows apart, since Terraform may recompute one to what it already is. A
 * line from an entrypoint before AFK-1075 has no `recomputed`, and reads as
 * all changed. The judge reads all of `changed`: a recomputed attribute may
 * still change, so it rolls a pool's nodes as a changed one would.
 */
export function jobPlanItems(log: string, where: string): ChangeItem[] {
  return jobChanges(log).flatMap((c) => {
    const changed = c.changed ?? [];
    const recomputed = new Set(c.recomputed ?? []);
    const base = resourceItem({ ...c, changed: changed.filter((k) => !recomputed.has(k)) }, where);
    if (!base) return [];
    const later = base.to === "update" || base.to === "replace" ? changed.filter((k) => recomputed.has(k)) : [];
    const item = later.length ? { ...base, detail: [...(base.detail ?? []), `recomputes ${later.join(", ")}, known only after apply`] } : base;
    const type = typeOf(c);
    const azapi = azapiPatch(c);
    if (item.destructive) return [azapi.length ? { ...item, detail: [...(item.detail ?? []), ...azapi] } : item];
    const why = [c.actions.includes("update") ? rollsNodes(type, changed) : null, poolSpend(type, c.actions, changed, c.burst), ...azapi].filter((w): w is string => !!w);
    if (why.length) return [{ ...item, destructive: true, detail: [...(item.detail ?? []), ...why] }];
    return [item];
  });
}

function repoOf(ctx: DeliveryContext, spec: Spec): ProductRepo {
  const repo = ctx.product.repos.find((r) => r.name === spec.repo);
  if (!repo) throw new Error(`${ctx.product.name} has no repo ${spec.repo}, which ${ctx.target.name} plans from`);
  return repo;
}

const ok = async (r: ReturnType<Kube>, what: string) => {
  const x = await r;
  if (!x.ok) throw new Error(`${what} failed: ${x.out.slice(-1000)}`);
  return x.stdout;
};

/** The root at the version packed for its Jobs, with what each Job of it is started from. */
interface Packed {
  rootSpec: RootSpec;
  tree: string;
  src: string;
  source: Awaited<ReturnType<typeof resolveSource>>;
  executor: ReturnType<typeof executorEntrypoint>;
}

/** The root's `job/spec.json` at the version. */
async function rootSpecAt(ctx: DeliveryContext): Promise<RootSpec> {
  const spec = specOf(ctx);
  const bare = bareRepoPath(ctx.product.slug, repoOf(ctx, spec).name);
  const short = ctx.version.slice(0, 12);
  const specPath = `${spec.directory}/job/spec.json`;
  return parseRootSpec(await must(tool("git"), ["show", `${ctx.version}:${specPath}`], `reading ${specPath} at ${short}`, { cwd: bare }), `${specPath} at ${short}`);
}

/** The root's spec where it signs in by device code (AFK-10226), which no Job of the executor's runs; null for every other credential. */
async function deviceCodeRoot(ctx: DeliveryContext): Promise<(RootSpec & { credential: Extract<RootSpec["credential"], { kind: "device-code" }> }) | null> {
  const root = await rootSpecAt(ctx);
  return root.credential.kind === "device-code" ? (root as RootSpec & { credential: Extract<RootSpec["credential"], { kind: "device-code" }> }) : null;
}

/** Pack the root at the version, and afk's modules beside it where it has a source, into the ConfigMap its Jobs mount. */
async function packRoot(ctx: DeliveryContext, k: Kube): Promise<Packed> {
  const spec = specOf(ctx);
  const bare = bareRepoPath(ctx.product.slug, repoOf(ctx, spec).name);
  const commit = ctx.version;
  const short = commit.slice(0, 12);
  const tree = await must(tool("git"), ["rev-parse", `${commit}:${spec.directory}`], `finding ${spec.directory} at ${short}`, { cwd: bare });
  const rootSpec = await rootSpecAt(ctx);
  if (spec.expectedChanges) {
    const pinned = `${spec.directory}/${spec.expectedChanges}`;
    const there = await run(tool("git"), ["cat-file", "-e", `${commit}:${pinned}`], { cwd: bare });
    if (!there.ok) throw new Error(`${ctx.target.name} holds its plans to ${pinned}, which isn't at ${short}: pin it with the commit, and nothing is planned or applied until it is`);
  }
  const sa = await k(["-n", spec.namespace, "get", "serviceaccount", "terraform", "-o", "name"]);
  if (!sa.ok) throw new Error(`${spec.context}/${spec.namespace} has no service account terraform: the root's job setup makes it`);

  // The executor is this build's own (AFK-2016), so what it prints is what jobPlanItems reads.
  const executor = executorEntrypoint();
  // An installation's root runs afk's modules at the commit it pins (AFK-1049): packed beside it, under afk/.
  const source = await resolveSource(ctx, spec.repo, spec.source);
  if (source && !spec.source?.paths?.length) throw new Error(`${ctx.target.name}'s source names no paths of ${source.repo.name} to pack beside the root`);
  const src = `tf-src-${short}-${executor.hash}`;
  await pack(k, spec.namespace, src, `packing ${spec.directory} at ${short}`, async () => {
    const binaryData: Record<string, string> = { "source.tgz": (await archive(bare, commit, [spec.directory])).toString("base64") };
    const labels: Record<string, string> = { "afk.dev/commit": commit, "afk.dev/tree": tree, "afk.dev/executor": executor.hash };
    if (source) {
      const dir = repoDirName(source.repo.name);
      binaryData[`${dir}.tgz`] = (await archive(bareRepoPath(ctx.product.slug, source.repo.name), source.commit, spec.source!.paths!, `${dir}/`)).toString("base64");
      labels["afk.dev/source-commit"] = source.commit;
    }
    return { labels, data: { "entrypoint.sh": executor.script, "expected-changes.sh": executor.check }, binaryData };
  });
  return { rootSpec, tree, src, source, executor };
}

/** Start one Job of the packed root, in a mode. Created, never applied: each Job's name is new, and the deliverer holds create, not patch (AFK-1938). */
async function startExecutor(ctx: DeliveryContext, k: Kube, packed: Packed, o: { job: string; mode: "plan" | "save" | "apply-saved"; plan: string; place?: RootSpec["place"][number]; delivery?: string }): Promise<void> {
  const spec = specOf(ctx);
  const { rootSpec, tree, src, source, executor } = packed;
  // Only save and apply-saved hold a plan to the pinned list: plan mode saves and applies nothing.
  const expected = o.mode !== "plan" && spec.expectedChanges ? spec.expectedChanges : undefined;
  const manifest = executorJob({ job: o.job, namespace: spec.namespace, target: ctx.target.name, mode: o.mode, root: spec.directory, commit: ctx.version, tree, src, plan: o.plan, source: source?.commit ?? "none", place: o.place, delivery: o.delivery, expected }, rootSpec);
  await startJob(k, manifest, o.job);
  ctx.log(`${o.job}: ${o.mode} of ${spec.directory} at ${ctx.version.slice(0, 12)}${source ? `, with ${source.repo.name} at ${source.commit.slice(0, 12)}` : ""}, by executor ${executor.hash}${o.place ? `, on pool ${o.place.pool}` : ""}`);
}

/** Plan the root at the version, saving the plan or not, and hand back the Job's log and the root's spec. Throws, with the log's tail, where it fails. */
async function runJob(ctx: DeliveryContext, k: Kube, mode: "plan" | "save", plan: string): Promise<{ log: string; rootSpec: RootSpec }> {
  const spec = specOf(ctx);
  const packed = await packRoot(ctx, k);
  const job = `tf-${mode}-${ctx.version.slice(0, 12)}-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;
  await startExecutor(ctx, k, packed, { job, mode, plan });
  try {
    return { log: await jobEnded(k, spec.namespace, job, JOB_DEADLINE_S[mode], undefined, ctx.log), rootSpec: packed.rootSpec };
  } catch (e) {
    throw pinnedMismatch(ctx, e) ?? e;
  }
}

/**
 * A failed Job's error as the pinned list's mismatch, where that is why it
 * failed (AFK-7276): the lines that differ, and that nothing was applied.
 * Null for any other failure.
 */
export function pinnedMismatch(ctx: Pick<DeliveryContext, "version">, e: unknown): Error | null {
  const output = (e as { output?: string }).output ?? "";
  const r = expectedReading(output);
  if (!r || r.match) return null;
  // The lines are the whole why: the Job's log stays in the cluster, so the record and the deliver error carry only them.
  return new Error([`the plan at ${ctx.version.slice(0, 7)} doesn't match the ${r.lines} change${r.lines === 1 ? "" : "s"} pinned in ${r.file}, so nothing was saved or applied:`, ...mismatchLines(r).map((l) => `  ${l}`)].join("\n"));
}

/**
 * A saved plan's reading of the pinned list, where the target names one
 * (AFK-7276): its pins for the card, or a refusal where the Job printed no
 * match, which fails closed.
 */
export function pinnedMatch(spec: Spec, log: string): Record<string, string> {
  if (!spec.expectedChanges) return {};
  const r = expectedReading(log);
  if (!r?.match) throw new Error(`${spec.directory}/${spec.expectedChanges} names the changes this plan may make, and the executor printed no match for it, so nothing is applied`);
  return { expected: `${spec.directory}/${r.file}`, expectedLines: String(r.lines) };
}

/** The Job a delivery's apply runs as (AFK-2553): one per delivery, so a resumed delivery finds the one it started. */
export const applyJobName = (deliveryId: string) => deliveryJobName("tf-apply", deliveryId);

type ApplyJob = { name: string; target: string; running: boolean };

/**
 * The apply-saved Jobs in a root's namespace (AFK-2393), each by the target
 * its env names, so a Job an earlier build started reads too.
 * Throws where the cluster can't be read: that is not "none".
 */
async function applyJobs(k: Kube, namespace: string): Promise<ApplyJob[]> {
  const r = await k(["-n", namespace, "get", "jobs", "-l", "afk.dev/mode=apply-saved", "-o", "json"]);
  if (!r.ok) throw new Error(`listing the apply Jobs in ${namespace} failed: ${r.out.slice(-300)}`);
  if (!r.stdout.trim()) return [];
  type Item = {
    metadata?: { name?: string };
    spec?: { template?: { spec?: { containers?: { env?: { name: string; value?: string }[] }[] } } };
    status?: { succeeded?: number; failed?: number; startTime?: string; conditions?: { type: string; status: string }[] };
  };
  return ((JSON.parse(r.stdout) as { items?: Item[] }).items ?? []).map((j) => {
    const env = j.spec?.template?.spec?.containers?.[0]?.env ?? [];
    const val = (n: string) => env.find((e) => e.name === n)?.value ?? "";
    const st = j.status ?? {};
    const ended = !!st.succeeded || !!st.failed || (st.conditions ?? []).some((c) => (c.type === "Complete" || c.type === "Failed") && c.status === "True");
    return { name: j.metadata?.name ?? "", target: val("AFK_TARGET"), running: !ended };
  });
}

/** The most of one output's value the record keeps: a root's ids and names fit many times over. */
export const OUTPUT_VALUE_MAX = 2000;

/**
 * What execute records of an apply Job's log: its apply lines, then the
 * root's outputs from the `AFK-OUTPUTS:` line (AFK-3632), each `name = value`
 * with the value as JSON, cut at OUTPUT_VALUE_MAX, and a sensitive one named
 * with no value. A root may leave a secret unmarked, so the outputs go
 * through the redaction rules first.
 */
export function appliedRecord(log: string, rules: Rules): string {
  const lines = log.split("\n");
  const kept = lines.filter((l) => /^(Apply complete|Applied|afk-terraform job)/.test(l));
  const line = lines.find((l) => l.startsWith("AFK-OUTPUTS: "));
  if (!line) return kept.join("\n");
  let outputs: { name: string; value?: unknown; sensitive?: boolean }[];
  try {
    outputs = JSON.parse(line.slice("AFK-OUTPUTS: ".length));
  } catch {
    return [...kept, "The root's outputs were printed but couldn't be read."].join("\n");
  }
  if (!outputs.length) return [...kept, "The root has no outputs."].join("\n");
  const shown = outputs.map((o) => {
    if (o.sensitive) return `  ${o.name}: sensitive, not recorded`;
    const value = JSON.stringify(o.value ?? null);
    return `  ${o.name} = ${value.length > OUTPUT_VALUE_MAX ? `${value.slice(0, OUTPUT_VALUE_MAX)}… (cut at ${OUTPUT_VALUE_MAX} characters)` : value}`;
  });
  return [...kept, "Outputs:", redactText(shown.join("\n"), rules).text].join("\n");
}

/**
 * Delete every saved plan the namespace's save Jobs named, each by its name.
 * Never by a list of Secrets, which would hand the deliverer every Secret's
 * data there (AFK-1938): a save Job outlives its plan's use by its week of
 * ttlSecondsAfterFinished (SAVE_JOB_TTL_S), and no evaluation keeps a plan longer.
 */
async function deleteSavedPlans(k: Kube, namespace: string): Promise<void> {
  const jobs = await k(["-n", namespace, "get", "jobs", "-l", "afk.dev/mode=save", "-o", "json"]);
  if (!jobs.ok) return;
  const plans = savedPlanNames(jobs.stdout);
  if (plans.length) await k(["-n", namespace, "delete", "secret", ...plans, "--ignore-not-found"]);
}

/** The plan Secrets a list of save Jobs named, from each one's AFK_PLAN_SECRET. */
export function savedPlanNames(jobsJson: string): string[] {
  type Job = { spec?: { template?: { spec?: { containers?: { env?: { name: string; value?: string }[] }[] } } } };
  let items: Job[];
  try {
    items = (JSON.parse(jobsJson) as { items?: Job[] }).items ?? [];
  } catch {
    return []; // Nothing readable named a plan, so none is superseded.
  }
  const names = items.flatMap((j) => (j.spec?.template?.spec?.containers ?? []).flatMap((c) => (c.env ?? []).filter((e) => e.name === "AFK_PLAN_SECRET").map((e) => e.value ?? "")));
  return [...new Set(names.filter((n) => /^tf-plan-[0-9a-f]{12}-\d{14}$/.test(n)))];
}

const whereOf = (spec: Spec) => `${spec.directory} (${spec.context})`;

export const terraformJobTarget: TargetAdapter = {
  async evaluate(ctx, recheck) {
    const spec = specOf(ctx);
    const repo = repoOf(ctx, spec);
    const git = bareRepoPath(ctx.product.slug, repo.name);
    const main = await mainRefOf(git);
    if (!main) throw new Error(`${repo.name}: ${MAIN_UNREAD}`);
    const onMain = await run(tool("git"), ["merge-base", "--is-ancestor", ctx.version, main], { cwd: git });
    if (!onMain.ok) throw new Error(`${ctx.version.slice(0, 7)} is not on ${repo.name}'s main, and only a commit on main is delivered`);
    // A root that signs in by device code is planned and applied by a click op's run alone (AFK-10226).
    const device = await deviceCodeRoot(ctx);
    if (device) return evaluateDeviceCode(ctx, { spec, root: device }, { recheck: !!recheck });
    return kubeAs(spec, async (k) => {
      // Never while an apply of this target runs (AFK-2393): its plan would read a state still moving, and the
      // saved-plan delete below could pull the plan from under an apply whose pod hasn't mounted it yet. Who holds
      // the target is target-holds.ts's to say from the store (AFK-2554); this reads the one fact only the cluster
      // holds, an apply Job that outlived its delivery's or tool call's row, such as one a restart orphaned.
      const applying = (await applyJobs(k, spec.namespace)).find((j) => j.target === ctx.target.name && j.running);
      if (applying) throw new Error(`an apply of ${ctx.target.name} is still running, as Job ${spec.namespace}/${applying.name}: evaluate again once it ends`);
      if (recheck) {
        // The judged plan as the target reads now: no plan is saved, and a saved plan that's gone is a change,
        // but where this delivery's own apply used it before a restart (AFK-2553).
        const fresh = jobPlanItems((await runJob(ctx, k, "plan", "tf-plan-none")).log, whereOf(spec));
        const gone =
          !!recheck.plan &&
          !(await k(["-n", spec.namespace, "get", "secret", recheck.plan, "-o", "name"])).ok &&
          !(ctx.deliveryId && (await ownJob(k, spec.namespace, applyJobName(ctx.deliveryId), ctx.deliveryId)));
        return {
          items: gone ? [...fresh, { adapter: "terraform" as const, what: `saved plan ${recheck.plan}`, where: whereOf(spec), from: "saved", to: null }] : fresh,
          pins: recheck,
        };
      }
      // One saved plan at a time: an older evaluation's plan is superseded by this one.
      await deleteSavedPlans(k, spec.namespace);
      const plan = `tf-plan-${ctx.version.slice(0, 12)}-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;
      const { log, rootSpec } = await runJob(ctx, k, "save", plan);
      const items = jobPlanItems(log, whereOf(spec));
      if (!items.length) return { items, pins: {} };
      // Where its apply will run, judged with it: never on a pool it rolls (AFK-1810).
      const place = placeFor(rootSpec, log);
      if (place) ctx.log(`its apply runs on pool ${place.pool}, which this plan doesn't roll`);
      // A plan that changes anything matched the pinned list, or save kept no plan (AFK-7276).
      const pinned = pinnedMatch(spec, log);
      return { items, pins: { plan, ...(place ? { place: JSON.stringify(place) } : {}), ...pinned } };
    });
  },

  // Its apply Job is named after the delivery, so execute runs again after a restart and finds it (AFK-2553).
  resumable: true,

  async settle(ctx) {
    const spec = specOf(ctx);
    // A device-code root's execute finds its own click op again, and runs nothing in the cluster.
    if (await deviceCodeRoot(ctx)) return;
    // Every running apply of the target, by its label and AFK_TARGET, never by this delivery's Job's name alone:
    // an apply the release before started under its own name is waited for too.
    await kubeAs(spec, async (k) => {
      for (const j of (await applyJobs(k, spec.namespace)).filter((j) => j.target === ctx.target.name && j.running)) {
        ctx.log(`${j.name}, an apply of ${ctx.target.name}, is still running: waiting for it before reading ${ctx.target.name} again`);
        await waitForJob(k, spec.namespace, j.name, JOB_DEADLINE_S["apply-saved"]);
      }
    });
  },

  async execute(ctx, judged: Evaluation) {
    const spec = specOf(ctx);
    const device = await deviceCodeRoot(ctx);
    if (device) return executeDeviceCode(ctx, { spec, root: device }, judged);
    const deliveryId = ctx.deliveryId;
    const plan = judged.pins.plan;
    // A terraform-apply tool call has no delivery: its apply gets a name of its own, and nothing resumes it.
    const name = deliveryId ? applyJobName(deliveryId) : `tf-apply-saved-${ctx.version.slice(0, 12)}-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;
    await kubeAs(spec, async (k) => {
      try {
        // Its own Job first, whatever is left to change: one a previous lifetime started is never started again,
        // and says how the apply went.
        const found = deliveryId ? await ownJob(k, spec.namespace, name, deliveryId) : null;
        if (found) {
          ctx.log(`${name}, the apply it started before afk restarted, is ${found.state === "running" ? "still running: waiting for it" : "over: reading how it ended"}, never starting it again`);
        } else {
          if (judged.items.length === 0) {
            ctx.log("the plan changes nothing, so nothing is applied");
            return;
          }
          if (!plan) throw new Error("no saved plan was pinned: deliver again");
          const place = judged.pins.place ? (JSON.parse(judged.pins.place) as RootSpec["place"][number]) : undefined;
          await startExecutor(ctx, k, await packRoot(ctx, k), { job: name, mode: "apply-saved", plan, place, delivery: deliveryId });
        }
        const log = await jobEnded(k, spec.namespace, name, JOB_DEADLINE_S["apply-saved"], undefined, ctx.log);
        ctx.log(appliedRecord(log, await currentRules()));
      } finally {
        // The saved plan holds secret values: it goes however this ends.
        if (plan) await k(["-n", spec.namespace, "delete", "secret", plan, "--ignore-not-found"]);
      }
    });
  },

  async verify(ctx, judged) {
    const spec = specOf(ctx);
    if (await deviceCodeRoot(ctx)) return verifyDeviceCode(ctx, spec, judged);
    const left = await kubeAs(spec, async (k) => jobPlanItems((await runJob(ctx, k, "plan", "tf-plan-none")).log, whereOf(spec)));
    if (left.length > 0) throw new Error(`a fresh plan still changes ${left.map((i) => i.what).join(", ")}: drift after the apply`);
    ctx.log("a fresh plan changes nothing");
    if (spec.health) ctx.log(`${spec.health} answered ${await waitHealthy(spec.health)}`);
  },
};
