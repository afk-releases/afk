import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import type { TodoActor } from "../domain/todos";
import { BY_SET, byParam } from "./todo-history";
import { oldestFiledSql } from "../filing-order";
import type { DeliveryLeadEvents, DeliveryLeadState, IncidentCheck, StaleAnswer, StaleAsk, UpkeepLikelihood, UpkeepOrderEntry, UpkeepOrderRecord, UpkeepScore, StaleAskKind } from "../domain/delivery-chains";

export type StateRow = {
  product_id: string;
  seen_at: string | null;
  last_daily_at: string | null;
  last_event_wake_at: string | null;
  drafted_at: string | null;
  likelihood_told_at: string | null;
  asked_for_told_at: string | null;
};

export type ScoreRow = {
  todo_id: string;
  product_id: string;
  tier: number;
  likelihood: UpkeepLikelihood;
  scored_at: string;
  scored_by_session_id: string | null;
  below_floor_since: string | null;
};

export type OrderRow = { id: string; product_id: string; session_id: string | null; entries: string; created_at: string };

export type CheckRow = {
  id: string;
  product_id: string;
  todo_id: string;
  session_id: string | null;
  live: number | boolean;
  why: string;
  created_at: string;
};

export type AskRow = {
  id: string;
  product_id: string;
  todo_id: string;
  filer_session_id: string | null;
  batch: string;
  kind: StaleAskKind;
  why: string;
  asked_by_session_id: string | null;
  asked_at: string;
  answer: StaleAnswer | null;
  answer_line: string | null;
  answered_by_session_id: string | null;
  answered_at: string | null;
  lead_acts: boolean;
  acted_at: string | null;
  acted_by_session_id: string | null;
};

export type EventsRow = {
  filed: number | string;
  incidents: number | string;
  landings: number | string;
  placed: number | string;
  delivered: number | string;
  iced: number | string;
};

const iso = (v: string | Date | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : v);

export function toState(r: StateRow): DeliveryLeadState {
  return {
    productId: r.product_id,
    seenAt: iso(r.seen_at),
    lastDailyAt: iso(r.last_daily_at),
    lastEventWakeAt: iso(r.last_event_wake_at),
    draftedAt: iso(r.drafted_at),
    likelihoodToldAt: iso(r.likelihood_told_at),
    askedForToldAt: iso(r.asked_for_told_at),
  };
}

export function toScore(r: ScoreRow): UpkeepScore {
  return {
    todoId: r.todo_id,
    productId: r.product_id,
    tier: Number(r.tier),
    likelihood: r.likelihood,
    scoredAt: iso(r.scored_at)!,
    scoredBySessionId: r.scored_by_session_id,
    belowFloorSince: iso(r.below_floor_since),
  };
}

/** One score as order_upkeep writes it (AFK-2930); the store stamps when. */
export interface UpkeepScoreInput {
  todoId: string;
  tier: number;
  likelihood: UpkeepLikelihood;
  belowFloorSince: string | null;
}

/** An open upkeep todo scored tier 1 (AFK-3084), as the meter guard reads it. */
export interface TierOneTodo {
  todoId: string;
  ref: string;
  productId: string;
  clientId: string;
  /** Its Do rests on a clock, so revives past the guard without meeting it. */
  resting: boolean;
}

/** A todo the expiry sweep may close (AFK-2930): open, below the floor since `belowFloorSince`, unmoved since its score. */
export interface UpkeepExpiry {
  todoId: string;
  ref: string;
  productId: string;
  tier: number;
  likelihood: UpkeepLikelihood;
  belowFloorSince: string;
}

/**
 * What lets the expiry sweep close a todo (AFK-2930), as one condition on
 * `todos t` joined to `upkeep_scores s`: still open, still upkeep (no epic,
 * no hold, no incident, not on Activity, not a milestone), out of upkeep's
 * order (one a person put back in it stands), unmoved since its score
 * (an edit is a "Seen again" or a change, and a reopen, thaw, surfacing or leaving Activity
 * stamps `ranked_at`, as `lastMoved` reads them, so it is re-scored first,
 * AFK-5676), and needed by no open todo, so no dependent or milestone is
 * stranded. A prefilter only: an item can hold a todo with no epic (a
 * journey its criteria name, AFK-3591), so the sweep also asks the order.
 */
/** A body without its trailing whitespace, as `products.ts` appends a dated line to one. */
const TRIMMED = "rtrim(body, ' ' || chr(9) || chr(10) || chr(13))";

const EXPIRABLE = `t.state = 'open' AND t.epic_id IS NULL AND t.hold IS NULL AND t.incident_at IS NULL AND t.on_activity_at IS NULL
   AND t.milestone_at IS NULL AND t.upkeep_position IS NULL
   AND s.below_floor_since IS NOT NULL AND GREATEST(t.updated_at, t.ranked_at) <= s.scored_at
   AND NOT EXISTS (SELECT 1 FROM todo_needs n JOIN todos o ON o.id = n.todo_id WHERE n.needs_todo_id = t.id AND o.state = 'open')`;

/**
 * What lets the Delivery lead's score hold a todo below upkeep's floor
 * (AFK-7258), as one condition on `todos t` joined to `upkeep_scores s`:
 * scored tier 6 or 7, still open and still upkeep (no epic, hold, incident
 * or milestone, not on Activity), unmoved since its score, needed by no
 * open todo, and never reopened out of a floor: its history records no
 * close by one of the held closers (`@closers`), so a finding a finder met
 * again is ordered as any other. A close made in the filing's own
 * transaction, as a finding held at the filing floor is, folds into the
 * `filed` entry rather than writing a `state` one (AFK-7375), so both are
 * read. Unlike expiry it reaches a todo in upkeep's order, since the lead's
 * score is the order's own reading.
 */
const SCORE_HOLDABLE = `s.tier >= 6 AND t.state = 'open' AND t.epic_id IS NULL AND t.hold IS NULL AND t.incident_at IS NULL
   AND t.on_activity_at IS NULL AND t.milestone_at IS NULL AND GREATEST(t.updated_at, t.ranked_at) <= s.scored_at
   AND NOT EXISTS (SELECT 1 FROM todo_needs n JOIN todos o ON o.id = n.todo_id WHERE n.needs_todo_id = t.id AND o.state = 'open')
   AND NOT EXISTS (SELECT 1 FROM todo_history h WHERE h.todo_id = t.id
                     AND ((h.field = 'state' AND h.after->>'closed_by' IN (SELECT json_array_elements_text(@closers::json)))
                       OR (h.field = 'filed' AND h.after->'state'->>'closed_by' IN (SELECT json_array_elements_text(@closers::json)))))`;

/** A todo the Delivery lead's score holds below upkeep's floor (AFK-7258). */
export interface ScoredHold {
  todoId: string;
  ref: string;
  productId: string;
  tier: number;
  likelihood: UpkeepLikelihood;
}

export function toOrder(r: OrderRow): UpkeepOrderRecord {
  return {
    id: r.id,
    productId: r.product_id,
    sessionId: r.session_id,
    entries: JSON.parse(r.entries) as UpkeepOrderEntry[],
    createdAt: iso(r.created_at)!,
  };
}

export function toCheck(r: CheckRow): IncidentCheck {
  return {
    id: r.id,
    productId: r.product_id,
    todoId: r.todo_id,
    sessionId: r.session_id,
    live: r.live === true || r.live === 1,
    why: r.why,
    createdAt: iso(r.created_at)!,
  };
}

export function toAsk(r: AskRow): StaleAsk {
  return {
    id: r.id,
    productId: r.product_id,
    todoId: r.todo_id,
    filerSessionId: r.filer_session_id,
    batch: r.batch,
    kind: r.kind,
    why: r.why,
    askedBySessionId: r.asked_by_session_id,
    askedAt: iso(r.asked_at)!,
    answer: r.answer,
    answerLine: r.answer_line,
    answeredBySessionId: r.answered_by_session_id,
    answeredAt: iso(r.answered_at),
    leadActs: !!r.lead_acts,
    actedAt: iso(r.acted_at),
    actedBySessionId: r.acted_by_session_id,
  };
}

export function toEvents(r: EventsRow): DeliveryLeadEvents {
  return {
    filed: Number(r.filed),
    incidents: Number(r.incidents),
    landings: Number(r.landings),
    placed: Number(r.placed),
    delivered: Number(r.delivered),
    iced: Number(r.iced),
  };
}

/** What a new ask carries; the store stamps its id and time. */
export interface StaleAskInput {
  todoId: string;
  filerSessionId: string | null;
  batch: string;
  kind: StaleAskKind;
  why: string;
}

/** Which of the wake stamps a wake writes, beside `seenAt`. */
export interface DeliveryLeadStamp {
  seenAt?: string;
  daily?: boolean;
  event?: boolean;
  drafted?: boolean;
}

/**
 * The Delivery lead's record (AFK-1189): when its sweep last woke it on each
 * product (`delivery_lead_state`), each order it wrote for upkeep with its
 * reasons (`upkeep_orders`), each incident it checked (`incident_checks`),
 * and each todo it asked a filer about with the answer (`stale_asks`).
 *
 * Dumb CRUD, as `transcript-review.ts` is: when the role is woken is
 * `delivery-lead-sweep.ts`'s, and what it may ask is `tools/delivery-lead.ts`'s.
 */
export function makeDeliveryLead(db: PgDb) {
  async function getDeliveryLeadState(productId: string): Promise<DeliveryLeadState | null> {
    const row = (await db.prepare(`SELECT * FROM delivery_lead_state WHERE product_id = ?`).get(productId)) as StateRow | undefined;
    return row ? toState(row) : null;
  }

  async function stampDeliveryLead(productId: string, stamp: DeliveryLeadStamp, at: string = new Date().toISOString()): Promise<DeliveryLeadState> {
    await db.prepare(`INSERT INTO delivery_lead_state (product_id) VALUES (?) ON CONFLICT (product_id) DO NOTHING`).run(productId);
    await db
      .prepare(
        `UPDATE delivery_lead_state SET
           seen_at = COALESCE(@seenAt::timestamptz, seen_at),
           last_daily_at = CASE WHEN @daily = 1 THEN @at::timestamptz ELSE last_daily_at END,
           last_event_wake_at = CASE WHEN @event = 1 THEN @at::timestamptz ELSE last_event_wake_at END,
           drafted_at = CASE WHEN @drafted = 1 THEN @at::timestamptz ELSE drafted_at END
         WHERE product_id = @productId`,
      )
      .run({
        productId,
        at,
        seenAt: stamp.seenAt ?? null,
        daily: stamp.daily ? 1 : 0,
        event: stamp.event ? 1 : 0,
        drafted: stamp.drafted ? 1 : 0,
      });
    return (await getDeliveryLeadState(productId))!;
  }

  /**
   * Put back what `stampDeliveryLead` wrote at `at` (AFK-2569), its wake's
   * session having never come up: each field it set returns to `before`'s,
   * where it still reads `at`, so a later wake's stamp stands. 1 where
   * anything went back, else 0 (AFK-5661).
   */
  async function unstampDeliveryLead(
    productId: string,
    stamp: DeliveryLeadStamp,
    at: string,
    before: Pick<DeliveryLeadState, "seenAt" | "lastDailyAt" | "lastEventWakeAt" | "draftedAt"> | null,
  ): Promise<number> {
    const { changes } = await db
      .prepare(
        `UPDATE delivery_lead_state SET
           seen_at = CASE WHEN @seenAt = 1 AND seen_at = @at::timestamptz THEN @wasSeen::timestamptz ELSE seen_at END,
           last_daily_at = CASE WHEN @daily = 1 AND last_daily_at = @at::timestamptz THEN @wasDaily::timestamptz ELSE last_daily_at END,
           last_event_wake_at = CASE WHEN @event = 1 AND last_event_wake_at = @at::timestamptz THEN @wasEvent::timestamptz ELSE last_event_wake_at END,
           drafted_at = CASE WHEN @drafted = 1 AND drafted_at = @at::timestamptz THEN @wasDrafted::timestamptz ELSE drafted_at END
         WHERE product_id = @productId
           AND ((@seenAt = 1 AND seen_at = @at::timestamptz) OR (@daily = 1 AND last_daily_at = @at::timestamptz)
             OR (@event = 1 AND last_event_wake_at = @at::timestamptz) OR (@drafted = 1 AND drafted_at = @at::timestamptz))`,
      )
      .run({
        productId,
        at,
        seenAt: stamp.seenAt ? 1 : 0,
        daily: stamp.daily ? 1 : 0,
        event: stamp.event ? 1 : 0,
        drafted: stamp.drafted ? 1 : 0,
        wasSeen: before?.seenAt ?? null,
        wasDaily: before?.lastDailyAt ?? null,
        wasEvent: before?.lastEventWakeAt ?? null,
        wasDrafted: before?.draftedAt ?? null,
      });
    return changes;
  }

  async function deliveryLeadEvents(productId: string, since: string): Promise<DeliveryLeadEvents> {
    const row = (await db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM todos WHERE product_id = @productId AND created_at > @since::timestamptz) AS filed,
           (SELECT COUNT(*) FROM todos WHERE product_id = @productId AND state = 'open' AND incident_at > @since::timestamptz) AS incidents,
           (SELECT COUNT(*) FROM landings WHERE product_id = @productId AND state = 'landed' AND ended_at > @since::timestamptz) AS landings,
           (SELECT COUNT(*) FROM roadmap_rows WHERE product_id = @productId AND placed_at > @since::timestamptz) AS placed,
           (SELECT COUNT(*) FROM (
              SELECT epic_id FROM todos WHERE product_id = @productId AND epic_id IS NOT NULL
               GROUP BY epic_id HAVING COUNT(*) FILTER (WHERE state = 'open') = 0 AND MAX(closed_at) > @since::timestamptz) delivered) AS delivered,
           (SELECT COUNT(*) FROM roadmap_rows WHERE product_id = @productId AND iced_at > @since::timestamptz) AS iced`,
      )
      .get({ productId, since })) as EventsRow;
    return toEvents(row);
  }

  async function recordUpkeepOrder(productId: string, sessionId: string | null, entries: UpkeepOrderEntry[], at: string = new Date().toISOString()): Promise<UpkeepOrderRecord> {
    const row = (await db
      .prepare(`INSERT INTO upkeep_orders (id, product_id, session_id, entries, created_at) VALUES (?, ?, ?, ?, ?) RETURNING *`)
      .get(randomUUID(), productId, sessionId, JSON.stringify(entries), at)) as OrderRow;
    return toOrder(row);
  }

  async function listUpkeepOrders(productId: string, since: string, limit = 20): Promise<UpkeepOrderRecord[]> {
    return (
      (await db
        .prepare(`SELECT * FROM upkeep_orders WHERE product_id = ? AND created_at > ?::timestamptz ORDER BY created_at DESC LIMIT ?`)
        .all(productId, since, limit)) as OrderRow[]
    ).map(toOrder);
  }

  async function recordIncidentCheck(
    productId: string,
    todoId: string,
    sessionId: string | null,
    live: boolean,
    why: string,
    at: string = new Date().toISOString(),
  ): Promise<IncidentCheck> {
    const row = (await db
      .prepare(`INSERT INTO incident_checks (id, product_id, todo_id, session_id, live, why, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`)
      .get(randomUUID(), productId, todoId, sessionId, live, why, at)) as CheckRow;
    return toCheck(row);
  }

  async function listIncidentChecks(productId: string, since: string, limit = 50): Promise<IncidentCheck[]> {
    return (
      (await db
        .prepare(`SELECT * FROM incident_checks WHERE product_id = ? AND created_at > ?::timestamptz ORDER BY created_at DESC LIMIT ?`)
        .all(productId, since, limit)) as CheckRow[]
    ).map(toCheck);
  }

  async function recordStaleAsks(productId: string, askedBySessionId: string | null, asks: StaleAskInput[], at: string = new Date().toISOString()): Promise<StaleAsk[]> {
    return db.transaction(async () => {
      const kept: StaleAsk[] = [];
      for (const a of asks) {
        const row = (await db
          .prepare(
            `INSERT INTO stale_asks (id, product_id, todo_id, filer_session_id, batch, kind, why, asked_by_session_id, asked_at)
             VALUES (@id, @productId, @todoId, @filerSessionId, @batch, @kind, @why, @askedBySessionId, @at) RETURNING *`,
          )
          .get({ id: randomUUID(), productId, askedBySessionId, at, ...a })) as AskRow;
        kept.push(toAsk(row));
      }
      return kept;
    })();
  }

  async function listStaleAsks(productId: string, since: string, limit = 200): Promise<StaleAsk[]> {
    return (
      (await db
        .prepare(`SELECT * FROM stale_asks WHERE product_id = ? AND asked_at > ?::timestamptz ORDER BY asked_at DESC, id LIMIT ?`)
        .all(productId, since, limit)) as AskRow[]
    ).map(toAsk);
  }

  async function openStaleAsk(todoId: string): Promise<StaleAsk | null> {
    const row = (await db
      .prepare(`SELECT * FROM stale_asks WHERE todo_id = ? AND answered_at IS NULL ORDER BY asked_at DESC LIMIT 1`)
      .get(todoId)) as AskRow | undefined;
    return row ? toAsk(row) : null;
  }

  /** Whether the Delivery lead has asked about this todo as stuck since `since` (AFK-1924): the park sweep's one-ask-per-wait check. */
  async function stuckAskedSince(todoId: string, since: string): Promise<boolean> {
    const row = await db
      .prepare(`SELECT 1 AS one FROM stale_asks WHERE todo_id = ? AND kind = 'stuck' AND asked_at >= ?::timestamptz LIMIT 1`)
      .get(todoId, since);
    return row !== undefined;
  }

  /**
   * Record a filer's answer. `leadActs` marks one from a filer that can't
   * write the todo (AFK-5068): the act its line names is the Delivery
   * lead's to make, and `pendingActs` lists it until `markActed`.
   */
  async function answerStaleAsk(
    id: string,
    answer: StaleAnswer,
    line: string,
    sessionId: string | null,
    at: string = new Date().toISOString(),
    leadActs = false,
  ): Promise<StaleAsk | null> {
    const row = (await db
      .prepare(
        `UPDATE stale_asks SET answer = ?, answer_line = ?, answered_by_session_id = ?, answered_at = ?, lead_acts = ?
          WHERE id = ? AND answered_at IS NULL RETURNING *`,
      )
      .get(answer, line, sessionId, at, leadActs, id)) as AskRow | undefined;
    return row ? toAsk(row) : null;
  }

  /** The answers whose act the Delivery lead hasn't yet said it made (AFK-5068), oldest first. */
  async function pendingActs(productId: string): Promise<StaleAsk[]> {
    return (
      (await db
        .prepare(`SELECT * FROM stale_asks WHERE product_id = ? AND lead_acts AND acted_at IS NULL ORDER BY answered_at, id`)
        .all(productId)) as AskRow[]
    ).map(toAsk);
  }

  /** Stamp the Delivery lead's act on every pending answer about this todo (AFK-5068); what it stamped. */
  async function markActed(todoId: string, sessionId: string, at: string = new Date().toISOString()): Promise<StaleAsk[]> {
    return (
      (await db
        .prepare(`UPDATE stale_asks SET acted_at = ?, acted_by_session_id = ? WHERE todo_id = ? AND lead_acts AND acted_at IS NULL RETURNING *`)
        .all(at, sessionId, todoId)) as AskRow[]
    ).map(toAsk);
  }

  /**
   * Stamp the one tell asking this product's Delivery lead to file the
   * likelihood amendment (AFK-2930). True only for the call that stamped
   * it, so two ticks never tell twice, and a declined amendment is never
   * asked again.
   */
  async function claimLikelihoodTell(productId: string, at: string = new Date().toISOString()): Promise<boolean> {
    await db.prepare(`INSERT INTO delivery_lead_state (product_id) VALUES (?) ON CONFLICT (product_id) DO NOTHING`).run(productId);
    const { changes } = await db
      .prepare(`UPDATE delivery_lead_state SET likelihood_told_at = ?::timestamptz WHERE product_id = ? AND likelihood_told_at IS NULL`)
      .run(at, productId);
    return changes > 0;
  }

  /**
   * Stamp the one tell asking this product's Delivery lead to amend its
   * standard so work a person asked for goes above debt (AFK-3596). True
   * only for the call that stamped it, as `claimLikelihoodTell`.
   */
  async function claimAskedForTell(productId: string, at: string = new Date().toISOString()): Promise<boolean> {
    await db.prepare(`INSERT INTO delivery_lead_state (product_id) VALUES (?) ON CONFLICT (product_id) DO NOTHING`).run(productId);
    const { changes } = await db
      .prepare(`UPDATE delivery_lead_state SET asked_for_told_at = ?::timestamptz WHERE product_id = ? AND asked_for_told_at IS NULL`)
      .run(at, productId);
    return changes > 0;
  }

  /** Keep each todo's latest score (AFK-2930), replacing the one before. */
  async function recordUpkeepScores(
    productId: string,
    sessionId: string | null,
    scores: UpkeepScoreInput[],
    at: string = new Date().toISOString(),
  ): Promise<void> {
    if (scores.length === 0) return;
    await db
      .prepare(
        `INSERT INTO upkeep_scores (todo_id, product_id, tier, likelihood, scored_at, scored_by_session_id, below_floor_since)
         SELECT x.todo_id, @productId, x.tier, x.likelihood, @at::timestamptz, @sessionId, x.below_floor_since::timestamptz
           FROM json_to_recordset(@scores::json) AS x(todo_id text, tier smallint, likelihood text, below_floor_since text)
         ON CONFLICT (todo_id) DO UPDATE SET product_id = EXCLUDED.product_id, tier = EXCLUDED.tier, likelihood = EXCLUDED.likelihood,
           scored_at = EXCLUDED.scored_at, scored_by_session_id = EXCLUDED.scored_by_session_id, below_floor_since = EXCLUDED.below_floor_since`,
      )
      .run({
        productId,
        sessionId,
        at,
        scores: JSON.stringify(scores.map((x) => ({ todo_id: x.todoId, tier: x.tier, likelihood: x.likelihood, below_floor_since: x.belowFloorSince }))),
      });
  }

  /** This product's latest scores, by todo (AFK-2930). */
  async function listUpkeepScores(productId: string): Promise<UpkeepScore[]> {
    return ((await db.prepare(`SELECT * FROM upkeep_scores WHERE product_id = ?`).all(productId)) as ScoreRow[]).map(toScore);
  }

  /**
   * Every open upkeep todo the Delivery lead scored tier 1 (AFK-3084): in no
   * epic and no incident, with its product's client (the product itself
   * where it has none) and whether it rests, which the meter guard lets past
   * it one per client at a time.
   */
  async function tierOneUpkeep(): Promise<TierOneTodo[]> {
    const rows = (await db
      .prepare(
        `SELECT t.id, t.ref, t.product_id, p.client_id, t.rest_at IS NOT NULL AS resting
           FROM upkeep_scores s JOIN todos t ON t.id = s.todo_id JOIN products p ON p.id = t.product_id
          WHERE s.tier = 1 AND t.state = 'open' AND t.epic_id IS NULL AND t.incident_at IS NULL
          ORDER BY ${oldestFiledSql("t")}`,
      )
      .all()) as { id: string; ref: string; product_id: string; client_id: string | null; resting: boolean }[];
    return rows.map((r) => ({ todoId: r.id, ref: r.ref, productId: r.product_id, clientId: r.client_id ?? `product:${r.product_id}`, resting: Boolean(r.resting) }));
  }

  /** The todos below upkeep's floor since `before` or earlier that the expiry sweep may close (AFK-2930). */
  async function dueUpkeepExpiries(before: string): Promise<UpkeepExpiry[]> {
    const rows = (await db
      .prepare(
        `SELECT t.id, t.ref, t.product_id, s.tier, s.likelihood, s.below_floor_since
           FROM upkeep_scores s JOIN todos t ON t.id = s.todo_id
          WHERE s.below_floor_since <= ?::timestamptz AND ${EXPIRABLE}
          ORDER BY s.below_floor_since, t.id`,
      )
      .all(before)) as { id: string; ref: string; product_id: string; tier: number; likelihood: UpkeepLikelihood; below_floor_since: string | Date }[];
    return rows.map((r) => ({
      todoId: r.id,
      ref: r.ref,
      productId: r.product_id,
      tier: Number(r.tier),
      likelihood: r.likelihood,
      belowFloorSince: iso(r.below_floor_since)!,
    }));
  }

  /**
   * Close one expired todo as won't do (AFK-2930): its reason appended to
   * its body as the closing line, `closed_by` the sweep's, in one UPDATE
   * that holds only while the todo still meets every condition the sweep
   * read it by. Closing takes what `setTodoState`'s close takes. False
   * where it no longer does.
   */
  async function expireUpkeepTodo(by: TodoActor | null, todoId: string, before: string, line: string, closedBy: string): Promise<boolean> {
    const { changes } = await db
      .prepare(
        `UPDATE todos SET body = CASE WHEN ${TRIMMED} = '' THEN ?::text ELSE ${TRIMMED} || chr(10) || chr(10) || ?::text END,
                          updated_at = statement_timestamp(),
                          state = 'closed', outcome = 'wont_do', closed_by = ?, closed_by_person_id = NULL, closed_by_person_name = NULL,
                          surfaces_on = NULL, iced_at = NULL, awaits = NULL,
                          stopped_at = NULL, stopped_by_person_id = NULL, stopped_by_person_name = NULL, upkeep_position = NULL,
                          rest_at = NULL, rest_why = NULL, rest_for = NULL, wait_on = NULL, wait_met_at = NULL, park_surfaced_at = NULL,
                          closed_at = statement_timestamp()
          WHERE id = ? AND EXISTS (
            SELECT 1 FROM upkeep_scores s, todos t WHERE s.todo_id = todos.id AND t.id = todos.id AND s.below_floor_since <= ?::timestamptz AND ${EXPIRABLE})
            AND ${BY_SET}`,
      )
      .run(line, line, closedBy, todoId, before, byParam(by));
    return changes > 0;
  }

  /** The todos the Delivery lead's score holds below upkeep's floor (AFK-7258), on these products, oldest scored first. */
  async function dueScoredHolds(closers: readonly string[], productIds: readonly string[]): Promise<ScoredHold[]> {
    if (productIds.length === 0) return [];
    const rows = (await db
      .prepare(
        `SELECT t.id, t.ref, t.product_id, s.tier, s.likelihood
           FROM upkeep_scores s JOIN todos t ON t.id = s.todo_id
          WHERE s.product_id IN (SELECT json_array_elements_text(@productIds::json)) AND ${SCORE_HOLDABLE}
          ORDER BY s.scored_at, t.id`,
      )
      .all({ productIds: JSON.stringify(productIds), closers: JSON.stringify(closers) })) as { id: string; ref: string; product_id: string; tier: number; likelihood: UpkeepLikelihood }[];
    return rows.map((r) => ({ todoId: r.id, ref: r.ref, productId: r.product_id, tier: Number(r.tier), likelihood: r.likelihood }));
  }

  /**
   * Close one todo the Delivery lead's score holds (AFK-7258) as won't do,
   * as the filing floor closes a finding: its line opening its body,
   * `closed_by` the floor's, in one UPDATE that holds only while it still
   * meets `SCORE_HOLDABLE`. Closing takes what `expireUpkeepTodo` takes.
   */
  async function holdScoredTodo(by: TodoActor | null, todoId: string, line: string, closedBy: string, closers: readonly string[]): Promise<boolean> {
    const { changes } = await db
      .prepare(
        `UPDATE todos SET body = CASE WHEN ${TRIMMED} = '' THEN @line::text ELSE @line::text || chr(10) || chr(10) || ${TRIMMED} END,
                          updated_at = statement_timestamp(),
                          state = 'closed', outcome = 'wont_do', closed_by = @closedBy, closed_by_person_id = NULL, closed_by_person_name = NULL,
                          surfaces_on = NULL, iced_at = NULL, awaits = NULL,
                          stopped_at = NULL, stopped_by_person_id = NULL, stopped_by_person_name = NULL, upkeep_position = NULL,
                          rest_at = NULL, rest_why = NULL, rest_for = NULL, wait_on = NULL, wait_met_at = NULL, park_surfaced_at = NULL,
                          closed_at = statement_timestamp()
          WHERE id = @todoId AND EXISTS (
            SELECT 1 FROM upkeep_scores s, todos t WHERE s.todo_id = todos.id AND t.id = todos.id AND ${SCORE_HOLDABLE})
            AND ${BY_SET.replace("?::text", "@by::text")}`,
      )
      .run({ line, closedBy, todoId, closers: JSON.stringify(closers), by: byParam(by) });
    return changes > 0;
  }

  /** What the expiry sweep closed on this product since `since` (AFK-2930), still closed, oldest first. */
  async function upkeepExpiredSince(productId: string, since: string, closedBy: string): Promise<{ todoId: string; ref: string; title: string; closedAt: string }[]> {
    const rows = (await db
      .prepare(
        `SELECT id, ref, title, closed_at FROM todos
          WHERE product_id = ? AND state = 'closed' AND closed_by = ? AND closed_at > ?::timestamptz ORDER BY closed_at, id`,
      )
      .all(productId, closedBy, since)) as { id: string; ref: string; title: string; closed_at: string | Date }[];
    return rows.map((r) => ({ todoId: r.id, ref: r.ref, title: r.title, closedAt: iso(r.closed_at)! }));
  }

  return {
    claimLikelihoodTell,
    claimAskedForTell,
    recordUpkeepScores,
    listUpkeepScores,
    tierOneUpkeep,
    dueUpkeepExpiries,
    expireUpkeepTodo,
    dueScoredHolds,
    holdScoredTodo,
    upkeepExpiredSince,
    getDeliveryLeadState,
    stampDeliveryLead,
    unstampDeliveryLead,
    deliveryLeadEvents,
    recordUpkeepOrder,
    listUpkeepOrders,
    recordIncidentCheck,
    listIncidentChecks,
    recordStaleAsks,
    listStaleAsks,
    openStaleAsk,
    stuckAskedSince,
    answerStaleAsk,
    pendingActs,
    markActed,
  };
}
