import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, namedOverrun } from "../child-output";
import { gunzipSync } from "node:zlib";
import { type run, tool } from "./exec";
import { heldOf, killedWords, meteredScript, peakOf, quantityBytes, sized, type ContainerEnd } from "../memory-peak";

/**
 * A Job in a target's cluster, as a delivery runs one (AFK-2553): helm's
 * in-cluster apply (AFK-1932) and every Terraform executor run (AFK-2016).
 * Both pack what the Job runs into a ConfigMap, start it from one skeleton,
 * wait for it to a deadline counted from when it started, and read its log.
 *
 * A delivery's own apply is named after the delivery (`deliveryJobName`),
 * so the afk that comes up after a restart finds the Job the last one
 * started, on `judgeDelivery`'s resume phase, and never starts it again
 * (`ownJob`).
 */

/** kubectl, as `kubeAs` hands it to its callback. */
export type Kube = (args: string[], input?: string, timeout?: number, env?: Record<string, string>) => ReturnType<typeof run>;

/** `paths` of a bare repo at `version` (all of it where none is named) as a gzipped tar, under `prefix` where given. */
export function archive(cwd: string, version: string, paths: string[], prefix?: string): Promise<Buffer> {
  const args = ["archive", "--format=tar.gz", ...(prefix ? [`--prefix=${prefix}`] : []), version, ...paths];
  return new Promise((resolve, reject) =>
    execFile(tool("git"), args, { cwd, encoding: "buffer", maxBuffer: CHILD_OUTPUT_BYTES }, (err, out) =>
      err ? reject(new Error(`archiving ${paths.length ? paths.join(", ") : "the repo"} at ${version.slice(0, 7)} failed: ${namedOverrun(err).message}`)) : resolve(out),
    ),
  );
}

/**
 * The whole of a delivered repo, less the lander's export of the product's
 * documents (AFK-4411), which a delivery never runs and which alone can
 * outgrow a pack (AFK-4601). Excluded here, whatever the repo's own
 * attributes say.
 */
export const WHOLE_REPO = [".", ":(exclude)docs/store"];

/**
 * What pack admits, counted as the API server counts a ConfigMap
 * (`packBytes`): 1000 KiB, against the 1 MiB that ValidateConfigMap allows
 * the values alone (core.MaxSecretSize). The count is the server's own, so
 * the 24 KiB margin covers only a server that also counted the keys or the
 * metadata, a few KiB. The object etcd stores, values and metadata, stays
 * about half a MiB under etcd's 1.5 MiB request bound, and the JSON that
 * kubectl sends, binaryData in base64, about 1.33 MiB, under the API
 * server's 3 MiB body bound (AFK-8641). The guards budget a pack against it
 * too (deploy-pack.test.ts, and afk-deploy's pack/check.py, which reads this
 * line by pattern, AFK-8809).
 */
export const PACK_BYTES = 1000 * 1024;

/** A ConfigMap's size as the API server counts it: each `data` value's UTF-8 bytes and each `binaryData` value decoded. */
export function packBytes(data: Record<string, string>, binaryData: Record<string, string>): number {
  return (
    Object.values(data).reduce((n, v) => n + Buffer.byteLength(v, "utf8"), 0) +
    Object.values(binaryData).reduce((n, v) => n + Buffer.byteLength(v, "base64"), 0)
  );
}

/** The ConfigMap pack creates. */
export function packManifest(name: string, namespace: string, labels: Record<string, string>, binaryData: Record<string, string>, data?: Record<string, string>) {
  return { apiVersion: "v1", kind: "ConfigMap", metadata: { name, namespace, labels }, ...(data ? { data } : {}), binaryData };
}

/**
 * Pack a Job's files into a ConfigMap, unless one of that name is already
 * there: a name is given once per content (a root at a commit, or one
 * delivery), so what's there is what `make` would pack, and nothing is
 * archived again. Created, never applied, since a terraform deliverer holds
 * create, not patch (AFK-1938). Where the create is refused, `get` decides
 * again: another run may have made the name between the read and the create,
 * and that is packed too (AFK-10560).
 */
export async function pack(
  k: Kube,
  namespace: string,
  name: string,
  what: string,
  make: () => Promise<{ labels: Record<string, string>; data?: Record<string, string>; binaryData: Record<string, string> }>,
): Promise<void> {
  const there = async () => (await k(["-n", namespace, "get", "configmap", name, "-o", "name"])).ok;
  if (await there()) return;
  const { labels, data, binaryData } = await make();
  const size = packBytes(data ?? {}, binaryData);
  if (size > PACK_BYTES) throw new Error(`${what} would carry ${Math.round(size / 1024)} KiB, more than a ConfigMap holds${largest(binaryData)}`);
  const made = await k(["create", "-f", "-"], JSON.stringify(packManifest(name, namespace, labels, binaryData, data)));
  if (!made.ok && !(await there())) throw new Error(`${what} failed: ${made.out.slice(-1000)}`);
}

/** The bytes of each top-level path in a gzipped tar, as git archive writes one: ustar headers, with pax records for long names. */
export function topLevelSizes(tgz: Buffer): Map<string, number> {
  const tar = gunzipSync(tgz);
  const sizes = new Map<string, number>();
  let longName: string | null = null;
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const field = (from: number, to: number) => header.subarray(from, to).toString("utf8").replace(/\0[^]*$/, "");
    const size = parseInt(field(124, 136).trim() || "0", 8);
    const type = field(156, 157);
    const body = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))?.[1] ?? null;
      continue;
    }
    if (type === "g") continue;
    const prefix = field(345, 500);
    const name = longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    longName = null;
    const top = name.split("/")[0];
    if (top) sizes.set(top, (sizes.get(top) ?? 0) + size);
  }
  return sizes;
}

/** What an oversized pack carries most of, so its refusal names its own cause: the five largest top-level paths of each tarball. */
function largest(binaryData: Record<string, string>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(binaryData)) {
    if (!key.endsWith(".tgz")) continue;
    let sizes: Map<string, number>;
    try {
      sizes = topLevelSizes(Buffer.from(value, "base64"));
    } catch {
      continue;
    }
    const top = [...sizes].sort((a, b) => b[1] - a[1]).slice(0, 5);
    if (top.length) parts.push(`${key}: ${top.map(([p, n]) => `${p} ${Math.round(n / 1024)} KiB`).join(", ")}`);
  }
  return parts.length ? ` (largest, before compression: ${parts.join("; ")})` : "";
}

/**
 * How long a finished Job stays to be read: a day. Until the TTL deletes it,
 * its pod keeps the dead container on the node, with its writable layer and
 * a hold on its image (AFK-6669); the delivery's record keeps the output.
 * A helm delivery's Job keeps an hour (`HELM_JOB_TTL_S`, AFK-8325).
 */
export const JOB_TTL_S = 86400;

/**
 * A Terraform executor Job's container asks this much, and may use no more
 * memory than this. The request is what the scheduler holds for the Job on
 * its node, and the limit keeps one Job from taking that node's memory from
 * what runs beside it. Its `memory.peak` read the whole 1Gi on every Azure
 * and AWS root from 24 Nov to 2 Dec 2026, since a cold `terraform init`
 * fills the page cache with its providers, which the kernel reclaims, so it
 * is sized from the held peak (`START_HELD`) instead. On Dev Squad's hub
 * from 2 to 9 Dec 2026 the AWS rehearsal's roots held 465m to 638m (the
 * cell root's apply of 5 Dec that destroyed its 51 resources 638m, a plan
 * of each root on 9 Dec 470m and 535m), hub-infra's plan 263m and
 * gcp-infra's 223m (AFK-9922). The AWS provider is the most of it. The
 * request is the largest with a fifth to spare (766m), rounded up to 64Mi;
 * the limit twice that. One size for every root, since its Jobs are few and
 * short, though an Azure root's asks about 500Mi more than it holds. One
 * killed at the limit fails in words naming it (AFK-8998).
 */
export const JOB_RESOURCES = { requests: { cpu: "100m", memory: "768Mi" }, limits: { memory: "1536Mi" } };

/**
 * A helm delivery Job's container (`helmJob`): what the scheduler holds for
 * it on the node it shares with the hub's Zot, and the most it may take of
 * that node's memory. The 44 helm Jobs on Dev Squad's hub from 24 Nov to
 * 2 Dec 2026 peaked at 135m to 154m (hub's 43) and 188m (hub-bundle's one)
 * by `memory.peak`, which counts page cache too, so it is an upper bound on
 * what they held (AFK-9922). The request is the largest with a fifth to
 * spare (226m), rounded up; the limit twice that, room for a chart that
 * grows before a kill fails its delivery in words naming the limit.
 */
export const HELM_JOB_RESOURCES = { requests: { cpu: "100m", memory: "256Mi" }, limits: { memory: "512Mi" } };

/**
 * A delivery's Job: run once (no retry, restart or second pod), killed at its
 * deadline, kept a day after it ends unless the caller keeps it longer, with
 * one container sized as a Terraform executor's is, unless the caller sizes it. The caller gives what is its
 * own: its labels, the pod's metadata and spec, and the container.
 */
export function jobManifest(o: {
  name: string;
  namespace: string;
  labels: Record<string, string>;
  deadlineS: number;
  podMetadata?: { labels?: Record<string, string>; annotations?: Record<string, string> };
  pod: Record<string, unknown>;
  container: Record<string, unknown> & { name: string };
  resources?: typeof JOB_RESOURCES;
  ttlS?: number;
}): Record<string, unknown> {
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { name: o.name, namespace: o.namespace, labels: o.labels },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: o.deadlineS,
      ttlSecondsAfterFinished: o.ttlS ?? JOB_TTL_S,
      template: {
        ...(o.podMetadata ? { metadata: o.podMetadata } : {}),
        spec: { ...o.pod, restartPolicy: "Never", containers: [{ ...o.container, ...metered(o.container.command), resources: o.resources ?? JOB_RESOURCES }] },
      },
    },
  };
}

/** A container's `sh -c` or `bash -c` command, run so it says its peak as it ends (AFK-8998); any other shape as it is. */
function metered(command: unknown): { command?: string[] } {
  if (!Array.isArray(command) || command.length !== 3 || command[1] !== "-c" || !/^\/bin\/(ba)?sh$/.test(command[0])) return {};
  return { command: meteredScript(command[0], command[2]) };
}

/** Start a Job, answering its uid. */
export async function startJob(k: Kube, manifest: Record<string, unknown>, what: string): Promise<string> {
  const started = await k(["create", "-f", "-", "-o", "jsonpath={.metadata.uid}"], JSON.stringify(manifest));
  if (!started.ok) throw new Error(`starting ${what} failed: ${started.out.slice(-1000)}`);
  return started.stdout.trim();
}

/** The Job one delivery's apply runs as, and its ConfigMap where it has one of its own. */
export const deliveryJobName = (prefix: string, deliveryId: string) => `${prefix}-${deliveryId.slice(0, 8)}`;

export type JobState = "absent" | "running" | "succeeded" | "failed";

/** A Job as the cluster reads now: how it stands, when it started, and the delivery its label names. */
export interface JobRead {
  state: JobState;
  startedAt?: string;
  delivery?: string;
}

/** Read one Job. Throws where the cluster can't be read: that is not "absent". */
export async function readJob(k: Kube, namespace: string, name: string): Promise<JobRead> {
  const r = await k(["-n", namespace, "get", "job", name, "-o", "jsonpath={.status.succeeded}/{.status.failed}/{.status.startTime}/{.metadata.labels.afk\\.dev/delivery}"]);
  if (!r.ok) {
    if (/NotFound|not found/.test(r.out)) return { state: "absent" };
    throw new Error(`reading job ${namespace}/${name} failed: ${r.out.slice(-500)}`);
  }
  const [ok, failed, startedAt, delivery] = r.stdout.trim().split("/");
  return {
    state: Number(ok) > 0 ? "succeeded" : Number(failed) > 0 ? "failed" : "running",
    ...(startedAt ? { startedAt } : {}),
    ...(delivery ? { delivery } : {}),
  };
}

/**
 * The Job a delivery's apply runs as, where it is there: started by this
 * lifetime or one before a restart, and never started again, whatever its
 * state. Its name carries only 8 characters of the delivery's id, so a Job
 * whose label names another delivery is refused, never taken for this one's.
 */
export async function ownJob(k: Kube, namespace: string, name: string, deliveryId: string): Promise<JobRead | null> {
  const job = await readJob(k, namespace, name);
  if (job.state === "absent") return null;
  if (job.delivery !== deliveryId) throw new Error(`job ${namespace}/${name} is ${job.delivery ? `delivery ${job.delivery}'s` : "no delivery's"}, not this one's (${deliveryId})`);
  return job;
}

/** How often a Job is read while it runs: 5 s, unless `AFK_DELIVERY_JOB_POLL_MS` says otherwise, as a test against a stand-in kubectl does. */
export const jobPollMs = () => Number(process.env.AFK_DELIVERY_JOB_POLL_MS ?? 5000);

/** How long past its deadline a Job is still waited for: the kubelet's kill and the controller's status lag it. */
const GRACE_MS = 5 * 60_000;

/**
 * Wait for a Job to end, and say how it stood then: "running" where it
 * outran its deadline from when it started (from now, where it hasn't
 * yet), and its grace. Read at least once: a Job a previous lifetime started
 * may be past its bound, and has then always ended.
 */
export async function waitForJob(k: Kube, namespace: string, name: string, deadlineS: number): Promise<JobState> {
  const first = Date.now();
  for (;;) {
    const job = await readJob(k, namespace, name);
    if (job.state !== "running") return job.state;
    const from = job.startedAt ? Date.parse(job.startedAt) : NaN;
    if (Date.now() >= (Number.isNaN(from) ? first : from) + deadlineS * 1000 + GRACE_MS) return "running";
    await new Promise((r) => setTimeout(r, jobPollMs()));
  }
}

/** A Job's log: its last `tail` lines where given, else the whole of it. */
export async function jobLog(k: Kube, namespace: string, name: string, tail?: number): Promise<string> {
  return (await k(["-n", namespace, "logs", `job/${name}`, ...(tail ? [`--tail=${tail}`] : [])])).stdout;
}

/** How many of a failed Job's last log lines its error carries as `output`. */
export const JOB_FAILED_LINES = 40;

/**
 * A failed Job's log as its error carries it: its last `JOB_FAILED_LINES`
 * lines and, where it held more, where the whole of it is (AFK-8998): the
 * Job's own, in its cluster, until its TTL deletes it.
 */
export function failedTail(log: string, namespace: string, name: string): string {
  const lines = log.replace(/\n$/, "").split("\n");
  if (lines.length <= JOB_FAILED_LINES) return lines.join("\n");
  return [...lines.slice(-JOB_FAILED_LINES), `[afk] the ${lines.length - JOB_FAILED_LINES} lines before these are in the whole log, kept in the cluster until the Job's TTL deletes it: kubectl -n ${namespace} logs job/${name}`].join("\n");
}

/**
 * Each container's end in a Job's pods, with the memory limit its spec held
 * it to: why a Job failed, where its log can't say. `sidecar` marks a native
 * sidecar (an init container that restarts Always), which the kubelet stops
 * once the Job's own container ends (AFK-10986).
 */
export async function jobEnds(k: Kube, namespace: string, job: string): Promise<(ContainerEnd & { init: boolean; sidecar: boolean })[]> {
  const got = await k(["-n", namespace, "get", "pods", "-l", `job-name=${job}`, "-o", "json"]);
  if (!got.ok) return [];
  type Status = { name: string; state?: { terminated?: { reason?: string; exitCode?: number } } };
  type Spec = { name: string; restartPolicy?: string; resources?: { limits?: { memory?: string } } };
  type Pod = { spec?: { initContainers?: Spec[]; containers?: Spec[] }; status?: { initContainerStatuses?: Status[]; containerStatuses?: Status[] } };
  let pods: Pod[];
  try {
    pods = (JSON.parse(got.stdout) as { items?: Pod[] }).items ?? [];
  } catch {
    // Pods that can't be read say nothing of how the Job ended: its own state stands.
    return [];
  }
  return pods.flatMap((p) => {
    const limits = new Map([...(p.spec?.initContainers ?? []), ...(p.spec?.containers ?? [])].map((c) => [c.name, quantityBytes(c.resources?.limits?.memory)]));
    const sidecars = new Set((p.spec?.initContainers ?? []).filter((c) => c.restartPolicy === "Always").map((c) => c.name));
    const end = (init: boolean) => (c: Status) => ({ name: c.name, init, sidecar: init && sidecars.has(c.name), reason: c.state?.terminated?.reason, exitCode: c.state?.terminated?.exitCode, limitBytes: limits.get(c.name) ?? null });
    return [...(p.status?.initContainerStatuses ?? []).map(end(true)), ...(p.status?.containerStatuses ?? []).map(end(false))];
  });
}

/**
 * The words of the first of a failed Job's containers killed at its memory
 * limit, or undefined where none was. A sidecar's bare 137 is the kubelet
 * stopping it once the Job's own container ended, past its grace period, so
 * only an OOMKilled sidecar counts (AFK-10986).
 */
export function jobKilledWords(ends: (ContainerEnd & { sidecar?: boolean })[]): string | undefined {
  return ends.filter((c) => !c.sidecar || c.reason === "OOMKilled").map((c) => killedWords(c)).find((w): w is string => !!w);
}

/**
 * The words a Job's record keeps of its peak (AFK-8998), against the limit its container ran at, and the held peak
 * after it where the Job said one (AFK-9922), since page cache can fill the peak to the limit.
 */
export function jobPeakWords(namespace: string, name: string, log: string, limitBytes: number | null): string {
  const peak = peakOf(log);
  const held = heldOf(log);
  if (peak === null) return `[afk] job ${namespace}/${name} said no memory peak`;
  return `[afk] job ${namespace}/${name}'s memory peaked at ${sized(peak)}${limitBytes ? ` of its ${sized(limitBytes)}` : ""}${held === null ? "" : ` (held ${sized(held)})`}`;
}

/**
 * Wait for a Job to end, and hand back its log. Throws, with the log's last
 * `JOB_FAILED_LINES` lines as `output`, where it failed, is gone, or outran
 * its deadline. A Job killed at its memory limit says so, naming the limit
 * (AFK-8998). Where `said` is given, it hears the Job's peak, as the
 * delivery's record keeps it, however the Job ended.
 */
export async function jobEnded(k: Kube, namespace: string, name: string, deadlineS: number, tail?: number, said?: (line: string) => void): Promise<string> {
  const state = await waitForJob(k, namespace, name, deadlineS);
  const log = await jobLog(k, namespace, name, tail);
  const ends = state === "absent" ? [] : await jobEnds(k, namespace, name);
  // The Job's own container: the last of a pod's, as an executor or helm Job has one, beside any sidecar.
  const limit = ends.filter((c) => !c.init).at(-1)?.limitBytes ?? null;
  if (state !== "succeeded") {
    const killed = state === "failed" ? jobKilledWords(ends) : undefined;
    const why = state === "running" ? "didn't finish by its deadline" : state === "absent" ? "is gone" : killed ? `failed: ${killed}` : "failed";
    said?.(jobPeakWords(namespace, name, log, limit));
    throw Object.assign(new Error(`job ${namespace}/${name} ${why}`), { output: failedTail(log, namespace, name) });
  }
  said?.(jobPeakWords(namespace, name, log, limit));
  return log;
}
