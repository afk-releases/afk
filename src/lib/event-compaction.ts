import type { ClockSpec } from "./clock";
import { hubBackups, judgePgBackups, type HubBackupsState } from "./hub-backups";
import { HUB_PG_DISK_ALERT_PCT, noteCompaction, pgVolumePercent, readHubPgDisk, type HubPgDiskState, type PgVolume } from "./hub-pg-disk";
import { log } from "./log";
import type { Driver } from "./store/driver-types";
import type { EventMonth } from "./store/retention";
import type { PartitionIndex } from "./store/event-compaction";

/**
 * The compaction of `session_events`' indexes (AFK-8755). The pruner deletes
 * each turn's stream deltas once the turn ends (AFK-503), so a month's
 * indexes end a sixth to a sixteenth full: 6.3 GB for October's 3.76 M rows
 * on 20 Nov 2026, where a fresh build takes about 0.8 GB. Once a month has
 * been closed {@link CLOSED_FOR_MS}, so the pruner is done with it, its
 * partition's indexes are rebuilt once, `REINDEX INDEX CONCURRENTLY` an index
 * at a time (`store/event-compaction.ts`), and a mark in settings records it.
 *
 * The open month is left alone: its indexes grow sparse for at most a month
 * and two days, about 8 GB at November's rate, under the data disk's 80%
 * alert, and the alert's runbook grows `postgres.storage` where they don't fit.
 *
 * Each build reads the partition's heap at the disk's cap, so the ops
 * manager's terms (AFK-8770) bound when and how one starts, every index:
 * - **When.** Only {@link FROM_HOUR}-{@link TO_HOUR} UTC, never on a Sunday,
 *   when AKS may drain afk-pg's nodes, and only while the backups sweep's
 *   reading of afk-pg is under {@link FRESH_MS} old, shows no base backup
 *   under way and reads ContinuousArchiving True.
 * - **Room.** The disk reader is asked afresh, since the build before's files
 *   and WAL land after the sweep's kept answer, and each volume must stay
 *   under the alert with the old index's bytes added: the new one is no larger.
 * - **One at a time.** A run holds a session advisory lock (try, never wait)
 *   on a connection of its own, and drops a dead build's leftovers only under
 *   it. The connection's settings bound the build (`COMPACTION_PARAMETERS`),
 *   and a server cancels it before it runs a migration (`runPgMigrations`).
 * - **Seen.** A skip for room or a backup, and a failure, log a line, and the
 *   data disk's alert group carries the last outcome (`noteCompaction`). No
 *   new wake.
 *
 * A tick takes one partition, the oldest not yet marked done. Its mark keeps
 * each index's bytes before and after, and the data volume's used bytes
 * before the first build and after the last, for the live reading.
 */

export const FROM_HOUR = 5;
export const TO_HOUR = 7;
/** How long a month has been over before its partition is rebuilt: the pruner's last turns of it are long done. */
export const CLOSED_FOR_MS = 2 * 24 * 3_600_000;
/** How old a reading of the disks or the backups may be. */
export const FRESH_MS = 15 * 60_000;
const SUNDAY = 0;

/** The setting a partition's mark is kept under. */
export const markKey = (partition: string) => `event_indexes_compacted:${partition}`;

/** What a partition's rebuild did: kept as it goes, so a run that stops keeps what it had done. */
export interface CompactionMark {
  startedAt: string;
  finishedAt: string | null;
  /** The data volume's used bytes before the first build, and after the last. */
  dataUsedBefore: number | null;
  dataUsedAfter: number | null;
  /** Each index rebuilt, by name: its bytes before and after. */
  indexes: Record<string, { before: number; after: number }>;
}

/** Whether a build may start now: inside the hours, and not a Sunday. */
export function inWindow(now: Date): boolean {
  const hour = now.getUTCHours();
  return now.getUTCDay() !== SUNDAY && hour >= FROM_HOUR && hour < TO_HOUR;
}

/** Why the backups hold a build off, or null where they don't. */
export function backupsHold(state: HubBackupsState | null, now: Date): string | null {
  const last = state?.parts["afk-pg"];
  if (!last || now.getTime() - Date.parse(last.at) > FRESH_MS) return "afk-pg's backups are unread for 15 minutes";
  const judged = judgePgBackups(last.reading, now).details as {
    running: { name: string } | null;
    continuousArchiving: { status: string; reason: string | null } | null;
  };
  if (judged.running) return `afk-pg's base backup ${judged.running.name} is under way`;
  const archiving = judged.continuousArchiving;
  if (archiving?.status !== "True") return `afk-pg's WAL archiving reads ${archiving?.reason ?? archiving?.status ?? "nothing"}`;
  return null;
}

const gb = (bytes: number) => `${(bytes / 2 ** 30).toFixed(2)} GB`;

/** Why the disks hold a build of this many bytes off, or null where both volumes have room for it. */
export function roomHold(state: HubPgDiskState, bytes: number, now: Date): string | null {
  for (const kind of ["data", "wal"] as const) {
    const last = state.volumes[kind];
    if (!last || now.getTime() - Date.parse(last.at) > FRESH_MS) return `afk-pg's ${kind} disk is unread${state.error ? `: ${state.error}` : ""}`;
    const after: PgVolume = { ...last.volume, usedBytes: last.volume.usedBytes + bytes, availableBytes: last.volume.availableBytes - bytes };
    const percent = pgVolumePercent(after);
    if (percent >= HUB_PG_DISK_ALERT_PCT) {
      return `afk-pg's ${kind} disk would read ${percent}% with ${gb(bytes)} more, at or past the ${HUB_PG_DISK_ALERT_PCT}% alert`;
    }
  }
  return null;
}

/** What a run reads and does: the real store and readers, or the suite's. */
export interface CompactionDeps {
  now: () => Date;
  months: () => Promise<EventMonth[]>;
  getSetting: (key: string) => Promise<string | null>;
  setSetting: (key: string, value: string) => Promise<void>;
  readDisk: () => Promise<HubPgDiskState>;
  backups: () => HubBackupsState | null;
  /** The build's own connection, opened for the run and closed after it. */
  open: () => Promise<Driver>;
  build: {
    tryLock: (d: Driver) => Promise<boolean>;
    unlock: (d: Driver) => Promise<void>;
    indexes: (d: Driver, partition: string) => Promise<PartitionIndex[]>;
    leftovers: (d: Driver, partition: string) => Promise<string[]>;
    drop: (d: Driver, name: string) => Promise<void>;
    reindex: (d: Driver, name: string) => Promise<number>;
  };
}

export type CompactionOutcome =
  | { kind: "outside" | "nothing" | "locked" }
  | { kind: "skipped" | "failed" | "stopped"; partition: string; line: string }
  | { kind: "done"; partition: string; mark: CompactionMark };

/** The oldest partition two days closed whose mark isn't finished, with its mark so far. */
async function nextPartition(deps: CompactionDeps, now: Date): Promise<{ name: string; mark: CompactionMark | null } | null> {
  for (const month of await deps.months()) {
    if (Date.parse(month.to) > now.getTime() - CLOSED_FOR_MS) continue;
    const raw = await deps.getSetting(markKey(month.name));
    const mark = raw ? (JSON.parse(raw) as CompactionMark) : null;
    if (!mark?.finishedAt) return { name: month.name, mark };
  }
  return null;
}

/** One run: one partition's indexes, each while the hours, the backups and the disks allow. */
export async function compactOnce(deps: CompactionDeps): Promise<CompactionOutcome> {
  if (!inWindow(deps.now())) return { kind: "outside" };
  const next = await nextPartition(deps, deps.now());
  if (!next) return { kind: "nothing" };
  const { name: partition } = next;
  const driver = await deps.open();
  let locked = false;
  try {
    locked = await deps.build.tryLock(driver);
    if (!locked) return { kind: "locked" };
    for (const leftover of await deps.build.leftovers(driver, partition)) await deps.build.drop(driver, leftover);
    const mark: CompactionMark = next.mark ?? {
      startedAt: deps.now().toISOString(),
      finishedAt: null,
      dataUsedBefore: null,
      dataUsedAfter: null,
      indexes: {},
    };
    const save = () => deps.setSetting(markKey(partition), JSON.stringify(mark));
    for (const index of await deps.build.indexes(driver, partition)) {
      if (mark.indexes[index.name]) continue;
      const now = deps.now();
      if (!inWindow(now)) return { kind: "stopped", partition, line: `${partition}: the hours ended before ${index.name}` };
      const held = backupsHold(deps.backups(), now) ?? roomHold(await deps.readDisk(), index.bytes, now);
      if (held) return { kind: "skipped", partition, line: `${partition}: ${index.name} not rebuilt, since ${held}` };
      if (mark.dataUsedBefore === null) mark.dataUsedBefore = (await deps.readDisk()).volumes.data?.volume.usedBytes ?? null;
      try {
        const after = await deps.build.reindex(driver, index.name);
        mark.indexes[index.name] = { before: index.bytes, after };
      } catch (e) {
        return { kind: "failed", partition, line: `${partition}: rebuilding ${index.name} failed: ${(e as Error).message}` };
      }
      await save();
    }
    mark.finishedAt = deps.now().toISOString();
    mark.dataUsedAfter = (await deps.readDisk()).volumes.data?.volume.usedBytes ?? null;
    await save();
    return { kind: "done", partition, mark };
  } finally {
    if (locked) await deps.build.unlock(driver).catch(() => {});
    await driver.close().catch(() => {});
  }
}

/** The line an outcome logs and notes, where it is one a person should see. */
export function outcomeLine(o: CompactionOutcome): string | null {
  if (o.kind === "done") {
    const sizes = Object.values(o.mark.indexes);
    const before = sizes.reduce((n, s) => n + s.before, 0);
    const after = sizes.reduce((n, s) => n + s.after, 0);
    return `${o.partition}: ${sizes.length} indexes rebuilt compact, ${gb(before)} to ${gb(after)}`;
  }
  return "line" in o ? o.line : null;
}

async function realDeps(url: string): Promise<CompactionDeps> {
  const [{ listEventMonths }, settings, { postgresDriver }, build] = await Promise.all([
    import("./store/bound/retention"),
    import("./store/bound/settings"),
    import("./store/driver"),
    import("./store/event-compaction"),
  ]);
  return {
    now: () => new Date(),
    months: listEventMonths,
    getSetting: settings.getSetting,
    setSetting: settings.setSettingQuietly,
    readDisk: () => readHubPgDisk(),
    backups: hubBackups,
    open: () => postgresDriver(url, { timeouts: false, pool: 1, parameters: build.COMPACTION_PARAMETERS }),
    build: {
      tryLock: build.tryCompactionLock,
      unlock: build.releaseCompactionLock,
      indexes: build.partitionIndexes,
      leftovers: build.leftovers,
      drop: build.dropIndexConcurrently,
      reindex: build.reindexConcurrently,
    },
  };
}

/** The clock: a hub leader's, hourly, so two ticks fall inside the hours each day. */
export const eventCompactionClock: ClockSpec = {
  name: "session_events index compaction",
  everyMs: 3_600_000,
  on: "hub",
  enabled: () =>
    /^postgres(ql)?:\/\//.test(process.env.HARNESS_DB ?? "") &&
    !!process.env.AFK_HUB_PG_DISK_URL &&
    !!process.env.AFK_HUB_BACKUPS_URL &&
    !process.env.VITEST,
  tick: async () => {
    let outcome: CompactionOutcome;
    try {
      outcome = await compactOnce(await realDeps(process.env.HARNESS_DB!));
    } catch (e) {
      const line = `the compaction of session_events' indexes failed: ${(e as Error).message}`;
      noteCompaction(line);
      log.warn("event-compaction", line);
      return;
    }
    const line = outcomeLine(outcome);
    if (!line) return;
    noteCompaction(line);
    if (outcome.kind === "done") log.info("event-compaction", line);
    else log.warn("event-compaction", line);
  },
};
