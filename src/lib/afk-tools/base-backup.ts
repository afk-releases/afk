import { z } from "zod";
import { kubeAs, type Ran } from "../delivery/exec";
import type { AfkResult, AfkRun, AfkTool } from "./types";

/**
 * `take-base-backup` (AFK-12382): one base backup of the hub's afk-pg, taken
 * now, for the day a nightly fails. Declared on the hub's own step, as afk-pg's
 * backup taker (deploy/cluster-base/pg-backup-taker.yaml), whose Role creates,
 * gets and lists Backups in the hub's namespace and whose admission policy
 * admits only the Backup this makes:
 *
 * - **Named for the hour**, `afk-pg-taken-<UTC YYYYMMDDHH>`: a second take in
 *   the same hour meets AlreadyExists, so two callers reading at once make one
 *   base, and the name is never one CloudNativePG's schedule takes as its own
 *   slot's (`afk-pg-nightly-<YYYYMMDDHHMMSS>`), which it would adopt or skip.
 * - **As ScheduledBackup afk-pg-nightly takes it**: Cluster afk-pg, the
 *   barman-cloud plugin, on the primary, labelled as that schedule's child, so
 *   the backup reader counts it and the schedule waits for it to end.
 * - **Refused while a base runs**: any Backup of afk-pg whose phase is neither
 *   completed nor failed, the empty phase of one just made included, as
 *   CloudNativePG's IsDone reads it.
 *
 * The installation's Ops policy says when it may be used; the tool never does.
 */

export const TAKEN_CLUSTER = "afk-pg";
export const TAKEN_SCHEDULE = "afk-pg-nightly";
const PLUGIN = "barman-cloud.cloudnative-pg.io";
const DONE = new Set(["completed", "failed"]);

type Kube = (args: string[], input?: string) => Promise<Ran>;

/** The Backup's name for the hour `now` is in, UTC. */
export function takenName(now: Date): string {
  return `${TAKEN_CLUSTER}-taken-${now.toISOString().slice(0, 13).replace(/\D/g, "")}`;
}

/** The Backup a take makes at `now`: exactly what the taker's admission policy admits. */
export function takenBackup(namespace: string, now: Date) {
  return {
    apiVersion: "postgresql.cnpg.io/v1",
    kind: "Backup",
    metadata: { name: takenName(now), namespace, labels: { "cnpg.io/scheduled-backup": TAKEN_SCHEDULE } },
    spec: { cluster: { name: TAKEN_CLUSTER }, method: "plugin", pluginConfiguration: { name: PLUGIN }, target: "primary" },
  };
}

interface ListedBackup {
  metadata?: { name?: string; creationTimestamp?: string };
  spec?: { cluster?: { name?: string } };
  status?: { phase?: string; startedAt?: string };
}

/** afk-pg's Backups that haven't ended, as `kubectl get backups -o json` lists them. */
export function unfinished(items: ListedBackup[]): ListedBackup[] {
  return items.filter((b) => b.spec?.cluster?.name === TAKEN_CLUSTER && !DONE.has(b.status?.phase ?? ""));
}

/** afk-pg's Backups in `namespace` as `k` lists them, or why they couldn't be read. */
async function listBackups(k: Kube, namespace: string): Promise<ListedBackup[] | AfkResult> {
  const listed = await k(["-n", namespace, "get", "backups.postgresql.cnpg.io", "-o", "json"]);
  if (!listed.ok) return { code: listed.code ?? 1, out: `afk-pg's Backups couldn't be read, so nothing was taken: ${listed.out.slice(-500)}` };
  try {
    return (JSON.parse(listed.stdout) as { items?: ListedBackup[] }).items ?? [];
  } catch {
    return { code: 1, out: "afk-pg's Backups read as no list, so nothing was taken" };
  }
}

/** What a create that failed says: a base this hour already standing, or why it failed. */
function notMade(made: Ran, name: string): AfkResult {
  if (/AlreadyExists|already exists/.test(made.out)) return { code: 1, out: `refused: ${name} already stands, a base taken this hour, so nothing more was taken` };
  return { code: made.code ?? 1, out: `making ${name} failed: ${made.out.slice(-500)}` };
}

/** One take, with `k` reaching the step's namespace as the taker. */
export async function takeBase(k: Kube, namespace: string, now: Date): Promise<AfkResult> {
  const items = await listBackups(k, namespace);
  if (!Array.isArray(items)) return items;
  const running = unfinished(items);
  if (running.length) {
    const said = running.map((b) => `${b.metadata?.name} (${b.status?.phase || "no phase yet"}, ${b.status?.startedAt ? `started ${b.status.startedAt}` : `made ${b.metadata?.creationTimestamp ?? "at an unread time"}`})`);
    return { code: 1, out: `refused: a base of afk-pg is under way, so nothing was taken: ${said.join("; ")}` };
  }
  const backup = takenBackup(namespace, now);
  const made = await k(["create", "-f", "-"], JSON.stringify(backup));
  if (!made.ok) return notMade(made, backup.metadata.name);
  return {
    code: 0,
    out: `made Backup ${backup.metadata.name} in ${namespace}: a base of afk-pg by the barman-cloud plugin on the primary, as ${TAKEN_SCHEDULE} takes it. CloudNativePG runs it now; the backups alert reads it as it runs and ends.`,
  };
}

export const takeBaseBackup: AfkTool<Record<string, never>> = {
  name: "take-base-backup",
  summary:
    "Takes one base backup of afk-pg now, as ScheduledBackup afk-pg-nightly takes it (the barman-cloud plugin, on the primary), named afk-pg-taken-<UTC hour>; refused while any base of afk-pg runs, or where one was taken this hour.",
  config: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>,
  needs: "kubernetes",
  credential: "scoped",
  helm: true,
  args: () => ({}),
  describe: () => ["makes Backup afk-pg-taken-<UTC YYYYMMDDHH> for Cluster afk-pg in the step's namespace, unless a base of afk-pg is under way"],
  async run(r: AfkRun<Record<string, never>>): Promise<AfkResult> {
    return kubeAs({ context: r.place.context!, credential: r.place.credential }, (k) => takeBase(k, r.place.namespace!, new Date()));
  },
};
