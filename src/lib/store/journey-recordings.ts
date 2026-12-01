import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";

/** Where a journey's recording has got to (AFK-1861): a todo's waits `queued` rather than `waiting` (AFK-5505). */
export type JourneyRecordingState = "waiting" | "queued" | "recording" | "recorded" | "failed";

/** A chapter of a recorded clip: a named step of the test, and where it starts in the clip. */
export interface JourneyRecordingStep {
  title: string;
  offsetMs: number;
}

/** One recording of a journey, as `journey_recordings` keeps it. */
export interface JourneyRecording {
  id: string;
  journeyId: string;
  /** The repo whose main declares the journey: its slow run runs there. */
  repoName: string;
  /** The todo it was recorded for, before that todo lands (AFK-5505); null on a recording of main. */
  todoId: string | null;
  /** That todo's branch under s/<ref>/ on afk's remote, without the prefix. */
  branch: string | null;
  /** The commit a landing of that branch carried its Accept to (AFK-5509), once; null until then, and on a recording of main. */
  landedSha: string | null;
  state: JourneyRecordingState;
  /** What changed the journey since it was last recorded, a line each. */
  reasons: string[];
  /** The commit it ran at, once it started. */
  sha: string | null;
  /** The stamp of afk's recorder that started it (AFK-3738, `recorderStamp`): null before then, and on every row before AFK-3738. */
  recorder: string | null;
  /** Where it ran (AFK-5607, `journey-place.ts`): afk's install from its start, with its cell or Macs once its fast check is read; null on every row before AFK-5607. */
  place: string | null;
  /** The clip's file under the journey's clips directory, null until recorded and once the retention sweep deleted it. */
  file: string | null;
  /** A terminal's re-timed asciicast, beside the clip in the same directory (AFK-1865). */
  castFile: string | null;
  /** Its HTTP exchanges as HAR, each placed at its step (AFK-1865). */
  harFile: string | null;
  durationMs: number | null;
  steps: JourneyRecordingStep[];
  /** The named step a failed recording failed in, where the run got that far. */
  failedStep: string | null;
  error: string | null;
  changedAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

interface Row {
  id: string;
  journey_id: string;
  repo_name: string;
  todo_id?: string | null;
  branch?: string | null;
  landed_sha?: string | null;
  state: string;
  reasons: string;
  sha: string | null;
  recorder?: string | null;
  place?: string | null;
  file: string | null;
  cast_file: string | null;
  har_file: string | null;
  duration_ms: number | null;
  steps: string | null;
  failed_step: string | null;
  error: string | null;
  changed_at: string | Date;
  started_at: string | Date | null;
  ended_at: string | Date | null;
}

const iso = (v: string | Date) => (v instanceof Date ? v : new Date(v)).toISOString();

const toRecording = (r: Row): JourneyRecording => ({
  id: r.id,
  journeyId: r.journey_id,
  repoName: r.repo_name,
  todoId: r.todo_id ?? null,
  branch: r.branch ?? null,
  landedSha: r.landed_sha ?? null,
  state: r.state as JourneyRecordingState,
  reasons: JSON.parse(r.reasons) as string[],
  sha: r.sha,
  recorder: r.recorder ?? null,
  place: r.place ?? null,
  file: r.file,
  castFile: r.cast_file ?? null,
  harFile: r.har_file ?? null,
  durationMs: r.duration_ms,
  steps: r.steps ? (JSON.parse(r.steps) as JourneyRecordingStep[]) : [],
  failedStep: r.failed_step,
  error: r.error,
  changedAt: iso(r.changed_at),
  startedAt: r.started_at ? iso(r.started_at) : null,
  endedAt: r.ended_at ? iso(r.ended_at) : null,
});

/**
 * How many recorded clips a journey keeps on disk, beside any a person
 * accepted, by default: what bounds the clips afk's home holds of each
 * journey, at most this many each for main and for each todo. Five as
 * AFK-1861 set it; an installation sets its own in the setting
 * `journey_recordings_kept` (`recordingsKept`, AFK-8998), and a recording
 * past it says on its page why its clip is gone.
 */
export const RECORDINGS_KEPT = 5;

/**
 * Journeys' recordings (AFK-1861, P6 of AFK-1826's plan).
 *
 * - **Changed** is written by a landing that landed (`markJourneysChanged`):
 *   one waiting row per journey, which a later landing's reasons join.
 * - **Started** is the recordings sweep's claim, waiting to recording, so
 *   two ticks never start the same one.
 * - **Ended** is recorded, with its clip and chapters, or failed, naming
 *   the step. Nothing writes either back: a failed one is recorded again
 *   only once the journey changes again, or afk's recorder does (AFK-3738).
 */
export function makeJourneyRecordings(db: PgDb) {
  return {
    /**
     * Mark these journeys changed, each with what changed it: a waiting row
     * where it has none, the reason added where it has. Journeys of the
     * product by ref; a ref no journey of the product carries is passed over.
     */
    async markJourneysChanged(productId: string, repoName: string, changed: readonly { ref: string; reason: string }[]): Promise<void> {
      for (const c of changed) {
        await db.transaction(async () => {
          const journey = (await db.prepare(`SELECT id FROM journeys WHERE product_id = ? AND ref = ?`).get(productId, c.ref)) as { id: string } | undefined;
          if (!journey) return;
          const waiting = (await db.prepare(`SELECT id, reasons FROM journey_recordings WHERE journey_id = ? AND state = 'waiting'`).get(journey.id)) as
            | { id: string; reasons: string }
            | undefined;
          if (!waiting) {
            await db.prepare(`INSERT INTO journey_recordings (id, journey_id, repo_name, state, reasons) VALUES (?, ?, ?, 'waiting', ?)`).run(
              randomUUID(),
              journey.id,
              repoName,
              JSON.stringify([c.reason]),
            );
            return;
          }
          const reasons = JSON.parse(waiting.reasons) as string[];
          if (!reasons.includes(c.reason)) reasons.push(c.reason);
          await db.prepare(`UPDATE journey_recordings SET reasons = ?, repo_name = ?, changed_at = statement_timestamp() WHERE id = ?`).run(
            JSON.stringify(reasons),
            repoName,
            waiting.id,
          );
        })();
      }
    },

    /** Every recording waiting or queued to start, or recording now, oldest change first. */
    async openRecordings(): Promise<(JourneyRecording & { productId: string; ref: string })[]> {
      const rows = (await db
        .prepare(
          `SELECT r.*, j.product_id, j.ref FROM journey_recordings r JOIN journeys j ON j.id = r.journey_id
           WHERE r.state IN ('waiting', 'queued', 'recording') ORDER BY r.changed_at`,
        )
        .all()) as (Row & { product_id: string; ref: string })[];
      return rows.map((r) => ({ ...toRecording(r), productId: r.product_id, ref: r.ref }));
    },

    /** Claim a waiting recording to run at `sha` by the recorder `recorder` stamps, in the place `place` stamps: whether this call took it. */
    async startRecording(id: string, sha: string, recorder: string | null = null, place: string | null = null): Promise<boolean> {
      const r = await db
        .prepare(`UPDATE journey_recordings SET state = 'recording', sha = ?, recorder = ?, place = ?, started_at = statement_timestamp() WHERE id = ? AND state = 'waiting'`)
        .run(sha, recorder, place, id);
      return r.changes > 0;
    },

    /** Claim a todo's queued recording to run at the head it was queued at (AFK-5505): whether this call took it. */
    async startTodoRecording(id: string, recorder: string | null = null, place: string | null = null): Promise<boolean> {
      const r = await db
        .prepare(`UPDATE journey_recordings SET state = 'recording', recorder = ?, place = ?, started_at = statement_timestamp() WHERE id = ? AND state = 'queued'`)
        .run(recorder, place, id);
      return r.changes > 0;
    },

    /** A running recording's place, once it is known which its slow run goes to (AFK-5607). */
    async placeRecording(id: string, place: string): Promise<void> {
      await db.prepare(`UPDATE journey_recordings SET place = ? WHERE id = ? AND state = 'recording'`).run(place, id);
    },

    /**
     * A todo's recordings queued at its branch head (AFK-5505), one per
     * journey: where one of the todo's for that journey is still queued, it
     * moves to this head; where one is recording, or was recorded and not
     * redirected, at this head, it stands; otherwise a new queued row, so a
     * failed or redirected one is recorded again. The ids, in the
     * order given.
     */
    async queueTodoRecordings(input: { todoId: string; repoName: string; branch: string; sha: string; journeyIds: readonly string[]; reason: string }): Promise<string[]> {
      const ids: string[] = [];
      for (const journeyId of input.journeyIds) {
        await db.transaction(async () => {
          const open = (await db
            .prepare(`SELECT id, state, sha FROM journey_recordings WHERE todo_id = ? AND journey_id = ? AND state IN ('queued', 'recording') ORDER BY changed_at DESC LIMIT 1`)
            .get(input.todoId, journeyId)) as { id: string; state: string; sha: string | null } | undefined;
          if (open?.state === "queued") {
            await db.prepare(`UPDATE journey_recordings SET sha = ?, branch = ?, repo_name = ?, changed_at = statement_timestamp() WHERE id = ?`).run(input.sha, input.branch, input.repoName, open.id);
            ids.push(open.id);
            return;
          }
          if (open?.sha === input.sha) {
            ids.push(open.id);
            return;
          }
          const ended = (await db
            .prepare(`SELECT id FROM journey_recordings WHERE todo_id = ? AND journey_id = ? AND sha = ? AND state = 'recorded'
                AND NOT EXISTS (SELECT 1 FROM journey_redirects d WHERE d.journey_id = journey_recordings.journey_id AND d.recording = journey_recordings.id)
              ORDER BY ended_at DESC LIMIT 1`)
            .get(input.todoId, journeyId, input.sha)) as { id: string } | undefined;
          if (ended && !open) {
            ids.push(ended.id);
            return;
          }
          const id = randomUUID();
          await db
            .prepare(`INSERT INTO journey_recordings (id, journey_id, repo_name, todo_id, branch, state, reasons, sha) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`)
            .run(id, journeyId, input.repoName, input.todoId, input.branch, JSON.stringify([input.reason]), input.sha);
          ids.push(id);
        })();
      }
      return ids;
    },

    /**
     * A todo's recordings whose Accepts the lander counted, carried through
     * the landing that landed `landedSha` (AFK-5509): stamped with it and
     * the time, so they count as recordings of main at that commit. A
     * recording is carried once, and never moved by a later landing
     * (AFK-7032). Main's waiting rows for the journeys of those it carried
     * go, since the lander carries only where main hadn't changed a journey
     * since its recording. The ids it carried.
     */
    async carryTodoRecordings(ids: readonly string[], landedSha: string): Promise<string[]> {
      if (ids.length === 0) return [];
      return await db.transaction(async () => {
        const carried = (
          (await db
            .prepare(
              `UPDATE journey_recordings SET landed_sha = ?, landed_at = statement_timestamp()
                WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value) AND todo_id IS NOT NULL AND state = 'recorded' AND landed_sha IS NULL
                RETURNING id`,
            )
            .all(landedSha, JSON.stringify(ids))) as { id: string }[]
        ).map((r) => r.id);
        if (carried.length === 0) return carried;
        await db
          .prepare(
            `DELETE FROM journey_recordings WHERE todo_id IS NULL AND state = 'waiting'
               AND journey_id IN (SELECT journey_id FROM journey_recordings WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value))`,
          )
          .run(JSON.stringify(carried));
        return carried;
      })();
    },

    /** A todo's recordings (AFK-5505), newest change first. */
    async todoRecordingsOf(todoId: string): Promise<JourneyRecording[]> {
      const rows = (await db.prepare(`SELECT * FROM journey_recordings WHERE todo_id = ? ORDER BY changed_at DESC`).all(todoId)) as Row[];
      return rows.map(toRecording);
    },

    /**
     * A recording the server lost while it ran, waiting again; where the
     * journey changed again meanwhile, its reasons join that waiting row.
     */
    async requeueRecording(id: string): Promise<void> {
      await db.transaction(async () => {
        const row = (await db.prepare(`SELECT * FROM journey_recordings WHERE id = ? AND state = 'recording'`).get(id)) as Row | undefined;
        if (!row) return;
        // A todo's is queued again at the head it was asked for (AFK-5505).
        if (row.todo_id) {
          await db.prepare(`UPDATE journey_recordings SET state = 'queued', recorder = NULL, place = NULL, started_at = NULL WHERE id = ?`).run(id);
          return;
        }
        const waiting = (await db.prepare(`SELECT * FROM journey_recordings WHERE journey_id = ? AND state = 'waiting'`).get(row.journey_id)) as Row | undefined;
        if (waiting) {
          const reasons = [...new Set([...(JSON.parse(row.reasons) as string[]), ...(JSON.parse(waiting.reasons) as string[])])];
          await db.prepare(`UPDATE journey_recordings SET reasons = ? WHERE id = ?`).run(JSON.stringify(reasons), waiting.id);
          await db.prepare(`DELETE FROM journey_recordings WHERE id = ?`).run(id);
        } else {
          await db.prepare(`UPDATE journey_recordings SET state = 'waiting', sha = NULL, recorder = NULL, place = NULL, started_at = NULL WHERE id = ?`).run(id);
        }
      })();
    },

    /** A recording's end: its files and chapters (a clip, a terminal's cast, its HTTP exchanges, whichever it made), or the step it failed in and why. */
    async endRecording(
      id: string,
      end:
        | { state: "recorded"; file: string | null; castFile?: string | null; harFile?: string | null; durationMs: number; steps: JourneyRecordingStep[] }
        | { state: "failed"; failedStep: string | null; error: string; steps?: JourneyRecordingStep[] },
    ): Promise<void> {
      if (end.state === "recorded") {
        await db.prepare(
          `UPDATE journey_recordings SET state = 'recorded', file = ?, cast_file = ?, har_file = ?, duration_ms = ?, steps = ?, ended_at = statement_timestamp() WHERE id = ? AND state = 'recording'`,
        ).run(end.file, end.castFile ?? null, end.harFile ?? null, Math.round(end.durationMs), JSON.stringify(end.steps), id);
      } else {
        await db.prepare(
          `UPDATE journey_recordings SET state = 'failed', failed_step = ?, error = ?, steps = ?, ended_at = statement_timestamp() WHERE id = ? AND state = 'recording'`,
        ).run(end.failedStep, end.error, end.steps ? JSON.stringify(end.steps) : null, id);
      }
    },

    /**
     * Complete journeys whose newest ended recording no person has judged,
     * neither accepted nor redirected,
     * with nothing waiting or recording, each with the recorder that made
     * that recording (AFK-3738): the sweep records one again where afk's
     * recorder has changed since. A journey never recorded isn't here. A
     * todo's recording a landing carried (AFK-5509) counts as main's. Each
     * also has how it ended and where it ran, for the place's re-queue
     * (AFK-5607).
     */
    async journeysLastRecorded(): Promise<{ productId: string; ref: string; recorder: string | null; state: "recorded" | "failed"; error: string | null; place: string | null }[]> {
      const rows = (await db
        .prepare(
          `SELECT j.product_id, j.ref, r.recorder, r.state, r.error, r.place FROM journeys j
             CROSS JOIN LATERAL (
               SELECT id, recorder, state, error, place FROM journey_recordings
                WHERE journey_id = j.id AND (todo_id IS NULL OR landed_sha IS NOT NULL) AND state IN ('recorded', 'failed') ORDER BY coalesce(landed_at, ended_at) DESC NULLS LAST, changed_at DESC LIMIT 1
             ) r
            WHERE j.state = 'complete'
              AND NOT EXISTS (SELECT 1 FROM journey_recordings o WHERE o.journey_id = j.id AND o.todo_id IS NULL AND o.state IN ('waiting', 'recording'))
              AND NOT EXISTS (SELECT 1 FROM journey_acceptances a WHERE a.journey_id = j.id AND a.recording = r.id)
              AND NOT EXISTS (SELECT 1 FROM journey_redirects d WHERE d.journey_id = j.id AND d.recording = r.id)
            ORDER BY j.product_id, j.ref`,
        )
        .all()) as { product_id: string; ref: string; recorder: string | null; state: "recorded" | "failed"; error: string | null; place: string | null }[];
      return rows.map((r) => ({ productId: r.product_id, ref: r.ref, recorder: r.recorder, state: r.state, error: r.error, place: r.place }));
    },

    /** A journey's recordings of main, newest change first: a todo's (AFK-5505) are `todoRecordingsOf`'s. */
    async recordingsOf(journeyId: string, limit = 20): Promise<JourneyRecording[]> {
      const rows = (await db.prepare(`SELECT * FROM journey_recordings WHERE journey_id = ? AND todo_id IS NULL ORDER BY changed_at DESC LIMIT ?`).all(journeyId, limit)) as Row[];
      return rows.map(toRecording);
    },

    /**
     * A journey's recordings that failed and ended at or after `since`, newest
     * first (AFK-8983): what a fix todo's lines are matched against, asked for
     * alone, however many recordings came between.
     */
    async failedRecordingsSince(journeyId: string, since: string): Promise<JourneyRecording[]> {
      const rows = (await db
        .prepare(`SELECT * FROM journey_recordings WHERE journey_id = ? AND todo_id IS NULL AND state = 'failed' AND ended_at >= ? ORDER BY changed_at DESC`)
        .all(journeyId, since)) as Row[];
      return rows.map(toRecording);
    },

    /** One recording by id. */
    async getRecording(id: string): Promise<JourneyRecording | null> {
      const row = (await db.prepare(`SELECT * FROM journey_recordings WHERE id = ?`).get(id)) as Row | undefined;
      return row ? toRecording(row) : null;
    },

    /**
     * A journey's recordings past the newest `kept` that no
     * acceptance names, with each file they still keep (clip, cast, HAR):
     * the retention sweep deletes them. Main's and each todo's (AFK-5505)
     * are counted apart, so a todo's recording waiting on a person is never
     * pushed out by main's.
     */
    async recordingClipsDue(journeyId: string, kept = RECORDINGS_KEPT): Promise<{ id: string; files: string[] }[]> {
      const rows = (await db
        .prepare(
          `SELECT id, file, cast_file, har_file FROM (
             SELECT r.id, r.file, r.cast_file, r.har_file,
                    row_number() OVER (PARTITION BY coalesce(r.todo_id, '') ORDER BY r.ended_at DESC) AS n
               FROM journey_recordings r
              WHERE r.journey_id = ? AND r.state = 'recorded' AND (r.file IS NOT NULL OR r.cast_file IS NOT NULL OR r.har_file IS NOT NULL)
                AND NOT EXISTS (SELECT 1 FROM journey_acceptances a WHERE a.journey_id = r.journey_id AND a.recording = r.id)
           ) kept WHERE n > ?`,
        )
        .all(journeyId, kept)) as { id: string; file: string | null; cast_file: string | null; har_file: string | null }[];
      return rows.map((r) => ({ id: r.id, files: [r.file, r.cast_file, r.har_file].filter((f): f is string => !!f) }));
    },

    /** A recording's files deleted from disk. */
    async recordingClipDeleted(id: string): Promise<void> {
      await db.prepare(`UPDATE journey_recordings SET file = NULL, cast_file = NULL, har_file = NULL WHERE id = ?`).run(id);
    },
  };
}

export type JourneyRecordings = ReturnType<typeof makeJourneyRecordings>;
