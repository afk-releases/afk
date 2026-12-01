import { createHash } from "node:crypto";
import { kube } from "../cells/kube";

/**
 * A person's shell pod on a hub (AFK-1124, ADR 0083): one per person, made on
 * their first open, in a namespace of its own on the hub's own node. It holds
 * only what that person signs into there, in a memory-backed home, and ends
 * itself after an hour with no byte in or out of any of its shells
 * (`shell-agent/agent.mts`). The server then deletes it, so nothing it held
 * outlives it.
 *
 * It mounts no service-account token and listens on nothing; the chart's
 * NetworkPolicy refuses it every connection in and every one out but DNS and
 * the internet, so it can't reach the hub's server, afk-pg, OpenBao or any
 * cell. The hub's server reaches it only through the exec API.
 *
 * Everything that differs between AFKs comes from the chart, as environment:
 *   AFK_SHELL_IMAGE          the shell image, by digest on the hub's Zot; empty: no terminal
 *   AFK_SHELL_NAMESPACE      where the pods go (afk-shells)
 *   AFK_SHELL_NODE_SELECTOR  JSON: the hub's own node, never a cell's pool
 *   AFK_SHELL_IDLE_MS        how long idle ends a pod (an hour)
 *   AFK_SHELL_KUBECONFIG     the ConfigMap holding the installation's kube contexts
 *                            (AFK-4805), mounted read-only and copied into home
 *                            by the agent; empty: none
 *   AFK_SHELL_PROXY          the installation's proxy (AFK-8593), given to the pod as
 *                            HTTPS_PROXY and HTTP_PROXY; empty: none
 *   AFK_SHELL_NO_PROXY       what goes past it, as NO_PROXY
 *   AFK_SHELL_CA             the ConfigMap holding the installation's CA (AFK-8593),
 *                            mounted read-only; the agent bundles it with the
 *                            public roots in the pod's memory; empty: none
 */

const PERSON_ANNOTATION = "afk.dev/person";
const CONTAINER = "shell";
const AGENT = "/opt/afk-shell/shell-agent/agent.mts";
const HOME = "/home/afk";
const SOCK = "/run/afk-shell/agent.sock";
const KUBECONFIG_DIR = "/etc/afk-shell";
/** Where the installation's CA is mounted, and where the agent writes the public roots and it (`ensureCaBundle`). */
const CA_DIR = "/etc/afk-shell-ca";
const CA_BUNDLE = "/tmp/afk-ca-bundle.crt";
/**
 * Terraform's provider cache (AFK-4619): the one volume on the node's disk,
 * since afk-deploy's roots unpack to about 650 MB of providers, more than the
 * memory volumes hold. Public binaries Terraform checks against the lock file;
 * Terraform links them into its data directory, which stays in memory. 1Gi
 * holds the hub root's five (about 750 MB); the container's ephemeral-storage
 * limit is a little above it for logs, so the kubelet evicts one shell, never
 * the node. Together the shells' limits are capped by the afk-shells
 * ResourceQuota's limits.ephemeral-storage (shells.ephemeralStorage, 8Gi: 7
 * pods), the only count of them there is: an open past it waits for room
 * (`ensurePod`, AFK-8997), and the hub_server source reads how full the node
 * is (AFK-6436).
 */
const PROVIDER_CACHE = "/var/cache/terraform";

/**
 * Where kubectl reads contexts from in a pod with the installation's
 * (AFK-4805): the person's own file first, so kubectl writes there and a
 * context they make under the same name wins, then the agent's copy of the
 * mount in home. kubectl locks every file in the chain before it writes, so
 * the read-only mount itself is never in it (`ensureHomeKubeconfig`).
 */
export const SHELL_KUBECONFIG = `${HOME}/.kube/config:${HOME}/.kube/afk-installation`;

/** What the hub's server execs into a shell pod: one connection to its agent. */
export const PIPE_COMMAND = ["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", AGENT, "pipe"];

export function shellNamespace(): string {
  return process.env.AFK_SHELL_NAMESPACE || "afk-shells";
}

export function shellImage(): string | null {
  return process.env.AFK_SHELL_IMAGE || null;
}

function idleMs(): number {
  const n = Number(process.env.AFK_SHELL_IDLE_MS);
  return Number.isFinite(n) && n > 0 ? n : 60 * 60 * 1000;
}

function jsonEnv(name: string): unknown {
  const raw = process.env[name];
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${name} isn't JSON`);
  }
}

/** A person's pod's name: a hash of their id, which is stable across sign-ins (ADR 0075) and names no one. */
export function podName(personId: string): string {
  return `shell-${createHash("sha256").update(personId).digest("hex").slice(0, 16)}`;
}

type Parts = { env: { name: string; value: string }[]; mounts: Record<string, unknown>[]; volumes: Record<string, unknown>[] };

/**
 * What a shell pod takes of the installation, each only where the hub names
 * it: its kubeconfig's contexts, its proxy (AFK-8593), in both cases of each
 * variable, and its CA, mounted read-only from the ConfigMap the chart names.
 */
function installationParts(): Parts {
  const parts = [kubeconfigParts(process.env.AFK_SHELL_KUBECONFIG), proxyParts(process.env.AFK_SHELL_PROXY), caParts(process.env.AFK_SHELL_CA)];
  return {
    env: parts.flatMap((p) => p.env),
    mounts: parts.flatMap((p) => p.mounts),
    volumes: parts.flatMap((p) => p.volumes),
  };
}

const NONE: Parts = { env: [], mounts: [], volumes: [] };

function kubeconfigParts(kubeconfig: string | undefined): Parts {
  if (!kubeconfig) return NONE;
  return {
    env: [{ name: "KUBECONFIG", value: SHELL_KUBECONFIG }],
    mounts: [{ name: "kubeconfig", mountPath: KUBECONFIG_DIR, readOnly: true }],
    volumes: [{ name: "kubeconfig", configMap: { name: kubeconfig, items: [{ key: "kubeconfig", path: "kubeconfig" }] } }],
  };
}

function proxyParts(proxy: string | undefined): Parts {
  if (!proxy) return NONE;
  if (/^([^:/]+:\/\/)?[^/]*@/.test(proxy)) {
    // A credential never goes in a process's environment (the chart refuses one too).
    throw new Error("this hub's proxy carries a user or password, which a shell pod never holds (AFK_SHELL_PROXY)");
  }
  const noProxy = process.env.AFK_SHELL_NO_PROXY || "localhost,127.0.0.1";
  return {
    env: [
      ...["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"].map((name) => ({ name, value: proxy })),
      ...["NO_PROXY", "no_proxy"].map((name) => ({ name, value: noProxy })),
    ],
    mounts: [],
    volumes: [],
  };
}

/**
 * The installation's CA beside the public roots: Node takes it alone; git,
 * curl, OpenSSL's, Go's and Python's tools, az and aws read the bundle the
 * agent writes before any shell starts.
 */
function caParts(ca: string | undefined): Parts {
  if (!ca) return NONE;
  return {
    env: [
      { name: "NODE_EXTRA_CA_CERTS", value: `${CA_DIR}/ca.crt` },
      ...["SSL_CERT_FILE", "GIT_SSL_CAINFO", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "AWS_CA_BUNDLE"].map((name) => ({ name, value: CA_BUNDLE })),
    ],
    mounts: [{ name: "ca", mountPath: CA_DIR, readOnly: true }],
    volumes: [{ name: "ca", configMap: { name: ca, items: [{ key: "ca.crt", path: "ca.crt" }] } }],
  };
}

export function podSpec(personId: string, image: string): Record<string, unknown> {
  const nodeSelector = jsonEnv("AFK_SHELL_NODE_SELECTOR") as Record<string, string> | undefined;
  if (!nodeSelector || Object.keys(nodeSelector).length === 0) {
    // The rule is the hub's own node, never a cell's pool where session-written
    // code runs; a pod with no selector would go wherever there's room.
    throw new Error("this hub names no node for terminals (AFK_SHELL_NODE_SELECTOR)");
  }
  const tolerations = jsonEnv("AFK_SHELL_TOLERATIONS") as unknown[] | undefined;
  const outside = installationParts();
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: podName(personId),
      namespace: shellNamespace(),
      labels: { app: "afk-shell" },
      annotations: { [PERSON_ANNOTATION]: personId },
    },
    spec: {
      serviceAccountName: "afk-shell",
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      restartPolicy: "Never",
      terminationGracePeriodSeconds: 5,
      nodeSelector,
      ...(tolerations ? { tolerations } : {}),
      securityContext: {
        runAsUser: 1000,
        runAsGroup: 1000,
        runAsNonRoot: true,
        fsGroup: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: CONTAINER,
          image,
          command: ["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", AGENT, "serve"],
          env: [
            { name: "HOME", value: HOME },
            { name: "SHELL", value: "/bin/bash" },
            { name: "LANG", value: "C.UTF-8" },
            { name: "AFK_SHELL_SOCK", value: SOCK },
            { name: "AFK_SHELL_IDLE_MS", value: String(idleMs()) },
            { name: "TF_PLUGIN_CACHE_DIR", value: PROVIDER_CACHE },
            ...outside.env,
          ],
          workingDir: HOME,
          securityContext: {
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"] },
            readOnlyRootFilesystem: true,
          },
          readinessProbe: { exec: { command: ["test", "-S", SOCK] }, periodSeconds: 1, failureThreshold: 120 },
          // Memory-backed volumes count against the memory limit, the provider
          // cache against ephemeral-storage.
          resources: {
            requests: { cpu: "50m", memory: "256Mi", "ephemeral-storage": "64Mi" },
            limits: { memory: "2Gi", "ephemeral-storage": "1152Mi" },
          },
          volumeMounts: [
            { name: "home", mountPath: HOME },
            { name: "tmp", mountPath: "/tmp" },
            { name: "run", mountPath: "/run/afk-shell" },
            { name: "providers", mountPath: PROVIDER_CACHE },
            ...outside.mounts,
          ],
        },
      ],
      // Nothing lasting: every volume it writes is deleted with the pod, and
      // all but Terraform's provider cache is memory. The installation's
      // contexts and CA are the chart's, public and read-only.
      volumes: [
        { name: "home", emptyDir: { medium: "Memory", sizeLimit: "768Mi" } },
        { name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "256Mi" } },
        { name: "run", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } },
        { name: "providers", emptyDir: { sizeLimit: "1Gi" } },
        ...outside.volumes,
      ],
    },
  };
}

export type PodState =
  | { state: "none" }
  | { state: "starting" }
  | { state: "ready" }
  /** It ended: `idle` where the agent ended it for an hour with no byte, as its termination message says. */
  | { state: "ended"; idle: boolean };

function podPath(name?: string): string {
  return `/api/v1/namespaces/${shellNamespace()}/pods${name ? `/${name}` : ""}`;
}

type Pod = { metadata?: { annotations?: Record<string, string> }; status?: { phase?: string; containerStatuses?: { ready?: boolean; state?: { terminated?: { message?: string } } }[] } };

function stateOf(pod: Pod | null): PodState {
  if (!pod) return { state: "none" };
  const phase = pod.status?.phase;
  if (phase === "Succeeded" || phase === "Failed") {
    const message = pod.status?.containerStatuses?.[0]?.state?.terminated?.message ?? "";
    return { state: "ended", idle: message.trim() === "idle" };
  }
  return phase === "Running" && pod.status?.containerStatuses?.[0]?.ready ? { state: "ready" } : { state: "starting" };
}

export async function podState(personId: string): Promise<PodState> {
  return stateOf((await kube().get(podPath(podName(personId)))) as Pod | null);
}

/** Delete a pod, and wait for it to be gone: its name is the person's next pod's too. */
export async function deletePod(personId: string): Promise<void> {
  const path = podPath(podName(personId));
  await kube().remove(path);
  for (let i = 0; i < 60; i++) {
    if (!(await kube().get(path))) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** How often an open waiting for room asks the cluster again. */
export const ROOM_RETRY_MS = 10_000;

/** The cluster's refusal of a pod past the afk-shells ResourceQuota: no room until another person's pod ends. */
export function noRoom(e: unknown): boolean {
  return e instanceof Error && / 403 .*exceeded quota/.test(e.message);
}

/** Why an open stopped waiting for room (AFK-9955): nobody was waiting for its terminal any more. */
export const NOBODY_WAITS = "it stopped waiting for room once nobody had your terminal open. Open a new one to wait again";

/**
 * Make the person's pod once the quota has room for it (AFK-8997): the
 * cluster refuses one past the shells' ephemeral-storage quota, so the open
 * asks again every ten seconds, telling `room` it waits and then that it got
 * in, until another person's pod ends. Nothing but the quota counts pods.
 * Before each ask after the first it reads `wanted`, and stops, making no
 * pod, once nobody waits for it (AFK-9955): a pod made for a person who left
 * would hold a place in the quota for its idle hour while another waits.
 */
async function createWhenRoom(personId: string, image: string, room: (waiting: boolean) => void, wanted: () => boolean): Promise<void> {
  let waited = false;
  for (;;) {
    if (waited && !wanted()) throw new Error(NOBODY_WAITS);
    try {
      await kube().create(podPath(), podSpec(personId, image));
      if (waited) room(false);
      return;
    } catch (e) {
      if (!noRoom(e)) throw e;
    }
    if (!waited) room(true);
    waited = true;
    await new Promise((r) => setTimeout(r, ROOM_RETRY_MS));
  }
}

/**
 * The person's pod, ready: made where there's none, and remade where the last
 * one ended. Calls `ended` before deleting one that went for idleness, so the
 * drawer can say so, and `room` while it waits for room in the quota and once
 * it has it, until `wanted` says nobody waits for it any more. Waits for the
 * agent's socket (the readiness probe), up to three minutes from making it
 * for a first pull of the image.
 */
export async function ensurePod(
  personId: string,
  ended: (idle: boolean) => void,
  room: (waiting: boolean) => void = () => {},
  wanted: () => boolean = () => true,
): Promise<void> {
  const image = shellImage();
  if (!image) throw new Error("this hub has no image for terminals");
  let state = await podState(personId);
  if (state.state === "ended") {
    ended(state.idle);
    await deletePod(personId);
    state = { state: "none" };
  }
  if (state.state === "none") await createWhenRoom(personId, image, room, wanted);
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    state = await podState(personId);
    if (state.state === "ready") return;
    if (state.state === "ended") throw new Error("it ended as it started");
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("it didn't start within three minutes");
}

/**
 * Delete every pod that has ended, telling `ended` whose it was: the
 * server's sweep, so an idle pod is gone within a minute of its hour even
 * with nobody looking.
 */
export async function sweepEnded(ended: (personId: string, idle: boolean) => void): Promise<number> {
  const list = (await kube().get(`${podPath()}?labelSelector=app%3Dafk-shell`)) as { items?: (Pod & { metadata?: { name?: string } })[] } | null;
  let n = 0;
  for (const pod of list?.items ?? []) {
    const state = stateOf(pod);
    const personId = pod.metadata?.annotations?.[PERSON_ANNOTATION];
    if (state.state !== "ended" || !pod.metadata?.name) continue;
    if (personId) ended(personId, state.idle);
    await kube().remove(podPath(pod.metadata.name));
    n++;
  }
  return n;
}
