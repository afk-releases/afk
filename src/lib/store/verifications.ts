import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import type { Verification, VerifyCriterion, VerifyDispute, VerifyFinding, VerifyRuling } from "../domain/chrome-status";
import type { VerificationOutcome, VerificationState } from "../domain/todos";

interface Row {
  id: string;
  product_id: string;
  todo_id: string;
  do_session_id: string;
  repo_name: string;
  branch: string;
  head_sha: string;
  patch_id: string;
  messages_id: string | null;
  round: number;
  state: VerificationState;
  session_id: string | null;
  proof: string;
  criteria: string | unknown[];
  disputes: string | unknown[];
  rulings: string | unknown[];
  findings: string | unknown[];
  note: string | null;
  created_at: string | Date;
  started_at: string | Date | null;
  ended_at: string | Date | null;
  start_failed_at: string | Date | null;
  start_failed_why: string | null;
  start_failures: number;
}

/** A rule a round refused a pass for, by its policy's title and its heading (AFK-13126). */
export interface RefusedRule {
  policy: string;
  heading: string;
}

/** A round without its words, as `verifyRoundsOf` reads it (AFK-1747). */
export type VerifyRoundRow = Pick<Verification, "todoId" | "round" | "state" | "sessionId" | "createdAt" | "startedAt" | "endedAt" | "startFailedAt" | "startFailures"> & { findings: number };

const iso = (v: string | Date | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : v);
const list = <T>(v: string | unknown[]): T[] => (typeof v === "string" ? (JSON.parse(v) as T[]) : (v as T[]));

const toVerification = (r: Row): Verification => ({
  id: r.id,
  productId: r.product_id,
  todoId: r.todo_id,
  doSessionId: r.do_session_id,
  repoName: r.repo_name,
  branch: r.branch,
  headSha: r.head_sha,
  patchId: r.patch_id,
  messagesId: r.messages_id,
  round: Number(r.round),
  state: r.state,
  sessionId: r.session_id,
  proof: r.proof,
  criteria: list<VerifyCriterion>(r.criteria ?? []),
  disputes: list<VerifyDispute>(r.disputes),
  rulings: list<VerifyRuling>(r.rulings),
  findings: list<VerifyFinding>(r.findings),
  note: r.note,
  createdAt: iso(r.created_at)!,
  startedAt: iso(r.started_at),
  endedAt: iso(r.ended_at),
  startFailedAt: iso(r.start_failed_at),
  startFailedWhy: r.start_failed_why,
  startFailures: Number(r.start_failures ?? 0),
});

/** One Verify finding's rule text, the todo its round was on and when it ended. */
export interface CitingFinding {
  todoRef: string;
  at: string;
  rule: string;
}

/** A round that reached a verdict, as Metrics reads it (AFK-1748). */
export interface VerdictRound {
  todoId: string;
  productId: string;
  repoName: string;
  state: "passed" | "sent_back";
  endedAt: string;
}

/**
 * A todo's Verify rounds (AFK-1746): each one a Do asked for on its pushed
 * branch, queued until the ready sweep starts its session, then passed, sent
 * back, or lapsed where its session ended without recording a verdict. A
 * pass is what `land` reads: one whose patch-id matches the branch head's.
 */
export function makeVerifications(db: PgDb) {
  const byId = db.prepare("SELECT * FROM verifications WHERE id = ?");
  const one = async (id: string) => {
    const r = (await byId.get(id)) as Row | undefined;
    return r ? toVerification(r) : null;
  };
  return {
    async createVerification(input: {
      productId: string;
      todoId: string;
      doSessionId: string;
      repoName: string;
      branch: string;
      headSha: string;
      patchId: string;
      messagesId: string;
      round: number;
      proof: string;
      /** The Do's criteria map (AFK-10641); none where the todo has no numbered criteria. */
      criteria?: VerifyCriterion[];
      disputes: VerifyDispute[];
      rulings: VerifyRuling[];
    }): Promise<Verification> {
      const id = randomUUID();
      await db.prepare(
        `INSERT INTO verifications (id, product_id, todo_id, do_session_id, repo_name, branch, head_sha, patch_id, messages_id, round, state, proof, criteria, disputes, rulings)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?::jsonb, ?::jsonb, ?::jsonb)`,
      ).run(
        id,
        input.productId,
        input.todoId,
        input.doSessionId,
        input.repoName,
        input.branch,
        input.headSha,
        input.patchId,
        input.messagesId,
        input.round,
        input.proof,
        JSON.stringify(input.criteria ?? []),
        JSON.stringify(input.disputes),
        JSON.stringify(input.rulings),
      );
      return (await one(id))!;
    },

    getVerification: one,

    /** The round a Verify session is running, by its session. */
    async verificationOfSession(sessionId: string): Promise<Verification | null> {
      const r = (await db.prepare("SELECT * FROM verifications WHERE session_id = ?").get(sessionId)) as Row | undefined;
      return r ? toVerification(r) : null;
    },

    /** Every round on a todo, oldest first. */
    async verificationsOf(todoId: string): Promise<Verification[]> {
      return ((await db.prepare("SELECT * FROM verifications WHERE todo_id = ? ORDER BY round, created_at").all(todoId)) as Row[]).map(toVerification);
    },

    /** Every Verify round on these todos, in one statement, by todo then round: the record's export (AFK-3776). */
    async verificationsOfTodos(todoIds: string[]): Promise<Verification[]> {
      if (todoIds.length === 0) return [];
      return (
        (await db
          .prepare("SELECT * FROM verifications WHERE todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) ORDER BY todo_id, round, created_at, id")
          .all(JSON.stringify([...new Set(todoIds)]))) as Row[]
      ).map(toVerification);
    },

    /**
     * Every round on these todos, oldest first, without its words (AFK-1747):
     * what a card, a pane's link and its journey read, so a board's read
     * carries no proof or findings, only how many findings each sent back.
     */
    async verifyRoundsOf(todoIds: string[]): Promise<VerifyRoundRow[]> {
      if (todoIds.length === 0) return [];
      const rows = (await db.prepare(
        `SELECT todo_id, round, state, session_id, jsonb_array_length(findings) AS findings, created_at, started_at, ended_at, start_failed_at, start_failures
           FROM verifications WHERE todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          ORDER BY round, created_at`,
      ).all(JSON.stringify([...new Set(todoIds)]))) as (Pick<Row, "todo_id" | "round" | "state" | "session_id" | "created_at" | "started_at" | "ended_at" | "start_failed_at" | "start_failures"> & { findings: number })[];
      return rows.map((r) => ({
        todoId: r.todo_id,
        round: Number(r.round),
        state: r.state,
        sessionId: r.session_id,
        findings: Number(r.findings),
        createdAt: iso(r.created_at)!,
        startedAt: iso(r.started_at),
        endedAt: iso(r.ended_at),
        startFailedAt: iso(r.start_failed_at),
        startFailures: Number(r.start_failures),
      }));
    },

    /** Rounds waiting for the ready sweep to start their session, oldest first. */
    async queuedVerifications(): Promise<Verification[]> {
      return ((await db.prepare("SELECT * FROM verifications WHERE state = 'queued' ORDER BY created_at").all()) as Row[]).map(toVerification);
    },

    /** Rounds whose session is running, for the sweep to count and to lapse once it has ended. */
    async runningVerifications(): Promise<Verification[]> {
      return ((await db.prepare("SELECT * FROM verifications WHERE state = 'running' ORDER BY created_at").all()) as Row[]).map(toVerification);
    },

    /**
     * The rounds that reached a verdict before `to` on every todo and repo
     * whose round reached one in `[from, to)`, oldest first (AFK-1748):
     * what Metrics' send-back rate and rounds per change are read over. A
     * lapsed round reached none and is left out.
     */
    async verdictRoundsFor(from: string, to: string): Promise<VerdictRound[]> {
      return (await db.prepare(
        `SELECT todo_id AS "todoId", product_id AS "productId", repo_name AS "repoName", state, ended_at AS "endedAt"
         FROM verifications v
         WHERE state IN ('passed','sent_back') AND ended_at < @to
           AND EXISTS (SELECT 1 FROM verifications w WHERE w.todo_id = v.todo_id AND w.repo_name = v.repo_name
             AND w.state IN ('passed','sent_back') AND w.ended_at >= @from AND w.ended_at < @to)
         ORDER BY ended_at, round`,
      ).all({ from, to }) as (Omit<VerdictRound, "endedAt"> & { endedAt: string | Date })[]).map((r) => ({ ...r, endedAt: iso(r.endedAt)! }));
    },

    /**
     * Every finding a change Verify round on this product recorded since
     * `since` whose rule text names one of `titles`, newest first, with the
     * todo it was on (AFK-3348): what `read_rule_use` counts. One product's
     * rounds only, so a policy of the same title elsewhere counts nothing here.
     */
    async findingsCiting(productId: string, titles: readonly string[], since: string): Promise<CitingFinding[]> {
      if (titles.length === 0) return [];
      const rows = (await db.prepare(
        `SELECT t.ref, COALESCE(v.ended_at, v.created_at) AS at, f->>'rule' AS rule
           FROM verifications v
           JOIN todos t ON t.id = v.todo_id
           CROSS JOIN LATERAL jsonb_array_elements(v.findings) AS f
          WHERE v.product_id = ? AND COALESCE(v.ended_at, v.created_at) >= ?
            AND lower(f->>'rule') LIKE ANY (SELECT '%' || value || '%' FROM json_array_elements_text(?::json) AS value)
          ORDER BY at DESC, v.round DESC`,
      ).all(productId, since, JSON.stringify(titles.map((t) => t.toLowerCase())))) as { ref: string; at: string | Date; rule: string }[];
      return rows.map((r) => ({ todoRef: r.ref, at: iso(r.at)!, rule: r.rule }));
    },

    /** Its session has started: queued → running. False where it wasn't queued. */
    async startVerification(id: string, sessionId: string): Promise<boolean> {
      const r = await db.prepare(
        "UPDATE verifications SET state = 'running', session_id = ?, started_at = statement_timestamp() WHERE id = ? AND state = 'queued'",
      ).run(sessionId, id);
      return r.changes > 0;
    },

    /**
     * Put a round whose session never came up back in the queue, counting
     * the failure (AFK-4781): when, why, and one more on the count the
     * sweep's backoff doubles on. False where it wasn't running.
     */
    async requeueVerification(id: string, why: string): Promise<boolean> {
      const r = await db.prepare(
        `UPDATE verifications SET state = 'queued', session_id = NULL, started_at = NULL,
                start_failed_at = statement_timestamp(), start_failed_why = ?, start_failures = start_failures + 1
          WHERE id = ? AND state = 'running'`,
      ).run(why, id);
      return r.changes > 0;
    },

    /** A queued round's start that failed before it claimed the round (AFK-4781): counted as one that never came up is. */
    async noteVerifyStartFailure(id: string, why: string): Promise<void> {
      await db.prepare(
        `UPDATE verifications SET start_failed_at = statement_timestamp(), start_failed_why = ?, start_failures = start_failures + 1
          WHERE id = ? AND state = 'queued'`,
      ).run(why, id);
    },

    /** Its verdict, once: false where the round had already ended. */
    async endVerification(id: string, outcome: VerificationOutcome, findings: VerifyFinding[], note: string | null): Promise<boolean> {
      const r = await db.prepare(
        `UPDATE verifications SET state = ?, findings = ?::jsonb, note = ?, ended_at = statement_timestamp()
         WHERE id = ? AND state IN ('queued','running')`,
      ).run(outcome, JSON.stringify(findings), note, id);
      return r.changes > 0;
    },

    /**
     * A pass, once, only while the rules the round refused a pass for are
     * still `judged`, those it was judged against (AFK-13126): false where
     * the round had already ended or another call's refusal added a rule.
     */
    async endJudgedPass(id: string, findings: VerifyFinding[], note: string | null, judged: RefusedRule[]): Promise<boolean> {
      const r = await db.prepare(
        `UPDATE verifications SET state = 'passed', findings = ?::jsonb, note = ?, ended_at = statement_timestamp()
         WHERE id = ? AND state IN ('queued','running') AND clause_refused = ?::jsonb`,
      ).run(JSON.stringify(findings), note, id, JSON.stringify(judged));
      return r.changes > 0;
    },

    /** The rules a running round refused a pass for under the however-small clause (AFK-13126), in the order first refused. */
    async clauseRefusedOf(id: string): Promise<RefusedRule[]> {
      const r = (await db.prepare(`SELECT clause_refused FROM verifications WHERE id = ?`).get(id)) as { clause_refused: string | unknown[] } | undefined;
      return r ? list<RefusedRule>(r.clause_refused) : [];
    },

    /**
     * Adds to a running round's refused rules those not already there, in
     * one statement, so a refusal written beside another call's never drops
     * either's rules. False where the round isn't running.
     */
    async addClauseRefused(id: string, rules: RefusedRule[]): Promise<boolean> {
      const r = await db.prepare(
        `UPDATE verifications
            SET clause_refused = clause_refused || COALESCE(
              (SELECT jsonb_agg(n ORDER BY o) FROM jsonb_array_elements(?::jsonb) WITH ORDINALITY AS t(n, o) WHERE NOT verifications.clause_refused @> jsonb_build_array(n)),
              '[]'::jsonb)
          WHERE id = ? AND state = 'running'`,
      ).run(JSON.stringify(rules.map((x) => ({ policy: x.policy, heading: x.heading }))), id);
      return r.changes > 0;
    },
  };
}
