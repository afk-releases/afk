import { prepareQuietly, type PgDb } from "./connection";
import type { Source, SourceCount } from "./dispatch";

/** One write's holds of one caller's command (AFK-7713), as `spawn-holds.ts` tallies them. */
export interface SpawnReadingWrite {
  caller: string;
  command: string;
  spawns: number;
  holdMs: number;
  holdMaxMs: number;
  /** The calls the exec relay ran in its place, and the server's own time on them. */
  relayed: number;
  relayedMs: number;
  relayedMaxMs: number;
}

/** An hour's row of `spawn_readings`. */
export interface SpawnReading extends SpawnReadingWrite {
  hour: string;
  holder: string;
  role: string;
}

/** One write of a server process's readings: what it is now, and the peaks since its last write. */
export interface ServerReadingWrite {
  hour: string;
  holder: string;
  role: string;
  pod: string;
  version: string;
  started: string;
  readAt: string;
  rssBytes: number;
  rssPeak: number;
  heapBytes: number;
  heapPeak: number;
  heapLimit: number;
  /** The container's working set, as the kubelet counts it; null where there is no cgroup to read. */
  cgBytes: number | null;
  cgPeak: number | null;
  /** The container's memory limit; null where it has none. */
  cgMax: number | null;
  /** The old generation after a mark-compact, its lowest over the ten minutes before the write (`live-heap.ts`, AFK-13490); null before the first, or on a row the release before wrote. */
  liveHeapBytes?: number | null;
  /** RSS less V8's committed heap, its lowest over the ten minutes before the write: Buffers, external and malloc (AFK-13490); null on a row the release before wrote. */
  nativeBytes?: number | null;
  /** V8's `external`, every Buffer and ArrayBuffer, its lowest over the ten minutes before the write (AFK-13490); null on a row the release before wrote. */
  externalBytes?: number | null;
  gitChildren: number;
  gitChildrenPeak: number;
  /** Lease reads and renewals failed since the last write, and the last one's time and message. */
  leaseFailures: number;
  leaseFailedAt: string | null;
  leaseError: string | null;
  stoppedAt?: string | null;
  stopCode?: number | null;
  unclean?: UncleanEnd | null;
  /** The store's work by who sent it since the last write (AFK-4277); absent where no dispatcher hands statements out. */
  sources?: StoreSources | null;
  /** Each in-process keep's peak count this hour, by name (`heap-keeps.ts`, AFK-12742); absent where none was read. */
  keeps?: Record<string, number> | null;
}

/** What the pool's dispatcher counted for each source (`bySource`), beside the pool's size. */
export type StoreSources = { pool: number } & Record<Source, SourceCount>;

const SOURCES: Source[] = ["person", "line", "server"];

/** The last holder of a pod's name that ended with no stop mark, as the process after it found it. */
export interface UncleanEnd {
  holder: string;
  role: string;
  lastAt: string;
  cgBytes: number | null;
  cgMax: number | null;
  rssBytes: number;
  /** Its last failed lease read or renewal, where it had one: a leader that lost its lease exits with no stop mark too. */
  leaseFailedAt: string | null;
  leaseError: string | null;
  /**
   * What it wrote as it exited, where it left a note in its pod (`exit-note.ts`, AFK-13589): a lost lease or a stop that
   * couldn't finish, its cause, the line it logged and when. Null or absent where it left none, as a crash or a kill leaves none.
   */
  exitNote?: { cause: string; reason: string; at: string } | null;
  /** Its container's `lastState.terminated`, as the process after it read it from its pod (AFK-6322); null or absent where unread. */
  terminated?: PodTerminated | null;
  /** Its container's previous log's newest lines, redacted and masked as written (AFK-6322); null or absent where unread. */
  lastLines?: string[] | null;
}

/** A container's last termination as Kubernetes keeps it in its pod's status (AFK-6322): each field null where it gave none. */
export interface PodTerminated {
  exitCode: number | null;
  reason: string | null;
  signal: number | null;
  finishedAt: string | null;
}

/** An hour's row of one process in one role. */
export interface ServerReading extends ServerReadingWrite {
  stoppedAt: string | null;
  stopCode: number | null;
  unclean: UncleanEnd | null;
  /** The hour's sums; null on a row the release before wrote, which counted none. */
  sources: StoreSources | null;
  /** The hour's keeps; null on a row written before they were read. */
  keeps: Record<string, number> | null;
}

/** A source's count's column. */
type Counted = `${Source}_${"sent" | "waited" | "wait_ms" | "held_ms"}`;

interface Row extends Partial<Record<Counted, number | string | null>> {
  hour: string;
  holder: string;
  role: string;
  pod: string;
  version: string;
  started: string;
  read_at: string;
  rss_bytes: number | string;
  rss_peak: number | string;
  heap_bytes: number | string;
  heap_peak: number | string;
  heap_limit: number | string;
  cg_bytes: number | string | null;
  cg_peak: number | string | null;
  cg_max: number | string | null;
  live_heap_bytes?: number | string | null;
  native_bytes?: number | string | null;
  external_bytes?: number | string | null;
  git_children: number | string;
  git_children_peak: number | string;
  lease_failures: number | string;
  lease_failed_at: string | null;
  lease_error: string | null;
  stopped_at: string | null;
  stop_code: number | string | null;
  unclean_holder: string | null;
  unclean_role: string | null;
  unclean_last_at: string | null;
  unclean_cg_bytes: number | string | null;
  unclean_cg_max: number | string | null;
  unclean_rss_bytes: number | string | null;
  unclean_lease_failed_at: string | null;
  unclean_lease_error: string | null;
  unclean_exit_cause?: string | null;
  unclean_exit_reason?: string | null;
  unclean_exit_at?: string | null;
  unclean_term_code?: number | string | null;
  unclean_term_reason?: string | null;
  unclean_term_signal?: number | string | null;
  unclean_term_at?: string | null;
  unclean_last_lines?: string[] | string | null;
  store_pool?: number | string | null;
  keeps?: Record<string, number> | string | null;
}

const whole = (n: number | null) => (n === null ? null : Math.round(n));

/** The columns each source's counts go in, in `SOURCES`' order. */
const COUNTED = SOURCES.flatMap((s) => [`${s}_sent`, `${s}_waited`, `${s}_wait_ms`, `${s}_held_ms`]);

/** A write's counts in `COUNTED`'s order, whole; all null where it has none. */
const countedOf = (s: StoreSources | null): (number | null)[] =>
  SOURCES.flatMap((k) => (s ? [s[k].sent, s[k].waited, s[k].waitMs, s[k].heldMs].map(Math.round) : [null, null, null, null]));

/**
 * One write of a process's readings into its hour's row. Two writes of one
 * process's hour fold into one row: the peaks are the hour's, the failures
 * and the store's counts add (AFK-4277), and the rest is the newer write's.
 * The keeps are the newer write's too, since the process carries the hour's
 * peaks itself (AFK-12742).
 */
const WRITE_SQL = `INSERT INTO server_readings (hour, holder, role, pod, version, started, read_at, rss_bytes, rss_peak, heap_bytes, heap_peak, heap_limit,
     cg_bytes, cg_peak, cg_max, git_children, git_children_peak, lease_failures, lease_failed_at, lease_error, stopped_at, stop_code,
     unclean_holder, unclean_role, unclean_last_at, unclean_cg_bytes, unclean_cg_max, unclean_rss_bytes, unclean_lease_failed_at, unclean_lease_error,
     store_pool, ${COUNTED.join(", ")}, keeps, live_heap_bytes, native_bytes, external_bytes, unclean_exit_cause, unclean_exit_reason, unclean_exit_at,
     unclean_term_code, unclean_term_reason, unclean_term_signal, unclean_term_at, unclean_last_lines)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${COUNTED.map(() => "?").join(", ")}, ?::jsonb, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb)
   ON CONFLICT (hour, holder, role) DO UPDATE SET
     read_at = GREATEST(server_readings.read_at, excluded.read_at),
     rss_bytes = excluded.rss_bytes,
     rss_peak = GREATEST(server_readings.rss_peak, excluded.rss_peak),
     heap_bytes = excluded.heap_bytes,
     heap_peak = GREATEST(server_readings.heap_peak, excluded.heap_peak),
     heap_limit = excluded.heap_limit,
     cg_bytes = excluded.cg_bytes,
     cg_peak = GREATEST(server_readings.cg_peak, excluded.cg_peak),
     cg_max = excluded.cg_max,
     git_children = excluded.git_children,
     git_children_peak = GREATEST(server_readings.git_children_peak, excluded.git_children_peak),
     lease_failures = server_readings.lease_failures + excluded.lease_failures,
     lease_failed_at = COALESCE(excluded.lease_failed_at, server_readings.lease_failed_at),
     lease_error = COALESCE(excluded.lease_error, server_readings.lease_error),
     stopped_at = COALESCE(excluded.stopped_at, server_readings.stopped_at),
     stop_code = COALESCE(excluded.stop_code, server_readings.stop_code),
     unclean_holder = COALESCE(server_readings.unclean_holder, excluded.unclean_holder),
     unclean_role = COALESCE(server_readings.unclean_role, excluded.unclean_role),
     unclean_last_at = COALESCE(server_readings.unclean_last_at, excluded.unclean_last_at),
     unclean_cg_bytes = COALESCE(server_readings.unclean_cg_bytes, excluded.unclean_cg_bytes),
     unclean_cg_max = COALESCE(server_readings.unclean_cg_max, excluded.unclean_cg_max),
     unclean_rss_bytes = COALESCE(server_readings.unclean_rss_bytes, excluded.unclean_rss_bytes),
     unclean_lease_failed_at = COALESCE(server_readings.unclean_lease_failed_at, excluded.unclean_lease_failed_at),
     unclean_lease_error = COALESCE(server_readings.unclean_lease_error, excluded.unclean_lease_error),
     unclean_exit_cause = COALESCE(server_readings.unclean_exit_cause, excluded.unclean_exit_cause),
     unclean_exit_reason = COALESCE(server_readings.unclean_exit_reason, excluded.unclean_exit_reason),
     unclean_exit_at = COALESCE(server_readings.unclean_exit_at, excluded.unclean_exit_at),
     unclean_term_code = COALESCE(server_readings.unclean_term_code, excluded.unclean_term_code),
     unclean_term_reason = COALESCE(server_readings.unclean_term_reason, excluded.unclean_term_reason),
     unclean_term_signal = COALESCE(server_readings.unclean_term_signal, excluded.unclean_term_signal),
     unclean_term_at = COALESCE(server_readings.unclean_term_at, excluded.unclean_term_at),
     unclean_last_lines = COALESCE(server_readings.unclean_last_lines, excluded.unclean_last_lines),
     store_pool = COALESCE(excluded.store_pool, server_readings.store_pool),
     keeps = COALESCE(excluded.keeps, server_readings.keeps),
     live_heap_bytes = COALESCE(excluded.live_heap_bytes, server_readings.live_heap_bytes),
     native_bytes = COALESCE(excluded.native_bytes, server_readings.native_bytes),
     external_bytes = COALESCE(excluded.external_bytes, server_readings.external_bytes),
     ${COUNTED.map((c) => `${c} = COALESCE(server_readings.${c} + excluded.${c}, excluded.${c}, server_readings.${c})`).join(",\n       ")}`;

const iso = (t: string | null) => (t ? new Date(t).toISOString() : null);
const num = (n: number | string | null | undefined) => (n === null || n === undefined ? null : Number(n));

const sourcesOf = (r: Row): StoreSources | null => {
  if (r.store_pool === null || r.store_pool === undefined) return null;
  const n = (v: number | string | null | undefined) => Number(v ?? 0);
  const out = { pool: Number(r.store_pool) } as StoreSources;
  for (const s of SOURCES) out[s] = { sent: n(r[`${s}_sent`]), waited: n(r[`${s}_waited`]), waitMs: n(r[`${s}_wait_ms`]), heldMs: n(r[`${s}_held_ms`]) };
  return out;
};

/** A write's live heap, native and external memory as the statement binds them (AFK-13490), each null where it has none. */
const heldParams = (w: ServerReadingWrite) => [w.liveHeapBytes, w.nativeBytes, w.externalBytes].map((n) => whole(n ?? null));

/** Why an unclean end exited, as the statement binds it (AFK-13589): its note's cause, reason and time, or nulls where it left none. */
const exitParams = (u: UncleanEnd | null) => {
  const n = u?.exitNote;
  return n ? [n.cause, n.reason, n.at] : [null, null, null];
};

/** An unclean end's container exit and last lines as the statement binds them (AFK-6322), each null where unread. */
const termParams = (u: UncleanEnd | null) => {
  const t = u?.terminated ?? null;
  return [t?.exitCode ?? null, t?.reason ?? null, t?.signal ?? null, t?.finishedAt ?? null, u?.lastLines ? JSON.stringify(u.lastLines) : null];
};

/** A row's unclean end's container exit and last lines (AFK-6322), each left out where the row holds none. */
const termOf = (r: Row): Pick<UncleanEnd, "terminated" | "lastLines"> => {
  const t: PodTerminated = { exitCode: num(r.unclean_term_code), reason: r.unclean_term_reason ?? null, signal: num(r.unclean_term_signal), finishedAt: iso(r.unclean_term_at ?? null) };
  const lines = typeof r.unclean_last_lines === "string" ? (JSON.parse(r.unclean_last_lines) as string[]) : (r.unclean_last_lines ?? null);
  return { ...(Object.values(t).some((v) => v !== null) ? { terminated: t } : {}), ...(lines ? { lastLines: lines } : {}) };
};

/** A write's keeps as the statement binds them: JSON text, or null. */
const keepsParam = (keeps: Record<string, number> | null | undefined) => (keeps ? JSON.stringify(keeps) : null);

/** A row's keeps, which a driver hands back as JSON text or parsed; null on a row written before they were read. */
const keepsOf = (r: Row): Record<string, number> | null => (typeof r.keeps === "string" ? (JSON.parse(r.keeps) as Record<string, number>) : (r.keeps ?? null));

const toReading = (r: Row): ServerReading => ({
  sources: sourcesOf(r),
  keeps: keepsOf(r),
  hour: iso(r.hour)!,
  holder: r.holder,
  role: r.role,
  pod: r.pod,
  version: r.version,
  started: iso(r.started)!,
  readAt: iso(r.read_at)!,
  rssBytes: Number(r.rss_bytes),
  rssPeak: Number(r.rss_peak),
  heapBytes: Number(r.heap_bytes),
  heapPeak: Number(r.heap_peak),
  heapLimit: Number(r.heap_limit),
  cgBytes: num(r.cg_bytes),
  cgPeak: num(r.cg_peak),
  cgMax: num(r.cg_max),
  liveHeapBytes: num(r.live_heap_bytes),
  nativeBytes: num(r.native_bytes),
  externalBytes: num(r.external_bytes),
  gitChildren: Number(r.git_children),
  gitChildrenPeak: Number(r.git_children_peak),
  leaseFailures: Number(r.lease_failures),
  leaseFailedAt: iso(r.lease_failed_at),
  leaseError: r.lease_error,
  stoppedAt: iso(r.stopped_at),
  stopCode: num(r.stop_code),
  unclean: r.unclean_holder
    ? {
        holder: r.unclean_holder,
        role: r.unclean_role ?? "unknown",
        lastAt: iso(r.unclean_last_at)!,
        cgBytes: num(r.unclean_cg_bytes),
        cgMax: num(r.unclean_cg_max),
        rssBytes: Number(r.unclean_rss_bytes ?? 0),
        leaseFailedAt: iso(r.unclean_lease_failed_at),
        leaseError: r.unclean_lease_error,
        exitNote: r.unclean_exit_cause ? { cause: r.unclean_exit_cause, reason: r.unclean_exit_reason ?? "", at: iso(r.unclean_exit_at ?? null)! } : null,
        ...termOf(r),
      }
    : null,
});

/**
 * The hub's server processes, read by each other (AFK-3957): what
 * `server-readings.ts` samples in every process and writes here once a
 * minute, and at once when memory first crosses its line. An hour's row per
 * holder and role, as `stall_readings` keys a process's stalls, so a
 * standby's figures never read as the leader's. Quiet writes: they come every
 * minute and no screen reads them as they arrive.
 */
export function makeServerReadings(db: PgDb) {
  const write = prepareQuietly(db, WRITE_SQL);
  // Each role's newest row, and every row naming an unclean end since a time.
  const newest = db.prepare(
    `SELECT DISTINCT ON (role) * FROM server_readings WHERE read_at >= ? ORDER BY role, read_at DESC, holder`,
  );
  const unclean = db.prepare(
    `SELECT * FROM server_readings WHERE unclean_holder IS NOT NULL AND started >= ? ORDER BY started, holder`,
  );
  // The newest row of a pod name's holders but one: the process before it in that pod.
  const before = db.prepare(`SELECT * FROM server_readings WHERE pod = ? AND holder <> ? ORDER BY read_at DESC LIMIT 1`);
  // One holder's newest row, by its pod's index: the heap an ended process last wrote (AFK-10712).
  const lastOf = db.prepare(`SELECT * FROM server_readings WHERE pod = ? AND holder = ? ORDER BY read_at DESC LIMIT 1`);
  const stopped = db.prepare(`SELECT 1 FROM server_readings WHERE holder = ? AND stopped_at IS NOT NULL LIMIT 1`);
  const prune = prepareQuietly(db, "DELETE FROM server_readings WHERE hour < ?");
  // The holds of the processes a server starts (AFK-7713): one write's tallies fold into the hour's rows.
  const spawnWrite = prepareQuietly(
    db,
    `INSERT INTO spawn_readings (hour, holder, role, caller, command, spawns, hold_ms, hold_max_ms, relayed, relayed_ms, relayed_max_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (hour, holder, role, caller, command) DO UPDATE SET
       spawns = spawn_readings.spawns + excluded.spawns,
       hold_ms = spawn_readings.hold_ms + excluded.hold_ms,
       hold_max_ms = GREATEST(spawn_readings.hold_max_ms, excluded.hold_max_ms),
       relayed = spawn_readings.relayed + excluded.relayed,
       relayed_ms = spawn_readings.relayed_ms + excluded.relayed_ms,
       relayed_max_ms = GREATEST(spawn_readings.relayed_max_ms, excluded.relayed_max_ms)`,
  );
  const spawnsSince = db.prepare(
    "SELECT hour, holder, role, caller, command, spawns, hold_ms, hold_max_ms, relayed, relayed_ms, relayed_max_ms FROM spawn_readings WHERE hour >= ? ORDER BY hour, holder, role, caller, command",
  );
  const pruneSpawns = prepareQuietly(db, "DELETE FROM spawn_readings WHERE hour < ?");
  const first = db.prepare("SELECT min(started) AS started FROM server_readings WHERE version = ?");
  return {
    /** One write of a process's readings into its hour's row. */
    async writeServerReading(w: ServerReadingWrite): Promise<void> {
      const u = w.unclean ?? null;
      await write.run(
        w.hour, w.holder, w.role, w.pod, w.version, w.started, w.readAt,
        Math.round(w.rssBytes), Math.round(w.rssPeak), Math.round(w.heapBytes), Math.round(w.heapPeak), Math.round(w.heapLimit),
        whole(w.cgBytes), whole(w.cgPeak), whole(w.cgMax), w.gitChildren, w.gitChildrenPeak, w.leaseFailures, w.leaseFailedAt, w.leaseError,
        w.stoppedAt ?? null, w.stopCode ?? null,
        u?.holder ?? null, u?.role ?? null, u?.lastAt ?? null, whole(u?.cgBytes ?? null), whole(u?.cgMax ?? null), whole(u?.rssBytes ?? null),
        u?.leaseFailedAt ?? null, u?.leaseError ?? null,
        w.sources?.pool ?? null, ...countedOf(w.sources ?? null),
        keepsParam(w.keeps), ...heldParams(w),
        ...exitParams(u),
        ...termParams(u),
      );
    },

    /** What this store's pool has counted for each source since it opened, and its size; null where no dispatcher hands statements out. */
    async storeSources(): Promise<StoreSources | null> {
      const d = await db.driver;
      const by = d.bySource?.();
      return by ? { pool: d.pool, ...by } : null;
    },

    /** Each role's newest row written at or after `sinceIso`. */
    async newestServerReadings(sinceIso: string): Promise<ServerReading[]> {
      return ((await newest.all(sinceIso)) as Row[]).map(toReading);
    },

    /** The rows of processes started at or after `sinceIso` that found their pod's last holder ended unclean. */
    async uncleanServerEnds(sinceIso: string): Promise<ServerReading[]> {
      return ((await unclean.all(sinceIso)) as Row[]).map(toReading);
    },

    /** The last holder of `pod` before `holder`, where it never wrote a stop mark; null where it did, or there was none. */
    async uncleanServerBefore(pod: string, holder: string): Promise<UncleanEnd | null> {
      const last = (await before.get(pod, holder)) as Row | undefined;
      if (!last || (await stopped.get(last.holder))) return null;
      const r = toReading(last);
      return { holder: r.holder, role: r.role, lastAt: r.readAt, cgBytes: r.cgBytes, cgMax: r.cgMax, rssBytes: r.rssBytes, leaseFailedAt: r.leaseFailedAt, leaseError: r.leaseError };
    },

    /** The newest row `holder` wrote in `pod`; null where it wrote none, or it was pruned. */
    async lastServerReading(pod: string, holder: string): Promise<ServerReading | null> {
      const row = (await lastOf.get(pod, holder)) as Row | undefined;
      return row ? toReading(row) : null;
    },

    /** When the first process of `version` kept here started; null where none wrote. */
    async firstServerStart(version: string): Promise<string | null> {
      const row = (await first.get(version)) as { started: string | null } | undefined;
      return iso(row?.started ?? null);
    },

    /** One caller's command's holds into its hour's row. */
    async writeSpawnReading(hour: string, holder: string, role: string, t: SpawnReadingWrite): Promise<void> {
      await spawnWrite.run(hour, holder, role, t.caller, t.command, t.spawns, t.holdMs, t.holdMaxMs, t.relayed, t.relayedMs, t.relayedMaxMs);
    },

    /** The spawn holds' rows from `sinceIso`'s hour on. */
    async spawnReadingsSince(sinceIso: string): Promise<SpawnReading[]> {
      const rows = (await spawnsSince.all(sinceIso)) as { hour: string; holder: string; role: string; caller: string; command: string; spawns: number | string; hold_ms: number | string; hold_max_ms: number | string; relayed: number | string; relayed_ms: number | string; relayed_max_ms: number | string }[];
      return rows.map((r) => ({
        hour: iso(r.hour)!,
        holder: r.holder,
        role: r.role,
        caller: r.caller,
        command: r.command,
        spawns: Number(r.spawns),
        holdMs: Number(r.hold_ms),
        holdMaxMs: Number(r.hold_max_ms),
        relayed: Number(r.relayed),
        relayedMs: Number(r.relayed_ms),
        relayedMaxMs: Number(r.relayed_max_ms),
      }));
    },

    /** Drop hours before `beforeIso`, the spawn holds' with them. */
    async pruneServerReadings(beforeIso: string): Promise<void> {
      await prune.run(beforeIso);
      await pruneSpawns.run(beforeIso);
    },
  };
}

export type ServerReadings = ReturnType<typeof makeServerReadings>;
