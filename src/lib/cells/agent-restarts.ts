import type { AlertReading } from "../store/alert-poll";
import { objectOf, readFields, type Fields } from "@/lib/wire-read";
import type { Cell, CellAgentEnd, CellAgentPod } from "./types";

/**
 * Each cell's agent restarting in a loop, watched (AFK-5351). On 5 Nov 2026
 * Dev Squad's cell agent was OOM-killed five times in six minutes, each time
 * afk's checks started (AFK-5344), and no alert group read bad: every landing
 * in the cell failed as "its cell's agent restarted while it ran", and its Do
 * tried again, which killed the agent again.
 *
 * The cell's agent reads its own pod at every hello and says it
 * (`agentPod`): how often the kubelet has restarted its container, how the
 * instance before this one ended, and its memory limit. A group turns bad
 * from that pod record alone, never from a history: one hello after the hub
 * restarts reads the cell again. A self-upgrade or a fence delivery makes a
 * fresh pod, whose count starts at 0, so neither turns a group bad. Once bad,
 * the group's stored state holds it bad until the newest agent start is past
 * the window (AFK-12621), in whatever pod: an eviction or a delivery that
 * replaces the pod mid-loop resets the count, not the loop. The hub keeps the
 * last record per cell in this process, which each hub install wipes, and
 * the agent starts it heard for the details, for the newest start that holds
 * a bad group bad and for the outages a start's refusals fall in
 * (AFK-12358), and an `agent_restarts` source on the hub's own product reads
 * them into one alert group per cell.
 *
 * Each record that changes from the last the store holds for the cell is
 * kept there too, a week (`keepAgentPod`, AFK-12928), so the restarts read
 * across a hub install and the pod's replacement: what the Ops policy's
 * Runbook asks of the 24 hours before a `hub` delivery, read with
 * `query_history` over `cell_agent_pods`.
 */

/** Restarts of the agent's container, with the instance before this one started within {@link RESTART_WINDOW_MS}, that read bad. */
export const AGENT_RESTARTS_BAD = 2;
/** The window the instance before this one must have started in, and the newest start must fall in to hold a bad group bad. */
export const RESTART_WINDOW_MS = 30 * 60_000;
/**
 * A record older than this says nothing. An agent says hello at least every
 * 10 minutes; one that has gone quiet is `gateway_behind`'s to tell, and a
 * record kept past a window would read an old loop as live.
 */
const STALE_MS = RESTART_WINDOW_MS;
/** How many of the starts it heard the hub keeps per cell, for the details. */
const STARTS_KEPT = 10;

/** The `agent_restarts` source's label on its product. */
export const AGENT_RESTARTS_SOURCE_LABEL = "Cells' agents' restarts";

/** The alert group's key for a cell's agent. */
export const agentRestartsGroupKey = (cellId: string) => `agent-restarts:${cellId}`;

const POD = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const ISO = (v: unknown) => (typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v)) ? v : null);
const whole = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1_000_000 ? v : null);
const memory = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : null);

const END = {
  reason: (v) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 80) : null),
  exitCode: (v) => (typeof v === "number" && Number.isInteger(v) && v >= -255 && v <= 255 ? v : null),
  startedAt: ISO,
  finishedAt: ISO,
} satisfies Fields<CellAgentEnd>;

/** An agent's per-minute peaks (AFK-12618), each a minute's start and its bytes; anything else dropped. The newest 200 at most: the agent says 180 (`OWN_MEMORY_MINUTES` in cell-agent/agent.mts), so a hello saying more is cut, with room for a later agent to keep a little more. */
function peaksOf(v: unknown): { at: string; bytes: number }[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v
    .slice(-200)
    .map((p) => objectOf(p))
    .flatMap((p) => (p && ISO(p.at) && typeof p.bytes === "number" && Number.isSafeInteger(p.bytes) && p.bytes >= 0 ? [{ at: p.at as string, bytes: p.bytes }] : []));
}

const AGENT_POD = {
  pod: (v) => v as string,
  startedAt: (v) => v as string,
  restarts: whole,
  lastEnd: (v) => (objectOf(v) ? readFields(END, v) : null),
  limitBytes: memory,
  peaks: peaksOf,
} satisfies Fields<CellAgentPod>;

/** A hello's `agentPod` (AFK-5351): absent, or not a pod's name and a start, it says nothing. */
export function readAgentPod(v: unknown): CellAgentPod | undefined {
  const o = objectOf(v);
  if (!o || typeof o.pod !== "string" || !POD.test(o.pod) || !ISO(o.startedAt)) return undefined;
  return readFields(AGENT_POD, o);
}

interface Kept {
  record: CellAgentPod;
  at: number;
  /** The agent starts this process heard, newest last, each with when it was first heard: the details, the newest start that holds a bad group bad (AFK-12621), and the outages a start's refusals fall in (AFK-12358). */
  heard: { startedAt: string; at: number }[];
}

const g = globalThis as unknown as { __afkCellAgentPods?: Map<string, Kept> };
const cells: Map<string, Kept> = (g.__afkCellAgentPods ??= new Map());

/** What a cell's agent says of its own pod, at a hello. */
export function agentPodReported(cellId: string, record: CellAgentPod, at = Date.now()): void {
  const heard = [...(cells.get(cellId)?.heard ?? [])];
  if (!heard.some((h) => h.startedAt === record.startedAt)) heard.push({ startedAt: record.startedAt, at });
  cells.set(cellId, { record, at, heard: heard.slice(-STARTS_KEPT) });
}

/**
 * Which of a cell's agents a refusal dated `at` (the cell's clock, ms) came
 * under (AFK-12358): the start of the newest agent this process had heard
 * say hello before it, so two refusals with the same answer fall in one
 * outage of the agent's, however the controller's retries moved their dates,
 * and one after an agent came back and went again falls in another. A
 * refusal its cell reports only once the next agent has said hello still
 * falls under the agent before. Null where none was heard before it.
 */
export function agentOutageOf(cellId: string, at: number): string | null {
  const heard = cells.get(cellId)?.heard ?? [];
  let under: string | null = null;
  for (const h of heard) if (h.at <= at) under = h.startedAt;
  return under;
}

/** What a cell's agent last said of its own pod, and when; null where this process hasn't heard it (AFK-12618). */
export function agentPodOf(cellId: string): { record: CellAgentPod; at: number } | null {
  const k = cells.get(cellId);
  return k ? { record: k.record, at: k.at } : null;
}

/** The memory limit a cell's agent said within the window, in bytes: what a staging build's agent is held to (AFK-12618); null where it said none lately. */
export function agentLimitOf(cellId: string, now = Date.now()): number | null {
  const k = cells.get(cellId);
  return k && now - k.at <= STALE_MS ? k.record.limitBytes : null;
}

const mib = (bytes: number) => `${Math.round(bytes / 2 ** 20)} MiB`;
const hhmm = (iso: string) => `${new Date(Date.parse(iso)).toISOString().slice(11, 16)} UTC`;

const RUNBOOK =
  "The cell's agent (Deployment afk-cell-agent in the cell's namespace) runs every session's pod, check, build and delivery in the cell, and each restart loses the checks and starts it held: a landing then fails as \"its cell's agent restarted while it ran\", and its Do tries again, which can kill the agent again. Read why with `read_cell`: `agent-log` for what it was doing before each end (from an agent carrying AFK-12618's change, the container before the newest restart too, its lines marked `(previous)`), and `pods` for its restarts and last state. An OOM kill (OOMKilled, exit 137) means its container's memory limit, the chart's `agent.memory.limit` value (1Gi in afk's `deploy/cell/chart/values.yaml`): a cell's own values in afk-deploy's cells/<cell>/values.yaml can raise it for that cell alone, delivered by a `<cell>-cell-fence` delivery, and an afk change to the default reaches every cell by the agent's self-upgrade at the first `hub` install that carries it. The way out on 5 Nov 2026 (AFK-5344) was the cell's own values in afk-deploy's cells/<cell>/values.yaml, switching off the feature whose work killed it (keeps then), delivered by a `<cell>-cell-fence` delivery, which replaces the agent's pod. Read every check a feature serves before turning it off by values. Where the restarts began at a `hub` install that moved the afk-cell chart, and each falls in a release build (`release_builds` ending interrupted or failed since the agent's self-upgrade), the release train can't build a fix in that cell, since it builds with the agent it would replace: the way out is a `hub` rollback to the release before, which takes the cell's agent back with it, by the Ops policy's Runbook where it has an entry for it, else on the user's yes. Once bad, this reads ok again only once no start of the agent, in any pod, has fallen in the last 30 minutes: a pod replaced by an eviction, a fence delivery or a `hub` install while it reads bad is a start like a restart, so a fix delivered mid-loop reads ok 30 minutes after its pod started.";

/** A looping agent's label after its cell's name: its restarts, how and when it last ended, and its limit. */
function loopWords(record: Kept["record"]): string {
  const end = record.lastEnd;
  const why = [end?.reason, end?.exitCode !== null && end?.exitCode !== undefined ? `exit ${end.exitCode}` : null].filter(Boolean).join(", ");
  const words = [
    `restarted ${record.restarts} times`,
    `its last end ${why ? `${why} ` : ""}at ${end?.finishedAt ? hhmm(end.finishedAt) : "an unread time"}`,
    ...(record.limitBytes !== null ? [`limit ${mib(record.limitBytes)}`] : []),
  ];
  return words.join("; ");
}

/** The newest start of the agent this process knows of, in any pod: the record's own, or one it heard (AFK-12621). */
function newestStartOf(k: Kept): number {
  return Math.max(Date.parse(k.record.startedAt), ...k.heard.map((h) => Date.parse(h.startedAt)));
}

/**
 * The alert poll's readings: one group per cell whose agent's last hello read
 * its own pod.
 *
 * - **Bad**: the kubelet has restarted the agent's container
 *   {@link AGENT_RESTARTS_BAD} times or more, and the instance before this
 *   one started within {@link RESTART_WINDOW_MS}, so it was itself a restart
 *   and two fell inside the window.
 * - **Held bad** (AFK-12621): the group's last reading was bad (`wasBad`, the
 *   alert store's state, so a hub restart keeps it) and the newest agent
 *   start, heard by this process or in the record, falls within the window,
 *   whatever pod it was in and however few restarts that pod counts.
 * - **Ok** otherwise.
 * - No reading where the agent couldn't read its pod, sent no record (an
 *   agent from before AFK-5351), or last said hello past the window.
 */
export function agentRestartsReadings(cellList: Cell[], wasBad: (groupKey: string) => boolean, now = Date.now()): AlertReading[] {
  const out: AlertReading[] = [];
  for (const cell of cellList) {
    const k = cells.get(cell.id);
    if (!k || now - k.at > STALE_MS || k.record.restarts === null) continue;
    const { record } = k;
    const restarts = record.restarts!;
    const end = record.lastEnd;
    const prevStart = end?.startedAt ? Date.parse(end.startedAt) : NaN;
    const looping = restarts >= AGENT_RESTARTS_BAD && now - prevStart <= RESTART_WINDOW_MS;
    const groupKey = agentRestartsGroupKey(cell.id);
    const newestStart = newestStartOf(k);
    const held = !looping && wasBad(groupKey) && now - newestStart <= RESTART_WINDOW_MS;
    const details = {
      cell: cell.name,
      pod: record.pod,
      restarts,
      startedAt: record.startedAt,
      lastEnd: end,
      limit: record.limitBytes === null ? null : mib(record.limitBytes),
      startsHeard: k.heard.map((h) => h.startedAt),
      threshold: AGENT_RESTARTS_BAD,
      windowMinutes: RESTART_WINDOW_MS / 60_000,
      readAt: new Date(k.at).toISOString(),
    };
    if (looping) {
      out.push({ groupKey, label: `${cell.name}'s agent ${loopWords(record)}`, bad: true, details: { ...details, runbook: RUNBOOK } });
      continue;
    }
    if (held) {
      const label = `${cell.name}'s agent started again at ${hhmm(new Date(newestStart).toISOString())}, within 30 minutes of its last loop of restarts`;
      out.push({ groupKey, label, bad: true, details: { ...details, newestStart: new Date(newestStart).toISOString(), runbook: RUNBOOK } });
      continue;
    }
    out.push({ groupKey, label: `${cell.name}'s agent: ${restarts} restart${restarts === 1 ? "" : "s"} in its pod, not ${AGENT_RESTARTS_BAD} within 30 minutes`, bad: false, details });
  }
  return out;
}

/** The `agent_restarts` source on its product, made once per process; a source someone disabled stays disabled. */
const made = new Map<string, Promise<boolean>>();
export function ensureAgentRestartsSource(slug = process.env.AFK_CELL_DISK_PRODUCT ?? "afk"): Promise<boolean> {
  let p = made.get(slug);
  if (!p) {
    p = (async () => {
      const { upsertAlertSource } = await import("../store/bound/alert-poll");
      const { listProducts } = await import("../store/bound/products");
      const product = (await listProducts("active")).find((x) => x.slug === slug);
      if (!product) return false;
      await upsertAlertSource({ productId: product.id, kind: "agent_restarts", label: AGENT_RESTARTS_SOURCE_LABEL });
      return true;
    })();
    // Not made, or failed: tried again at the next hello that reads its pod.
    p.then((ok) => void (ok || made.delete(slug)), () => void made.delete(slug));
    made.set(slug, p);
  }
  return p;
}

/**
 * How long the store keeps a pod record once a newer one superseded it
 * (AFK-12928): the Runbook reads the 24 hours before a `hub` delivery, and a
 * week leaves that read open for days after the delivery.
 */
export const AGENT_PODS_KEPT_MS = 7 * 24 * 3_600_000;
/** How often a hello prunes them: a row kept an hour past the week costs nothing. */
const PRUNE_EVERY_MS = 3_600_000;

/** What this process last kept per cell, as a key of the fields compared, and when it last pruned. */
const kg = globalThis as unknown as { __afkCellAgentPodsKept?: { last: Map<string, string>; prunedAt: number } };
const kept = (kg.__afkCellAgentPodsKept ??= { last: new Map(), prunedAt: 0 });

/** A pod record as the store keeps it, heard at `at`. */
function podRow(cellId: string, record: CellAgentPod & { restarts: number }, at: number) {
  const end = record.lastEnd;
  return {
    cellId,
    pod: record.pod,
    startedAt: record.startedAt,
    restarts: record.restarts,
    lastReason: end?.reason ?? null,
    lastExitCode: end?.exitCode ?? null,
    lastStartedAt: end?.startedAt ?? null,
    lastFinishedAt: end?.finishedAt ?? null,
    heardAt: new Date(at).toISOString(),
  };
}

/**
 * Keep a cell's pod record in the store where its pod, restart count or last
 * end differs from the cell's newest row there (AFK-12928). A record with no
 * restart count says nothing, as the alert poll reads it, and writes
 * nothing. A record this process already kept sends no statement; it is
 * noted only once its write resolves, so a failed write is tried again at
 * the next hello. Any hello prunes once an hour is up, changed or not, so
 * a hub that runs long beside an unchanging agent still drops rows past the
 * week. Throws where the store does: the hello catches it.
 */
export async function keepAgentPod(cellId: string, record: CellAgentPod, at = Date.now()): Promise<void> {
  if (record.restarts === null) return;
  const row = podRow(cellId, { ...record, restarts: record.restarts }, at);
  const key = JSON.stringify([row.pod, row.restarts, row.lastReason, row.lastExitCode, row.lastStartedAt, row.lastFinishedAt]);
  const changed = kept.last.get(cellId) !== key;
  const due = at - kept.prunedAt >= PRUNE_EVERY_MS;
  if (!changed && !due) return;
  const { keepCellAgentPod, pruneCellAgentPods } = await import("../store/bound/cell-agent-pods");
  if (changed) {
    await keepCellAgentPod(row);
    kept.last.set(cellId, key);
  }
  if (!due) return;
  await pruneCellAgentPods(new Date(at - AGENT_PODS_KEPT_MS).toISOString());
  kept.prunedAt = at;
}

/** Forget a cell's record, and what this process kept of it: for tests, and a forgotten cell. */
export function forgetAgentPods(cellId?: string): void {
  if (cellId) {
    cells.delete(cellId);
    kept.last.delete(cellId);
  } else {
    cells.clear();
    kept.last.clear();
    kept.prunedAt = 0;
  }
}
