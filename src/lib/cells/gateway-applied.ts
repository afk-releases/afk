import { createHash } from "node:crypto";
import type { AlertReading } from "../store/alert-poll";
import type { Cell, GatewayOrders, GatewayPending, GatewayRejected, GatewayServed } from "./types";
import { gatewayStanding } from "../kill-switch-reach";
import type { CellGateway, Sent } from "./gateway-applied-types";
export type { Applied, CellGateway, Sent } from "./gateway-applied-types";

/**
 * What each cell's gateway has applied of the orders its hub sent
 * (AFK-1710). A poll's orders are what the hub sent; only the agent knows
 * what it applied, so it reports the digest of the orders it last applied,
 * and its last apply error, in its session report. The hub keeps the orders
 * it sent each cell, by digest, to read that digest back: when those orders
 * were built, and whether they said `stopped`.
 *
 * The kill switch reads this record to judge which cells its stop has
 * reached (`kill-switch-reach.ts`, a guardrail file): sent is not reached,
 * and since AFK-2972 its agent says what every Ready replica serves, which
 * is what reached reads where it says so.
 *
 * Kept in this process, as the reports it reads are, so a hub's restart
 * starts it empty: the orders built after it are the ones a cell applies.
 */

/** The digest of a gateway's orders, as the cell's agent takes it of what it received: sha256 of their JSON. */
export function ordersDigest(orders: GatewayOrders): string {
  return createHash("sha256").update(JSON.stringify(orders)).digest("hex");
}

/** A cell this long behind what it was sent shows so on the Cells card. */
export const BEHIND_MS = 3 * 60_000;

/**
 * A credentials' apply refused with nothing short reads bad only this long
 * after the refusal began (AFK-8614): the gateway holds every credential its
 * routes need, and OVH's webhook episodes clear by themselves in about ten
 * minutes, so only one that lasts is worth a session.
 */
export const UNSYNCED_QUIET_MS = 30 * 60_000;

/** The orders kept per cell: well past a few minutes' changes, at a poll's pace. */
const KEPT = 50;

const g = globalThis as unknown as { __afkCellGatewayApplied?: Map<string, CellGateway> };
const cells: Map<string, CellGateway> = (g.__afkCellGatewayApplied ??= new Map());

function of(cellId: string): CellGateway {
  let c = cells.get(cellId);
  if (!c) cells.set(cellId, (c = { sent: [], applied: null }));
  return c;
}

/**
 * Orders built for a cell's poll, `at` the time their build began. Unchanged
 * orders keep the time they were first built, and take `at` as when they were
 * last sent.
 */
export function ordersSent(cellId: string, orders: GatewayOrders, at = Date.now()): void {
  const c = of(cellId);
  const digest = ordersDigest(orders);
  const last = c.sent.at(-1);
  if (last?.digest === digest) {
    last.sentAt = at;
    return;
  }
  const variants: Record<string, string[]> = {};
  for (const client of orders.clients ?? []) for (const p of client.products ?? []) if (p.job) (variants[p.id] ??= []).push(p.job);
  c.sent.push({ digest, builtAt: at, sentAt: at, stopped: !!orders.stopped, variants });
  if (c.sent.length > KEPT) c.sent.splice(0, c.sent.length - KEPT);
}

/** What a cell's agent says its gateway last applied, at a poll. */
export function ordersReported(
  cellId: string,
  report: { applied?: string | null; error?: string | null; credentialsShort?: number; served?: GatewayServed | null; rejected?: GatewayRejected[] },
  at = Date.now(),
): void {
  const c = of(cellId);
  const reports = report.applied !== undefined;
  const digest = report.applied ?? null;
  const nullSince = reports && !digest ? (c.applied?.reports && !c.applied.digest ? c.applied.nullSince : null) ?? at : null;
  const error = report.error ?? null;
  const errorSince = error ? (c.applied?.error ? c.applied.errorSince : null) ?? at : null;
  const servedNullSince = report.served === null ? (c.applied?.served === null ? c.applied.servedNullSince : null) ?? at : null;
  const rejected = report.rejected ?? [];
  const rejectedSince = rejected.length > 0 ? (c.applied?.rejected.length ? c.applied.rejectedSince : null) ?? at : null;
  c.applied = {
    digest,
    error,
    errorSince,
    credentialsShort: error && report.credentialsShort !== undefined ? report.credentialsShort : null,
    at,
    reports,
    nullSince,
    ...(report.served !== undefined ? { served: report.served, servedNullSince } : {}),
    rejected,
    rejectedSince,
  };
}

/** A cell's record as it stands, for the kill switch's reading of it (`kill-switch-reach.ts`): null where none was kept. */
export function gatewayRecord(cellId: string): Readonly<CellGateway> | null {
  return cells.get(cellId) ?? null;
}

/** Whose route a session's start waits on (AFK-2972): its client, its product as its token names it, its job, and the account its token names (null for none). */
export interface RouteNeed {
  client: string;
  product: string;
  job: string;
  account: string | null;
}

/** Whether a pending item is on this session's route: the base list, its own model slot, or the variant of its product it meets. */
export function onRoute(p: GatewayPending, need: RouteNeed, variants: Record<string, string[]>): boolean {
  if (p.product !== undefined) {
    if (p.product !== need.product) return false;
    return p.job === need.job || (p.job === "" && !(variants[need.product] ?? []).includes(need.job));
  }
  if (p.client !== undefined) return p.client === need.client && (p.account ?? null) === need.account;
  return true;
}

/**
 * Whether a cell's gateway carries a session's route (AFK-2972): every Ready
 * replica serves orders sent at or after `since`, with nothing on the
 * session's route still on its way. With no `need`, the orders alone, as a
 * proof lease's end waits for orders that no longer name it (AFK-10400).
 * Null where its agent doesn't say what it serves, so nothing is waited on;
 * otherwise what it still waits on.
 */
export function gatewayCarries(cellId: string, need: RouteNeed | null, since: number): { carried: true } | { carried: false; waitingOn: string[] } | null {
  const c = cells.get(cellId);
  if (c?.applied?.served === undefined) return null;
  const served = c.applied.served;
  const sent = served ? lastSent(c, served.digest) : null;
  if (!served || !sent || sent.sentAt < since) return { carried: false, waitingOn: [`every gateway replica serving orders sent since ${need ? "this session started" : "the lease ended"}`] };
  const waitingOn = served.pending.filter((p) => need !== null && onRoute(p, need, sent.variants)).map((p) => (p.host ? `${p.host}'s certificate` : `credential ${p.credential}`));
  return waitingOn.length === 0 ? { carried: true } : { carried: false, waitingOn: [...new Set(waitingOn)] };
}

function lastSent(c: CellGateway, digest: string): Sent | null {
  for (let i = c.sent.length - 1; i >= 0; i--) if (c.sent[i].digest === digest) return c.sent[i];
  return null;
}

/**
 * How a cell's gateway stands against what it was sent: current, or behind
 * since the first orders it doesn't serve (the oldest kept where it serves
 * none of them, or its first report of serving nothing). Where its agent
 * says what every Ready replica serves (AFK-3229), that is what is read, so
 * a replica whose kubelet hasn't loaded what the agent wrote is behind;
 * otherwise what its agent applied. A gateway that serves its newest orders
 * but where Envoy rejected a listener of them is behind too (AFK-10349),
 * since its agent first said so, with the listeners. Null where its agent
 * reports nothing to judge by: none yet in this process, or one too old to
 * say what it applied.
 */
export function gatewayState(
  cellId: string,
):
  | { current: true; error: string | null; errorSince: number | null; credentialsShort: number | null }
  | { current: false; since: number; error: string | null; rejected: GatewayRejected[] }
  | null {
  const c = cells.get(cellId);
  if (!c?.applied?.reports || c.sent.length === 0) return null;
  const { error, errorSince, credentialsShort, rejected, rejectedSince } = c.applied;
  const { digest, nullSince } = gatewayStanding(c)!;
  if (!digest) return { current: false, since: nullSince ?? c.applied.at, error, rejected };
  let i = c.sent.length - 1;
  while (i >= 0 && c.sent[i].digest !== digest) i--;
  if (i === c.sent.length - 1) {
    if (rejected.length > 0 && rejectedSince !== null) return { current: false, since: rejectedSince, error, rejected };
    return { current: true, error, errorSince, credentialsShort };
  }
  // Behind since the first orders it doesn't stand on were first sent
  // (`builtAt`): a cell is behind for as long as those orders have waited.
  // The kill switch's step asks another question, whether what it stands on
  // was sent since the stop, so it reads the newest poll that sent them
  // (`sentAt`, kill-switch-reach.ts).
  return { current: false, since: c.sent[i + 1].builtAt, error, rejected };
}

/**
 * Where a cell's gateway is `BEHIND_MS` or more behind what it was sent, for
 * the Cells card: since when, and its agent's last error. Null where it's
 * current, or its agent reports nothing to judge by.
 */
export function gatewayBehind(cellId: string, now = Date.now()): { since: string; error: string | null; rejected: GatewayRejected[] } | null {
  const s = gatewayState(cellId);
  if (!s || s.current) return null;
  return now - s.since >= BEHIND_MS ? { since: new Date(s.since).toISOString(), error: s.error, rejected: s.rejected } : null;
}

/** A rejected listener in a line (AFK-10349), as the Cells card and the alert say it. */
export const rejectedWords = (r: GatewayRejected) => `replica ${r.replica} rejected listener ${r.listener}: ${r.reason}`;

/**
 * Where a cell's gateway stands on its newest orders but its agent has
 * reported an error at every poll for `BEHIND_MS` or more (AFK-5918), for the
 * Cells card: since when, and the error. An agent whose ExternalSecret
 * `afk-gateway-credentials` is refused writes the gateway's config from the
 * credentials it already holds, so the gateway is current while no
 * credential new to it arrives. Null otherwise.
 */
export function gatewayUnsynced(cellId: string, now = Date.now()): { since: string; error: string } | null {
  const s = gatewayState(cellId);
  if (!s?.current || !s.error || s.errorSince === null) return null;
  return now - s.errorSince >= BEHIND_MS ? { since: new Date(s.errorSince).toISOString(), error: s.error } : null;
}

/**
 * The `gateway_behind` source (AFK-2259): a gateway that can't take its
 * orders keeps its last config, so nothing an order changes reaches it, the
 * kill switch included. Twice that froze a cell for hours and only a failing
 * proof found it. The source, on the hub's own product, reads this record
 * into one alert group per gateway cell, so the ops manager's alert poll
 * wakes a session for it.
 */
export const GATEWAY_BEHIND_SOURCE_LABEL = "Cells' gateways taking their orders";

/** The alert group's key for a cell's gateway. */
export const gatewayBehindGroupKey = (cellId: string) => `gateway-behind:${cellId}`;

const hhmm = (ms: number) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;

const BEHIND_RUNBOOK =
  "The cell's gateway keeps the last config it applied, so nothing its orders changed since reaches it: new clients, credentials, allow-list entries, revocations, or the kill switch, which counts no cell reached until every replica of its gateway serves the stopped orders. The agent writes the config, and each replica loads it once its kubelet syncs its volumes, so a cell can be behind with no error: a replica that never loads what was written, or one where Envoy rejected a listener of what it loaded (AFK-10349), which `rejected` here names with Envoy's reason, every request routed to that listener failing meanwhile. Read why in the cell agent's log (deployment afk-cell-agent in the cell's namespace), on its `gateway:` lines, beside the error here: a ConfigMap write refused, a render that throws, a credential it can't read. Where there is none, a replica hasn't loaded the config: the agent asks each Ready afk-gateway pod which generation it serves, and a pod that stays on an old one is the one to look at. Once every replica serves its orders again this group reads good.";

const UNSYNCED_RUNBOOK =
  "The cell's gateway has applied its orders, but its agent can't sync the gateway's credentials: its apply of ExternalSecret afk-gateway-credentials (in the cell's namespace) is refused, most often because External Secrets' webhook isn't answering (AFK-5819). The gateway keeps the credentials Secret afk-gateway-credentials already holds, so its routes, revocations and the kill switch still reach it, but every credential new to it is refused, and a session whose route needs one goes out without it. Read why on the `gateway:` lines of the cell agent's log (deployment afk-cell-agent in the cell's namespace), beside the error here, then the External Secrets operator's webhook pods and their Service. `credentialsWaiting`, where its agent says it, counts the credentials its routes need that the Secret doesn't hold: with none, a refusal reads bad only once it has lasted 30 minutes (AFK-8614). Once an apply passes this group reads good.";

const QUIET_RUNBOOK =
  "The cell's agent hasn't polled its hub, so its gateway is taking no orders either, and the kill switch counts it reached only once its gateway serves the stopped orders. A dead agent writes no `gateway:` lines: read the agent pod's status and events (deployment afk-cell-agent in the cell's namespace, `kubectl describe pod`), then its log from before it stopped. Once it polls again this group reads as its gateway stands.";

/**
 * The alert poll's readings: one group per gateway cell, each a cell not
 * forgotten whose agent reported a gateway to this process, or that already
 * has a group (a hub's restart empties this record, never the store).
 *
 * - **Quiet:** a cell the store last saw `BEHIND_MS` or more ago reads bad,
 *   whatever its agent's version: a dead agent takes no orders either.
 * - **Behind:** bad once it is `BEHIND_MS` behind, with its agent's error.
 * - **Not syncing:** current, but its agent has reported an error at every
 *   poll for `BEHIND_MS` (AFK-5918): bad, worded as its credentials not
 *   syncing, until a report with no error. Where its agent says nothing is
 *   short beside a credentials' apply refused (AFK-8614), good until
 *   `UNSYNCED_QUIET_MS`, since no credential waits.
 * - **Current**, or behind for less than that: good.
 * - **Unknown:** an agent too old to say what it applied, or none heard in
 *   this process yet, gives no reading, so the cells' upgrade after a hub
 *   release wakes nobody.
 */
export function gatewayBehindReadings(
  cellList: Cell[],
  isGatewayCell: (cellId: string) => boolean,
  known: Set<string>,
  now = Date.now(),
): AlertReading[] {
  const out: AlertReading[] = [];
  for (const cell of cellList) {
    const groupKey = gatewayBehindGroupKey(cell.id);
    if (!isGatewayCell(cell.id) && !known.has(groupKey)) continue;
    const seen = cell.lastSeenAt ? Date.parse(cell.lastSeenAt) : NaN;
    if (Number.isFinite(seen) && now - seen >= BEHIND_MS) {
      out.push({
        groupKey,
        label: `${cell.name}'s agent last seen at ${hhmm(seen)}`,
        bad: true,
        details: { cell: cell.name, lastSeenAt: cell.lastSeenAt, quietMinutes: Math.floor((now - seen) / 60_000), runbook: QUIET_RUNBOOK },
      });
      continue;
    }
    const s = gatewayState(cell.id);
    if (!s) continue;
    if (s.current) {
      // Current, but its agent reporting an error at every poll: its credentials' sync refused (AFK-5918).
      // With nothing short, no credential waits on it, so only a refusal that lasts reads bad (AFK-8614).
      const threshold = s.credentialsShort === 0 ? UNSYNCED_QUIET_MS : BEHIND_MS;
      if (s.error && s.errorSince !== null && now - s.errorSince >= threshold) {
        out.push({
          groupKey,
          label: `${cell.name}'s gateway credentials not syncing since ${hhmm(s.errorSince)}`,
          bad: true,
          details: {
            cell: cell.name,
            since: new Date(s.errorSince).toISOString(),
            unsyncedMinutes: Math.floor((now - s.errorSince) / 60_000),
            thresholdMinutes: threshold / 60_000,
            ...(s.credentialsShort !== null ? { credentialsWaiting: s.credentialsShort } : {}),
            error: s.error,
            runbook: UNSYNCED_RUNBOOK,
          },
        });
        continue;
      }
      out.push({ groupKey, label: `${cell.name}'s gateway has applied its orders`, bad: false, details: { cell: cell.name } });
      continue;
    }
    const bad = now - s.since >= BEHIND_MS;
    out.push({
      groupKey,
      label: bad ? `${cell.name}'s gateway behind its orders since ${hhmm(s.since)}` : `${cell.name}'s gateway is applying its orders`,
      bad,
      details: {
        cell: cell.name,
        since: new Date(s.since).toISOString(),
        behindMinutes: Math.floor((now - s.since) / 60_000),
        thresholdMinutes: BEHIND_MS / 60_000,
        error: s.error,
        ...(s.rejected.length > 0 ? { rejected: s.rejected.map(rejectedWords) } : {}),
        ...(bad ? { runbook: BEHIND_RUNBOOK } : {}),
      },
    });
  }
  return out;
}

/** The `gateway_behind` source on its product, made once per process; a source someone disabled stays disabled. */
const made = new Map<string, Promise<boolean>>();
export function ensureGatewayBehindSource(slug = process.env.AFK_CELL_DISK_PRODUCT ?? "afk"): Promise<boolean> {
  let p = made.get(slug);
  if (!p) {
    p = (async () => {
      const { upsertAlertSource } = await import("../store/bound/alert-poll");
const { listProducts } = await import("../store/bound/products");
      const product = (await listProducts("active")).find((x) => x.slug === slug);
      if (!product) return false;
      await upsertAlertSource({ productId: product.id, kind: "gateway_behind", label: GATEWAY_BEHIND_SOURCE_LABEL });
      return true;
    })();
    // Not made, or failed: tried again at the next poll that reports a gateway.
    p.then((ok) => void (ok || made.delete(slug)), () => void made.delete(slug));
    made.set(slug, p);
  }
  return p;
}

/** Forget a cell's orders: for tests, and a forgotten cell. */
export function forgetGatewayApplied(cellId?: string): void {
  if (cellId) cells.delete(cellId);
  else cells.clear();
}
