import type { PgDb } from "./connection";
import type { SessionJob } from "../domain/jobs";
import type { TranscriptFinding, TranscriptPick, TranscriptReviewState, TranscriptReviewTally, TranscriptPickReason } from "../domain/security-reviews";
import { productJobOf } from "../domain/sessions";

export type PickRow = {
  id: number;
  product_id: string | null;
  client_id: string | null;
  session_id: string;
  job: SessionJob;
  title: string;
  ref: string | null;
  from_seq: number;
  to_seq: number;
  events: number;
  reason: TranscriptPickReason;
  picked_at: string;
  woken_at: string | null;
  review_session_id: string | null;
  reviewed_at: string | null;
  verdict: "clean" | "finding" | null;
  findings: string;
  note: string | null;
};

export type StateRow = {
  product_id: string;
  sample_pct: number;
  since_at: string;
  last_pick_at: string | null;
};

export type StretchRow = {
  session_id: string;
  altitude: string;
  attach_id: string;
  mode: string | null;
  title: string;
  ref: string | null;
  from_seq: number;
  to_seq: number;
  events: number;
};

/** One session's events since its last pick, as a pick reads them. */
export interface TranscriptStretch {
  sessionId: string;
  /** The client, where the session is a client-level one (AFK-1456): it belongs to no product. */
  clientId: string | null;
  job: SessionJob;
  title: string;
  ref: string | null;
  fromSeq: number;
  toSeq: number;
  events: number;
}

/** A stretch with the pick's decision on it, to be recorded. */
export type TranscriptPickInput = TranscriptStretch & { reason: TranscriptPickReason };

export function toPick(r: PickRow): TranscriptPick {
  return {
    id: Number(r.id),
    productId: r.product_id,
    clientId: r.client_id,
    sessionId: r.session_id,
    job: r.job,
    title: r.title,
    ref: r.ref,
    fromSeq: Number(r.from_seq),
    toSeq: Number(r.to_seq),
    events: Number(r.events),
    reason: r.reason,
    pickedAt: r.picked_at,
    wokenAt: r.woken_at,
    reviewSessionId: r.review_session_id,
    reviewedAt: r.reviewed_at,
    verdict: r.verdict,
    findings: JSON.parse(r.findings) as TranscriptFinding[],
    note: r.note,
  };
}

export function toState(r: StateRow): TranscriptReviewState {
  return { productId: r.product_id, samplePct: Number(r.sample_pct), sinceAt: r.since_at, lastPickAt: r.last_pick_at };
}

/** A session row's job, as `sessions.ts` reads it: a todo's is a Do, a marked row its mark, and an unmarked one an exploration. */
function jobOfRow(altitude: string, mode: string | null): SessionJob {
  return altitude === "todo" ? "do" : productJobOf(mode);
}

export function toStretch(r: StretchRow): TranscriptStretch {
  return {
    sessionId: r.session_id,
    clientId: r.altitude === "client" ? r.attach_id : null,
    job: jobOfRow(r.altitude, r.mode),
    title: r.title,
    ref: r.ref,
    fromSeq: Number(r.from_seq),
    toSeq: Number(r.to_seq),
    events: Number(r.events),
  };
}

/**
 * Each of a product's sessions with events since its last pick: its own
 * product's explorations and roles, its todos' Dos, and its client's
 * client-level sessions (AFK-1456), which belong to no product and so are
 * picked by every product whose lead is on. A session that was woken to
 * review transcripts is never read, or the review would review itself every
 * day. `since` bounds the scan by time; the cursor is each session's last
 * `to_seq` picked for this product, so a stretch is considered once by each.
 */
export const STRETCHES_SQL = `
  SELECT s.id AS session_id, s.altitude, s.attach_id, s.mode, s.title, COALESCE(t.ref, s.ref) AS ref,
         MIN(e.seq) AS from_seq, MAX(e.seq) AS to_seq, COUNT(*) AS events
    FROM session_events e
    JOIN sessions s ON s.id = e.session_id
    LEFT JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
   WHERE e.created_at >= @since
     AND ((s.altitude = 'product' AND s.attach_id = @productId) OR (s.altitude = 'todo' AND t.product_id = @productId)
          OR (s.altitude = 'client' AND s.attach_id = @clientId))
     AND e.seq > COALESCE((SELECT MAX(p.to_seq) FROM transcript_picks p WHERE p.session_id = s.id AND p.product_id = @productId), 0)
     AND s.id NOT IN (SELECT r.review_session_id FROM transcript_picks r WHERE r.product_id = @productId AND r.review_session_id IS NOT NULL)
   GROUP BY s.id, s.altitude, s.attach_id, s.mode, s.title, t.ref, s.ref
   ORDER BY MIN(e.seq)`;

/**
 * A client's client-level sessions with events since they were last
 * recorded as unread (AFK-1456): where no Security lead is on among the
 * client's products, each stretch is kept as a skip with no product.
 */
export const CLIENT_STRETCHES_SQL = `
  SELECT s.id AS session_id, s.altitude, s.attach_id, s.mode, s.title, s.ref,
         MIN(e.seq) AS from_seq, MAX(e.seq) AS to_seq, COUNT(*) AS events
    FROM session_events e
    JOIN sessions s ON s.id = e.session_id
   WHERE e.created_at >= @since
     AND s.altitude = 'client' AND s.attach_id = @clientId
     AND e.seq > COALESCE((SELECT MAX(p.to_seq) FROM transcript_picks p WHERE p.session_id = s.id AND p.product_id IS NULL), 0)
   GROUP BY s.id, s.altitude, s.attach_id, s.mode, s.title, s.ref
   ORDER BY MIN(e.seq)`;

export const TALLY_SQL = `
  SELECT job, client_id IS NOT NULL AS client,
         COUNT(*) AS considered,
         SUM(CASE WHEN reason <> 'skipped' THEN 1 ELSE 0 END) AS picked,
         SUM(CASE WHEN reviewed_at IS NOT NULL THEN 1 ELSE 0 END) AS reviewed,
         SUM(CASE WHEN verdict = 'finding' THEN 1 ELSE 0 END) AS with_findings
    FROM transcript_picks WHERE product_id = ? GROUP BY job, client_id IS NOT NULL ORDER BY client_id IS NOT NULL, job`;

export type TallyRow = { job: SessionJob; client: boolean; considered: number; picked: number; reviewed: number; with_findings: number };

export const toTally = (r: TallyRow): TranscriptReviewTally => ({
  job: r.job,
  client: Boolean(r.client),
  considered: Number(r.considered),
  picked: Number(r.picked ?? 0),
  reviewed: Number(r.reviewed ?? 0),
  withFindings: Number(r.with_findings ?? 0),
});

/**
 * The security lead's review of transcripts after the fact (AFK-1003):
 * `transcript_review_state`, a product's sample and when it last picked, and
 * `transcript_picks`, every stretch of a session's transcript a daily pick
 * considered and the role's verdict on it.
 *
 * Dumb CRUD, as `vulnerabilities.ts` is: which stretches are put to the role
 * and when it is woken are `transcript-review-sweep.ts`'s.
 */
export function makeTranscriptReview(db: PgDb) {
  async function getTranscriptReviewState(productId: string): Promise<TranscriptReviewState | null> {
    const row = (await db.prepare(`SELECT * FROM transcript_review_state WHERE product_id = ?`).get(productId)) as StateRow | undefined;
    return row ? toState(row) : null;
  }

  async function startTranscriptReview(productId: string, at: string = new Date().toISOString(), samplePct?: number): Promise<TranscriptReviewState> {
    await db
      .prepare(
        `INSERT INTO transcript_review_state (product_id, sample_pct, since_at) VALUES (?, ?, ?) ON CONFLICT (product_id) DO NOTHING`,
      )
      .run(productId, samplePct ?? 10, at);
    return (await getTranscriptReviewState(productId))!;
  }

  async function setTranscriptSamplePct(productId: string, samplePct: number, at: string = new Date().toISOString()): Promise<TranscriptReviewState> {
    await startTranscriptReview(productId, at, samplePct);
    await db.prepare(`UPDATE transcript_review_state SET sample_pct = ? WHERE product_id = ?`).run(samplePct, productId);
    return (await getTranscriptReviewState(productId))!;
  }

  async function transcriptStretches(productId: string, clientId: string, since: string): Promise<TranscriptStretch[]> {
    return ((await db.prepare(STRETCHES_SQL).all({ productId, clientId, since })) as StretchRow[]).map(toStretch);
  }

  /**
   * When a product's first session of `mode` began (AFK-10942), or null
   * where none has: afk's go-ahead check's first, from which every batch it
   * answers for two weeks is picked.
   */
  async function firstSessionOfJobAt(productId: string, mode: string): Promise<string | null> {
    const row = (await db
      .prepare(`SELECT MIN(created_at) AS at FROM sessions WHERE altitude = 'product' AND attach_id = ? AND mode = ?`)
      .get(productId, mode)) as { at: string | Date | null } | undefined;
    return row?.at ? new Date(row.at).toISOString() : null;
  }

  async function clientTranscriptStretches(clientId: string, since: string): Promise<TranscriptStretch[]> {
    return ((await db.prepare(CLIENT_STRETCHES_SQL).all({ clientId, since })) as StretchRow[]).map(toStretch);
  }

  /** When a client's client-level sessions were last recorded as unread for want of a lead, if ever. */
  async function lastClientSkipAt(clientId: string): Promise<string | null> {
    const row = (await db
      .prepare(`SELECT MAX(picked_at) AS at FROM transcript_picks WHERE client_id = ? AND product_id IS NULL`)
      .get(clientId)) as { at: string | null } | undefined;
    return row?.at ?? null;
  }

  /** Record a client's client-level stretches as skipped, with no product: no Security lead is on in the client to read them. */
  async function recordClientSkips(stretches: TranscriptStretch[], at: string = new Date().toISOString()): Promise<TranscriptPick[]> {
    return db.transaction(async () => {
      const kept: TranscriptPick[] = [];
      for (const p of stretches) {
        const row = (await db
          .prepare(
            `INSERT INTO transcript_picks (product_id, client_id, session_id, job, title, ref, from_seq, to_seq, events, reason, picked_at)
             VALUES (NULL, @clientId, @sessionId, @job, @title, @ref, @fromSeq, @toSeq, @events, 'skipped', @at) RETURNING *`,
          )
          .get({ ...p, at })) as PickRow;
        kept.push(toPick(row));
      }
      return kept;
    })();
  }

  async function recordTranscriptPicks(productId: string, picks: TranscriptPickInput[], at: string = new Date().toISOString()): Promise<TranscriptPick[]> {
    return db.transaction(async () => {
      const kept: TranscriptPick[] = [];
      for (const p of picks) {
        const row = (await db
          .prepare(
            `INSERT INTO transcript_picks (product_id, client_id, session_id, job, title, ref, from_seq, to_seq, events, reason, picked_at)
             VALUES (@productId, @clientId, @sessionId, @job, @title, @ref, @fromSeq, @toSeq, @events, @reason, @at) RETURNING *`,
          )
          .get({ productId, ...p, at })) as PickRow;
        kept.push(toPick(row));
      }
      await db.prepare(`UPDATE transcript_review_state SET last_pick_at = ? WHERE product_id = ?`).run(at, productId);
      return kept;
    })();
  }

  async function pendingTranscriptPicks(productId: string): Promise<TranscriptPick[]> {
    return (
      (await db
        .prepare(`SELECT * FROM transcript_picks WHERE product_id = ? AND reason <> 'skipped' AND reviewed_at IS NULL ORDER BY id`)
        .all(productId)) as PickRow[]
    ).map(toPick);
  }

  async function listTranscriptPicks(productId: string, limit = 50): Promise<TranscriptPick[]> {
    return ((await db.prepare(`SELECT * FROM transcript_picks WHERE product_id = ? ORDER BY id DESC LIMIT ?`).all(productId, limit)) as PickRow[]).map(toPick);
  }

  async function getTranscriptPick(id: number): Promise<TranscriptPick | null> {
    const row = (await db.prepare(`SELECT * FROM transcript_picks WHERE id = ?`).get(id)) as PickRow | undefined;
    return row ? toPick(row) : null;
  }

  async function markTranscriptPicksWoken(ids: number[], sessionId: string | null, at: string = new Date().toISOString()): Promise<void> {
    for (const id of ids) {
      await db.prepare(`UPDATE transcript_picks SET woken_at = ?, review_session_id = ? WHERE id = ?`).run(at, sessionId, id);
    }
  }

  async function recordTranscriptReview(
    id: number,
    review: { verdict: "clean" | "finding"; findings: TranscriptFinding[]; note: string | null; sessionId: string },
    at: string = new Date().toISOString(),
  ): Promise<TranscriptPick | null> {
    const row = (await db
      .prepare(
        `UPDATE transcript_picks SET verdict = ?, findings = ?, note = ?, reviewed_at = ?, review_session_id = ? WHERE id = ? RETURNING *`,
      )
      .get(review.verdict, JSON.stringify(review.findings), review.note, at, review.sessionId, id)) as PickRow | undefined;
    return row ? toPick(row) : null;
  }

  async function transcriptReviewTally(productId: string): Promise<TranscriptReviewTally[]> {
    return ((await db.prepare(TALLY_SQL).all(productId)) as TallyRow[]).map(toTally);
  }

  return {
    getTranscriptReviewState,
    startTranscriptReview,
    setTranscriptSamplePct,
    transcriptStretches,
    firstSessionOfJobAt,
    clientTranscriptStretches,
    lastClientSkipAt,
    recordClientSkips,
    recordTranscriptPicks,
    pendingTranscriptPicks,
    listTranscriptPicks,
    getTranscriptPick,
    markTranscriptPicksWoken,
    recordTranscriptReview,
    transcriptReviewTally,
  };
}
