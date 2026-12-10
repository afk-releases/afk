import { prepareQuietly, type PgDb } from "./connection";
import { CPU_WAIT_FIELDS, type CpuWaitField, type ResourceSample, type ResourceSource, type ResourceSummary } from "../domain/resource-use";
import type { OomKillHeld, OomKillRecord, PodPeaks } from "../pod-peaks";
import { withOomKill, mergePeaks } from "../pod-peaks";

/** One run's samples, as a report or a sweep tick writes them. */
export interface ResourceBatch {
  runId: string;
  source: ResourceSource;
  sessionId: string | null;
  productId: string | null;
  samples: ResourceSample[];
}

/** A row the rollup sweep should summarise. */
export interface ResourceRunDue {
  runId: string;
  source: ResourceSource;
}

/** The registry rows a batch writes: one per run, spanning its samples. */
export function runsOf(batches: ResourceBatch[]) {
  const runs = new Map<string, { run_id: string; source: string; session_id: string | null; product_id: string | null; first_at: string; last_at: string }>();
  for (const b of batches) {
    for (const s of b.samples) {
      const key = `${b.runId}\u0000${b.source}`;
      const run = runs.get(key);
      if (!run) {
        runs.set(key, { run_id: b.runId, source: b.source, session_id: b.sessionId, product_id: b.productId, first_at: s.at, last_at: s.at });
      } else {
        if (s.at < run.first_at) run.first_at = s.at;
        if (s.at > run.last_at) run.last_at = s.at;
      }
    }
  }
  return [...runs.values()];
}

/** A run's row: its registry and, once summarised, its record. */
export interface ResourceUseRow {
  runId: string;
  source: ResourceSource;
  sessionId: string | null;
  productId: string | null;
  job: string | null;
  firstAt: string;
  lastAt: string;
  summarisedAt: string | null;
  summarisedThrough: string | null;
  startedAt: string | null;
  endedAt: string | null;
  liveS: number | null;
  cpuS: number | null;
  peakRssBytes: number | null;
  p95Cpu: number | null;
  peakCpu: number | null;
  samples: number | null;
  /** A cell pod's own container's cgroup peak (AFK-1291). */
  cgroupPeakBytes: number | null;
  /** Each sidecar's cgroup peak by container name, null where unknown. */
  sidecarPeaks: Record<string, number | null> | null;
  /** Each of its pod's containers the kernel killed for memory. */
  oomKills: OomKillRecord[] | null;
  /** The life's CPU-wait seconds (AFK-5531), null where none was read. */
  throttledS: number | null;
  cpuSomeS: number | null;
  cpuFullS: number | null;
}

/** A row as the store reads it, its JSON parsed. */
export function useRow(r: (Omit<ResourceUseRow, "sidecarPeaks" | "oomKills"> & { sidecarPeaks: unknown; oomKills: unknown }) | undefined): ResourceUseRow | null {
  if (!r) return null;
  const parse = (v: unknown) => (typeof v === "string" ? (JSON.parse(v) as unknown) : (v ?? null));
  return { ...r, sidecarPeaks: parse(r.sidecarPeaks) as ResourceUseRow["sidecarPeaks"], oomKills: parse(r.oomKills) as ResourceUseRow["oomKills"] };
}

/** A run's peaks and kills as written: what it held, with the new reading or kill. */
export function peaksWritten(held: { cgroupPeakBytes: number | null; sidecarPeaks: Record<string, number | null> | null }, peaks: PodPeaks) {
  const merged = mergePeaks({ sessionBytes: held.cgroupPeakBytes, sidecars: held.sidecarPeaks ?? {} }, peaks)!;
  return { cgroupPeakBytes: merged.sessionBytes, sidecarPeaks: Object.keys(merged.sidecars).length > 0 ? JSON.stringify(merged.sidecars) : null };
}

/** A summary as written: one with no CPU waits reads them as unread (AFK-5531). */
export type SummaryWritten = Omit<ResourceSummary, CpuWaitField> & Partial<Pick<ResourceSummary, CpuWaitField>>;

/** A sample as the store reads it: a CPU wait it never carried is left out, as the runner left it (AFK-5531). */
export function sampleRead(row: ResourceSample & Record<CpuWaitField, number | null>): ResourceSample {
  const out: ResourceSample = { at: row.at, intervalS: row.intervalS, cpuS: row.cpuS, rssBytes: row.rssBytes };
  for (const f of CPU_WAIT_FIELDS) if (row[f] != null) out[f] = row[f]!;
  return out;
}

/** The sample rows a batch writes. */
export function samplesOf(batches: ResourceBatch[]) {
  return batches.flatMap((b) =>
    b.samples.map((s) => ({ run_id: b.runId, source: b.source, at: s.at, interval_s: s.intervalS, cpu_s: s.cpuS, rss_bytes: s.rssBytes, cgroup_bytes: s.cgroupBytes ?? null,
      working_set_bytes: s.workingSetBytes ?? null, unreclaimable_bytes: s.unreclaimableBytes ?? null,
      throttled_s: s.throttledS ?? null, cpu_some_s: s.cpuSomeS ?? null, cpu_full_s: s.cpuFullS ?? null })),
  );
}

/**
 * What each runner life and its product services use (AFK-739), for
 * AFK-639's pod sizes. The arithmetic is `../resource-use.ts`; this module
 * is the two tables.
 *
 * `resource_samples` holds a sample every ten seconds, kept a week.
 * `resource_use` holds one row per runner life (`source` 'session'), per
 * runner life's Compose services ('services'), and per product-day of
 * services attributed to no session (`run_id` `product:<id>:<day>`). It is
 * the registry the rollup sweep reads — a row whose samples have moved past
 * `summarised_through` is due — and, once summarised, the record kept for
 * good, with the session's job and product resolved from its row.
 *
 * Every write is quiet and evicts nothing: no page reads either table, and
 * a report a minute per session must not refetch every open tab (AFK-718).
 * A report is one statement, samples and registry together.
 */
export function makeResourceUse(db: PgDb) {
  const quiet = (source: string) => prepareQuietly(db, source, { evicts: false });
  const stmts = {
    write: quiet(`
      WITH written AS (
        INSERT INTO resource_samples (run_id, source, at, interval_s, cpu_s, rss_bytes, cgroup_bytes, working_set_bytes, unreclaimable_bytes,
                                      throttled_s, cpu_some_s, cpu_full_s)
        SELECT r.run_id, r.source, r.at, r.interval_s, r.cpu_s, r.rss_bytes, r.cgroup_bytes, r.working_set_bytes, r.unreclaimable_bytes,
               r.throttled_s, r.cpu_some_s, r.cpu_full_s
          FROM json_to_recordset(@samples::json)
            AS r(run_id text, source text, at timestamptz, interval_s float8, cpu_s float8, rss_bytes bigint, cgroup_bytes bigint,
                 working_set_bytes bigint, unreclaimable_bytes bigint,
                 throttled_s float8, cpu_some_s float8, cpu_full_s float8)
      )
      INSERT INTO resource_use (run_id, source, session_id, product_id, first_at, last_at)
      SELECT r.run_id, r.source, r.session_id, r.product_id, r.first_at, r.last_at
        FROM json_to_recordset(@runs::json)
          AS r(run_id text, source text, session_id text, product_id text, first_at timestamptz, last_at timestamptz)
      ON CONFLICT (run_id, source) DO UPDATE SET
        first_at = LEAST(resource_use.first_at, excluded.first_at),
        last_at = GREATEST(resource_use.last_at, excluded.last_at),
        session_id = COALESCE(resource_use.session_id, excluded.session_id),
        product_id = COALESCE(resource_use.product_id, excluded.product_id)
    `),
    due: db.prepare(`
      SELECT run_id AS "runId", source FROM resource_use
       WHERE (summarised_through IS NULL OR summarised_through < last_at)
         AND (last_at < @idleBefore::timestamptz OR summarised_at IS NULL OR summarised_at < @staleBefore::timestamptz)
       ORDER BY last_at
       LIMIT @limit
    `),
    row: db.prepare(`
      SELECT run_id AS "runId", source, session_id AS "sessionId", product_id AS "productId", job,
             first_at AS "firstAt", last_at AS "lastAt", summarised_at AS "summarisedAt",
             summarised_through AS "summarisedThrough", started_at AS "startedAt", ended_at AS "endedAt",
             live_s AS "liveS", cpu_s AS "cpuS", peak_rss_bytes::float8 AS "peakRssBytes", p95_cpu AS "p95Cpu",
             peak_cpu AS "peakCpu", samples, cgroup_peak_bytes::float8 AS "cgroupPeakBytes",
             sidecar_peaks AS "sidecarPeaks", oom_kills AS "oomKills",
             throttled_s AS "throttledS", cpu_some_s AS "cpuSomeS", cpu_full_s AS "cpuFullS"
        FROM resource_use WHERE run_id = ? AND source = ?
    `),
    peaks: quiet(`UPDATE resource_use SET cgroup_peak_bytes = @cgroupPeakBytes, sidecar_peaks = @sidecarPeaks::jsonb WHERE run_id = @runId AND source = 'session'`),
    sessionPeak: db.prepare(`
      SELECT max(cgroup_peak_bytes)::float8 AS "peak" FROM resource_use WHERE session_id = ? AND source = 'session'
    `),
    oomWrite: quiet(`UPDATE resource_use SET oom_kills = @oomKills::jsonb WHERE run_id = @runId AND source = 'session'`),
    // Under Kubernetes placement (AFK-6483), the life a kill ended starts at
    // its session's newest sizing before it; the row its samples made, else
    // one of its own, keyed by that start, as the rollup would resolve it.
    lifeStart: db.prepare(`
      SELECT created_at AS "at" FROM session_events
       WHERE session_id = @session AND type = 'cell_sized' AND created_at <= @at::timestamptz
       ORDER BY seq DESC LIMIT 1
    `),
    lifeRun: db.prepare(`
      SELECT run_id AS "runId", oom_kills AS "oomKills" FROM resource_use
       WHERE session_id = @session AND source = 'session'
         AND (run_id = @lifeRun OR (first_at >= @start::timestamptz AND first_at <= @at::timestamptz))
       ORDER BY CASE WHEN run_id = @lifeRun THEN 1 ELSE 0 END, first_at DESC LIMIT 1
    `),
    lifeRow: quiet(`
      INSERT INTO resource_use (run_id, source, session_id, product_id, job, first_at, last_at, summarised_at, summarised_through, started_at, ended_at, live_s, oom_kills)
      SELECT @runId, 'session', s.id,
             CASE s.altitude
               WHEN 'product' THEN s.attach_id
               WHEN 'todo' THEN (SELECT t.product_id FROM todos t WHERE t.id = s.attach_id)
             END,
             COALESCE(s.mode, CASE s.altitude WHEN 'todo' THEN 'do' ELSE 'explore' END),
             @start::timestamptz, @at::timestamptz, @at::timestamptz, @at::timestamptz, @start::timestamptz, @at::timestamptz,
             extract(epoch FROM @at::timestamptz - @start::timestamptz)::float8, @oomKills::jsonb
        FROM sessions s WHERE s.id = @session
      ON CONFLICT (run_id, source) DO NOTHING
    `),
    samples: db.prepare(`
      SELECT at, interval_s AS "intervalS", cpu_s AS "cpuS", rss_bytes::float8 AS "rssBytes",
             throttled_s AS "throttledS", cpu_some_s AS "cpuSomeS", cpu_full_s AS "cpuFullS"
        FROM resource_samples WHERE run_id = ? AND source = ? ORDER BY at
    `),
    save: quiet(`
      UPDATE resource_use SET
        summarised_at = @now::timestamptz, summarised_through = @through::timestamptz,
        started_at = @startedAt::timestamptz, ended_at = @endedAt::timestamptz, live_s = @liveS, cpu_s = @cpuS,
        peak_rss_bytes = @peakRssBytes, p95_cpu = @p95Cpu, peak_cpu = @peakCpu, samples = @samples,
        throttled_s = @throttledS, cpu_some_s = @cpuSomeS, cpu_full_s = @cpuFullS,
        -- An exploration's row carries no mode, and a todo's from before modes is a Do.
        job = COALESCE(job, (
          SELECT COALESCE(s.mode, CASE s.altitude WHEN 'todo' THEN 'do' ELSE 'explore' END)
            FROM sessions s WHERE s.id = resource_use.session_id)),
        product_id = COALESCE(product_id, (
          SELECT CASE s.altitude
                   WHEN 'product' THEN s.attach_id
                   WHEN 'todo' THEN (SELECT t.product_id FROM todos t WHERE t.id = s.attach_id)
                 END
            FROM sessions s WHERE s.id = resource_use.session_id))
       WHERE run_id = @runId AND source = @source
    `),
    // A product's job, as its recent lives held it together (AFK-2625): each
    // life's use in each window it ran, from its samples, or at its peak
    // where it has none; summed per window, over how many ran. A sample's
    // use is its pod's working set, where the runner read it (AFK-11422): what
    // the kubelet counts against the pod, so a learned size carries no page
    // cache the kernel would drop first; its cgroup's memory.current, else
    // its tree's resident memory, from a runner from before.
    reading: db.prepare(`
      WITH lives AS (
        SELECT u.run_id, u.started_at, u.ended_at, u.p95_cpu,
               COALESCE((SELECT sum(v::bigint) FROM jsonb_each_text(u.sidecar_peaks) AS e(k, v)), 0) AS sidecars,
               k.at AS oom_at, k.limit_bytes AS oom_bytes,
               GREATEST(COALESCE(u.cgroup_peak_bytes, u.peak_rss_bytes, 0), COALESCE(k.limit_bytes, 0)) AS peak
          FROM resource_use u
          LEFT JOIN LATERAL (
            SELECT (o ->> 'at')::timestamptz AS at, (o ->> 'limitBytes')::bigint AS limit_bytes
              FROM jsonb_array_elements(COALESCE(u.oom_kills, '[]'::jsonb)) o
             ORDER BY (o ->> 'limitBytes')::bigint DESC NULLS LAST LIMIT 1
          ) k ON true
         WHERE u.source = 'session' AND u.product_id = @product AND u.job = @job
           AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = u.session_id
                              AND s.title LIKE ANY (SELECT jsonb_array_elements_text(@exceptTitles::jsonb)))
           AND u.summarised_through IS NOT NULL AND u.started_at IS NOT NULL AND u.ended_at IS NOT NULL
           AND u.ended_at >= @since::timestamptz
         ORDER BY u.ended_at DESC
         LIMIT @lives
      ),
      sampled AS (
        SELECT l.run_id, floor(extract(epoch FROM s.at) / @windowS)::bigint AS w,
               max(COALESCE(s.working_set_bytes, s.cgroup_bytes, s.rss_bytes))::float8 AS mem,
               (sum(s.cpu_s) / NULLIF(sum(s.interval_s), 0))::float8 AS cores
          FROM lives l JOIN resource_samples s ON s.run_id = l.run_id AND s.source = 'session'
         GROUP BY 1, 2
      ),
      uses AS (
        SELECT x.w,
               GREATEST(x.mem + l.sidecars,
                        CASE WHEN floor(extract(epoch FROM l.oom_at) / @windowS)::bigint = x.w THEN l.oom_bytes ELSE 0 END)::float8 AS mem,
               COALESCE(x.cores, 0) AS cores
          FROM sampled x JOIN lives l ON l.run_id = x.run_id
        UNION ALL
        -- A kill in a window its sampled life reported nothing in, as after its last report (AFK-6483).
        SELECT floor(extract(epoch FROM l.oom_at) / @windowS)::bigint, l.oom_bytes::float8, COALESCE(l.p95_cpu, 0)
          FROM lives l
         WHERE l.oom_bytes IS NOT NULL
           AND EXISTS (SELECT 1 FROM sampled x WHERE x.run_id = l.run_id)
           AND NOT EXISTS (SELECT 1 FROM sampled x WHERE x.run_id = l.run_id AND x.w = floor(extract(epoch FROM l.oom_at) / @windowS)::bigint)
        UNION ALL
        SELECT g.w, (l.peak + l.sidecars)::float8, COALESCE(l.p95_cpu, 0)
          FROM lives l,
               generate_series(floor(extract(epoch FROM l.started_at) / @windowS)::bigint,
                               floor(extract(epoch FROM l.ended_at) / @windowS)::bigint) AS g(w)
         WHERE NOT EXISTS (SELECT 1 FROM sampled x WHERE x.run_id = l.run_id)
      ),
      windows AS (
        SELECT sum(mem) / count(*) AS mem, sum(cores) / count(*) AS cores FROM uses GROUP BY w
      )
      SELECT (SELECT count(*) FROM lives)::int AS lives,
             (SELECT percentile_disc(@percentile::float8) WITHIN GROUP (ORDER BY mem) FROM windows)::float8 AS "memoryBytes",
             (SELECT percentile_disc(@percentile::float8) WITHIN GROUP (ORDER BY cores) FROM windows)::float8 AS cores
    `),
    prune: quiet(`
      DELETE FROM resource_samples WHERE id IN (
        SELECT s.id FROM resource_use u
          JOIN resource_samples s ON s.run_id = u.run_id AND s.source = u.source
         WHERE u.last_at < @before::timestamptz AND u.summarised_through = u.last_at
         LIMIT @limit)
    `),
  };

  /** Store samples, and stretch each run's registry row over them. */
  async function recordResourceSamples(batches: ResourceBatch[]): Promise<void> {
    const samples = samplesOf(batches);
    if (samples.length === 0) return;
    await stmts.write.run({ samples: JSON.stringify(samples), runs: JSON.stringify(runsOf(batches)) });
  }

  /**
   * Runs whose samples have moved past their summary, and which have either
   * gone quiet since `idleBefore` (ended), or have no summary yet, or one
   * older than `staleBefore` — so a long exploration's row reads something
   * while it is still live.
   */
  async function resourceRunsDue(q: { idleBefore: string; staleBefore: string; limit: number }): Promise<ResourceRunDue[]> {
    return (await stmts.due.all(q)) as ResourceRunDue[];
  }

  /** Every sample one run still holds, oldest first. */
  async function resourceSamplesOf(runId: string, source: ResourceSource): Promise<ResourceSample[]> {
    return ((await stmts.samples.all(runId, source)) as (ResourceSample & Record<CpuWaitField, number | null>)[]).map(sampleRead);
  }

  /** One run's row, or null. */
  async function resourceUseOf(runId: string, source: ResourceSource): Promise<ResourceUseRow | null> {
    return useRow((await stmts.row.get(runId, source)) as Parameters<typeof useRow>[0]);
  }

  /** A runner life's pod peaks (AFK-1291): the higher of what it held and this reading, each. */
  async function recordPodPeaks(runId: string, peaks: PodPeaks): Promise<void> {
    const held = await resourceUseOf(runId, "session");
    if (!held) return;
    await stmts.peaks.run({ runId, ...peaksWritten(held, peaks) });
  }

  /** One more kill onto a life's row, unless it holds it already. */
  async function addKill(run: { runId: string; oomKills: OomKillRecord[] | string | null }, kill: OomKillRecord): Promise<OomKillHeld> {
    const held = typeof run.oomKills === "string" ? (JSON.parse(run.oomKills) as OomKillRecord[]) : (run.oomKills ?? []);
    const next = withOomKill(held, kill);
    if (!next) return null;
    await stmts.oomWrite.run({ runId: run.runId, oomKills: JSON.stringify(next) });
    return held.some((k) => k.container === kill.container) ? "again" : "first";
  }

  /**
   * A session's container killed for memory (AFK-1291), on the runner life
   * it ended (AFK-6483), whose pod ends with it, so its life may have
   * reported nothing: on the row its life's samples made, else on a row of
   * its own for that life, with its product, job, start (its newest sizing
   * before the kill) and end (the kill), which the reading counts at the
   * kill's limit. The pod's end and the agent's OOM poll both come here, so
   * a kill both report is held once. Says what it held ({@link OomKillHeld}),
   * so a service's first kill is told (AFK-9965).
   */
  async function recordOomKill(sessionId: string, kill: OomKillRecord): Promise<OomKillHeld> {
    const sized = (await stmts.lifeStart.get({ session: sessionId, at: kill.at })) as { at: string | Date } | undefined;
    const start = sized ? new Date(sized.at).toISOString() : kill.at;
    const lifeRun = `oom:${sessionId}:${start}`;
    const run = (await stmts.lifeRun.get({ session: sessionId, lifeRun, start, at: kill.at })) as { runId: string; oomKills: OomKillRecord[] | string | null } | undefined;
    if (!run) {
      await stmts.lifeRow.run({ runId: lifeRun, session: sessionId, start, at: kill.at, oomKills: JSON.stringify([kill]) });
      return "first";
    }
    return addKill(run, kill);
  }

  /** The highest cgroup peak any of a session's runner lives reported (AFK-2624), or null where none did. */
  async function sessionCgroupPeak(sessionId: string): Promise<number | null> {
    const row = (await stmts.sessionPeak.get(sessionId)) as { peak: number | null } | undefined;
    return row?.peak ? Number(row.peak) : null;
  }

  /**
   * What each of a product's sessions of one job held while they ran together
   * (AFK-2625): over its last `lives` runner lives ended since `since`, the
   * p95 (nearest rank) of each `windowS` window's summed use over how many
   * ran in it. A life's use in a window is its highest sample there (its
   * container's cgroup in a cell, its tree's RSS elsewhere) plus its
   * sidecars' peaks, and at least an OOM kill's limit in the kill's window;
   * a life whose samples are gone counts at its peak in every window it
   * spanned. Null figures where no life is held. `exceptTitles` leaves out
   * the lives of sessions whose titles match one of these `LIKE` patterns:
   * a tech lead's codebase passes, which are sized as Dos (AFK-4571).
   */
  async function sessionUseReading(q: { productId: string; job: string; since: string; lives: number; windowS: number; exceptTitles?: readonly string[]; percentile?: number }): Promise<{ lives: number; memoryBytes: number | null; cores: number | null }> {
    const row = (await stmts.reading.get({ product: q.productId, job: q.job, since: q.since, lives: q.lives, windowS: q.windowS, exceptTitles: JSON.stringify(q.exceptTitles ?? []), percentile: (q.percentile ?? 95) / 100 })) as
      | { lives: number; memoryBytes: number | null; cores: number | null }
      | undefined;
    return { lives: Number(row?.lives ?? 0), memoryBytes: row?.memoryBytes == null ? null : Number(row.memoryBytes), cores: row?.cores == null ? null : Number(row.cores) };
  }

  /** Write a run's summary, through its last sample, with its session's job and product. */
  async function saveResourceSummary(runId: string, source: ResourceSource, summary: SummaryWritten): Promise<void> {
    await stmts.save.run({ runId, source, now: new Date().toISOString(), through: summary.endedAt, throttledS: null, cpuSomeS: null, cpuFullS: null, ...summary });
  }

  /**
   * Delete up to `limit` samples of runs that ended before `before` and are
   * summarised through their last sample. A run still going keeps its whole
   * series, however old its first sample. Returns how many went.
   */
  async function pruneResourceSamples(before: string, limit: number): Promise<number> {
    return (await stmts.prune.run({ before, limit })).changes;
  }

  return { recordResourceSamples, resourceRunsDue, resourceSamplesOf, resourceUseOf, saveResourceSummary, pruneResourceSamples, recordPodPeaks, recordOomKill, sessionCgroupPeak, sessionUseReading };
}
