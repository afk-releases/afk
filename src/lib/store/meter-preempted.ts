import { POD_CUT, PREEMPT_WINDOW_MS, preemptedCutOutputTokens, RESTART_CUT_MS, RESTART_LOST_MS, TAKEN_WINDOW_MS } from "../gateway/meter";
import { meteredCost } from "../model-prices";
import { REPRICE_FROM, takeOffMeter, type Repriced, type Run } from "./meter-reprice";

/** A scheduler's preemption of a session's pod, as its `pod_ended` event records it, passed in where the event may not be written yet. */
export interface Preemption {
  session: string;
  at: string;
}

/**
 * The hub's records of an act of afk's that ends a session's pod (AFK-7292,
 * AFK-8849), each one nothing in the pod can write, by the event it is:
 * the scheduler's preemption, as the cell agent read it (`pod_ended`); the
 * hub taking the session's process (`process_taken`); and the hub reading
 * its runner as dead just after a hub server started (`runner_lost`).
 */
export type HubAct = "pod_ended" | "process_taken" | "runner_lost";

/** A cut on the pod's side within the window after an act of afk's on its pod, as the store holds it, with what the gateway counted and the act. */
interface PreemptedRow {
  ref: string;
  session_id: string;
  model: string | null;
  asked_model: string | null;
  next_model: string | null;
  fast: boolean | null;
  input_tokens: number | string;
  output_tokens: number | string;
  cache_read_tokens: number | string;
  cache_write_5m_tokens: number | string;
  cache_write_1h_tokens: number | string;
  web_searches: number | string;
  cost_usd: number | string;
  path: string | null;
  bytes_out: number | string;
  ms: number | string | null;
  floored_by: HubAct;
  floored_at: Date | string;
}

const PREEMPTED_CUTS = `
  SELECT m.ref, m.session_id, m.model, m.asked_model, m.fast,
         m.input_tokens, m.output_tokens, m.cache_read_tokens, m.cache_write_5m_tokens, m.cache_write_1h_tokens,
         m.web_searches, m.cost_usd, g.path, g.bytes_out, g.ms, act.by AS floored_by, act.at AS floored_at,
         (SELECT n.model FROM model_meter n
           WHERE m.model IS NULL AND m.fast IS NULL AND n.session_id = m.session_id AND n.at > m.at AND n.model IS NOT NULL
           ORDER BY n.at LIMIT 1) AS next_model
    FROM model_meter m
    JOIN gateway_requests g ON g.ref = m.ref
    CROSS JOIN LATERAL (SELECT m.at + g.ms * interval '1 millisecond' AS at) cut
    CROSS JOIN LATERAL (
      SELECT a.by, a.at FROM (
        SELECT 'pod_ended' AS by, pe.at, 1 AS rank FROM (
          SELECT (e.payload->>'at')::timestamptz AS at FROM session_events e
           WHERE e.session_id = m.session_id AND e.type = 'pod_ended' AND e.payload->>'reason' = 'preempted'
          UNION ALL
          SELECT p.at FROM json_to_recordset(@preemptions::json) AS p(session text, at timestamptz) WHERE p.session = m.session_id
        ) pe
        WHERE cut.at BETWEEN pe.at AND pe.at + @windowMs::int * interval '1 millisecond'
        UNION ALL
        SELECT 'process_taken', e.created_at, 2 FROM session_events e
         WHERE @hubActs::boolean AND e.session_id = m.session_id AND e.type = 'process_taken'
           AND cut.at BETWEEN e.created_at AND e.created_at + @takenMs::int * interval '1 millisecond'
        UNION ALL
        SELECT 'runner_lost', e.created_at, 3 FROM session_events e
         WHERE @hubActs::boolean AND e.session_id = m.session_id AND e.type = 'runner_lost' AND e.payload->>'cause' = 'runner_died'
           AND cut.at BETWEEN e.created_at AND e.created_at + @restartCutMs::int * interval '1 millisecond'
           AND EXISTS (SELECT 1 FROM server_readings s
                        WHERE s.role = 'leader' AND s.started BETWEEN e.created_at - @restartLostMs::int * interval '1 millisecond' AND e.created_at)
      ) a
      ORDER BY a.rank, a.at DESC LIMIT 1
    ) act
   WHERE m.estimated AND m.at >= @since::timestamptz
     AND (@sessions::json IS NULL OR m.session_id IN (SELECT json_array_elements_text(@sessions::json)))
     AND g.details = @podCut AND g.ms IS NOT NULL`;

/**
 * Price again the model calls cut on the pod's side that an act of afk's
 * the hub recorded explains (`HubAct`), and return how many changed. Each
 * is nothing in the pod can write: the cell agent's read of the pod's
 * DisruptionTarget, its `pod_ended` event with reason `preempted` or one in
 * `preemptions` that is being recorded now, with the cut `PREEMPT_WINDOW_MS`
 * after it (AFK-7292); the hub's `process_taken`, with the cut
 * `TAKEN_WINDOW_MS` after it; or a `runner_lost` the hub read as its runner
 * dying within `RESTART_LOST_MS` after a hub server started as leader, with
 * the cut `RESTART_CUT_MS` after it (AFK-8849, on the Security lead's
 * ruling). A session's own exit, or its pod's own memory, keeps the
 * ceiling. Each is charged `preemptedCutOutputTokens`, on the
 * model its response named, else the dearest its body named, and only
 * where that comes to less than it was charged: a row is never raised.
 * What the cut had reported isn't kept on its row, so the floor reads its
 * bytes and time alone; mid-stream that report is the message's first
 * token or so. The difference comes off the session's hours and its
 * `metered at the gateway` rows (`takeOffMeter`), and the row keeps
 * which act chose it and when, in `floored_by` and `floored_at`.
 *
 * `unread` says what a row the gateway never read fast mode on stands for:
 * the ceiling, live, where a cell's gateway predates the reading; or not
 * fast, for the rows since 9 Nov 2026 the migration re-prices, priced on
 * the model of the session's next metered request where the response named
 * none, as AFK-7169's migration did. The Security lead ruled that, since no
 * completed Opus 5.5 call in those days passed 158.7 tokens a second.
 *
 * `records` is `preemptions` for AFK-7292's migration, which ran before
 * the other acts counted or a row kept its act: the scheduler's
 * preemption alone, unmarked. Narrowed to `sessions` where given; `since`
 * bounds the rows read. A second
 * run finds every price already right and changes nothing. The writes run in
 * `atomically`, live the store's transaction: two runs at once, a cut's line
 * and its preemption arriving together, then claim each row once and scale
 * a session's rows one after the other.
 */
export async function repricePreemptedCuts(
  run: Run,
  o: {
    since: string;
    sessions?: string[];
    preemptions?: Preemption[];
    unread: "ceiling" | "not_fast";
    records?: "preemptions" | "hub_acts";
    atomically?: (write: () => Promise<number>) => Promise<number>;
  },
): Promise<number> {
  const hubActs = o.records !== "preemptions";
  const rows = (await run(PREEMPTED_CUTS, {
    since: o.since,
    sessions: o.sessions ? JSON.stringify(o.sessions) : null,
    preemptions: JSON.stringify(o.preemptions ?? []),
    podCut: POD_CUT,
    windowMs: PREEMPT_WINDOW_MS,
    hubActs,
    takenMs: TAKEN_WINDOW_MS,
    restartCutMs: RESTART_CUT_MS,
    restartLostMs: RESTART_LOST_MS,
  })) as unknown as PreemptedRow[];
  const changed = rows.flatMap((r): Repriced[] => {
    const unread = r.fast === null;
    if (unread && o.unread === "ceiling") return [];
    const model = r.model ?? (unread ? r.next_model : r.asked_model);
    const old = Number(r.output_tokens);
    const outputTokens = preemptedCutOutputTokens({
      model,
      fast: r.fast ?? false,
      path: r.path,
      bytesOut: Number(r.bytes_out),
      ms: r.ms === null ? null : Number(r.ms),
      outputTokens: 0,
      maxTokens: old,
    });
    if (outputTokens === null) return [];
    const cost = meteredCost(model ?? "", {
      inputTokens: Number(r.input_tokens),
      outputTokens,
      cacheReadTokens: Number(r.cache_read_tokens),
      cacheWrite5mTokens: Number(r.cache_write_5m_tokens),
      cacheWrite1hTokens: Number(r.cache_write_1h_tokens),
      webSearches: Number(r.web_searches),
    });
    const delta = cost - Number(r.cost_usd);
    if (delta > -1e-9) return [];
    const act = hubActs ? { floored_by: r.floored_by, floored_at: new Date(r.floored_at).toISOString() } : {};
    return [{ ref: r.ref, session_id: r.session_id, model, output_tokens: outputTokens, cost_usd: cost, old_cost: Number(r.cost_usd), delta, ...act }];
  });
  // Every metered row of each session is scaled, however long ago, so its share reads its whole shortfall.
  if (changed.length === 0) return 0;
  const write = () => takeOffMeter(run, changed, REPRICE_FROM);
  return o.atomically ? o.atomically(write) : write();
}
