import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseDocument, stringify } from "yaml";
import { treeCheckout } from "../agent-images/build";
import { getDeliveryTarget } from "../store/bound/deliveries";
import type { ChangeItem } from "../domain/declared-tools";
import type { ProductRepo } from "../domain/products";
import type { DeliveryTarget, HelmJob, HelmTargetSpec } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { repoDirName } from "../repo-path";
import { kubeAs, type KubeReach, run, tool } from "./exec";
import { waitDown, waitHealthy } from "./health";
import { parseKubectlDiff } from "./kubectl-diff";
import { copyReleaseFrom } from "./release-copy";
import { jobSourcePaths } from "./job-source";
import { resolveSource } from "./source";
import { alsoReachProblem } from "./targets";
import { archive, deliveryJobName, HELM_JOB_RESOURCES, jobEnded, jobManifest, type Kube, ownJob, pack, startJob, waitForJob, WHOLE_REPO } from "./delivery-job";
import type { DeliveryContext, TargetAdapter } from "./types";
import { removeTree } from "../remove-tree";
import { environmentKey } from "../gateway/environment-token";
import { type InstallBlock, parseInstallOutput, type Publish, type Removal, type Restart, type Reuse, type Unfinished, type Grow } from "./install-output";
export { type Grow, type InstallBlock, parseInstallOutput, type Publish, type Removal, type Restart, type Reuse, type Unfinished } from "./install-output";

/**
 * A Helm target (AFK-906): the releases an install script in the product's
 * repo puts on a cluster, as a hub's chart and its cluster-base bundle are
 * (`deploy/hub/install.sh`, `deploy/cluster-base/install.sh`). The script
 * stays the one source of what is installed; `deploy/delivery.sh` gives it
 * two modes.
 *
 * Evaluate runs the script at the version with `AFK_DELIVERY_MODE=diff`,
 * which installs nothing and prints each release's `helm template` and each
 * manifest it would apply. Its change set is, per release, a chart version
 * that moves and each resource it would drop (destructive, since Helm
 * deletes what a release no longer renders), each with the claims garbage
 * collection deletes with it and their volumes (AFK-5430), and per resource
 * `kubectl diff`'s changed lines. The confirming call's look runs the same, so a
 * cluster or a script's lookups that moved read as a different change set
 * and are evaluated again. Execute runs the script at the version with
 * `AFK_DELIVERY_MODE=apply`; verify evaluates again and finds nothing to
 * change. Where that diff also printed `### afk-check`, as a cell's fence
 * does (AFK-2495), verify then runs the script with `AFK_DELIVERY_MODE=check`,
 * which installs nothing and fails where what is installed doesn't hold.
 * A change set that reads empty is proved the same way wherever the
 * target's deliver line doesn't reserve it to the user, as `ask-destructive`
 * or no `ask` doesn't: execute installs nothing and verify runs the check.
 * Under `ask` it is recorded with nothing executed, its check included
 * (AFK-3125, AFK-4115), since the check's probe pods are on no card.
 *
 * A version that takes the target down prints `### afk-down` in its diff
 * (AFK-5452), as a hub's take-down does (AFK_HUB_DOWN, AFK-2146), and
 * evaluate pins `down` on the judged delivery. Its execute copies no release
 * and takes no first-install path, and its verify, once the change set reads
 * empty, waits for the health URL to stop answering a success rather than
 * to answer one.
 *
 * A live object a version no longer installs, and no apply would take away,
 * the script names with `### afk-remove` (AFK-6204): a destructive line of
 * the change set, which evaluate pins as `removes`. Execute hands the script
 * that list, and the script deletes only what is on it.
 *
 * A release whose later upgrades reuse the values of its last deployed
 * revision, as a cell's agent upgrades afk-cell, the script names with
 * `### afk-values` where that revision's values differ from its own
 * (AFK-7602): a line of the change set, so the run applies and records them
 * even where every object it renders matches the live one.
 *
 * An installation repo's target (AFK-1049) names afk as its `source`: the
 * script is afk's at the commit the installation's pin file names, run in
 * the installation's checkout with its directory as the argument.
 *
 * Helm upgrades no CRD from a chart's `crds/` directory, and the change set
 * says nothing about one either: such a CRD moves only where the chart
 * templates it.
 *
 * Helm upgrades every release here client-side, by a three-way merge from
 * the manifest it stored at the last upgrade, so what that manifest holds
 * and the render drops is removed. `kubectl diff` has no such original for
 * a Helm-managed object, so it keeps the live field; where the chart swaps
 * one form of a field for another (a probe's `exec` for an `httpGet`) the
 * merged object holds both and the API server refuses it (AFK-1798). Such
 * an object is diffed against the server's dry run of Helm's own patch
 * instead (`helmPatch`).
 *
 * A target with a `job` (AFK-1932) applies as a Job in its cluster rather
 * than in afk's process: a hub's own `hub` delivery rolls the very server
 * running it, which would kill an apply in its process halfway. The Job is
 * named after the delivery, runs the script at the version from a ConfigMap
 * the delivery packs (the delivered repo, and the source's directory the
 * script is in), as the target's deliverer, on afk's own image, and carries
 * on through the roll. The afk that comes up resumes the delivery
 * (`resumeInterruptedDeliveries`): `settle` waits for the Job first, and
 * execute then finds it rather than starting another. Evaluate and verify
 * stay in afk's process, as the same deliverer through its kubeconfig.
 *
 * A target on EKS (`eks`, AFK-2146) has no kubeconfig to keep, since each
 * rebuild of the cluster has a new endpoint and CA. Its credential is an IAM
 * key, and each run assumes the target's role, reads the cluster from EKS,
 * and writes a kubeconfig whose user mints an EKS token per call
 * (`kubeAs`, delivery/eks.ts). Such a target is never a Job's.
 *
 * A hub target whose release no cell in its own cluster built names another
 * hub target as `release.from` (AFK-2146). Before its script applies, afk
 * copies what the hub's Zot lacks from the release's cell in that target's
 * cluster, each side reached as its own target (delivery/release-copy.ts);
 * the script is told by AFK_RELEASE_FROM, so publish-release.py looks up no
 * cell outside the hub's cluster. Its change set names the source beside
 * the images to publish.
 *
 * A script that reaches another target's cluster too, as a cell's install
 * reads the cluster of its hub over HUB_KUBE_CONTEXT, names that target in
 * `alsoReach` (AFK-2146). Its run's KUBECONFIG lists that target's
 * kubeconfig, written as that target is delivered, after the target's own
 * (the `also` of `kubeAs`); afk's own kubectl and helm calls keep the
 * target's own alone.
 */

type Spec = HelmTargetSpec;

const specOf = (ctx: DeliveryContext): Spec => {
  if (ctx.target.spec.kind !== "helm") throw new Error(`${ctx.target.name} is not a Helm target`);
  return ctx.target.spec;
};

/** What `kubeAs` reaches the target's cluster by: its spec, and its name for an EKS role session. */
const reach = (ctx: DeliveryContext, spec: Spec) => ({ ...spec, target: ctx.target.name });

/**
 * What the script's run reaches (AFK-2146): the target's cluster, and each
 * target its alsoReach names, looked up as it stands now and reached as that
 * target is delivered. One gone, or no longer apart, is refused here.
 */
async function scriptReach(ctx: DeliveryContext, spec: Spec): Promise<KubeReach & { also?: KubeReach[] }> {
  if (!spec.alsoReach?.length) return reach(ctx, spec);
  const found = await Promise.all(spec.alsoReach.map((name) => getDeliveryTarget(ctx.product.id, name)));
  const targets = found.filter((t): t is DeliveryTarget => t !== null);
  const problem = alsoReachProblem(ctx.target.name, spec, targets);
  if (problem) throw new Error(`${ctx.target.name}'s script can't reach what it names: ${problem}`);
  const also = targets.map((t) => {
    const other = t.spec as Spec;
    return { context: other.context, credential: other.credential, eks: other.eks ?? null, target: t.name };
  });
  return { ...reach(ctx, spec), also };
}

/**
 * The removals a judged delivery pins (AFK-6204), one `<namespace> <Kind/name>`
 * a line, which its apply hands the script as AFK_DELIVERY_REMOVES: the
 * script's `remove` deletes only what is listed there, so nothing goes that
 * the judged change set didn't show, and a run nothing judged removes nothing.
 */
export const removesPin = (removals: Removal[]) => removals.map((r) => `${r.namespace} ${r.what}`).join("\n");

/** A removal as a line of the change set, marked destructive: it alone is enough for the run to apply. */
export const removalItem = (r: Removal): ChangeItem => ({
  adapter: "workload",
  what: r.what.startsWith("Release/") ? `release ${r.what.slice("Release/".length)}` : r.what,
  where: r.namespace === "-" ? "the cluster" : r.namespace,
  from: "running",
  to: null,
  destructive: true,
  ...(r.why ? { detail: [r.why] } : {}),
});

/**
 * A reuse as a line of the change set: enough for the run to apply, neither
 * destructive nor a Delivery danger. The keys go in `to`, never in `detail`,
 * which the gate reads for dangers, and a key such as `secret` would match.
 */
export const reuseItem = (r: Reuse): ChangeItem => ({
  adapter: "workload",
  what: `release ${r.release}`,
  where: r.namespace,
  from: `revision ${r.revision}'s values`,
  to: r.keys ? `the values the script gives it, which differ at ${r.keys}` : "the values the script gives it",
  detail: [`the release's own upgrades reuse the values of revision ${r.revision}, so the run installs it again to record the script's`],
});

/** A grow (`### afk-grow …`, AFK-9854) as a line of the change set: enough for the run to apply, and a change of a StatefulSet, so a data store's restart. */
export const growItem = (g: Grow): ChangeItem => ({
  adapter: "workload",
  what: g.what,
  where: g.namespace,
  from: "running",
  to: g.why ? `grows (${g.why})` : "grows",
  ...(g.detail ? { detail: [g.detail] } : {}),
});

/** Unfinished work as a line of the change set: enough for the run to apply. */
export const unfinishedItem = (u: Unfinished): ChangeItem => ({ adapter: "workload", what: u.what, where: u.namespace, from: "running", to: u.why ? `finishes (${u.why})` : "finishes" });

/** A restart as a line of the change set: the run makes it whenever it applies anything. */
export const restartItem = (r: Restart): ChangeItem => ({ adapter: "workload", what: r.what, where: r.namespace, from: "running", to: r.why ? `restarts (${r.why})` : "restarts" });

interface Doc {
  apiVersion?: string;
  kind?: string;
  metadata?: { name?: string; namespace?: string; annotations?: Record<string, string> };
}

/** A turn of the thread given back, between one document and the next (AFK-7269). */
const turn = () => new Promise<void>((r) => setImmediate(r));

/**
 * A document's apiVersion, kind and metadata, read from those top-level keys
 * alone: a CRD runs to megabytes, and parsing all of one to learn its name
 * held the server's thread for seconds (AFK-7269). A document whose head
 * doesn't read that way (a flow mapping, an alias, a key in quotes) is
 * parsed whole.
 */
function headOf(text: string): Doc | null {
  const head: string[] = [];
  let inMetadata = false;
  for (const line of text.split("\n")) {
    if (/^[^\s#]/.test(line)) {
      inMetadata = line.startsWith("metadata:");
      if (inMetadata || line.startsWith("apiVersion:") || line.startsWith("kind:")) head.push(line);
    } else if (inMetadata) head.push(line);
  }
  const read = parseDocument(head.join("\n"));
  const doc = read.errors.length ? null : (read.toJS() as Doc | null);
  return doc?.kind && doc.metadata?.name ? doc : (parseDocument(text).toJS() as Doc | null);
}

/** A stream's documents with a kind and a name, each as it was printed, read a document a turn. */
async function docsIn(stream: string): Promise<{ doc: Doc; text: string }[]> {
  const out: { doc: Doc; text: string }[] = [];
  for (const text of stream.split(/^---[^\n]*$/m)) {
    const doc = headOf(text);
    if (doc?.kind && doc.metadata?.name) out.push({ doc, text: text.trim() });
    await turn();
  }
  return out;
}

const blockDocs = new WeakMap<InstallBlock, Promise<{ doc: Doc; text: string }[]>>();

/**
 * A block's resources, each as the script printed it (re-serialising would
 * change how a block scalar reads, and kubectl diff would see that), with
 * Helm's hooks (tests, jobs run around an install) left out: no release
 * holds them. Read once for each block, however often its change set asks.
 */
function docsOf(block: InstallBlock): Promise<{ doc: Doc; text: string }[]> {
  let docs = blockDocs.get(block);
  if (!docs) blockDocs.set(block, (docs = docsIn(block.stream).then((all) => all.filter((d) => !d.doc.metadata!.annotations?.["helm.sh/hook"]))));
  return docs;
}

/** The namespace a document lands in: its own, else the release's, else `default` as kubectl would. */
const namespaceOf = (doc: Doc, block: InstallBlock) => doc.metadata?.namespace ?? block.release?.namespace ?? "default";

/** A block's documents by the namespace each lands in, less those `skip` names (`kind/namespace/name`). */
async function groupsOf(block: InstallBlock, skip: Set<string> = new Set()): Promise<Map<string, { doc: Doc; text: string }[]>> {
  const groups = new Map<string, { doc: Doc; text: string }[]>();
  for (const d of await docsOf(block)) {
    const ns = namespaceOf(d.doc, block);
    if (skip.has(`${d.doc.kind}/${ns}/${d.doc.metadata!.name}`)) continue;
    groups.set(ns, [...(groups.get(ns) ?? []), d]);
  }
  return groups;
}

/** A block's documents as one stream for each namespace they land in, less those `skip` names. */
export async function byNamespace(block: InstallBlock, skip: Set<string> = new Set()): Promise<Map<string, string>> {
  return new Map([...(await groupsOf(block, skip))].map(([ns, docs]) => [ns, docs.map((d) => d.text).join("\n---\n")]));
}

/** A document's resource as a change set names it: `Kind/name`. */
const resourceOf = (doc: Doc) => `${doc.kind}/${doc.metadata!.name}`;

/** An OpenAPI v3 schema as the API server serves it, as far as a patch reads it. */
export interface Schema {
  $ref?: string;
  allOf?: Schema[];
  properties?: Record<string, Schema>;
  items?: Schema;
  additionalProperties?: Schema | boolean;
  "x-kubernetes-patch-merge-key"?: string;
  "x-kubernetes-patch-strategy"?: string;
  "x-kubernetes-group-version-kind"?: { group: string; version: string; kind: string }[];
}

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A schema with its `$ref`s and `allOf`s followed, a field's own patch strategy kept. */
function resolver(schemas: Record<string, Schema>): (s: Schema | undefined) => Schema | undefined {
  const resolve = (s: Schema | undefined, depth = 0): Schema | undefined => {
    if (!s || depth > 20) return s;
    let out: Schema = { ...s };
    if (s.$ref) out = { ...resolve(schemas[s.$ref.replace("#/components/schemas/", "")], depth + 1), ...out, $ref: undefined };
    for (const part of s.allOf ?? []) out = { ...resolve(part, depth + 1), ...out };
    return { ...out, allOf: undefined };
  };
  return resolve;
}

function withDrops(stored: unknown, rendered: unknown, schema: Schema | undefined, resolve: ReturnType<typeof resolver>): { value: unknown; dropped: boolean } {
  const s = resolve(schema);
  if (isMap(stored) && isMap(rendered)) {
    const out: Record<string, unknown> = { ...rendered };
    let dropped = false;
    for (const [k, v] of Object.entries(stored)) {
      if (!(k in rendered)) {
        out[k] = null;
        dropped = true;
        continue;
      }
      const child = s?.properties?.[k] ?? (isMap(s?.additionalProperties) ? (s.additionalProperties as Schema) : undefined);
      const r = withDrops(v, rendered[k], child, resolve);
      if (r.dropped) {
        out[k] = r.value;
        dropped = true;
      }
    }
    return { value: out, dropped };
  }
  // A list strategic merge matches by key: an item the render drops is deleted, and what an item it keeps drops, from that item. Any other list the render replaces whole.
  const key = s?.["x-kubernetes-patch-merge-key"];
  const merges = !!key && (s?.["x-kubernetes-patch-strategy"] ?? "").split(",").includes("merge");
  if (merges && Array.isArray(stored) && Array.isArray(rendered) && [...stored, ...rendered].every(isMap)) {
    const out: unknown[] = [...rendered];
    let dropped = false;
    for (const item of stored as Record<string, unknown>[]) {
      const at = (rendered as Record<string, unknown>[]).findIndex((r) => r[key!] === item[key!]);
      if (at < 0) {
        out.push({ [key!]: item[key!], $patch: "delete" });
        dropped = true;
        continue;
      }
      const r = withDrops(item, rendered[at], s!.items, resolve);
      if (r.dropped) {
        out[at] = r.value;
        dropped = true;
      }
    }
    return { value: out, dropped };
  }
  return { value: rendered, dropped: false };
}

/**
 * The patch Helm's three-way merge makes of a rendered object, as far as
 * removing goes: the render, with each field the release's stored manifest
 * holds and the render drops set to null, and each item it drops from a
 * list strategic merge matches by key marked `$patch: delete`. `schemas`
 * are the API server's, `schema` the object's own: without them (a custom
 * resource has no patch strategy) a list is replaced whole, as a JSON merge
 * patch replaces it. Null where the render drops nothing, so `kubectl diff`
 * reads the object as Helm would apply it.
 */
export function helmPatch(stored: unknown, rendered: unknown, schemas: Record<string, Schema> = {}, schema?: Schema): Record<string, unknown> | null {
  const r = withDrops(stored, rendered, schema, resolver(schemas));
  return r.dropped && isMap(r.value) ? r.value : null;
}

/**
 * What AKS's admissions enforcer adds to every webhook's namespaceSelector
 * (AFK-962), exactly as the live webhook reads it. It puts them back after
 * every apply, so no version can remove them, and they say nothing about
 * one. A chart's own expression on either key, with any other operator or
 * values, still reads.
 */
const AKS_ENFORCER = [
  { key: "control-plane", operator: "NotIn", values: ["true"] },
  { key: "kubernetes.azure.com/managedby", operator: "NotIn", values: ["aks"] },
];

const isEnforcer = (e: unknown) =>
  isMap(e) && AKS_ENFORCER.some((a) => e.key === a.key && e.operator === a.operator && JSON.stringify(e.values) === JSON.stringify(a.values));

const WEBHOOK_KINDS = new Set(["ValidatingWebhookConfiguration", "MutatingWebhookConfiguration"]);

/**
 * A webhook configuration without the enforcer's expressions in any of its
 * webhooks' namespaceSelectors, and without a matchExpressions they leave
 * empty. Taken out of the objects rather than out of a diff's lines, so how
 * the diff aligns them doesn't matter (AFK-3665). Any other object as it is.
 */
export function withoutAksEnforcer<T>(o: T): T {
  if (!isMap(o) || !WEBHOOK_KINDS.has(o.kind as string) || !Array.isArray(o.webhooks)) return o;
  const webhooks = o.webhooks.map((w) => {
    if (!isMap(w) || !isMap(w.namespaceSelector) || !Array.isArray(w.namespaceSelector.matchExpressions)) return w;
    const { matchExpressions, ...selector } = w.namespaceSelector;
    const kept = (matchExpressions as unknown[]).filter((e) => !isEnforcer(e));
    return { ...w, namespaceSelector: kept.length ? { ...selector, matchExpressions: kept } : selector };
  });
  return { ...o, webhooks };
}

/** The kinds whose objects run pods, by the kind's name. */
const POD_KINDS = new Set(["Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job", "CronJob", "Pod", "PodTemplate"]);

/** A file of kubectl diff's, `apps.v1.Deployment.<ns>.<name>`, as its kind and name, as `parseKubectlDiff` reads its head. */
function fileObject(file: string): { kind: string; name: string } | null {
  const parts = file.split(".");
  const at = parts.findIndex((p) => /^[A-Z]/.test(p));
  return at < 0 ? null : { kind: parts[at], name: parts.slice(at + 2).join(".") };
}

/** A pod-bearing object's pod spec, wherever its kind keeps it. */
function podSpecOf(kind: string, o: unknown): Record<string, unknown> | null {
  const at = (v: unknown, ...keys: string[]) => keys.reduce<unknown>((x, k) => (isMap(x) ? x[k] : undefined), v);
  const spec = kind === "Pod" ? at(o, "spec") : kind === "PodTemplate" ? at(o, "template", "spec") : kind === "CronJob" ? at(o, "spec", "jobTemplate", "spec", "template", "spec") : at(o, "spec", "template", "spec");
  return isMap(spec) ? spec : null;
}

/** A Kubernetes quantity's value (`500m`, `1.5Gi`, `2`), or null where it doesn't read as one. */
export function quantityOf(v: unknown): number | null {
  if (typeof v === "number") return v;
  if (typeof v !== "string") return null;
  const m = /^([0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE]([0-9]+))?(n|u|m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei)?$/.exec(v.trim());
  if (!m) return null;
  const scale: Record<string, number> = { n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18, Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60 };
  return Number(m[1]) * 10 ** Number(m[2] ?? 0) * (m[3] ? scale[m[3]] : 1);
}

/** Each container's CPU and memory requests, its init containers' among them, by its name. */
function requestsOf(spec: Record<string, unknown> | null): Map<string, Record<"cpu" | "memory", unknown>> {
  const out = new Map<string, Record<"cpu" | "memory", unknown>>();
  for (const list of [spec?.initContainers, spec?.containers]) {
    for (const c of Array.isArray(list) ? list : []) {
      if (!isMap(c) || typeof c.name !== "string") continue;
      const req = isMap(c.resources) && isMap(c.resources.requests) ? c.resources.requests : {};
      out.set(c.name, { cpu: req.cpu, memory: req.memory });
    }
  }
  return out;
}

/**
 * Where the merged object raises a container's CPU or memory request over
 * the live one (AFK-9593), a line each: read from the two whole objects,
 * never from a diff's changed lines, which can't tell a request from a
 * limit. A container the live object lacks raises from nothing; a value that
 * doesn't read as a quantity, and differs, counts as raised, failing closed.
 */
export function raisedRequests(kind: string, live: unknown, merged: unknown): string[] {
  const before = requestsOf(podSpecOf(kind, live));
  const out: string[] = [];
  for (const [name, after] of requestsOf(podSpecOf(kind, merged))) {
    for (const r of ["cpu", "memory"] as const) {
      const to = after[r];
      if (to === undefined || to === null) continue;
      const from = before.get(name)?.[r];
      const a = quantityOf(to);
      const b = from === undefined || from === null ? 0 : quantityOf(from);
      if (a !== null && b !== null ? a > b : String(from) !== String(to)) out.push(`container ${name}: ${r} ${from === undefined || from === null ? "none" : String(from)} → ${String(to)}`);
    }
  }
  return out;
}

/** A workload whose requests a diff raises (AFK-9593): its `Kind/name` and the lines `raisedRequests` reads. */
export interface Raise {
  what: string;
  lines: string[];
}

/** A raise as a line of the change set, an item of its own beside the workload's diff, which staging never proves. */
export const requestsItem = (r: Raise, namespace: string): ChangeItem => ({ adapter: "requests", what: r.what, where: namespace, from: "running", to: "raised", detail: r.lines });

/** A file whose top-level kind is a webhook configuration's, as kubectl and `asDiffed` write it. */
const WEBHOOK_FILE = /^kind: ["']?(?:Validating|Mutating)WebhookConfiguration["']?\s*$/m;

/**
 * `diff -u -N` of two directories of objects as kubectl diff writes them,
 * after taking the enforcer's expressions out of each webhook
 * configuration's file on both sides. Only those files are parsed and
 * rewritten, both sides alike so their formatting matches, a file a turn;
 * every other file is diffed as kubectl wrote it, unread (AFK-7269).
 * Where `raised` is given, a pod-bearing object live on both sides that
 * changes, and names a request, is parsed whole on both, and a raise of its
 * containers' requests goes there (AFK-9593).
 */
export async function diffObjects(live: string, merged: string, raised?: Raise[]): Promise<string> {
  const listed = await Promise.all([live, merged].map((d) => readdir(/*turbopackIgnore: true*/ d).catch(() => [] as string[])));
  for (const name of new Set(listed.flat())) {
    const files = [path.join(/*turbopackIgnore: true*/ live, name), path.join(/*turbopackIgnore: true*/ merged, name)];
    const texts = await Promise.all(files.map((f) => readFile(/*turbopackIgnore: true*/ f, "utf8").catch(() => null)));
    const object = fileObject(name);
    if (raised && object && POD_KINDS.has(object.kind) && texts[0] && texts[1] && texts[0] !== texts[1] && texts[1].includes("requests")) {
      const lines = raisedRequests(object.kind, parseDocument(texts[0]).toJS(), parseDocument(texts[1]).toJS());
      if (lines.length) raised.push({ what: `${object.kind}/${object.name}`, lines });
    }
    if (texts.some((t) => t !== null && WEBHOOK_FILE.test(t))) {
      const docs = texts.map((t) => (t === null ? null : (parseDocument(t).toJS() as unknown)));
      // kubectl writes an object not yet live, or gone, as an empty file: left empty, it reads as new.
      for (const [i, f] of files.entries()) if (isMap(docs[i])) await writeFile(f, stringify(withoutAksEnforcer(docs[i]), { indentSeq: false, lineWidth: 0 }));
    }
    await turn();
  }
  const d = await run("diff", ["-u", "-N", live, merged], { cwd: tmpdir() });
  // diff exits 1 where there is a difference, and above 1 where it failed.
  if (!d.ok && d.code !== 1) throw new Error(`diff failed: ${d.out.slice(-1000)}`);
  return d.stdout;
}

/**
 * The program kubectl diff runs in place of `diff` (KUBECTL_EXTERNAL_DIFF):
 * it only copies kubectl's LIVE and MERGED directories into
 * $AFK_DIFF_INTO and marks the copy whole last. kubectl passes its exit on
 * and reads 1 as a difference, so every failure exits 2: a failed copy is
 * an error, never no change. kubectl drops any argument of the variable's
 * that isn't `[a-zA-Z0-9-=]`, so the destination comes in its environment.
 */
const CAPTURE = `#!/bin/sh
mkdir "$AFK_DIFF_INTO/LIVE" "$AFK_DIFF_INTO/MERGED" || exit 2
cp -R "$1/." "$AFK_DIFF_INTO/LIVE/" || exit 2
cp -R "$2/." "$AFK_DIFF_INTO/MERGED/" || exit 2
: > "$AFK_DIFF_INTO/whole" || exit 2
exit 0
`;

/**
 * `kubectl diff` of a stream, read as `diffObjects` reads it: kubectl writes
 * each object's live and merged forms, and afk diffs them itself. Throws
 * where kubectl fails or the copy isn't whole.
 */
export async function kubectlDiff(k: Kube, args: string[], stream: string, raised?: Raise[]): Promise<string> {
  const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-kubectl-diff-"));
  try {
    const program = path.join(/*turbopackIgnore: true*/ dir, "capture.sh");
    writeFileSync(program, CAPTURE, { mode: 0o700 });
    const into = path.join(/*turbopackIgnore: true*/ dir, "objects");
    mkdirSync(into);
    const d = await k(["diff", ...args, "-f", "-"], stream, undefined, { KUBECTL_EXTERNAL_DIFF: program, AFK_DIFF_INTO: into });
    if (!d.ok || !existsSync(path.join(/*turbopackIgnore: true*/ into, "whole"))) throw new Error(`kubectl diff ${args.join(" ")} failed${d.ok ? ": its objects weren't copied whole" : ""}: ${d.out.slice(-1000)}`);
    return await diffObjects(path.join(/*turbopackIgnore: true*/ into, "LIVE"), path.join(/*turbopackIgnore: true*/ into, "MERGED"), raised);
  } finally {
    await removeTree(dir);
  }
}

/**
 * kubectl diff's output with a webhook's `caBundle` masked as kubectl masks
 * a Secret's data. A chart that makes its webhook's CA itself (the cell
 * fence's placing webhook, AFK-1290) makes a new one at every render until
 * its Secret exists, so its first install would read differently at each
 * evaluation and never stop drifting (AFK-1275). A changed CA still shows as
 * a line removed and a line added.
 */
export function withoutGeneratedCa(diff: string): string {
  return diff.replace(/^([-+ ]\s*(?:- )?caBundle:) \S+$/gm, "$1 '***'");
}

function repoOf(ctx: DeliveryContext, spec: Spec): ProductRepo {
  const repo = ctx.product.repos.find((r) => r.name === spec.repo);
  if (!repo) throw new Error(`${ctx.product.name} has no repo ${spec.repo}, which ${ctx.target.name} installs from`);
  return repo;
}

/**
 * Run the target's script at the version, in the given mode, as the target's
 * kubeconfig. Where the target has a source (AFK-1049), the script is the
 * source repo's at the commit the version pins, run in the version's
 * checkout: an installation repo's directories are its arguments.
 */
async function script(ctx: DeliveryContext, spec: Spec, mode: "diff" | "apply" | "check", env: Record<string, string>, before?: (dir: string) => Promise<void>) {
  const { dir } = await treeCheckout(ctx.product, repoOf(ctx, spec), ctx.version, path.join(/*turbopackIgnore: true*/ ctx.work, repoDirName(spec.repo)));
  if (before) await before(dir);
  const source = await resolveSource(ctx, spec.repo, spec.source);
  const from = source ? (await treeCheckout(ctx.product, source.repo, source.commit, path.join(/*turbopackIgnore: true*/ ctx.work, `source-${repoDirName(source.repo.name)}`))).dir : dir;
  if (source && mode === "apply") ctx.log(`${spec.script} from ${source.repo.name} at ${source.commit.slice(0, 12)}, which ${spec.source!.pin} names`);
  const [file, ...args] = spec.script.trim().split(/\s+/);
  const r = await run(path.join(/*turbopackIgnore: true*/ from, file), args, {
    cwd: dir,
    timeout: 40 * 60_000,
    env: { ...env, ...hubKeyEnv(), AFK_DELIVERY_MODE: mode, AFK_DELIVERY_ID: `${ctx.target.name}@${ctx.version.slice(0, 12)}`, ...(spec.release ? { AFK_RELEASE_FROM: spec.release.from } : {}) },
  });
  // With the releases it rendered, whose charts a long output's tail can lose (AFK-7419).
  const releases = r.stdout.split("\n").filter((l) => l.startsWith("### afk-release ")).join("\n");
  if (!r.ok) throw Object.assign(new Error(`${spec.script} (${mode}) exited ${r.code}`), { output: r.out.slice(-4000), releases });
  return r;
}

/**
 * This hub's public key, as an environment is handed it (AFK-6584): a staging
 * hub's install reads it where its values name `driver.host`, so it takes
 * this hub's journey replays by their driver tokens (deploy/hub/install.sh).
 * Public, so every install script is handed it; one that names no driver
 * reads nothing of it.
 */
export function hubKeyEnv(): { AFK_HUB_ENVIRONMENT_KEY: string } {
  return { AFK_HUB_ENVIRONMENT_KEY: environmentKey() };
}

/** The Job, and its ConfigMap, a delivery's apply runs as: one per delivery, so a resumed delivery finds the one it started. */
export const jobName = (deliveryId: string) => deliveryJobName("afk-deliver", deliveryId);

/**
 * How long a helm delivery's Job may run. Of the helm targets' deliveries
 * that were delivered, the longest took 21.8 minutes, a hub's (123 to the
 * hub, 3.3 minutes at the median and 11.6 at the 95th percentile; a cell's
 * fence 4.7 at the longest and a cluster-base bundle 4.8; deliveries,
 * confirmed to finished, 14 Oct to 23 Nov 2026), so an hour is a Job that
 * has stopped, not a slow install.
 */
export const JOB_DEADLINE_S = 3600;

/**
 * How long a helm delivery's Job is kept once it ends: an hour, not
 * jobManifest's day. Each runs on the node beside Zot, the hub's system node,
 * and keeps its dead container, emptyDirs and image there until deleted, so a
 * day of seven installs held 84% of that disk (AFK-8325). Nothing reads one
 * past the resume that follows the hub's roll, minutes after it ends, and the
 * delivery's record keeps its output; a resume that finds it gone evaluates
 * again, and starts none where nothing is left to change.
 */
export const HELM_JOB_TTL_S = 3600;

/**
 * What the Job's container runs: unpack the delivered repo and the source,
 * write a kubeconfig whose one context is the target's (the scripts name it
 * on every call) on the cluster's own API server as the pod's service
 * account, then the script in the delivered repo's checkout.
 */
export function jobCommand(script: string, context: string, sourced: boolean): string {
  const [file, ...args] = script.trim().split(/\s+/);
  const q = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
  const sa = "/var/run/secrets/kubernetes.io/serviceaccount";
  return [
    "set -eu",
    "mkdir -p /work/repo /work/source /work/home",
    "tar -xzf /pack/repo.tgz -C /work/repo",
    ...(sourced ? ["tar -xzf /pack/source.tgz -C /work/source"] : []),
    `cat > "$KUBECONFIG" <<YAML
apiVersion: v1
kind: Config
clusters:
  - name: in-cluster
    cluster: { server: https://kubernetes.default.svc, certificate-authority: ${sa}/ca.crt }
users:
  - name: deliverer
    user: { tokenFile: ${sa}/token }
contexts:
  - name: ${q(context)}
    context: { cluster: in-cluster, user: deliverer }
current-context: ${q(context)}
YAML`,
    "cd /work/repo",
    `exec ${q(`/work/${sourced ? "source" : "repo"}/${file}`)}${args.map((a) => ` ${q(a)}`).join("")}`,
  ].join("\n");
}

/** The pod spec a container runs on, as far as the Job copies it: its image and placement. */
export interface Like {
  image: string;
  nodeSelector?: Record<string, string>;
  tolerations?: unknown[];
}

/** One delivery's apply as a Job (AFK-1932). */
export function helmJob(o: { name: string; job: HelmJob; like: Like; command: string; target: string; version: string; deliveryId: string; removes?: string; hubKey?: string }): Record<string, unknown> {
  return jobManifest({
    name: o.name,
    namespace: o.job.namespace,
    labels: { "afk.dev/target": o.target, "afk.dev/commit": o.version, "afk.dev/delivery": o.deliveryId },
    deadlineS: JOB_DEADLINE_S,
    ttlS: HELM_JOB_TTL_S,
    resources: HELM_JOB_RESOURCES,
    podMetadata: { labels: { "afk.dev/delivery": o.deliveryId } },
    pod: {
      serviceAccountName: o.job.serviceAccount,
      automountServiceAccountToken: true,
      ...(o.like.nodeSelector ? { nodeSelector: o.like.nodeSelector } : {}),
      ...(o.like.tolerations ? { tolerations: o.like.tolerations } : {}),
      // Beside the hub's Zot where it can be (AFK-8329), in the namespace
      // `like` names: its image is pulled from Zot, and a hub whose chart
      // predates Zot's gate (AFK-8361) lets only Zot's own node through.
      // Preferred, not required (AFK-13018): a hub may run Zot on a pool
      // whose taint `like`'s placement doesn't tolerate, such as afk-pg's,
      // and the gate's node rule lets the Job's node pull from there.
      affinity: {
        podAffinity: {
          preferredDuringSchedulingIgnoredDuringExecution: [
            {
              weight: 100,
              podAffinityTerm: { labelSelector: { matchLabels: { app: "zot" } }, namespaces: [o.job.like.split("/")[0]], topologyKey: "kubernetes.io/hostname" },
            },
          ],
        },
      },
      securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, seccompProfile: { type: "RuntimeDefault" } },
      volumes: [
        { name: "pack", configMap: { name: o.name } },
        { name: "work", emptyDir: {} },
        { name: "tmp", emptyDir: {} },
      ],
    },
    container: {
      name: "deliver",
      image: o.like.image,
      command: ["/bin/bash", "-c", o.command],
      env: [
        { name: "AFK_DELIVERY_MODE", value: "apply" },
        { name: "AFK_DELIVERY_ID", value: `${o.target}@${o.version.slice(0, 12)}` },
        ...(o.hubKey ? [{ name: "AFK_HUB_ENVIRONMENT_KEY", value: o.hubKey }] : []),
        ...(o.removes ? [{ name: "AFK_DELIVERY_REMOVES", value: o.removes }] : []),
        { name: "HOME", value: "/work/home" },
        { name: "KUBECONFIG", value: "/work/home/kubeconfig" },
      ],
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
      volumeMounts: [
        { name: "pack", mountPath: "/pack", readOnly: true },
        { name: "work", mountPath: "/work" },
        { name: "tmp", mountPath: "/tmp" },
      ],
    },
  });
}

/** The image and placement of the container a `like` names (`<namespace>/<deployment>/<container>`). */
async function likeOf(k: Kube, like: string): Promise<Like> {
  const [ns, deployment, container] = like.split("/");
  const r = await k(["-n", ns, "get", "deployment", deployment, "-o", "json"]);
  if (!r.ok) throw new Error(`reading ${like}'s image failed: ${r.out.slice(-500)}`);
  const pod = (JSON.parse(r.stdout) as { spec: { template: { spec: { containers: { name: string; image: string }[]; nodeSelector?: Record<string, string>; tolerations?: unknown[] } } } }).spec.template.spec;
  const c = pod.containers.find((x) => x.name === container);
  if (!c) throw new Error(`${ns}/${deployment} has no container ${container}`);
  return { image: c.image, ...(pod.nodeSelector ? { nodeSelector: pod.nodeSelector } : {}), ...(pod.tolerations?.length ? { tolerations: pod.tolerations } : {}) };
}

/**
 * Apply as the delivery's Job: start it where it isn't there yet, then wait
 * for it. A Job already there is this delivery's own, started before afk
 * restarted: it is waited for, never started again, and one that failed
 * fails the delivery. Where nothing is left to change and no Job is there,
 * nothing starts.
 */
async function applyByJob(ctx: DeliveryContext, spec: Spec, job: HelmJob, k: Kube, changes: number, removes?: string): Promise<void> {
  if (!ctx.deliveryId) throw new Error(`${ctx.target.name} applies by Job, which is named after its delivery, and this one has none`);
  const name = jobName(ctx.deliveryId);
  const ns = job.namespace;
  if (!(await ownJob(k, ns, name, ctx.deliveryId))) {
    if (!changes) {
      ctx.log("nothing changes, so nothing is installed");
      return;
    }
    const repo = repoOf(ctx, spec);
    const source = await resolveSource(ctx, spec.repo, spec.source);
    const [file] = spec.script.trim().split(/\s+/);
    const like = await likeOf(k, job.like);
    await pack(k, ns, name, `packing ${ctx.target.name}'s Job`, async () => {
      const binaryData: Record<string, string> = { "repo.tgz": (await archive(bareRepoPath(ctx.product.slug, repo.name), ctx.version, WHOLE_REPO)).toString("base64") };
      if (source) {
        const git = bareRepoPath(ctx.product.slug, source.repo.name);
        const { paths, listed } = await jobSourcePaths(git, source.commit, file);
        const tgz = await archive(git, source.commit, paths);
        binaryData["source.tgz"] = tgz.toString("base64");
        ctx.log(`source.tgz: ${paths.join(", ")} of ${source.repo.name} at ${source.commit.slice(0, 12)}${listed ? "" : ", its top directory, since that commit lists no paths for its Jobs"}, ${tgz.length} bytes`);
      }
      return { labels: { "afk.dev/target": ctx.target.name, "afk.dev/delivery": ctx.deliveryId! }, binaryData };
    });
    const manifest = helmJob({ name, job, like, command: jobCommand(spec.script, spec.context, !!source), target: ctx.target.name, version: ctx.version, deliveryId: ctx.deliveryId, removes, hubKey: hubKeyEnv().AFK_HUB_ENVIRONMENT_KEY });
    const uid = await startJob(k, manifest, `job ${ns}/${name}`);
    // The ConfigMap goes with its Job when the Job's time is up.
    const owner = { metadata: { ownerReferences: [{ apiVersion: "batch/v1", kind: "Job", name, uid }] } };
    await k(["-n", ns, "patch", "configmap", name, "--type", "merge", "-p", JSON.stringify(owner)]);
    ctx.log(`job ${ns}/${name}: ${spec.script} at ${ctx.version.slice(0, 12)}${source ? `, ${source.repo.name} at ${source.commit.slice(0, 12)}` : ""}, as ${job.serviceAccount} on ${like.image}`);
  } else {
    ctx.log(`job ${ns}/${name} was started before afk restarted: waiting for it`);
  }
  const logs = await jobEnded(k, ns, name, JOB_DEADLINE_S, 200, ctx.log);
  ctx.log(logs.split("\n").slice(-30).join("\n"));
}

/** Where an API server serves the OpenAPI v3 schemas of an apiVersion. */
const openapiPath = (apiVersion: string) => (apiVersion.includes("/") ? `/openapi/v3/apis/${apiVersion}` : `/openapi/v3/api/${apiVersion}`);

/** The API server's schemas for each apiVersion asked of it, each fetched once, and the one for a kind. */
export function schemasOf(k: Kube) {
  const fetched = new Map<string, Promise<Record<string, Schema>>>();
  return async (apiVersion: string, kind: string): Promise<{ schemas: Record<string, Schema>; schema: Schema | undefined }> => {
    if (!fetched.has(apiVersion)) {
      fetched.set(
        apiVersion,
        k(["get", "--raw", openapiPath(apiVersion)]).then((r) => (r.ok ? ((JSON.parse(r.stdout) as { components?: { schemas?: Record<string, Schema> } }).components?.schemas ?? {}) : {})),
      );
    }
    const schemas = await fetched.get(apiVersion)!;
    const [group, version] = apiVersion.includes("/") ? apiVersion.split("/") : ["", apiVersion];
    const schema = Object.values(schemas).find((s) => s["x-kubernetes-group-version-kind"]?.some((g) => g.group === group && g.version === version && g.kind === kind));
    return { schemas, schema };
  };
}

/** A release's stored manifest by `kind/namespace/name`, each object as Helm stored it, unparsed. */
export async function storedObjects(manifest: string, namespace: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const { doc, text } of await docsIn(manifest)) out.set(`${doc.kind}/${doc.metadata!.namespace ?? namespace}/${doc.metadata!.name}`, text);
  return out;
}

export interface Dropping {
  key: string;
  ns: string;
  text: string;
  doc: Doc & { apiVersion?: string };
  patch: Record<string, unknown>;
}

/**
 * Of a release's rendered objects, those that drop something its stored
 * manifest holds, each with Helm's patch for it. A Secret is left to `kubectl
 * diff`, which masks its data: what it drops (a key) is never a field swapped
 * for another. An object rendered as it was stored drops nothing, so only
 * one that differs is parsed, an object a turn (AFK-7269).
 */
export async function droppingOf(block: InstallBlock, stored: Map<string, string>, schemaOf: ReturnType<typeof schemasOf>): Promise<Dropping[]> {
  const out: Dropping[] = [];
  for (const { doc, text } of await docsOf(block)) {
    const ns = namespaceOf(doc, block);
    const key = `${doc.kind}/${ns}/${doc.metadata!.name}`;
    const held = stored.get(key);
    if (held === undefined || held === text || doc.kind === "Secret") continue;
    const rendered = parseDocument(text).toJS() as Doc & { apiVersion?: string };
    await turn();
    const was = parseDocument(held).toJS() as unknown;
    const { schemas, schema } = await schemaOf(rendered.apiVersion ?? "v1", doc.kind!);
    const patch = helmPatch(was, rendered, schemas, schema);
    if (patch) out.push({ key, ns, text, doc: rendered, patch });
    await turn();
  }
  return out;
}

/** kubectl diff's name for an object's file: `apps.v1.Deployment.<ns>.<name>`, `v1.Service.<ns>.<name>`. */
const diffName = (o: { apiVersion?: string; kind?: string; metadata?: { namespace?: string; name?: string } }) =>
  [(o.apiVersion ?? "v1").replace("/", "."), o.kind, o.metadata?.namespace ?? "", o.metadata?.name].join(".");

/** kubectl's JSON for one object read by `-f`, which it gives as a List of one. */
const oneObject = (json: string): Record<string, unknown> => {
  const o = JSON.parse(json) as Record<string, unknown> & { items?: Record<string, unknown>[] };
  return o.kind === "List" && Array.isArray(o.items) ? o.items[0] : o;
};

/** An object as kubectl diff writes it: without its managed fields. */
const asDiffed = (o: Record<string, unknown>) => {
  const metadata = { ...(o.metadata as Record<string, unknown>) };
  delete metadata.managedFields;
  return stringify({ ...o, metadata }, { indentSeq: false });
};

/**
 * Diff objects that drop something as Helm would apply them: the live
 * object against the server's dry run of Helm's patch (strategic, or a JSON
 * merge patch where the API refuses strategic, as for a custom resource), in
 * `kubectl diff`'s output, so it reads as the rest of the change set. An
 * object not yet live is left to `kubectl diff`, which reads it as new:
 * `kept` names those.
 */
export async function droppingDiff(k: Kube, ns: string, dropping: Dropping[], raised?: Raise[]): Promise<{ diff: string; kept: string[] }> {
  const kept: string[] = [];
  const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-helm-diff-"));
  try {
    mkdirSync(path.join(/*turbopackIgnore: true*/ dir, "LIVE"));
    mkdirSync(path.join(/*turbopackIgnore: true*/ dir, "MERGED"));
    for (const d of dropping) {
      const live = await k(["-n", ns, "get", "-f", "-", "-o", "json"], d.text);
      if (!live.ok) {
        if (/NotFound|not found/.test(live.out)) {
          kept.push(d.key);
          continue;
        }
        throw new Error(`kubectl get ${d.key} failed: ${live.out.slice(-1000)}`);
      }
      const file = path.join(/*turbopackIgnore: true*/ dir, "patch.json");
      writeFileSync(file, JSON.stringify(d.patch));
      const patch = (type: string) => k(["-n", ns, "patch", "-f", "-", "--type", type, "--patch-file", file, "--dry-run=server", "-o", "json"], d.text);
      let merged = await patch("strategic");
      if (!merged.ok && /strategic-merge-patch|strategic merge patch/i.test(merged.out)) merged = await patch("merge");
      if (!merged.ok) throw new Error(`kubectl diff in ${ns} failed: Helm's patch of ${d.key} as a dry run: ${merged.out.slice(-1000)}`);
      const was = oneObject(live.stdout);
      writeFileSync(path.join(/*turbopackIgnore: true*/ dir, "LIVE", diffName(was)), asDiffed(was));
      writeFileSync(path.join(/*turbopackIgnore: true*/ dir, "MERGED", diffName(was)), asDiffed(oneObject(merged.stdout)));
    }
    return { diff: await diffObjects(path.join(/*turbopackIgnore: true*/ dir, "LIVE"), path.join(/*turbopackIgnore: true*/ dir, "MERGED"), raised), kept };
  } finally {
    await removeTree(dir);
  }
}

/**
 * What a block changes in each namespace it lands in: everything in a new
 * namespace, else `kubectl diff`'s changed lines, with what drops something
 * the release held read as Helm would apply it, and a workload whose
 * containers' requests it raises as an item of its own (AFK-9593).
 */
export async function blockItems(k: Kube, block: InstallBlock, dropping: Dropping[]): Promise<ChangeItem[]> {
  const items: ChangeItem[] = [];
  // A kind whose CRD comes in this same install (AFK-2146): the cluster
  // can't diff it yet, and nothing of it is live, so it reads as new.
  const unserved = await unservedOf(k, block);
  for (const [ns, all] of await groupsOf(block)) {
    const exists = await k(["get", "namespace", ns, "-o", "name"]);
    if (!exists.ok) {
      items.push(...all.map((d) => ({ adapter: "workload" as const, what: resourceOf(d.doc), where: ns, from: null, to: "new" })));
      continue;
    }
    const mine = [...unserved].filter(([key]) => key.split("/")[1] === ns);
    if (mine.length) items.push(...mine.map(([, d]) => ({ adapter: "workload" as const, what: resourceOf(d.doc), where: ns, from: null, to: "new" })));
    const raised: Raise[] = [];
    const helms = await droppingDiff(k, ns, dropping.filter((d) => d.ns === ns), raised);
    const skip = new Set([...dropping.filter((d) => d.ns === ns && !helms.kept.includes(d.key)).map((d) => d.key), ...mine.map(([key]) => key)]);
    const stream = (await byNamespace(block, skip)).get(ns);
    let out = helms.diff;
    if (stream) {
      const d = await kubectlDiff(k, ["-n", ns, ...(block.serverSide ? ["--server-side", "--force-conflicts"] : [])], stream, raised);
      out = `${d}\n${out}`;
    }
    items.push(...parseKubectlDiff(withoutGeneratedCa(out), ns));
    items.push(...raised.map((r) => requestsItem(r, ns)));
  }
  return items;
}

/** An apiVersion's group: the part before `/`, or "" for the core group's `v1`. */
const groupOf = (apiVersion: string | undefined) => (apiVersion?.includes("/") ? apiVersion.split("/")[0] : "");

/**
 * A block's documents whose group and kind the cluster doesn't serve
 * (`kubectl api-resources`), by `kind/namespace/name`, each with its text.
 * By group, not version: api-resources lists a kind once, at the version
 * discovery prefers, and a document at another version the cluster serves
 * (the door's v1beta1 ReferenceGrant) still goes to kubectl diff, which
 * refuses a version that isn't served. A failed discovery throws rather
 * than read a partial list, which would hide a served kind's changes.
 */
async function unservedOf(k: Kube, block: InstallBlock): Promise<Map<string, { doc: Doc; text: string }>> {
  const docs = await docsOf(block);
  const out = new Map<string, { doc: Doc; text: string }>();
  if (!docs.length) return out;
  const listed = await k(["api-resources", "--no-headers"]);
  if (!listed.ok) throw new Error(`kubectl api-resources failed: ${listed.out.slice(-500)}`);
  const served = new Set(
    listed.stdout
      .split("\n")
      .map((l) => l.trim().split(/\s+/))
      .filter((t) => t.length >= 4)
      .map((t) => `${groupOf(t[t.length - 3])} ${t[t.length - 1]}`),
  );
  for (const d of docs) {
    if (!served.has(`${groupOf(d.doc.apiVersion)} ${d.doc.kind}`)) out.set(`${d.doc.kind}/${namespaceOf(d.doc, block)}/${d.doc.metadata!.name}`, d);
  }
  return out;
}

/**
 * What a cell's fence dropping its verifying webhook means (AFK-6787): the
 * fence renders `afk-cell-<cell>-verify` only with a release key, so its
 * removal is the cell ceasing to check afk's release signatures. The item is
 * already destructive and a Delivery danger by its kind; this says why.
 */
export function dropDetail(resource: string): { detail?: string[] } {
  if (!/^ValidatingWebhookConfiguration\/afk-cell-.+-verify$/.test(resource)) return {};
  return {
    detail: [
      "the cell stops checking afk's release signatures at admission: its fence goes in with no release key, so releaseVerify auto checks nothing (AFK-3764)",
      "deploy/cell/install.sh's output says why it gave no key: the release it names is unsigned, or the live hub's runner carries no signature by its key (AFK-6787)",
    ],
  };
}

/** An owner reference as a claim, or an object between it and what owns it, carries one. */
interface OwnerRef {
  apiVersion?: string;
  kind?: string;
  name?: string;
}

interface Owned {
  metadata?: { name?: string; ownerReferences?: OwnerRef[] };
  spec?: { volumeName?: string };
}

/** What a change set has read of claims and their owners, by namespace and by owner. */
export interface ClaimReads {
  claims: Map<string, Promise<Owned[]>>;
  owners: Map<string, Promise<OwnerRef[]>>;
}

/** kubectl's name for an owner's resource: `Kind.version.group`, or `Kind` alone in the core group. */
const resourceArg = (ref: OwnerRef) => (ref.apiVersion?.includes("/") ? `${ref.kind}.${ref.apiVersion.split("/")[1]}.${groupOf(ref.apiVersion)}` : ref.kind!);

/**
 * The claims a dropped object takes with it (AFK-5430), as detail lines:
 * each claim in its namespace whose owner references reach it, directly or
 * through owners between, since garbage collection deletes exactly those
 * once Helm deletes it. That is a CloudNativePG Cluster's claims, and a
 * StatefulSet's where its retention policy's `whenDeleted` is Delete, the
 * only case in which the controller makes it their owner. Each line names
 * the claim's volume and whether its reclaim policy deletes it too. `reads`
 * holds each namespace's claims and each owner's references, read once for a
 * change set. A read that fails throws rather than show a drop as taking
 * nothing.
 */
export async function droppedClaims(k: Kube, ns: string, dropped: { apiVersion?: string; kind?: string; metadata?: { name?: string } }, reads: ClaimReads): Promise<string[]> {
  let listed = reads.claims.get(ns);
  if (!listed) {
    reads.claims.set(
      ns,
      (listed = k(["-n", ns, "get", "persistentvolumeclaims", "-o", "json"]).then((r) => {
        if (!r.ok) throw new Error(`kubectl get persistentvolumeclaims in ${ns} failed: ${r.out.slice(-500)}`);
        return (JSON.parse(r.stdout || "{}") as { items?: Owned[] }).items ?? [];
      })),
    );
  }
  const isDropped = (ref: OwnerRef) => ref.kind === dropped.kind && ref.name === dropped.metadata?.name && groupOf(ref.apiVersion) === groupOf(dropped.apiVersion);
  const ownersOf = (ref: OwnerRef) => {
    const key = `${ns}/${ref.apiVersion}/${ref.kind}/${ref.name}`;
    let got = reads.owners.get(key);
    if (!got) {
      reads.owners.set(
        key,
        (got = k(["-n", ns, "get", resourceArg(ref), ref.name!, "-o", "json"]).then((r) => {
          if (!r.ok) {
            // An owner already gone owns nothing more.
            if (/NotFound|not found/.test(r.out)) return [];
            throw new Error(`kubectl get ${ref.kind}/${ref.name} in ${ns} failed: ${r.out.slice(-500)}`);
          }
          return (JSON.parse(r.stdout) as Owned).metadata?.ownerReferences ?? [];
        })),
      );
    }
    return got;
  };
  /** The owner between the claim and the dropped object, where there is one, or "" where it owns the claim itself; null where it doesn't reach it. */
  const through = async (refs: OwnerRef[], depth: number, via: string | null): Promise<string | null> => {
    for (const ref of refs) {
      if (isDropped(ref)) return via ?? "";
      if (depth < 5) {
        const found = await through(await ownersOf(ref), depth + 1, via ?? `${ref.kind}/${ref.name}`);
        if (found !== null) return found;
      }
    }
    return null;
  };
  const out: string[] = [];
  for (const claim of await listed) {
    const via = await through(claim.metadata?.ownerReferences ?? [], 0, null);
    if (via === null) continue;
    const owned = via ? ` (owned through ${via})` : "";
    const volume = claim.spec?.volumeName;
    if (!volume) {
      out.push(`deletes claim ${claim.metadata?.name}, which has no volume bound${owned}`);
      continue;
    }
    const pv = await k(["get", "persistentvolume", volume, "-o", "json"]);
    const policy = pv.ok ? (JSON.parse(pv.stdout) as { spec?: { persistentVolumeReclaimPolicy?: string } }).spec?.persistentVolumeReclaimPolicy : undefined;
    out.push(
      policy === "Delete"
        ? `deletes claim ${claim.metadata?.name}, and volume ${volume} with it (reclaim policy Delete)${owned}`
        : policy
          ? `deletes claim ${claim.metadata?.name}; volume ${volume} stays (reclaim policy ${policy})${owned}`
          : `deletes claim ${claim.metadata?.name}, bound to volume ${volume}, whose reclaim policy couldn't be read${owned}`,
    );
  }
  return out;
}

/**
 * The change set of the script's diff-mode output, read against the cluster
 * through `k` (kubectl) and `helm`, each on the target's context.
 */
export async function changeItems(
  { blocks, publishes, restarts, removals, reuses, unfinished, grows }: ReturnType<typeof parseInstallOutput>,
  k: Kube,
  helm: (args: string[]) => ReturnType<typeof run>,
  release?: Spec["release"],
): Promise<ChangeItem[]> {
  // The images a release publishes come first: what the change set runs matters most (AFK-1207).
  const items: ChangeItem[] = publishes.map((p) => ({ adapter: "image", what: p.image, where: "the hub's Zot", from: p.held, to: p.digest }));
  if (release && publishes.length) {
    items.push({ adapter: "image", what: "afk's release, by the digests hub/release.json names", where: "the hub's Zot", from: null, to: `copied by afk from the release's cell in ${release.from}'s cluster, before the script` });
  }
  const schemaOf = schemasOf(k);
  const claims: ClaimReads = { claims: new Map(), owners: new Map() };
  for (const block of blocks) {
    const rel = block.release;
    let dropping: Dropping[] = [];
    if (rel) {
      const listed = await helm(["list", "--namespace", rel.namespace, "--filter", `^${rel.name}$`, "--output", "json"]);
      if (!listed.ok) throw new Error(`helm list ${rel.name} failed: ${listed.out.slice(-500)}`);
      const live = (JSON.parse(listed.stdout || "[]") as { chart: string }[])[0]?.chart ?? null;
      if (live === null) {
        items.push({ adapter: "workload", what: `release ${rel.name}`, where: rel.namespace, from: null, to: rel.version ?? "new" });
      } else {
        if (rel.version && !live.endsWith(`-${rel.version}`)) {
          items.push({ adapter: "workload", what: `release ${rel.name}`, where: rel.namespace, from: live, to: rel.version });
        }
        // What the release holds and no longer renders, Helm deletes.
        const held = await helm(["get", "manifest", rel.name, "--namespace", rel.namespace]);
        if (!held.ok) throw new Error(`helm get manifest ${rel.name} failed: ${held.out.slice(-500)}`);
        const rendered = new Set((await docsOf(block)).map(({ doc }) => resourceOf(doc)));
        for (const { doc } of await docsIn(held.stdout)) {
          const r = resourceOf(doc);
          if (rendered.has(r)) continue;
          // With it go the claims it owns, and their volumes where they delete with them (AFK-5430).
          const detail = [...(dropDetail(r).detail ?? []), ...(await droppedClaims(k, doc.metadata!.namespace ?? rel.namespace, doc, claims))];
          items.push({ adapter: "workload", what: r, where: `release ${rel.name}`, from: "running", to: null, destructive: true, ...(detail.length ? { detail } : {}) });
        }
        dropping = await droppingOf(block, await storedObjects(held.stdout, rel.namespace), schemaOf);
      }
    }
    items.push(...(await blockItems(k, block, dropping)));
  }
  items.push(...reuses.map(reuseItem));
  items.push(...removals.map(removalItem));
  items.push(...unfinished.map(unfinishedItem));
  items.push(...grows.map(growItem));
  // The run applies only where something changes, and then restarts these too.
  if (items.length) items.push(...restarts.map(restartItem));
  return items;
}

/** The change set, whether the script has a check mode (`### afk-check`), and whether the version takes the target down (`### afk-down`). */
async function installState(ctx: DeliveryContext, mark = false): Promise<{ items: ChangeItem[]; removals: Removal[]; check: boolean; down: boolean }> {
  const spec = specOf(ctx);
  return kubeAs(await scriptReach(ctx, spec), async (k, env, scriptEnv) => {
    const parsed = parseInstallOutput((await script(ctx, spec, "diff", scriptEnv)).stdout);
    if (mark) {
      // From its first evaluation on, the script refuses to run outside a delivery.
      for (const ns of parsed.guards) {
        const marker = { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "afk-delivered", namespace: ns }, data: { target: ctx.target.name, product: ctx.product.slug } };
        if ((await k(["get", "namespace", ns, "-o", "name"])).ok) {
          const r = await k(["apply", "-f", "-"], JSON.stringify(marker));
          if (!r.ok) throw new Error(`marking ${ns} as delivered failed: ${r.out.slice(-500)}`);
        }
      }
    }
    const helm = (args: string[]) => run(tool("helm"), ["--kube-context", spec.context, ...args], { env, timeout: 5 * 60_000 });
    return { items: await changeItems(parsed, k, helm, spec.release), removals: parsed.removals, check: parsed.check, down: parsed.down };
  });
}

/**
 * A hub release that drops afk's signatures (AFK-3947): the version's
 * `<hub>/release.json` has no `key` where the one at the commit the hub last
 * received had one. The release train builds a release unsigned when signing
 * fails, and a cell whose releaseVerify is `auto` or `on` keeps the key its
 * last fence delivery gave it, so it would refuse the unsigned runner of
 * every new session pod. The change set says so, marked destructive, for the
 * person accepting the card; null where nothing drops. A key is a string
 * that isn't blank, as `decide` in deploy/cell/live-release-key.mts reads it
 * for a cell's fence, and hub-signing-drop.test.ts runs both on the same
 * release.json (AFK-4181).
 */
export function signingDropItem(now: string | null, before: string | null, hub: string): ChangeItem | null {
  const keyOf = (text: string | null) => {
    if (!text) return "";
    try {
      const key = (JSON.parse(text) as { key?: unknown }).key;
      return typeof key === "string" ? key.trim() : "";
    } catch {
      return "";
    }
  };
  if (!keyOf(before) || now === null || keyOf(now)) return null;
  return {
    adapter: "image",
    what: "afk's release signatures",
    where: "every cell whose releaseVerify checks them",
    from: "signed by the release key",
    to: "unsigned",
    destructive: true,
    detail: [
      `${hub}/release.json names no key, where the release the hub last received was signed: the release was built unsigned`,
      "a cell whose releaseVerify is auto or on keeps the key its last fence delivery gave it, so it refuses every new session pod, whose runner is unsigned",
      "its sessions start again once a signed release is delivered, or once each cell's fence is delivered again (a key-less release.json gives auto no key) or sets releaseVerify off",
    ],
  };
}

/** The text of `<hub>/release.json` at a commit of the delivered repo, or null where it has none. */
async function releaseJsonAt(git: string, commit: string, hub: string): Promise<string | null> {
  const r = await run(tool("git"), ["show", `${commit}:${hub}/release.json`], { cwd: git });
  return r.ok ? r.stdout : null;
}

/** For a hub's install (`deploy/hub/install.sh <hub>`), the signing drop against what the target last received. */
export async function signingDrop(git: string, script: string, version: string, prior: string | null | undefined): Promise<ChangeItem | null> {
  const [file, hub] = script.trim().split(/\s+/);
  if (file !== "deploy/hub/install.sh" || !hub || !prior || prior === version) return null;
  return signingDropItem(await releaseJsonAt(git, version, hub), await releaseJsonAt(git, prior, hub), hub);
}

export const helmTarget: TargetAdapter = {
  // The install script at one commit applies the same release whenever it runs.
  resumable: true,

  async evaluate(ctx, recheck) {
    const { items, removals, down } = await installState(ctx, !recheck);
    // Only here, never in verify's re-read: it is about the release's cells, which nothing in the install changes.
    const spec = specOf(ctx);
    const drop = await signingDrop(bareRepoPath(ctx.product.slug, repoOf(ctx, spec).name), spec.script, ctx.version, ctx.prior?.version);
    // A take-down (AFK-5452) is pinned, so execute and verify read it from what was judged, a resumed delivery's included.
    // So are its removals (AFK-6204): execute deletes exactly those.
    const pins: Record<string, string> = Object.fromEntries(Object.entries(recheck ?? {}).filter(([key]) => key !== "down" && key !== "removes"));
    if (down) pins.down = "1";
    if (removals.length) pins.removes = removesPin(removals);
    return { items: drop ? [drop, ...items] : items, pins };
  },

  async execute(ctx, judged) {
    const spec = specOf(ctx);
    const job = spec.job;
    // A Job a previous lifetime started is read even where nothing is left to change: it says how the apply went.
    const removes: Record<string, string> = judged.pins.removes ? { AFK_DELIVERY_REMOVES: judged.pins.removes } : {};
    if (job) return kubeAs(reach(ctx, spec), (k) => applyByJob(ctx, spec, job, k, judged.items.length, judged.pins.removes));
    if (judged.items.length === 0) {
      ctx.log("nothing changes, so nothing is installed");
      return;
    }
    await kubeAs(await scriptReach(ctx, spec), async (k, env, scriptEnv) => {
      // The release first, from the source's cell as the source target: its kubeconfig is gone before the script starts.
      // A take-down (AFK-5452) installs no release, so it copies none, and its Zot is meant to go.
      const down = judged.pins.down === "1";
      if (down) ctx.log(`${spec.script} at ${ctx.version.slice(0, 7)} takes ${ctx.target.name} down: no release is copied in`);
      const copy = spec.release && !down ? (dir: string) => copyReleaseFrom({ product: ctx.product, target: ctx.target.name, spec, targetEnv: env, dir, log: ctx.log }) : undefined;
      // A hub's first install (AFK-2146): its Zot comes with the chart, so
      // there is nowhere to copy the release yet. The script installs once
      // without it (AFK_RELEASE_AFTER), its own pods waiting on their images,
      // and then again with the copy, as any later delivery does.
      if (copy && !(await k(["-n", "afk", "get", "service", "zot", "-o", "name"])).ok) {
        ctx.log("the hub's Zot isn't installed yet: installing once without the release, then copying it in");
        ctx.log((await script(ctx, spec, "apply", { ...scriptEnv, ...removes, AFK_RELEASE_AFTER: "1" })).out.split("\n").slice(-15).join("\n"));
        const ready = await k(["-n", "afk", "rollout", "status", "deployment/zot", "--timeout=900s"], undefined, 16 * 60_000);
        if (!ready.ok) throw Object.assign(new Error("the hub's Zot didn't come up after its first install"), { output: ready.out.slice(-2000) });
      }
      const r = await script(ctx, spec, "apply", { ...scriptEnv, ...removes }, copy);
      ctx.log(r.out.split("\n").slice(-30).join("\n"));
    });
  },

  async settle(ctx) {
    const spec = specOf(ctx);
    const job = spec.job;
    if (!job || !ctx.deliveryId) return;
    const deliveryId = ctx.deliveryId;
    const name = jobName(deliveryId);
    await kubeAs(reach(ctx, spec), async (k) => {
      if ((await ownJob(k, job.namespace, name, deliveryId))?.state !== "running") return;
      ctx.log(`job ${job.namespace}/${name} is still applying: waiting for it before reading ${ctx.target.name} again`);
      await waitForJob(k, job.namespace, name, JOB_DEADLINE_S);
    });
  },

  async verify(ctx, judged) {
    const spec = specOf(ctx);
    const { items: left, check } = await installState(ctx);
    if (left.length > 0) {
      throw new Error(`after installing, ${left.length} change(s) still read: ${left.slice(0, 5).map((i) => `${i.what} in ${i.where}`).join("; ")}`);
    }
    ctx.log(`${spec.script} at ${ctx.version.slice(0, 7)}: nothing left to change`);
    // What is installed, proved (AFK-2495): a failure throws with the check's own lines, naming what didn't hold.
    if (check) {
      // With what the judged delivery removed, so a retired cell's check can name its claims once their namespaces are gone (AFK-4994).
      const removes: Record<string, string> = judged.pins.removes ? { AFK_DELIVERY_REMOVES: judged.pins.removes } : {};
      const r = await kubeAs(await scriptReach(ctx, spec), (_k, _env, scriptEnv) => script(ctx, spec, "check", { ...scriptEnv, ...removes }));
      // Every answer a passing check prints: the bundle's reads about 85 lines on a hub naming seven job namespaces (AFK-10839).
      ctx.log(`${spec.script} (check):\n${r.out.split("\n").slice(-150).join("\n")}`);
    }
    if (!spec.health) return;
    // A take-down's door is meant to go (AFK-5452): it is proved by the URL no longer answering a success.
    if (judged.pins.down === "1") ctx.log(`${spec.health} no longer answers a success (it answered ${await waitDown(spec.health, { ms: 3 * 60_000 })}), as a take-down leaves it`);
    else ctx.log(`${spec.health} answered ${await waitHealthy(spec.health)}`);
  },
};
