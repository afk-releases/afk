import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import { NOTICE_WORDS, type AmendedDocument, type NoticeDocument } from "../domain/amendments";
import { type Actor } from "../domain/jobs";
import { type AmendmentDecision, type AmendmentNotice, type LicensedTool, type AmendmentOutcome, type PolicyAmendment, type StaleEditCheck } from "../domain/policy-amendments";
import { signedDocTitle } from "../domain/sessions";
import { type RelationshipWrite } from "../domain/relationships";
import type { makeRelationships } from "./relationships";
import { versionedCreate, versionedUpdate } from "./doc-versions";

/**
 * Ops policy amendments waiting for the sitting (AFK-526, part 2 of
 * AFK-522's plan; migration 73). The ops manager drafts one on a trust todo
 * (`file_trust`, `draft_amendment`) as an exact edit of the policy — Edit's
 * contract, `old_string` → `new_string` — and it waits here, where no body
 * an agent can rewrite reaches it, until its amendment slide is answered.
 *
 * At most one is pending per trust todo (a partial unique index): a redraft
 * supersedes the one before, and takes any unanswered slide showing the old
 * text off its deck, so the next hand-off shows the new one. Rows are never
 * deleted — an answered amendment is the record of what the user accepted
 * or turned down, and of what the ops manager was told.
 */

interface AmendmentRow {
  id: string;
  product_id: string;
  trust_todo_id: string;
  session_id: string | null;
  old_string: string;
  new_string: string;
  replace_all: number;
  /** Absent on a row read before the column's step ran in a test's hand-made store. */
  relationship_writes?: string;
  outcome: AmendmentOutcome | null;
  note: string | null;
  created_at: string;
  handed_at: string | null;
  answered_at: string | null;
  answered_by_person_id: string | null;
  answered_by_person_name: string | null;
  told_at: string | null;
  document_role: string;
  /** Absent on a row read before the column's step ran in a test's hand-made store. */
  creates?: number;
  /** Absent on a row read before the column's step ran in a test's hand-made store. */
  rewrites_version?: number | null;
  wrote_version?: number | null;
  /** Absent on a row read before the notice columns' step ran in a test's hand-made store (AFK-7227). */
  notice_at?: string | null;
  notice_judged?: string | null;
  notice_before?: string | null;
  notice_after?: string | null;
  notice_opened_at?: string | null;
  undone_at?: string | null;
  undone_by_person_id?: string | null;
  undone_by_person_name?: string | null;
  undone_note?: string | null;
  undone_version?: number | null;
  /** Absent on a row read before the set columns' step ran in a test's hand-made store (AFK-13045). */
  accept_with?: string;
  decision?: string | null;
  answered_with?: string | null;
  /** Absent on a row read before the tool columns' step ran in a test's hand-made store (AFK-13479). */
  tool?: string | null;
  tool_spent_at?: string | null;
  tool_spent_by?: string | null;
}

function amendmentOf(r: AmendmentRow): PolicyAmendment {
  return {
    id: r.id,
    productId: r.product_id,
    trustTodoId: r.trust_todo_id,
    sessionId: r.session_id,
    oldString: r.old_string,
    newString: r.new_string,
    replaceAll: r.replace_all === 1,
    relationships: JSON.parse(r.relationship_writes ?? "[]") as RelationshipWrite[],
    outcome: r.outcome,
    note: r.note,
    createdAt: r.created_at,
    handedAt: r.handed_at,
    answeredAt: r.answered_at,
    answeredBy: r.answered_by_person_id ? { id: r.answered_by_person_id, name: r.answered_by_person_name ?? "" } : null,
    toldAt: r.told_at,
    document: amendedDocumentOf(r.document_role),
    creates: r.creates === 1,
    rewrites: r.rewrites_version ?? null,
    wrote: r.wrote_version ?? null,
    notice: noticeOf(r),
    ...setOf(r),
    ...toolColumnsOf(r),
  };
}

/** Its tool columns (AFK-13479): the declaration it licenses, and the set_tool that spent its Accept. */
function toolColumnsOf(r: AmendmentRow): Pick<PolicyAmendment, "tool" | "toolSpent"> {
  return {
    tool: r.tool ? (JSON.parse(r.tool) as LicensedTool) : null,
    toolSpent: r.tool_spent_at ? { at: r.tool_spent_at, sessionId: r.tool_spent_by ?? "" } : null,
  };
}

/** Its set's columns (AFK-13045): what it is accepted with, the decision it carries, and what it was answered with. */
function setOf(r: AmendmentRow): Pick<PolicyAmendment, "with" | "decision" | "answeredWith"> {
  return {
    with: JSON.parse(r.accept_with ?? "[]") as string[],
    decision: r.decision ? (JSON.parse(r.decision) as AmendmentDecision) : null,
    answeredWith: r.answered_with ? (JSON.parse(r.answered_with) as string[]) : [],
  };
}

/** A notice's columns as its record (AFK-7227), or null on any other amendment. */
function noticeOf(r: AmendmentRow): AmendmentNotice | null {
  if (!r.notice_at) return null;
  return {
    at: r.notice_at,
    judged: r.notice_judged ?? "",
    before: r.notice_before ?? "",
    after: r.notice_after ?? "",
    openedAt: r.notice_opened_at ?? null,
    undone: r.undone_at
      ? {
          at: r.undone_at,
          by: r.undone_by_person_id ? { id: r.undone_by_person_id, name: r.undone_by_person_name ?? "" } : null,
          note: r.undone_note ?? "",
          version: r.undone_version ?? null,
        }
      : null,
  };
}

/**
 * Every signed document an amendment may edit, keyed by its role so the
 * compiler asks for a new one here (AFK-2421): a fallback once read the
 * Balance standard's amendments back as the Ops policy's.
 */
const AMENDED_DOCUMENTS: Record<AmendedDocument, true> = { ops_manager: true, security_lead: true, tech_lead: true, delivery_lead: true, architect: true };

/** `document_role` as written, which only ever holds an `AmendedDocument`; anything else is a row no release wrote, and says so. */
export function amendedDocumentOf(role: string): AmendedDocument {
  if (Object.hasOwn(AMENDED_DOCUMENTS, role)) return role as AmendedDocument;
  throw new Error(`policy_amendments.document_role ${JSON.stringify(role)} names no signed document`);
}

/** The Ops policy as an accept reads it, inside the accept's transaction (AFK-654). */
export interface PolicyForAccept {
  id: string;
  content: string;
  acceptedAt: string | null;
  /** The version the accept stamped (AFK-6983): what a rewrite is held to. */
  acceptedVersion: number | null;
}

/** What an accept writes to the policy, or why it cannot. */
export type PolicyEdit = { content: string } | { error: string };

const NOW = "statement_timestamp()";

/** A tool declaration as its column holds it: JSON, or null where it carries none (AFK-13479). */
function toolColumn(tool: LicensedTool | null): string | null {
  return tool ? JSON.stringify(tool) : null;
}

/** A decision as its column holds it: JSON, or null where it names none (AFK-13045). */
function decisionColumn(decision: AmendmentDecision | null): string | null {
  return decision ? JSON.stringify(decision) : null;
}

/** Why a rewrite settled unwritten once its document moved (AFK-6983): the role is told this line. */
export const movedNote = "another change to the document was accepted first, so the version it rewrites is no longer the accepted one";

/** Why a waiting edit settled unwritten once its document moved under it (AFK-10265), before the reason it no longer applies. */
export const STALE_EDIT_NOTE = "another change to the document was written first, so the edit no longer applies";

/** What a rewrite's Accept leaves the Inbox and the drafting role, once its document moved (AFK-6983). */
export const REWRITE_MOVED = "the document had moved since it was drafted";

/** How each refusal because the document moved begins (AFK-14537): a redraft after one is the same act, unlike a relationships refusal or a set member refused beside another. */
const MOVED_REFUSALS = [movedNote, STALE_EDIT_NOTE, REWRITE_MOVED];

/** A set member's write refused (AFK-13045): thrown to roll the set's writes back, carrying which and why where a write was refused. */
class SetRefused extends Error {
  constructor(readonly refused: { row: AmendmentRow; why: string } | null = null) {
    super("a member of the set was refused");
  }
}

export function makeAmendments(db: PgDb, relationships: Pick<ReturnType<typeof makeRelationships>, "applyRelationshipWrites" | "relationshipWritesRefusal">) {
  const getStmt = db.prepare("SELECT * FROM policy_amendments WHERE id = ?");
  const pendingForTrustStmt = db.prepare(
    "SELECT * FROM policy_amendments WHERE trust_todo_id = ? AND outcome IS NULL",
  );
  // The amendment the user last accepted on this trust todo: the writes its
  // close_todo checks are in place (AFK-865).
  const acceptedForTrustStmt = db.prepare(
    `SELECT * FROM policy_amendments WHERE trust_todo_id = ? AND outcome = 'accepted'
      ORDER BY answered_at DESC, rowid DESC LIMIT 1`,
  );
  // The amendment the user last answered on this trust todo, whatever they
  // said: what a widening waiting on it hears (AFK-2863).
  const answeredForTrustStmt = db.prepare(
    `SELECT * FROM policy_amendments WHERE trust_todo_id = ? AND outcome IS NOT NULL AND outcome != 'superseded'
      ORDER BY answered_at DESC, rowid DESC LIMIT 1`,
  );
  // The newest amendment drafted on this trust todo, whatever its answer: the set and decision a redraft keeps (AFK-13045).
  const newestForTrustStmt = db.prepare("SELECT * FROM policy_amendments WHERE trust_todo_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1");
  // A waiting amendment's set, decision and tool named again, its text left as it is (AFK-13045, AFK-13479).
  const markSetStmt = db.prepare("UPDATE policy_amendments SET accept_with = ?, decision = ?, tool = ? WHERE id = ? AND outcome IS NULL");
  // The accepted amendments of a product licensing a tool of this name, unspent, answered since then, newest first (AFK-13479).
  const licensingStmt = db.prepare(
    `SELECT * FROM policy_amendments
      WHERE product_id = ? AND tool IS NOT NULL AND tool_spent_at IS NULL AND outcome = 'accepted'
        AND tool::jsonb->>'name' = ? AND answered_at >= ?::timestamptz
      ORDER BY answered_at DESC, rowid DESC`,
  );
  // Its Accept spent on one set_tool (AFK-13479): a claim, so two calls never both spend it.
  const spendToolStmt = db.prepare(`UPDATE policy_amendments SET tool_spent_at = ${NOW}, tool_spent_by = ? WHERE id = ? AND tool_spent_at IS NULL`);
  // The other amendments a set's answer settled with this one (AFK-13045): its History row names the set.
  const answeredWithStmt = db.prepare("UPDATE policy_amendments SET answered_with = ? WHERE id = ?");
  // Every amendment drafted on this trust todo, newest first (AFK-3452).
  const idsForTrustStmt = db.prepare("SELECT id FROM policy_amendments WHERE trust_todo_id = ? ORDER BY created_at DESC, rowid DESC");
  const pendingStmt = db.prepare(
    "SELECT * FROM policy_amendments WHERE product_id = ? AND outcome IS NULL ORDER BY created_at, rowid",
  );
  const untoldStmt = db.prepare(
    `SELECT * FROM policy_amendments
      WHERE product_id = ? AND document_role = ? AND outcome IS NOT NULL AND outcome != 'superseded' AND told_at IS NULL
      ORDER BY answered_at, rowid`,
  );
  const insertStmt = db.prepare(
    `INSERT INTO policy_amendments (id, product_id, trust_todo_id, session_id, old_string, new_string, replace_all, document_role, relationship_writes, creates, rewrites_version, accept_with, decision, tool)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const settleStmt = db.prepare(
    `UPDATE policy_amendments SET outcome = ?, note = ?, answered_by_person_id = ?, answered_by_person_name = ?, answered_at = ${NOW} WHERE id = ? AND outcome IS NULL`,
  );
  const handedStmt = db.prepare(`UPDATE policy_amendments SET handed_at = ${NOW} WHERE id = ? AND handed_at IS NULL`);
  const toldStmt = db.prepare(`UPDATE policy_amendments SET told_at = ${NOW} WHERE id = ? AND told_at IS NULL`);
  const claimToldStmt = db.prepare(
    `UPDATE policy_amendments SET told_at = ${NOW}
      WHERE product_id = ? AND document_role = ? AND outcome IS NOT NULL AND outcome != 'superseded' AND told_at IS NULL
      RETURNING *`,
  );
  // Never one whose trust todo has closed (AFK-9962): its role already acted on the answer.
  const unclaimToldStmt = db.prepare(
    `UPDATE policy_amendments a SET told_at = NULL
      WHERE a.id = ? AND a.told_at = ?::timestamptz
        AND NOT EXISTS (SELECT 1 FROM todos t WHERE t.id = a.trust_todo_id AND t.state = 'closed')`,
  );
  // The version a document's last acceptance stamped (AFK-6983): what a rewrite is drafted against.
  const acceptedVersionStmt = db.prepare("SELECT accepted_version FROM documents WHERE id = ? AND accepted_at IS NOT NULL");
  // The version an Accept wrote: a rewrite's trust todo page links it (AFK-6983), and
  // doc_history names the trust todo on the version (AFK-10238).
  const wroteStmt = db.prepare("UPDATE policy_amendments SET wrote_version = ? WHERE id = ?");
  // Every rewrite of this document still waiting whose version is no longer
  // the accepted one (AFK-6983), settled at once as not written: whatever
  // accepted the document's new version, nothing a rewrite says it replaces
  // stands beside a live Accept. Answered by nobody, so its role hears it.
  const movedRewritesStmt = db.prepare(
    `UPDATE policy_amendments a SET outcome = 'refused', note = ?, answered_at = ${NOW}
       FROM documents d
      WHERE d.id = ? AND d.accepted_at IS NOT NULL AND d.product_id IS NOT NULL
        AND a.product_id = d.product_id AND a.document_role = d.role_job
        AND a.outcome IS NULL AND a.rewrites_version IS NOT NULL
        AND a.rewrites_version IS DISTINCT FROM d.accepted_version
      RETURNING a.id, d.accepted_version`,
  );
  // Every edit of this signed document still waiting on an open trust todo
  // (AFK-10265), with the document as written: never a rewrite, a first
  // draft or a notice, and never one whose trust todo closed under it.
  const waitingEditsStmt = db.prepare(
    `SELECT a.*, d.content AS doc_content, d.title AS doc_title, p.managed AS doc_managed
       FROM documents d
       JOIN products p ON p.id = d.product_id
       JOIN policy_amendments a ON a.product_id = d.product_id AND a.document_role = d.role_job
       JOIN todos t ON t.id = a.trust_todo_id
      WHERE d.id = ? AND d.accepted_at IS NOT NULL
        AND a.outcome IS NULL AND a.rewrites_version IS NULL AND a.creates = 0 AND a.notice_at IS NULL
        AND t.state = 'open'
      ORDER BY a.created_at, a.rowid`,
  );
  // The Ops policy, as `opsPolicyFor` in docs reads it, and its write as
  // `updateDoc` and `setDocAccepted` make it: here so an accept reads,
  // edits and writes it in one transaction (AFK-654).
  const policyStmt = db.prepare(
    `SELECT id, content, accepted_at, accepted_version FROM documents
      WHERE product_id = ? AND role_job = ? AND title = ?
      ORDER BY created_at LIMIT 1`,
  );
  // The accept's write, its version and its edit row, as `updateDoc` and
  // `setDocAccepted` make them, in one statement (AFK-1969): the version is
  // an `accept` naming the person, written by the session that drafted it,
  // and `accepted_version` names it.
  const policyWrite = (id: string, base: string, next: string, writer: string | null, by: Actor | null) =>
    versionedUpdate(
      id,
      "accept",
      `content = @next::text, updated_at = ${NOW}, accepted_at = ${NOW}, accepted_by_person_id = @personId::text, accepted_by_person_name = @personName::text`,
      {},
      { base, next },
      { writer, person: by },
      { accepted: true, edit: "edit" },
    );
  // A first draft's Accept where its document doesn't exist yet (AFK-3547):
  // the document as `createDoc` would make it in its role's tree, written
  // by the session that drafted it, and stamped accepted in the same row,
  // its first version that accept.
  const policyCreate = (productId: string, role: string, title: string, content: string, writer: string | null, by: Actor | null) =>
    versionedCreate(
      `INSERT INTO documents (id, product_id, role_job, title, content, creator_session_id, accepted_at, accepted_by_person_id, accepted_by_person_name, version, accepted_version)
       VALUES (@id, @productId, @role, @title, @content, @writer, ${NOW}, @personId, @personName, 1, 1)
       RETURNING *`,
      { id: randomUUID(), productId, role, title, content },
      { writer, person: by },
      "accept",
    );
  // The newest first draft of this document whose trust todo is still open
  // (AFK-3547), whatever its answer: while one is, the document's first
  // draft is that trust todo's, and nothing drafts another beside it.
  const openFirstDraftStmt = db.prepare(
    `SELECT a.* FROM policy_amendments a JOIN todos t ON t.id = a.trust_todo_id
      WHERE a.product_id = ? AND a.document_role = ? AND a.creates = 1 AND t.state = 'open'
      ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1`,
  );
  // A superseded amendment's slides still asking on a deck: taken off as the
  // presenter's `withdraw_slide` would, so the stage never offers an Accept
  // for text that will not be written.
  const withdrawSlidesStmt = db.prepare(
    `UPDATE demo_slides SET outcome = 'withdrawn', note = ?, answered_at = ${NOW}
      WHERE amendment_id = ? AND (outcome IS NULL OR outcome = 'waiting')`,
  );
  // Its copies still asking on a deck nobody has sat yet, once it is settled
  // anywhere (AFK-685, on AFK-602's word): an amendment accepted in the
  // Inbox leaves no slide offering it again. A held deck's `waiting` slide
  // is that sitting's record, and the slide just answered has its outcome,
  // so neither is touched.
  const withdrawUnheldSlidesStmt = db.prepare(
    `UPDATE demo_slides SET outcome = 'withdrawn', note = ?, answered_at = ${NOW}
      WHERE amendment_id = ? AND (outcome IS NULL OR outcome = 'waiting')
        AND deck_id IN (SELECT id FROM demo_decks WHERE held_at IS NULL)`,
  );

  async function getAmendment(id: string): Promise<PolicyAmendment | null> {
    const row = (await getStmt.get(id)) as AmendmentRow | undefined;
    return row ? amendmentOf(row) : null;
  }

  /** The amendment waiting on this trust todo, if one is. */
  async function pendingAmendmentFor(trustTodoId: string): Promise<PolicyAmendment | null> {
    const row = (await pendingForTrustStmt.get(trustTodoId)) as AmendmentRow | undefined;
    return row ? amendmentOf(row) : null;
  }

  /** The ids of every amendment drafted on this trust todo, newest first, settled ones included (AFK-3452). */
  async function amendmentIdsFor(trustTodoId: string): Promise<string[]> {
    return (await idsForTrustStmt.pluck().all(trustTodoId)) as string[];
  }

  /** The amendment the user last accepted on this trust todo, if any (AFK-865). */
  async function acceptedAmendmentFor(trustTodoId: string): Promise<PolicyAmendment | null> {
    const row = (await acceptedForTrustStmt.get(trustTodoId)) as AmendmentRow | undefined;
    return row ? amendmentOf(row) : null;
  }

  /** The amendment the user last answered on this trust todo, if any: accepted, declined or sent back. */
  async function answeredAmendmentFor(trustTodoId: string): Promise<PolicyAmendment | null> {
    const row = (await answeredForTrustStmt.get(trustTodoId)) as AmendmentRow | undefined;
    return row ? amendmentOf(row) : null;
  }

  /**
   * Trust todo id → the document its newest amendment edits (AFK-2064), for
   * the trust todos among these that carry one: what its hold line and its
   * ref's badge name. One statement whatever the list.
   */
  async function amendedDocumentsOf(trustTodoIds: string[]): Promise<Map<string, AmendedDocument>> {
    if (trustTodoIds.length === 0) return new Map();
    const rows = (await db
      .prepare(
        `SELECT DISTINCT ON (trust_todo_id) * FROM policy_amendments
          WHERE trust_todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          ORDER BY trust_todo_id, created_at DESC, rowid DESC`,
      )
      .all(JSON.stringify([...new Set(trustTodoIds)]))) as AmendmentRow[];
    return new Map(rows.map((r) => [r.trust_todo_id, amendmentOf(r).document]));
  }

  /** Every amendment still waiting on this product, oldest first. */
  /** `listPendingAmendments` for many products in one statement (AFK-721). */
  async function listPendingAmendmentsIn(productIds: string[]): Promise<PolicyAmendment[]> {
    if (productIds.length === 0) return [];
    return ((await db
      .prepare(
        `SELECT * FROM policy_amendments
          WHERE product_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) AND outcome IS NULL
          ORDER BY created_at, rowid`,
      )
      .all(JSON.stringify([...new Set(productIds)]))) as AmendmentRow[]).map(amendmentOf);
  }

  async function listPendingAmendments(productId: string): Promise<PolicyAmendment[]> {
    return ((await pendingStmt.all(productId)) as AmendmentRow[]).map(amendmentOf);
  }

  async function supersede(row: AmendmentRow, why: string): Promise<void> {
    await settleStmt.run("superseded", why, null, null, row.id);
    await withdrawSlidesStmt.run(why, row.id);
  }

  /**
   * Draft an amendment on a trust todo, superseding the one pending there.
   * The caller has checked the edit applies to the policy as it stands.
   */
  async function draftAmendment(args: {
    productId: string;
    trustTodoId: string;
    sessionId: string | null;
    oldString: string;
    newString: string;
    replaceAll: boolean;
    /** The signed document it edits (AFK-1004); the Ops policy where omitted. */
    document?: AmendedDocument;
    /** The relationship writes an Architecture change carries (AFK-2428); none where omitted. */
    relationships?: RelationshipWrite[];
    /** A first draft, creating its document (AFK-3547); an edit where omitted. */
    creates?: boolean;
    /** A rewrite (AFK-6983): the accepted version its whole new text replaces; an edit where omitted. */
    rewrites?: number | null;
    /** The trust todos it is accepted with (AFK-13045); where omitted, those the trust todo's newest amendment named. */
    with?: string[];
    /** The decision it carries (AFK-13045); where omitted, the one the trust todo's newest amendment named. */
    decision?: AmendmentDecision | null;
    /** The tool declaration it licenses (AFK-13479); where omitted, the one the trust todo's newest amendment carried. */
    tool?: LicensedTool | null;
  }): Promise<PolicyAmendment> {
    const id = randomUUID();
    await db.transaction(async () => {
      const before = (await pendingForTrustStmt.get(args.trustTodoId)) as AmendmentRow | undefined;
      const set = await keptSet(args);
      if (before) await supersede(before, "redrafted");
      await insertStmt.run(
        id,
        args.productId,
        args.trustTodoId,
        args.sessionId,
        args.oldString,
        args.newString,
        args.replaceAll ? 1 : 0,
        args.document ?? "ops_manager",
        JSON.stringify(args.relationships ?? []),
        args.creates ? 1 : 0,
        args.rewrites ?? null,
        JSON.stringify(set.with),
        decisionColumn(set.decision),
        toolColumn(set.tool),
      );
    })();
    return (await getAmendment(id))!;
  }

  /**
   * The set, decision and tool a draft names (AFK-13045, AFK-13479), or,
   * where it leaves one out, what the trust todo's newest amendment named,
   * so a redraft keeps them on every path.
   */
  async function keptSet(args: KeptNames): Promise<Pick<PolicyAmendment, "with" | "decision" | "tool">> {
    const newest = (await newestForTrustStmt.get(args.trustTodoId)) as AmendmentRow | undefined;
    const kept = newest ? amendmentOf(newest) : { with: [], decision: null, tool: null };
    return {
      with: args.with ?? kept.with,
      decision: args.decision !== undefined ? args.decision : kept.decision,
      tool: args.tool !== undefined ? args.tool : kept.tool,
    };
  }

  /**
   * Name a waiting amendment's set and decision again, its text as it is
   * (AFK-13045): so the first of two can name the second once it is filed.
   * Null where it no longer waits.
   */
  async function markAmendmentSet(id: string, named: Pick<PolicyAmendment, "with" | "decision" | "tool">): Promise<PolicyAmendment | null> {
    if ((await markSetStmt.run(JSON.stringify(named.with), decisionColumn(named.decision), toolColumn(named.tool), id)).changes === 0) return null;
    return await getAmendment(id);
  }

  /**
   * The accepted amendments of this product licensing a tool of this name
   * whose Accept is unspent and answered at or after `since`, newest first
   * (AFK-13479): what `set_tool` may spend, once the licence's terms hold.
   */
  async function licensingAmendments(productId: string, name: string, since: string): Promise<PolicyAmendment[]> {
    return ((await licensingStmt.all(productId, name, since)) as AmendmentRow[]).map(amendmentOf);
  }

  /** Spend an amendment's Accept on one `set_tool` (AFK-13479): false where a call already spent it. */
  async function spendAmendmentTool(id: string, sessionId: string): Promise<boolean> {
    return (await spendToolStmt.run(sessionId, id)).changes > 0;
  }

  /** The newest first draft of this signed document on an open trust todo, pending or answered (AFK-3547), if one is. */
  async function openFirstDraftFor(productId: string, document: AmendedDocument): Promise<PolicyAmendment | null> {
    const row = (await openFirstDraftStmt.get(productId, document)) as AmendmentRow | undefined;
    return row ? amendmentOf(row) : null;
  }

  /**
   * File a first draft only where none of this document is open (AFK-3547):
   * the check and `file`'s writes, its trust todo and its amendment, in one
   * transaction, which takes the board's lock, so two creates of the same
   * document never both file, and a failed amendment leaves no trust todo
   * behind. Where one is open, nothing is filed and it is handed back.
   */
  async function fileFirstDraftOnce<T>(
    productId: string,
    document: AmendedDocument,
    file: () => Promise<T>,
  ): Promise<{ waiting: PolicyAmendment } | { filed: T }> {
    return await db.transaction(async () => {
      const open = (await openFirstDraftStmt.get(productId, document)) as AmendmentRow | undefined;
      if (open) return { waiting: amendmentOf(open) };
      return { filed: await file() };
    })();
  }

  /** Take a pending amendment off the stage without an answer: its trust todo closed under it. */
  async function supersedeAmendment(id: string, why: string): Promise<void> {
    await db.transaction(async () => {
      const row = (await getStmt.get(id)) as AmendmentRow | undefined;
      if (row && row.outcome === null) await supersede(row, why);
    })();
  }

  /** Record the user's answer, or a refusal, once, and take its unsat slides off. Null where it was already settled. */
  async function settleAmendment(id: string, outcome: Exclude<AmendmentOutcome, "superseded">, note: string | null, by: Actor | null = null): Promise<PolicyAmendment | null> {
    if ((await settleStmt.run(outcome, note, by?.id ?? null, by?.name ?? null, id)).changes === 0) return null;
    await withdrawUnheldSlidesStmt.run(`its amendment was ${outcome}`, id);
    return getAmendment(id);
  }

  /** Stamp an amendment handed to a deck, once (AFK-654): false where another hand-off stamped it first. */
  async function markAmendmentHanded(id: string): Promise<boolean> {
    return (await handedStmt.run(id)).changes > 0;
  }

  /** Undo a hand-off claim whose slide was never added (AFK-654), so the next deck takes it. */
  async function markAmendmentUnhanded(id: string): Promise<void> {
    await db.prepare("UPDATE policy_amendments SET handed_at = NULL WHERE id = ?").run(id);
  }

  /** The version this document's acceptance stamped, or null where it isn't accepted (AFK-6983). */
  async function acceptedVersionOf(docId: string): Promise<number | null> {
    return ((await acceptedVersionStmt.get(docId)) as { accepted_version: number | null } | undefined)?.accepted_version ?? null;
  }

  /**
   * Settle every waiting rewrite of this document drafted against a version
   * that is no longer the accepted one (AFK-6983), as `refused`, at once:
   * called by whatever stamps a signed document accepted. Returns the ids
   * it settled.
   */
  async function settleMovedRewrites(docId: string): Promise<string[]> {
    const rows = (await movedRewritesStmt.all(movedNote, docId)) as { id: string; accepted_version: number | null }[];
    for (const r of rows) await withdrawUnheldSlidesStmt.run("its amendment was refused", r.id);
    return rows.map((r) => r.id);
  }

  /**
   * Settle every edit of this signed document still waiting on an open trust
   * todo that no longer applies to it as written (AFK-10265), as `refused`,
   * answered by nobody, with why: called beside `settleMovedRewrites` by
   * whatever writes a signed document, so its role hears it through the
   * usual tell rather than at a person's Accept. Returns the ids it settled.
   */
  async function settleStaleEdits(docId: string, check: StaleEditCheck): Promise<string[]> {
    return await db.transaction(async () => {
      const rows = (await waitingEditsStmt.all(docId)) as (AmendmentRow & { doc_content: string; doc_title: string; doc_managed: boolean | null })[];
      const settled: string[] = [];
      for (const r of rows) {
        // Only the signed document itself: a role's other documents share its role_job.
        if (r.doc_title !== signedDocTitle(r.document_role as AmendedDocument, r.doc_managed !== false)) continue;
        const why = check(r.doc_content, { oldString: r.old_string, newString: r.new_string, replaceAll: r.replace_all === 1 });
        if (why !== null && (await settleAmendment(r.id, "refused", `${STALE_EDIT_NOTE}: ${why}`))) settled.push(r.id);
      }
      return settled;
    })();
  }

  /** Answered amendments the ops manager has not yet been handed, oldest first. */
  async function listUntoldAmendments(productId: string, document: AmendedDocument = "ops_manager"): Promise<PolicyAmendment[]> {
    return ((await untoldStmt.all(productId, document)) as AmendmentRow[]).map(amendmentOf);
  }

  async function markAmendmentTold(id: string): Promise<void> {
    await toldStmt.run(id);
  }

  /**
   * Claim every answered amendment the ops manager has not been handed as
   * told, in one statement, oldest first (AFK-654): two answers landing at
   * once each tell only what they claimed, never the same one twice.
   */
  async function claimUntoldAmendments(productId: string, document: AmendedDocument = "ops_manager"): Promise<PolicyAmendment[]> {
    const rows = (await claimToldStmt.all(productId, document)) as AmendmentRow[];
    return rows.map(amendmentOf).sort((a, b) => (a.answeredAt ?? "").localeCompare(b.answeredAt ?? "") || a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * Undo a claim of these amendments where each still reads `toldAt`, the
   * time the claim wrote (AFK-8435): the role never heard them, so they wait
   * to be told again, and a later claim of the same rows is left alone, as
   * is one whose trust todo has since closed (AFK-9962). How many went back.
   */
  async function unclaimAmendmentsTold(ids: readonly string[], toldAt: string): Promise<number> {
    let changed = 0;
    for (const id of ids) changed += (await unclaimToldStmt.run(id, toldAt)).changes;
    return changed;
  }

  /**
   * Accept an amendment (AFK-654): read the policy, edit it, write it and
   * settle the amendment in one transaction, so two accepts close together
   * each edit what the other wrote rather than both editing the same body
   * and the second losing the first. `edit` decides from the policy as it
   * stands — and, refusing, its reason is settled as `refused`. Null where
   * the amendment was already settled.
   */
  async function acceptAmendment(
    id: string,
    note: string | null,
    edit: (policy: PolicyForAccept | null, amendment: PolicyAmendment) => PolicyEdit,
    by: Actor | null = null,
    /** Whether each other waiting edit still applies once this one is written (AFK-10265). */
    stale: StaleEditCheck | null = null,
  ): Promise<PolicyAmendment | null> {
    return db.transaction(async () => {
      const row = (await getStmt.get(id)) as AmendmentRow | undefined;
      if (!row || row.outcome !== null) return null;
      const wrote = await writeAccepted(row, edit, by);
      if ("error" in wrote) return await settleAmendment(id, "refused", wrote.error, by);
      const accepted = await settleAmendment(id, "accepted", note, by);
      // Any rewrite waiting on the version this replaced can no longer be written (AFK-6983),
      // nor any edit of the text this rewrote (AFK-10265).
      if (wrote.docId) await settleAfterWrite(wrote.docId, stale);
      return accepted;
    })();
  }

  /**
   * A set's Accept (AFK-13045): every member written in the order given, each
   * on the text the one before left and each under its own guard, in one
   * transaction, or none. Where any member's write is refused, every write is
   * rolled back and each member settles `refused` with `refusedNote`'s words. The rewrites and edits left stale are
   * settled once, after the last write, and never a member of the set. Null
   * where any member no longer waits, with nothing written.
   */
  async function acceptAmendmentSet(
    ids: readonly string[],
    edit: (policy: PolicyForAccept | null, amendment: PolicyAmendment) => PolicyEdit,
    /** The person's line, who answered, and whether each other edit waiting on a document still applies once the set is written, by the document (AFK-10265). */
    { note, by, stale }: { note: string | null; by: Actor | null; stale: (document: AmendedDocument) => StaleEditCheck | null },
    /** Each member's note where one was refused: the refused member's own reason, and the others' words naming it. */
    refusedNote: (member: PolicyAmendment, refused: PolicyAmendment, why: string) => string,
  ): Promise<PolicyAmendment[] | null> {
    return db.transaction(async () => {
      const rows = (await Promise.all(ids.map(async (id) => (await getStmt.get(id)) as AmendmentRow | undefined))).filter((r) => r !== undefined);
      if (rows.length !== ids.length || rows.some((r) => r.outcome !== null)) return null;
      const wrote = await writeEvery(rows, note, edit, by);
      if ("refused" in wrote) {
        const { row, why } = wrote.refused;
        for (const r of rows) await settleAmendment(r.id, "refused", refusedNote(amendmentOf(r), amendmentOf(row), why), by);
      } else {
        for (const [doc, document] of wrote.docs) await settleAfterWrite(doc, stale(document));
      }
      await markAnsweredTogether(ids);
      return (await Promise.all(ids.map(getAmendment))).filter((a) => a !== null);
    })();
  }

  /**
   * A set's Decline or Change it… (AFK-13045): every member settled with the
   * person's line, in one transaction, or none where any no longer waits.
   */
  async function settleAmendmentSet(ids: readonly string[], outcome: "rejected" | "redirected", note: string | null, by: Actor | null): Promise<PolicyAmendment[] | null> {
    return db.transaction(async () => {
      const settled: PolicyAmendment[] = [];
      for (const id of ids) {
        const s = await settleAmendment(id, outcome, note, by);
        if (!s) throw new SetRefused();
        settled.push(s);
      }
      await markAnsweredTogether(ids);
      return (await Promise.all(ids.map(getAmendment))).filter((a) => a !== null);
    })().catch((e) => {
      if (e instanceof SetRefused) return null;
      throw e;
    });
  }

  /** Each member of a set just answered names the others (AFK-13045). */
  async function markAnsweredTogether(ids: readonly string[]): Promise<void> {
    if (ids.length < 2) return;
    for (const id of ids) await answeredWithStmt.run(JSON.stringify(ids.filter((other) => other !== id)), id);
  }

  /**
   * Every member of a set written and settled accepted in order, inside a
   * savepoint, so one member's refusal takes back every write before it
   * (AFK-13045): the documents written, by their role, or the member refused
   * and why.
   */
  async function writeEvery(
    rows: AmendmentRow[],
    note: string | null,
    edit: (policy: PolicyForAccept | null, amendment: PolicyAmendment) => PolicyEdit,
    by: Actor | null,
  ): Promise<{ docs: Map<string, AmendedDocument> } | { refused: { row: AmendmentRow; why: string } }> {
    const docs = new Map<string, AmendedDocument>();
    try {
      await db.transaction(async () => {
        for (const row of rows) {
          const wrote = await writeAccepted(row, edit, by);
          if ("error" in wrote) throw new SetRefused({ row, why: wrote.error });
          if (wrote.docId) docs.set(wrote.docId, amendedDocumentOf(row.document_role));
          await settleAmendment(row.id, "accepted", note, by);
        }
      })();
    } catch (e) {
      if (e instanceof SetRefused && e.refused) return { refused: e.refused };
      throw e;
    }
    return { docs };
  }

  /** What a signed document's new version leaves unwritable (AFK-6983, AFK-10265): the rewrites drafted on the version before, and the edits that no longer apply. */
  async function settleAfterWrite(docId: string, stale: StaleEditCheck | null): Promise<void> {
    await settleMovedRewrites(docId);
    if (stale) await settleStaleEdits(docId, stale);
  }

  /**
   * One waiting amendment's write, inside its Accept's transaction (AFK-654):
   * the document read, edited and written, and its relationships recorded,
   * or why not. Settles nothing: its caller does. The document it wrote, or
   * null where a first draft made it.
   */
  async function writeAccepted(
    row: AmendmentRow,
    edit: (policy: PolicyForAccept | null, amendment: PolicyAmendment) => PolicyEdit,
    by: Actor | null,
  ): Promise<{ docId: string | null } | { error: string }> {
    // The ops manager's document is its Working agreement on an unmanaged product (AFK-2654).
    const managed = ((await db.prepare("SELECT managed FROM products WHERE id = ?").get(row.product_id)) as { managed: boolean | null } | undefined)?.managed !== false;
    const title = signedDocTitle(row.document_role as AmendedDocument, managed)!;
    const policy = (await policyStmt.get(row.product_id, row.document_role, title)) as
      | { id: string; content: string; accepted_at: string | null; accepted_version: number | null }
      | undefined;
    const edited = edit(policy ? { id: policy.id, content: policy.content, acceptedAt: policy.accepted_at, acceptedVersion: policy.accepted_version } : null, amendmentOf(row));
    if ("error" in edited) return edited;
    // An Architecture change's relationships are accepted with its text (AFK-2428), or neither is:
    // who may record each is decided again here, since a provider's architect may have come on since.
    const writes = amendmentOf(row).relationships;
    const refusal = writes.length > 0 ? await relationships.relationshipWritesRefusal(writes, row.product_id) : null;
    if (refusal) return { error: refusal };
    if (!policy) {
      // A first draft's document, made by its Accept (AFK-3547): `edit` lets one through only where it creates.
      const create = policyCreate(row.product_id, row.document_role, title, edited.content, row.session_id, by);
      await db.prepare(create.sql).get(create.params);
      await wroteStmt.run(1, row.id);
      return { docId: null };
    }
    // The write lands only on the text the edit was made from: a write
    // outside a transaction that moved it since the read fails the accept,
    // and the transaction writes nothing, rather than overwrite what moved.
    const write = policyWrite(policy.id, policy.content, edited.content, row.session_id, by);
    const written = (await db.prepare(write.sql).get(write.params)) as { accepted_version: number | null } | undefined;
    if (!written) {
      throw new Error("the document changed while the amendment was accepted, so nothing was written: answer it again");
    }
    if (writes.length > 0) await relationships.applyRelationshipWrites(writes, row.product_id, row.id, by);
    await wroteStmt.run(written.accepted_version, row.id);
    return { docId: policy.id };
  }

  /**
   * The text a notice's write or an Undo puts in, and the versions they
   * write (AFK-7227): an edit with no person's Accept, so the document keeps
   * its accepted stamp but names nobody as accepting it; an Undo names the
   * person who gave it, as an Accept does.
   */
  const noticeDocWrite = (id: string, kind: "notice" | "undo", base: string, next: string, writer: string | null, by: Actor | null) =>
    versionedUpdate(
      id,
      kind,
      `content = @next::text, updated_at = ${NOW}, accepted_at = ${NOW}, accepted_by_person_id = @personId::text, accepted_by_person_name = @personName::text`,
      {},
      { base, next },
      { writer, person: by },
      { accepted: true, edit: "edit" },
    );
  const insertNoticeStmt = db.prepare(
    `INSERT INTO policy_amendments (id, product_id, trust_todo_id, session_id, old_string, new_string, replace_all, document_role,
       outcome, answered_at, told_at, wrote_version, notice_at, notice_judged, notice_before, notice_after)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'accepted', ${NOW}, ${NOW}, ?, ${NOW}, ?, ?, ?)`,
  );
  // Its row in the Inbox's History (AFK-7227): arrived and gone as it is written, since it never waits on anyone.
  const noticeStayStmt = db.prepare(
    `INSERT INTO inbox_stays (id, key, arrived_at, gone_at, row) VALUES (?, ?, ${NOW}, ${NOW}, ?)`,
  );
  const undoneStmt = db.prepare(
    `UPDATE policy_amendments SET undone_at = ${NOW}, undone_by_person_id = ?, undone_by_person_name = ?, undone_note = ?, undone_version = ?, told_at = NULL
      WHERE id = ? AND undone_at IS NULL`,
  );
  const noticeOpenedStmt = db.prepare(`UPDATE policy_amendments SET notice_opened_at = ${NOW} WHERE id = ? AND notice_at IS NOT NULL AND notice_opened_at IS NULL`);
  // A waiting amendment's first open by a person who may answer it (AFK-14600): once, never overwritten.
  const openedStmt = db.prepare(
    `UPDATE policy_amendments SET opened_at = ${NOW}, opened_by_person_id = ?
      WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value) AND outcome IS NULL AND opened_at IS NULL`,
  );
  const unreadNoticesStmt = db.prepare(
    "SELECT id, product_id FROM policy_amendments WHERE notice_at IS NOT NULL AND notice_opened_at IS NULL ORDER BY notice_at, rowid",
  );

  /**
   * Write a narrowing as a notice (AFK-7227): the edit, its amendment
   * recorded as written with nobody's Accept, its version, and its History
   * row, in one transaction, so it never waits in the Inbox for a moment.
   * `edit` decides the text from the document as it reads it, the Security
   * standard or the Ops policy (AFK-13648); a refusal is thrown, and
   * nothing is written.
   */
  async function writeNotice(args: {
    productId: string;
    document: NoticeDocument;
    trustTodoId: string;
    sessionId: string | null;
    oldString: string;
    newString: string;
    judged: string;
    before: string;
    after: string;
    edit: (policy: PolicyForAccept | null) => PolicyEdit;
    /** The History row's item, without its key, which is the amendment's. */
    row: (id: string) => string;
    /** Whether each waiting edit still applies once the notice is written (AFK-10265). */
    stale?: StaleEditCheck;
  }): Promise<PolicyAmendment> {
    const id = randomUUID();
    await db.transaction(async () => {
      const title = signedDocTitle(args.document, true)!;
      const policy = (await policyStmt.get(args.productId, args.document, title)) as
        | { id: string; content: string; accepted_at: string | null; accepted_version: number | null }
        | undefined;
      const edited = args.edit(policy ? { id: policy.id, content: policy.content, acceptedAt: policy.accepted_at, acceptedVersion: policy.accepted_version } : null);
      if ("error" in edited) throw new Error(edited.error);
      const write = noticeDocWrite(policy!.id, "notice", policy!.content, edited.content, args.sessionId, null);
      const written = (await db.prepare(write.sql).get(write.params)) as { accepted_version: number | null } | undefined;
      if (!written) throw new Error(`the ${NOTICE_WORDS[args.document].document} changed while the notice was written, so nothing was written`);
      await insertNoticeStmt.run(id, args.productId, args.trustTodoId, args.sessionId, args.oldString, args.newString, args.document, written.accepted_version, args.judged, args.before, args.after);
      await noticeStayStmt.run(randomUUID(), `notice:${id}`, args.row(id));
      // Any rewrite waiting on the version this replaced can no longer be written (AFK-6983),
      // nor any edit of the text this rewrote (AFK-10265).
      await settleMovedRewrites(policy!.id);
      if (args.stale) await settleStaleEdits(policy!.id, args.stale);
    })();
    return (await getAmendment(id))!;
  }

  /**
   * A person's Undo of a notice (AFK-7227): `undo` decides the text from the
   * standard as it reads it, the old lines back in place of the new, and the
   * write, its version naming the person, and the record are one
   * transaction. The amendment is untold again, so its role hears the
   * reason. Why it can't be, where it isn't a notice, was undone already, or
   * `undo` refuses.
   */
  async function undoNotice(
    id: string,
    by: Actor | null,
    note: string,
    undo: (content: string, notice: AmendmentNotice) => PolicyEdit,
    /** Whether each waiting edit still applies once the Undo is written (AFK-10265). */
    stale: StaleEditCheck | null = null,
  ): Promise<PolicyAmendment | { error: string }> {
    return await db.transaction(async (): Promise<PolicyAmendment | { error: string }> => {
      const row = (await getStmt.get(id)) as AmendmentRow | undefined;
      const a = row ? amendmentOf(row) : null;
      if (!a?.notice) return { error: "that is not a notice" };
      if (a.notice.undone) return { error: "that notice was undone already" };
      const title = signedDocTitle(a.document, true)!;
      const policy = (await policyStmt.get(a.productId, a.document, title)) as { id: string; content: string } | undefined;
      if (!policy) return { error: "the document it changed is gone" };
      const edited = undo(policy.content, a.notice);
      if ("error" in edited) return edited;
      const write = noticeDocWrite(policy.id, "undo", policy.content, edited.content, null, by);
      const written = (await db.prepare(write.sql).get(write.params)) as { accepted_version: number | null } | undefined;
      if (!written) throw new Error("the document changed while it was undone, so nothing was written: undo it again");
      await undoneStmt.run(by?.id ?? null, by?.name ?? null, note, written.accepted_version, id);
      await settleMovedRewrites(policy.id);
      if (stale) await settleStaleEdits(policy.id, stale);
      return (await getAmendment(id))!;
    })();
  }

  /** Stamp a notice opened, once (AFK-7227): false where it isn't one, or was opened already. */
  async function markNoticeOpened(id: string): Promise<boolean> {
    return (await noticeOpenedStmt.run(id)).changes > 0;
  }

  /**
   * Stamp these waiting amendments opened by this person (AFK-14600): each
   * one nobody opened yet, and none answered. How many it stamped.
   */
  async function markAmendmentsOpened(ids: readonly string[], personId: string | null): Promise<number> {
    if (ids.length === 0) return 0;
    return (await openedStmt.run(personId, JSON.stringify([...new Set(ids)]))).changes;
  }

  /** Every notice nobody has opened, oldest first (AFK-7227): what History's "N new" counts. */
  async function listUnreadNotices(): Promise<{ id: string; productId: string }[]> {
    return ((await unreadNoticesStmt.all()) as { id: string; product_id: string }[]).map((r) => ({ id: r.id, productId: r.product_id }));
  }

  /** These amendments, by id, in one statement (AFK-7227): History's notice rows. */
  async function amendmentsByIds(ids: string[]): Promise<Map<string, PolicyAmendment>> {
    if (ids.length === 0) return new Map();
    const rows = (await db
      .prepare("SELECT * FROM policy_amendments WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value)")
      .all(JSON.stringify([...new Set(ids)]))) as AmendmentRow[];
    return new Map(rows.map((r) => [r.id, amendmentOf(r)]));
  }

  /**
   * The amendments a redraft replaced on these trust todos since then, newest
   * first (AFK-13479): what a redraft's Inbox item stands in for. A draft
   * refused because its document moved counts too (AFK-14537), since the
   * redraft that follows is the same act.
   */
  async function replacedSince(trustTodoIds: string[], since: string): Promise<string[]> {
    if (trustTodoIds.length === 0) return [];
    return (await db
      .prepare(
        `SELECT id FROM policy_amendments
          WHERE trust_todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) AND answered_at >= ?::timestamptz
            AND (outcome = 'superseded' OR (outcome = 'refused' AND EXISTS (SELECT 1 FROM json_array_elements_text(?::json) AS m WHERE starts_with(note, m))))
          ORDER BY answered_at DESC, rowid DESC`,
      )
      .pluck()
      .all(JSON.stringify([...new Set(trustTodoIds)]), since, JSON.stringify(MOVED_REFUSALS))) as string[];
  }

  return {
    getAmendment,
    pendingAmendmentFor,
    amendmentIdsFor,
    openFirstDraftFor,
    fileFirstDraftOnce,
    acceptedAmendmentFor,
    answeredAmendmentFor,
    listPendingAmendments,
    listPendingAmendmentsIn,
    amendedDocumentsOf,
    draftAmendment,
    supersedeAmendment,
    settleAmendment,
    markAmendmentHanded,
    markAmendmentUnhanded,
    listUntoldAmendments,
    markAmendmentTold,
    claimUntoldAmendments,
    unclaimAmendmentsTold,
    acceptAmendment,
    acceptAmendmentSet,
    settleAmendmentSet,
    markAmendmentSet,
    settleMovedRewrites,
    settleStaleEdits,
    acceptedVersionOf,
    writeNotice,
    undoNotice,
    markNoticeOpened,
    markAmendmentsOpened,
    listUnreadNotices,
    amendmentsByIds,
    replacedSince,
    licensingAmendments,
    spendAmendmentTool,
  };
}

/** What a draft names, each left out where it keeps what the trust todo's newest amendment named. */
interface KeptNames {
  trustTodoId: string;
  with?: string[];
  decision?: AmendmentDecision | null;
  tool?: LicensedTool | null;
}
