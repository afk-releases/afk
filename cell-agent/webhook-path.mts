/**
 * The API server's way to the cell's own webhooks, read whole (AFK-10973).
 * Where a cell's values name `network.webhookSources` (AFK-10612), the
 * agent's 8443 admits only those peers and the agent's own pods, so a peer
 * that moves between fence deliveries (AKS relabelling its tunnel pods, say)
 * makes both fence webhooks fail closed, and every pod start in the cell's
 * clients' namespaces is refused. The Ops policy's 8443 probe runs from the
 * agent's own pods, which the rule admits whatever the peer, so it can't see
 * that.
 *
 * So the agent asks the API server itself: a server-side dry run of a pod
 * in one of its clients' namespaces, naming an afk image by a digest no
 * release signed. The verify webhook is called for any pod naming an afk
 * image (AFK-3764) and always refuses this one; both webhooks declare no
 * side effects, so a dry run reaches them and nothing is stored. Only a
 * cell that verifies afk's releases has the verify webhook, so only such a
 * cell reads its path.
 */
import type { Config } from "./agent.mts";
import type { CellWebhookPath } from "../src/lib/cells/types.ts";
import type { WEBHOOK_PATH_MESSAGE_MAX as HUB_MESSAGE_MAX } from "../src/lib/cells/webhook-path.ts";
import { CELL_LABEL, type CellClient, namespacesOf } from "./templates.mts";

/** How often the agent reads its webhook path: a change of verdict makes its next hello due at once. */
export const WEBHOOK_PATH_MS = 3 * 60_000;
/** The dry run's pod, by name, so the verify webhook doesn't log refusing it. */
export const WEBHOOK_PATH_POD = "afk-webhook-path";
/** How much of the API server's answer the hello carries: the hub's bound, which says what it protects, held equal at the typecheck. */
const MESSAGE_MAX = 300 satisfies typeof HUB_MESSAGE_MAX;

/** The afk image no release signed: verify refuses it, and no node could ever pull it. */
export function webhookPathImage(cfg: Pick<Config, "zotHost">): string {
  return `${cfg.zotHost}/afk/webhook-path@sha256:${"0".repeat(64)}`;
}

/** The namespace the dry run is made in: the workloads namespace of the client first by id, or null where it serves none. */
export function webhookPathNamespace(cfg: Pick<Config, "cell">, clients: Iterable<Pick<CellClient, "id" | "slug">>): string | null {
  const first = [...clients].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
  return first ? namespacesOf(cfg, first).workloads : null;
}

/** The dry run's pod: restricted, tiny, and naming only {@link webhookPathImage}. */
export function webhookPathPod(cfg: Pick<Config, "cell" | "zotHost">, namespace: string): Record<string, any> {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: WEBHOOK_PATH_POD, namespace, labels: { [CELL_LABEL]: cfg.cell, "app.kubernetes.io/managed-by": "afk-cell-agent" } },
    spec: {
      automountServiceAccountToken: false,
      restartPolicy: "Never",
      securityContext: { runAsNonRoot: true, runAsUser: 65534, runAsGroup: 65534, seccompProfile: { type: "RuntimeDefault" } },
      containers: [
        {
          name: "path",
          image: webhookPathImage(cfg),
          securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
          resources: { requests: { cpu: "1m", memory: "1Mi" }, limits: { cpu: "1m", memory: "1Mi" } },
        },
      ],
    },
  };
}

/**
 * What the dry run's answer says of the path: `refusal` is the error the
 * create threw, or null where the pod was admitted. A refusal by the cell's
 * own verify webhook is `answered`; one the API server gives because it
 * failed calling any of the cell's webhooks (as `agentWebhookDown` reads a
 * session pod's) is `unanswered`; anything else is `unread`.
 */
export function webhookPathOf(cfg: Pick<Config, "cell">, namespace: string, at: number, refusal: string | null): CellWebhookPath {
  const base = { namespace, at: new Date(at).toISOString() };
  if (refusal === null) return { ...base, verdict: "admitted", message: null };
  const message = refusal.length > MESSAGE_MAX ? `${refusal.slice(0, MESSAGE_MAX - 1)}…` : refusal;
  const verify = `verify.${cfg.cell}.cells.afk.dev-squad.com`.replace(/[.]/g, "\\.");
  if (new RegExp(`admission webhook "${verify}" denied the request`).test(refusal)) return { ...base, verdict: "answered", message };
  if (/failed calling webhook "[^"]+\.cells\.afk\.dev-squad\.com"/.test(refusal)) return { ...base, verdict: "unanswered", message };
  return { ...base, verdict: "unread", message };
}

/** Whether an admission review is the dry run's own pod, which the verify webhook refuses without a line in the log. */
export function isWebhookPathReview(review: any): boolean {
  return review?.request?.dryRun === true && review?.request?.name === WEBHOOK_PATH_POD;
}

/** The line the verify webhook logs for a pod it refused (AFK-3764), or null where it let the pod in or the pod is the dry run's own. */
export function verifyRefusalLine(review: any, answer: Record<string, unknown>): string | null {
  const response = answer.response as { allowed: boolean; status?: { message: string } };
  if (response.allowed || isWebhookPathReview(review)) return null;
  return `refused a pod in ${String(review?.request?.namespace ?? "")}: ${response.status?.message}`;
}

/** A path's verdict, or null where none was read. */
export const verdictOf = (path: CellWebhookPath | null): CellWebhookPath["verdict"] | null => path?.verdict ?? null;

/**
 * The log line for a verdict that changed between two reads, or for the first
 * read (`before` undefined), else null: a warning unless the path is
 * answered or not read.
 */
export function webhookPathChange(before: CellWebhookPath | null | undefined, after: CellWebhookPath | null): { line: string; level: "info" | "warn" } | null {
  const now = verdictOf(after);
  if (before !== undefined && now === verdictOf(before)) return null;
  const why = after ? (after.message ? ` (${after.message})` : "") : ": the cell holds no release key, or serves no client yet";
  return { line: `webhook path: ${now ?? "not read"}${why}`, level: now === "answered" || now === null ? "info" : "warn" };
}

/**
 * Read the path once: null where the cell verifies no releases (so has no
 * verify webhook to call) or serves no client yet. `create` posts the pod
 * as `kube.create` does, throwing the API server's refusal.
 */
export async function readWebhookPath(
  cfg: Pick<Config, "cell" | "zotHost" | "releaseKey">,
  clients: Iterable<Pick<CellClient, "id" | "slug">>,
  create: (path: string, body: Record<string, any>) => Promise<unknown>,
  now = Date.now(),
): Promise<CellWebhookPath | null> {
  if (!cfg.releaseKey) return null;
  const namespace = webhookPathNamespace(cfg, clients);
  if (!namespace) return null;
  try {
    await create(`/api/v1/namespaces/${namespace}/pods?dryRun=All&fieldManager=afk-cell-agent`, webhookPathPod(cfg, namespace));
    return webhookPathOf(cfg, namespace, now, null);
  } catch (e) {
    // The client's own `POST <path>: ` head says nothing the hello needs.
    return webhookPathOf(cfg, namespace, now, (e as Error).message.replace(/^POST \S+: /, ""));
  }
}
