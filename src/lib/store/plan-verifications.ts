import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import type { PlanVerification, PlanVerificationState, VerifyFinding, VerifyRuling } from "../domain/chrome-status";
import type { VerificationOutcome } from "../domain/todos";

interface Row {
  id: string;
  product_id: string;
  exploration_session_id: string;
  doc_id: string | null;
  design_id: string | null;
  content_key: string;
  round: number;
  state: PlanVerificationState;
  session_id: string | null;
  context: string;
  rulings: string | unknown[];
  findings: string | unknown[];
  note: string | null;
  created_at: string | Date;
  ended_at: string | Date | null;
}

const iso = (v: string | Date | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : v);
const list = <T>(v: string | unknown[]): T[] => (typeof v === "string" ? (JSON.parse(v) as T[]) : (v as T[]));

const toPlanVerification = (r: Row): PlanVerification => ({
  id: r.id,
  productId: r.product_id,
  explorationSessionId: r.exploration_session_id,
  docId: r.doc_id,
  designId: r.design_id,
  contentKey: r.content_key,
  round: Number(r.round),
  state: r.state,
  sessionId: r.session_id,
  context: r.context,
  rulings: list<VerifyRuling>(r.rulings),
  findings: list<VerifyFinding>(r.findings),
  note: r.note,
  createdAt: iso(r.created_at)!,
  endedAt: iso(r.ended_at),
});

/**
 * An exploration's plan Verify rounds (AFK-1750): each one asked on one of
 * its drafts, running from the moment it is asked, then passed, sent back,
 * or lapsed where its session ended without recording a verdict. A pass is
 * what `make_plan` reads: one on the draft whose content key is the draft's
 * as it stands.
 */
export function makePlanVerifications(db: PgDb) {
  const byId = db.prepare("SELECT * FROM plan_verifications WHERE id = ?");
  const one = async (id: string) => {
    const r = (await byId.get(id)) as Row | undefined;
    return r ? toPlanVerification(r) : null;
  };
  return {
    /** A round, running from birth: its session is started straight after, and the row is put back to lapsed where that start fails. */
    async createPlanVerification(input: {
      productId: string;
      explorationSessionId: string;
      docId: string | null;
      designId: string | null;
      contentKey: string;
      round: number;
      context: string;
      rulings: VerifyRuling[];
    }): Promise<PlanVerification> {
      const id = randomUUID();
      await db.prepare(
        `INSERT INTO plan_verifications (id, product_id, exploration_session_id, doc_id, design_id, content_key, round, state, context, rulings)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?::jsonb)`,
      ).run(
        id,
        input.productId,
        input.explorationSessionId,
        input.docId,
        input.designId,
        input.contentKey,
        input.round,
        input.context,
        JSON.stringify(input.rulings),
      );
      return (await one(id))!;
    },

    getPlanVerification: one,

    /** The round a plan Verify session is running, by its session. */
    async planVerificationOfSession(sessionId: string): Promise<PlanVerification | null> {
      const r = (await db.prepare("SELECT * FROM plan_verifications WHERE session_id = ?").get(sessionId)) as Row | undefined;
      return r ? toPlanVerification(r) : null;
    },

    /** Every round on one draft of an exploration's, oldest first. */
    async planVerificationsOf(explorationSessionId: string, draft: { docId: string } | { designId: string }): Promise<PlanVerification[]> {
      const [column, id] = "docId" in draft ? ["doc_id", draft.docId] : ["design_id", draft.designId];
      return ((await db
        .prepare(`SELECT * FROM plan_verifications WHERE exploration_session_id = ? AND ${column} = ? ORDER BY round, created_at`)
        .all(explorationSessionId, id)) as Row[]).map(toPlanVerification);
    },

    /** Rounds whose session is running, for the park sweep to lapse once it has gone. */
    async runningPlanVerifications(): Promise<PlanVerification[]> {
      return ((await db.prepare("SELECT * FROM plan_verifications WHERE state = 'running' ORDER BY created_at").all()) as Row[]).map(toPlanVerification);
    },

    /** The session a round runs in, once it is born. */
    async setPlanVerificationSession(id: string, sessionId: string): Promise<void> {
      await db.prepare("UPDATE plan_verifications SET session_id = ? WHERE id = ? AND state = 'running'").run(sessionId, id);
    },

    /** Its verdict, once: false where the round had already ended. */
    async endPlanVerification(id: string, outcome: VerificationOutcome, findings: VerifyFinding[], note: string | null): Promise<boolean> {
      const r = await db.prepare(
        `UPDATE plan_verifications SET state = ?, findings = ?::jsonb, note = ?, ended_at = statement_timestamp()
         WHERE id = ? AND state = 'running'`,
      ).run(outcome, JSON.stringify(findings), note, id);
      return r.changes > 0;
    },
  };
}
