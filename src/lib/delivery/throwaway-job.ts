import { createHash, generateKeyPairSync, privateDecrypt, randomBytes, constants as cryptoConstants, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { JOB_RESOURCES, jobManifest } from "./delivery-job";
import type { ListedProvider } from "./throwaway-checks";

/**
 * terraform-throwaway's Job (AFK-3162): one run of afk's throwaway executor
 * (deploy/terraform/job/throwaway.sh, this build's copy) in the sandbox
 * runner's namespace, as its service account, so the pod is the sandbox
 * runner in the cloud. The Security standard's *Throwaway clouds* shapes it:
 *
 * - **Its image** is azure-cli's, pinned by digest, for curl, jq and python3.
 *   Terraform itself comes from the sandbox's mirror, checked against afk's
 *   list (deploy/terraform/throwaway/providers.json), as every provider does.
 * - **Its egress** is the namespace's NetworkPolicy's: the sandbox's proxy
 *   (`HTTPS_PROXY`), which passes Azure's management and sign-in endpoints
 *   and the state account, and the mirror. No cluster DNS: both are named by
 *   fixed IP.
 * - **Its credential** is the workload identity webhook's projected token,
 *   which lives an hour (`azure.workload.identity/service-account-token-expiration`),
 *   and no Kubernetes token: the pod reaches nothing in the cluster. Only the
 *   `auth` sidecar holds it (`skip-containers`), and serves the runner's
 *   sign-in on loopback (deploy/terraform/job/token-server.py). The run's
 *   container, where Terraform runs branch code, runs as uid 1000 with no
 *   token, file or variable of the runner's, so `file()` reads no credential.
 * - **Its kubeconfigs** come back sealed to a key afk makes for the one call
 *   ({@link sealKey}), so the Job's log never holds a token.
 */

/** azure-cli, by digest, the one image every throwaway run uses: 2.93.0 on azurelinux4.0, which has no openssl or gzip (AFK-9469), for curl, jq, python3 and bash. */
export const THROWAWAY_IMAGE = "mcr.microsoft.com/azure-cli:2.93.0-azurelinux4.0@sha256:cfbaa870e82545a693ad7ad5fad0c746607a61609541ef896fc229333d02fa98";

/** How long the runner's projected token lives, at most: the Security standard's hour. */
export const TOKEN_LIFE_S = 3600;

/**
 * How long a run may take: an AKS cluster and its pools is tens of minutes;
 * a delete waits on Azure's. Of the runs that finished well, an apply took
 * 6.7 minutes at the median, 9.4 at the 95th percentile and 77 at the
 * longest (68), a destroy 8.9 at the longest (135), a plan 2.8 (6), a
 * sweep that only lists 4.8 (3,524) and one that deletes too 9.4 (12;
 * tool_calls of terraform-throwaway, 29 Oct to 23 Nov 2026), so each
 * deadline is about twice its longest or more.
 */
export const THROWAWAY_DEADLINE_S = { plan: 3600, apply: 3 * 3600, destroy: 3600, list: 600, delete: 3 * 3600 } as const;

export type ThrowawayMode = keyof typeof THROWAWAY_DEADLINE_S;

/**
 * The runs that carry a packed tree, and so branch Terraform: only these take
 * the Terraform pool (AFK-5286). The rest (the sweep's list and delete, a
 * Do's destroy) are afk's own ARM calls, run on the system pool, where no
 * session runs either, so the sweep's clock never holds the Terraform pool's
 * node up.
 */
export const TREE_MODES: readonly ThrowawayMode[] = ["plan", "apply"];

/** Where a kind of run's pod goes: the nodes it selects, and the taints it tolerates there. */
export interface RunPlacement {
  nodeSelector: Record<string, string>;
  tolerations?: { key: string; operator: "Exists" | "Equal"; value?: string; effect?: string }[];
}

/**
 * Where each kind of run goes where the hub's values name nothing: AKS's
 * pools. A tree's run: the Terraform pool, where no session runs, arm64 as
 * the pool is. Any other: the system pool, small, since an Install's surge
 * pod needs room beside it there (AFK-5286).
 */
export const DEFAULT_PLACEMENT: { tree: RunPlacement; calls: RunPlacement } = {
  tree: {
    nodeSelector: { "kubernetes.io/arch": "arm64", "kubernetes.azure.com/agentpool": "terraform" },
    tolerations: [{ key: "afk.dev-squad.com/terraform", operator: "Exists", effect: "NoSchedule" }],
  },
  calls: { nodeSelector: { "kubernetes.io/arch": "arm64", "kubernetes.azure.com/mode": "system" } },
};

const runPlacement = z
  .object({
    nodeSelector: z.record(z.string().min(1), z.string()),
    tolerations: z
      .array(z.object({ key: z.string().min(1), operator: z.enum(["Exists", "Equal"]), value: z.string().optional(), effect: z.string().optional() }).strict())
      .optional(),
  })
  .strict();

/**
 * Where this hub puts each kind of run (AFK-13695): the hub's
 * `throwaway.placement`, as AFK_THROWAWAY_PLACEMENT, each kind it names in
 * place of {@link DEFAULT_PLACEMENT}'s, so one node with no pools of AKS's
 * runs them. Throws, saying why, where the value doesn't parse.
 */
export function throwawayPlacement(raw = process.env.AFK_THROWAWAY_PLACEMENT): { tree: RunPlacement; calls: RunPlacement } {
  if (!raw) return DEFAULT_PLACEMENT;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error("AFK_THROWAWAY_PLACEMENT isn't JSON");
  }
  const parsed = z.object({ tree: runPlacement.optional(), calls: runPlacement.optional() }).strict().safeParse(json);
  if (!parsed.success) throw new Error(`AFK_THROWAWAY_PLACEMENT isn't { tree?, calls? }, each { nodeSelector, tolerations? }: ${parsed.error.issues[0]?.message}`);
  return { tree: parsed.data.tree ?? DEFAULT_PLACEMENT.tree, calls: parsed.data.calls ?? DEFAULT_PLACEMENT.calls };
}

/**
 * Where a run's pod goes, by {@link throwawayPlacement}: a tree's run where
 * `tree` says, at {@link TREE_RUN_RESOURCES}; any other where `calls` says, at
 * {@link ARM_CALL_RESOURCES}.
 */
function placement(mode: ThrowawayMode): { pod: Record<string, unknown>; resources: typeof JOB_RESOURCES } {
  const places = throwawayPlacement();
  const tree = TREE_MODES.includes(mode);
  const { nodeSelector, tolerations } = tree ? places.tree : places.calls;
  return {
    pod: { nodeSelector, ...(tolerations?.length ? { tolerations } : {}) },
    resources: tree ? TREE_RUN_RESOURCES : ARM_CALL_RESOURCES,
  };
}

/**
 * A run that carries a tree (a plan or apply of a throwaway root, on Azure):
 * what the scheduler holds for it on the Terraform pool's one node, beside a
 * copy's Jobs, and the most it may take of that node's memory. Its
 * `memory.peak` reads its providers' page cache too (564m to 587m), so it is
 * sized from the held peak (`START_HELD`): the tree runs on Dev Squad's hub
 * from 2 to 9 Dec 2026 held at most 237m, and a plan of hub-infra, the
 * largest root a throwaway may take, 263m on 9 Dec (AFK-9922). The request
 * is the larger with a fifth to spare (316m), rounded up to 64Mi; the limit
 * twice that.
 */
export const TREE_RUN_RESOURCES = { requests: { cpu: "100m", memory: "320Mi" }, limits: { memory: "640Mi" } };

/**
 * A run that carries no tree (a Do's destroy, the sweep's list and delete),
 * afk's own ARM calls: what the scheduler holds for it on the system pool,
 * and the most it may take of that node's memory. The 419 destroys on Dev
 * Squad's hub from 24 Nov to 2 Dec 2026 peaked at 6m to 10m by
 * `memory.peak`, page cache included (AFK-9922); the list and delete run the
 * same executor and calls, and said no peak that week, since the sweep kept
 * only a delete's line and deleted nothing. The request is the largest with
 * a fifth to spare (12m), rounded up; the limit twice that.
 */
export const ARM_CALL_RESOURCES = { requests: { cpu: "20m", memory: "32Mi" }, limits: { memory: "64Mi" } };

/**
 * A copy's install, guard and move Jobs: what the scheduler holds for each on
 * the Terraform pool, and the most it may take of that node's memory. The 431
 * phases recorded as `afk:copy_phase` on Dev Squad's hub from 25 Nov to
 * 2 Dec 2026 peaked by `memory.peak`, page cache included, at most at 161m
 * (install-base; install-rest 148m, guard 117m, a move 64m) (AFK-9922). The
 * request is the largest with a fifth to spare (193m), rounded up; the
 * limit twice that, room for a hub's charts that grow before a kill fails
 * the phase in words naming the limit (AFK-8998).
 */
export const COPY_JOB_RESOURCES = { requests: { cpu: "200m", memory: "256Mi" }, limits: { memory: "512Mi" } };

/** afk's provider list as this build ships it. */
export function listedProviders(): ListedProvider[] {
  return JSON.parse(readFileSync(path.join(/*turbopackIgnore: true*/ process.cwd(), "deploy/terraform/throwaway/providers.json"), "utf8")) as ListedProvider[];
}

/** The executor as this build ships it, with the pinned list's check it runs (AFK-7276), and a short hash of them. */
export function throwawayEntrypoint(): { script: string; tokenServer: string; check: string; hash: string } {
  const script = readFileSync(path.join(/*turbopackIgnore: true*/ process.cwd(), "deploy/terraform/job/throwaway.sh"), "utf8");
  const tokenServer = readFileSync(path.join(/*turbopackIgnore: true*/ process.cwd(), "deploy/terraform/job/token-server.py"), "utf8");
  // The delivery executor packs the same file (terraform-executor.ts), so both hold a plan to a pinned list alike.
  const check = readFileSync(path.join(/*turbopackIgnore: true*/ process.cwd(), "deploy/terraform/job/expected-changes.sh"), "utf8");
  return { script, tokenServer, check, hash: createHash("sha256").update(script).update("\0").update(tokenServer).update("\0").update(check).digest("hex").slice(0, 8) };
}

/** Where the `auth` sidecar serves the runner's sign-in, on the pod's loopback. */
export const TOKEN_PORT = 50342;

/** The uid the run's container runs as: never root, so nothing of the sidecar's is readable from it. */
export const RUN_UID = 1000;

/** The uid the `auth` sidecar runs as (AFK-2703): never root either, and not the run's, so its token stays its own. */
export const AUTH_UID = 1001;

export interface ThrowawayRun {
  job: string;
  namespace: string;
  serviceAccount: string;
  mode: ThrowawayMode;
  /** The ConfigMap holding the executor, and for plan and apply the packed root. */
  src: string;
  subscription: string;
  group?: string;
  ref?: string;
  /** When the group must be gone, ISO. */
  expires?: string;
  location?: string;
  root?: string;
  commit?: string;
  stateAccount: string;
  stateContainer: string;
  ceiling?: number;
  currency?: string;
  /** host:port of the sandbox's proxy, and the mirror's base URL. */
  proxy: string;
  mirror: string;
  /** What the executor fetches from the mirror, from afk's list. */
  providers?: ListedProvider[];
  /** var.throwaway as the root reads it. */
  vars?: Record<string, unknown>;
  /** The sandbox network's slots, by name (AFK-4510): the executor gives a new throwaway a free one. */
  slots?: Record<string, { nodes: string; api: string }>;
  /** The public half of the call's seal key, for apply's kubeconfigs. */
  pubkey?: string;
  /** delete: the groups to delete. */
  deletes?: string[];
  /** A full copy's apply (AFK-3161): the copy's admin credential minted beside the Do's, and its afk-no-metadata a deny alone. */
  admin?: boolean;
  /** plan and apply: the root's pinned list of changes, a file in it, that a plan changing anything must match (AFK-7276). */
  expected?: string;
}

/** Unpack each .tgz given after the target directory (an unmatched glob, where a run packs none, is skipped), by Python's tarfile with its "data" filter: no device, absolute path or path outside the target. Links never reach it: the checks refuse a tree holding one by its git mode. */
export const UNPACK = "import os, sys, tarfile\nfor p in sys.argv[2:]:\n  if os.path.exists(p):\n    tarfile.open(p).extractall(sys.argv[1], filter=\"data\")";

/** One run's Job. */
function proxyEnv(run: Pick<ThrowawayRun, "proxy" | "mirror">): [string, string][] {
  const direct = `${new URL(run.mirror).hostname},127.0.0.1,localhost`;
  return [
    ["HTTPS_PROXY", `http://${run.proxy}`],
    ["https_proxy", `http://${run.proxy}`],
    ["NO_PROXY", direct],
    ["no_proxy", direct],
  ];
}

export function throwawayJob(run: ThrowawayRun): Record<string, unknown> {
  // Shared by the two containers for the App Service form of sign-in; no credential by itself.
  const identityHeader = randomBytes(16).toString("hex");
  const env: { name: string; value: string }[] = [
    ["MODE", run.mode],
    ["AFK_SUBSCRIPTION", run.subscription],
    ["AFK_GROUP", run.group],
    ["AFK_REF", run.ref],
    ["AFK_EXPIRES", run.expires],
    ["AFK_LOCATION", run.location],
    ["AFK_ROOT", run.root],
    ["AFK_COMMIT", run.commit],
    ["AFK_STATE_ACCOUNT", run.stateAccount],
    ["AFK_STATE_CONTAINER", run.stateContainer],
    ["AFK_CEILING", run.ceiling === undefined ? undefined : String(run.ceiling)],
    ["AFK_CURRENCY", run.currency],
    ["AFK_MIRROR", run.mirror],
    // Both arches' builds: the executor takes its own node's (AFK-13695).
    ["AFK_PROVIDERS", run.providers ? JSON.stringify(run.providers.map(({ source, arch, filename, sha256 }) => ({ source, arch, filename, sha256 }))) : undefined],
    ["AFK_VARS", run.vars ? JSON.stringify(run.vars) : undefined],
    ["AFK_SLOTS", run.slots && Object.keys(run.slots).length ? JSON.stringify(run.slots) : undefined],
    ["AFK_PUBKEY", run.pubkey],
    ["AFK_DELETE", run.deletes?.join(" ")],
    ["AFK_ADMIN", run.admin ? "1" : undefined],
    ["AFK_EXPECTED", run.expected],
    // Every call out goes through the sandbox's proxy; the mirror, by IP, and the sidecar, on loopback, are reached direct.
    ...proxyEnv(run),
    // Sign-in is the sidecar's: Azure's managed identity endpoint, in both forms its SDKs ask in.
    ["AFK_TOKEN_URL", `http://127.0.0.1:${TOKEN_PORT}/metadata/identity/oauth2/token`],
    ["IDENTITY_ENDPOINT", `http://127.0.0.1:${TOKEN_PORT}/metadata/identity/oauth2/token`],
    ["IDENTITY_HEADER", identityHeader],
    ["HOME", "/tmp/home"],
  ]
    .filter((e): e is [string, string] => typeof e[1] === "string")
    .map(([name, value]) => ({ name, value }));
  const place = placement(run.mode);
  const manifest = jobManifest({
    name: run.job,
    namespace: run.namespace,
    labels: { "afk.dev/throwaway": run.mode, ...(run.group ? { "afk.dev/group": run.group } : {}) },
    deadlineS: THROWAWAY_DEADLINE_S[run.mode],
    podMetadata: {
      labels: { "azure.workload.identity/use": "true", "afk.dev/throwaway": run.mode },
      annotations: {
        "azure.workload.identity/service-account-token-expiration": String(TOKEN_LIFE_S),
        // The webhook projects the runner's token into the `auth` sidecar alone: never where branch code runs.
        "azure.workload.identity/skip-containers": "throwaway",
      },
    },
    pod: {
      serviceAccountName: run.serviceAccount,
      // Nothing in the cluster: the pod's only credential is the runner's, and only the sidecar holds it.
      automountServiceAccountToken: false,
      // Pod Security's restricted profile, so the sandbox's job namespace can enforce it (AFK-2703).
      securityContext: { runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } },
      ...place.pod,
      volumes: [
        { name: "src", configMap: { name: run.src } },
        { name: "tmp", emptyDir: {} },
      ],
    },
    container: {
      name: "throwaway",
      image: THROWAWAY_IMAGE,
      // The image has no tar: python3 unpacks each tree, its "data" filter refusing devices and paths that climb out.
      command: ["/bin/bash", "-c", `mkdir -p /tmp/work /tmp/home && python3 -I -c '${UNPACK}' /tmp/work /src/*.tgz && AFK_WORK=/tmp/work exec bash /src/throwaway.sh`],
      env,
      // Branch code runs here, as a uid with nothing of the runner's to read.
      securityContext: { runAsUser: RUN_UID, runAsGroup: RUN_UID, runAsNonRoot: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
      volumeMounts: [
        { name: "src", mountPath: "/src", readOnly: true },
        { name: "tmp", mountPath: "/tmp" },
      ],
    },
    resources: place.resources,
  }) as { spec: { template: { spec: Record<string, unknown> } } };
  // The `auth` sidecar, a native one so it ends with the run: the webhook gives it the runner's token, and it serves
  // the sign-in on loopback (deploy/terraform/job/token-server.py).
  manifest.spec.template.spec.initContainers = [
    {
      name: "auth",
      image: THROWAWAY_IMAGE,
      restartPolicy: "Always",
      command: ["python3", "-I", "/src/token-server.py"],
      env: [
        ...proxyEnv(run).map(([name, value]) => ({ name, value })),
        { name: "AFK_TOKEN_PORT", value: String(TOKEN_PORT) },
        { name: "IDENTITY_HEADER", value: identityHeader },
      ],
      // Probed from inside the pod: the server listens on its loopback alone, which a tcpSocket probe, dialled
      // by the kubelet from the node, never reaches.
      startupProbe: { exec: { command: ["python3", "-I", "-c", `import socket; socket.create_connection(("127.0.0.1", ${TOKEN_PORT}), 1)`] }, periodSeconds: 1, failureThreshold: 30 },
      // token-server.py peaked at 22 MiB resident answering 50 requests (python 3.13, 24 Nov 2026, AFK-8998): the
      // request is about three times that and the limit six, room for a token cache a few resources wide.
      resources: { requests: { cpu: "20m", memory: "64Mi" }, limits: { memory: "128Mi" } },
      securityContext: { runAsUser: AUTH_UID, runAsGroup: AUTH_UID, runAsNonRoot: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
      volumeMounts: [{ name: "src", mountPath: "/src", readOnly: true }],
    },
  ];
  return manifest;
}

/** A key pair made for one call: the executor seals each kubeconfig's token to its public half. */
export function sealKey(): { publicPem: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
  return { publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(), privateKey };
}

/** What the executor's `seal` sealed to our key: a block of RSA-OAEP, SHA-256 for hash and MGF1, for each piece of the token, in order (AFK-9469). */
export function unseal(privateKey: KeyObject, sealed64: string): string {
  const block = (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) / 8;
  const data = Buffer.from(sealed64, "base64");
  if (!block || data.length === 0 || data.length % block) throw new Error("the sealed token isn't whole blocks of the seal key");
  const pieces: Buffer[] = [];
  for (let i = 0; i < data.length; i += block) pieces.push(privateDecrypt({ key: privateKey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, data.subarray(i, i + block)));
  return Buffer.concat(pieces).toString("utf8").trim();
}

/** What a gateway-routed kubeconfig holds as its bearer: no credential, since the gateway overwrites the header. */
export const GATEWAY_PUTS_IT_IN = "put-in-by-the-gateway";

/**
 * A kubeconfig for one throwaway cluster, under a context named for it: its
 * server, with its CA and the Do's token where the Do talks to the cluster
 * itself (on afk's own machine), or, through a cell's gateway (AFK-3162),
 * the gateway's CA by file and no token, since the gateway puts it in.
 */
export function kubeconfigFor(o: { context: string; server: string } & ({ ca: string; token: string } | { caFile: string })): string {
  return [
    "apiVersion: v1",
    "kind: Config",
    "clusters:",
    `  - name: ${o.context}`,
    "    cluster:",
    `      server: ${o.server}`,
    "token" in o ? `      certificate-authority-data: ${o.ca}` : `      certificate-authority: ${o.caFile}`,
    "users:",
    `  - name: ${o.context}`,
    // Through a gateway, a placeholder: kubectl asks for a username where a user holds nothing, and the gateway overwrites it.
    ["    user:", `      token: ${"token" in o ? o.token : GATEWAY_PUTS_IT_IN}`].join("\n"),
    "contexts:",
    `  - name: ${o.context}`,
    "    context:",
    `      cluster: ${o.context}`,
    `      user: ${o.context}`,
    "      namespace: proof",
    `current-context: ${o.context}`,
    "",
  ].join("\n");
}

/** One `AFK-<KIND>: ` line's value from a run's log, or every one where `all`. */
export function logLines(log: string, kind: string): string[] {
  const head = `AFK-${kind}: `;
  return log.split("\n").filter((l) => l.startsWith(head)).map((l) => l.slice(head.length));
}

/** A resource group as the sweep reads it. */
export interface SandboxGroup {
  name: string;
  managedBy?: string | null;
  tags: Record<string, string>;
  state?: string;
}

/** Groups Azure makes in a subscription for itself, which the sweep leaves. */
const AZURES_OWN = [/^NetworkWatcherRG$/, /^DefaultResourceGroup-[A-Za-z]+$/, /^cloud-shell-storage-[a-z]+$/, /^AzureBackupRG_/];

/**
 * What the sweep does with each group in the sandbox (AFK-3162): keeps
 * those it must (`keep`, the bootstrap's, and Azure's own), a node group AKS
 * still manages, and a throwaway that is tagged, unexpired and on an open
 * todo; deletes everything else, with why. A todo that can't be read keeps
 * its group: the next sweep reads it again.
 */
export function sweepVerdicts(
  groups: SandboxGroup[],
  o: { now: number; prefix: string; keep: string[]; todo: (ref: string) => "open" | "closed" | "missing" | "unknown" },
): { name: string; delete: boolean; why: string }[] {
  return groups
    .filter((g) => g.state !== "Deleting")
    .map((g) => {
      if (o.keep.includes(g.name)) return { name: g.name, delete: false, why: "the bootstrap's" };
      if (AZURES_OWN.some((r) => r.test(g.name))) return { name: g.name, delete: false, why: "Azure's own" };
      if (/^MC_/i.test(g.name)) {
        return g.managedBy ? { name: g.name, delete: false, why: "a live cluster's node group, which goes with it" } : { name: g.name, delete: true, why: "a node group no cluster manages" };
      }
      if (!g.name.startsWith(o.prefix)) return { name: g.name, delete: true, why: `not a throwaway's group (${o.prefix}<ref>-<suffix>)` };
      const ref = g.tags["afk-todo"];
      const expires = Date.parse(g.tags["afk-expires"] ?? "");
      if (!ref || Number.isNaN(expires)) return { name: g.name, delete: true, why: "it carries no todo or expiry tag" };
      if (expires <= o.now) return { name: g.name, delete: true, why: `it expired at ${new Date(expires).toISOString()}` };
      const state = o.todo(ref);
      if (state === "closed") return { name: g.name, delete: true, why: `${ref} has closed` };
      if (state === "missing") return { name: g.name, delete: true, why: `${ref} is no todo` };
      return { name: g.name, delete: false, why: state === "unknown" ? `${ref} couldn't be read, so it stays until the next sweep` : `${ref} is open, until ${new Date(expires).toISOString()}` };
    });
}

/**
 * A full copy's install Job (AFK-3161, the Security standard's *Full
 * copies*): afk's own install at the holder's commit, run against the
 * copy's cluster from afk's executor in the sandbox runner's namespace,
 * never as the sandbox runner and never in afk's server.
 *
 * - **Its credential** is that copy's admin kubeconfig alone, a Secret afk
 *   makes for the one run and deletes after it, read once into a mode-600
 *   file. No Kubernetes token of the hub's cluster (the default account,
 *   unmounted), no workload identity, and nothing of the runner's.
 * - **Its way out** is the copy's API server on 443, by IP, through
 *   {@link copyInstallEgress}: the namespace's own policy lets its pods reach
 *   only the sandbox's proxy and mirror, which pass nothing an install
 *   needs. Charts and manifests come packed beside the tree, each as a file
 *   under /src/<ConfigMap>/, so it fetches nothing; only `tree.tgz` is
 *   unpacked.
 * - **Its image** is {@link COPY_TOOLS_IMAGE}, for kubectl, helm, bash,
 *   curl and python3; the code it runs is the holder's commit's, as uid
 *   1000. The copy's CA comes made, in the run's Secret, since the image
 *   has no openssl.
 */
export interface CopyInstall {
  job: string;
  namespace: string;
  group: string;
  phase: "base" | "rest";
  image: string;
  /** The ConfigMaps holding the tree and its sources, each mounted under /src/<name>. */
  sources: string[];
  /** The Secret holding the copy's kubeconfig. */
  secret: string;
  /** What the install script reads: the copy's images, its API host. */
  env: Record<string, string>;
  /** The script under deploy/copy it runs: install.sh for afk's charts, kind.sh for a kind copy's pod (AFK-6948). */
  installer?: "install.sh" | "kind.sh";
}

/**
 * The tools a full copy's install Jobs run (AFK-3161): alpine/k8s, built
 * with kubectl and helm at {@link COPY_TOOLS}, the versions
 * images/hub/Dockerfile pins, so a copy installs with production's tools.
 * From Docker Hub, as the Terraform executor's own image on the same pool: the hub's own
 * image sits in its Zot, which admits the door's pods alone, so no other
 * node's kubelet can pull it.
 */
export const COPY_TOOLS_IMAGE = "alpine/k8s:1.37.2@sha256:7a82aeefea3d554a43a8676b137f2b88bae6c1fe11c13862b191b3a086cc28c0";

/** The versions {@link COPY_TOOLS_IMAGE} carries, as its build arguments name them. */
export const COPY_TOOLS = { kubectl: "v1.37.2", helm: "v4.3.1" };

/** The label a full copy's install pods carry, which its egress policy selects by. */
export const COPY_INSTALL_LABEL = "afk.dev/copy-install";

/**
 * How long one phase of a copy's install may take: a cell's first install
 * waits on its nodes and images. A phase runs the install script a delivery
 * of the same part runs, and the longest of those delivered took 21.8
 * minutes, a hub's (deliveries, confirmed to finished, 14 Oct to
 * 23 Nov 2026), which waited on no new cluster's nodes.
 */
export const COPY_INSTALL_DEADLINE_S = 3600;

/** A copy's own kubeconfig: in the install Job its server by IP, so the Job needs no DNS, with the name the cluster's certificate carries. */
export function copyKubeconfig(o: { context: string; server: string; tlsServerName?: string; ca: string; token: string }): string {
  return [
    "apiVersion: v1",
    "kind: Config",
    "clusters:",
    `  - name: ${o.context}`,
    "    cluster:",
    `      server: ${o.server}`,
    ...(o.tlsServerName ? [`      tls-server-name: ${o.tlsServerName}`] : []),
    `      certificate-authority-data: ${o.ca}`,
    "users:",
    `  - name: ${o.context}`,
    "    user:",
    `      token: ${o.token}`,
    "contexts:",
    `  - name: ${o.context}`,
    "    context:",
    `      cluster: ${o.context}`,
    `      user: ${o.context}`,
    `current-context: ${o.context}`,
    "",
  ].join("\n");
}

export function copyInstallJob(run: CopyInstall): Record<string, unknown> {
  const { installer = "install.sh", ...rest } = run;
  return copyJob({
    ...rest,
    script: `python3 -I -c '${UNPACK}' /tmp/work ${run.sources.map((n) => `/src/${n}/tree.tgz`).join(" ")} && cd /tmp/work && exec bash deploy/copy/${installer}`,
  });
}

/**
 * afk-no-metadata in a full copy's cluster, as {@link COPY_NO_METADATA} sets
 * it, read after the copy's install and applied again: deny-only, so the
 * fences the copy installs keep their meaning.
 */
export const COPY_NO_METADATA = `apiVersion: cilium.io/v2
kind: CiliumClusterwideNetworkPolicy
metadata: { name: afk-no-metadata }
spec:
  endpointSelector:
    matchExpressions:
      - { key: io.kubernetes.pod.namespace, operator: NotIn, values: [kube-system] }
  enableDefaultDeny: { egress: false, ingress: false }
  egressDeny:
    - toCIDR: [169.254.169.254/32]`;

/** What the guard prints: whether the install left the block, then that it stands again. */
export const COPY_GUARD_SCRIPT = [
  "deny() { kubectl get ciliumclusterwidenetworkpolicy afk-no-metadata -o jsonpath='{.spec.egressDeny[*].toCIDR[*]}' 2>/dev/null; }",
  'if [ "$(deny)" = 169.254.169.254/32 ]; then echo AFK-METADATA-HELD=yes; else echo AFK-METADATA-HELD=no; fi',
  `printf '%s\\n' "$AFK_NO_METADATA" | kubectl apply -f - >/dev/null`,
  '[ "$(deny)" = 169.254.169.254/32 ] && echo AFK-METADATA-STANDS=yes',
].join("\n");

/**
 * A full copy's guard Job (AFK-3161): after the `rest` install, afk-no-metadata
 * read and applied again with the copy's own admin credential, in a pod
 * shaped as the install's (the tools image, the credential at mode 600, the
 * copy's API server alone), but running only {@link COPY_GUARD_SCRIPT}, afk's
 * own fixed command, with nothing of the holder's commit mounted. Nothing of
 * the sandbox runner's reaches the copy after its branch code holds it.
 */
export function copyGuardJob(run: { job: string; namespace: string; group: string; image: string; secret: string }): Record<string, unknown> {
  return copyJob({ ...run, phase: "guard", sources: [], env: { AFK_NO_METADATA: COPY_NO_METADATA }, script: COPY_GUARD_SCRIPT });
}

/**
 * One run of an installation's move on a full copy (AFK-10068), shaped as its
 * install's: the tools image, the copy's admin credential at mode 600 with
 * the run's files beside it under /credential, the copy's API server alone,
 * and the copy's commit's tree under /tmp/work, where `script` runs.
 */
export function copyMoveJob(run: { job: string; namespace: string; group: string; image: string; sources: string[]; secret: string; env: Record<string, string>; script: string }): Record<string, unknown> {
  return copyJob({ ...run, phase: "move", script: `python3 -I -c '${UNPACK}' /tmp/work ${run.sources.map((n) => `/src/${n}/tree.tgz`).join(" ")} && cd /tmp/work && ${run.script}` });
}

function copyJob(run: Omit<CopyInstall, "phase"> & { phase: CopyInstall["phase"] | "guard" | "move"; script: string }): Record<string, unknown> {
  const env = [
    ["AFK_COPY_PHASE", run.phase],
    ["AFK_COPY_GROUP", run.group],
    ["AFK_COPY_SOURCES", "/src"],
    ["KUBECONFIG", "/tmp/home/kubeconfig"],
    ["HOME", "/tmp/home"],
    ...Object.entries(run.env),
  ].map(([name, value]) => ({ name, value }));
  return jobManifest({
    name: run.job,
    namespace: run.namespace,
    labels: { [COPY_INSTALL_LABEL]: run.group, "afk.dev/copy-phase": run.phase },
    deadlineS: COPY_INSTALL_DEADLINE_S,
    podMetadata: { labels: { [COPY_INSTALL_LABEL]: run.group } },
    pod: {
      // The namespace's default account, unmounted: the pod holds no token of this cluster.
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      securityContext: { runAsUser: RUN_UID, runAsGroup: RUN_UID, fsGroup: RUN_UID, runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } },
      // Shaped as a tree's run is: the Terraform pool, off the hub's own node, where no session runs.
      ...placement("apply").pod,
      volumes: [
        ...run.sources.map((name) => ({ name, configMap: { name } })),
        { name: "credential", secret: { secretName: run.secret, defaultMode: 0o440 } },
        { name: "tmp", emptyDir: {} },
      ],
    },
    container: {
      name: run.phase === "guard" ? "guard" : run.phase === "move" ? "move" : "install",
      image: run.image,
      // The kubeconfig, read once into a file of the run's own at mode 600, then the run's script.
      command: ["/bin/bash", "-c", `set -e; mkdir -p /tmp/home /tmp/work && install -m 600 /credential/kubeconfig /tmp/home/kubeconfig && ${run.script}`],
      env,
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
      volumeMounts: [
        ...run.sources.map((name) => ({ name, mountPath: `/src/${name}`, readOnly: true })),
        { name: "credential", mountPath: "/credential", readOnly: true },
        { name: "tmp", mountPath: "/tmp" },
      ],
    },
    resources: COPY_JOB_RESOURCES,
  });
}

/** The one way out a copy's install pod has beside its namespace's: that copy's API server, on 443, by IP. */
export function copyInstallEgress(o: { namespace: string; group: string; ip: string }): Record<string, unknown> {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(o.ip)) throw new Error(`a copy's API server is reached by its IPv4 address, not ${o.ip}`);
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: `copy-${o.group}`, namespace: o.namespace, labels: { [COPY_INSTALL_LABEL]: o.group } },
    spec: {
      podSelector: { matchLabels: { [COPY_INSTALL_LABEL]: o.group } },
      policyTypes: ["Egress"],
      egress: [{ to: [{ ipBlock: { cidr: `${o.ip}/32` } }], ports: [{ protocol: "TCP", port: 443 }] }],
    },
  };
}

/** The Secret holding a copy's kubeconfig for one install run, and any `files` the run reads beside it under /credential. */
export function copyCredentialSecret(o: { namespace: string; group: string; name: string; kubeconfig: string; files?: Record<string, string> }): Record<string, unknown> {
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: o.name, namespace: o.namespace, labels: { [COPY_INSTALL_LABEL]: o.group } },
    type: "Opaque",
    stringData: { ...o.files, kubeconfig: o.kubeconfig },
  };
}
