import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import type { JourneyRedirectTo } from "../domain/journeys";

/** A person's Redirect of a journey at a step, as `journey_redirects` keeps it. */
export interface JourneyRedirect {
  id: string;
  journeyId: string;
  /** The recording they watched. */
  recording: string;
  /** The step they chose, from 1, and its title as the recording named it. */
  step: number;
  stepTitle: string;
  words: string;
  personId: string;
  /** Their name, where they are still a person here. */
  personName: string | null;
  sentTo: JourneyRedirectTo;
  /** The exploration it started, where it started one. */
  sessionId: string | null;
  at: string;
}

/** A complete journey whose newest recording nobody has answered: its Inbox item (AFK-1862). */
export interface JourneyWaiting {
  journeyId: string;
  ref: string;
  title: string;
  productId: string;
  recording: string;
  sha: string | null;
  durationMs: number | null;
  /** What changed the journey before this recording, a line each. */
  reasons: string[];
  /** When the recording ended: the item's time, so a new recording brings it back unread. */
  at: string;
}

/** A todo's recording of a journey waiting on a person, before the todo lands (AFK-5505): its own Inbox item. */
export interface TodoJourneyWaiting extends JourneyWaiting {
  todo: { id: string; ref: string; title: string };
}

/**
 * A todo's failed journey recording or still, asked to be let through its
 * Accepts gate by the todo's Do, and a person's answer to it (AFK-5870), as
 * `journey_let_throughs` keeps it.
 */
export interface LetThrough {
  id: string;
  todoId: string;
  kind: "journey" | "still";
  /** The journey, for a recording; null for a still. */
  journeyId: string | null;
  /** The failed recording's id, or the failed still's. */
  line: string;
  repoName: string;
  /** The head the failed line ran at. */
  sha: string;
  /** The Do's words on why the failure is outside its branch. */
  askedWords: string;
  askedAt: string;
  /** A person's answer, once given: let through with their reason, or sent back to the Do with their words. */
  answer: "let_through" | "sent_back" | null;
  words: string | null;
  personId: string | null;
  /** Their name, where they are still a person here. */
  personName: string | null;
  answeredAt: string | null;
}

/** A Do's ask to let a failed line through, waiting on a person: its Inbox item (AFK-5870). */
export interface LetThroughWaiting {
  id: string;
  kind: "journey" | "still";
  productId: string;
  todo: { id: string; ref: string; title: string };
  /** The journey's ref and title, for a recording. */
  journey: { id: string; ref: string; title: string } | null;
  sha: string;
  askedWords: string;
  at: string;
}

interface LetThroughRow {
  id: string;
  todo_id: string;
  kind: string;
  journey_id: string | null;
  line: string;
  repo_name: string;
  sha: string;
  asked_words: string;
  asked_at: string | Date;
  answer: string | null;
  words: string | null;
  person_id: string | null;
  person_name: string | null;
  answered_at: string | Date | null;
}

const toLetThrough = (r: LetThroughRow): LetThrough => ({
  id: r.id,
  todoId: r.todo_id,
  kind: r.kind === "still" ? "still" : "journey",
  journeyId: r.journey_id,
  line: r.line,
  repoName: r.repo_name,
  sha: r.sha,
  askedWords: r.asked_words,
  askedAt: iso(r.asked_at),
  answer: r.answer === "let_through" || r.answer === "sent_back" ? r.answer : null,
  words: r.words,
  personId: r.person_id,
  personName: r.person_name,
  answeredAt: r.answered_at === null ? null : iso(r.answered_at),
});

const iso = (v: string | Date) => (v instanceof Date ? v : new Date(v)).toISOString();

interface RedirectRow {
  id: string;
  journey_id: string;
  recording: string;
  step: number;
  step_title: string;
  words: string;
  person_id: string;
  person_name: string | null;
  sent_to: string;
  session_id: string | null;
  redirected_at: string | Date;
}

const toRedirect = (r: RedirectRow): JourneyRedirect => ({
  id: r.id,
  journeyId: r.journey_id,
  recording: r.recording,
  step: Number(r.step),
  stepTitle: r.step_title,
  words: r.words,
  personId: r.person_id,
  personName: r.person_name,
  sentTo: r.sent_to === "exploration" || r.sent_to === "do" ? r.sent_to : "product_manager",
  sessionId: r.session_id,
  at: iso(r.redirected_at),
});

/**
 * A person's answers to a changed journey (AFK-1862, P7 of AFK-1826's plan):
 * Accept, against the exact version and recording they saw, and Redirect at
 * a step. Both are a person's press alone, through the board's own routes
 * (`journey-answer.ts`); nothing else here writes either, and no tool sets,
 * clears or carries one forward.
 */
export function makeJourneyAnswers(db: PgDb) {
  /** People's redirects of these journeys, newest first, with who made each. */
  async function redirectsOf(journeyIds: string[]): Promise<JourneyRedirect[]> {
    if (journeyIds.length === 0) return [];
    const rows = (await db
      .prepare(
        `SELECT d.*, p.name AS person_name FROM journey_redirects d LEFT JOIN people p ON p.id = d.person_id
          WHERE d.journey_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          ORDER BY d.redirected_at DESC`,
      )
      .all(JSON.stringify(journeyIds))) as RedirectRow[];
    return rows.map(toRedirect);
  }

  /** A todo's asks to let a failed line through, and their answers, newest first. */
  async function letThroughsOf(todoIds: string[]): Promise<LetThrough[]> {
    if (todoIds.length === 0) return [];
    const rows = (await db
      .prepare(
        `SELECT l.*, p.name AS person_name FROM journey_let_throughs l LEFT JOIN people p ON p.id = l.person_id
          WHERE l.todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          ORDER BY l.asked_at DESC`,
      )
      .all(JSON.stringify(todoIds))) as LetThroughRow[];
    return rows.map(toLetThrough);
  }

  return {
    redirectsOf,
    letThroughsOf,

    /** One ask or answer by its id. */
    async getLetThrough(id: string): Promise<LetThrough | null> {
      const row = (await db
        .prepare(`SELECT l.*, p.name AS person_name FROM journey_let_throughs l LEFT JOIN people p ON p.id = l.person_id WHERE l.id = ?`)
        .get(id)) as LetThroughRow | undefined;
      return row ? toLetThrough(row) : null;
    },

    /**
     * The Do's ask to let a failed line through (AFK-5870): one row per line,
     * whose words a second ask replaces while nobody has answered it.
     */
    async askLetThrough(input: { todoId: string; kind: "journey" | "still"; journeyId: string | null; line: string; repoName: string; sha: string; words: string; sessionId: string | null }): Promise<void> {
      await db
        .prepare(
          `INSERT INTO journey_let_throughs (id, todo_id, kind, journey_id, line, repo_name, sha, asked_words, asked_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (line) DO UPDATE SET asked_words = EXCLUDED.asked_words, asked_by = EXCLUDED.asked_by, asked_at = statement_timestamp()
           WHERE journey_let_throughs.answer IS NULL`,
        )
        .run(randomUUID(), input.todoId, input.kind, input.journeyId, input.line, input.repoName, input.sha, input.words, input.sessionId);
    },

    /** A person's answer to an ask: false where it was already answered. */
    async answerLetThrough(input: { id: string; answer: "let_through" | "sent_back"; words: string; personId: string }): Promise<boolean> {
      const r = await db
        .prepare(`UPDATE journey_let_throughs SET answer = ?, words = ?, person_id = ?, answered_at = statement_timestamp() WHERE id = ? AND answer IS NULL`)
        .run(input.answer, input.words, input.personId, input.id);
      return r.changes > 0;
    },

    /**
     * Each unanswered ask on these products whose line is still the newest
     * of its kind for its todo, and whose todo is open: a newer recording or
     * still ends the ask. One statement for all.
     */
    async letThroughsWaiting(productIds: string[]): Promise<LetThroughWaiting[]> {
      if (productIds.length === 0) return [];
      const rows = (await db
        .prepare(
          `SELECT l.id, l.kind, l.sha, l.asked_words, l.asked_at, t.product_id, t.id AS todo_id, t.ref AS todo_ref, t.title AS todo_title,
                  j.id AS journey_id, j.ref AS journey_ref, j.title AS journey_title
             FROM journey_let_throughs l
             JOIN todos t ON t.id = l.todo_id
             LEFT JOIN journeys j ON j.id = l.journey_id
            WHERE t.product_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
              AND l.answer IS NULL AND t.state = 'open'
              AND (
                (l.kind = 'journey' AND j.state <> 'retired' AND l.line = (
                  SELECT r.id FROM journey_recordings r WHERE r.todo_id = l.todo_id AND r.journey_id = l.journey_id ORDER BY r.changed_at DESC LIMIT 1))
                OR (l.kind = 'still' AND l.line = (
                  SELECT s.id FROM stills s WHERE s.todo_id = l.todo_id AND s.repo_name = l.repo_name AND s.branch IS NOT NULL ORDER BY s.named_at DESC LIMIT 1))
              )`,
        )
        .all(JSON.stringify(productIds))) as {
        id: string;
        kind: string;
        sha: string;
        asked_words: string;
        asked_at: string | Date;
        product_id: string;
        todo_id: string;
        todo_ref: string;
        todo_title: string;
        journey_id: string | null;
        journey_ref: string | null;
        journey_title: string | null;
      }[];
      return rows.map((r) => ({
        id: r.id,
        kind: r.kind === "still" ? "still" : "journey",
        productId: r.product_id,
        todo: { id: r.todo_id, ref: r.todo_ref, title: r.todo_title },
        journey: r.journey_id && r.journey_ref ? { id: r.journey_id, ref: r.journey_ref, title: r.journey_title ?? r.journey_ref } : null,
        sha: r.sha,
        askedWords: r.asked_words,
        at: iso(r.asked_at),
      }));
    },

    /**
     * Every complete journey on these products whose newest recorded clip has
     * neither an acceptance nor a redirect naming it, one statement for all.
     */
    async journeysWaiting(productIds: string[]): Promise<JourneyWaiting[]> {
      if (productIds.length === 0) return [];
      const rows = (await db
        .prepare(
          `SELECT j.id, j.ref, j.title, j.product_id, r.id AS recording, r.sha, r.duration_ms, r.reasons, r.ended_at
             FROM journeys j
             JOIN LATERAL (
               SELECT id, sha, duration_ms, reasons, ended_at FROM journey_recordings
                WHERE journey_id = j.id AND todo_id IS NULL AND state = 'recorded' AND ended_at IS NOT NULL
                ORDER BY ended_at DESC LIMIT 1
             ) r ON true
            WHERE j.product_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
              AND j.state = 'complete'
              AND NOT EXISTS (SELECT 1 FROM journey_acceptances a WHERE a.journey_id = j.id AND a.recording = r.id)
              AND NOT EXISTS (SELECT 1 FROM journey_redirects d WHERE d.journey_id = j.id AND d.recording = r.id)`,
        )
        .all(JSON.stringify(productIds))) as {
        id: string;
        ref: string;
        title: string;
        product_id: string;
        recording: string;
        sha: string | null;
        duration_ms: number | null;
        reasons: string;
        ended_at: string | Date;
      }[];
      return rows.map((r) => ({
        journeyId: r.id,
        ref: r.ref,
        title: r.title,
        productId: r.product_id,
        recording: r.recording,
        sha: r.sha,
        durationMs: r.duration_ms === null ? null : Number(r.duration_ms),
        reasons: JSON.parse(r.reasons) as string[],
        at: iso(r.ended_at),
      }));
    },

    /**
     * Each todo's newest recorded recording of each journey (AFK-5505) that
     * has neither an acceptance nor a redirect naming it, on these products,
     * with the todo it was recorded for: its Inbox item, beside the journey's
     * own. One statement for all.
     */
    async todoJourneysWaiting(productIds: string[]): Promise<TodoJourneyWaiting[]> {
      if (productIds.length === 0) return [];
      const rows = (await db
        .prepare(
          `SELECT j.id, j.ref, j.title, j.product_id, r.id AS recording, r.sha, r.duration_ms, r.ended_at, r.todo_id, t.ref AS todo_ref, t.title AS todo_title
             FROM (
               SELECT DISTINCT ON (todo_id, journey_id) id, journey_id, todo_id, sha, duration_ms, ended_at, state FROM journey_recordings
                WHERE todo_id IS NOT NULL AND state IN ('queued', 'recording', 'recorded', 'failed')
                ORDER BY todo_id, journey_id, changed_at DESC
             ) r
             JOIN journeys j ON j.id = r.journey_id
             JOIN todos t ON t.id = r.todo_id
            WHERE j.product_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
              AND r.state = 'recorded' AND r.ended_at IS NOT NULL AND t.state = 'open' AND j.state <> 'retired'
              AND NOT EXISTS (SELECT 1 FROM journey_acceptances a WHERE a.journey_id = j.id AND a.recording = r.id)
              AND NOT EXISTS (SELECT 1 FROM journey_redirects d WHERE d.journey_id = j.id AND d.recording = r.id)`,
        )
        .all(JSON.stringify(productIds))) as {
        id: string;
        ref: string;
        title: string;
        product_id: string;
        recording: string;
        sha: string | null;
        duration_ms: number | null;
        ended_at: string | Date;
        todo_id: string;
        todo_ref: string;
        todo_title: string;
      }[];
      return rows.map((r) => ({
        journeyId: r.id,
        ref: r.ref,
        title: r.title,
        productId: r.product_id,
        recording: r.recording,
        sha: r.sha,
        durationMs: r.duration_ms === null ? null : Number(r.duration_ms),
        reasons: [],
        at: iso(r.ended_at),
        todo: { id: r.todo_id, ref: r.todo_ref, title: r.todo_title },
      }));
    },

    /** The acceptances of these journeys naming these recordings (AFK-5505: a todo's), with who made each. */
    async acceptancesOfRecordings(journeyIds: string[], recordingIds: string[]): Promise<{ journeyId: string; recording: string; version: string; personId: string; personName: string | null; at: string }[]> {
      if (journeyIds.length === 0 || recordingIds.length === 0) return [];
      const rows = (await db
        .prepare(
          `SELECT a.journey_id, a.recording, a.version, a.accepted_at, a.person_id, p.name AS person_name
             FROM journey_acceptances a LEFT JOIN people p ON p.id = a.person_id
            WHERE a.journey_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
              AND a.recording IN (SELECT value FROM json_array_elements_text(?::json) AS value)
            ORDER BY a.accepted_at DESC`,
        )
        .all(JSON.stringify(journeyIds), JSON.stringify(recordingIds))) as { journey_id: string; recording: string; version: string; accepted_at: string | Date; person_id: string; person_name: string | null }[];
      return rows.map((r) => ({ journeyId: r.journey_id, recording: r.recording, version: r.version, personId: r.person_id, personName: r.person_name, at: iso(r.accepted_at) }));
    },

    /**
     * A person's Accept of a recording, naming its commit as the version they
     * saw. False where that recording was already accepted.
     */
    async acceptJourneyRecording(input: { journeyId: string; version: string; recording: string; personId: string }): Promise<boolean> {
      const r = await db
        .prepare(
          `INSERT INTO journey_acceptances (id, journey_id, version, recording, person_id) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (journey_id, recording) DO NOTHING`,
        )
        .run(randomUUID(), input.journeyId, input.version, input.recording, input.personId);
      return r.changes > 0;
    },

    /**
     * A person's Redirect at a step, claimed before its words go anywhere: a
     * recording is redirected once, so null where it already was. The
     * exploration it starts is added once started (`redirectStarted`), and
     * a claim whose start failed is dropped (`dropJourneyRedirect`).
     */
    async redirectJourneyRecording(input: {
      journeyId: string;
      recording: string;
      step: number;
      stepTitle: string;
      words: string;
      personId: string;
      sentTo: JourneyRedirectTo;
      sessionId: string | null;
    }): Promise<JourneyRedirect | null> {
      const id = randomUUID();
      const r = await db
        .prepare(
          `INSERT INTO journey_redirects (id, journey_id, recording, step, step_title, words, person_id, sent_to, session_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (journey_id, recording) DO NOTHING`,
        )
        .run(id, input.journeyId, input.recording, input.step, input.stepTitle, input.words, input.personId, input.sentTo, input.sessionId);
      if (r.changes === 0) return null;
      return (await redirectsOf([input.journeyId])).find((x) => x.id === id)!;
    },

    /** The exploration a claimed Redirect started. */
    async redirectStarted(id: string, sessionId: string): Promise<void> {
      await db.prepare(`UPDATE journey_redirects SET session_id = ? WHERE id = ?`).run(sessionId, id);
    },

    /** A claimed Redirect whose exploration didn't start: the recording may be redirected again. */
    async dropJourneyRedirect(id: string): Promise<void> {
      await db.prepare(`DELETE FROM journey_redirects WHERE id = ?`).run(id);
    },
  };
}

export type JourneyAnswers = ReturnType<typeof makeJourneyAnswers>;
