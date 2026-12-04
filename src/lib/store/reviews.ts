import type { PgDb } from "./connection";
import type { Sessions } from "./sessions";

/**
 * One unit of finished work: everything a single exploration or architecture
 * pass filed, whatever epics it sits in (AFK-1319, P5 of AFK-1314's plan).
 *
 * The session is the unit, as AFK-305 made it, and since AFK-1319 the epic is
 * not even how its todos are grouped. An epic is an ordering label that any
 * session may file into (ADR 0089), and a plan stays with the exploration that
 * drew it, so the question a review asks — did what you drew do what you set
 * out to do? — is asked once, of the whole yield, when the whole of it is
 * closed. AFK-305 woke a session once per (session, epic), which cut one plan
 * into as many reviews as it touched epics, each judging a part.
 */
export interface WorkGroup {
  /** The exploration or codebase pass that filed these todos. */
  sessionId: string;
  /** Its ref (AFK-174), or null for one born before refs. */
  sessionRef: string | null;
  /** Its title, which is how a session with no ref is named. */
  sessionTitle: string;
}

/** One wake, and what came of it, as `read_todo` reports it. */
export interface WorkReview {
  at: string;
  /** The ref of the session that was woken — or its title, where it has none. */
  session: string;
  /** Whether the wake revived it, or found it already live. */
  revived: boolean;
  /** `card`, `member`, `document` — empty for a review that produced nothing. */
  produced: string[];
}

/**
 * The review of finished work (AFK-305, amending ADR 0036, re-keyed on the
 * session by AFK-1319): which sessions are due, when each was last looked at,
 * and what came of the looking.
 *
 * Two facts in the store keep a tick idempotent, as the ready sweep's do: a
 * session's newest todo close, and its stamp. Nothing is held in memory and a
 * restart simply carries on.
 *
 * The stamp is a row here rather than an event because it counts *attempts*.
 * A session with no resume handle can never be woken; the sweep stamps before
 * it wakes and keeps the stamp when the wake fails, which is the difference
 * between skipping it once and retrying it every five minutes for ever. A
 * `work_review` event is written only when a session was actually reached, so
 * the two answer different questions and neither can stand in for the other.
 */
export function makeReviews(
  db: PgDb,
  sessions: Pick<Sessions, "workReviewWakes" | "questionCardAfter">,
) {
  /**
   * Every session the sweep should wake: it filed something, none of it is
   * open, and its newest close is later than its last review — or there has
   * never been one.
   *
   * **Only an exploration or a codebase pass draws a wake.** A todo a Do
   * or a Chat filed is a finding, not a plan drawn across work, and there is
   * nothing for its session to say about whether an aim was met; that is
   * AFK-290's line, and here it falls out of the altitude — a product or
   * client session is an exploration, and everything else is not.
   *
   * **The floor is two todos, or one where the session has a plan** (AFK-1314's
   * Derived). A plan, a document or a design the session made its plan
   * (ADR 0089), is a declared aim, so one todo worked from it is enough. A
   * lone todo with no plan is not a plan drawn across work: what its Do found
   * already comes back through adr/0035's route and its closing body, and 17
   * of the 30 one-todo groups in the store on 2026-09-18 were exactly that.
   *
   * Outcome-blind, as ADR 0036 decided: a todo closed `wont_do` is often the
   * finding that the plan was wrong, which is the signal the review exists to
   * catch. **Bar one close the platform made unworked** (AFK-5729): a todo
   * whose `closed_by` is one of `closers` — held below upkeep's filing floor,
   * at filing or on the Delivery lead's score, or let go by upkeep's expiry
   * (`HELD_FINDING_CLOSERS`, which the sweep passes in, since `filing-floor.ts`
   * sits above the store) — was never worked, so it says nothing about the
   * aim. It counts toward neither the floor nor the newest close, so a
   * session whose filings are all held is never due. A reopen clears
   * `closed_by`, so the todo's current close is its latest, and a reopened
   * finding a Do has since closed counts again. A `closed_by` that is null,
   * as most closes leave it, is a worked close.
   *
   * A scheduled or an iced todo is `open` and holds the session back,
   * which the user chose on 2026-09-18 over reviewing without it: work that
   * is still coming has not finished.
   *
   * Strictly later than the stamp, for ADR 0036's reason: `<=` would re-offer
   * a session whose stamp equalled its newest close on every tick for ever,
   * which is a loop, where this costs one missed review in a tie nothing but
   * a test can write.
   *
   * Oldest-completing first, so a tick that finds several wakes them in the
   * order they finished.
   */
  async function listWorkToReview(closers: readonly string[]): Promise<WorkGroup[]> {
    return (
      await db
      .prepare(
        `WITH f AS (
           SELECT t.creator_session_id, t.state, t.closed_at,
                  COALESCE(t.state = 'closed' AND t.closed_by IN (SELECT json_array_elements_text(?::json)), false) AS held
             FROM todos t
         ),
         g AS (
           SELECT f.creator_session_id AS session_id,
                  COUNT(*) FILTER (WHERE NOT f.held) AS n, COUNT(*) FILTER (WHERE f.state = 'open') AS open_n,
                  MAX(f.closed_at) FILTER (WHERE NOT f.held) AS last_close
             FROM f
             JOIN sessions s ON s.id = f.creator_session_id
            WHERE s.altitude IN ('product','client')
            GROUP BY f.creator_session_id
         )
         SELECT g.session_id, s.ref AS session_ref, s.title AS session_title
           FROM g
           JOIN sessions s ON s.id = g.session_id
           LEFT JOIN work_reviews r ON r.session_id = g.session_id
          WHERE g.open_n = 0
            AND g.last_close IS NOT NULL
            AND (g.n >= 2
                 OR EXISTS (SELECT 1 FROM documents d WHERE d.session_id = g.session_id AND d.plan = 1)
                 OR EXISTS (SELECT 1 FROM designs d WHERE d.session_id = g.session_id AND d.plan = 1))
            AND (r.reviewed_at IS NULL OR r.reviewed_at < g.last_close)
          ORDER BY g.last_close, s.created_at`,
      )
      .all(JSON.stringify(closers))
    ).map((r) => {
        const row = r as { session_id: string; session_ref: string | null; session_title: string };
        return { sessionId: row.session_id, sessionRef: row.session_ref, sessionTitle: row.session_title };
      });
  }

  /**
   * Stamp one session's work as reviewed, now. The sweep calls this before it
   * wakes anything, so a session that cannot be revived is skipped once rather
   * than retried every tick — and so a crash between the two costs one review
   * rather than a loop.
   *
   * Upserted, because a session is stamped again every time its work finishes
   * again. Returns the stamp it replaced, or null, for `restoreWorkReviewed`.
   */
  async function markWorkReviewed(sessionId: string): Promise<string | null> {
    return db.transaction(async () => {
      const prior = (await db
        .prepare("SELECT reviewed_at FROM work_reviews WHERE session_id = ?")
        .get(sessionId)) as { reviewed_at: string } | undefined;
      await db.prepare(
        `INSERT INTO work_reviews (session_id) VALUES (?)
           ON CONFLICT (session_id)
           DO UPDATE SET reviewed_at = statement_timestamp()`,
      ).run(sessionId);
      return prior?.reviewed_at ?? null;
    })();
  }

  /**
   * Undo `markWorkReviewed`: the wake it stamped for never came up
   * (AFK-548), so the session is due again on the sweep's next tick. `prior`
   * is what the stamp replaced — null takes the row away.
   */
  async function restoreWorkReviewed(sessionId: string, prior: string | null): Promise<void> {
    if (prior === null) {
      await db.prepare("DELETE FROM work_reviews WHERE session_id = ?").run(sessionId);
    } else {
      await db.prepare("UPDATE work_reviews SET reviewed_at = ? WHERE session_id = ?").run(prior, sessionId);
    }
  }

  /**
   * What came of each wake one session was given, oldest first (AFK-296,
   * re-keyed on the session by AFK-1319).
   *
   * A wake is a `work_review` event on the session. The stamp cannot answer
   * it: it holds only the latest, and it goes on a session the sweep could
   * not wake at all. Each wake's window runs to the next. A wake from before
   * AFK-1319 named one epic's group, and is still one wake.
   *
   * What the window can hold, all of it strictly inside so that nothing
   * credited to a wake happened before it:
   *
   *  - `card` — a question card the session put to anyone. ADR 0036's third
   *    move, and the likeliest thing a review produces. It over-counts a
   *    session that was already live and mid-grill when the wake reached it,
   *    which is what `revived` on the row lets a reader discount. Placed by
   *    `seq`, not the clock: it is an event on the same session as the wakes,
   *    and `seq` totals them where a millisecond can tie.
   *  - `member` — a todo this session filed inside the window, wherever it
   *    put it: work the review found still owed.
   *  - `document` — the plan, written or edited inside the window, as
   *    `PLAN_CORRECTION_RULE` asks: the session's own documents, and any on
   *    the todos it filed.
   */
  async function reviewsOf(sessionId: string, cardTool: string): Promise<WorkReview[]> {
    const wakes = await sessions.workReviewWakes(sessionId);
    if (wakes.length === 0) return [];
    const session = (await db.prepare("SELECT ref, title FROM sessions WHERE id = ?").get(sessionId)) as
      | { ref: string | null; title: string }
      | undefined;
    const filed = (await db
      .prepare("SELECT created_at FROM todos WHERE creator_session_id = ?")
      .all(sessionId)) as { created_at: string }[];
    const docs = (await db
      .prepare(
        `SELECT created_at, updated_at FROM documents
          WHERE session_id = ?
             OR todo_id IN (SELECT id FROM todos WHERE creator_session_id = ?)`,
      )
      .all(sessionId, sessionId)) as { created_at: string; updated_at: string | null }[];
    const reviews: WorkReview[] = [];
    for (const [i, wake] of wakes.entries()) {
      const next = wakes[i + 1];
      const within = (at: string | null | undefined) =>
        !!at && at > wake.at && (!next || at < next.at);
      const cardSeq = await sessions.questionCardAfter(sessionId, wake.seq, cardTool);
      const card = cardSeq !== null && (!next || cardSeq < next.seq);
      reviews.push({
        at: wake.at,
        session: session?.ref ?? session?.title ?? sessionId,
        revived: wake.revived,
        produced: [
          ...(card ? ["card"] : []),
          ...(filed.some((f) => within(f.created_at)) ? ["member"] : []),
          ...(docs.some((d) => within(d.updated_at ?? d.created_at)) ? ["document"] : []),
        ],
      });
    }
    return reviews;
  }

  /**
   * The same, counted, as `read_todo` says it on an exploration's ref.
   *
   * One wake's outcome is legible only beside the work it judged; the cost
   * question is a ratio, and it is asked of whoever drew the plan.
   */
  async function workReviewTally(sessionId: string, cardTool: string): Promise<{
    woken: number;
    produced: number;
  }> {
    const reviews = await reviewsOf(sessionId, cardTool);
    return { woken: reviews.length, produced: reviews.filter((r) => r.produced.length > 0).length };
  }

  return { listWorkToReview, markWorkReviewed, restoreWorkReviewed, workReviewTally };
}

export type Reviews = ReturnType<typeof makeReviews>;
