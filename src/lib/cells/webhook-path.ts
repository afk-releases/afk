import type { AlertReading } from "../store/alert-poll";
import { log } from "@/lib/log";
import { objectOf } from "@/lib/wire-read";
import type { Cell, CellWebhookPath } from "./types";

/**
 * Each cell's webhook path, watched (AFK-10973). Where a cell's values name
 * `network.webhookSources` (AFK-10612), the agent's 8443 admits only those
 * peers and the agent's own pods, so a peer that moves between fence
 * deliveries makes both fence webhooks fail closed and refuses every pod
 * start in the cell's clients' namespaces. The Ops policy's 8443 probe runs
 * from the agent's own pods, which the rule admits whatever the peer, and a
 * session's refused pod reads as the agent restarting (`agentWebhookDown`),
 * so neither tells it.
 *
 * The agent reads the path whole every few minutes, by a server-side dry run
 * of a pod its verify webhook always refuses (`cell-agent/webhook-path.mts`),
 * and says the verdict at hello, at once where it changed. The hub keeps the
 * last per cell in this process, and a `webhook_path` source on the hub's
 * own product reads it into one alert group per cell.
 */

/**
 * A record older than this says nothing. An agent says hello at least every
 * 10 minutes, and at once when the verdict changes; one that has gone quiet
 * is `gateway_behind`'s to tell.
 */
const STALE_MS = 30 * 60_000;

/** The `webhook_path` source's label on its product. */
export const WEBHOOK_PATH_SOURCE_LABEL = "Cells' webhook paths";

/** The alert group's key for a cell's webhook path. */
export const webhookPathGroupKey = (cellId: string) => `webhook-path:${cellId}`;

/**
 * The most of the API server's answer a hello carries, in characters
 * (AFK-10973). It bounds what the hub keeps per cell in memory and shows in
 * an alert group's details, against an agent that sends a whole error page.
 * The answers the watch exists to show fit in it whole: the verify webhook's
 * refusal of the dry run was 242 characters, and the API server's `failed
 * calling webhook` with the webhook's URL and the dial's error 216, read on
 * kube-apiserver 1.36 (`webhook-path.kube.test.ts`, at a loopback URL; a
 * cell's Service URL, `afk-cell-agent.afk-cell-<cell>.svc:8443`, is about 30
 * longer). The agent cuts to it too, held equal at the typecheck.
 */
export const WEBHOOK_PATH_MESSAGE_MAX = 300;

const VERDICTS = new Set<CellWebhookPath["verdict"]>(["answered", "unanswered", "admitted", "unread"]);
const NAMESPACE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

const verdictIn = (v: unknown) => (VERDICTS.has(v as CellWebhookPath["verdict"]) ? (v as CellWebhookPath["verdict"]) : null);
const namespaceIn = (v: unknown) => (typeof v === "string" && NAMESPACE.test(v) ? v : null);
const instantIn = (v: unknown) => (typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v)) ? v : null);
const messageIn = (v: unknown) => (typeof v === "string" ? v.slice(0, WEBHOOK_PATH_MESSAGE_MAX) : null);

/** A hello's `webhookPath` (AFK-10973): null where the agent reads none, undefined where it says nothing readable. */
export function readWebhookPath(v: unknown): CellWebhookPath | null | undefined {
  if (v === null) return null;
  const o = objectOf(v) ?? {};
  const read = { verdict: verdictIn(o.verdict), namespace: namespaceIn(o.namespace), at: instantIn(o.at) };
  if (Object.values(read).some((x) => x === null)) return undefined;
  return { verdict: read.verdict!, namespace: read.namespace!, at: read.at!, message: messageIn(o.message) };
}

const g = globalThis as unknown as { __afkCellWebhookPaths?: Map<string, { path: CellWebhookPath | null; at: number }> };
const cells = (g.__afkCellWebhookPaths ??= new Map());

/** What a cell's agent says of its webhook path, at a hello. */
export function webhookPathReported(cellId: string, path: CellWebhookPath | null, at = Date.now()): void {
  cells.set(cellId, { path, at });
}

/**
 * A hello's webhook path, heard (AFK-10973): kept, and the source made at the
 * first that reads one. An agent that said nothing of it (one older than
 * that) leaves what was kept alone.
 */
export function webhookPathHeard(cellId: string, path: CellWebhookPath | null | undefined): void {
  if (path === undefined) return;
  webhookPathReported(cellId, path);
  if (path) void ensureWebhookPathSource().catch((e) => log.warn("cells", `the cells' webhook paths alert source: ${(e as Error).message}`));
}

/** The path kept for a cell where it says something: read, not unread, and heard within {@link STALE_MS}. */
function sayingPath(cellId: string, now: number): { path: CellWebhookPath; at: number } | null {
  const k = cells.get(cellId);
  if (!k?.path || now - k.at > STALE_MS) return null;
  return k.path.verdict === "unread" ? null : { path: k.path, at: k.at };
}

const RUNBOOK =
  "The cell's agent serves the fence's webhooks on 8443 (Service afk-cell-agent in the cell's namespace), and both fail closed: while the API server can't reach them, every pod start in the cell's clients' namespaces is refused, sessions, checks and deliveries alike. The agent's dry run reads that whole way. A cluster whose provider replaces its Konnectivity servers now and then (OVH's managed Kubernetes does, for about 11 minutes at a time, AFK-5894) reaches no webhook while it does, so the dry run reads `unanswered` with nothing in the cell changed: no pod restarted, and the konnectivity-agent pods in kube-system logging a new `serverID`. That ends by itself; read it as one episode, and look further only where it outlasts about 15 minutes or comes with a fence delivery. Where the cell's values name `network.webhookSources` (afk-deploy's cells/<cell>/values.yaml), the agent's NetworkPolicy admits 8443 only from those peers: on AKS the tunnel pods (`app: konnectivity-agent` in `kube-system`). Read whether they moved or were relabelled with `read_cell` (`pods` in kube-system for their state; labels only through the cluster's own reader), and the agent's log for its `webhook path:` lines. The way back is a fence delivery, through `cell-fences`, of the cell's values with the peer named again, or with `network.webhookSources` taken out, which admits 8443 from any source. `admitted` means the verify webhook let in a pod naming an afk image no release signed: read the cell's ValidatingWebhookConfiguration afk-cell-<cell>-verify.";

/**
 * The alert poll's readings: one group per cell whose agent's last hello
 * read its webhook path.
 *
 * - **Bad**: `unanswered` (the API server failed calling the cell's
 *   webhooks) or `admitted` (the verify webhook let the dry run in).
 * - **Ok**: `answered`.
 * - No reading where the dry run was refused by something else (`unread`),
 *   the agent reads no path (it verifies no releases, or serves no client
 *   yet, or predates AFK-10973), or its last hello is past {@link STALE_MS}.
 */
export function webhookPathReadings(cellList: Cell[], now = Date.now()): AlertReading[] {
  const out: AlertReading[] = [];
  for (const cell of cellList) {
    const k = sayingPath(cell.id, now);
    if (!k) continue;
    const { path } = k;
    const details = { cell: cell.name, verdict: path.verdict, namespace: path.namespace, dryRunAt: path.at, message: path.message, readAt: new Date(k.at).toISOString() };
    const groupKey = webhookPathGroupKey(cell.id);
    if (path.verdict === "answered") {
      out.push({ groupKey, label: `${cell.name}'s webhooks answer the API server`, bad: false, details });
      continue;
    }
    const label =
      path.verdict === "unanswered"
        ? `${cell.name}'s webhooks don't answer the API server, so every pod start in its clients' namespaces is refused`
        : `${cell.name}'s verify webhook let in a pod naming an unsigned afk image`;
    out.push({ groupKey, label, bad: true, details: { ...details, runbook: RUNBOOK } });
  }
  return out;
}

/** The `webhook_path` source on its product, made once per process; a source someone disabled stays disabled. */
const made = new Map<string, Promise<boolean>>();
export function ensureWebhookPathSource(slug = process.env.AFK_CELL_DISK_PRODUCT ?? "afk"): Promise<boolean> {
  let p = made.get(slug);
  if (!p) {
    p = (async () => {
      const { upsertAlertSource } = await import("../store/bound/alert-poll");
      const { listProducts } = await import("../store/bound/products");
      const product = (await listProducts("active")).find((x) => x.slug === slug);
      if (!product) return false;
      await upsertAlertSource({ productId: product.id, kind: "webhook_path", label: WEBHOOK_PATH_SOURCE_LABEL });
      return true;
    })();
    // Not made, or failed: tried again at the next hello that reads a path.
    p.then((ok) => void (ok || made.delete(slug)), () => void made.delete(slug));
    made.set(slug, p);
  }
  return p;
}

/** Forget a cell's record: for tests, and a forgotten cell. */
export function forgetWebhookPaths(cellId?: string): void {
  if (cellId) cells.delete(cellId);
  else cells.clear();
}
