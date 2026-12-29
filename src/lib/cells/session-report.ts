import { objectOf, readFields, type Fields } from "@/lib/wire-read";
import { readResized } from "./cluster";
import { log } from "../log";
import { LEARNED_PERCENTILE, PREEMPTOR_KINDS, SESSION_PODS_MAX } from "./types";
import type { CellOomKill, CellPodEnd, CellPodEnds, CellPoolReport, CellPreemptor, CellPoolsReport, CellSessionReport, GatewayPending, GatewayRejected, GatewayReplicaMemory, GatewayServed, GatewayTrade, PodEndReason } from "./types";

type Budget = CellSessionReport["budget"];
type Sandbox = CellSessionReport["sandboxes"][number];
type Gateway = NonNullable<CellSessionReport["gateway"]>;

const count = (v: unknown) => Math.max(0, Math.floor(Number(v) || 0));
/** Whether `v` is a whole number from `least` to `most`. */
const whole = (v: unknown, least: number, most: number) => typeof v === "number" && Number.isInteger(v) && v >= least && v <= most;
const bytes = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
/** A Kubernetes node's name. */
const NODE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

/** A client pool (AFK-1292): what one node holds for sessions, its most nodes, and the nodes it has now. */
const POOL = {
  nodeBytes: bytes,
  mostNodes: count,
  nodes: (v) => (Array.isArray(v) ? v.filter((n): n is string => typeof n === "string" && NODE.test(n)).slice(0, 200) : []),
} satisfies Fields<CellPoolReport>;

const poolOf = (v: unknown): CellPoolReport | undefined => (objectOf(v) ? readFields(POOL, v) : undefined);

/** Its client pools (AFK-1292): the burst pool, and the steady one where the chart sizes one. */
const POOLS = {
  burst: poolOf,
  steady: poolOf,
} satisfies Fields<CellPoolsReport>;

const BUDGET = {
  memoryBytes: (v) => v as number,
  reserveBytes: (v) => (typeof v === "number" ? v : 0),
  overheadBytes: (v) => (typeof v === "number" && v > 0 ? Math.floor(v) : undefined),
  overheadMillis: (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined),
  // No burst pool, no pools: the hub admits by `memoryBytes`.
  pools: (v): CellPoolsReport | undefined => {
    const p = objectOf(v) ? readFields(POOLS, v) : undefined;
    return p?.burst ? { ...p, burst: p.burst } : undefined;
  },
} satisfies Fields<Budget>;

/** A word off the wire, cut to a line of at most `most` characters: empty where none. */
const line = (v: unknown, most: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, most) : "");

/** Its pod stuck on an image or a crash loop (AFK-9570): the container and the kubelet's reason, which it needs, and since when. */
const stuckOf = (v: unknown): Sandbox["stuck"] => {
  const o = objectOf(v);
  if (!o) return undefined;
  const container = line(o.container, 63);
  const reason = line(o.reason, 63);
  if (!container || !reason) return undefined;
  const since = typeof o.since === "string" && o.since.length <= 40 && !Number.isNaN(Date.parse(o.since)) ? o.since : null;
  return { container, reason, message: line(o.message, 600), since };
};

/** A session's Sandbox; its pool, node and wait for a node (AFK-1292), or for room (AFK-2627), and whether no node there could take it (AFK-7391), why its pod was refused (AFK-4374), and what its pod is stuck on (AFK-9570), only where the agent sent them. */
const SANDBOX = {
  session: (v) => v as string,
  job: (v) => String(v ?? ""),
  mode: (v): Sandbox["mode"] => (v === "Suspended" ? "Suspended" : "Running"),
  memoryBytes: (v) => Number(v) || 0,
  warm: (v) => (v === true ? true : undefined),
  pool: (v) => (v === "burst" || v === "steady" ? v : undefined),
  node: (v) => (v === null ? null : typeof v === "string" && NODE.test(v) ? v : undefined),
  waiting: (v) => (v === "node" || v === "room" ? v : undefined),
  // A pod no node there could take (AFK-7391).
  nowhere: (v) => (v === true ? true : undefined),
  // Why its pod was refused (AFK-4374), cut to a line.
  refused: (v) => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim().slice(0, 300) : undefined),
  refusedAt: (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined),
  refusedDisk: (v) => (v === true ? true : undefined),
  stuck: stuckOf,
} satisfies Fields<Sandbox>;

const DIGEST = /^[0-9a-f]{64}$/;
const name = (v: unknown) => (typeof v === "string" && v.length > 0 && v.length <= 253 ? v : undefined);

/** One thing its config waits on (AFK-2972): a host or a credential, and whose route it is. */
const PENDING = {
  host: name,
  credential: name,
  client: name,
  account: (v) => (v === null ? null : name(v)),
  product: name,
  job: (v) => (v === "" ? "" : name(v)),
} satisfies Fields<GatewayPending>;

const SERVED = {
  digest: (v) => v as string,
  pending: (v) =>
    (Array.isArray(v) ? v : [])
      .filter((p) => objectOf(p))
      .slice(0, 500)
      .map((p) => readFields(PENDING, p))
      .filter((p) => p.host || p.credential),
} satisfies Fields<GatewayServed>;

const POD = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const ISO = (v: unknown) => (typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v)) ? v : null);
const memory = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : null);

/** A gateway replica's memory (AFK-6687). */
const REPLICA = {
  pod: (v) => v as string,
  workingSetBytes: memory,
  limitBytes: memory,
  oomKilledAt: ISO,
} satisfies Fields<GatewayReplicaMemory>;

/** A listener Envoy rejected on a replica (AFK-10349): the agent has cut out any regex, and its reason is cut to a line here too. */
const REJECTED = {
  replica: (v) => v as string,
  listener: (v) => v as string,
  reason: (v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 300) : ""),
} satisfies Fields<GatewayRejected>;

/** A Roles Anywhere trade failing in the cell (AFK-15210): its words cut to a line, and only where it names a key, words and a time. */
const TRADE = {
  credential: (v) => v as string,
  account: name,
  why: (v) => line(v, 300),
  since: (v) => v as string,
  live: (v) => v === true,
} satisfies Fields<GatewayTrade>;

/**
 * The most failing trades the hub reads from one report (AFK-15210). A cell
 * trades once for each client and Roles Anywhere account its pools hold
 * (`claudeAccountKey`), and every hub afk serves holds a handful of such
 * accounts, so 200 is far past any real report. It bounds what a runaway or
 * hostile agent's report costs the hub's memory, which keeps every cell's
 * trades in process. A trade past it holds nothing, so the hub logs how
 * many it dropped rather than dropping them unsaid.
 */
export const TRADES_KEPT = 200;

function readTrades(v: unknown[]): GatewayTrade[] {
  const valid = v.filter((t) => {
    const o = objectOf(t);
    return !!o && name(o.credential) !== undefined && line(o.why, 300) !== "" && ISO(o.since) !== null;
  });
  if (valid.length > TRADES_KEPT) log.warn("cells", `a gateway report named ${valid.length} failing Roles Anywhere trades: the first ${TRADES_KEPT} are kept, and ${valid.length - TRADES_KEPT} dropped hold nothing`);
  return valid.slice(0, TRADES_KEPT).map((t) => readFields(TRADE, t));
}

/**
 * Its gateway (AFK-1000), what it last applied (AFK-1710): a sha256 digest,
 * and an error cut to a line; and what every replica serves (AFK-2972), null
 * while unknown, absent where the agent can't say, so its sessions aren't held.
 */
const GATEWAY = {
  host: (v) => v as string,
  applied: (v) => (v === null || (typeof v === "string" && DIGEST.test(v)) ? v : undefined),
  error: (v) => (typeof v === "string" && v ? v.replace(/\s+/g, " ").slice(0, 300) : undefined),
  // Beside a credentials' apply refused, how many credentials wait (AFK-8614); absent from an agent from before it.
  credentialsShort: (v) => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100_000 ? v : undefined),
  served: (v) => {
    if (v === null) return null;
    const s = objectOf(v);
    return s && typeof s.digest === "string" && DIGEST.test(s.digest) ? readFields(SERVED, s) : undefined;
  },
  // The listeners Envoy rejected (AFK-10349); absent from an agent from before it.
  rejected: (v) =>
    Array.isArray(v)
      ? v
          .filter((r) => {
            const o = objectOf(r);
            return typeof o?.replica === "string" && POD.test(o.replica) && name(o.listener) !== undefined;
          })
          .slice(0, 20)
          .map((r) => readFields(REJECTED, r))
      : undefined,
  // Each Roles Anywhere trade failing (AFK-15210); absent from an agent from before it, which holds nothing.
  trades: (v) => (Array.isArray(v) ? readTrades(v) : undefined),
  // Each running replica's memory (AFK-6687); absent from an agent from before it.
  replicas: (v) =>
    Array.isArray(v)
      ? v
          .filter((r) => typeof objectOf(r)?.pod === "string" && POD.test(objectOf(r)!.pod as string))
          .slice(0, 20)
          .map((r) => readFields(REPLICA, r))
      : undefined,
} satisfies Fields<Gateway>;

/**
 * The most Sandboxes of a cell's report the hub reads, and judges each poll.
 * A cell keeps an open todo's Do's Sandbox until the todo closes, and any
 * other's for hours after it ends (AFK-5153); before that it kept a
 * conversation's 14 days, and Dev Squad's held 605 on 2 Nov 2026.
 */
export const SANDBOXES_KEPT = 2000;

const REPORT = {
  budget: (v) => readFields(BUDGET, v),
  sandbox: (v) => (typeof v === "string" && /^[a-z0-9]([a-z0-9.-]{0,61}[a-z0-9])?$/.test(v) ? v : null),
  evals: (v) => (typeof v === "string" && /^[a-z0-9]([a-z0-9.-]{0,61}[a-z0-9])?$/.test(v) ? v : null),
  server: (v) => (typeof v === "string" ? v : ""),
  gateway: (v) => {
    const g = objectOf(v);
    return g && typeof g.host === "string" && /^[a-z0-9.-]{1,253}$/.test(g.host) ? readFields(GATEWAY, g) : null;
  },
  sandboxes: (v) => {
    const all = (v as unknown[]).filter((s) => typeof objectOf(s)?.session === "string").map((s) => readFields(SANDBOX, s));
    // Running ones first (AFK-4339): one past the cap gets no verdict, so its
    // pod outlives its session and holds the namespace's quota.
    return [...all.filter((s) => s.mode === "Running"), ...all.filter((s) => s.mode !== "Running")].slice(0, SANDBOXES_KEPT);
  },
  warm: (v) =>
    Array.isArray(v)
      ? v
          .filter((w) => w && typeof w.clientId === "string" && typeof w.pool === "string" && /^warm-[a-z0-9-]{1,40}$/.test(w.pool))
          .slice(0, 100)
          .map((w) => ({ clientId: w.clientId as string, pool: w.pool as string, ready: count(w.ready), total: count(w.total) }))
      : undefined,
  oomKills: (v) => (Array.isArray(v) && v.length > 0 ? oomKillsOf(v) : undefined),
  fence: (v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((x) => x.slice(0, 80)).slice(0, 8) : undefined),
  placement: (v) => (v === "kubernetes" ? ("kubernetes" as const) : undefined),
  resized: readResized,
  queueDepth: (v) => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 100 ? v : undefined),
  learnedPercentile: (v) => (whole(v, LEARNED_PERCENTILE.least, LEARNED_PERCENTILE.most) ? (v as number) : undefined),
  pods: (v) =>
    Array.isArray(v)
      ? v
          .filter((q) => typeof objectOf(q)?.clientId === "string" && whole(q.limit, 1, SESSION_PODS_MAX) && whole(q.used, 0, SESSION_PODS_MAX))
          .slice(0, 100)
          .map((q) => ({ clientId: q.clientId as string, limit: q.limit as number, used: q.used as number }))
      : undefined,
  // Counted here, whatever the agent says of it; the hub warns once per cell (AFK-4375).
  pastCap: (_v, body) => {
    const n = (body.sandboxes as unknown[]).filter((s) => typeof objectOf(s)?.session === "string").length;
    return n > SANDBOXES_KEPT ? n : undefined;
  },
} satisfies Fields<CellSessionReport>;

/**
 * A cell agent's report of its sessions (AFK-639), as its poll's body says it,
 * read through a table of every key it declares (AFK-2014), so nothing else
 * of the body reaches the hub: a well-formed report, or none, since an agent
 * from before sends none. Its warm pools (AFK-966) and what its fence refuses
 * (AFK-1070) are kept only where the agent sent them, because an agent that
 * sends no `warm` is one the hub must order no warm pools. A sandboxed cell
 * (AFK-1135) says which runtime, and what each pod costs beyond its limits.
 * A cell sized by node (AFK-1292) says each pool's nodes, and each Sandbox's
 * pool, node and wait for one, which the hub admits by. Its sessions' OOM
 * kills (AFK-1291) are each a session, a container and when. Its gateway
 * says what it last applied (AFK-1710).
 */
export function sessionReport(v: unknown): CellSessionReport | undefined {
  const r = objectOf(v);
  const budget = objectOf(r?.budget);
  if (!r || !budget || typeof budget.memoryBytes !== "number" || !Array.isArray(r.sandboxes)) return undefined;
  return readFields(REPORT, r);
}

function oomKillsOf(v: unknown[]): CellOomKill[] {
  const bytes = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : null);
  return v
    .map((k) => k as Partial<CellOomKill> | null)
    .filter((k): k is CellOomKill => !!k && typeof k.session === "string" && typeof k.container === "string" && /^[a-z0-9-]{1,63}$/.test(k.container) && typeof k.at === "string" && !Number.isNaN(Date.parse(k.at)))
    .slice(0, 100)
    .map((k) => ({ session: k.session, container: k.container, at: new Date(k.at).toISOString(), limitBytes: bytes(k.limitBytes), exitCode: typeof k.exitCode === "number" && Number.isInteger(k.exitCode) ? k.exitCode : null }));
}

const POD_END_REASONS: readonly PodEndReason[] = ["evicted", "oom_killed", "preempted", "node_lost", "deleted"];

/** One pod's end (AFK-2624), or null where any part of it is malformed. */
const POD_END = {
  key: (v) => (typeof v === "string" && /^[A-Za-z0-9._:/-]{1,200}$/.test(v) ? v : ""),
  session: (v) => (typeof v === "string" && /^[0-9a-f-]{36}$/.test(v) ? v : ""),
  reason: (v) => (POD_END_REASONS.includes(v as PodEndReason) ? (v as PodEndReason) : ("" as PodEndReason)),
  at: (v) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : ""),
  limitBytes: (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : null),
  message: podEndMessage,
  preemptor: podEndPreemptor,
} satisfies Fields<CellPodEnd>;

/** A preemptor's PriorityClass (AFK-14624): afk's class word, or Kubernetes' own name, never more than a short name. */
const PREEMPTOR_CLASS = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A preemptor as the hub reads one (AFK-14624): absent where the agent sent none, null where it read none, and only its known fields. */
const PREEMPTOR = {
  kind: (v) => (PREEMPTOR_KINDS.includes(v as CellPreemptor["kind"]) ? (v as CellPreemptor["kind"]) : "other"),
  class: (v) => (typeof v === "string" && PREEMPTOR_CLASS.test(v) ? v : null),
  session: (v) => (typeof v === "string" && /^[0-9a-f-]{36}$/.test(v) ? v : undefined),
  job: () => undefined,
  run: (v) => (typeof v === "string" && /^[0-9a-f]{8}$/.test(v) ? v : undefined),
} satisfies Fields<CellPreemptor>;

function podEndPreemptor(v: unknown, body: Record<string, unknown>): CellPreemptor | null | undefined {
  if (!("preemptor" in body)) return undefined;
  return objectOf(v) ? readFields(PREEMPTOR, v) : null;
}

/** The longest kubelet message a pod's end carries (AFK-4213): its words are a line, never a log. */
export const POD_END_MESSAGE_MAX = 300;

/** A pod end's kubelet message as one line, cut at {@link POD_END_MESSAGE_MAX}; null where absent or blank. */
export function podEndMessage(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const line = v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!line) return null;
  return line.length > POD_END_MESSAGE_MAX ? `${line.slice(0, POD_END_MESSAGE_MAX - 1)}…` : line;
}

/** A cell agent's session pods' ends (AFK-2624), read through {@link POD_END}: only whole ones, at most 100. */
export function podEnds(v: unknown): CellPodEnds {
  const ends = Array.isArray(objectOf(v)?.ends) ? (objectOf(v)!.ends as unknown[]) : [];
  return {
    ends: ends
      .filter((e) => objectOf(e))
      .map((e) => readFields(POD_END, e))
      .filter((e) => e.key && e.session && e.reason && e.at)
      .slice(0, 100),
  };
}
