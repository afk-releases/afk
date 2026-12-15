import type { ClockSpec } from "./clock";
import type { AlertReading } from "./store/alert-poll";
import { growthWords } from "./disk-growth";
import { HUB_PG_SILENT_MS, hubPgStream, hubPgStreamReading, readHubPgStream, type HubPgStreamState } from "./hub-pg-stream";
import { log } from "./log";
import { ensureHubWideSource } from "./ops-home";

/**
 * The hub's afk-pg disks, watched (AFK-2740). From the cutover the board's
 * database is the hub's afk-pg, on volumes that hold only their size: a full
 * data volume stops the board's writes, and a full WAL volume stops Postgres.
 *
 * CloudNativePG's pods take no sidecar and its exporter says nothing of the
 * filesystem, so the kubelet's volume stats are read instead, by the reader
 * `afk-pg-disk` (`deploy/hub/chart/templates/pg-disk.yaml`): a pod of its
 * own whose service account alone may `get nodes/stats`
 * (`deploy/cluster-base/pg-disk-reader.yaml`), and which answers afk's
 * server only with each instance's two volumes. So afk's server takes no
 * right beyond its namespace, and no exec where afk-pg runs. The chart names
 * it as `AFK_HUB_PG_DISK_URL`; the hub's leader reads it every
 * {@link HUB_PG_DISK_SWEEP_MS} into two groups on the `hub_pg_disk` source,
 * one per volume, each the fullest instance's, bad from
 * {@link HUB_PG_DISK_ALERT_PCT}.
 *
 * A reader that stops answering is a reading too (AFK-2339): once the sweep
 * has had nothing from it for {@link HUB_PG_DISK_SILENT_MS}, both groups read
 * bad, so a missing binding or a refused kubelet can't pass as room to spare.
 *
 * The same reader answers for OpenBao's raft disk (AFK-9854), claim
 * `data-openbao-0` in namespace openbao, as a third group on the source,
 * {@link OPENBAO_DISK_GROUP_KEY}, which reads bad and silent alike. A full
 * one refuses OpenBao's writes, and every session start writes a token there.
 *
 * The same sweep reads the primary's replication slots (AFK-14059), the
 * fourth group, `hub-pg-stream.ts`'s, which reads a replica that has stopped
 * streaming before the WAL its slot holds fills the WAL volume.
 */

/** How full, in percent of what Postgres may use, a volume may get before the ops manager is woken. */
export const HUB_PG_DISK_ALERT_PCT = 80;
export const HUB_PG_DISK_SWEEP_MS = 5 * 60_000;
/** How long the reader may say nothing before its silence reads bad: the bound the slots' read shares (AFK-14059). */
export const HUB_PG_DISK_SILENT_MS = HUB_PG_SILENT_MS;
/** The `hub_pg_disk` source's label on its product, naming the disks it reads (AFK-9854) and afk-pg's replicas, whose streaming it reads too (AFK-14059, AFK-14175). */
export const HUB_PG_DISK_SOURCE_LABEL = "The hub's afk-pg and OpenBao disks, and afk-pg's replicas";
/** Its labels before, oldest first: before it read OpenBao's disk, and before it read the replicas. A source made under either is renamed in place, keeping its settings and groups. */
export const HUB_PG_DISK_SOURCE_WAS = ["The hub's afk-pg disks", "The hub's afk-pg and OpenBao disks"] as const;

export type PgVolumeKind = "data" | "wal";
export const PG_VOLUME_KINDS: readonly PgVolumeKind[] = ["data", "wal"];

/** One volume as the kubelet counts it. */
export interface PgVolume {
  instance: string;
  usedBytes: number;
  availableBytes: number;
  capacityBytes: number;
}

/** What the sweep keeps: since when it has run, each kind's fullest volume and OpenBao's at their last answer, and why the last read of each failed. */
export interface HubPgDiskState {
  startedAt: string;
  volumes: Partial<Record<PgVolumeKind, { volume: PgVolume; at: string }>>;
  error: string | null;
  /** OpenBao's raft disk, its pod in `instance` (AFK-9854). */
  openbao?: { volume: PgVolume; at: string };
  openbaoError?: string | null;
}

/** The group's key for a kind of volume. */
export const hubPgDiskGroupKey = (kind: PgVolumeKind) => `hub-pg-disk:${kind}`;
/** OpenBao's raft disk's group on the same source (AFK-9854). */
export const OPENBAO_DISK_GROUP_KEY = "hub-pg-disk:openbao";

/**
 * Percent of what Postgres can use: it runs as non-root, so ext4's reserve is
 * never its to fill. Used against used plus available, as df's Use% counts.
 */
export const pgVolumePercent = (v: PgVolume) => Math.ceil((v.usedBytes / Math.max(1, v.usedBytes + v.availableBytes)) * 100);

const gb = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`;
/** OpenBao's disk holds megabytes, so below a gigabyte it is said in them. */
const size = (bytes: number) => (bytes < 2 ** 30 ? `${(bytes / 2 ** 20).toFixed(1)} MB` : gb(bytes));

const isBytes = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

function readVolume(instance: unknown, v: unknown): PgVolume | null {
  if (typeof instance !== "string" || !v || typeof v !== "object") return null;
  const { usedBytes, availableBytes, capacityBytes } = v as Record<string, unknown>;
  if (!isBytes(usedBytes) || !isBytes(availableBytes) || !isBytes(capacityBytes) || usedBytes + availableBytes <= 0) return null;
  return { instance, usedBytes, availableBytes, capacityBytes };
}

/** Each kind's fullest volume in what the reader answered; a kind none of its instances carries is absent. */
export function fullestVolumes(body: unknown): Partial<Record<PgVolumeKind, PgVolume>> {
  const out: Partial<Record<PgVolumeKind, PgVolume>> = {};
  const instances = (body as { instances?: unknown } | null)?.instances;
  if (!Array.isArray(instances)) return out;
  for (const i of instances) {
    if (!i || typeof i !== "object") continue;
    for (const kind of PG_VOLUME_KINDS) {
      const v = readVolume((i as Record<string, unknown>).name, (i as Record<string, unknown>)[kind]);
      if (v && (!out[kind] || pgVolumePercent(v) > pgVolumePercent(out[kind]))) out[kind] = v;
    }
  }
  return out;
}

/** OpenBao's raft disk in what the reader answered, or why it couldn't read it. */
export function openbaoVolume(body: unknown): { volume: PgVolume } | { error: string } {
  const o = (body as { openbao?: unknown } | null)?.openbao as Record<string, unknown> | undefined;
  if (!o || typeof o !== "object") return { error: "the reader named no OpenBao volume" };
  if (typeof o.error === "string") return { error: o.error };
  const volume = readVolume(o.name, o.data);
  return volume ? { volume } : { error: "the reader named no OpenBao volume" };
}

const hub = globalThis as unknown as { __afkHubPgDisk?: HubPgDiskState };

/** The sweep's state; null before it has run. */
export const hubPgDisk = (): HubPgDiskState | null => hub.__afkHubPgDisk ?? null;

/**
 * The last outcome of the compaction of `session_events`' indexes
 * (`event-compaction.ts`, AFK-8755): a build done, a skip for room or for a
 * backup, or a failure. The data group's details carry it, so whoever reads
 * the disk's alert reads what the clock last did about it.
 */
export interface CompactionNote {
  at: string;
  line: string;
}

const compaction = globalThis as unknown as { __afkEventCompaction?: CompactionNote };

export function noteCompaction(line: string, now = new Date()): void {
  compaction.__afkEventCompaction = { at: now.toISOString(), line };
}

export const compactionNote = (): CompactionNote | null => compaction.__afkEventCompaction ?? null;

/** Read the reader once and keep what it says; what it doesn't say keeps its last answer, to read as silence once that is old. */
export async function readHubPgDisk(
  url = process.env.AFK_HUB_PG_DISK_URL,
  now = new Date(),
  fetchImpl: typeof fetch = fetch,
): Promise<HubPgDiskState> {
  const state: HubPgDiskState = hub.__afkHubPgDisk ?? { startedAt: now.toISOString(), volumes: {}, error: null };
  const at = now.toISOString();
  let error: string | null = null;
  let openbaoError: string | null = null;
  try {
    if (!url) throw new Error("no reader is named");
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(20_000) });
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    // Each part says why it failed in its place (AFK-9854), so afk-pg's failure leaves OpenBao's reading standing.
    const bao = openbaoVolume(body);
    if ("volume" in bao) state.openbao = { volume: bao.volume, at };
    // A reader from before AFK-9854 names no OpenBao part, and where it failed whole, says why once.
    else openbaoError = typeof body?.error === "string" && !("openbao" in body) ? body.error : body ? bao.error : `the reader answered ${res.status}`;
    if (!res.ok || typeof body?.error === "string") throw new Error(typeof body?.error === "string" ? body.error : `the reader answered ${res.status}`);
    const fullest = fullestVolumes(body);
    for (const kind of PG_VOLUME_KINDS) {
      const volume = fullest[kind];
      if (volume) state.volumes[kind] = { volume, at };
    }
    const missing = PG_VOLUME_KINDS.filter((k) => !fullest[k]);
    if (missing.length > 0) error = `the reader named no ${missing.join(" or ")} volume`;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    if (openbaoError === null && state.openbao?.at !== at) openbaoError = error;
  }
  state.error = error;
  state.openbaoError = openbaoError;
  hub.__afkHubPgDisk = state;
  return state;
}

/** After a grow of either volume: what to read, and what the delivery does where a disk won't grow attached (AFK-4798, AFK-9571). */
const GROW_THEN_READ =
  ` ${growthWords("storePool")} The delivery itself waits for each instance's claim to reach the size. Where one doesn't within minutes, that disk grows only while detached, and the delivery detaches it (deploy/hub/pg_grow.py): each such instance down alone until no VolumeAttachment holds its disks, replicas first, the primary only after a switchover, with failover paused meanwhile. Its change set says it may restart afk-pg's instances one at a time, so it waits for the approval the Ops policy gives a restart of the board's database. Once it has delivered, read each instance's claim (\`status.capacity\`) and this group's size at its next reading. Where the delivery failed, its output names the claims still short and, where afk-pg's reconciliation was left paused, the instance that holds down. The next \`hub\` delivery finishes the grow and lifts a pause left on, except where afk-pg has one instance: there the pause holds the board's database down, so no delivery can start, and a person with the cluster's credentials lifts it by hand (\`kubectl annotate cluster afk-pg cnpg.io/reconciliationLoop-\` in the hub's namespace), as the output says. Either way, what it read is that pool's row in the installation's table of how its disks grow.`;

/** What the ops manager does about each volume, carried on its group (exported for disk-growth.test.ts). */
export const RUNBOOK: Record<PgVolumeKind, string> = {
  data:
    "afk-pg's data volume (PVC afk-pg-N in the hub's namespace) holds the board's database. A full one stops the board's writes. Almost all of it is session_events, partitioned by month: read what grew with pg_total_relation_size over its partitions, through the restore drill's reads or a person's psql. Then grow `postgres.storage` in the installation's hub values (afk-deploy hub/values.yaml) by a `hub` delivery, on the user's card. CloudNativePG resizes each instance's claim." +
    GROW_THEN_READ +
    " Record retention (AFK-1063) gives no room while it keeps at least 3 months. The clock `session_events index compaction` (src/lib/event-compaction.ts, AFK-8755) rebuilds each closed month's indexes compact, 05:00-07:00 UTC, Monday to Saturday, once the month is two days closed, and only with room for each index on both volumes: `compaction` here is its last outcome, and a skip for room ends once `postgres.storage` grows.",
  wal:
    "afk-pg's WAL volume (PVC afk-pg-N-wal in the hub's namespace) holds pg_wal. A full one stops Postgres. WAL piling up usually means archiving is stuck: read the barman-cloud plugin's log on the primary and the cluster's ContinuousArchiving condition (`kubectl get cluster afk-pg -o yaml`), and a replication slot holding WAL back. Where it's simply too small for the write rate, grow `postgres.walStorage` in the installation's hub values (afk-deploy hub/values.yaml) by a `hub` delivery, on the user's card." +
    GROW_THEN_READ,
};

/** What the ops manager does about OpenBao's raft disk, carried on its group (AFK-9854; exported for disk-growth.test.ts). */
export const OPENBAO_RUNBOOK =
  "OpenBao's raft disk (PVC data-openbao-0 in namespace openbao) holds its raft log, its data and up to two local raft snapshots. A full one refuses OpenBao's writes, and every session start writes a token there, so session starts stop, the ops manager's wakes among them. It grows by a `hub` delivery: set AFK_OPENBAO_STORAGE in the installation's hub.env (afk-deploy hub/hub.env) to the larger size, which install.sh passes as OpenBao's `server.dataStorage.size`; a size below the claim's is refused before anything changes, and so is a delivery that grows afk-pg's disks too, so each grow fits the delivery's hour. The delivery patches the claim and waits for it to grow attached. Where it doesn't within 5 minutes, it scales StatefulSet openbao to 0 until no VolumeAttachment holds the disk and the volume reads the size, then back to 1, and waits for openbao-0 to read ready, which the chart's probe reads as unsealed (deploy/hub/openbao_grow.py). Its change set says that it may restart OpenBao, stopping session starts for at most 15 minutes, so it waits for the approval the Ops policy gives a restart of the secret store. Then it makes StatefulSet openbao again around the running pod (`kubectl delete --cascade=orphan`, then helm), so its claim template carries the size for a claim made again. " +
  growthWords("systemPool") +
  " Once it has delivered, read the claim (`status.capacity`) and this group's size at its next reading. Where the delivery failed, its output names what the claim and its VolumeAttachment read, OpenBao was started again, and the next `hub` delivery finishes the grow. Either way, what it read is the system pool's row in the installation's table of how its disks grow.";

const SILENT_RUNBOOK =
  "The reader is Deployment afk-pg-disk in the hub's namespace (deploy/hub/chart/templates/pg-disk.yaml). It lists afk-pg's pods and reads each one's kubelet at its host's port 10250 (/stats/summary), verifying the kubelet against the cluster's CA. Its log says why it failed. A 403 from the kubelet means the ClusterRoleBinding afk-pg-disk is missing: it comes with the cluster-base bundle (deploy/cluster-base/pg-disk-reader.yaml), by a `hub-bundle` delivery. A 403 listing pods means its Role in the namespace is missing. Until it answers, nobody knows how full afk-pg's disks are.";

const OPENBAO_SILENT_RUNBOOK =
  "The reader is Deployment afk-pg-disk in the hub's namespace (deploy/hub/chart/templates/pg-disk.yaml). It gets pod openbao-0 in namespace openbao for its node and reads that node's kubelet at port 10250 (/stats/summary). `error` says why it failed, and its log says it too. A 403 getting the pod means its Role afk-pg-disk in namespace openbao is missing, which a `hub` delivery makes. A 403 from the kubelet means the ClusterRoleBinding afk-pg-disk is missing: it comes with the cluster-base bundle (deploy/cluster-base/pg-disk-reader.yaml), by a `hub-bundle` delivery. Where openbao-0 isn't running, read OpenBao's own state first: its seal group (`openbao-watch`) and `kubectl -n openbao get pods`. Until it answers, nobody knows how full OpenBao's raft disk is.";

/** OpenBao's raft disk as a group: bad from the threshold, or once the reader has said nothing of it for too long (AFK-9854). */
function openbaoReading(state: HubPgDiskState, now: Date): AlertReading | null {
  const last = state.openbao;
  if (last && now.getTime() - Date.parse(last.at) <= HUB_PG_DISK_SILENT_MS) {
    const v = last.volume;
    const percent = pgVolumePercent(v);
    return {
      groupKey: OPENBAO_DISK_GROUP_KEY,
      label: `OpenBao's raft disk ${percent}% full`,
      bad: percent >= HUB_PG_DISK_ALERT_PCT,
      details: {
        pod: v.instance,
        percent,
        threshold: HUB_PG_DISK_ALERT_PCT,
        used: size(v.usedBytes),
        free: size(v.availableBytes),
        size: size(v.capacityBytes),
        usedBytes: v.usedBytes,
        availableBytes: v.availableBytes,
        capacityBytes: v.capacityBytes,
        readAt: last.at,
        runbook: OPENBAO_RUNBOOK,
      },
    };
  }
  const since = last?.at ?? state.startedAt;
  if (now.getTime() - Date.parse(since) < HUB_PG_DISK_SILENT_MS) return null;
  return {
    groupKey: OPENBAO_DISK_GROUP_KEY,
    label: `OpenBao's raft disk unread since ${since.slice(0, 16).replace("T", " ")} UTC`,
    bad: true,
    details: { lastReadAt: last?.at ?? null, error: state.openbaoError ?? null, runbook: OPENBAO_SILENT_RUNBOOK },
  };
}

/** The alert poll's readings: one group per volume, OpenBao's raft disk's among them, bad from the threshold, or bad once the reader has been silent too long. */
export function hubPgDiskReadings(state: HubPgDiskState | null = hubPgDisk(), now: Date = new Date()): AlertReading[] {
  if (!state) return [];
  const out: AlertReading[] = [];
  for (const kind of PG_VOLUME_KINDS) {
    const name = kind === "data" ? "data" : "WAL";
    const last = state.volumes[kind];
    if (last && now.getTime() - Date.parse(last.at) <= HUB_PG_DISK_SILENT_MS) {
      const v = last.volume;
      const percent = pgVolumePercent(v);
      out.push({
        groupKey: hubPgDiskGroupKey(kind),
        label: `The hub's afk-pg ${name} disk ${percent}% full`,
        bad: percent >= HUB_PG_DISK_ALERT_PCT,
        details: {
          instance: v.instance,
          percent,
          threshold: HUB_PG_DISK_ALERT_PCT,
          used: gb(v.usedBytes),
          free: gb(v.availableBytes),
          size: gb(v.capacityBytes),
          readAt: last.at,
          ...(kind === "data" ? { compaction: compactionNote() } : {}),
          runbook: RUNBOOK[kind],
        },
      });
      continue;
    }
    const since = last?.at ?? state.startedAt;
    if (now.getTime() - Date.parse(since) < HUB_PG_DISK_SILENT_MS) continue;
    out.push({
      groupKey: hubPgDiskGroupKey(kind),
      label: `The hub's afk-pg ${name} disk unread since ${since.slice(0, 16).replace("T", " ")} UTC`,
      bad: true,
      details: { lastReadAt: last?.at ?? null, error: state.error, runbook: SILENT_RUNBOOK },
    });
  }
  const bao = openbaoReading(state, now);
  if (bao) out.push(bao);
  return out;
}

/** The `hub_pg_disk` source's readings: the disks', then whether afk-pg's replicas stream, where the sweep has read the slots (AFK-14059). */
export function hubPgReadings(now: Date = new Date(), state: HubPgDiskState | null = hubPgDisk(), streamState: HubPgStreamState | null = hubPgStream()): AlertReading[] {
  const stream = hubPgStreamReading(streamState, now);
  return [...hubPgDiskReadings(state, now), ...(stream ? [stream] : [])];
}

/** The `hub_pg_disk` source on the product that holds afk's hub-wide sources (`ops-home.ts`), its old label renamed first; a source someone disabled stays disabled. */
export function ensureHubPgDiskSource(): Promise<boolean> {
  return ensureHubWideSource("hub_pg_disk", HUB_PG_DISK_SOURCE_LABEL, async (productId) => {
    const { renameAlertSource } = await import("./store/bound/alert-poll");
    for (const was of HUB_PG_DISK_SOURCE_WAS) await renameAlertSource(productId, "hub_pg_disk", was, HUB_PG_DISK_SOURCE_LABEL);
  });
}

/** The sweep's clock, a hub leader's, where the chart names the reader. */
export const hubPgDiskClock: ClockSpec = {
  name: "hub afk-pg disk sweep",
  everyMs: HUB_PG_DISK_SWEEP_MS,
  first: "now",
  on: "hub",
  enabled: () => !!process.env.AFK_HUB_PG_DISK_URL && !process.env.VITEST,
  tick: async (now) => {
    // Made once per process; tried again at the next tick where it failed.
    await ensureHubPgDiskSource().catch((e) => log.warn("hub-pg-disk", "hub afk-pg disk: its alert source", e));
    const state = await readHubPgDisk(process.env.AFK_HUB_PG_DISK_URL, now);
    if (state.error) log.warn("hub-pg-disk", `hub afk-pg disk: ${state.error}`);
    if (state.openbaoError && state.openbaoError !== state.error) log.warn("hub-pg-disk", `OpenBao's raft disk: ${state.openbaoError}`);
    // Whether afk-pg's replicas stream, from the primary's slots (AFK-14059).
    const { replicaSlots } = await import("./store/bound/replication-slots");
    const stream = await readHubPgStream(replicaSlots, now);
    if (stream.error) log.warn("hub-pg-disk", `afk-pg's replication slots: ${stream.error}`);
  },
};
