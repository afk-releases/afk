import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import type { JourneyRedirectTo } from "../domain/journeys";

/** Where a todo's still has got to (AFK-1866): named by its Do, queued at its branch head (AFK-5505), being taken, taken, or failed. */
export type StillState = "named" | "queued" | "taking" | "taken" | "failed";

/** One still, as `stills` keeps it. */
export interface Still {
  id: string;
  productId: string;
  todoId: string;
  todoRef: string;
  repoName: string;
  /** The criteria's `Still:` line, where they had one. */
  line: string | null;
  /** What the Do named: null on a still that was never named. */
  check: string | null;
  test: { file: string; name: string } | null;
  attachment: string | null;
  state: StillState;
  landingId: string | null;
  /** The landed commit it was taken at, once taking began; or the branch head it was queued at (AFK-5505). */
  sha: string | null;
  /** The todo's branch it is taken from before landing (AFK-5505), without the s/<ref>/ prefix; null on one taken after landing. */
  branch: string | null;
  /** The screenshot's file under AFK_HOME/stills, once taken. */
  file: string | null;
  mediaType: string | null;
  error: string | null;
  /** The fix todo a failed still keeps. */
  fixRef: string | null;
  /** The Do that named it. */
  sessionId: string | null;
  namedAt: string;
  takenAt: string | null;
}

/** A person's answer to a taken still (AFK-1866). */
export interface StillAnswer {
  id: string;
  stillId: string;
  how: "accepted" | "redirected";
  /** The landed commit, for an Accept. */
  version: string | null;
  words: string | null;
  personId: string;
  personName: string | null;
  sentTo: JourneyRedirectTo | null;
  /** The exploration a Redirect started. */
  sessionId: string | null;
  at: string;
}

/** A taken still nobody has answered: its Inbox item. */
export interface StillWaiting {
  id: string;
  productId: string;
  todoId: string;
  repoName: string;
  todoRef: string;
  todoTitle: string;
  line: string | null;
  sha: string | null;
  /** The branch it was taken from before landing (AFK-5505), or null. */
  branch: string | null;
  /** When it was taken: the item's time. */
  at: string;
}

interface Row {
  id: string;
  product_id: string;
  todo_id: string;
  todo_ref: string;
  repo_name: string;
  line: string | null;
  check_name: string | null;
  test_file: string | null;
  test_name: string | null;
  attachment: string | null;
  state: string;
  landing_id: string | null;
  sha: string | null;
  branch?: string | null;
  file: string | null;
  media_type: string | null;
  error: string | null;
  fix_ref: string | null;
  session_id: string | null;
  named_at: string | Date;
  taken_at: string | Date | null;
}

interface AnswerRow {
  id: string;
  still_id: string;
  how: string;
  version: string | null;
  words: string | null;
  person_id: string;
  person_name: string | null;
  sent_to: string | null;
  session_id: string | null;
  answered_at: string | Date;
}

const iso = (v: string | Date) => (v instanceof Date ? v : new Date(v)).toISOString();

const toStill = (r: Row): Still => ({
  id: r.id,
  productId: r.product_id,
  todoId: r.todo_id,
  todoRef: r.todo_ref,
  repoName: r.repo_name,
  line: r.line,
  check: r.check_name,
  test: r.test_file !== null && r.test_name !== null ? { file: r.test_file, name: r.test_name } : null,
  attachment: r.attachment,
  state: r.state as StillState,
  landingId: r.landing_id,
  sha: r.sha,
  branch: r.branch ?? null,
  file: r.file,
  mediaType: r.media_type,
  error: r.error,
  fixRef: r.fix_ref,
  sessionId: r.session_id,
  namedAt: iso(r.named_at),
  takenAt: r.taken_at ? iso(r.taken_at) : null,
});

const toAnswer = (r: AnswerRow): StillAnswer => ({
  id: r.id,
  stillId: r.still_id,
  how: r.how === "redirected" ? "redirected" : "accepted",
  version: r.version,
  words: r.words,
  personId: r.person_id,
  personName: r.person_name,
  sentTo: r.sent_to === "exploration" || r.sent_to === "product_manager" || r.sent_to === "do" ? r.sent_to : null,
  sessionId: r.session_id,
  at: iso(r.answered_at),
});

/**
 * Todos' stills (AFK-1866, P8 of AFK-1826's plan).
 *
 * - **Named** by a Do (`nameStill`), one per todo and repo while it waits,
 *   which naming again replaces.
 * - **Taking** is the stills sweep's claim, once that todo's landing of the
 *   repo has landed; **taken** or **failed** is its end. A failed still
 *   keeps its fix todo's ref.
 * - **Answered** once, by a person's Accept or Redirect alone, through the
 *   board's own routes (`still-answer.ts`); nothing else writes an answer.
 */
export function makeStills(db: PgDb) {
  async function getStill(id: string): Promise<Still | null> {
    const row = (await db.prepare(`SELECT * FROM stills WHERE id = ?`).get(id)) as Row | undefined;
    return row ? toStill(row) : null;
  }

  async function answerOf(stillId: string): Promise<StillAnswer | null> {
    const row = (await db
      .prepare(`SELECT a.*, p.name AS person_name FROM still_answers a LEFT JOIN people p ON p.id = a.person_id WHERE a.still_id = ?`)
      .get(stillId)) as AnswerRow | undefined;
    return row ? toAnswer(row) : null;
  }

  return {
    getStill,
    answerOf,

    /**
     * A Do's still for its todo's landing of a repo: the named one replaced,
     * where the todo has one waiting there, else a new one.
     */
    async nameStill(input: {
      productId: string;
      todoId: string;
      todoRef: string;
      repoName: string;
      line: string | null;
      check: string;
      test: { file: string; name: string };
      attachment: string;
      sessionId: string | null;
    }): Promise<Still> {
      const id = randomUUID();
      await db
        .prepare(
          `INSERT INTO stills (id, product_id, todo_id, todo_ref, repo_name, line, check_name, test_file, test_name, attachment, state, session_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'named', ?)
           ON CONFLICT (todo_id, repo_name) WHERE state = 'named' DO UPDATE SET
             line = excluded.line, check_name = excluded.check_name, test_file = excluded.test_file, test_name = excluded.test_name,
             attachment = excluded.attachment, session_id = excluded.session_id, named_at = statement_timestamp()`,
        )
        .run(id, input.productId, input.todoId, input.todoRef, input.repoName, input.line, input.check, input.test.file, input.test.name, input.attachment, input.sessionId);
      const row = (await db.prepare(`SELECT * FROM stills WHERE todo_id = ? AND repo_name = ? AND state = 'named'`).get(input.todoId, input.repoName)) as Row;
      return toStill(row);
    },

    /**
     * The todo's still in a repo, queued to be taken at its branch head
     * before it lands (AFK-5505): the named one, where it has one, else one
     * still queued, moved to this head; one taking or taken at this head,
     * and not redirected, stands; otherwise a new queued one naming what the newest of its
     * stills there named, so a redirected or failed one is taken again, at
     * the same head too. Null
     * where the todo never named a still in that repo.
     */
    async queueStill(input: { todoId: string; repoName: string; branch: string; sha: string }): Promise<Still | null> {
      return await db.transaction(async () => {
        const rows = (await db.prepare(`SELECT * FROM stills WHERE todo_id = ? AND repo_name = ? ORDER BY named_at DESC`).all(input.todoId, input.repoName)) as Row[];
        const named = rows.find((r) => r.state === "named") ?? rows.find((r) => r.state === "queued");
        if (named) {
          await db.prepare(`UPDATE stills SET state = 'queued', sha = ?, branch = ? WHERE id = ?`).run(input.sha, input.branch, named.id);
          return await getStill(named.id);
        }
        const redirected = new Set(
          ((await db.prepare(`SELECT still_id FROM still_answers WHERE how = 'redirected' AND still_id IN (SELECT id FROM stills WHERE todo_id = ?)`).all(input.todoId)) as { still_id: string }[]).map((r) => r.still_id),
        );
        const here = rows.find((r) => r.sha === input.sha && r.branch !== null && (r.state === "taking" || r.state === "taken") && !redirected.has(r.id));
        if (here) return toStill(here);
        const last = rows.find((r) => r.check_name !== null && r.test_file !== null && r.test_name !== null && r.attachment !== null);
        if (!last) return null;
        const id = randomUUID();
        await db
          .prepare(
            `INSERT INTO stills (id, product_id, todo_id, todo_ref, repo_name, line, check_name, test_file, test_name, attachment, state, sha, branch, session_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
          )
          .run(id, last.product_id, last.todo_id, last.todo_ref, last.repo_name, last.line, last.check_name, last.test_file, last.test_name, last.attachment, input.sha, input.branch, last.session_id);
        return await getStill(id);
      })();
    },

    /** The sweep's claim on a still queued at its branch head (AFK-5505): false where it was no longer queued. */
    async startTakingQueued(id: string): Promise<boolean> {
      const r = await db.prepare(`UPDATE stills SET state = 'taking' WHERE id = ? AND state = 'queued'`).run(id);
      return r.changes > 0;
    },

    /**
     * Stills named, queued or being taken, on every product, oldest first: the
     * sweep's work. Not one whose todo closed as won't do (AFK-11229): nothing
     * is owed on it, and reopened, its todo's still is the sweep's again.
     */
    async openStills(): Promise<Still[]> {
      const rows = (await db
        .prepare(
          `SELECT s.* FROM stills s JOIN todos t ON t.id = s.todo_id
            WHERE s.state IN ('named', 'queued', 'taking') AND NOT (t.state = 'closed' AND t.outcome = 'wont_do')
            ORDER BY s.named_at`,
        )
        .all()) as Row[];
      return rows.map(toStill);
    },

    /** The stills these todos have, of any state. */
    async stillsOfTodos(todoIds: string[]): Promise<Still[]> {
      if (todoIds.length === 0) return [];
      const rows = (await db
        .prepare(`SELECT * FROM stills WHERE todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) ORDER BY named_at`)
        .all(JSON.stringify(todoIds))) as Row[];
      return rows.map(toStill);
    },

    /**
     * The newest landing of this todo's ref on the repo, where it landed: a
     * still waits while a later landing of it is queued, running or sent back,
     * so it is taken at what the todo last landed, never an earlier landing.
     */
    async landedLandingOf(productId: string, repoName: string, ref: string): Promise<{ id: string; sha: string } | null> {
      const row = (await db
        .prepare(`SELECT id, state, landed_sha FROM landings WHERE product_id = ? AND repo_name = ? AND ref = ? ORDER BY created_at DESC LIMIT 1`)
        .get(productId, repoName, ref)) as { id: string; state: string; landed_sha: string | null } | undefined;
      return row && row.state === "landed" && row.landed_sha ? { id: row.id, sha: row.landed_sha } : null;
    },

    /** The sweep's claim on a named still, at its landing's commit: false where it was no longer named. */
    async startTakingStill(id: string, landingId: string, sha: string): Promise<boolean> {
      const r = await db.prepare(`UPDATE stills SET state = 'taking', landing_id = ?, sha = ? WHERE id = ? AND state = 'named'`).run(landingId, sha, id);
      return r.changes > 0;
    },

    /** A still this server lost mid-take, back to named, or to queued at its head where it was taken before landing, so the sweep takes it again. */
    async requeueStill(id: string): Promise<void> {
      await db.prepare(`UPDATE stills SET state = 'queued' WHERE id = ? AND state = 'taking' AND branch IS NOT NULL`).run(id);
      await db.prepare(`UPDATE stills SET state = 'named', landing_id = NULL, sha = NULL WHERE id = ? AND state = 'taking'`).run(id);
    },

    /** How taking a still ended: its screenshot kept, or why not. */
    async endStill(id: string, end: { state: "taken"; file: string; mediaType: string } | { state: "failed"; error: string }): Promise<void> {
      if (end.state === "taken") {
        await db.prepare(`UPDATE stills SET state = 'taken', file = ?, media_type = ?, error = NULL, taken_at = statement_timestamp() WHERE id = ?`).run(end.file, end.mediaType, id);
      } else {
        await db.prepare(`UPDATE stills SET state = 'failed', error = ?, taken_at = statement_timestamp() WHERE id = ?`).run(end.error, id);
      }
    },

    /** The fix todo a failed still keeps. */
    async setStillFix(id: string, ref: string): Promise<void> {
      await db.prepare(`UPDATE stills SET fix_ref = ? WHERE id = ?`).run(ref, id);
    },

    /** A landed todo whose criteria name `Still:` and that named none: a failed still, never named. */
    async stillNeverNamed(input: { productId: string; todoId: string; todoRef: string; repoName: string; line: string | null; landingId: string; sha: string; error: string }): Promise<Still> {
      const id = randomUUID();
      await db
        .prepare(
          `INSERT INTO stills (id, product_id, todo_id, todo_ref, repo_name, line, state, landing_id, sha, error, taken_at)
           VALUES (?, ?, ?, ?, ?, ?, 'failed', ?, ?, ?, statement_timestamp())`,
        )
        .run(id, input.productId, input.todoId, input.todoRef, input.repoName, input.line, input.landingId, input.sha, input.error);
      return (await getStill(id))!;
    },

    /**
     * Failed stills whose fix todo is open and has no criteria of its own:
     * those filed before the still taker wrote them (AFK-5043), for the
     * sweep to give them (AFK-5443).
     */
    async fixesWithoutCriteria(): Promise<Still[]> {
      const rows = (await db
        .prepare(
          `SELECT s.* FROM stills s JOIN todos t ON t.ref = s.fix_ref AND t.product_id = s.product_id
            WHERE s.state = 'failed' AND t.state = 'open' AND (t.acceptance IS NULL OR t.acceptance = '')
            ORDER BY s.named_at`,
        )
        .all()) as Row[];
      return rows.map(toStill);
    },

    /**
     * Every taken still on these products that nobody has answered, one
     * statement for all. Of a todo's stills taken at its branch in a repo,
     * only the newest (AFK-7229): taken again, it stands in for the one
     * before, answered or not. Not one whose todo closed as won't do
     * (AFK-11229), which nobody owes an answer.
     */
    async stillsWaiting(productIds: string[]): Promise<StillWaiting[]> {
      if (productIds.length === 0) return [];
      const rows = (await db
        .prepare(
          `SELECT s.id, s.product_id, s.todo_id, s.repo_name, s.todo_ref, s.line, s.sha, s.branch, s.taken_at, t.title
             FROM stills s JOIN todos t ON t.id = s.todo_id
            WHERE s.product_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
              AND s.state = 'taken' AND s.taken_at IS NOT NULL
              AND NOT (t.state = 'closed' AND t.outcome = 'wont_do')
              AND (s.branch IS NULL OR NOT EXISTS (
                SELECT 1 FROM stills n
                 WHERE n.todo_id = s.todo_id AND n.repo_name = s.repo_name AND n.branch IS NOT NULL
                   AND n.state = 'taken' AND n.taken_at IS NOT NULL AND (n.taken_at, n.id) > (s.taken_at, s.id)))
              AND NOT EXISTS (SELECT 1 FROM still_answers a WHERE a.still_id = s.id)`,
        )
        .all(JSON.stringify(productIds))) as { id: string; product_id: string; todo_id: string; repo_name: string; todo_ref: string; line: string | null; sha: string | null; branch: string | null; taken_at: string | Date; title: string }[];
      return rows.map((r) => ({ id: r.id, productId: r.product_id, todoId: r.todo_id, repoName: r.repo_name, todoRef: r.todo_ref, todoTitle: r.title, line: r.line, sha: r.sha, branch: r.branch, at: iso(r.taken_at) }));
    },

    /**
     * A person's answer, claimed before its words go anywhere: a still is
     * answered once, so null where it already was.
     */
    async answerStill(input: { stillId: string; how: "accepted" | "redirected"; version: string | null; words: string | null; personId: string; sentTo: JourneyRedirectTo | null }): Promise<StillAnswer | null> {
      const id = randomUUID();
      const r = await db
        .prepare(
          `INSERT INTO still_answers (id, still_id, how, version, words, person_id, sent_to) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (still_id) DO NOTHING`,
        )
        .run(id, input.stillId, input.how, input.version, input.words, input.personId, input.sentTo);
      if (r.changes === 0) return null;
      return answerOf(input.stillId);
    },

    /** The exploration a claimed Redirect started. */
    async stillAnswerStarted(id: string, sessionId: string): Promise<void> {
      await db.prepare(`UPDATE still_answers SET session_id = ? WHERE id = ?`).run(sessionId, id);
    },

    /** A claimed Redirect whose exploration didn't start: the still may be answered again. */
    async dropStillAnswer(id: string): Promise<void> {
      await db.prepare(`DELETE FROM still_answers WHERE id = ?`).run(id);
    },
  };
}

export type Stills = ReturnType<typeof makeStills>;
