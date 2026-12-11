import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { jobManifest } from "./delivery-job";

/**
 * The Terraform job's executor (AFK-2016): the entrypoint and the Job every
 * terraform-job root runs, afk's alone. A root keeps its .tf files, its
 * tfvars and `job/spec.json`, which says only what is its own: how it reaches
 * its cloud, the resource types no plan may destroy, its burst pools, and the
 * pools its apply may run on.
 *
 * The entrypoint is read from the build that runs the adapter
 * (process.cwd()/deploy/terraform/job/entrypoint.sh, traced into the
 * standalone output), never from the root's commit or the installation's pin,
 * so the `AFK-CHANGES:` line it prints is the one `jobPlanItems` parses.
 */

/**
 * hashicorp/terraform, by digest, the one pin every root's job runs:
 * 1.17.3, whose image clears 1.16.7's fixable HIGH and CRITICAL findings
 * in Go's standard library, go-jose and x/net (AFK-13922).
 */
export const TERRAFORM_IMAGE = "hashicorp/terraform:1.17.3@sha256:6d6999dfef9c3b8c2e2b34bd13cd8c5f856b17565933d505c62add4893891a0f";

/** The label AKS gives each node naming its pool, which a `place` entry selects unless it names its own `label`. */
export const POOL_LABEL = "kubernetes.azure.com/agentpool";

/**
 * How long a Job may run. An apply may rotate a cluster's system pool and
 * roll the others behind it, which outlasted an hour on 22 Oct (AFK-1810);
 * a plan is minutes.
 */
export const JOB_DEADLINE_S = { plan: 3600, save: 3600, "apply-saved": 3 * 3600 } as const;

/**
 * The uid and gid the executor runs as (AFK-2703): never root, so its
 * namespace can enforce Pod Security's restricted profile. The image's
 * default user is root, so the Job names one of its own.
 */
export const EXECUTOR_UID = 65532;

/** Where the gcp-external-account kind's projected token is mounted; the entrypoint names it too. */
const GCP_TOKEN_DIR = "/var/run/secrets/gcp";

/** Where the aws-web-identity kind's projected token is mounted; the entrypoint names it too. */
const AWS_TOKEN_DIR = "/var/run/secrets/aws";

const credential = z.discriminatedUnion("kind", [
  /** Azure's workload identity: the namespace's service account names the identity's client id. */
  z.object({ kind: z.literal("azure-workload-identity") }).strict(),
  /** Google's workload identity federation: the pod's projected token, traded at STS under `audience`, acting as `serviceAccount`. */
  z.object({ kind: z.literal("gcp-external-account"), audience: z.string().min(1), serviceAccount: z.string().min(1) }).strict(),
  /** AWS's web identity: the pod's projected token, for STS's AssumeRoleWithWebIdentity as `roleArn`, whose trust pins this namespace's service account (AFK-2145). */
  z.object({ kind: z.literal("aws-web-identity"), roleArn: z.string().regex(/^arn:aws[\w-]*:iam::\d{12}:role\/\S+$/, "is not an IAM role's ARN") }).strict(),
  /** A key the provider reads from its own variables, in a Secret of the job's namespace (an OVH project's). */
  z.object({ kind: z.literal("env-secret"), secret: z.string().min(1) }).strict(),
  /**
   * A person's sign-in by device code (AFK-10226): no Job of the executor's
   * runs the root. A delivery of its target files a click op, and its run in
   * the client's cell signs in with `provider` as `account`, plans, holds the
   * plan to the target's pinned list and applies only on a match
   * (`terraform-device.ts`). An AWS root names its IAM Identity Center
   * sign-in in `aws` (AFK-12271), and `hosts` the service endpoints its
   * run reaches beyond its provider's own: the click op's run plan judges
   * both at evaluate, so zod holds only their shape.
   */
  z
    .object({
      kind: z.literal("device-code"),
      provider: z.string().min(1),
      account: z.string().min(1),
      aws: z.object({ startUrl: z.string(), region: z.string(), accountId: z.string(), role: z.string() }).strict().optional(),
      hosts: z.array(z.string()).optional(),
    })
    .strict(),
]);

/** A root's `job/spec.json`. */
export const rootSpec = z
  .object({
    credential,
    /** Resource types a plan here may never delete or replace: the entrypoint refuses it. */
    protect: z.array(z.string().min(1)).default([]),
    /** The burst node pools, by address with no instance key (AFK-1961). */
    burst: z.array(z.string().min(1)).default([]),
    /**
     * The node pools of the job's own cluster an apply may run on, in order,
     * each with the taint key it tolerates there (AFK-1810) and the node label
     * naming its pool, AKS's by default (EKS's is eks.amazonaws.com/nodegroup,
     * AFK-2998). The adapter puts apply-saved on the first its saved plan
     * neither rolls nor makes, so an executor never runs on what it is
     * changing. None: the scheduler's pick.
     */
    place: z.array(z.object({ pool: z.string().min(1), taint: z.string().min(1).optional(), label: z.string().min(1).optional() }).strict()).default([]),
    /**
     * A root that is up only for a proof (AFK-2146): the entrypoint lets a
     * plan delete everything it manages, which it otherwise refuses. A type
     * in `protect` is still never deleted.
     */
    disposable: z.boolean().default(false),
  })
  .strict();

export type RootSpec = z.infer<typeof rootSpec>;

/** The spec as the root's commit holds it, or why it can't be read. */
export function parseRootSpec(text: string, where: string): RootSpec {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new Error(`${where} isn't JSON: ${(e as Error).message}`);
  }
  const parsed = rootSpec.safeParse(json);
  if (!parsed.success) throw new Error(`${where} doesn't read as a root's job spec: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}`);
  return parsed.data;
}

/**
 * The check of a saved plan against a pinned list of changes (AFK-7276) as
 * this build ships it: deploy/terraform/job/expected-changes.sh, which both
 * entrypoint.sh and throwaway.sh run, packed beside each.
 */
export function expectedChangesCheck(): string {
  return readFileSync(path.join(/*turbopackIgnore: true*/ process.cwd(), "deploy/terraform/job/expected-changes.sh"), "utf8");
}

/** The entrypoint and the check beside it as this build ships them, and a short hash of both, which names the ConfigMap they are packed into. */
export function executorEntrypoint(): { script: string; check: string; hash: string } {
  const script = readFileSync(path.join(/*turbopackIgnore: true*/ process.cwd(), "deploy/terraform/job/entrypoint.sh"), "utf8");
  const check = expectedChangesCheck();
  return { script, check, hash: createHash("sha256").update(script).update("\0").update(check).digest("hex").slice(0, 8) };
}

/** What expected-changes.sh printed of a plan held to its pinned list. */
export type ExpectedReading = { file: string; lines: number; changes: number; match: boolean; extra?: string[]; missing?: string[] };

/** The `AFK-EXPECTED:` line of a Job's log, or null where it printed none. */
export function expectedReading(log: string): ExpectedReading | null {
  const line = log.split("\n").find((l) => l.startsWith("AFK-EXPECTED: "));
  if (!line) return null;
  try {
    return JSON.parse(line.slice("AFK-EXPECTED: ".length)) as ExpectedReading;
  } catch {
    return null;
  }
}

/** A mismatch in words: which lines the plan has that the file lacks, and which the file lists that the plan lacks. */
export function mismatchLines(r: ExpectedReading): string[] {
  return [...(r.extra ?? []).map((l) => `+ ${l} (in the plan, not in ${r.file})`), ...(r.missing ?? []).map((l) => `- ${l} (in ${r.file}, not in the plan)`)];
}

/** How long a finished save Job stays: a week, as long as an evaluation's plan waits for its delivery. */
export const SAVE_JOB_TTL_S = 604800;

export interface ExecutorRun {
  job: string;
  namespace: string;
  target: string;
  mode: "plan" | "save" | "apply-saved";
  /** The root's directory in its repo, and where it is unpacked under /work. */
  root: string;
  commit: string;
  tree: string;
  /** The ConfigMap holding the root, afk's modules where it has a source, and the entrypoint. */
  src: string;
  /** The saved plan's Secret: written by save, mounted by apply-saved. */
  plan: string;
  /** The source repo's commit packed beside the root, or "none". */
  source: string;
  /** The `place` entry the evaluation chose for an apply, where the root names any. */
  place?: { pool: string; taint?: string; label?: string };
  /** The delivery whose apply this is, which finds it again after a restart (AFK-2553). */
  delivery?: string;
  /** The target's pinned list of changes, a file in the root (AFK-7276): save and apply-saved hold the plan to it. */
  expected?: string;
}

/** One Job of a root, in a mode, as its spec's credential kind needs it. */
export function executorJob(run: ExecutorRun, spec: RootSpec): Record<string, unknown> {
  const c = spec.credential;
  if (c.kind === "device-code") throw new Error(`${run.root} signs in by device code, in a click op's run alone: no Job of the executor's runs it`);
  const env = [
    { name: "MODE", value: run.mode },
    { name: "AFK_ROOT", value: run.root },
    { name: "AFK_TARGET", value: run.target },
    { name: "AFK_COMMIT", value: run.commit },
    { name: "AFK_TREE", value: run.tree },
    { name: "AFK_SOURCE", value: run.source },
    { name: "AFK_PLAN_SECRET", value: run.plan },
    ...(run.expected ? [{ name: "AFK_EXPECTED", value: run.expected }] : []),
    // Terraform's own files on /work too, since the image's home is root's (AFK-2703).
    { name: "HOME", value: "/work/.home" },
    { name: "TF_PLUGIN_CACHE_DIR", value: "/work/.plugin-cache" },
  ];
  // The unpacked root, its providers and the entrypoint's scratch on emptyDirs, never the container's writable
  // layer: the kubelet frees an emptyDir as the pod ends, a dead container's layer only once the pod is gone (AFK-6669).
  const mounts: Record<string, unknown>[] = [
    { name: "src", mountPath: "/src", readOnly: true },
    { name: "plan", mountPath: "/plan", readOnly: true },
    { name: "work", mountPath: "/work" },
    { name: "tmp", mountPath: "/tmp" },
  ];
  const volumes: Record<string, unknown>[] = [
    { name: "src", configMap: { name: run.src } },
    // Only apply-saved reads it; elsewhere it doesn't exist yet, so it's optional.
    { name: "plan", secret: { secretName: run.plan, optional: true } },
    { name: "work", emptyDir: {} },
    { name: "tmp", emptyDir: {} },
  ];
  if (c.kind === "gcp-external-account") {
    // The cluster's token for this service account, for Google's STS alone; the kubelet renews it.
    mounts.push({ name: "gcp-token", mountPath: GCP_TOKEN_DIR, readOnly: true });
    volumes.push({ name: "gcp-token", projected: { sources: [{ serviceAccountToken: { path: "token", audience: c.audience, expirationSeconds: 3600 } }] } });
  }
  if (c.kind === "aws-web-identity") {
    // The cluster's token for this service account, for AWS's STS alone, under the audience the role's trust requires.
    mounts.push({ name: "aws-token", mountPath: AWS_TOKEN_DIR, readOnly: true });
    volumes.push({ name: "aws-token", projected: { sources: [{ serviceAccountToken: { path: "token", audience: "sts.amazonaws.com", expirationSeconds: 3600 } }] } });
  }
  const azure = c.kind === "azure-workload-identity";
  const applying = run.mode === "apply-saved";
  return jobManifest({
    name: run.job,
    namespace: run.namespace,
    labels: { "afk.dev/commit": run.commit, "afk.dev/mode": run.mode, ...(run.delivery ? { "afk.dev/delivery": run.delivery } : {}) },
    deadlineS: JOB_DEADLINE_S[run.mode],
    // A save Job is the only index of its plan's Secret, which deleteSavedPlans finds by it (AFK-1938), and a plan
    // may wait days for its delivery: it keeps a week, and pins only the image, its writable layer being empty.
    ...(run.mode === "save" ? { ttlS: SAVE_JOB_TTL_S } : {}),
    ...(azure || applying
      ? {
          podMetadata: {
            ...(azure ? { labels: { "azure.workload.identity/use": "true" } } : {}),
            // Nor may the autoscaler's scale-down take its node from under an apply (AFK-1810).
            ...(applying ? { annotations: { "cluster-autoscaler.kubernetes.io/safe-to-evict": "false" } } : {}),
          },
        }
      : {}),
    pod: {
      serviceAccountName: "terraform",
      // On a pool its plan doesn't roll (AFK-1810): a drain would evict it mid-apply and leave the state's lease held.
      ...(run.place
        ? {
            nodeSelector: { [run.place.label ?? POOL_LABEL]: run.place.pool },
            ...(run.place.taint ? { tolerations: [{ key: run.place.taint, operator: "Exists", effect: "NoSchedule" }] } : {}),
          }
        : {}),
      // The cluster's own API, as this service account: in save mode the
      // plan's Secret, and whatever else the namespace's Role lets it touch
      // (a hub root's sign-in client secret, its state).
      automountServiceAccountToken: true,
      // Pod Security's restricted profile (AFK-2703): a uid of its own, never root, under the runtime's seccomp
      // profile. fsGroup lets that uid read a projected token and write each emptyDir.
      securityContext: { runAsUser: EXECUTOR_UID, runAsGroup: EXECUTOR_UID, fsGroup: EXECUTOR_UID, runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } },
      volumes,
    },
    container: {
      name: "terraform",
      image: TERRAFORM_IMAGE,
      command: ["/bin/sh", "-c", 'mkdir -p /work && for t in /src/*.tgz; do tar -xzf "$t" -C /work; done && exec sh /src/entrypoint.sh'],
      env,
      ...(c.kind === "env-secret" ? { envFrom: [{ secretRef: { name: c.secret } }] } : {}),
      volumeMounts: mounts,
      // Nothing written outside /work and /tmp: jq and curl too go under /work (entrypoint.sh).
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
    },
  });
}
