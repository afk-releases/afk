import { siemQueue } from "./siem";
import { randomUUID } from "node:crypto";
import { prepareQuietly, type PgDb } from "./connection";
import type { CheckRun, CheckRunPlace, CheckRunWait, LandedRef, Landing } from "../domain/chrome-status";
import type { CheckReadingsRun, Reading, ReadingsKept } from "../domain/check-readings";
import type { CheckSelection } from "../domain/check-selection";
import type { CheckRunKind, CheckRunState } from "../domain/check-runs";
import type { LandingState } from "../domain/todos";
import type { LandingPick } from "../domain/sessions";

interface LandingRow {
  id: string;
  product_id: string;
  repo_name: string;
  session_id: string | null;
  ref: string;
  branch: string;
  head_sha: string;
  state: LandingState;
  step: string | null;
  landed_sha: string | null;
  moved_from?: string | null;
  verification_id: string | null;
  result: string | null;
  created_at: string;
  asked_at?: string | null;
  started_at: string | null;
  ended_at: string | null;
}

export interface CheckRunRow {
  id: string;
  product_id: string;
  repo_name: string;
  landing_id: string | null;
  name: string;
  kind: CheckRunKind;
  sha: string;
  state: CheckRunState;
  output: string | null;
  started_at: string;
  ended_at: string | null;
  reused_from?: string | null;
  shard?: number | null;
  shards?: number | null;
  waits_for?: CheckRunWait | null;
  waiting_since?: string | null;
  waited_for?: CheckRunWait | null;
  before_ms?: number | null;
  needs?: string | null;
  failed_files?: string | null;
  incident?: string | null;
  told_at?: string | null;
  selected_files?: number | null;
  all_files?: number | null;
  probe_of?: string | null;
  searched_at?: string | null;
}

function parse(json: string | null): Record<string, unknown> | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const toLanding = (r: LandingRow): Landing => ({
  id: r.id,
  productId: r.product_id,
  repoName: r.repo_name,
  sessionId: r.session_id,
  ref: r.ref,
  branch: r.branch,
  headSha: r.head_sha,
  state: r.state,
  step: r.step,
  landedSha: r.landed_sha,
  movedFrom: r.moved_from ?? null,
  verificationId: r.verification_id ?? null,
  result: parse(r.result),
  createdAt: r.created_at,
  askedAt: r.asked_at ?? r.created_at,
  startedAt: r.started_at,
  endedAt: r.ended_at,
});

/**
 * A write's `landed_sha` and `moved_from`, as one (AFK-11423): kept where it
 * names no `landedSha`, else the given `movedFrom` beside a sha and NULL
 * beside none, so a write that clears the commit clears both.
 */
function landedPair(r: LandingRow, patch: { landedSha?: string | null; movedFrom?: string }): [string | null, string | null] {
  if (patch.landedSha === undefined) return [r.landed_sha, r.moved_from ?? null];
  return [patch.landedSha, (patch.landedSha && patch.movedFrom) || null];
}

/** A release run's own fields (AFK-11878): a red run's failing files, the incident it was told to, and when its loss was told; a probe's red run and when a red run's search ended (AFK-11882). */
const releaseFieldsOf = (r: CheckRunRow): Pick<CheckRun, "failedFiles" | "incident" | "toldAt" | "probeOf" | "searchedAt"> => ({
  failedFiles: r.failed_files ? needsOf(r.failed_files) : null,
  incident: r.incident ?? null,
  toldAt: r.told_at ?? null,
  probeOf: r.probe_of ?? null,
  searchedAt: r.searched_at ?? null,
});

export const toCheckRun = (r: CheckRunRow): CheckRun => ({
  id: r.id,
  productId: r.product_id,
  repoName: r.repo_name,
  landingId: r.landing_id,
  name: r.name,
  trigger: r.kind,
  sha: r.sha,
  state: r.state,
  output: r.output,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  reusedFrom: r.reused_from ?? null,
  shard: r.shard && r.shards ? { index: r.shard, count: r.shards } : null,
  waitsFor: r.waits_for ?? null,
  waitingSince: r.waiting_since ?? null,
  waitedFor: r.waited_for ?? null,
  beforeMs: r.before_ms ?? null,
  needs: needsOf(r.needs ?? null),
  ...releaseFieldsOf(r),
  selection: selectionOfRow(r),
});

/** What a run said it ran (AFK-11880), as its row keeps it; null where it printed no selection line. */
const selectionOfRow = (r: CheckRunRow): CheckSelection | null => (r.all_files == null ? null : { selected: r.selected_files ?? null, of: r.all_files });

/** A run's needs as its row keeps them, a JSON array of names; none for a run recorded before they were (AFK-4951). */
function needsOf(json: string | null): string[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((n): n is string => typeof n === "string") : [];
  } catch {
    return [];
  }
}

const now = () => new Date().toISOString();

/**
 * The incident mark of the open todo a landing `l` is for, or null (AFK-4073):
 * a Do lands under its todo's ref, so the ref names the todo.
 */
const INCIDENT_MARK = `(SELECT MIN(t.incident_at) FROM todos t WHERE t.product_id = l.product_id AND t.ref = l.ref AND t.state = 'open' AND t.incident_at IS NOT NULL)`;

/**
 * The check a landing `l` fixes, or null (AFK-8433): the tech lead's fix for
 * a check red on main, named by `land`'s `fixes` and kept in its request.
 */
const FIXES = `(l.request::jsonb ->> 'fixes')`;

/**
 * A queued landing's mark in the queue, or null (AFK-8433): a red check's fix
 * before everything, `-infinity`, so every landing that check would fail
 * waits behind it; else its incident's mark (AFK-4073).
 */
const QUEUE_MARK = `CASE WHEN ${FIXES} IS NOT NULL THEN '-infinity'::timestamptz ELSE ${INCIDENT_MARK} END`;

/**
 * When a landing `l` was first asked, as its place in the queue reads it
 * (AFK-5118): the first ask of its run of asks on the branch, which a
 * re-ask after a conflict or a `held` end copies (`createLanding`), else its own
 * `(created_at, seq)`. NULL on a row that is its own first ask.
 */
const ASKED_AT = `COALESCE(l.asked_at, l.created_at)`;
const ASKED_SEQ = `COALESCE(l.asked_seq, l.seq)`;

/**
 * A repo's queue order, as the lander takes it (AFK-4073): what is running
 * first, then the queued fixes for a check red on main (AFK-8433), then the
 * queued landings of incidents by their marks, oldest first, then the rest as they were first asked, `(asked_at, asked_seq)`
 * (AFK-2416, AFK-5118), so a re-ask after a conflict takes the place of the
 * ask it follows; any landing that has ended after them all, as it was asked.
 */
const QUEUE_ORDER = `CASE l.state WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, CASE WHEN l.state = 'queued' THEN ${QUEUE_MARK} END NULLS LAST, ${ASKED_AT}, ${ASKED_SEQ}`;

/**
 * The lander's record (AFK-648, ADR 0059): every landing a session asked
 * for, and every run of a check, at a landing or on a schedule. Rows are the
 * record of what happened, not the queue: the queue is the lander's, in
 * memory. A landing afk restarted under runs again from its kept request
 * (AFK-1066, `takeOverLandings`); one with none is marked `interrupted`.
 * AFK-637's Repos card reads each repo's last landing and its checks here.
 */
/** When a landing's row says it last joined its repo's train (AFK-8733): `train.joined` on its result, or null on a row from before. */
export function joinedAt(result: Record<string, unknown> | null | undefined): string | null {
  const joined = (result?.train as { joined?: unknown } | undefined)?.joined;
  return typeof joined === "string" ? joined : null;
}

/**
 * Rows in the queue's order with `running`'s first (AFK-8733), by when each
 * last joined its train, oldest first; one with no stamp comes after those
 * with one, as the queue orders it, since it joined after each that wrote one.
 */
export function trainFirst<T extends { id: string; result: string | null }>(rows: readonly T[], running: ReadonlySet<string>): T[] {
  const on = rows
    .map((r, i) => ({ r, i, at: running.has(r.id) ? joinedAt(parse(r.result)) : null }))
    .filter(({ r }) => running.has(r.id))
    .sort((a, b) => (a.at && b.at ? a.at.localeCompare(b.at) || a.i - b.i : a.at ? -1 : b.at ? 1 : a.i - b.i))
    .map(({ r }) => r);
  return [...on, ...rows.filter((r) => !running.has(r.id))];
}

/** A check run a takeover interrupted (AFK-4042): its pod may still be in a cell. */
export interface InterruptedCheck {
  id: string;
  productId: string;
  landingId: string | null;
  startedAt: string;
}

/** A check run still running in a cell for a landing a takeover resumes (AFK-4042). */
export interface CellCheckInFlight {
  id: string;
  productId: string;
  landingId: string;
  name: string;
  startedAt: string;
  /** Which of its check's shards it runs as (AFK-4129), or null for a check run whole. */
  shard: number | null;
}

/**
 * A check run that ended in a cell before afk restarted, the newest of its
 * check and shard, for a landing a takeover resumes (AFK-5485): its rerun asks
 * the cell for its kept answer, which stands where the tree is the same.
 */
export interface CellCheckEnded extends CellCheckInFlight {
  state: "passed" | "failed" | "timed_out";
  /** The commit its pod checked, which its row names until a rerun keeps it. */
  sha: string;
  output: string | null;
}

export function makeLandings(db: PgDb) {
  const siem = siemQueue(db);
  // A running check's tail (AFK-2288): quiet, so it nudges no tab; it evicts
  // only what reads `check_run_tails`, never what reads `check_runs`.
  const keepTail = prepareQuietly(
    db,
    `INSERT INTO check_run_tails (check_run_id, output, at)
     SELECT id, ?, ? FROM check_runs WHERE id = ? AND state = 'running'
     ON CONFLICT (check_run_id) DO UPDATE SET output = excluded.output, at = excluded.at`,
  );
  const dropTail = prepareQuietly(db, "DELETE FROM check_run_tails WHERE check_run_id = ?");
  const dropEndedTails = prepareQuietly(db, "DELETE FROM check_run_tails WHERE check_run_id IN (SELECT id FROM check_runs WHERE state <> 'running')");
  // Each test file's time in a run (AFK-2361): quiet, since no page reads it.
  const keepFileTimes = prepareQuietly(
    db,
    `INSERT INTO test_file_times (check_run_id, files, tests, whole) VALUES (?, ?::jsonb, ?, ?)
     ON CONFLICT (check_run_id) DO UPDATE SET files = excluded.files, tests = excluded.tests, whole = excluded.whole, recorded_at = statement_timestamp()`,
  );
  const pruneFileTimes = prepareQuietly(db, "DELETE FROM test_file_times WHERE recorded_at < ?::timestamptz");
  return {
    async createLanding(input: {
      productId: string;
      repoName: string;
      sessionId: string | null;
      ref: string;
      branch: string;
      headSha: string;
      /** The Verify pass the gate let it through on (AFK-1746). */
      verificationId?: string | null;
      /** What the lander needs to run it again on a server that takes over (AFK-1066). */
      request?: Record<string, unknown> | null;
    }): Promise<Landing> {
      const id = randomUUID();
      // A re-ask after a conflict keeps its first ask's place (AFK-5118), and
      // so does one after a guardrail change ended `held` with no verdict by
      // its turn (AFK-4588): only where the branch's newest earlier row ended
      // one of those, so any other end in between starts the place afresh.
      await db.prepare(
        `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, created_at, request, verification_id, asked_at, asked_seq)
         SELECT @id, @product, @repo, @session, @ref, @branch, @head, 'queued', @at::timestamptz, @request, @verification, p.a, p.s
         FROM (SELECT 1) AS one
         LEFT JOIN LATERAL (
           SELECT COALESCE(x.asked_at, x.created_at) AS a, COALESCE(x.asked_seq, x.seq) AS s, x.state
           FROM landings x
           WHERE x.product_id = @product AND x.repo_name = @repo AND x.ref = @ref AND x.branch = @branch
           ORDER BY x.created_at DESC, x.seq DESC LIMIT 1
         ) p ON p.state IN ('conflict', 'held')`,
      ).run({
        id,
        product: input.productId,
        repo: input.repoName,
        session: input.sessionId,
        ref: input.ref,
        branch: input.branch,
        head: input.headSha,
        at: now(),
        request: input.request ? JSON.stringify(input.request) : null,
        verification: input.verificationId ?? null,
      });
      return toLanding((await db.prepare("SELECT * FROM landings WHERE id = ?").get(id)) as LandingRow);
    },

    async getLanding(id: string): Promise<Landing | null> {
      const r = (await db.prepare("SELECT * FROM landings WHERE id = ?").get(id)) as LandingRow | undefined;
      return r ? toLanding(r) : null;
    },

    /**
     * Mark a landing running, at a step, or ended with its result. A landing
     * that has ended keeps its state, step and landed commit (AFK-2273): a
     * run of it another server ended, still going here, writes nothing, and
     * hears false. Only its result is written after, as its restart's end is.
     * `movedFrom` is written with `landedSha` and only with it (AFK-11423):
     * a write naming `landedSha` without it, as each that clears it does,
     * leaves `moved_from` NULL.
     */
    async updateLanding(
      id: string,
      patch: { state?: LandingState; step?: string | null; landedSha?: string | null; movedFrom?: string; result?: Record<string, unknown> | null },
    ): Promise<boolean> {
      const r = (await db.prepare("SELECT * FROM landings WHERE id = ?").get(id)) as LandingRow | undefined;
      if (!r) return false;
      const resultOnly = patch.state === undefined && patch.step === undefined && patch.landedSha === undefined;
      if (r.ended_at !== null && !resultOnly) return false;
      const state = patch.state ?? r.state;
      // An open pull request (AFK-10411) is still in flight: its row ends at the merge or a wake.
      const ended = state !== "queued" && state !== "running" && state !== "in_review";
      const res = await db.prepare(
        `UPDATE landings SET state = ?, step = ?, landed_sha = ?, moved_from = ?, result = ?,
           started_at = COALESCE(started_at, ?), ended_at = ?
         WHERE id = ? AND (ended_at IS NULL OR ?)`,
      ).run(
        state,
        patch.step !== undefined ? patch.step : ended ? null : r.step,
        ...landedPair(r, patch),
        patch.result !== undefined ? (patch.result ? JSON.stringify(patch.result) : null) : r.result,
        state === "queued" ? null : now(),
        ended ? (r.ended_at ?? now()) : null,
        id,
        resultOnly,
      );
      if (res.changes === 0) return false;
      // A landing's outcome, once, as it ends (AFK-1061).
      if (ended && r.ended_at === null) {
        const l = toLanding((await db.prepare("SELECT * FROM landings WHERE id = ?").get(id)) as LandingRow);
        await siem({ stream: "landing", sessionId: l.sessionId, productId: l.productId, record: { ...l } });
      }
      return true;
    },

    /**
     * The Roadmap's schedule's read of landing now (AFK-2471), in one
     * statement: every landing a session made still in flight, queued or
     * running, in each repo's queue order, and each that landed on an open
     * todo since its Do started, which lands nothing more.
     */
    async landingsNow(): Promise<LandingNow[]> {
      const rows = (await db
        .prepare(
          `SELECT l.product_id AS "productId", l.repo_name AS repo, l.ref, l.state, l.started_at AS "startedAt",
             (l.landed_sha IS NOT NULL) AS pushed
           FROM landings l
           WHERE l.session_id IS NOT NULL AND (l.state IN ('queued', 'running') OR (l.state = 'landed' AND EXISTS (
             SELECT 1 FROM todos t
             WHERE t.ref = l.ref AND t.product_id = l.product_id AND t.state = 'open'
               AND t.on_activity_at IS NOT NULL AND l.ended_at >= t.on_activity_at)))
           ORDER BY ${QUEUE_ORDER}`,
        )
        .all()) as { productId: string; repo: string; ref: string; state: string; startedAt: unknown; pushed: boolean }[];
      return rows.map((r) => ({
        productId: r.productId,
        repo: r.repo,
        ref: r.ref,
        state: r.state === "landed" ? "landed" : r.state === "running" ? "running" : "queued",
        startedAt: r.startedAt === null ? null : new Date(r.startedAt as string).toISOString(),
        pushed: !!r.pushed,
      }));
    },

    /**
     * Since when each recorded wait for an install or a delivery has run
     * (AFK-3145), by todo id, in one statement: from the landing that landed
     * the commit it waits on (in the waiting todo's product and the wait's
     * repo, for a delivery; anywhere, for an install of the board), else
     * from when its Do wrote the wait. Null where neither is known.
     */
    async waitedSince(waits: readonly { todoId: string; productId: string; repo: string | null; commit: string }[]): Promise<Map<string, string | null>> {
      if (waits.length === 0) return new Map();
      const rows = (await db
        .prepare(
          `SELECT w.id AS "todoId", coalesce(
             (SELECT min(l.ended_at) FROM landings l
              WHERE l.state = 'landed' AND l.landed_sha LIKE w.commit || '%'
                AND (w.repo IS NULL OR (l.product_id = w.product AND l.repo_name = w.repo))),
             t.wait_set_at) AS since
           FROM json_to_recordset(@waits::json) AS w(id text, product text, repo text, commit text)
           JOIN todos t ON t.id = w.id`,
        )
        .all({ waits: JSON.stringify(waits.map((w) => ({ id: w.todoId, product: w.productId, repo: w.repo, commit: w.commit.toLowerCase() }))) })) as {
        todoId: string;
        since: unknown;
      }[];
      return new Map(rows.map((r) => [r.todoId, r.since === null ? null : new Date(r.since as string).toISOString()]));
    },

    /** The landing of this branch still in flight, if there is one. */
    async activeLanding(productId: string, repoName: string, ref: string, branch: string): Promise<Landing | null> {
      const r = (await db
        .prepare(
          `SELECT * FROM landings
           WHERE product_id = ? AND repo_name = ? AND ref = ? AND branch = ? AND state IN ('queued', 'running')
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(productId, repoName, ref, branch)) as LandingRow | undefined;
      return r ? toLanding(r) : null;
    },

    /**
     * Every landing running now, short of its push (AFK-2287): what holds a
     * slot of the local cell beside its live Dos and Verifies. A landing
     * stamped with its landed commit has pushed, and gives its slot back.
     */
    async runningLandings(): Promise<Landing[]> {
      const rows = (await db
        .prepare(`SELECT * FROM landings WHERE state = 'running' AND landed_sha IS NULL ORDER BY started_at`)
        .all()) as LandingRow[];
      return rows.map(toLanding);
    },

    /** What the lander needs to run a landing again (AFK-1066): its kept request, or null. */
    async landingRequest(id: string): Promise<Record<string, unknown> | null> {
      const r = (await db.prepare("SELECT request FROM landings WHERE id = ?").get(id)) as { request: string | null } | undefined;
      return r?.request ? parse(r.request) : null;
    },

    /** Every landing whose pull request is open on GitHub (AFK-10411), oldest first: what the pull-request watch reads each minute. */
    async landingsInReview(): Promise<Landing[]> {
      const rows = (await db.prepare(`SELECT * FROM landings WHERE state = 'in_review' ORDER BY created_at`).all()) as LandingRow[];
      return rows.map(toLanding);
    },

    /**
     * The ended landings of a repo that carry a pull request afk hasn't
     * marked closed (AFK-10412), newest first: those whose todo may have
     * closed without a later `land`, whose pull request afk then closes.
     * The watch reads it each minute for each repo in the mode, so it is
     * bounded at 200 rows, as `earlierPullOf` reads a branch's: a row leaves
     * it once marked closed, and the watch marks every row of a pull request
     * with its newest, so only the rows of open todos' pull requests stay,
     * and 200 holds every one while a repo has fewer than 200 such rows.
     */
    async endedPullLandings(productId: string, repoName: string): Promise<Landing[]> {
      const rows = (await db
        .prepare(
          `SELECT * FROM landings
           WHERE product_id = ? AND repo_name = ? AND ended_at IS NOT NULL AND state NOT IN ('landed', 'merged')
             -- Read as jsonb, since a write through jsonb_set leaves Postgres's own spacing in the text; the LIKE only spares the cast where no pull request is named.
             AND result LIKE '%"pullRequest"%' AND jsonb_typeof(result::jsonb -> 'pullRequest') = 'object'
             AND result::jsonb #> '{pullRequest,closed}' IS NULL
           ORDER BY created_at DESC LIMIT 200`,
        )
        .all(productId, repoName)) as LandingRow[];
      return rows.map(toLanding);
    },

    /** The newest landing of this branch, whatever its state: one landed whose restart is still under way is joined by `land` (AFK-2280). */
    async newestLandingOf(productId: string, repoName: string, ref: string, branch: string): Promise<Landing | null> {
      const r = (await db
        .prepare(`SELECT * FROM landings WHERE product_id = ? AND repo_name = ? AND ref = ? AND branch = ? ORDER BY created_at DESC LIMIT 1`)
        .get(productId, repoName, ref, branch)) as LandingRow | undefined;
      return r ? toLanding(r) : null;
    },

    /**
     * How many of its repo's landings are still ahead of this queued one (AFK-2292): running short of their push, or queued before it.
     * Before it in the queue's own order (`QUEUE_ORDER`): a red check's fix (AFK-8433), an incident's by its mark (AFK-4073), then by first ask, `(asked_at, asked_seq)`, so a re-ask after a conflict counts from its old place (AFK-5118) and two asked in one millisecond still count each other (AFK-2416).
     */
    async landingsAhead(landing: Pick<Landing, "id" | "productId" | "repoName">): Promise<number> {
      const r = (await db
        .prepare(
          `WITH me AS (SELECT l.id, ${ASKED_AT} AS at, ${ASKED_SEQ} AS seq, COALESCE(${QUEUE_MARK}, 'infinity'::timestamptz) AS mark FROM landings l WHERE l.id = ?)
           SELECT COUNT(*) AS n FROM landings l, me
           WHERE l.product_id = ? AND l.repo_name = ? AND l.id <> me.id
             AND ((l.state = 'running' AND l.landed_sha IS NULL)
               OR (l.state = 'queued' AND (COALESCE(${QUEUE_MARK}, 'infinity'::timestamptz), ${ASKED_AT}, ${ASKED_SEQ}) < (me.mark, me.at, me.seq)))`,
        )
        .get(landing.id, landing.productId, landing.repoName)) as { n: number | string };
      return Number(r.n);
    },

    /**
     * How fast a repo's queue moves (AFK-13097): the mean time between one of
     * its landings ending and the next, over those that ended since `since`,
     * counting a gap only where the next was already queued when the one
     * before it ended, so an idle hour between them is left out. Every end
     * counts, a conflict or a failed check as much as a push, since each takes
     * one landing off the count ahead. Null where the repo had no such gap.
     */
    async landingPaceMs(productId: string, repoName: string, since: string): Promise<number | null> {
      const r = (await db
        .prepare(
          `WITH ends AS (
             SELECT l.created_at, l.ended_at, lag(l.ended_at) OVER (ORDER BY l.ended_at, l.seq) AS before
             FROM landings l
             WHERE l.product_id = ? AND l.repo_name = ? AND l.created_at >= ?::timestamptz AND l.ended_at IS NOT NULL
           )
           SELECT avg(EXTRACT(EPOCH FROM ended_at - before) * 1000) AS ms FROM ends WHERE before IS NOT NULL AND created_at < before`,
        )
        .get(productId, repoName, since)) as { ms: number | string | null } | undefined;
      return r?.ms === null || r?.ms === undefined ? null : Number(r.ms);
    },

    /**
     * A repo's landings in flight, in the queue's own order (`QUEUE_ORDER`):
     * running first, then the queued, a red check's fix (AFK-8433), an incident's by its mark (AFK-4073),
     * the rest by first ask (AFK-5118). What a turn takes the next landing
     * by, and what an early try reads each waiting landing's start from.
     */
    async repoQueue(productId: string, repoName: string): Promise<Pick<Landing, "id" | "state" | "startedAt" | "landedSha">[]> {
      const rows = (await db
        .prepare(
          `SELECT l.id, l.state, l.started_at, l.landed_sha FROM landings l
           WHERE l.product_id = ? AND l.repo_name = ? AND l.state IN ('queued', 'running')
           ORDER BY ${QUEUE_ORDER}`,
        )
        .all(productId, repoName)) as Pick<LandingRow, "id" | "state" | "started_at" | "landed_sha">[];
      return rows.map((r) => ({ id: r.id, state: r.state, startedAt: r.started_at, landedSha: r.landed_sha }));
    },

    /**
     * The incident marks of these landings' todos (AFK-4073), by landing id:
     * only those whose todo is open and marked, so the lander takes them first.
     */
    async incidentMarks(ids: readonly string[]): Promise<Map<string, string>> {
      if (ids.length === 0) return new Map();
      const rows = (await db
        .prepare(
          `SELECT l.id, ${INCIDENT_MARK} AS mark FROM landings l
           WHERE l.id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
        )
        .all(JSON.stringify(ids))) as { id: string; mark: unknown }[];
      return new Map(rows.flatMap((r) => (r.mark === null ? [] : [[r.id, new Date(r.mark as string).toISOString()] as [string, string]])));
    },

    /**
     * Whether a check is red on a repo's landings (AFK-8433): of its runs at a
     * landing that ended `passed` or `failed`, the newest landing's has a
     * failed one (any shard). A run stopped, skipped, interrupted, timed out
     * or in error says nothing of main, so it counts neither way. Null where
     * the check has never passed or failed at a landing.
     */
    async checkRedOnLandings(productId: string, repoName: string, name: string): Promise<boolean | null> {
      const r = (await db
        .prepare(
          `WITH last AS (
             SELECT landing_id FROM check_runs
             WHERE product_id = ? AND repo_name = ? AND name = ? AND kind = 'land' AND state IN ('passed', 'failed') AND landing_id IS NOT NULL
             ORDER BY started_at DESC LIMIT 1
           )
           SELECT bool_or(c.state = 'failed') AS red FROM check_runs c, last
           WHERE c.landing_id = last.landing_id AND c.name = ? AND c.state IN ('passed', 'failed')`,
        )
        .get(productId, repoName, name, name)) as { red: boolean | null } | undefined;
      return r?.red ?? null;
    },

    /**
     * Add a Do's reply on its pull request to a landing's `result.replies`
     * (AFK-10414), in one statement, so a write of the row's result read
     * before it can't drop a reply made after that read. Taken on an ended
     * row too, as any write of the result alone is.
     */
    async addLandingReply(id: string, reply: Record<string, unknown>): Promise<boolean> {
      const res = await db
        .prepare(
          `UPDATE landings SET result = jsonb_set(COALESCE(result::jsonb, '{}'::jsonb), '{replies}',
             COALESCE(result::jsonb -> 'replies', '[]'::jsonb) || jsonb_build_array(?::jsonb))::text
           WHERE id = ?`,
        )
        .run(JSON.stringify(reply), id);
      return res.changes > 0;
    },

    /**
     * Keep what the watch read of a pull request on GitHub on a landing's
     * record (AFK-10415), `result.pullRequest.seen`, in one statement, so a
     * reply added after the watch read the row isn't dropped. Only while the
     * row is in review, since an ended row stays as it ended (AFK-2273).
     */
    async setLandingPullSeen(id: string, seen: Record<string, unknown>): Promise<boolean> {
      const res = await db
        .prepare(
          `UPDATE landings SET result = jsonb_set(result::jsonb, '{pullRequest,seen}', ?::jsonb)::text
           WHERE id = ? AND state = 'in_review' AND result::jsonb -> 'pullRequest' IS NOT NULL`,
        )
        .run(JSON.stringify(seen), id);
      return res.changes > 0;
    },

    /**
     * A branch's landings on one repo, newest first (AFK-10415): the rows of
     * its pull request, which its page draws as one landing. Only the
     * columns a landing's read takes, never `request` and its diffs; and
     * what the watch read on GitHub (`result.pullRequest.seen`) only on the
     * newest row recording each pull request, the one the page draws it
     * from, since each older row of it carries an older copy.
     */
    async branchLandings(productId: string, repoName: string, ref: string, branch: string, limit = 50): Promise<Landing[]> {
      const rows = (await db
        .prepare(
          `WITH a AS (
             SELECT id, product_id, repo_name, session_id, ref, branch, head_sha, state, step, landed_sha, verification_id, result, created_at, asked_at, started_at, ended_at,
               -- Read as jsonb, since a write through jsonb_set leaves Postgres's own spacing in the text; the LIKE only spares the cast where no pull request is named.
               CASE WHEN result LIKE '%"pullRequest"%' AND jsonb_typeof(result::jsonb -> 'pullRequest') = 'object' THEN result::jsonb #>> '{pullRequest,number}' END AS pull
             FROM landings WHERE product_id = ? AND repo_name = ? AND ref = ? AND branch = ?
             ORDER BY created_at DESC, id LIMIT ?
           ), b AS (
             SELECT a.*, row_number() OVER (PARTITION BY pull ORDER BY created_at DESC, id) AS k FROM a
           )
           SELECT id, product_id, repo_name, session_id, ref, branch, head_sha, state, step, landed_sha, verification_id, created_at, asked_at, started_at, ended_at,
             CASE WHEN pull IS NOT NULL AND k > 1 THEN (result::jsonb #- '{pullRequest,seen}')::text ELSE result END AS result
           FROM b ORDER BY created_at DESC, id`,
        )
        .all(productId, repoName, ref, branch, limit)) as LandingRow[];
      return rows.map(toLanding);
    },

    /** A repo's landings, newest first. */
    async listLandings(productId: string, repoName: string, limit = 20): Promise<Landing[]> {
      const rows = (await db
        .prepare(`SELECT * FROM landings WHERE product_id = ? AND repo_name = ? ORDER BY created_at DESC LIMIT ?`)
        .all(productId, repoName, limit)) as LandingRow[];
      return rows.map(toLanding);
    },

    /**
     * When a namespace's newest landing in a repo that left main carrying its
     * work (landed, or main already had it) ended, or null: what clears a
     * refused push from it at a Do's close (AFK-1557).
     */
    async lastLandedOf(productId: string, repoName: string, ref: string): Promise<string | null> {
      const r = (await db
        .prepare(
          `SELECT ended_at FROM landings
           WHERE product_id = ? AND repo_name = ? AND ref = ? AND state IN ('landed', 'nothing') AND ended_at IS NOT NULL
           ORDER BY ended_at DESC LIMIT 1`,
        )
        .get(productId, repoName, ref)) as { ended_at: string } | undefined;
      return r?.ended_at ?? null;
    },

    /**
     * The landings of a repo that landed at any of these commits (AFK-1749):
     * what the `verified` gate reads a range's commits' Verify passes by.
     */
    async landingsLandedAt(productId: string, repoName: string, shas: string[]): Promise<Landing[]> {
      if (shas.length === 0) return [];
      const rows = (await db
        .prepare(
          `SELECT * FROM landings
           WHERE product_id = ? AND repo_name = ? AND state = 'landed'
             AND landed_sha IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
        )
        .all(productId, repoName, JSON.stringify(shas))) as LandingRow[];
      return rows.map(toLanding);
    },

    /** A product's landings that landed in a window, every repo, oldest first: a month's changes for the record's export (AFK-3776). */
    async landingsLandedIn(productId: string, since: string, until: string): Promise<Landing[]> {
      const rows = (await db
        .prepare(`SELECT * FROM landings WHERE product_id = ? AND state = 'landed' AND ended_at >= ? AND ended_at < ? ORDER BY ended_at, id`)
        .all(productId, since, until)) as LandingRow[];
      return rows.map(toLanding);
    },

    /**
     * What Releases by version reads of a product's landings that landed in a
     * window (AFK-6186): each one's ref, repo, landed commit and end, oldest
     * first, and nothing else of it.
     */
    async landedRefsIn(productId: string, since: string, until: string): Promise<LandedRef[]> {
      const rows = (await db
        .prepare(`SELECT ref, repo_name, landed_sha, ended_at FROM landings WHERE product_id = ? AND state = 'landed' AND ended_at >= ? AND ended_at < ? ORDER BY ended_at, id`)
        .all(productId, since, until)) as Pick<LandingRow, "ref" | "repo_name" | "landed_sha" | "ended_at">[];
      return rows.map((r) => ({ ref: r.ref, repoName: r.repo_name, landedSha: r.landed_sha, endedAt: r.ended_at }));
    },

    /** A product's landings that landed, as one string: it moves when one more lands, and with nothing else (AFK-6186). */
    async landedStamp(productId: string): Promise<string> {
      const r = (await db
        .prepare(`SELECT count(*)::text || ':' || coalesce(max(ended_at)::text, '') AS stamp FROM landings WHERE product_id = ? AND state = 'landed'`)
        .get(productId)) as { stamp: string };
      return r.stamp;
    },

    /** Every check these landings ran, oldest first, in one statement: the record's export (AFK-3776). */
    async checkRunsOfLandingIds(landingIds: string[]): Promise<CheckRun[]> {
      if (landingIds.length === 0) return [];
      const rows = (await db
        .prepare(`SELECT * FROM check_runs WHERE landing_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) ORDER BY started_at, id`)
        .all(JSON.stringify(landingIds))) as CheckRunRow[];
      return rows.map(toCheckRun);
    },

    /**
     * A namespace's landings in every state and repo, newest asked first, at
     * most `limit`: the Work section of a todo's page (AFK-4952).
     */
    async landingsOfRef(productId: string, ref: string, limit = 50): Promise<Landing[]> {
      const rows = (await db
        .prepare(`SELECT * FROM landings WHERE product_id = ? AND ref = ? ORDER BY created_at DESC, id LIMIT ?`)
        .all(productId, ref, limit)) as LandingRow[];
      return rows.map(toLanding);
    },

    /**
     * A namespace's landings in every state and repo, newest first, with only
     * what a row of Activity's picker says (AFK-10697): every one in one
     * statement, however many there are. Two asked in one moment keep the
     * order they were made in, newest first, by `seq`.
     */
    async landingPicksOfRef(productId: string, ref: string): Promise<LandingPick[]> {
      const rows = (await db
        .prepare(`SELECT id, repo_name, state, landed_sha, created_at, ended_at FROM landings WHERE product_id = ? AND ref = ? ORDER BY created_at DESC, seq DESC`)
        .all(productId, ref)) as Pick<LandingRow, "id" | "repo_name" | "state" | "landed_sha" | "created_at" | "ended_at">[];
      return rows.map((r) => ({ id: r.id, repoName: r.repo_name, state: r.state, landedSha: r.landed_sha, createdAt: r.created_at, endedAt: r.ended_at }));
    },

    /** A namespace's landings that landed, in every repo, newest first: a todo's journey (AFK-1663). */
    async landedOfRef(productId: string, ref: string): Promise<Landing[]> {
      const rows = (await db
        .prepare(
          `SELECT * FROM landings
           WHERE product_id = ? AND ref = ? AND state = 'landed' AND landed_sha IS NOT NULL
           ORDER BY ended_at DESC NULLS LAST`,
        )
        .all(productId, ref)) as LandingRow[];
      return rows.map(toLanding);
    },

    /**
     * The landed commits of every todo marked incident, open or closed, newest
     * landed first (AFK-8011): what gets a build past the ops manager's
     * release hold until a delivery to the release target carries it. The
     * marked todos come from the incident marks' partial index, and each
     * one's landings from `idx_landings_branch` by product and ref, skipping
     * its repo column (Postgres 18's skip scan), so the read grows with the
     * incidents' own landings. On a board under a few thousand landings a
     * scan of the product's is cheaper, and the planner takes that.
     */
    async landedIncidents(productId: string): Promise<{ ref: string; repoName: string; landedSha: string }[]> {
      const rows = (await db
        .prepare(
          `SELECT l.ref, l.repo_name, l.landed_sha FROM landings l
             JOIN todos t ON t.product_id = l.product_id AND t.ref = l.ref
            WHERE t.incident_at IS NOT NULL AND t.product_id = ? AND l.state = 'landed' AND l.landed_sha IS NOT NULL
            ORDER BY l.ended_at DESC NULLS LAST, l.id`,
        )
        .all(productId)) as { ref: string; repo_name: string; landed_sha: string }[];
      return rows.map((r) => ({ ref: r.ref, repoName: r.repo_name, landedSha: r.landed_sha }));
    },

    /**
     * Whether `ref`'s own landing landed `sha` on this repo (AFK-2356): what
     * a delivery wait is stamped `own` by, so a card waiting on its own
     * change's delivery sits in Proving. The exact sha, never a descendant.
     */
    async landedByRef(productId: string, repoName: string, ref: string, sha: string): Promise<boolean> {
      const r = await db
        .prepare(
          `SELECT 1 FROM landings
           WHERE product_id = ? AND repo_name = ? AND landed_sha = ? AND ref = ? AND state = 'landed' LIMIT 1`,
        )
        .get(productId, repoName, sha, ref);
      return r !== undefined;
    },

    /**
     * Each product's repos' newest landing that finished, whatever its
     * outcome: Overview's Worth a look (AFK-979), one statement however many
     * products and repos there are (AFK-981).
     */
    async latestSettledLandings(): Promise<Landing[]> {
      const rows = (await db
        .prepare(
          `SELECT * FROM (SELECT l.*, ROW_NUMBER() OVER (PARTITION BY product_id, repo_name ORDER BY created_at DESC) AS newest
             FROM landings l WHERE state NOT IN ('queued', 'running', 'nothing')) x WHERE newest = 1`,
        )
        .all()) as LandingRow[];
      return rows.map(toLanding);
    },

    /** When each of these products' newest landing landed, on any repo: what a local integration environment last received (AFK-1953). One statement for the set. */
    async lastLandedAtOf(productIds: string[]): Promise<Map<string, string>> {
      if (productIds.length === 0) return new Map();
      const rows = (await db
        .prepare(
          `SELECT product_id, MAX(ended_at) AS at FROM landings
            WHERE state = 'landed' AND product_id IN (SELECT json_array_elements_text(?::json)) GROUP BY product_id`,
        )
        .all(JSON.stringify(productIds))) as { product_id: string; at: string | null }[];
      return new Map(rows.flatMap((r) => (r.at ? [[r.product_id, r.at] as [string, string]] : [])));
    },

    /**
     * Whether a todo's work has landed since `since` (AFK-4932): a landing of
     * its ref on its product that landed, asked by `rest_until`, which stamps
     * a rest after one `proving`. `since` is when its card last went on
     * Activity, so a landing of an earlier pass on it does not count. It reads
     * when the landing ended, not when it was asked for, so one queued before
     * the card went back on Activity and landed after counts (AFK-5280).
     */
    async todoLandedSince(productId: string, ref: string, since: string): Promise<boolean> {
      const row = await db
        .prepare(`SELECT 1 AS landed FROM landings WHERE product_id = ? AND ref = ? AND state = 'landed' AND ended_at >= ?::timestamptz LIMIT 1`)
        .get(productId, ref, since);
      return row !== undefined;
    },

    /** Every product's landings that landed at or after `since`, oldest first, the store's own included: the Delivery lead's read of what reached main. Overview counts line speed's `landedIn` instead (AFK-2374). */
    async landingsLandedSince(since: string): Promise<Landing[]> {
      const rows = (await db
        .prepare(`SELECT * FROM landings WHERE state = 'landed' AND ended_at >= ? ORDER BY ended_at`)
        .all(since)) as LandingRow[];
      return rows.map(toLanding);
    },

    /**
     * On taking over as the server that lands (AFK-1066): each landing in
     * flight that kept its request goes back in the queue, oldest first, to
     * run again from the start; one without (made before requests were
     * kept) is marked interrupted. A check that was running is interrupted,
     * since its run died with the server that ran it, but for those in
     * `adopt` (AFK-4042): a resumed landing's runs still running in a cell,
     * which its rerun joins. `checks` are the runs it interrupted, whose
     * pods a cell may still hold.
     *
     * Those that were running go back first, in the order they last joined
     * their repo's train (AFK-8733), as each attempt's `train.joined` stamps
     * it, ahead of every queued one whatever its first ask or mark, since no
     * queued landing passes one already on a train; `train` lists them so,
     * for the lander's turns to keep. Their rerun is then checked on the
     * base the train gave it, so its pods' trees match and it joins them.
     *
     * `mine` are the landings this server has queued already (AFK-2013):
     * they, and their checks, are left as they are, since this server is
     * running them.
     */
    async takeOverLandings(
      mine: readonly string[] = [],
      adopt: readonly string[] = [],
    ): Promise<{ resumed: { landing: Landing; request: Record<string, unknown> }[]; train: string[]; interrupted: number; checks: InterruptedCheck[] }> {
      const at = now();
      const notMine = mine.length > 0 ? ` AND id NOT IN (${mine.map(() => "?").join(", ")})` : "";
      const notMyChecks = mine.length > 0 ? ` AND (landing_id IS NULL OR landing_id NOT IN (${mine.map(() => "?").join(", ")}))` : "";
      const res = await db
        .prepare(
          `UPDATE landings SET state = 'interrupted', step = NULL, ended_at = ?
           WHERE state IN ('queued', 'running') AND request IS NULL${notMine}`,
        )
        .run(at, ...mine);
      const kept = adopt.length > 0 ? ` AND id NOT IN (${adopt.map(() => "?").join(", ")})` : "";
      const checks = (await db
        .prepare(`UPDATE check_runs SET state = 'interrupted', ended_at = ? WHERE state = 'running'${notMyChecks}${kept} RETURNING id, product_id, landing_id, started_at`)
        .all(at, ...mine, ...adopt)) as { id: string; product_id: string; landing_id: string | null; started_at: string }[];
      // What those ran with goes with them: a tail is kept only while its run runs (AFK-2288).
      await dropEndedTails.run();
      const wasRunning = (await db
        .prepare(`UPDATE landings SET state = 'queued', step = NULL, started_at = NULL WHERE state = 'running'${notMine} RETURNING id`)
        .all(...mine)) as { id: string }[];
      const queued = (await db
        .prepare(`SELECT * FROM landings l WHERE state = 'queued'${notMine} ORDER BY ${QUEUE_ORDER}`)
        .all(...mine)) as (LandingRow & { request: string | null })[];
      const rows = trainFirst(queued, new Set(wasRunning.map((r) => r.id)));
      return {
        train: rows.filter((r) => wasRunning.some((w) => w.id === r.id)).map((r) => r.id),
        resumed: rows.flatMap((r) => {
          const request = parse(r.request);
          return request ? [{ landing: toLanding(r), request }] : [];
        }),
        interrupted: res.changes,
        checks: checks.map((c) => ({ id: c.id, productId: c.product_id, landingId: c.landing_id, startedAt: c.started_at })),
      };
    },

    /**
     * The check runs still running in a cell for a landing a takeover would
     * resume (AFK-4042): one queued or running with its request kept, and
     * not `mine`. Read before the takeover, which leaves those it is handed
     * running for the rerun to join.
     */
    async cellChecksInFlight(mine: readonly string[] = []): Promise<CellCheckInFlight[]> {
      const notMine = mine.length > 0 ? ` AND l.id NOT IN (${mine.map(() => "?").join(", ")})` : "";
      const rows = (await db
        .prepare(
          `SELECT c.id, c.product_id, c.landing_id, c.name, c.started_at, c.shard FROM check_runs c JOIN landings l ON l.id = c.landing_id
           WHERE c.state = 'running' AND c.place = 'cell' AND l.state IN ('queued', 'running') AND l.request IS NOT NULL${notMine}`,
        )
        .all(...mine)) as { id: string; product_id: string; landing_id: string; name: string; started_at: string; shard: number | null }[];
      return rows.map((r) => ({ id: r.id, productId: r.product_id, landingId: r.landing_id, name: r.name, startedAt: r.started_at, shard: r.shard ?? null }));
    },

    /**
     * The check runs that ended in a cell for a landing a takeover would
     * resume (AFK-5485): of each check and shard, the newest run, where it
     * passed, failed or timed out, and made a pod, so not one reused by key
     * or kept from an earlier candidate (`reused_from`). Read before the
     * takeover, beside `cellChecksInFlight`.
     */
    async cellChecksEnded(mine: readonly string[] = []): Promise<CellCheckEnded[]> {
      const notMine = mine.length > 0 ? ` AND l.id NOT IN (${mine.map(() => "?").join(", ")})` : "";
      const rows = (await db
        .prepare(
          `SELECT * FROM (
             SELECT DISTINCT ON (c.landing_id, c.name, COALESCE(c.shard, 0)) c.id, c.product_id, c.landing_id, c.name, c.started_at, c.shard, c.state, c.sha, c.output, c.place, c.reused_from
             FROM check_runs c JOIN landings l ON l.id = c.landing_id
             WHERE l.state IN ('queued', 'running') AND l.request IS NOT NULL${notMine}
             ORDER BY c.landing_id, c.name, COALESCE(c.shard, 0), c.started_at DESC, c.id DESC
           ) newest
           WHERE state IN ('passed', 'failed', 'timed_out') AND place = 'cell' AND reused_from IS NULL`,
        )
        .all(...mine)) as { id: string; product_id: string; landing_id: string; name: string; started_at: string; shard: number | null; state: CellCheckEnded["state"]; sha: string; output: string | null }[];
      return rows.map((r) => ({ id: r.id, productId: r.product_id, landingId: r.landing_id, name: r.name, startedAt: r.started_at, shard: r.shard ?? null, state: r.state, sha: r.sha, output: r.output }));
    },

    /**
     * A run that ended before afk restarted, kept by its landing's rerun
     * (AFK-5485): its row stays the run, naming the rerun's candidate, the
     * same tree, and `output`, its line first. Only where the row still ends
     * as `was` says and names its commit, so nothing else is written: not
     * its state, nor when it started or ended.
     */
    async keepEndedCheckRun(id: string, was: { state: CellCheckEnded["state"]; sha: string }, sha: string, output: string): Promise<boolean> {
      return (await db.prepare(`UPDATE check_runs SET sha = ?, output = ? WHERE id = ? AND state = ? AND sha = ?`).run(sha, output, id, was.state, was.sha)).changes > 0;
    },

    /**
     * A run a takeover left running, for its landing's rerun (AFK-4042):
     * whether it still runs. Given `sha`, once its cell has joined it, it
     * names the rerun's candidate, the same tree; until then, and where its
     * cell lost it, it keeps the commit its pod checked (AFK-8733).
     */
    async adoptCheckRun(id: string, sha?: string): Promise<boolean> {
      return (await db.prepare(`UPDATE check_runs SET sha = COALESCE(?, sha) WHERE id = ? AND state = 'running'`).run(sha ?? null, id)).changes > 0;
    },

    async startCheckRun(input: {
      productId: string;
      repoName: string;
      landingId: string | null;
      name: string;
      trigger: CheckRunKind;
      sha: string;
      /** Where it runs (AFK-3327), or none for a finding the lander works out itself. */
      place?: CheckRunPlace | null;
      /** Which of its check's shards it is (AFK-4129), or none for a check run whole. */
      shard?: { index: number; count: number } | null;
      /** The names of the checks it needs (AFK-4951), so a landing's read draws its edges with no read of the checks file. */
      needs?: readonly string[];
    }): Promise<CheckRun> {
      const id = randomUUID();
      // A run placed in a cell keeps the cell serving its client as it starts (AFK-11427), so a move between cells reads as one.
      await db.prepare(
        `INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, started_at, place, shard, shards, needs, cell_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?::jsonb,
           (SELECT cl.cell_id FROM products p JOIN clients cl ON cl.id = p.client_id WHERE p.id = ? AND ? = 'cell'))`,
      ).run(id, input.productId, input.repoName, input.landingId, input.name, input.trigger, input.sha, now(), input.place ?? null, input.shard?.index ?? null, input.shard?.count ?? null, JSON.stringify(input.needs ?? []), input.productId, input.place ?? "");
      return toCheckRun((await db.prepare("SELECT * FROM check_runs WHERE id = ?").get(id)) as CheckRunRow);
    },

    /**
     * A running check's output so far (AFK-2288): its tail, kept beside its
     * row in `check_run_tails` as it comes, and only while the run is still
     * running. Quiet, and in a table of its own, so a tail every few seconds
     * neither nudges every tab nor sends the reads of `check_runs` (Overview,
     * Releases, an environment's checks) back to work again.
     */
    async checkRunOutput(id: string, output: string): Promise<void> {
      await keepTail.run(output, now(), id);
    },

    /**
     * What a run said it ran (AFK-11880), its selection line as the run's
     * output first showed it: kept once, so a later sighting changes nothing.
     */
    async markCheckSelection(id: string, selection: CheckSelection): Promise<void> {
      await db.prepare("UPDATE check_runs SET selected_files = ?, all_files = ? WHERE id = ? AND all_files IS NULL").run(selection.selected, selection.of, id);
    },

    /** The output so far of each of these runs still running, by run, in one statement (AFK-2288): what Activity shows of a landing's checks. */
    async checkRunTails(ids: string[]): Promise<Map<string, { output: string; at: string }>> {
      if (ids.length === 0) return new Map();
      const rows = (await db
        .prepare(
          `SELECT t.check_run_id, t.output, t.at FROM check_run_tails t
           WHERE t.check_run_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
        )
        .all(JSON.stringify(ids))) as { check_run_id: string; output: string; at: string }[];
      return new Map(rows.map((r) => [r.check_run_id, { output: r.output, at: r.at }]));
    },

    /**
     * A running check's clock, started again at the ask its cell admitted
     * (AFK-4041): a check's time is its run, never its wait for room, which
     * its output keeps instead (rule 2.29). It no longer waits (AFK-4951),
     * and keeps when its last wait began, so that wait reads apart from its run,
     * and what it waited for (AFK-2484), so `land` says which.
     */
    async restartCheckRunClock(id: string, at: string): Promise<void> {
      await db
        .prepare(`UPDATE check_runs SET started_at = ?, output = NULL, waited_for = COALESCE(waits_for, waited_for), waits_for = NULL WHERE id = ? AND state = 'running'`)
        .run(at, id);
    },

    /**
     * A check waiting on its needs (AFK-4127): its run row is made at once,
     * so a landing's steps list it, and `note` ("[afk] waiting for build")
     * says why it hasn't started, on the row, until its clock restarts as
     * its needs pass (`restartCheckRunClock`), which clears it. The row
     * records that it waits for its needs, and since when (AFK-4951).
     */
    async waitCheckRun(id: string, note: string): Promise<void> {
      await db.prepare(`UPDATE check_runs SET output = ?, waits_for = 'needs', waiting_since = ? WHERE id = ? AND state = 'running'`).run(note, now(), id);
    },

    /**
     * A check its cell has no room for yet (AFK-4951): the row records that it
     * waits for room, since the cell first refused it, as the hub knows it,
     * until its cell admits it (`restartCheckRunClock`). Its `started_at`
     * stays as it is, so Metrics and the landing-speed reading count as before.
     */
    async waitCheckRunForRoom(id: string, since: string): Promise<void> {
      await db.prepare(`UPDATE check_runs SET waits_for = 'room', waiting_since = ? WHERE id = ? AND state = 'running'`).run(since, id);
    },

    /**
     * When a check's pod and its containers ran, as its cell's agent read
     * them, and its time before its command (AFK-4131): written once its pod
     * has ended. A run never given them keeps NULL, which the reading counts
     * as unknown.
     */
    async recordCheckRunSteps(id: string, steps: object, beforeMs: number | null): Promise<void> {
      await db.prepare(`UPDATE check_runs SET steps = ?::jsonb, before_ms = ? WHERE id = ?`).run(JSON.stringify(steps), beforeMs, id);
    },

    /**
     * A check's end: its state and the tail it ended with, on its row, where
     * the tail it ran with gives way to it. A check reused rather than run
     * (AFK-4128) names the commit whose run it reused, and ends where it
     * started, untimed, so nothing counts it as a run. A check of a pod
     * (AFK-5293) ends at `endedAt`, when its own command ended, since its
     * pod's later checks ran on after it.
     */
    async finishCheckRun(id: string, state: Exclude<CheckRunState, "running">, output: string | null, reusedFrom: string | null = null, endedAt: string | null = null): Promise<void> {
      if (reusedFrom) await db.prepare(`UPDATE check_runs SET state = ?, output = ?, ended_at = started_at, reused_from = ? WHERE id = ?`).run(state, output, reusedFrom, id);
      else await db.prepare(`UPDATE check_runs SET state = ?, output = ?, ended_at = ? WHERE id = ?`).run(state, output, endedAt ?? now(), id);
      await dropTail.run(id);
    },

    /**
     * Each test file's time in one check run, read from its report (AFK-2361):
     * path to whole milliseconds, one row for the run, with how many tests
     * it ran where the report says (AFK-3328), and whether the report marked
     * its times as whole files (AFK-3897). A run whose report timed no file
     * keeps no row.
     */
    async recordTestFileTimes(checkRunId: string, files: readonly { file: string; ms: number }[], tests: number | null = null, whole = false): Promise<void> {
      if (files.length === 0) return;
      const byFile: Record<string, number> = {};
      for (const f of files) {
        // jsonb refuses a NUL, here in a key a branch's report wrote (AFK-653).
        const file = f.file.replaceAll("\u0000", "\ufffd");
        byFile[file] = (byFile[file] ?? 0) + Math.max(0, Math.round(f.ms));
      }
      await keepFileTimes.run(checkRunId, JSON.stringify(byFile), tests, whole);
    },

    /** Forget the test file times recorded before `beforeIso`. */
    async pruneTestFileTimes(beforeIso: string): Promise<void> {
      await pruneFileTimes.run(beforeIso);
    },

    /**
     * The titles of these refs among one product's todos (AFK-4951): a
     * landing's page names its todo and those ahead of it only within the
     * landing's own product, never another's todo that shares a ref. And
     * whether each one's Do still sleeps on `landingId` (AFK-4952): open, its
     * wait on that landing, met or not, so a failed landing's page says when
     * the Do wakes only while it hasn't.
     */
    async titlesInProduct(productId: string, refs: string[], landingId: string | null = null): Promise<Map<string, { title: string; sleeps: boolean }>> {
      if (refs.length === 0) return new Map();
      const rows = (await db
        .prepare(
          `SELECT ref, title, (state = 'open' AND wait_on IS NOT NULL AND wait_on::json->>'kind' = 'landing' AND wait_on::json->>'landingId' = ?) AS sleeps
           FROM todos WHERE product_id = ? AND ref IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
        )
        .all(landingId ?? "", productId, JSON.stringify([...new Set(refs)]))) as { ref: string; title: string; sleeps: boolean | null }[];
      return new Map(rows.map((r) => [r.ref, { title: r.title, sleeps: r.sleeps === true }]));
    },

    /** A landing's check runs, in the order they ran. */
    async checkRunsOfLanding(landingId: string): Promise<CheckRun[]> {
      const rows = (await db
        .prepare(`SELECT * FROM check_runs WHERE landing_id = ? ORDER BY started_at`)
        .all(landingId)) as CheckRunRow[];
      return rows.map(toCheckRun);
    },

    /** These landings' runs of the named checks, in one statement: a release Verify's recorded findings (AFK-1980). */
    async checkRunsOfLandings(landingIds: string[], names: string[]): Promise<CheckRun[]> {
      if (landingIds.length === 0 || names.length === 0) return [];
      const rows = (await db
        .prepare(
          `SELECT * FROM check_runs
           WHERE landing_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
             AND name IN (SELECT value FROM json_array_elements_text(?::json) AS value)
           ORDER BY started_at`,
        )
        .all(JSON.stringify(landingIds), JSON.stringify(names))) as CheckRunRow[];
      return rows.map(toCheckRun);
    },

    /**
     * Activity's landings (AFK-2291), in one statement: these landings by id,
     * whatever their state, and every landing in flight in any repo, so each
     * card's place in its repo's queue is read off the same rows. Each with
     * what its confirming call echoed (`paths`, `diff`), the pane's This
     * landing; empty where it was asked before requests were kept.
     */
    async landingsForBoard(ids: string[]): Promise<(Landing & { paths: string[]; diff: string })[]> {
      const rows = (await db
        .prepare(
          `SELECT * FROM landings l
           WHERE state IN ('queued', 'running')
              OR id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
           ORDER BY ${QUEUE_ORDER}`,
        )
        .all(JSON.stringify(ids))) as (LandingRow & { request: string | null })[];
      return rows.map((r) => {
        const confirm = (parse(r.request)?.confirm ?? null) as { paths?: unknown; diff?: unknown } | null;
        return {
          ...toLanding(r),
          paths: Array.isArray(confirm?.paths) ? confirm.paths.filter((p): p is string => typeof p === "string") : [],
          diff: typeof confirm?.diff === "string" ? confirm.diff : "",
        };
      });
    },

    /** Every check run of these landings, in the order they ran, in one statement (AFK-2291). */
    async checkRunsForLandings(landingIds: string[]): Promise<CheckRun[]> {
      if (landingIds.length === 0) return [];
      const rows = (await db
        .prepare(
          `SELECT * FROM check_runs
           WHERE landing_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
           ORDER BY started_at`,
        )
        .all(JSON.stringify(landingIds))) as CheckRunRow[];
      return rows.map(toCheckRun);
    },

    /**
     * A check run's readings (AFK-10240), once it has ended: what its file
     * held, or why it went unread. `readings_seq` orders it among runs
     * that ended in the same millisecond.
     */
    async recordCheckReadings(id: string, kept: ReadingsKept): Promise<void> {
      await db
        .prepare(`UPDATE check_runs SET readings = ?::jsonb, readings_unread = ?, readings_seq = nextval('check_readings_seq') WHERE id = ?`)
        .run("readings" in kept ? JSON.stringify(kept.readings) : null, "unread" in kept ? kept.unread : null, id);
    },

    /**
     * Each check's newest readings on a product's main (AFK-10240), one run
     * a check of each repo: a scheduled run, which always runs on main, or a
     * run of a landing that landed. With `at`, the newest that ended at or
     * before it. A run whose file went unread is one too, saying why.
     */
    async checkReadingsOnMain(productId: string, at: string | null = null): Promise<CheckReadingsRun[]> {
      const rows = (await db
        .prepare(
          `SELECT DISTINCT ON (c.repo_name, c.name) c.id, c.repo_name, c.name, c.kind, c.sha, c.ended_at, c.readings, c.readings_unread
             FROM check_runs c LEFT JOIN landings l ON l.id = c.landing_id
            WHERE c.product_id = ? AND c.readings_seq IS NOT NULL AND c.ended_at <= COALESCE(?::timestamptz, 'infinity')
              AND (c.kind = 'schedule' OR l.state = 'landed')
            ORDER BY c.repo_name, c.name, c.ended_at DESC, c.readings_seq DESC`,
        )
        .all(productId, at)) as { id: string; repo_name: string; name: string; kind: "land" | "schedule"; sha: string; ended_at: string; readings: string | null; readings_unread: string | null }[];
      return rows.map((r) => ({
        runId: r.id,
        repo: r.repo_name,
        check: r.name,
        trigger: r.kind,
        sha: r.sha,
        at: r.ended_at,
        ...(r.readings !== null ? { readings: (typeof r.readings === "string" ? JSON.parse(r.readings) : r.readings) as Reading[] } : { unread: r.readings_unread ?? "its readings weren't kept" }),
      }));
    },

    /**
     * The newest run of one check of a repo at a commit that no landing ran
     * (AFK-10365): a Verify ask's code-health reading over its branch head,
     * which the round's brief carries. Kind `schedule` alone, never a
     * release gate's run of a check of the same name (AFK-11878).
     */
    async branchCheckRunAt(productId: string, repoName: string, name: string, sha: string): Promise<CheckRun | null> {
      const r = (await db
        .prepare(
          `SELECT * FROM check_runs WHERE product_id = ? AND repo_name = ? AND name = ? AND sha = ? AND landing_id IS NULL AND kind = 'schedule'
           ORDER BY started_at DESC LIMIT 1`,
        )
        .get(productId, repoName, name, sha)) as CheckRunRow | undefined;
      return r ? toCheckRun(r) : null;
    },

    /** The last run of one check of a repo, from either trigger. */
    async lastCheckRun(productId: string, repoName: string, name: string, trigger?: "land" | "schedule"): Promise<CheckRun | null> {
      const r = (
        trigger
          ? await db
              .prepare(
                `SELECT * FROM check_runs WHERE product_id = ? AND repo_name = ? AND name = ? AND kind = ?
                 ORDER BY started_at DESC LIMIT 1`,
              )
              .get(productId, repoName, name, trigger)
          : await db
              .prepare(
                `SELECT * FROM check_runs WHERE product_id = ? AND repo_name = ? AND name = ?
                 ORDER BY started_at DESC LIMIT 1`,
              )
              .get(productId, repoName, name)
      ) as CheckRunRow | undefined;
      return r ? toCheckRun(r) : null;
    },
  };
}

/**
 * A landing as the Roadmap's schedule reads it now (AFK-2471): queued or
 * running in its repo's queue, or landed on an open todo since its Do started.
 */
export interface LandingNow {
  productId: string;
  repo: string;
  ref: string;
  state: "queued" | "running" | "landed";
  startedAt: string | null;
  /** Past its push to main: the lander is free, and its runs restart (AFK-2280). */
  pushed: boolean;
}

export type Landings = ReturnType<typeof makeLandings>;
