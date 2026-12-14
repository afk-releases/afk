import { z } from "zod";
import { kubeAs } from "../delivery/exec";
import { type Call, clusterBar, firstRefusal, healthy, type Kube, PG_CLUSTER, type PgCluster, readCluster, rounds, seconds, WAITS, type Waits } from "./pg-cluster";
import { arg, type AfkResult, type AfkRun, type AfkTool } from "./types";

/**
 * `restart-pg-replica` (AFK-14112): deletes one replica's pod of the hub's
 * afk-pg, so CloudNativePG makes it again with a new address, as afk-pg's
 * replica restarter (deploy/cluster-base/pg-replica-tools.yaml), whose Role
 * deletes pods afk-pg-1 and afk-pg-2 and gets Cluster afk-pg alone. Only on
 * the user's yes, as `pg-cluster.ts` says.
 */

/** The instances other than `instance` that read not ready, as a refusal, or null. */
function othersDown(c: PgCluster, instance: string): string | null {
  const down = (c.status?.instanceNames ?? []).filter((n) => n !== instance && !healthy(c).includes(n));
  if (!down.length) return null;
  return `${down.join(" and ")} ${down.length === 1 ? "reads" : "read"} not ready, so a delete now could leave afk-pg with no instance serving`;
}

/** Why `instance`'s pod may not be deleted at `c`, or null. */
export function restartRefusal(c: PgCluster, instance: string): string | null {
  const { currentPrimary, targetPrimary, instanceNames = [] } = c.status ?? {};
  return firstRefusal([
    () => clusterBar(c),
    () => ([currentPrimary, targetPrimary].includes(instance) ? `${instance} is afk-pg's primary, whose pod this never deletes` : null),
    () => (instanceNames.includes(instance) ? null : `${instance} is no instance of Cluster ${PG_CLUSTER} (${instanceNames.join(", ") || "none listed"})`),
    () => othersDown(c, instance),
  ]);
}

/** Reads the Cluster `waits` apart until `instance` has left the ready ones and come back: the operator's status lags the delete. */
async function readyAgain(k: Kube, namespace: string, instance: string, waits: Waits): Promise<{ ok: boolean; said: string }> {
  let left = false;
  let last: PgCluster | string = "";
  const ready = (c: PgCluster) => `${healthy(c).join(", ") || "none"} ready, primary ${c.status?.currentPrimary}`;
  for (let round = 0; round < rounds(waits); round++) {
    await waits.sleep(waits.everyMs);
    last = await readCluster(k, namespace);
    if (typeof last === "string") continue;
    if (left && healthy(last).includes(instance)) return { ok: true, said: `${PG_CLUSTER} reads ${instance} ready again (${ready(last)})` };
    left ||= !healthy(last).includes(instance);
  }
  const at = typeof last === "string" ? last : ready(last);
  return { ok: false, said: `${PG_CLUSTER} didn't read ${instance} ready again within ${seconds(waits)}s${left ? "" : ", nor ever read it gone"}: ${at}. Read afk-pg's own log (pod ${instance}) for why.` };
}

/** One restart of `instance`, with `k` reaching the step's namespace as the restarter; `apply` false reads and says. */
export async function restartReplica({ k, namespace, apply, waits = WAITS }: Call, instance: string): Promise<AfkResult> {
  const c = await readCluster(k, namespace);
  if (typeof c === "string") return { code: 1, out: `${c}, so nothing was deleted` };
  const refused = restartRefusal(c, instance);
  if (refused) return { code: 1, out: `refused: ${refused}. Nothing was deleted.` };
  if (!apply) return { code: 0, out: `would delete pod ${instance} in ${namespace}, a replica of ${PG_CLUSTER} (primary ${c.status!.currentPrimary}); a dry run, nothing deleted. apply deletes it, on the user's yes.` };
  // --wait=false: kubectl's wait for the pod to go is a watch, which the restarter can't make.
  const deleted = await k(["-n", namespace, "delete", "pod", instance, "--wait=false"]);
  if (!deleted.ok) return { code: deleted.code ?? 1, out: `deleting pod ${instance} failed: ${deleted.out.slice(-500)}` };
  const back = await readyAgain(k, namespace, instance, waits);
  return { code: back.ok ? 0 : 1, out: `deleted pod ${instance} in ${namespace}\n${back.said}` };
}

const INSTANCE = "afk-pg-[0-9]{1,3}";

export const restartPgReplica: AfkTool<Record<string, never>> = {
  name: "restart-pg-replica",
  summary:
    "Deletes one replica's pod of afk-pg, so CloudNativePG makes it again with a new address, and waits for it to read ready; refused for the primary, while a switchover or a reconciliation pause stands, or while another instance reads not ready. A dry run unless apply, which asks the user.",
  config: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>,
  needs: "kubernetes",
  credential: "scoped",
  helm: true,
  args: () => ({
    instance: arg("string", "The replica whose pod goes: afk-pg-1 or afk-pg-2, never the primary", { required: true, pattern: INSTANCE }),
    apply: arg("boolean", "Delete the pod, rather than say what would happen", { ask: true }),
  }),
  describe: () => ["deletes one replica's pod of Cluster afk-pg in the step's namespace and waits up to 180s for it to read ready; never the primary's"],
  async run(r: AfkRun<Record<string, never>>): Promise<AfkResult> {
    const instance = String(r.args.instance ?? "");
    if (!new RegExp(`^${INSTANCE}$`).test(instance)) return { code: 1, out: `instance ${instance || "(none)"} names no instance of ${PG_CLUSTER}` };
    return kubeAs({ context: r.place.context!, credential: r.place.credential }, (k) => restartReplica({ k, namespace: r.place.namespace!, apply: r.args.apply === true }, instance));
  },
};
