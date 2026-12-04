import type { ClockSpec } from "./clock";
import type { InboxItem } from "./domain/activity";
import type { AlertReading } from "./store/alert-poll";
import { kube, ownNamespace } from "./cells/kube";
import { nudge } from "./live";
import { log } from "./log";
import { makeRules, redactText } from "./redaction";

/**
 * The hub's backups, watched (AFK-5072): afk-pg's nightly base backup,
 * OpenBao's nightly snapshot, and the installation's scheduled export
 * (AFK-10245). A failed night told nobody: OpenBao's of 28
 * Oct 2026 sat Failed for a week before a person's kubectl met it.
 *
 * Read by the reader `afk-backup-reader` (`deploy/hub/chart/templates/backups.yaml`),
 * a pod of its own whose service account may only get Cluster afk-pg and list
 * its Backups in the hub's namespace, and get CronJob openbao-snapshot in
 * `openbao`. So afk's server takes no right beyond its namespace, and reads
 * nothing in `openbao`. The chart names it as `AFK_HUB_BACKUPS_URL`, and the
 * parts it reads as `AFK_HUB_BACKUPS_PARTS`; the hub's leader reads it every
 * {@link HUB_BACKUPS_SWEEP_MS} into one group per part on the `hub_backups`
 * source.
 *
 * - **afk-pg** reads bad where the newest finished Backup of ScheduledBackup
 *   afk-pg-nightly failed, none completed within {@link HUB_BACKUPS_WINDOW_MS},
 *   or the Cluster's ContinuousArchiving or LastBackupSucceeded isn't True.
 *   CloudNativePG sets LastBackupSucceeded False, reason `BackupStarted`, as
 *   each backup starts, so while the newest Backup is unfinished that reads
 *   ok (AFK-5954); a run unfinished past its bound ({@link runBound}) reads bad.
 * - **openbao** reads bad where the CronJob's lastSuccessfulTime is older than
 *   the window. It runs at 02:30 UTC, so a failed night reads bad about two
 *   hours after its run.
 * - **export** reads bad where CronJob afk-export's lastSuccessfulTime is
 *   older than {@link HUB_EXPORT_WINDOW_MS}. Where the hub's values schedule
 *   an export, the chart names it as `AFK_HUB_EXPORT`, and afk's server
 *   reads the CronJob itself, since it sits in the server's own namespace:
 *   no reader, so a cluster with no Cilium, as a local sample's, reads it
 *   too. A hub need have no product with an ops manager, as a local sample
 *   needn't, so while it reads bad the Inbox also lists it to the Admins as
 *   an alert of its own (`hubExportAlert`).
 *
 * A part made within the window with no run yet reads ok. A reader that stops
 * answering is a reading too, as afk-pg's disk reader's is (AFK-2339): once a
 * part has had nothing from it for {@link HUB_BACKUPS_SILENT_MS}, it reads
 * bad, so a missing binding can't pass as a good backup.
 */

export const HUB_BACKUPS_SWEEP_MS = 5 * 60_000;
/** How long the reader may say nothing of a part before its silence reads bad. */
export const HUB_BACKUPS_SILENT_MS = 30 * 60_000;
/** How old the newest good backup or snapshot may be: a night and two hours' grace. */
export const HUB_BACKUPS_WINDOW_MS = 26 * 3_600_000;
/**
 * The least a nightly base backup may run before it reads bad (AFK-5954): a
 * run that stalls within this reads bad at it, whatever the last run took.
 * Four hours, as the bound stood alone until AFK-12278: hours past any base
 * the hub has taken (63 min on 1 Nov 2026, 2 h 47 min at its longest on 28
 * Nov), and still hours ahead of the window.
 */
export const HUB_BACKUPS_RUN_MS = 4 * 3_600_000;
/**
 * How many times the newest completed base's own length a run may take
 * before it reads bad, where that is past {@link HUB_BACKUPS_RUN_MS}
 * (AFK-12278). A base's length follows the store's size, which grows a few
 * percent a night at most, so twice the last one is never reached on pace,
 * and a run that has stalled reads bad by the next morning. One long base
 * raises the next night's bound; the window, {@link HUB_BACKUPS_WINDOW_MS},
 * still reads bad where none completes within it.
 */
export const HUB_BACKUPS_RUN_FACTOR = 2;
/** How old the export's last success may be (AFK-10245): a night, and half a day's grace for a machine that slept through it. */
export const HUB_EXPORT_WINDOW_MS = 36 * 3_600_000;
/** The reason CloudNativePG gives LastBackupSucceeded, False, as a backup starts. */
const BACKUP_STARTED = "BackupStarted";
/** The `hub_backups` source's label on its product. */
export const HUB_BACKUPS_SOURCE_LABEL = "The hub's backups";

export type BackupPart = "afk-pg" | "openbao" | "export";
/** The parts the reader reads; the export the server reads itself. */
export const BACKUP_PARTS: readonly BackupPart[] = ["afk-pg", "openbao"];

/** The group's key for a part. */
export const hubBackupsGroupKey = (part: BackupPart) => `hub-backups:${part}`;

/** One Backup of the nightly ScheduledBackup, as the reader answers it. */
export interface PgBackup {
  name: string;
  phase: string;
  createdAt: string | null;
  startedAt: string | null;
  stoppedAt: string | null;
  error: string | null;
}

export interface PgCondition {
  type: string;
  status: string;
  reason: string | null;
  message: string | null;
}

export interface PgBackupsReading {
  cluster: { createdAt: string | null; conditions: PgCondition[] };
  backups: PgBackup[];
}

export interface SnapshotReading {
  cronJob: { createdAt: string | null; lastScheduleTime: string | null; lastSuccessfulTime: string | null };
}

export interface BackupReadings {
  "afk-pg": PgBackupsReading;
  openbao: SnapshotReading;
  export: SnapshotReading;
}

/** What the sweep keeps: since when it has run, each part's last answer, and why each last read failed. */
export interface HubBackupsState {
  startedAt: string;
  parts: { [P in BackupPart]?: { reading: BackupReadings[P]; at: string } };
  errors: Partial<Record<BackupPart, string>>;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const time = (v: unknown): string | null => {
  const s = str(v);
  return s && Number.isFinite(Date.parse(s)) ? s : null;
};

const RULES = makeRules([]);

/**
 * A string from a status, as a group may carry it: through afk's redaction,
 * every address in it taken out, then cut. A Backup's error is barman's,
 * which can quote the store's path or endpoint and echo a connection's text.
 */
export const plain = (v: unknown, max = 500): string | null => {
  const s = str(v);
  return s ? redactText(s, RULES).text.replace(/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'`<>]+/gi, "<address>").slice(0, max) : null;
};

function readPg(body: unknown): PgBackupsReading | null {
  if (!body || typeof body !== "object") return null;
  const { cluster, backups } = body as Record<string, unknown>;
  if (!cluster || typeof cluster !== "object" || !Array.isArray(backups)) return null;
  const c = cluster as Record<string, unknown>;
  const conditions = (Array.isArray(c.conditions) ? c.conditions : [])
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof (x as Record<string, unknown>).type === "string")
    .map((x) => ({ type: String(x.type), status: String(x.status ?? ""), reason: plain(x.reason, 100), message: plain(x.message) }));
  return {
    cluster: { createdAt: time(c.createdAt), conditions },
    backups: backups
      .filter((b): b is Record<string, unknown> => !!b && typeof b === "object" && typeof (b as Record<string, unknown>).name === "string")
      .map((b) => ({
        name: String(b.name),
        phase: String(b.phase ?? ""),
        createdAt: time(b.createdAt),
        startedAt: time(b.startedAt),
        stoppedAt: time(b.stoppedAt),
        error: plain(b.error),
      })),
  };
}

function readSnapshot(body: unknown): SnapshotReading | null {
  const cronJob = (body as { cronJob?: unknown } | null)?.cronJob;
  if (!cronJob || typeof cronJob !== "object") return null;
  const c = cronJob as Record<string, unknown>;
  return { cronJob: { createdAt: time(c.createdAt), lastScheduleTime: time(c.lastScheduleTime), lastSuccessfulTime: time(c.lastSuccessfulTime) } };
}

/** Each part the reader answered well, and each it said it couldn't read, with why. */
export function readBackupsAnswer(body: unknown): { readings: Partial<BackupReadings>; errors: Partial<Record<BackupPart, string>> } {
  const readings: Partial<BackupReadings> = {};
  const errors: Partial<Record<BackupPart, string>> = {};
  const parts = (body as { parts?: unknown } | null)?.parts;
  if (!parts || typeof parts !== "object") return { readings, errors };
  for (const part of BACKUP_PARTS) {
    const p = (parts as Record<string, unknown>)[part];
    if (p === undefined) continue;
    const said = plain((p as { error?: unknown } | null)?.error);
    if (said) {
      errors[part] = said;
      continue;
    }
    if (part === "afk-pg") {
      const r = readPg(p);
      if (r) readings["afk-pg"] = r;
      else errors[part] = "the reader's answer for afk-pg isn't a Cluster and its Backups";
    } else {
      const r = readSnapshot(p);
      if (r) readings.openbao = r;
      else errors[part] = "the reader's answer for openbao isn't a CronJob";
    }
  }
  return { readings, errors };
}

/** The parts the chart says the reader reads; both where it names none. */
export function backupPartsOf(env = process.env.AFK_HUB_BACKUPS_PARTS): BackupPart[] {
  if (env === undefined) return [...BACKUP_PARTS];
  const named = env.split(/[\s,]+/).filter(Boolean);
  return BACKUP_PARTS.filter((p) => named.includes(p));
}

/** The CronJob the chart names where the export runs on a schedule (AFK-10245); null where it doesn't. */
export const exportCronJob = (env = process.env.AFK_HUB_EXPORT): string | null => (env ? env : null);

/** Every part this hub watches: the reader's, where the chart names one, and the export, where it is scheduled. */
export function watchedParts(env: Record<string, string | undefined> = process.env): BackupPart[] {
  return [...(env.AFK_HUB_BACKUPS_URL ? backupPartsOf(env.AFK_HUB_BACKUPS_PARTS) : []), ...(exportCronJob(env.AFK_HUB_EXPORT) ? (["export"] as const) : [])];
}

/** The parts the sweep has read, well or not: what the alert poll and the Inbox judge. */
export const sweptParts = (state: HubBackupsState | null): BackupPart[] =>
  (["afk-pg", "openbao", "export"] as const).filter((p) => state?.parts[p] !== undefined || state?.errors[p] !== undefined);

/** The export's CronJob as the server reads it from the API server, in its own namespace. */
export async function readExportCronJob(name: string, get = (path: string) => kube().get(path)): Promise<SnapshotReading> {
  const c = await get(`/apis/batch/v1/namespaces/${ownNamespace()}/cronjobs/${name}`);
  if (!c) throw new Error(`CronJob ${name} isn't there`);
  const r = readSnapshot({ cronJob: { createdAt: (c.metadata as { creationTimestamp?: unknown } | undefined)?.creationTimestamp, ...(c.status as object | undefined) } });
  if (!r) throw new Error(`CronJob ${name} answered no CronJob`);
  return r;
}

/** `__afkHubExportAlerting`: whether the export's alert stood at the last read, so the Inbox is nudged only as it comes or goes. */
const hub = globalThis as unknown as { __afkHubBackups?: HubBackupsState; __afkHubExportAlerting?: boolean };

/** The sweep's state; null before it has run. */
export const hubBackups = (): HubBackupsState | null => hub.__afkHubBackups ?? null;

/**
 * Read the reader once, and the export's CronJob where `parts` names it, and
 * keep what they say; a part neither says keeps its last answer, to read as
 * silence once that is old.
 */
export async function readHubBackups(
  url = process.env.AFK_HUB_BACKUPS_URL,
  parts: readonly BackupPart[] = watchedParts(),
  now = new Date(),
  fetchImpl: typeof fetch = fetch,
  readExport: () => Promise<SnapshotReading> = () => readExportCronJob(exportCronJob() ?? "afk-export"),
): Promise<HubBackupsState> {
  const state: HubBackupsState = hub.__afkHubBackups ?? { startedAt: now.toISOString(), parts: {}, errors: {} };
  const at = now.toISOString();
  const errors: Partial<Record<BackupPart, string>> = {};
  const readerParts = parts.filter((p) => BACKUP_PARTS.includes(p));
  if (readerParts.length > 0) {
    try {
      if (!url) throw new Error("no reader is named");
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(20_000) });
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      if (!res.ok) throw new Error(typeof body?.error === "string" ? body.error : `the reader answered ${res.status}`);
      const answer = readBackupsAnswer(body);
      for (const part of readerParts) {
        const reading = answer.readings[part as keyof typeof answer.readings];
        if (reading) (state.parts as Record<BackupPart, unknown>)[part] = { reading, at };
        else errors[part] = answer.errors[part] ?? `the reader named no ${part}`;
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      for (const part of readerParts) errors[part] = message;
    }
  }
  if (parts.includes("export")) {
    try {
      state.parts.export = { reading: await readExport(), at };
    } catch (e) {
      errors.export = plain(e instanceof Error ? e.message : String(e)) ?? "the export's CronJob couldn't be read";
    }
  }
  state.errors = errors;
  hub.__afkHubBackups = state;
  // The Inbox reads only what the sweep kept, so it is told when the export's alert comes or goes.
  const alerting = hubExportAlert(state, now, parts) !== null;
  if (alerting !== (hub.__afkHubExportAlerting ?? false)) nudge();
  hub.__afkHubExportAlerting = alerting;
  return state;
}

const utc = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;
const ms = (iso: string | null) => (iso ? Date.parse(iso) : NaN);
const hoursAgo = (iso: string, now: Date) => `${Math.floor((now.getTime() - Date.parse(iso)) / 3_600_000)} h ago`;

const FAILED_PHASES = new Set(["failed", "walArchivingFailing"]);

/**
 * A length in hours and minutes: "4 h", "5 h 26 min", "45 min". A bound is
 * cut down to its minute and a run's age taken up to its own, so a run past
 * its bound always reads past it.
 */
const lengthWords = (span: number, round: (minutes: number) => number = Math.floor) => {
  const minutes = round(span / 60_000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h === 0 ? `${m} min` : m === 0 ? `${h} h` : `${h} h ${m} min`;
};

/**
 * How long tonight's base may run before it reads bad (AFK-12278): {@link
 * HUB_BACKUPS_RUN_FACTOR} times the newest completed base's length, never
 * under {@link HUB_BACKUPS_RUN_MS}; the floor alone where that base has no
 * start and stop to measure. `from` names the base the bound came from.
 */
export function runBound(completed: PgBackup | null): { ms: number; from: { name: string; ms: number } | null } {
  const took = completed ? ms(completed.stoppedAt) - ms(completed.startedAt) : NaN;
  // NaN, where a time is missing, is never past the floor.
  return completed && took * HUB_BACKUPS_RUN_FACTOR > HUB_BACKUPS_RUN_MS
    ? { ms: took * HUB_BACKUPS_RUN_FACTOR, from: { name: completed.name, ms: took } }
    : { ms: HUB_BACKUPS_RUN_MS, from: null };
}

/** Why tonight's run reads bad once it is past its bound: how long it has run, and the bound and where it came from. */
function overdueSaid(running: PgBackup, runningSaid: string, bound: ReturnType<typeof runBound>, now: Date): string {
  const since = running.startedAt ?? running.createdAt;
  if (!since) return `${runningSaid} reads ${running.phase || "no phase"} with no time it started or was made`;
  const from = bound.from ? `, twice the ${lengthWords(bound.from.ms)} ${bound.from.name} took` : "";
  return `${runningSaid} is still ${running.phase || "unfinished"} after ${lengthWords(now.getTime() - ms(since), Math.ceil)}, past the ${lengthWords(bound.ms)} a run may take${from}`;
}

/** afk-pg's judgement: one reading, bad for each reason the nightly base backup or the archive gives. */
export function judgePgBackups(r: PgBackupsReading, now: Date): Omit<AlertReading, "groupKey"> {
  const byStart = (b: PgBackup) => ms(b.startedAt ?? b.createdAt);
  const finished = r.backups.filter((b) => b.phase === "completed" || FAILED_PHASES.has(b.phase)).sort((a, b) => byStart(b) - byStart(a));
  const newest = finished[0] ?? null;
  const completed = finished.find((b) => b.phase === "completed") ?? null;
  const completedAt = completed ? (completed.stoppedAt ?? completed.startedAt ?? completed.createdAt) : null;
  const fresh = (iso: string | null) => iso !== null && now.getTime() - ms(iso) <= HUB_BACKUPS_WINDOW_MS;
  const young = fresh(r.cluster.createdAt);
  const condition = (type: string) => r.cluster.conditions.find((c) => c.type === type) ?? null;
  const archiving = condition("ContinuousArchiving");
  const lastBackup = condition("LastBackupSucceeded");
  // The newest Backup of all, where it hasn't finished: tonight's run under way.
  const latest = [...r.backups].sort((a, b) => byStart(b) - byStart(a))[0] ?? null;
  const running = latest && latest.phase !== "completed" && !FAILED_PHASES.has(latest.phase) ? latest : null;
  const runningSince = running ? (running.startedAt ?? running.createdAt) : null;
  const bound = runBound(completed);
  const overdue = running !== null && !(runningSince !== null && now.getTime() - ms(runningSince) <= bound.ms);
  const runningSaid = running
    ? `afk-pg's nightly base backup ${running.name}${runningSince ? `, ${running.startedAt ? "started" : "made"} at ${utc(runningSince)},` : ""}`
    : "";

  const reasons: string[] = [];
  if (newest && FAILED_PHASES.has(newest.phase)) {
    reasons.push(`afk-pg's nightly base backup ${newest.name} failed${newest.stoppedAt ? ` at ${utc(newest.stoppedAt)}` : ""}`);
  }
  if (!fresh(completedAt) && !(completedAt === null && young)) {
    reasons.push(
      completedAt
        ? `afk-pg's last good base backup completed at ${utc(completedAt)}, ${hoursAgo(completedAt, now)}`
        : "afk-pg has no completed nightly base backup",
    );
  }
  if (archiving ? archiving.status !== "True" : !young) {
    reasons.push(archiving ? `afk-pg's WAL archiving reads ${archiving.reason ?? archiving.status}` : "afk-pg reads no ContinuousArchiving condition");
  }
  if (running && overdue) reasons.push(overdueSaid(running, runningSaid, bound, now));
  const underWay = running !== null && lastBackup?.reason === BACKUP_STARTED;
  if (lastBackup && lastBackup.status !== "True" && !underWay) {
    reasons.push(`afk-pg's LastBackupSucceeded reads ${lastBackup.reason ?? lastBackup.status}`);
  }

  const label =
    reasons[0] ??
    (running && !overdue ? `${runningSaid} is under way` : null) ??
    (completedAt ? `afk-pg's nightly base backup completed at ${utc(completedAt)}` : "afk-pg has had no nightly base backup yet");
  return {
    label,
    bad: reasons.length > 0,
    details: {
      reasons,
      newest: newest ? { name: newest.name, phase: newest.phase, startedAt: newest.startedAt, stoppedAt: newest.stoppedAt, error: newest.error } : null,
      lastCompleted: completed ? { name: completed.name, stoppedAt: completedAt } : null,
      running: running ? { name: running.name, phase: running.phase, createdAt: running.createdAt, startedAt: running.startedAt } : null,
      runBound: lengthWords(bound.ms),
      runBoundFrom: bound.from?.name ?? null,
      windowHours: HUB_BACKUPS_WINDOW_MS / 3_600_000,
      continuousArchiving: archiving,
      lastBackupSucceeded: lastBackup,
      runbook: PG_RUNBOOK,
    },
  };
}

/** OpenBao's judgement: bad once the snapshot's last success is older than the window. */
export function judgeSnapshot(r: SnapshotReading, now: Date): Omit<AlertReading, "groupKey"> {
  const { createdAt, lastScheduleTime, lastSuccessfulTime } = r.cronJob;
  const fresh = (iso: string | null) => iso !== null && now.getTime() - ms(iso) <= HUB_BACKUPS_WINDOW_MS;
  const ok = fresh(lastSuccessfulTime) || (lastSuccessfulTime === null && fresh(createdAt));
  const label = lastSuccessfulTime
    ? ok
      ? `OpenBao's nightly snapshot succeeded at ${utc(lastSuccessfulTime)}`
      : `OpenBao's nightly snapshot last succeeded at ${utc(lastSuccessfulTime)}, ${hoursAgo(lastSuccessfulTime, now)}`
    : ok
      ? "OpenBao has had no nightly snapshot yet"
      : "OpenBao's nightly snapshot has never succeeded";
  return {
    label,
    bad: !ok,
    details: { lastSuccessfulTime, lastScheduleTime, windowHours: HUB_BACKUPS_WINDOW_MS / 3_600_000, runbook: SNAPSHOT_RUNBOOK },
  };
}

/** The export's judgement (AFK-10245): bad once its last success is older than {@link HUB_EXPORT_WINDOW_MS}. */
export function judgeExport(r: SnapshotReading, now: Date): Omit<AlertReading, "groupKey"> {
  const { createdAt, lastScheduleTime, lastSuccessfulTime } = r.cronJob;
  const fresh = (iso: string | null) => iso !== null && now.getTime() - ms(iso) <= HUB_EXPORT_WINDOW_MS;
  const ok = fresh(lastSuccessfulTime) || (lastSuccessfulTime === null && fresh(createdAt));
  const label = lastSuccessfulTime
    ? ok
      ? `The nightly export succeeded at ${utc(lastSuccessfulTime)}`
      : `The nightly export last succeeded at ${utc(lastSuccessfulTime)}, ${hoursAgo(lastSuccessfulTime, now)}`
    : ok
      ? "The nightly export has had no run yet"
      : "The nightly export has never succeeded";
  return {
    label,
    bad: !ok,
    details: { lastSuccessfulTime, lastScheduleTime, windowHours: HUB_EXPORT_WINDOW_MS / 3_600_000, runbook: EXPORT_RUNBOOK },
  };
}

const PG_RUNBOOK =
  "afk-pg's nightly base backup is ScheduledBackup afk-pg-nightly in the hub's namespace (deploy/hub/chart/templates/postgres.yaml), taken on the primary by the barman-cloud plugin into the backup store. A failed Backup says why in its status.error (`kubectl get backups.postgresql.cnpg.io -n afk`, then `-o yaml` on the newest), shown here as newest.error; the plugin's log on the primary says more. ContinuousArchiving not True means WAL isn't reaching the store, so a restore loses everything since: read the Cluster's conditions (`kubectl get cluster afk-pg -o yaml`) and the WAL disk (the hub_pg_disk source). The weekly restore drill (the Ops policy's What the ops manager keeps) reads the base too. To take one before the next nightly, on the day one failed: afk's declared tool take-base-backup on the hub's step, which the ops manager alone calls, as afk-pg's backup taker (deploy/cluster-base/pg-backup-taker.yaml). It makes Backup afk-pg-taken-<UTC hour> as afk-pg-nightly takes it, and refuses while a base of afk-pg runs or where one was taken that hour. The installation's Ops policy says when it may be called; with no such tool declared, nothing takes one before the schedule's next run.";

const SNAPSHOT_RUNBOOK =
  "OpenBao's nightly snapshot is CronJob openbao-snapshot in namespace openbao (deploy/hub/openbao/snapshot.yaml, snapshot.py), at 02:30 UTC, uploading to the backup store. Why a run failed is in the snapshot Job's pod log, which no session reads (a session reads only the status of objects in namespace openbao), so only a person's kubectl reads it: `kubectl -n openbao get jobs`, then `kubectl -n openbao logs job/<the failed one>`. A run can be taken now with `kubectl -n openbao create job --from=cronjob/openbao-snapshot snapshot-now`. Until one succeeds, a restore of OpenBao has only the last good snapshot. Each Wednesday at 03:30 UTC, CronJob openbao-restore-check (deploy/hub/openbao/restore-check.yaml) restores the newest snapshot into a throwaway OpenBao on an Azure hub, and the weekly restore drill fails where that hasn't succeeded.";

const EXPORT_RUNBOOK =
  "The nightly export is CronJob afk-export in the hub's namespace (deploy/hub/chart/templates/export.yaml), writing an encrypted, signed archive to export.hostPath and keeping the last export.keep. Why a run failed is in its Job's pod log: `kubectl -n afk get jobs -l afk.dev/move=export`, then `kubectl -n afk logs job/<the failed one> --all-containers`. On a local sample the folder is the one kind mounted as /afk-backups when it made the cluster, and Docker's VM must share it writably; a Mac that slept through the run's hour misses that night. To export now: `deploy/hub/export.sh <hub directory> --out <file>`.";

const SILENT_RUNBOOK =
  "The reader is Deployment afk-backup-reader in the hub's namespace (deploy/hub/chart/templates/backups.yaml). It reads Cluster afk-pg and its Backups in the hub's namespace, and CronJob openbao-snapshot in openbao, from the API server. Its log says why it failed. A 403 means its Role or RoleBinding in that namespace is missing: both come with the hub chart, by a `hub` delivery. Until it answers, nobody knows whether last night's backup worked.";

const EXPORT_SILENT_RUNBOOK =
  "afk's server reads the CronJob that its AFK_HUB_EXPORT names, afk-export in the hub's namespace, from the API server itself, through Role afk-hub-export and its RoleBinding to the server's service account afk-hub, which the hub chart grants wherever export.schedule runs the export. Find why its reads fail in the server's log, on its `hub backups: export:` lines: `kubectl -n afk logs -l app=afk-hub --tail=-1 | grep 'hub backups: export'`. A 403 means the Role or its RoleBinding is missing: installing the hub's chart again puts both back.";

/** The alert poll's readings: one group per part the reader reads, judged from its last answer, or bad once that answer is too old. */
export function hubBackupsReadings(
  state: HubBackupsState | null = hubBackups(),
  now: Date = new Date(),
  parts: readonly BackupPart[] = sweptParts(state),
): AlertReading[] {
  if (!state) return [];
  const out: AlertReading[] = [];
  for (const part of parts) {
    const last = state.parts[part];
    if (last && now.getTime() - Date.parse(last.at) <= HUB_BACKUPS_SILENT_MS) {
      const judged =
        part === "afk-pg"
          ? judgePgBackups(last.reading as PgBackupsReading, now)
          : part === "openbao"
            ? judgeSnapshot(last.reading as SnapshotReading, now)
            : judgeExport(last.reading as SnapshotReading, now);
      out.push({ groupKey: hubBackupsGroupKey(part), ...judged, details: { ...judged.details, readAt: last.at } });
      continue;
    }
    const since = last?.at ?? state.startedAt;
    if (now.getTime() - Date.parse(since) < HUB_BACKUPS_SILENT_MS) continue;
    const name = part === "afk-pg" ? "afk-pg's base backups" : part === "openbao" ? "OpenBao's snapshots" : "The nightly export's CronJob";
    out.push({
      groupKey: hubBackupsGroupKey(part),
      label: `${name} unread since ${utc(since)}`,
      bad: true,
      details: { lastReadAt: last?.at ?? null, error: state.errors[part] ?? null, runbook: part === "export" ? EXPORT_SILENT_RUNBOOK : SILENT_RUNBOOK },
    });
  }
  return out;
}

/** A duration counted at the read, its unit spelled: "45 minutes", "1 hour", "40 hours". */
function spanWords(fromMs: number, now: Date): string {
  const minutes = Math.max(1, Math.floor((now.getTime() - fromMs) / 60_000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.floor(minutes / 60);
  return `${hours} hour${hours === 1 ? "" : "s"}`;
}

/**
 * The Inbox's alert for the export (AFK-10245), while its reading is bad:
 * judged bad, or unread past {@link HUB_BACKUPS_SILENT_MS}; null otherwise,
 * and wherever the chart reads no export. Each state has words of its own,
 * durations counted at the read (AFK-10878): a success too old, none ever,
 * and the CronJob unread, where afk doesn't know what the export did.
 */
export function hubExportAlert(
  state: HubBackupsState | null = hubBackups(),
  now: Date = new Date(),
  parts: readonly BackupPart[] = sweptParts(state),
): InboxItem | null {
  if (!parts.includes("export")) return null;
  const reading = hubBackupsReadings(state, now, ["export"])[0];
  if (!reading?.bad || !state) return null;
  const kept = state.parts.export;
  const cronJob = kept?.reading.cronJob ?? null;
  const last = cronJob?.lastSuccessfulTime ?? null;
  const unread = !kept || now.getTime() - Date.parse(kept.at) > HUB_BACKUPS_SILENT_MS;
  const window = `${HUB_EXPORT_WINDOW_MS / 3_600_000} hours`;
  let words: { title: string; snippet: string; at: string; body: string[] };
  if (unread) {
    const since = kept?.at ?? state.startedAt;
    const span = spanWords(Date.parse(since), now);
    const error = state.errors.export;
    words = {
      title: `afk hasn't read the nightly export's CronJob for ${span}`,
      snippet: last ? `The newest success afk read is ${spanWords(Date.parse(last), now)} old.` : "afk has read no success of it.",
      at: since,
      body: [
        [
          `afk's server reads the nightly export's CronJob every ${HUB_BACKUPS_SWEEP_MS / 60_000} minutes, and hasn't read it for ${span}, so afk doesn't know what the export has done since.`,
          last ? `The newest success it read is ${spanWords(Date.parse(last), now)} old.` : kept ? "It has read no success of it." : "It hasn't read it since the server started.",
          error ? `Its last read failed: ${error.replace(/\.$/, "")}.` : null,
        ]
          .filter(Boolean)
          .join(" "),
        EXPORT_SILENT_RUNBOOK,
        `This leaves the Inbox once afk reads the CronJob again and finds a success within ${window}.`,
      ],
    };
  } else if (last) {
    const span = spanWords(Date.parse(last), now);
    words = {
      title: `No nightly export has succeeded for ${span}`,
      snippet: `No archive written for ${span}.`,
      at: last,
      body: [
        `The nightly export runs on a schedule into the backups folder, and hasn't succeeded for ${span}, so a restore from its newest archive would lose everything since that archive was written.`,
        EXPORT_RUNBOOK,
        "This leaves the Inbox once a scheduled run succeeds.",
      ],
    };
  } else {
    const made = cronJob?.createdAt ?? state.startedAt;
    const span = spanWords(Date.parse(made), now);
    words = {
      title: `The nightly export hasn't succeeded once in ${span}`,
      snippet: "No archive written yet.",
      at: made,
      body: [
        `The nightly export has been on its schedule for ${span}, into the backups folder, and no run of it has succeeded, so there is no archive to restore from yet.`,
        EXPORT_RUNBOOK,
        "This leaves the Inbox once a scheduled run succeeds.",
      ],
    };
  }
  return {
    key: "alert:hub-export",
    kind: "alert",
    ref: null,
    title: words.title,
    product: null,
    client: null,
    from: { lead: "afk", trail: null },
    subject: "The nightly export",
    snippet: words.snippet,
    count: 1,
    at: words.at,
    due: null,
    unblocks: [],
    behind: 0,
    unread: false,
    settled: null,
    alert: { id: "hub-export", body: words.body },
  };
}

/** The `hub_backups` source on its product, made once per process; a source someone disabled stays disabled. */
const made = new Map<string, Promise<boolean>>();
export function ensureHubBackupsSource(slug = process.env.AFK_CELL_DISK_PRODUCT ?? "afk"): Promise<boolean> {
  let p = made.get(slug);
  if (!p) {
    p = (async () => {
      const { upsertAlertSource } = await import("./store/bound/alert-poll");
      const { listProducts } = await import("./store/bound/products");
      const product = (await listProducts("active")).find((x) => x.slug === slug);
      if (!product) return false;
      await upsertAlertSource({ productId: product.id, kind: "hub_backups", label: HUB_BACKUPS_SOURCE_LABEL });
      return true;
    })();
    // Not made, or failed: tried again at the next tick.
    p.then((ok) => void (ok || made.delete(slug)), () => void made.delete(slug));
    made.set(slug, p);
  }
  return p;
}

/** The sweep's clock, a hub leader's, where the chart names the reader or a scheduled export. */
export const hubBackupsClock: ClockSpec = {
  name: "hub backups sweep",
  everyMs: HUB_BACKUPS_SWEEP_MS,
  first: "now",
  on: "hub",
  enabled: () => watchedParts().length > 0 && !process.env.VITEST,
  tick: async (now) => {
    await ensureHubBackupsSource().catch((e) => log.warn("hub-backups", "hub backups: its alert source", e));
    const state = await readHubBackups(process.env.AFK_HUB_BACKUPS_URL, watchedParts(), now);
    for (const [part, error] of Object.entries(state.errors)) log.warn("hub-backups", `hub backups: ${part}: ${error}`);
  },
};
