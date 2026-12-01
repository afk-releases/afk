import { formatDistanceStrict } from "date-fns/formatDistanceStrict";
import type { CellGateway, Sent } from "./cells/gateway-applied-types";

/**
 * Which cells the kill switch's stop has reached (AFK-1710, AFK-3229): what
 * its gateway step waits on. A guardrail file, so a change to what the step
 * waits on is read by the Security lead; the record it reads is kept in
 * `cells/gateway-applied.ts`, which decides nothing.
 *
 * A cell is reached once its gateway serves stopped orders that a poll sent
 * at or after the engagement. Sent is not reached: a cell whose gateway can't
 * take its orders (AFK-1707's ConfigMap over the limit) would otherwise count
 * as stopped at its next poll, while its gateway still lets every request
 * through. Written is not reached either: the agent writes the config, and
 * each replica loads it only once its kubelet syncs its volumes, which in
 * AFK-1933's case was 56 s apart. So where the agent says what every Ready
 * replica serves (AFK-2972), that is read; where it doesn't, what it applied.
 *
 * The orders' time is the newest poll that sent them (`sentAt`), never when
 * they were first built: a poll in flight at the engagement builds stopped
 * orders stamped before it, and every poll after builds the same orders,
 * which keep that first stamp. Those later polls began after the stop, so
 * what they sent saw it.
 *
 * A quiet cell counts too (AFK-2339): one the hub knows runs a gateway, by
 * its agent's last report in this process at any age or by the config its
 * agent last said (`cells.gateway_config`, which a hub restart keeps), whose
 * agent hasn't reported in the last minute. Its gateway keeps its last
 * orders, so it isn't reached until its agent polls again and reports the
 * stop, however long that takes: only forgetting the cell stops it counting.
 */

/**
 * A gateway cell whose agent hasn't reported in the last minute, as the
 * engagement found it: when its agent was last seen, and where the hub
 * refuses its agent, sending it nothing (`refusedChart`), the chart it runs
 * and the one this hub serves.
 */
export interface QuietCell {
  id: string;
  lastSeenAt: string | null;
  refused: { runs: string | null; serves: string } | null;
}

/** A gateway cell and its record, null where none was kept in this process. */
export interface GatewayView {
  id: string;
  record: Readonly<CellGateway> | null;
  /** Where its agent was quiet at the engagement (AFK-2339). */
  quiet?: QuietCell | null;
}

/**
 * The orders a cell's gateway stands on, and by which reading: `served`, what
 * every Ready replica serves, where its agent says so; `applied`, what its
 * agent wrote, where it doesn't. A null digest is none: an agent that can't
 * say what every replica serves, or has applied nothing, behind since
 * `nullSince`. Null where its agent hasn't reported.
 */
export interface GatewayStanding {
  by: "served" | "applied";
  digest: string | null;
  nullSince: number | null;
}

/** Which orders a cell's gateway stands on, for the kill switch's step and for `gatewayState` alike. */
export function gatewayStanding(record: Readonly<CellGateway> | null): GatewayStanding | null {
  const applied = record?.applied;
  if (!applied) return null;
  if (applied.served !== undefined) return { by: "served", digest: applied.served?.digest ?? null, nullSince: applied.servedNullSince ?? null };
  return { by: "applied", digest: applied.digest, nullSince: applied.nullSince };
}

export interface GatewayReach {
  /** The cells not reached, each with why where it is known. */
  notReached: { id: string; why: string | null }[];
  /** The cells read by what their agent applied, as their agent says nothing of their replicas. */
  byApplied: string[];
}

function lastSent(sent: readonly Sent[], digest: string): Sent | null {
  for (let i = sent.length - 1; i >= 0; i--) if (sent[i].digest === digest) return sent[i];
  return null;
}

/**
 * Why a quiet cell isn't reached: the hub refuses its agent, or how long
 * before (or after) the switch was engaged at `since` it was last seen. A
 * duration between the two, never a clock time, since the server's zone
 * isn't the reader's and the note is kept (AFK-8973).
 */
export function quietWhy(q: QuietCell, since: number): string {
  if (q.refused) return `this hub refuses its agent, which runs afk-cell ${q.refused.runs ?? "a chart it doesn't name"}, below the ${q.refused.serves} it serves`;
  if (!q.lastSeenAt) return "its agent never seen";
  const seen = Date.parse(q.lastSeenAt);
  return `its agent last seen ${formatDistanceStrict(seen, since)} ${seen <= since ? "before" : "after"} the switch was engaged`;
}

/** Of `cells`, each one its stop at `since` hasn't reached, and which were read by what was applied. */
export function gatewayReach(cells: GatewayView[], since: number): GatewayReach {
  const notReached: GatewayReach["notReached"] = [];
  const byApplied: string[] = [];
  for (const { id, record, quiet } of cells) {
    const s = gatewayStanding(record);
    const on = s?.digest ? lastSent(record?.sent ?? [], s.digest) : null;
    const reached = !!on?.stopped && on.sentAt >= since;
    // A quiet cell is read by nothing until its agent reports the stop.
    if (s?.by !== "served" && (reached || !quiet)) byApplied.push(id);
    if (reached) continue;
    if (quiet) {
      notReached.push({ id, why: quietWhy(quiet, since) });
      continue;
    }
    const error = record?.applied?.error ?? null;
    const why = !s?.digest
      ? s?.by === "served"
        ? "its agent can't say what every replica serves"
        : "its agent reports no applied orders"
      : (error ?? (s.by === "served" ? "a replica serves orders from before the stop" : null));
    notReached.push({ id, why });
  }
  return { notReached, byApplied };
}

/** A cell not reached as the step's note names it: its id, and why where known. */
export const notReachedLine = (c: GatewayReach["notReached"][number]) => (c.why ? `${c.id} (${c.why})` : c.id);
