import type { Driver } from "./driver-types";
import { cutOutputTokens, METERED_LABEL, SHORTFALL_FLOOR_USD } from "../gateway/meter";
import { meteredCost } from "../model-prices";

/** The first day the meter wrote a row (AFK-5730 landed on 9 Nov 2026), and so the first a cut stream was charged at its ceiling. */
export const REPRICE_FROM = "2026-11-09T00:00:00.000Z";

/** A metered request with no stop reason, as the store holds it, with its log line's end. */
interface CutRow {
  ref: string;
  at: Date | string;
  sid: string;
  account_id: string | null;
  model: string | null;
  next_model: string | null;
  input_tokens: number | string;
  output_tokens: number | string;
  cache_read_tokens: number | string;
  cache_write_5m_tokens: number | string;
  cache_write_1h_tokens: number | string;
  web_searches: number | string;
  cost_usd: number | string;
  details: string | null;
  bytes_out: number | string | null;
}

/**
 * Re-price the cut streams the meter charged before AFK-7169, and the
 * spend rows written from them, and return how many requests changed.
 *
 * Each `estimated` row in `model_meter` since `REPRICE_FROM` is priced again
 * by the rule `meterRowOf` now follows. One the gateway itself cut (its log
 * line in `gateway_requests` reads `downstream_local_disconnect`) is charged
 * the bytes it passed down as output, never its ceiling; the usage it had
 * reported stands. One that named no model is priced on the model of the
 * same session's next metered request, the CLI's retry of the same body,
 * and at the dearest rate where none follows. Anything else keeps its
 * ceiling. Each session's hours (`model_meter_hours`) lose what its rows did.
 *
 * Then each such session's rows labelled `METERED_LABEL` are cut to what
 * its ledger is now short of (`takeOffMeter`).
 *
 * That shortfall is reckoned a second time, beside `meteredShortfalls` in
 * `gateway-log.ts`, on purpose: the migrations' seeds, the re-price of
 * preempted cuts (AFK-7292) and the sweep's cut of what a ledger has
 * caught up with (`cutMeterRows`, AFK-10960) share it, and a seed must keep
 * reading as it did when it ran, whatever the sweep's write becomes. A gateway cut's
 * reported output isn't kept on its row, so it is charged its bytes alone;
 * mid-stream that report is the message's first token or so.
 *
 * Takes the bare driver, so a migration's seed runs it. Again from anywhere:
 * a second run finds every price already right and changes nothing.
 */
export async function repriceCutStreams(driver: Pick<Driver, "query">): Promise<number> {
  const rows = (
    await driver.query(
      `SELECT m.ref, m.at, COALESCE(rr.session_id, m.session_id) AS sid, m.account_id, m.model,
              m.input_tokens, m.output_tokens, m.cache_read_tokens, m.cache_write_5m_tokens, m.cache_write_1h_tokens,
              m.web_searches, m.cost_usd, g.details, g.bytes_out,
              (SELECT n.model FROM model_meter n
                WHERE m.model IS NULL AND n.session_id = m.session_id AND n.at > m.at AND n.model IS NOT NULL
                ORDER BY n.at LIMIT 1) AS next_model
         FROM model_meter m
         LEFT JOIN gateway_requests g ON g.ref = m.ref
         LEFT JOIN LATERAL (SELECT session_id FROM research_runs WHERE m.job = 'research' AND pod_id = m.session_id LIMIT 1) rr ON true
        WHERE m.estimated AND m.at >= $1::timestamptz`,
      [REPRICE_FROM],
    )
  ).rows as unknown as CutRow[];
  const changed = rows.flatMap((r) => {
    const model = r.model ?? r.next_model;
    const old = Number(r.output_tokens);
    // A row whose log line is gone (past the log's days) keeps the output it was charged.
    const outputTokens = r.details === null && r.bytes_out === null ? old : cutOutputTokens({ details: r.details, bytesOut: Number(r.bytes_out ?? 0), outputTokens: 0, maxTokens: old });
    const cost = meteredCost(model ?? "", {
      inputTokens: Number(r.input_tokens),
      outputTokens,
      cacheReadTokens: Number(r.cache_read_tokens),
      cacheWrite5mTokens: Number(r.cache_write_5m_tokens),
      cacheWrite1hTokens: Number(r.cache_write_1h_tokens),
      webSearches: Number(r.web_searches),
    });
    const delta = cost - Number(r.cost_usd);
    if (Math.abs(delta) < 1e-9 && model === r.model) return [];
    return [{ ref: r.ref, at: new Date(r.at).toISOString(), session_id: r.sid, account_id: r.account_id ?? "", model, output_tokens: outputTokens, cost_usd: cost, old_cost: Number(r.cost_usd), delta }];
  });
  return takeOffMeter(overDriver(driver), changed, REPRICE_FROM);
}

/** A statement with `@name` parameters, run over the store's connection or a migration's bare driver. */
export type Run = (sql: string, args: Record<string, unknown>) => Promise<Record<string, unknown>[]>;

/** {@link Run} over a bare driver, as a migration's seed holds it: each `@name` numbered as it first comes. */
export function overDriver(driver: Pick<Driver, "query">): Run {
  return async (sql, args) => {
    const names: string[] = [];
    const text = sql.replace(/@([A-Za-z_]\w*)/g, (_, name: string) => {
      if (!names.includes(name)) names.push(name);
      return `$${names.indexOf(name) + 1}`;
    });
    return (await driver.query(text, names.map((n) => args[n]))).rows as Record<string, unknown>[];
  };
}

/** A metered request priced again: its new model, output and cost, and the difference that makes. */
export interface Repriced {
  ref: string;
  session_id: string;
  model: string | null;
  output_tokens: number;
  cost_usd: number;
  /** What the row cost when it was read: the write claims only a row still at it. */
  old_cost: number;
  delta: number;
  /** The act of afk's the hub recorded that chose a pod-side cut's floor, and when (AFK-8849): kept on its row. */
  floored_by?: string;
  floored_at?: string;
}

/**
 * Write requests priced again (AFK-7169, AFK-7292): each `model_meter` row,
 * the hour of the session it names (`model_meter_hours`) by the difference,
 * and each such session's rows labelled `METERED_LABEL` since `from` cut to
 * what its ledger is now short of (`cutMeterRows`).
 *
 * The first write is the claim: it changes a row only while its cost is still
 * the one read, so two runs that read the same row at once move its hour and
 * its session's rows once, by whichever wrote it first. A row priced for an
 * act of afk's keeps the act (`floored_by`, `floored_at`); the columns are
 * named only where one is, since the migrations before them write none.
 * How many it changed.
 */
export async function takeOffMeter(run: Run, changed: Repriced[], from: string): Promise<number> {
  if (changed.length === 0) return 0;
  const acts = changed.some((c) => c.floored_by !== undefined);
  const claimed = new Set(
    (
      await run(
        `UPDATE model_meter m SET model = c.model, output_tokens = c.output_tokens, cost_usd = c.cost_usd${acts ? ", floored_by = c.floored_by, floored_at = c.floored_at" : ""}
           FROM json_to_recordset(@json::json) AS c(ref text, model text, output_tokens bigint, cost_usd float8, old_cost float8${acts ? ", floored_by text, floored_at timestamptz" : ""})
          WHERE m.ref = c.ref AND m.cost_usd = c.old_cost
          RETURNING m.ref`,
        { json: JSON.stringify(changed) },
      )
    ).map((r) => r.ref as string),
  );
  const mine = changed.filter((c) => claimed.has(c.ref));
  if (mine.length === 0) return 0;
  const json = JSON.stringify(mine);
  // Each hour by the session the meter row names, as the meter wrote it, never the research parent.
  await run(
    `UPDATE model_meter_hours h SET cost_usd = GREATEST(0, h.cost_usd + d.delta)
       FROM (SELECT m.session_id, COALESCE(m.account_id, '') AS account_id,
                    date_trunc('hour', m.at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS hour, sum(c.delta) AS delta
               FROM json_to_recordset(@json::json) AS c(ref text, delta float8)
               JOIN model_meter m ON m.ref = c.ref
              GROUP BY 1, 2, 3) d
      WHERE h.session_id = d.session_id AND h.account_id = d.account_id AND h.hour = d.hour`,
    { json },
  );
  await cutMeterRows(run, [...new Set(mine.map((c) => c.session_id))], from);
  return mine.length;
}

/**
 * Cut each of `sessions`' rows labelled `METERED_LABEL` since `from` to what
 * its ledger is now short of, as `meteredShortfalls` reckons it: its whole
 * metered spend past its other rows since it was first metered. Each row
 * keeps its date and is scaled by the same share, and a session no longer
 * short by `SHORTFALL_FLOOR_USD` loses them. A row is never raised. What a
 * re-price ends with (`takeOffMeter`), and what the spend meter's sweep runs
 * once a session's ledger has caught up with what was written for it
 * (AFK-10960): a resumed CLI's first figure carries the turn its lost
 * runner never reported. Rows dated past `now` (else the store's clock)
 * aren't counted as the ledger's. The sessions whose rows changed.
 */
export async function cutMeterRows(run: Run, sessions: string[], from: string, now?: string): Promise<string[]> {
  if (sessions.length === 0) return [];
  const rows = await run(
    `WITH sids AS (
       SELECT DISTINCT sid FROM json_array_elements_text(@sids::json) AS sid
     ), m AS (
       SELECT COALESCE(rr.session_id, x.session_id) AS sid, sum(x.cost_usd) AS usd, min(x.first_at) AS first_at
         FROM model_meter_hours x
         LEFT JOIN LATERAL (SELECT session_id FROM research_runs WHERE x.job = 'research' AND pod_id = x.session_id LIMIT 1) rr ON true
        WHERE COALESCE(rr.session_id, x.session_id) IN (SELECT sid FROM sids)
        GROUP BY 1
     ), owed AS (
       SELECT m.sid,
              m.usd - COALESCE((SELECT sum(sp.cost_usd) FROM spend sp
                                 WHERE sp.session_id = m.sid AND sp.at >= m.first_at AND sp.at <= COALESCE(@now::timestamptz, now())
                                   AND sp.label IS DISTINCT FROM @label), 0) AS short,
              (SELECT sum(sp.cost_usd) FROM spend sp
                WHERE sp.session_id = m.sid AND sp.source = 'session' AND sp.label = @label AND sp.at >= @from::timestamptz) AS written
         FROM m
     ), scaled AS (
       SELECT sid, CASE WHEN short <= @floor::float8 THEN 0 ELSE LEAST(1, short / written) END AS share
         FROM owed WHERE written > 0
     ), gone AS (
       DELETE FROM spend sp USING scaled s
        WHERE s.share = 0 AND sp.session_id = s.sid AND sp.source = 'session' AND sp.label = @label AND sp.at >= @from::timestamptz
       RETURNING sp.session_id
     ), cut AS (
       UPDATE spend sp SET cost_usd = sp.cost_usd * s.share
         FROM scaled s
        WHERE s.share > 0 AND s.share < 1 AND sp.session_id = s.sid AND sp.source = 'session' AND sp.label = @label AND sp.at >= @from::timestamptz
       RETURNING sp.session_id
     )
     SELECT session_id FROM gone UNION SELECT session_id FROM cut`,
    { sids: JSON.stringify(sessions), label: METERED_LABEL, floor: SHORTFALL_FLOOR_USD, from, now: now ?? null },
  );
  return rows.map((r) => String(r.session_id)).sort();
}
