import { prepareQuietly, type PgDb } from "./connection";
import { SIEM_ON } from "./siem";
import { METERED_LABEL, SHORTFALL_FLOOR_USD, type MeterRow } from "../gateway/meter";
import { repricePreemptedCuts, type Preemption } from "./meter-preempted";
import { cutMeterRows, REPRICE_FROM } from "./meter-reprice";
import { fromRow, rowOf, type GatewayHostTotal, type GatewayRequestQuery, type GatewayRequestRow } from "../gateway/log";

/**
 * The egress gateway's request log (AFK-1000): `gateway_requests`, one row
 * per request a cell's gateway saw, and `gateway_request_days`, its counts
 * per day, session, host and verdict, kept longer. See `../gateway/log.ts`.
 * A batch is one statement: the new rows, and their day's counts.
 *
 * Every write is quiet and evicts nothing: no page reads either table, and
 * a cell ships its log every ten seconds.
 */
export function makeGatewayLog(db: PgDb) {
  const quiet = (source: string) => prepareQuietly(db, source, { evicts: false });
  const stmts = {
    write: quiet(`
      WITH incoming AS (
        SELECT * FROM json_to_recordset(@rows::json) AS r(
          ref text, cell_id text, pod text, at timestamptz, layer text, session_id text, client_id text, product_id text, job text,
          host text, method text, path text, status integer, verdict text, details text, bytes_in bigint, bytes_out bigint, ms integer)
      ), fresh AS (
        INSERT INTO gateway_requests
          (ref, cell_id, pod, at, layer, session_id, client_id, product_id, job, host, method, path, status, verdict, details, bytes_in, bytes_out, ms)
        SELECT ref, cell_id, pod, at, layer, session_id, client_id, product_id, job, host, method, path, status, verdict, details, bytes_in, bytes_out, ms
          FROM incoming
        ON CONFLICT (ref) DO NOTHING
        RETURNING *
      ), metered AS (
        -- What each model request spent, as the gateway's meter read it (AFK-5730).
        INSERT INTO model_meter
          (ref, at, session_id, client_id, product_id, job, account_id, model, input_tokens, output_tokens, cache_read_tokens,
           cache_write_5m_tokens, cache_write_1h_tokens, web_searches, estimated, cost_usd, asked_model, fast)
        SELECT * FROM json_to_recordset(@meters::json) AS m(
          ref text, at timestamptz, session_id text, client_id text, product_id text, job text, account_id text, model text,
          input_tokens bigint, output_tokens bigint, cache_read_tokens bigint, cache_write_5m_tokens bigint, cache_write_1h_tokens bigint,
          web_searches integer, estimated boolean, cost_usd float8, asked_model text, fast boolean)
        ON CONFLICT (ref) DO NOTHING
        RETURNING session_id, account_id, at, client_id, product_id, job, cost_usd
      ), hours AS (
        -- And each session's hour of them, on each account, which the ledger is read against (AFK-5730):
        -- a few rows a session an hour, where the requests are a thousand and more an hour.
        INSERT INTO model_meter_hours AS h (session_id, account_id, hour, client_id, product_id, job, cost_usd, requests, first_at, last_at)
        SELECT session_id, COALESCE(account_id, ''), date_trunc('hour', at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
               max(client_id), max(product_id), max(job), sum(cost_usd), count(*), min(at), max(at)
          FROM metered GROUP BY 1, 2, 3
        ON CONFLICT (session_id, account_id, hour) DO UPDATE SET
          cost_usd = h.cost_usd + excluded.cost_usd,
          requests = h.requests + excluded.requests,
          first_at = LEAST(h.first_at, excluded.first_at),
          last_at = GREATEST(h.last_at, excluded.last_at)
      ), siem AS (
        -- Each new request, copied for the SIEM export while a sink is on (AFK-1061).
        INSERT INTO siem_outbox (stream, session_id, client_id, product_id, record)
        SELECT 'gateway', session_id, client_id, product_id, to_jsonb(fresh) FROM fresh WHERE ${SIEM_ON} ORDER BY at, ref
      ), counted AS (
        INSERT INTO gateway_request_days (day, session_id, host, verdict, client_id, product_id, requests, bytes_in, bytes_out)
        SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD'), COALESCE(session_id, ''), host, verdict, max(client_id), max(product_id),
               count(*), sum(bytes_in), sum(bytes_out)
          FROM fresh GROUP BY 1, 2, 3, 4
        ON CONFLICT (day, session_id, host, verdict) DO UPDATE SET
          requests = gateway_request_days.requests + excluded.requests,
          bytes_in = gateway_request_days.bytes_in + excluded.bytes_in,
          bytes_out = gateway_request_days.bytes_out + excluded.bytes_out
      )
      SELECT count(*)::int AS n FROM fresh
    `),
    pruneRows: quiet(`DELETE FROM gateway_requests WHERE ref IN (SELECT ref FROM gateway_requests WHERE at < @before::timestamptz LIMIT @limit)`),
    pruneDays: quiet(`DELETE FROM gateway_request_days WHERE day < @day`),
    // The meter's rows are kept as long as the day counts: they are what a session's spend is checked against (AFK-5730).
    pruneMeter: quiet(`DELETE FROM model_meter WHERE ref IN (SELECT ref FROM model_meter WHERE at < @day::timestamptz LIMIT @limit)`),
    pruneMeterHours: quiet(`DELETE FROM model_meter_hours WHERE hour < @day::timestamptz`),
  };

  /**
   * Keep a batch of requests, each once, and add the new ones to their day's
   * counts, with the meter's priced rows for those it counted (AFK-5730,
   * `meterRowOf`). How many requests were new.
   */
  async function recordGatewayRequests(rows: GatewayRequestRow[], meters: MeterRow[] = []): Promise<number> {
    if (rows.length === 0) return 0;
    const got = (await stmts.write.get({ rows: JSON.stringify(rows.map(rowOf)), meters: JSON.stringify(meters) })) as { n: number } | undefined;
    return got?.n ?? 0;
  }

  /**
   * Price again the cuts on these sessions' pods' side that their pods'
   * preemption explains (AFK-7292, `repricePreemptedCuts`), from the last
   * hour: once a cut's line arrives, and once a preemption is recorded,
   * since either can come first. How many requests changed.
   */
  async function repricePreempted(sessions: string[], preemptions: Preemption[] = []): Promise<number> {
    if (sessions.length === 0) return 0;
    const since = new Date(Date.now() - 60 * 60_000).toISOString();
    return repricePreemptedCuts((sql, args) => db.prepare(sql).all(args), {
      since,
      sessions,
      preemptions,
      unread: "ceiling",
      atomically: (write) => db.transaction(write)(),
    });
  }

  function narrowed(q: GatewayRequestQuery) {
    const where: string[] = [];
    const args: Record<string, unknown> = {};
    if (q.sessionId) (where.push("session_id = @sessionId"), (args.sessionId = q.sessionId));
    if (q.productId) (where.push("product_id = @productId"), (args.productId = q.productId));
    if (q.clientId) (where.push("client_id = @clientId"), (args.clientId = q.clientId));
    if (q.since) (where.push("at >= @since::timestamptz"), (args.since = q.since));
    if (q.before && q.beforeRef) (where.push("(at, ref) < (@before::timestamptz, @beforeRef)"), (args.before = q.before), (args.beforeRef = q.beforeRef));
    else if (q.before) (where.push("at < @before::timestamptz"), (args.before = q.before));
    return { where: where.length ? `WHERE ${where.join(" AND ")}` : "", args };
  }

  /** Requests, newest first (ties by ref), narrowed to a session, product or client and a stretch of time. */
  async function listGatewayRequests(q: GatewayRequestQuery = {}): Promise<GatewayRequestRow[]> {
    const { where, args } = narrowed(q);
    args.limit = Math.min(Math.max(q.limit ?? 200, 1), 5000);
    const sql = `SELECT * FROM gateway_requests ${where} ORDER BY at DESC, ref DESC LIMIT @limit`;
    return ((await db.prepare(sql).all(args)) as Record<string, unknown>[]).map(fromRow);
  }

  /** Per host, every kept request the query narrows to, however many: the most bytes sent first (AFK-4151). */
  async function gatewayHostTotals(q: GatewayRequestQuery = {}): Promise<GatewayHostTotal[]> {
    const { where, args } = narrowed(q);
    const sql = `SELECT host, count(*)::bigint AS requests, sum(bytes_in)::bigint AS sent, sum(bytes_out)::bigint AS received,
        count(*) FILTER (WHERE verdict <> 'allowed')::bigint AS refused, min(at) AS first_at, max(at) AS last_at
      FROM gateway_requests ${where} GROUP BY host ORDER BY sent DESC, requests DESC, host`;
    const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
    return ((await db.prepare(sql).all(args)) as Record<string, unknown>[]).map((r) => ({
      host: String(r.host),
      requests: Number(r.requests),
      bytesSent: Number(r.sent),
      bytesReceived: Number(r.received),
      refused: Number(r.refused),
      firstAt: iso(r.first_at),
      lastAt: iso(r.last_at),
    }));
  }

  /** Delete up to `limit` rows older than `before`, and every day's counts and up to `limit` meter rows older than `daysBefore`. How many request rows and meter rows went, each of which a batch caps. */
  async function pruneGatewayRequests(before: string, limit: number, daysBefore: string): Promise<{ rows: number; meter: number }> {
    await stmts.pruneDays.run({ day: daysBefore.slice(0, 10) });
    const meter = (await stmts.pruneMeter.run({ day: daysBefore.slice(0, 10), limit })).changes;
    await stmts.pruneMeterHours.run({ day: daysBefore.slice(0, 10) });
    return { rows: (await stmts.pruneRows.run({ before, limit })).changes, meter };
  }

  /*
   * The meter against the ledger (AFK-5730). A metered request is charged to
   * the session that will pay for it in the ledger: its own, or for a
   * research pod (job `research`) the parent its runs name, whose rows carry
   * the research's cost. So a session's metered dollars and its ledger rows
   * describe the same work, and the gap between them is what its pod didn't
   * report.
   */
  const charged = `
    SELECT COALESCE(rr.session_id, x.session_id) AS sid, x.*
      FROM model_meter_hours x
      LEFT JOIN LATERAL (SELECT session_id FROM research_runs WHERE x.job = 'research' AND pod_id = x.session_id LIMIT 1) rr ON true`;
  // Each span seeks its own index: a product's hours, an account's, or every hour (AFK-5730's Verify, F1).
  // An hour that began within the hour before a span's start counts whole, so the meter is never read short.
  const spanHours = `
    SELECT s.k, x.* FROM s JOIN model_meter_hours x
        ON s.product IS NOT NULL AND x.product_id = s.product AND x.hour > s.lo - interval '1 hour' AND x.hour < s.hi
    UNION ALL
    SELECT s.k, x.* FROM s JOIN model_meter_hours x
        ON s.product IS NULL AND s.account IS NOT NULL AND x.account_id = s.account AND x.hour > s.lo - interval '1 hour' AND x.hour < s.hi
    UNION ALL
    SELECT s.k, x.* FROM s JOIN model_meter_hours x
        ON s.product IS NULL AND s.account IS NULL AND x.hour > s.lo - interval '1 hour' AND x.hour < s.hi`;
  const excessStmt = db.prepare(`
    WITH s AS (
      SELECT * FROM json_to_recordset(@spans::json) AS s(k integer, lo timestamptz, hi timestamptz, product text, account text)
    ), m AS (
      SELECT c.k, COALESCE(rr.session_id, c.session_id) AS sid, sum(c.cost_usd) AS usd
        FROM (${spanHours}) c
        LEFT JOIN LATERAL (SELECT session_id FROM research_runs WHERE c.job = 'research' AND pod_id = c.session_id LIMIT 1) rr ON true
       GROUP BY 1, 2
    )
    SELECT s.k, COALESCE(sum(GREATEST(0, m.usd - COALESCE(l.usd, 0))), 0)::float8 AS usd
      FROM s LEFT JOIN m ON m.k = s.k
      -- The session's own ledger rows in the span; on an account's span, only those that account paid. Found by
      -- the session alone and kept by FILTER, so no plan meets the span's whole week of spend through its time.
      LEFT JOIN LATERAL (
        SELECT sum(sp.cost_usd) FILTER (WHERE sp.at >= s.lo AND sp.at < s.hi AND (s.account IS NULL OR sp.account_id = s.account)) AS usd
          FROM spend sp WHERE sp.session_id = m.sid
      ) l ON m.sid IS NOT NULL
     GROUP BY s.k`);
  const shortfallStmt = db.prepare(`
    WITH recent AS (
      SELECT DISTINCT sid FROM (${charged} WHERE x.hour > @since::timestamptz - interval '1 hour') c
    ), m AS (
      SELECT sid, sum(cost_usd) AS usd, min(first_at) AS first_at, max(last_at) AS last_at,
             (array_agg(product_id ORDER BY last_at DESC))[1] AS product_id,
             (array_agg(account_id ORDER BY last_at DESC) FILTER (WHERE account_id <> ''))[1] AS account_id
        FROM (${charged} WHERE COALESCE(rr.session_id, x.session_id) IN (SELECT sid FROM recent)) c
       GROUP BY sid
    )
    SELECT m.sid AS session_id, m.usd - COALESCE(l.usd, 0) AS short_usd, m.product_id, m.account_id, s.status
      FROM m JOIN sessions s ON s.id = m.sid
      -- Only what was charged once the meter counted the session, and never a row dated past now: a session
      -- older than the meter isn't let its earlier rows stand for spend the meter has since seen, nor a row its
      -- pod dated ahead (an eval's startedAt) stand for spend not yet made.
      LEFT JOIN LATERAL (
        SELECT sum(sp.cost_usd) FILTER (WHERE sp.at >= m.first_at AND sp.at <= @now::timestamptz) AS usd FROM spend sp WHERE sp.session_id = m.sid
      ) l ON true
     WHERE m.usd - COALESCE(l.usd, 0) > @floor::float8 AND m.last_at < @quietSince::timestamptz
     ORDER BY m.sid`);

  /**
   * Each span's metered dollars past what the ledger holds, summed over the
   * sessions metered in it: a session's ledger rows in the span against its
   * metered requests in the span, never less than nothing. Narrowed to a
   * product, or an account, where the span names one. One statement however
   * many spans. Read off each session's hours of metering
   * (`model_meter_hours`), so an hour that began in the hour before the
   * span's start counts whole: the excess can only read high at the edge.
   * On an account's span, a session's ledger rows on that account alone.
   */
  async function meteredExcess(spans: { from: string; to: string; productId?: string | null; accountId?: string | null }[]): Promise<number[]> {
    if (spans.length === 0) return [];
    // Every span in one statement, as the ledger's own spans are (AFK-2126).
    const rows = (await excessStmt.all({
      spans: JSON.stringify(spans.map((s, k) => ({ k, lo: s.from, hi: s.to, product: s.productId ?? null, account: s.accountId ?? null }))),
    })) as { k: number; usd: number }[];
    const by = new Map(rows.map((r) => [Number(r.k), Number(r.usd)]));
    return spans.map((_, k) => by.get(k) ?? 0);
  }

  /**
   * The sessions metered since `since` whose whole metered spend is more
   * than `floor` past their whole ledger, with no metered request since
   * `quietSince`: what the ledger is short of, each with the product and
   * account its newest requests named, and its status.
   */
  async function meteredShortfalls(q: { since: string; quietSince: string; floor: number; now?: string }): Promise<{ sessionId: string; shortUsd: number; productId: string | null; accountId: string | null; status: string }[]> {
    const rows = (await shortfallStmt.all({ since: q.since, quietSince: q.quietSince, floor: q.floor, now: q.now ?? new Date().toISOString() })) as Record<string, unknown>[];
    return rows.map((r) => ({
      sessionId: String(r.session_id),
      shortUsd: Number(r.short_usd),
      productId: (r.product_id as string | null) ?? null,
      accountId: (r.account_id as string | null) ?? null,
      status: String(r.status),
    }));
  }

  // The quiet sessions metered since `since` whose rows the sweep wrote stand above what their ledger is short of,
  // reckoned as `cutMeterRows` reckons it: the hours' index, then each session's own rows.
  const coveredStmt = db.prepare(`
    WITH recent AS (
      SELECT DISTINCT sid FROM (${charged} WHERE x.hour > @since::timestamptz - interval '1 hour') c
    ), m AS (
      SELECT sid, sum(cost_usd) AS usd, min(first_at) AS first_at, max(last_at) AS last_at
        FROM (${charged} WHERE COALESCE(rr.session_id, x.session_id) IN (SELECT sid FROM recent)) c
       GROUP BY sid
    )
    SELECT m.sid FROM m JOIN sessions s ON s.id = m.sid
     CROSS JOIN LATERAL (
       SELECT sum(sp.cost_usd) FILTER (WHERE sp.label IS DISTINCT FROM @label AND sp.at >= m.first_at AND sp.at <= @now::timestamptz) AS reported,
              sum(sp.cost_usd) FILTER (WHERE sp.source = 'session' AND sp.label = @label AND sp.at >= @from::timestamptz) AS written
         FROM spend sp WHERE sp.session_id = m.sid
     ) l
     WHERE s.status IN (SELECT json_array_elements_text(@statuses::json)) AND m.last_at < @quietSince::timestamptz AND l.written > 0
       AND (m.usd - COALESCE(l.reported, 0) <= @floor::float8 OR m.usd - COALESCE(l.reported, 0) < l.written - 1e-9)
     ORDER BY m.sid`);

  /**
   * Cut the rows the spend meter's sweep wrote for each session metered since
   * `since` to what its ledger is short of at `now` (`cutMeterRows`),
   * reckoned from its whole metering as `meteredShortfalls` reckons it
   * (AFK-10960). A row written for a turn the ledger then reports, as a
   * resumed CLI's first figure reports the turn its lost runner never did,
   * comes off; spend the ledger still lacks, such as a session's child runs,
   * stays. Only a session the write would judge is cut: one in `statuses`
   * with nothing metered since `quietSince`, since a turn's result can reach
   * the ledger before its last metered calls do. The sessions are chosen in
   * a read outside any transaction, and only those the cut changes are cut,
   * in one: a re-price's cut of the same session (`takeOffMeter`, run
   * `atomically`) then comes wholly before or after it. The sessions whose
   * rows changed.
   */
  async function cutCoveredMeterRows(q: { since: string; quietSince: string; statuses: string[]; now: string }): Promise<string[]> {
    const sids = (
      (await coveredStmt.all({
        since: q.since,
        quietSince: q.quietSince,
        now: q.now,
        statuses: JSON.stringify(q.statuses),
        label: METERED_LABEL,
        from: REPRICE_FROM,
        floor: SHORTFALL_FLOOR_USD,
      })) as { sid: string }[]
    ).map((r) => r.sid);
    if (sids.length === 0) return [];
    return db.transaction(() => cutMeterRows((sql, args) => db.prepare(sql).all(args), sids, REPRICE_FROM, q.now))();
  }

  const kiroRequestsStmt = db.prepare(`
    SELECT d.session_id, sum(d.requests)::bigint AS requests
      FROM gateway_request_days d JOIN sessions s ON s.id = d.session_id
     WHERE d.day >= @day AND d.host LIKE 'runtime.%.kiro.dev' AND d.verdict = 'allowed' AND s.spawn_account_id = @account
     GROUP BY d.session_id ORDER BY d.session_id`);

  /**
   * How many requests each session spawned on a Kiro account sent Kiro's
   * runtime since `day` (YYYY-MM-DD), as the cell gateway counted them,
   * outside the session's pod (AFK-6742): what the reconciliation splits a
   * shortfall by. Sessions it counted none for are absent.
   */
  async function kiroRuntimeRequests(accountId: string, day: string): Promise<Map<string, number>> {
    const rows = (await kiroRequestsStmt.all({ account: accountId, day })) as { session_id: string; requests: number | string }[];
    return new Map(rows.map((r) => [r.session_id, Number(r.requests)]));
  }

  // A lost turn runs from the newest `init` before its session's mid-turn
  // `runner_lost` to that loss, with no `result` between: both seeks walk
  // back over that turn's own events on `idx_events_session`, `(type || '')`
  // keeping the planner off `idx_events_type_at`, as `sessionTurns` does.
  const kiroLostStmt = db.prepare(`
    WITH since AS (
      SELECT COALESCE((SELECT max(at) FROM spend WHERE at > @since AND account_id = @account AND label = @label), @since::timestamptz) AS at
    ), seen AS (
      SELECT DISTINCT g.session_id FROM gateway_requests g, since
       WHERE g.at > since.at AND g.host LIKE 'runtime.%.kiro.dev' AND g.verdict = 'allowed' AND g.session_id IS NOT NULL
    ), lost AS (
      SELECT l.session_id, l.seq, l.created_at
        FROM seen JOIN sessions s ON s.id = seen.session_id AND s.spawn_account_id = @account
        JOIN session_events l ON l.session_id = seen.session_id AND l.type = 'runner_lost', since
       WHERE l.created_at > since.at AND l.payload ->> 'kind' = 'mid_turn'
    ), spans AS (
      SELECT lost.session_id, i.created_at AS began, lost.created_at AS ended
        FROM lost CROSS JOIN LATERAL (
          SELECT e.seq, e.created_at FROM session_events e
           WHERE e.session_id = lost.session_id AND (e.type || '') = 'sdk' AND e.seq < lost.seq AND e.payload ->> 'subtype' = 'init'
           ORDER BY e.seq DESC LIMIT 1
        ) i
       WHERE NOT EXISTS (
         SELECT 1 FROM session_events r
          WHERE r.session_id = lost.session_id AND (r.type || '') = 'sdk' AND r.seq > i.seq AND r.seq < lost.seq AND r.payload ->> 'type' = 'result')
    )
    SELECT spans.session_id, count(*)::bigint AS requests
      FROM spans JOIN gateway_requests g
        ON g.session_id = spans.session_id AND g.at >= spans.began AND g.at <= spans.ended
       AND g.host LIKE 'runtime.%.kiro.dev' AND g.verdict = 'allowed'
     GROUP BY spans.session_id ORDER BY spans.session_id`);

  /**
   * How many requests each session spawned on a Kiro account sent Kiro's
   * runtime in turns it lost mid-turn since `since` or the account's newest
   * row labelled `label`, whichever is later (AFK-9101): a turn's credits
   * reach its pod only at the turn's end, so a pod lost mid-turn reports
   * none of them, and the reconciliation puts its shortfall on these.
   * Sessions with no lost turn are absent.
   */
  async function kiroLostTurnRequests(accountId: string, since: string, label: string): Promise<Map<string, number>> {
    const rows = (await kiroLostStmt.all({ account: accountId, since, label })) as { session_id: string; requests: number | string }[];
    return new Map(rows.map((r) => [r.session_id, Number(r.requests)]));
  }

  // The `no-eval` gate's read (AFK-9442): a few minutes of rows on `idx_gateway_requests_at`, narrowed to one cell's evals.
  const evalSendersStmt = db.prepare(`
    SELECT session_id, max(at) AS last_at FROM gateway_requests
     WHERE at >= @since::timestamptz AND cell_id = @cellId AND job = 'eval'
     GROUP BY session_id ORDER BY 2 DESC LIMIT 20
  `);

  /** Each session that sent an eval's request through a cell's gateway since `since`, newest first, with its last one. */
  async function evalSendersInCell(cellId: string, since: string): Promise<{ sessionId: string | null; lastAt: string }[]> {
    const rows = (await evalSendersStmt.all({ cellId, since })) as { session_id: string | null; last_at: string | Date }[];
    return rows.map((r) => ({ sessionId: r.session_id, lastAt: new Date(r.last_at).toISOString() }));
  }

  return { recordGatewayRequests, repricePreempted, listGatewayRequests, gatewayHostTotals, pruneGatewayRequests, meteredExcess, meteredShortfalls, cutCoveredMeterRows, kiroRuntimeRequests, kiroLostTurnRequests, evalSendersInCell };
}
