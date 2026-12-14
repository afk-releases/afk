import type { Ran } from "../delivery/exec";

/**
 * What afk's two tools for the hub's afk-pg read of Cluster afk-pg, and the
 * refusals both make (AFK-14112): `pg-replica.ts`'s restart-pg-replica and
 * `pg-slot.ts`'s remake-pg-slot. Each is declared on the hub's own step and
 * runs only on the user's yes: `apply`, an ask argument, makes a call act,
 * and a call without it reads and says what it would do, changing nothing.
 * The installation's Ops policy says when either may be called; the tools
 * never do.
 */

export const PG_CLUSTER = "afk-pg";
export const CLUSTER = "clusters.postgresql.cnpg.io";
const PAUSE = "cnpg.io/reconciliationLoop";

export type Kube = (args: string[], input?: string) => Promise<Ran>;

/** Cluster afk-pg as the tools read it. */
export interface PgCluster {
  metadata?: { annotations?: Record<string, string> };
  spec?: { instances?: number; replicationSlots?: { highAvailability?: { enabled?: boolean; slotPrefix?: string } } };
  status?: { currentPrimary?: string; targetPrimary?: string; instanceNames?: string[]; instancesStatus?: Record<string, string[]> };
}

/** How long and how often the tools wait on what the operator does. */
export interface Waits {
  /** How long each wait lasts, in reads `everyMs` apart. */
  forMs: number;
  everyMs: number;
  sleep: (ms: number) => Promise<void>;
}

/** One call as the tools act on it: `k` reaching the step's namespace as the tool's identity, and whether the user said yes (`apply`). */
export interface Call {
  k: Kube;
  namespace: string;
  apply: boolean;
  waits?: Waits;
}

export const WAITS: Waits = { forMs: 180_000, everyMs: 5_000, sleep: (ms) => new Promise((done) => setTimeout(done, ms)) };

/** How many reads a wait makes. */
export const rounds = (w: Waits) => Math.max(1, Math.ceil(w.forMs / w.everyMs));

/** Cluster afk-pg in `namespace`, or why it couldn't be read. */
export async function readCluster(k: Kube, namespace: string): Promise<PgCluster | string> {
  const got = await k(["-n", namespace, "get", CLUSTER, PG_CLUSTER, "-o", "json"]);
  if (!got.ok) return `Cluster ${PG_CLUSTER} couldn't be read: ${got.out.slice(-500)}`;
  try {
    return JSON.parse(got.stdout) as PgCluster;
  } catch {
    return `Cluster ${PG_CLUSTER} read as no object`;
  }
}

export const healthy = (c: PgCluster) => c.status?.instancesStatus?.healthy ?? [];
const paused = (c: PgCluster) => c.metadata?.annotations?.[PAUSE] === "disabled";
export const seconds = (w: Waits) => Math.round(w.forMs / 1000);

/** The first refusal `checks` give, in order, or null: each check runs only once those before it passed. */
export function firstRefusal(checks: (() => string | null)[]): string | null {
  for (const check of checks) {
    const why = check();
    if (why) return why;
  }
  return null;
}

/** Why the operator's state bars an act now (a pause, a switchover under way), or null. */
export function clusterBar(c: PgCluster): string | null {
  const { currentPrimary, targetPrimary } = c.status ?? {};
  return firstRefusal([
    () => (paused(c) ? `Cluster ${PG_CLUSTER} carries ${PAUSE}: disabled, so the operator acts on nothing until it is lifted` : null),
    () => (currentPrimary ? null : `Cluster ${PG_CLUSTER} names no current primary`),
    () => (targetPrimary && targetPrimary !== currentPrimary ? `Cluster ${PG_CLUSTER} is switching its primary from ${currentPrimary} to ${targetPrimary}` : null),
  ]);
}

