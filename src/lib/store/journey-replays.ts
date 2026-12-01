import { randomUUID } from "node:crypto";
import type { ReplayStep } from "../domain/journeys";
import type { PgDb } from "./connection";
export type { ReplayStep } from "../domain/journeys";

/** Where a journey's replay has got to (AFK-1867). */
export type JourneyReplayState = "running" | "passed" | "failed";

/** One replay of a journey against a build being delivered, as `journey_replays` keeps it. */
export interface JourneyReplay {
  id: string;
  journeyId: string;
  /** The repo whose main declares the journey. */
  repoName: string;
  /** The full commit of that repo the build runs: the version it ran against. */
  sha: string;
  /** Where it ran, in a few words: "stg", "a copy pinned to 3f2a1c9". */
  place: string;
  state: JourneyReplayState;
  /** The named step a failed replay failed in, numbered ("7. The till charges it"), where it got that far. */
  failedStep: string | null;
  error: string | null;
  /** The most memory its pod held, in bytes, where a replay from a cell said it (AFK-4230); null elsewhere. */
  peakBytes: number | null;
  /** Each named step of a replay that passed, timed, in order (AFK-4637); null where it kept none. */
  steps: ReplayStep[] | null;
  /** The product's Q2 target in ms as its accepted register read when the replay ended, null where it signs none (AFK-4637). */
  targetMs: number | null;
  /** The staging target a round's replay ran on (AFK-5510); null for a replay against a copy. */
  target: string | null;
  /** Which of the candidate's rounds on `target` it belongs to, from 1; null for a replay against a copy. */
  round: number | null;
  /** Which of the journey's tries in its round it is, from 1; null for a replay against a copy. */
  attempt: number | null;
  /** A failed replay the infrastructure lost, rather than the journey failing at a step. */
  lost: boolean;
  /**
   * When someone was told of this replay: on a lost attempt, the ops manager
   * of the round it held (AFK-5510); on a passed replay, Q2's owner of its
   * steps over target (AFK-6238).
   */
  toldAt: string | null;
  startedAt: string;
  endedAt: string | null;
}

/** A journey's newest replay against a copy at a commit, as `replaysAt` reads it, with how many that pair has (AFK-6522). */
export interface ReplayAt extends JourneyReplay {
  /** How many replays against a copy this journey has at this commit, this one included. */
  tries: number;
  /** The error of the replay before this one at this commit, where there was one: a second loss names both reasons. */
  earlierError: string | null;
}

/** A complete journey's newest recording that ran to its end, as `journeys-accepted` reads it. */
export interface RecordedJourney {
  journeyId: string;
  recording: string;
  /** The commit of main it counts at: where it ran, or for a todo's, the commit that landed it (AFK-5509). */
  sha: string;
  /** The commit it ran at, which its Accept names: a branch head for a todo's. */
  recordedSha: string;
  /** When it ended, or a todo's when it landed. */
  endedAt: string;
}

/**
 * A journey's newest recording of main that hasn't ended `recorded`, as
 * `journeys-accepted` reads it (AFK-5906): one waiting or recording now, or
 * else its newest failed one.
 */
export interface PendingRecording {
  journeyId: string;
  recording: string;
  state: "waiting" | "recording" | "failed";
  /** The step a failed one failed in, where it got that far. */
  failedStep: string | null;
  /** When a failed one ended; null on one not ended. */
  endedAt: string | null;
  /** What a failed one ended with, its first 4,000 characters, which say whose fault it was (`afkFaultOf`, AFK-5912); null on one not failed. */
  error: string | null;
}

interface Row {
  id: string;
  journey_id: string;
  repo_name: string;
  sha: string;
  place: string;
  state: string;
  failed_step: string | null;
  error: string | null;
  peak_bytes: string | number | null;
  steps?: ReplayStep[] | string | null;
  target_ms?: number | null;
  target?: string | null;
  round?: number | null;
  attempt?: number | null;
  lost?: boolean | null;
  told_at?: string | Date | null;
  started_at: string | Date;
  ended_at: string | Date | null;
}

const iso = (v: string | Date) => (v instanceof Date ? v : new Date(v)).toISOString();

const toReplay = (r: Row): JourneyReplay => ({
  id: r.id,
  journeyId: r.journey_id,
  repoName: r.repo_name,
  sha: r.sha,
  place: r.place,
  state: r.state as JourneyReplayState,
  failedStep: r.failed_step,
  error: r.error,
  peakBytes: r.peak_bytes === null || r.peak_bytes === undefined ? null : Number(r.peak_bytes),
  steps: r.steps === null || r.steps === undefined ? null : typeof r.steps === "string" ? (JSON.parse(r.steps) as ReplayStep[]) : r.steps,
  targetMs: r.target_ms ?? null,
  target: r.target ?? null,
  round: r.round ?? null,
  attempt: r.attempt ?? null,
  lost: r.lost === true,
  toldAt: r.told_at ? iso(r.told_at) : null,
  startedAt: iso(r.started_at),
  endedAt: r.ended_at ? iso(r.ended_at) : null,
});

const FULL_SHA = /^[0-9a-f]{40}$/;

const inIds = `(SELECT value FROM json_array_elements_text(?::json) AS value)`;

/**
 * Journeys' replays (AFK-1867, P9 of AFK-1826's plan), and what the two
 * journey gates read of recordings.
 *
 * - **A replay** is a journey's test run from outside against the build a
 *   delivery carries, in that build's place, naming the version it ran
 *   against. `journeys-replayed` reads only these. The runner that starts
 *   and ends them is AFK-3636's.
 * - **Recorded** is a recording that ran to its end, the one a person's
 *   acceptance names. `journeys-accepted` reads every one of a journey's,
 *   since which counts depends on the version it judges.
 * - **A round's replay** (AFK-5510) ran against a chain's staging place
 *   rather than a copy: it names the staging `target`, its `round` and its
 *   `attempt`, and a failed one may be `lost`, the infrastructure's and not
 *   the journey's. `journeys-replayed` reads them through `roundRows` on a
 *   chain with a staging step, and `replaysAt` reads the rest.
 */
export function makeJourneyReplays(db: PgDb) {
  return {
    /** A replay begun: running until `endJourneyReplay`. */
    async startJourneyReplay(input: { journeyId: string; repoName: string; sha: string; place: string }): Promise<JourneyReplay> {
      if (!FULL_SHA.test(input.sha)) throw new Error(`a replay names the full commit it ran against, not ${JSON.stringify(input.sha)}`);
      const id = randomUUID();
      await db
        .prepare(`INSERT INTO journey_replays (id, journey_id, repo_name, sha, place, state) VALUES (?, ?, ?, ?, ?, 'running')`)
        .run(id, input.journeyId, input.repoName, input.sha, input.place);
      return toReplay((await db.prepare(`SELECT * FROM journey_replays WHERE id = ?`).get(id)) as Row);
    },

    /**
     * A running replay ended: passed, with its steps timed and the target
     * they are judged against where it has them (AFK-4637), or failed in a
     * named step (or lost, the infrastructure's, AFK-5510); with its pod's
     * peak where it said one. Whether it ended it.
     */
    async endJourneyReplay(
      id: string,
      end: ({ state: "passed"; steps?: ReplayStep[] | null; targetMs?: number | null } | { state: "failed"; failedStep: string | null; error: string; lost?: boolean }) & { peakBytes?: number | null },
    ): Promise<boolean> {
      const passed = end.state === "passed" ? end : null;
      const r = await db
        .prepare(
          `UPDATE journey_replays SET state = ?, failed_step = ?, error = ?, peak_bytes = ?, steps = ?::jsonb, target_ms = ?, lost = ?, ended_at = statement_timestamp() WHERE id = ? AND state = 'running'`,
        )
        .run(
          end.state,
          end.state === "failed" ? end.failedStep : null,
          end.state === "failed" ? end.error : null,
          end.peakBytes ?? null,
          passed?.steps ? JSON.stringify(passed.steps) : null,
          passed?.targetMs ?? null,
          end.state === "failed" && end.lost === true,
          id,
        );
      return r.changes > 0;
    },

    /** These journeys' replays, newest first, at most `limit` each, each journey's read through its index alone. */
    async replaysOf(journeyIds: string[], limit = 20): Promise<JourneyReplay[]> {
      if (journeyIds.length === 0) return [];
      const rows = (await db
        .prepare(
          `SELECT r.* FROM (SELECT value FROM json_array_elements_text(?::json) AS value) j
             CROSS JOIN LATERAL (SELECT * FROM journey_replays WHERE journey_id = j.value ORDER BY started_at DESC LIMIT ?) r
            ORDER BY r.started_at DESC`,
        )
        .all(JSON.stringify(journeyIds), limit)) as Row[];
      return rows.map(toReplay);
    },

    /**
     * Each journey's newest replay against a copy at one of these commits,
     * exactly: what `journeys-replayed` judges on a chain with no staging
     * step. With it, in the same statement, how many that pair has and the
     * error of the one before (AFK-6522), so a lost replay reads as running
     * once more or as lost twice.
     */
    async replaysAt(journeyIds: string[], shas: string[]): Promise<ReplayAt[]> {
      if (journeyIds.length === 0 || shas.length === 0) return [];
      const rows = (await db
        .prepare(
          `SELECT * FROM (
             SELECT *, count(*) OVER (PARTITION BY journey_id, sha) AS tries,
                    lead(error) OVER (PARTITION BY journey_id, sha ORDER BY started_at DESC, id) AS earlier_error,
                    row_number() OVER (PARTITION BY journey_id, sha ORDER BY started_at DESC, id) AS nth
               FROM journey_replays
              WHERE journey_id IN ${inIds} AND sha IN (SELECT value FROM json_array_elements_text(?::json) AS value) AND target IS NULL
           ) r WHERE nth = 1
            ORDER BY journey_id, sha`,
        )
        .all(JSON.stringify(journeyIds), JSON.stringify(shas))) as (Row & { tries: number | string; earlier_error: string | null })[];
      return rows.map((r) => ({ ...toReplay(r), tries: Number(r.tries), earlierError: r.earlier_error ?? null }));
    },

    /**
     * Every round's replay of these journeys on a staging target at one of
     * these commits (AFK-5510), in round, journey and attempt order: what a
     * round's judgement reads, and its runner asks from.
     */
    async roundRows(target: string, journeyIds: string[], shas: string[]): Promise<JourneyReplay[]> {
      if (journeyIds.length === 0 || shas.length === 0) return [];
      const rows = (await db
        .prepare(
          `SELECT * FROM journey_replays
            WHERE target = ? AND sha IN (SELECT value FROM json_array_elements_text(?::json) AS value) AND journey_id IN ${inIds}
            ORDER BY sha, round, journey_id, attempt`,
        )
        .all(target, JSON.stringify(shas), JSON.stringify(journeyIds))) as Row[];
      return rows.map(toReplay);
    },

    /** Stamp a held round's telling on the attempt that held it, or a slow replay's on the replay (AFK-6238), once: whether this call took the stamp. */
    async stampRoundTold(id: string, at: string): Promise<boolean> {
      const r = await db.prepare(`UPDATE journey_replays SET told_at = ? WHERE id = ? AND told_at IS NULL`).run(at, id);
      return r.changes > 0;
    },

    /** Claim the settling of a round's fix todo on the attempt that ended the round (AFK-7101): false where another caller has. */
    async claimRoundFix(id: string, at: string): Promise<boolean> {
      return (await db.prepare(`UPDATE journey_replays SET fix_settled_at = ? WHERE id = ? AND fix_settled_at IS NULL`).run(at, id)).changes > 0;
    },

    /** Take a round's fix claim back where it still reads `at`: the fix todo wasn't written, so the next tick settles it. */
    async unclaimRoundFix(id: string, at: string): Promise<number> {
      return (await db.prepare(`UPDATE journey_replays SET fix_settled_at = NULL WHERE id = ? AND fix_settled_at = ?`).run(id, at)).changes;
    },

    /**
     * A journey's last tell of its slow steps (AFK-6238): its newest passed
     * replay stamped told, or null where it has never told. Read through the
     * journey's index; a journey keeps a replay for each version replayed.
     */
    async lastSlowTell(journeyId: string): Promise<JourneyReplay | null> {
      const row = (await db
        .prepare(`SELECT * FROM journey_replays WHERE journey_id = ? AND state = 'passed' AND told_at IS NOT NULL ORDER BY told_at DESC LIMIT 1`)
        .get(journeyId)) as Row | undefined;
      return row ? toReplay(row) : null;
    },

    /** Take a replay's told stamp back where it still reads `at`: its words never reached a session (`lost-tells.ts`). How many rows it changed. */
    async unclaimRoundTold(id: string, at: string): Promise<number> {
      return (await db.prepare(`UPDATE journey_replays SET told_at = NULL WHERE id = ? AND told_at = ?`).run(id, at)).changes;
    },

    /** How many replays these journeys have and when the newest started or ended: moves whenever one does. */
    async replaysChanged(journeyIds: string[]): Promise<[number, string | null]> {
      if (journeyIds.length === 0) return [0, null];
      const row = (await db
        .prepare(`SELECT count(*) AS n, max(coalesce(ended_at, started_at)) AS at FROM journey_replays WHERE journey_id IN ${inIds}`)
        .get(JSON.stringify(journeyIds))) as { n: number | string; at: string | Date | null };
      return [Number(row.n), row.at ? iso(row.at) : null];
    },

    /**
     * Every recording of these journeys that ran to its end at a commit of
     * main, newest first: main's own, and a todo's whose Accept the landing
     * that carried it stamped (AFK-5509), read as made at the landed commit
     * and when it landed. A todo's recording no landing carried is no
     * recording of main.
     */
    async recordedJourneys(journeyIds: string[]): Promise<RecordedJourney[]> {
      if (journeyIds.length === 0) return [];
      const rows = (await db
        .prepare(
          `SELECT id, journey_id, coalesce(landed_sha, sha) AS sha, sha AS recorded_sha, coalesce(landed_at, ended_at) AS at FROM journey_recordings
            WHERE journey_id IN ${inIds} AND state = 'recorded' AND sha IS NOT NULL AND ended_at IS NOT NULL
              AND (todo_id IS NULL OR landed_sha IS NOT NULL)
            ORDER BY coalesce(landed_at, ended_at) DESC`,
        )
        .all(JSON.stringify(journeyIds))) as { id: string; journey_id: string; sha: string; recorded_sha: string; at: string | Date }[];
      return rows.map((r) => ({ journeyId: r.journey_id, recording: r.id, sha: r.sha, recordedSha: r.recorded_sha, endedAt: iso(r.at) }));
    },

    /**
     * Each of these journeys' newest recording of main that hasn't ended
     * `recorded` (AFK-5906): the one waiting or recording, where it has one,
     * since that is the newest; else its newest failed. A todo's recording
     * (AFK-5505) is its Do's, never main's. One statement whatever the
     * journeys' number.
     */
    async pendingRecordings(journeyIds: string[]): Promise<PendingRecording[]> {
      if (journeyIds.length === 0) return [];
      const rows = (await db
        .prepare(
          `SELECT DISTINCT ON (journey_id) id, journey_id, state, failed_step, ended_at, left(error, 4000) AS error FROM journey_recordings
            WHERE journey_id IN ${inIds} AND todo_id IS NULL AND state IN ('waiting', 'recording', 'failed')
            ORDER BY journey_id, state = 'failed', ended_at DESC NULLS LAST, changed_at DESC, id`,
        )
        .all(JSON.stringify(journeyIds))) as { id: string; journey_id: string; state: PendingRecording["state"]; failed_step: string | null; ended_at: string | Date | null; error: string | null }[];
      return rows.map((r) => ({ journeyId: r.journey_id, recording: r.id, state: r.state, failedStep: r.failed_step, endedAt: r.ended_at ? iso(r.ended_at) : null, error: r.state === "failed" ? r.error : null }));
    },

    /** Complete journeys that have never had a recording of any kind, by product. */
    async journeysNeverRecorded(): Promise<{ productId: string; ref: string }[]> {
      const rows = (await db
        .prepare(
          `SELECT j.product_id, j.ref FROM journeys j
            WHERE j.state = 'complete' AND NOT EXISTS (SELECT 1 FROM journey_recordings r WHERE r.journey_id = j.id)
            ORDER BY j.product_id, j.ref`,
        )
        .all()) as { product_id: string; ref: string }[];
      return rows.map((r) => ({ productId: r.product_id, ref: r.ref }));
    },
  };
}

export type JourneyReplays = ReturnType<typeof makeJourneyReplays>;
