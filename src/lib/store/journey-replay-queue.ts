import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";

/** One replay begun and not yet ended, with its journey's product: what the runner works through. */
export interface ReplayUnderWay {
  id: string;
  journeyId: string;
  productId: string;
  repoName: string;
  sha: string;
  place: string;
  /** A round's replay on a staging target (AFK-5510): the target, its round and its attempt; null for a replay against a copy. */
  target: string | null;
  round: number | null;
  attempt: number | null;
  startedAt: string;
}

/** One attempt of a round on a staging target, as its runner asks for it (AFK-5510). */
export interface RoundAttempt {
  journeyId: string;
  repoName: string;
  sha: string;
  place: string;
  target: string;
  round: number;
  attempt: number;
}

const iso = (v: string | Date) => (v instanceof Date ? v : new Date(v)).toISOString();

/**
 * The replays' queue (AFK-3636): a replay is written `running` when it is
 * asked for, so the gate reads it as under way at once, and the runner runs
 * every row at once, each pod waiting for room in its cell (AFK-8989). A server that
 * restarts finds its rows still running and runs them again. What a replay
 * ended with, and which count for a version, is `journey-replays.ts`'s.
 * Asking is one transaction (`claimJourneyReplays`), so two asks at once
 * never both find nothing under way.
 */
export function makeJourneyReplayQueue(db: PgDb) {
  return {
    /** Every replay begun and not yet ended, oldest first, with its journey's product. */
    async replaysUnderWay(productId?: string): Promise<ReplayUnderWay[]> {
      const rows = (await db
        .prepare(
          `SELECT r.id, r.journey_id, j.product_id, r.repo_name, r.sha, r.place, r.target, r.round, r.attempt, r.started_at
             FROM journey_replays r JOIN journeys j ON j.id = r.journey_id
            WHERE r.state = 'running' AND (?::text IS NULL OR j.product_id = ?)
            ORDER BY r.started_at, r.id`,
        )
        .all(productId ?? null, productId ?? null)) as {
        id: string;
        journey_id: string;
        product_id: string;
        repo_name: string;
        sha: string;
        place: string;
        target: string | null;
        round: number | null;
        attempt: number | null;
        started_at: string | Date;
      }[];
      return rows.map((r) => ({
        id: r.id,
        journeyId: r.journey_id,
        productId: r.product_id,
        repoName: r.repo_name,
        sha: r.sha,
        place: r.place,
        target: r.target ?? null,
        round: r.round ?? null,
        attempt: r.attempt ?? null,
        startedAt: iso(r.started_at),
      }));
    },

    /**
     * Ask for replays, as a claim (Verification standard 2.6): in one
     * transaction, nothing where any of the product's replays against a copy
     * is under way, so a moving tip is replayed one set at a time,
     * else a `running` row for each wanted journey and commit that has no
     * replay against a copy, running or ended, or whose only one was lost
     * and ended by `lostEndedBy` (AFK-6522): a lost replay runs once more,
     * never a third time. The rows written, in the order asked.
     */
    claimJourneyReplays: db.transaction(async (productId: string, wanted: { journeyId: string; repoName: string; sha: string; place: string }[], lostEndedBy: string | null = null): Promise<string[]> => {
      const busy = await db
        .prepare(`SELECT 1 FROM journey_replays r JOIN journeys j ON j.id = r.journey_id WHERE r.state = 'running' AND r.target IS NULL AND j.product_id = ? LIMIT 1`)
        .get(productId);
      if (busy) return [];
      const ids: string[] = [];
      for (const w of wanted) {
        if (!/^[0-9a-f]{40}$/.test(w.sha)) throw new Error(`a replay names the full commit it runs against, not ${JSON.stringify(w.sha)}`);
        const had = (await db
          .prepare(
            `SELECT count(*) AS n, bool_and(state = 'failed' AND lost AND ended_at <= ?::timestamptz) AS again
               FROM journey_replays WHERE journey_id = ? AND sha = ? AND target IS NULL`,
          )
          .get(lostEndedBy, w.journeyId, w.sha)) as { n: number | string; again: boolean | null };
        if (Number(had.n) > 0 && !(Number(had.n) === 1 && had.again === true)) continue;
        const id = randomUUID();
        await db
          .prepare(`INSERT INTO journey_replays (id, journey_id, repo_name, sha, place, state) VALUES (?, ?, ?, ?, ?, 'running')`)
          .run(id, w.journeyId, w.repoName, w.sha, w.place);
        ids.push(w.journeyId);
      }
      return ids;
    }),

    /**
     * Ask for one attempt of a round on a staging target (AFK-5510), as a
     * claim: in one transaction, nothing where another attempt on the same
     * staging place (`place`) is under way or that attempt is already
     * written, else its `running` row. Whether it was written. One attempt a
     * place at a time, never a capacity (AFK-8989): a failed attempt reads
     * the board's room waits by time window across the whole board, so
     * another attempt's sessions there would turn a real failure into lost.
     */
    claimRoundReplay: db.transaction(async (_productId: string, a: RoundAttempt): Promise<boolean> => {
      if (!/^[0-9a-f]{40}$/.test(a.sha)) throw new Error(`a replay names the full commit it runs against, not ${JSON.stringify(a.sha)}`);
      const busy = await db
        .prepare(`SELECT 1 FROM journey_replays WHERE state = 'running' AND target IS NOT NULL AND place = ? LIMIT 1`)
        .get(a.place);
      if (busy) return false;
      const had = await db
        .prepare(`SELECT 1 FROM journey_replays WHERE target = ? AND sha = ? AND journey_id = ? AND round = ? AND attempt = ? LIMIT 1`)
        .get(a.target, a.sha, a.journeyId, a.round, a.attempt);
      if (had) return false;
      await db
        .prepare(`INSERT INTO journey_replays (id, journey_id, repo_name, sha, place, state, target, round, attempt) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?)`)
        .run(randomUUID(), a.journeyId, a.repoName, a.sha, a.place, a.target, a.round, a.attempt);
      return true;
    }),

    /** Whether any replay of this journey has run, or is running, against this exact commit. */
    async replayedAt(journeyId: string, sha: string): Promise<boolean> {
      return !!(await db.prepare(`SELECT 1 FROM journey_replays WHERE journey_id = ? AND sha = ? LIMIT 1`).get(journeyId, sha));
    },
  };
}

export type JourneyReplayQueue = ReturnType<typeof makeJourneyReplayQueue>;
