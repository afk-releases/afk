import { maxOutputOf, meteredCost, type MeteredTokens } from "@/lib/model-prices";
import type { GatewayRequestRow } from "./log";

/** What a row the spend meter's sweep writes is called on the Spend page's rows (`spend-meter.ts`). */
export const METERED_LABEL = "metered at the gateway";
/** The gap under which the sweep writes nothing: floating point, never a whole request. */
export const SHORTFALL_FLOOR_USD = 0.01;

/** Bytes a token stands for, where nothing of its usage came back: a request's body, or what a cut stream passed down. */
export const BYTES_A_TOKEN = 4;

/**
 * The reasons Envoy gives for closing a stream to the session itself that
 * nothing in the pod can cause (AFK-7169): the gateway replacing its
 * listeners, which every cut since 9 Nov 2026 read. Any other close keeps
 * its ceiling, so a reason a pod could provoke never lowers a charge.
 */
export const GATEWAY_CUTS = ["downstream_local_disconnect(filter_chain_is_being_removed)"] as const;

/** What Envoy logs for a stream the session's own side closed: a cut a pod could choose, so it keeps its ceiling unless the hub recorded an act of afk's that explains it. */
export const POD_CUT = "downstream_remote_disconnect";

/**
 * How long after the scheduler marked a session's pod for preemption a cut
 * on the pod's side counts as the preemption's (AFK-7292). The Security
 * lead ruled 0 to 10 s, under the Security standard's *Limits › Payments and
 * spend*: since 9 Nov 2026 every such cut ended 0.1 to 3.5 s after it.
 */
export const PREEMPT_WINDOW_MS = 10_000;

/**
 * How long after the hub took a session's process (its `process_taken`
 * event: a session past its finish grace, or one a person's message or an
 * account move revives) a cut on the pod's side counts as the take's
 * (AFK-8849). The Security lead ruled 0 to 10 s: from 9 to 20 Nov 2026 every
 * such cut ended 2.1 to 8.2 s after it.
 */
export const TAKEN_WINDOW_MS = 10_000;

/**
 * A hub restart's cut (AFK-8849): the hub reads a runner as dead
 * (`runner_lost`, cause `runner_died`) within `RESTART_LOST_MS` after a
 * hub server started as leader, and the cut on the pod's side ends within
 * `RESTART_CUT_MS` after that, as the old pod goes. The Security lead ruled
 * both: from 9 to 20 Nov 2026 the reads came 2 to 3 minutes after the start
 * and the cuts 70 to 95 s after the read. A runner read as dead with no
 * start near keeps its ceiling, since a pod can fall silent by itself.
 */
export const RESTART_LOST_MS = 5 * 60_000;
export const RESTART_CUT_MS = 120_000;

/**
 * Output tokens a second above any completed call's on each model, about a
 * quarter over its top read, on the Security lead's rulings. AFK-7292:
 * claude-opus-5-5 never passed 158.7 over about 230,000 completed calls
 * from 9 to 20 Nov 2026. AFK-8850, completed calls from 15 to 29 Dec 2026:
 * claude-sonnet-5-5 topped 222.1, claude-haiku-5-5 366.2, and
 * claude-opus-5-6 156.9 over its first day's 586. Only a model named here
 * takes a preempted cut's floor, so one never read keeps its ceiling.
 */
export const TOP_OUTPUT_RATES: Readonly<Record<string, number>> = {
  "claude-opus-5-5": 200,
  "claude-opus-5-6": 200,
  "claude-sonnet-5-5": 280,
  "claude-haiku-5-5": 460,
};

/**
 * The output a cut on the pod's side is charged where afk's own act ended
 * it, as the hub recorded it: within `PREEMPT_WINDOW_MS` after the
 * scheduler preempted the pod (AFK-7292), or after the hub took its
 * process or restarted (AFK-8849), or null where it keeps its ceiling. A call can't have made more than
 * its model's top rate for as long as it ran, nor than it passed down, so
 * it is charged the most of those and what it reported, never past its
 * ceiling. Only a Messages API call the gateway read as not fast takes
 * it: fast mode outruns the rate, and Bedrock's beta sits in the body. And
 * only on `/v1/messages` itself: a call under it, such as a thread's
 * (AFK-15174), keeps its ceiling, since the rate was read on no other path.
 */
export function preemptedCutOutputTokens(c: {
  model: string | null;
  fast: boolean | null;
  path: string | null;
  bytesOut: number;
  ms: number | null;
  outputTokens: number;
  maxTokens: number;
}): number | null {
  const rate = c.model ? TOP_OUTPUT_RATES[c.model] : undefined;
  if (!rate || c.fast !== false || c.ms === null || (c.path ?? "").split("?")[0] !== "/v1/messages") return null;
  return Math.min(c.maxTokens, Math.max(c.outputTokens, Math.ceil(c.bytesOut / BYTES_A_TOKEN), Math.ceil((c.ms / 1000) * rate)));
}

/** True where the gateway's log line says the gateway itself cut the stream, for a reason in `GATEWAY_CUTS`. */
export function gatewayCut(details: string | null): boolean {
  return (GATEWAY_CUTS as readonly (string | null)[]).includes(details);
}

/**
 * The output an incomplete stream is charged (AFK-7169). One the gateway
 * itself cut is charged what it passed down, at four bytes a token, or what
 * its usage had reported where that is more: on completed streams a token
 * never came to fewer than 4.6 bytes of the stream, so this reads high. Any
 * other stream with no stop reason is charged its request's `max_tokens`,
 * or its model's documented maximum where the gateway read none:
 * a pod that hangs up mid-thinking has been passed less than it was billed
 * for, since thinking streams as an empty block, so the ceiling stays, as
 * the Security standard's *Limits* asks.
 */
export function cutOutputTokens(c: { details: string | null; bytesOut: number; outputTokens: number; maxTokens: number | null; model?: string | null }): number {
  if (gatewayCut(c.details)) return Math.max(c.outputTokens, Math.ceil(c.bytesOut / BYTES_A_TOKEN));
  // A request whose ceiling the gateway didn't read is charged its model's documented maximum (AFK-8997).
  return Math.max(c.outputTokens, c.maxTokens ?? maxOutputOf(c.model ?? null));
}

/**
 * The meter's row for a request, priced (AFK-5730), or null where the meter
 * didn't count it, or the request had no identity to charge.
 *
 * A request answered with an error spent nothing, so it isn't charged. One
 * that ended with no stop reason, answered 200 or cut off before an answer
 * came, is charged what it had reached, with its output as `cutOutputTokens`
 * reads it, and marked `estimated`; where no usage came back at all, its
 * input is its body's size at four bytes a token. So a client that hangs up
 * early is charged more than it could have spent, never less. It is priced
 * on the model the response named. Where none came, a stream the gateway
 * itself cut is priced at the dearest of the Claude models its request's
 * body named; any other, and one whose body named none, at the dearest
 * rate, since the body is the pod's to write and a read of it can be
 * steered (a cheaper name first, past the read's cap, or escaped). A cache write the response didn't split by
 * lifetime is priced as the hour's, the dearer.
 */
export function meterRowOf(r: GatewayRequestRow) {
  const m = r.meter;
  if (!m || !r.sessionId) return null;
  if (m.status !== 0 && m.status !== 200) return null;
  const estimated = !m.complete;
  const reported = m.inputTokens + m.cacheReadTokens + m.cacheWriteTokens > 0;
  const split = m.cacheWrite5mTokens + m.cacheWrite1hTokens;
  const tokens = {
    inputTokens: estimated && !reported ? Math.ceil(r.bytesIn / BYTES_A_TOKEN) : m.inputTokens,
    outputTokens: estimated ? cutOutputTokens({ details: r.details, bytesOut: r.bytesOut, outputTokens: m.outputTokens, maxTokens: m.maxTokens, model: m.model }) : m.outputTokens,
    cacheReadTokens: m.cacheReadTokens,
    cacheWrite5mTokens: m.cacheWrite5mTokens,
    cacheWrite1hTokens: m.cacheWrite1hTokens + Math.max(0, m.cacheWriteTokens - split),
    webSearches: m.webSearches,
  };
  // A body the pod writes can steer any read of it, so only a stream the gateway itself cut is priced on it.
  const model = m.model ?? (gatewayCut(r.details) ? dearestOf(m.askedModels ?? [], tokens) : null);
  return {
    ref: r.ref,
    at: r.at,
    session_id: r.sessionId,
    client_id: r.clientId,
    product_id: r.productId,
    job: r.job,
    account_id: m.account,
    model,
    input_tokens: tokens.inputTokens,
    output_tokens: tokens.outputTokens,
    cache_read_tokens: tokens.cacheReadTokens,
    cache_write_5m_tokens: tokens.cacheWrite5mTokens,
    cache_write_1h_tokens: tokens.cacheWrite1hTokens,
    web_searches: tokens.webSearches,
    estimated,
    cost_usd: meteredCost(model ?? "", tokens),
    // What a preemption's re-price reads later (AFK-7292): the dearest model the body named, where the response named none, and fast mode.
    asked_model: estimated && !m.model ? dearestOf(m.askedModels ?? [], tokens) : null,
    fast: m.fast ?? null,
  };
}

/** Of the Claude models a body named, the one these tokens cost most on (an unknown one at the dearest rate), or null where it named none. */
function dearestOf(models: string[], tokens: MeteredTokens): string | null {
  let most: { model: string; usd: number } | null = null;
  for (const model of models) {
    if (!model.toLowerCase().includes("claude-")) continue;
    const usd = meteredCost(model, tokens);
    if (!most || usd > most.usd) most = { model, usd };
  }
  return most?.model ?? null;
}

/** A metered request's row, as the store writes it. */
export type MeterRow = NonNullable<ReturnType<typeof meterRowOf>>;
