import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import type { RoleJob } from "../domain/jobs";
import type { Consultation, ConsultationAsk, ConsultVerdict, RelationshipKey, RelationshipWrite } from "../domain/relationships";

/**
 * Consultations (AFK-2429, P4 of AFK-2399's plan), `consultations` and
 * `consultation_asks`: the roles on a relationship's other side asked before
 * its change reaches the user, and what each answered. Who is asked, and
 * whether a change may go on, is `consultations.ts`'s: these only record.
 */

type ConsultationRow = {
  id: string;
  product_id: string;
  session_id: string | null;
  subject: "amendment" | "change";
  subject_key: string;
  what: string;
  writes: string;
  touches: string;
  todo_id: string | null;
  branch: string | null;
  amendment_id: string | null;
  created_at: string | Date;
};

type AskRow = {
  consultation_id: string;
  product_id: string;
  product_name: string | null;
  role: string;
  state: ConsultationAsk["state"];
  verdict: ConsultVerdict | null;
  words: string | null;
  asked_at: string | Date;
  answered_at: string | Date | null;
};

const iso = (v: string | Date): string => (v instanceof Date ? v.toISOString() : v);

function askOf(r: AskRow): ConsultationAsk {
  return {
    productId: r.product_id,
    productName: r.product_name ?? "a product no longer here",
    role: r.role as RoleJob,
    state: r.state,
    verdict: r.verdict,
    words: r.words,
    askedAt: iso(r.asked_at),
    answeredAt: r.answered_at ? iso(r.answered_at) : null,
  };
}

function consultationOf(r: ConsultationRow, asks: ConsultationAsk[]): Consultation {
  return {
    id: r.id,
    productId: r.product_id,
    sessionId: r.session_id,
    subject: r.subject,
    what: r.what,
    writes: JSON.parse(r.writes) as RelationshipWrite[],
    touches: JSON.parse(r.touches) as RelationshipKey[],
    todoId: r.todo_id,
    branch: r.branch,
    amendmentId: r.amendment_id,
    createdAt: iso(r.created_at),
    asks,
  };
}

export function makeConsultations(db: PgDb) {
  const getStmt = db.prepare(`SELECT * FROM consultations WHERE id = ?`);
  const latestByKeyStmt = db.prepare(
    `SELECT * FROM consultations WHERE product_id = ? AND subject_key = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
  );
  const insertStmt = db.prepare(
    `INSERT INTO consultations (id, product_id, session_id, subject, subject_key, what, writes, touches, todo_id, branch)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const askStmt = db.prepare(
    `INSERT INTO consultation_asks (consultation_id, product_id, role, state) VALUES (?, ?, ?, ?)
     ON CONFLICT (consultation_id, product_id, role) DO UPDATE SET state = EXCLUDED.state, asked_at = statement_timestamp()
       WHERE consultation_asks.verdict IS NULL`,
  );
  const answerStmt = db.prepare(
    `UPDATE consultation_asks SET verdict = ?, words = ?, answered_session_id = ?, answered_at = statement_timestamp()
      WHERE consultation_id = ? AND product_id = ? AND role = ? AND state = 'asked' AND verdict IS NULL`,
  );
  const bindStmt = db.prepare(`UPDATE consultations SET amendment_id = ? WHERE id = ?`);
  const asksSql = `SELECT a.*, p.name AS product_name FROM consultation_asks a LEFT JOIN products p ON p.id = a.product_id`;
  const asksOfStmt = db.prepare(`${asksSql} WHERE a.consultation_id = ? ORDER BY a.asked_at, a.product_id, a.role`);

  async function asksOf(ids: string[]): Promise<Map<string, ConsultationAsk[]>> {
    const out = new Map<string, ConsultationAsk[]>(ids.map((id) => [id, []]));
    if (ids.length === 0) return out;
    const rows = (await db
      .prepare(`${asksSql} WHERE a.consultation_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) ORDER BY a.asked_at, a.product_id, a.role`)
      .all(JSON.stringify(ids))) as AskRow[];
    for (const r of rows) out.get(r.consultation_id)?.push(askOf(r));
    return out;
  }

  async function withAsks(rows: ConsultationRow[]): Promise<Consultation[]> {
    const asks = await asksOf(rows.map((r) => r.id));
    return rows.map((r) => consultationOf(r, asks.get(r.id) ?? []));
  }

  /** One consultation, with every role it asked. */
  async function getConsultation(id: string): Promise<Consultation | null> {
    const row = (await getStmt.get(id)) as ConsultationRow | undefined;
    if (!row) return null;
    return consultationOf(row, ((await asksOfStmt.all(id)) as AskRow[]).map(askOf));
  }

  /** The newest consultation this product's architect made over this subject, if any. */
  async function latestConsultation(productId: string, subjectKey: string): Promise<Consultation | null> {
    const row = (await latestByKeyStmt.get(productId, subjectKey)) as ConsultationRow | undefined;
    return row ? (await withAsks([row]))[0] : null;
  }

  /** Record a consultation before anyone is asked; its asks follow with `recordAsk`. */
  async function createConsultation(args: {
    productId: string;
    sessionId: string | null;
    subject: Consultation["subject"];
    subjectKey: string;
    what: string;
    writes?: RelationshipWrite[];
    touches?: RelationshipKey[];
    todoId?: string | null;
    branch?: string | null;
  }): Promise<string> {
    const id = randomUUID();
    await insertStmt.run(
      id,
      args.productId,
      args.sessionId,
      args.subject,
      args.subjectKey,
      args.what,
      JSON.stringify(args.writes ?? []),
      JSON.stringify(args.touches ?? []),
      args.todoId ?? null,
      args.branch ?? null,
    );
    return id;
  }

  /** Record how one role was asked; one that has answered keeps its answer. */
  async function recordAsk(consultationId: string, productId: string, role: RoleJob, state: ConsultationAsk["state"]): Promise<void> {
    await askStmt.run(consultationId, productId, role, state);
  }

  /** Record a role's answer once; false where it was never asked, or answered already, so a second in flight never overwrites the first. */
  async function answerAsk(args: { consultationId: string; productId: string; role: RoleJob; verdict: ConsultVerdict; words: string; sessionId: string }): Promise<boolean> {
    const r = await answerStmt.run(args.verdict, args.words, args.sessionId, args.consultationId, args.productId, args.role);
    return r.changes > 0;
  }

  /** Bind a consultation to the amendment it was filed with, the newest draft's where redrafted. */
  async function bindConsultation(id: string, amendmentId: string): Promise<void> {
    await bindStmt.run(amendmentId, id);
  }

  /** The consultation bound to each of these amendments, by amendment id, in one read. */
  async function consultationsForAmendments(amendmentIds: string[]): Promise<Map<string, Consultation>> {
    if (amendmentIds.length === 0) return new Map();
    const rows = (await db
      .prepare(`SELECT * FROM consultations WHERE amendment_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) ORDER BY created_at`)
      .all(JSON.stringify([...new Set(amendmentIds)]))) as ConsultationRow[];
    return new Map((await withAsks(rows)).map((c) => [c.amendmentId!, c]));
  }

  /**
   * Consultations on changes recorded against this todo and/or branch, newest
   * first, every one of them (AFK-8983): a todo's or a branch's are as many as
   * its architect recorded. `bareBranch` matches a branch with or without its
   * `s/<ref>/` prefix, as the shape gate names it.
   */
  async function consultationsOfChange(args: { todoId?: string; branch?: string; bareBranch?: string }): Promise<Consultation[]> {
    const where: string[] = ["subject = 'change'"];
    const params: string[] = [];
    if (args.todoId) {
      where.push("todo_id = ?");
      params.push(args.todoId);
    }
    if (args.branch) {
      where.push("branch = ?");
      params.push(args.branch);
    }
    if (args.bareBranch) {
      where.push("regexp_replace(branch, '^s/[^/]+/', '') = regexp_replace(?, '^s/[^/]+/', '')");
      params.push(args.bareBranch);
    }
    const rows = (await db.prepare(`SELECT * FROM consultations WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC`).all(...params)) as ConsultationRow[];
    return await withAsks(rows);
  }

  return { getConsultation, latestConsultation, createConsultation, recordAsk, answerAsk, bindConsultation, consultationsForAmendments, consultationsOfChange };
}
