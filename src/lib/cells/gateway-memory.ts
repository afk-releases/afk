import type { AlertReading } from "../store/alert-poll";
import type { Cell, GatewayReplicaMemory } from "./types";

/**
 * Each cell's gateway's memory, watched (AFK-6687). Every session in a cell
 * sends its model calls and its egress through the gateway's replicas, and an
 * OOM kill cuts every call in flight on one. Both replicas load the same
 * config, so a config one can't hold the other can't either. On 11 Nov 2026
 * Dev Squad's replicas ran at 80% of their 256Mi with envoy at one worker per
 * core, and one was killed, and nothing said so.
 *
 * The cell's agent reads each running replica's working set from the
 * cluster's metrics API, the limit in its own spec, and its envoy's last OOM
 * kill from its status, and says them in its session report
 * (`gateway.replicas`). The hub keeps the last report per cell in this
 * process, and a `gateway_memory` source on the hub's own product reads it
 * into one alert group per cell, so the ops manager's alert poll wakes a
 * session for it.
 */

/** A replica past this share of its own limit, in percent, reads bad. */
export const GATEWAY_MEMORY_ALERT_PCT = 80;
/** A replica's OOM kill reads bad for this long after it. */
export const OOM_HOLD_MS = 24 * 60 * 60_000;
/**
 * A cell whose reports carry no working set reads bad once they have for this
 * long: long enough for a cell to upgrade itself after a hub's install, and
 * for the metrics API to read a new replica.
 */
export const UNREAD_GRACE_MS = 15 * 60_000;
/** A report older than this says nothing: the cell's agent has gone quiet, which `gateway_behind` tells. */
const STALE_MS = 10 * 60_000;

/** The `gateway_memory` source's label on its product. */
export const GATEWAY_MEMORY_SOURCE_LABEL = "Cells' gateways' memory";

/** The alert group's key for a cell's gateway. */
export const gatewayMemoryGroupKey = (cellId: string) => `gateway-memory:${cellId}`;

interface Kept {
  replicas: GatewayReplicaMemory[];
  at: number;
  /** The first of the reports in a row with no replica's working set and limit read, or null. */
  unreadSince: number | null;
}

const g = globalThis as unknown as { __afkCellGatewayMemory?: Map<string, Kept> };
const cells: Map<string, Kept> = (g.__afkCellGatewayMemory ??= new Map());

const readOf = (r: GatewayReplicaMemory) => r.workingSetBytes !== null && r.limitBytes !== null;

/** What a cell's agent says of its gateway's replicas, at a poll; absent from an agent from before AFK-6687, which reads as unread. */
export function gatewayMemoryReported(cellId: string, replicas: GatewayReplicaMemory[] | undefined, at = Date.now()): void {
  const list = replicas ?? [];
  const unread = !list.some(readOf);
  const was = cells.get(cellId);
  cells.set(cellId, { replicas: list, at, unreadSince: unread ? (was?.unreadSince ?? at) : null });
}

const mib = (bytes: number) => `${Math.round(bytes / 2 ** 20)} MiB`;
const hhmm = (ms: number) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
const percentOf = (r: GatewayReplicaMemory) => (readOf(r) ? Math.round((r.workingSetBytes! / r.limitBytes!) * 100) : null);

const RUNBOOK =
  "Envoy in the cell's gateway (Deployment afk-gateway in the cell's namespace) carries every session's model calls and egress, and an OOM kill cuts every call in flight on its replica. Both replicas load the same config, so a config one can't hold the other can't either. Its limit is the pod's own `resources.limits.memory`, which the cell chart sets from `gateway.memoryLimit`, and envoy runs `gateway.concurrency` workers, each with its own Lua and connections, so memory grows with the workers, not with the node's cores. The chart's defaults live in afk's deploy/cell/chart/values.yaml and reach every cell by the agent's self-upgrade, at the first `hub` install that carries them. A cell's own value goes in afk-deploy's cells/<cell>/values.yaml and reaches the cell only by that cell's fence delivery (`<cell>-cell-fence`). A config reload, which every revocation brings, keeps the old listeners beside the new for the 15 s drain, so the peak comes at a reload. Read each replica with `kubectl top pods -n <namespace> -l app=afk-gateway`, its last state with `kubectl describe pod`, and the config's size in the Cells card's Gateway config chip. Raise the limit, or cut what the config holds, before the next reload meets it. An OOM kill reads bad for 24 h after it.";

const UNREAD_RUNBOOK =
  "The cell's agent reports no working set for any of its gateway's replicas, so this alert can't say how near its limit the gateway runs. One of three things causes it. The agent may run an afk-cell from before AFK-6687, which sends nothing; it upgrades itself to the chart the hub names at its next poll, so read the cell's chart version on the Cells card. The cluster may serve no metrics API (metrics.k8s.io): on EKS that needs the metrics-server add-on, and on AKS it is built in. Or the agent's Role may lack get and list on metrics.k8s.io pods, which `kubectl auth can-i list pods.metrics.k8s.io -n <namespace> --as system:serviceaccount:<namespace>:afk-cell-agent` reads. The agent's log names the metrics API's error on its `gateway: memory` lines.";

/**
 * The alert poll's readings: one group per cell with a fresh report.
 *
 * - **Bad**: a replica past {@link GATEWAY_MEMORY_ALERT_PCT} of its own
 *   limit, or one whose envoy was OOM killed within {@link OOM_HOLD_MS}.
 * - **Unread**: no replica's working set read. Bad once that has lasted
 *   {@link UNREAD_GRACE_MS}, and no reading before then: it never reads good.
 * - Otherwise good, naming the fullest replica.
 */
export function gatewayMemoryReadings(cellList: Cell[], now = Date.now()): AlertReading[] {
  const out: AlertReading[] = [];
  for (const cell of cellList) {
    const k = cells.get(cell.id);
    if (!k || now - k.at > STALE_MS) continue;
    const groupKey = gatewayMemoryGroupKey(cell.id);
    const replicas = k.replicas.map((r) => {
      const percent = percentOf(r);
      return {
        pod: r.pod,
        workingSet: r.workingSetBytes === null ? null : mib(r.workingSetBytes),
        limit: r.limitBytes === null ? null : mib(r.limitBytes),
        percent,
        oomKilledAt: r.oomKilledAt,
      };
    });
    const killed = k.replicas
      .filter((r) => r.oomKilledAt && now - Date.parse(r.oomKilledAt) < OOM_HOLD_MS)
      .sort((a, b) => Date.parse(b.oomKilledAt!) - Date.parse(a.oomKilledAt!));
    const fullest = k.replicas.filter(readOf).sort((a, b) => percentOf(b)! - percentOf(a)!)[0];
    const over = fullest && percentOf(fullest)! > GATEWAY_MEMORY_ALERT_PCT;
    const details = { cell: cell.name, replicas, threshold: GATEWAY_MEMORY_ALERT_PCT, readAt: new Date(k.at).toISOString() };
    if (killed.length > 0 || over) {
      const words = [
        ...(over ? [`${fullest.pod} at ${percentOf(fullest)}% of its ${mib(fullest.limitBytes!)}`] : []),
        ...(killed.length > 0 ? [`${killed[0].pod} OOM killed at ${hhmm(Date.parse(killed[0].oomKilledAt!))}`] : []),
      ];
      out.push({ groupKey, label: `${cell.name}'s gateway: ${words.join("; ")}`, bad: true, details: { ...details, runbook: RUNBOOK } });
      continue;
    }
    if (!fullest) {
      if (k.unreadSince !== null && now - k.unreadSince >= UNREAD_GRACE_MS) {
        out.push({
          groupKey,
          label: `${cell.name}'s gateway memory unread since ${hhmm(k.unreadSince)}`,
          bad: true,
          details: { ...details, unreadSince: new Date(k.unreadSince).toISOString(), runbook: UNREAD_RUNBOOK },
        });
      }
      continue;
    }
    out.push({ groupKey, label: `${cell.name}'s gateway at ${percentOf(fullest)}% of its memory limit at most`, bad: false, details });
  }
  return out;
}

/** The `gateway_memory` source on its product, made once per process; a source someone disabled stays disabled. */
const made = new Map<string, Promise<boolean>>();
export function ensureGatewayMemorySource(slug = process.env.AFK_CELL_DISK_PRODUCT ?? "afk"): Promise<boolean> {
  let p = made.get(slug);
  if (!p) {
    p = (async () => {
      const { upsertAlertSource } = await import("../store/bound/alert-poll");
      const { listProducts } = await import("../store/bound/products");
      const product = (await listProducts("active")).find((x) => x.slug === slug);
      if (!product) return false;
      await upsertAlertSource({ productId: product.id, kind: "gateway_memory", label: GATEWAY_MEMORY_SOURCE_LABEL });
      return true;
    })();
    // Not made, or failed: tried again at the next poll that reports a gateway.
    p.then((ok) => void (ok || made.delete(slug)), () => void made.delete(slug));
    made.set(slug, p);
  }
  return p;
}

/** Forget a cell's report: for tests, and a forgotten cell. */
export function forgetGatewayMemory(cellId?: string): void {
  if (cellId) cells.delete(cellId);
  else cells.clear();
}
