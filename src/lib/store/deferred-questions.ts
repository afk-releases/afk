import type { PgDb } from "./connection";
import { randomUUID } from "node:crypto";
import { CARD_ANSWERS, HELD_FOR_ORIGIN, type DeferredQuestion, type HeldForOrigin, type InterruptKind, type StoredCommand, type StoredProposal, type DesignPin, type StagedSubject, designPinOf } from "../domain/cards";
import { ROLE_JOBS, type Actor, type RoleJob } from "../domain/jobs";
import { isAskWall } from "../walls";
import { CARD_CLAIM_LOST } from "../stored-card";

/**
 * Questions stored for a user who is not in the asker's conversation
 * (AFK-528, part 4 of AFK-522's plan; migration 75): a question that would
 * have put a card in front of them is written here instead, as its card had
 * it, and drawn as a stored card in the Inbox (AFK-588). Until AFK-1905 the
 * platform also handed some to a sitting's deck as question slides.
 *
 * Rows are never deleted: an answered one is the record of what the user
 * said, and of whether the Do was told. A question whose todo closes before
 * the sitting reaches it is withdrawn, and so is any slide still asking it.
 *
 * An exploration's question (AFK-530; migration 76) has no todo: it is keyed
 * on the session alone, and withdrawn when the user ends that exploration by
 * hand.
 *
 * A question held for a role that couldn't be reached (AFK-555; migration 81)
 * is a row here too, marked `held_for`: the Do parks on it and the role's
 * answer revives it, as the user's does a sitting's. It is never the
 * sitting's, so every read below that serves the sitting skips it, and the
 * held reads serve it alone.
 *
 * So is a question that sat with the todo's origin, or a role, past
 * `ROUTE_PARK_MS` (AFK-589): held for that session, delivered to it from the
 * start, so the Do can park while it still answers. Where that session is
 * not a role, `held_for` is `'origin'`. Where that role is another
 * product's (AFK-2383; migration 128), `held_on` names its product, so it is
 * that product's role a re-held row waits for. Where that role is the
 * todo's filer, reached as its origin rather than by the hop past it
 * (AFK-4718), `held_origin` is 1, so what it sends on goes past it when the
 * Do asks again, as an origin's that is no role does.
 *
 * An exploration, a pass or a role asking through `afk-tool` (AFK-7627)
 * holds its routed batch for the role at once, a row with no todo, keyed
 * on its session as its stored cards are, and told to it as a message.
 *
 * Since AFK-588 a question is written here on every product, sitting or
 * not, whenever its card would have been raised in a turn the user did not
 * start. Only a product that holds a sitting hands it to a deck; on any
 * other it is drawn as a card where today's card draws (`storedCards`). The
 * ops manager's interruption (migration 85) is drawn as a card everywhere.
 */

interface QuestionRow {
  id: string;
  product_id: string | null;
  client_id: string | null;
  todo_id: string | null;
  session_id: string;
  question: string;
  header: string | null;
  multi_select: number;
  options: string;
  forwarded_by: string | null;
  why: string | null;
  canvas_url: string | null;
  design_id: string | null;
  design_version: number | null;
  design_board: string | null;
  has_image: number;
  created_at: string;
  handed_at: string | null;
  labels: string | null;
  typed: string | null;
  answered_at: string | null;
  person: string | null;
  person_id: string | null;
  person_name: string | null;
  pressed_by?: string | null;
  told_at: string | null;
  told_to: string | null;
  heard_at: string | null;
  withdrawn_at: string | null;
  held_for: string | null;
  held_on: string | null;
  held_origin: number | null;
  delivered_to: string | null;
  delivered_at: string | null;
  role_forwarded: number;
  interrupt: string | null;
  hand: string | null;
  batch_id: string | null;
  position: number | null;
  awaits_premise: number;
  withdrawn_reason: string | null;
  command: string | null;
  card: string | null;
  card_used_at: string | null;
  card_claim: string | null;
  certifies: string | null;
  subject: string | null;
  subject_asked_of: string | null;
  to_person_id: string | null;
  to_person_name: string | null;
  item_key: string | null;
}

/** A stored hand (AFK-566), read back only where it still names a wall. */
function handOf(json: string | null): DeferredQuestion["hand"] {
  if (!json) return null;
  try {
    const h = JSON.parse(json) as { wall?: unknown; why?: unknown; tried?: unknown };
    return isAskWall(h.wall) ? { wall: h.wall, why: String(h.why ?? ""), tried: String(h.tried ?? "") } : null;
  } catch {
    return null;
  }
}

function questionOf(r: QuestionRow): DeferredQuestion {
  return {
    id: r.id,
    productId: r.product_id,
    clientId: r.client_id,
    todoId: r.todo_id,
    sessionId: r.session_id,
    question: r.question,
    header: r.header,
    multiSelect: r.multi_select === 1,
    options: JSON.parse(r.options) as DeferredQuestion["options"],
    forwardedBy: r.forwarded_by,
    why: r.why,
    canvasUrl: r.canvas_url,
    design: designPinOf(r.design_id, r.design_version, r.design_board),
    hasImage: r.has_image === 1,
    createdAt: r.created_at,
    handedAt: r.handed_at,
    labels: r.labels === null ? null : (JSON.parse(r.labels) as string[]),
    typed: r.typed,
    answeredAt: r.answered_at,
    person: r.person,
    answeredBy: r.person_id ? { id: r.person_id, name: r.person_name ?? "" } : null,
    ...(r.pressed_by ? { pressedBy: r.pressed_by } : {}),
    toldAt: r.told_at,
    toldTo: r.told_to,
    heardAt: r.heard_at,
    withdrawnAt: r.withdrawn_at,
    heldFor: r.held_for as RoleJob | HeldForOrigin | null,
    heldOn: r.held_on,
    heldOrigin: r.held_origin === 1,
    deliveredTo: r.delivered_to,
    deliveredAt: r.delivered_at,
    roleForwarded: r.role_forwarded === 1,
    interrupt: r.interrupt as InterruptKind | null,
    hand: handOf(r.hand),
    batchId: r.batch_id,
    position: r.position === null ? null : Number(r.position),
    awaitsPremise: r.awaits_premise === 1,
    withdrawnReason: r.withdrawn_reason,
    command: commandOf(r.command),
    card: cardOf(r.card),
    cardUsedAt: r.card_used_at,
    cardClaim: r.card_claim,
    certifies: r.certifies,
    subject: subjectOf(r.subject),
    subjectAskedOf: r.subject_asked_of,
    toPerson: r.to_person_id ? { id: r.to_person_id, name: r.to_person_name ?? "" } : null,
    itemKey: r.item_key,
  };
}

/** A staged question's subject (AFK-1231), read back only where it still names something to watch. */
function subjectOf(json: string | null): StagedSubject | null {
  if (!json) return null;
  try {
    const s = JSON.parse(json) as Partial<StagedSubject>;
    const paths = Array.isArray(s.paths)
      ? s.paths.filter((p) => p && typeof p.repo === "string" && typeof p.path === "string")
          .map((p) => ({ repo: p.repo, path: p.path, base: typeof p.base === "string" ? p.base : null }))
      : [];
    const ref = typeof s.ref === "string" ? s.ref : null;
    const todoId = typeof s.todoId === "string" ? s.todoId : null;
    const proposalId = typeof s.proposalId === "string" ? s.proposalId : null;
    const designId = typeof s.designId === "string" ? s.designId : null;
    if (!(ref || todoId || paths.length > 0 || proposalId || designId)) return null;
    return { ref, todoId, paths, ...(proposalId ? { proposalId } : {}), ...(designId ? { designId } : {}) };
  } catch {
    return null;
  }
}

/** A stored command (AFK-890), read back only where it still carries one to place. */
function commandOf(json: string | null): StoredCommand | null {
  if (!json) return null;
  try {
    const c = JSON.parse(json) as Partial<StoredCommand>;
    if (typeof c.command !== "string" || typeof c.productId !== "string") return null;
    return {
      title: String(c.title ?? ""),
      why: String(c.why ?? ""),
      command: c.command,
      ...(typeof c.repo === "string" ? { repo: c.repo } : {}),
      ...(typeof c.cursor === "number" ? { cursor: c.cursor } : {}),
      productId: c.productId,
      ref: typeof c.ref === "string" ? c.ref : null,
      // Why it is the user's, and what was tried (AFK-7220): absent on a row stored before them.
      ...(typeof c.whyYours === "string" ? { whyYours: c.whyYours } : {}),
      ...(typeof c.tried === "string" ? { tried: c.tried } : {}),
      // The step after the run, and whether a paste is wanted (AFK-6414): absent on a row stored before them.
      ...(typeof c.then === "string" ? { then: c.then } : {}),
      ...(c.pasteBack === true ? { pasteBack: true } : {}),
    };
  } catch {
    return null;
  }
}

/** A stored proposal (AFK-891), read back only where it still names its card. */
function cardOf(json: string | null): StoredProposal | null {
  if (!json) return null;
  try {
    const c = JSON.parse(json) as Partial<StoredProposal>;
    if (typeof c.tool !== "string" || !c.proposal || typeof c.proposal !== "object") return null;
    return { tool: c.tool, proposal: c.proposal };
  } catch {
    return null;
  }
}

const NOW = "statement_timestamp()";

/**
 * A stored batch shows only its head until its premise holds (AFK-1581): a
 * question after the first waits, held with its batch, while any question
 * before it is unanswered, since it assumed the recommended answer to the one
 * before. It is not listed, counted, staged or answerable until then. A
 * recommended answer opens the next; one against the recommendation drops
 * the rest unseen (`answerInChain`), and withdrawing a question withdraws
 * those held behind it.
 */
const AWAITS_PREMISE = `(batch_id IS NOT NULL AND EXISTS (SELECT 1 FROM deferred_questions p
  WHERE p.batch_id = deferred_questions.batch_id AND p.position < deferred_questions.position AND p.answered_at IS NULL))::int`;

/** Every column but the picture's bytes, which only `deferredQuestionImage` reads. */
const COLUMNS = `id, product_id, client_id, todo_id, session_id, question, header, multi_select, options,
  forwarded_by, why, canvas_url, design_id, design_version, design_board, (image_bytes IS NOT NULL)::int AS has_image, created_at, handed_at,
  labels, typed, answered_at, person, person_id, person_name, pressed_by, told_at, told_to, heard_at, withdrawn_at, held_for, held_on, held_origin, delivered_to, delivered_at, role_forwarded, interrupt, hand,
  batch_id, position, ${AWAITS_PREMISE} AS awaits_premise, withdrawn_reason, command, card, card_used_at, card_claim, certifies, subject, subject_asked_of, to_person_id, to_person_name, item_key`;

/**
 * A stored batch is a chain (AFK-761): its answers wait to be told until
 * nothing in it is still open, so the asker resumes once per batch. A row
 * stored before batches is a batch of one.
 */
const BATCH_SETTLED = `(batch_id IS NULL OR NOT EXISTS (SELECT 1 FROM deferred_questions o
  WHERE o.batch_id = deferred_questions.batch_id AND o.answered_at IS NULL AND o.withdrawn_at IS NULL))`;

/** A row whose answers are given, settled with their batch, and not yet told: what both `owesAnswersSql` and `todosOwedAnswers` read as owed. */
const OWED_UNTOLD = `answered_at IS NOT NULL AND told_at IS NULL AND ${BATCH_SETTLED}`;

/**
 * Does the todo in `todoColumn` owe its Do answers it has not been told: the
 * user's or a holder's, settled with their batch? `todosOwedAnswers` as a
 * condition, for `listDueRests`, where owed answers revive a Do past its
 * open needs (AFK-8319).
 */
export function owesAnswersSql(todoColumn: string): string {
  return `EXISTS (SELECT 1 FROM deferred_questions
                   WHERE deferred_questions.todo_id = ${todoColumn} AND ${OWED_UNTOLD})`;
}

/**
 * Whose stored cards a read takes in: this todo's Do's or this session's,
 * and with `role`, every todo-less card any session of that role on that
 * product stored (AFK-2784), since a role is one asker across its sessions
 * (`sameAsker` in asker.ts).
 */
export interface CardsBy {
  todoId: string | null;
  sessionId: string;
  /** The role's jobs, as `roleJobsOf` (asker.ts) gives them: a pass's beside its role's. A product session's `mode` is its job (`productJobOf`). */
  role?: { productId: string; jobs: string[] } | null;
}

const roleArgs = (by: CardsBy) => [by.role?.productId ?? null, by.role?.productId ?? null, JSON.stringify(by.role?.jobs ?? [])];

export function makeDeferredQuestions(db: PgDb) {
  const getStmt = db.prepare(`SELECT ${COLUMNS} FROM deferred_questions WHERE id = ?`);
  const openStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE product_id = ? AND answered_at IS NULL AND withdrawn_at IS NULL
      AND held_for IS NULL
      ORDER BY created_at, rowid`,
  );
  const openEverywhereStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE answered_at IS NULL AND withdrawn_at IS NULL AND held_for IS NULL
      ORDER BY created_at, rowid`,
  );
  const openForTodoStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE todo_id = ? AND answered_at IS NULL AND withdrawn_at IS NULL
      AND held_for IS NULL
      ORDER BY created_at, rowid`,
  );
  const untoldForTodoStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE todo_id = ? AND answered_at IS NOT NULL AND told_at IS NULL
      AND held_for IS NULL AND ${BATCH_SETTLED}
      ORDER BY answered_at, rowid`,
  );
  const toldToStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE todo_id = ? AND told_to = ? AND answered_at IS NOT NULL AND told_at IS NOT NULL
      ORDER BY answered_at, rowid`,
  );
  const openForSessionStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE session_id = ? AND answered_at IS NULL AND withdrawn_at IS NULL
      AND held_for IS NULL
      ORDER BY created_at, rowid`,
  );
  const untoldForSessionStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE session_id = ? AND answered_at IS NOT NULL AND told_at IS NULL
      AND held_for IS NULL AND ${BATCH_SETTLED}
      ORDER BY answered_at, rowid`,
  );
  const cardsSinceStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE product_id = ? AND card IS NOT NULL AND created_at > ?
      ORDER BY created_at, rowid`,
  );
  const deliveryAsksStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE product_id = ? AND created_at >= ? AND created_at <= ?
        AND ((card IS NOT NULL AND card::json->'proposal'->>'kind' = 'delivery' AND card::json->'proposal'->>'target' = ?)
          OR (card IS NULL AND (strpos(lower(question), ?) > 0 OR strpos(lower(coalesce(header, '')), ?) > 0)))
      ORDER BY created_at, rowid`,
  );
  const byTextStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE product_id = ? AND question = ?
      ORDER BY created_at DESC, rowid DESC`,
  );
  const clientByTextStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE client_id = ? AND question = ?
      ORDER BY created_at DESC, rowid DESC`,
  );
  const clientOpenStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE client_id = ? AND answered_at IS NULL AND withdrawn_at IS NULL
      AND held_for IS NULL
      ORDER BY created_at, rowid`,
  );
  const unspentStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE (todo_id = ? OR session_id = ? OR (todo_id IS NULL AND product_id = ? AND session_id IN (SELECT id FROM sessions WHERE altitude = 'product' AND attach_id = ? AND mode = ANY(ARRAY(SELECT json_array_elements_text(?::json)))))) AND card IS NOT NULL AND answered_at IS NOT NULL AND card_used_at IS NULL
      ORDER BY answered_at, rowid`,
  );
  const standingStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE product_id = ? AND (todo_id = ? OR session_id = ? OR (todo_id IS NULL AND product_id = ? AND session_id IN (SELECT id FROM sessions WHERE altitude = 'product' AND attach_id = ? AND mode = ANY(ARRAY(SELECT json_array_elements_text(?::json)))))) AND card IS NOT NULL AND withdrawn_at IS NULL AND (card_used_at IS NULL OR card_claim IS NOT NULL)
      ORDER BY created_at, rowid`,
  );
  const standingAsksStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE product_id = ? AND (todo_id = ? OR session_id = ? OR (todo_id IS NULL AND product_id = ? AND session_id IN (SELECT id FROM sessions WHERE altitude = 'product' AND attach_id = ? AND mode = ANY(ARRAY(SELECT json_array_elements_text(?::json)))))) AND withdrawn_at IS NULL
        AND ((card IS NOT NULL AND (card_used_at IS NULL OR card_claim IS NOT NULL)) OR (card IS NULL AND answered_at IS NULL AND held_for IS NULL))
      ORDER BY created_at, rowid`,
  );
  const standingDeliveryItemsStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE product_id = ? AND card IS NOT NULL AND withdrawn_at IS NULL AND (card_used_at IS NULL OR card_claim IS NOT NULL)
        AND card::json->'proposal'->>'kind' = 'delivery' AND card::json->'proposal'->>'target' = ?
      ORDER BY created_at, rowid`,
  );
  const certificationsStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE todo_id = ? AND certifies = ?
      ORDER BY created_at DESC, rowid DESC`,
  );
  const spendStmt = db.prepare(`UPDATE deferred_questions SET card_used_at = ${NOW} WHERE id = ? AND card_used_at IS NULL`);
  const claimedStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE (todo_id = ? OR session_id = ? OR (todo_id IS NULL AND product_id = ? AND session_id IN (SELECT id FROM sessions WHERE altitude = 'product' AND attach_id = ? AND mode = ANY(ARRAY(SELECT json_array_elements_text(?::json)))))) AND card IS NOT NULL AND card_claim IS NOT NULL
      ORDER BY answered_at, rowid`,
  );
  const claimStmt = db.prepare(
    `UPDATE deferred_questions SET card_used_at = ${NOW}, card_claim = ? WHERE id = ? AND card_used_at IS NULL`,
  );
  const settleClaimStmt = db.prepare("UPDATE deferred_questions SET card_claim = NULL WHERE id = ? AND card_claim = ?");
  const releaseClaimStmt = db.prepare(
    "UPDATE deferred_questions SET card_used_at = NULL, card_claim = NULL WHERE id = ? AND card_claim = ?",
  );
  const releaseStaleStmt = db.prepare(
    "UPDATE deferred_questions SET card_used_at = NULL, card_claim = NULL WHERE card_claim IS NOT NULL AND card_claim <> ?",
  );
  const insertStmt = db.prepare(
    `INSERT INTO deferred_questions (id, product_id, client_id, todo_id, session_id, question, header, multi_select, options, forwarded_by, why,
       canvas_url, design_id, design_version, design_board, image_name, image_media_type, image_bytes, interrupt, hand, batch_id, position, command, card, certifies, subject,
       to_person_id, to_person_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const imageStmt = db.prepare(
    "SELECT image_name, image_media_type, image_bytes FROM deferred_questions WHERE id = ? AND image_bytes IS NOT NULL",
  );
  const answerStmt = db.prepare(
    `UPDATE deferred_questions SET labels = ?, typed = ?, person = ?, person_id = ?, person_name = ?, pressed_by = ?, answered_at = ${NOW}
      WHERE id = ? AND answered_at IS NULL AND withdrawn_at IS NULL`,
  );
  const toldStmt = db.prepare(`UPDATE deferred_questions SET told_at = ${NOW}, told_to = ?, told_in = ?, heard_at = NULL WHERE id = ? AND told_at IS NULL`);
  // Settled without a tell (AFK-9860): nobody is to hear it, so nothing puts it back.
  const spentStmt = db.prepare(`UPDATE deferred_questions SET told_at = ${NOW}, told_to = NULL, told_in = NULL, heard_at = ${NOW} WHERE id = ? AND told_at IS NULL`);
  const untoldStmt = db.prepare("UPDATE deferred_questions SET told_at = NULL, told_to = NULL, told_in = NULL, heard_at = NULL WHERE id = ?");
  // The withdrawals a by-hand end of a standing role's session made before
  // AFK-1018, unanswered and with no todo: put back to un-handed, so the
  // next hand puts each on the open deck afresh.
  const roleWithdrawnStmt = db.prepare(
    `SELECT q.id, q.product_id FROM deferred_questions q JOIN sessions s ON s.id = q.session_id
      WHERE q.withdrawn_reason = ? AND q.answered_at IS NULL AND q.todo_id IS NULL
        AND s.altitude = 'product' AND s.mode IN (${ROLE_JOBS.map((j) => `'${j}'`).join(", ")})`,
  );
  const unwithdrawStmt = db.prepare(
    "UPDATE deferred_questions SET withdrawn_at = NULL, withdrawn_reason = NULL, handed_at = NULL WHERE id = ? AND withdrawn_reason = ?",
  );
  // Written once (AFK-14540), and only while the question still stands.
  const joinItemStmt = db.prepare(
    "UPDATE deferred_questions SET item_key = ? WHERE id = ? AND item_key IS NULL AND answered_at IS NULL AND withdrawn_at IS NULL",
  );
  const withdrawStmt = db.prepare(
    `UPDATE deferred_questions SET withdrawn_at = ${NOW}, withdrawn_reason = ? WHERE id = ? AND answered_at IS NULL AND withdrawn_at IS NULL`,
  );
  // A withdrawn question's slides still asking on a deck: taken off as the
  // presenter's `withdraw_slide` would, so the stage never asks a question
  // nobody is waiting on.
  const batchStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions WHERE batch_id = ? ORDER BY position, rowid`,
  );
  // The carded questions settled since a moment (AFK-760): what the Inbox's
  // settled rows read. A held question's answer is a role's, never a card's.
  const settledSinceStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE held_for IS NULL AND (answered_at >= ? OR withdrawn_at >= ?)
      ORDER BY created_at, rowid`,
  );
  const withdrawSlidesStmt = db.prepare(
    `UPDATE demo_slides SET outcome = 'withdrawn', note = ?, answered_at = ${NOW}
      WHERE question_id = ? AND (outcome IS NULL OR outcome = 'waiting')`,
  );
  // A held deck's slide is that sitting's record (AFK-1231): only the
  // slides on decks not yet held go with a question whose subject moved on.
  const withdrawUnheldSlidesStmt = db.prepare(
    `UPDATE demo_slides SET outcome = 'withdrawn', note = ?, answered_at = ${NOW}
      WHERE question_id = ? AND (outcome IS NULL OR outcome = 'waiting')
        AND deck_id IN (SELECT id FROM demo_decks WHERE held_at IS NULL)`,
  );
  const behindStmt = db.prepare(
    `SELECT b.id FROM deferred_questions b JOIN deferred_questions q ON q.batch_id = b.batch_id
      WHERE q.id = ? AND b.position > q.position AND b.answered_at IS NULL AND b.withdrawn_at IS NULL`,
  );
  const askedOfStmt = db.prepare(
    "UPDATE deferred_questions SET subject_asked_of = ? WHERE id = ? AND answered_at IS NULL AND withdrawn_at IS NULL",
  );

  const heldInsertStmt = db.prepare(
    `INSERT INTO deferred_questions (id, product_id, todo_id, session_id, question, header, multi_select, options,
       canvas_url, design_id, design_version, design_board, image_name, image_media_type, image_bytes, held_for, held_on, held_origin, delivered_to, delivered_at, hand, card, command)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ?::text IS NULL THEN NULL ELSE ${NOW} END, ?, ?, ?)`,
  );
  // An open copy of a question about to be held (AFK-13163): the same
  // asker's, held for the same role on the same product, as `holdQuestion`
  // keys it; the rest of what makes it the same question is read in code.
  const heldTwinStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE (todo_id = ? OR (?::text IS NULL AND todo_id IS NULL AND session_id = ?))
        AND question = ? AND held_for = ? AND held_on IS NOT DISTINCT FROM ?
        AND answered_at IS NULL AND withdrawn_at IS NULL
      ORDER BY created_at, rowid`,
  );
  const moveHeldStmt = db.prepare(
    `UPDATE deferred_questions SET delivered_to = ?, delivered_at = ${NOW}
      WHERE id = ? AND answered_at IS NULL AND withdrawn_at IS NULL`,
  );
  const originForwardedStmt = db.prepare(
    `SELECT question, held_for FROM deferred_questions
      WHERE todo_id = ? AND (held_for = '${HELD_FOR_ORIGIN}' OR held_origin = 1) AND role_forwarded = 1`,
  );
  const heldForTodoStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE todo_id = ? AND held_for IS NOT NULL AND answered_at IS NULL AND withdrawn_at IS NULL
      ORDER BY created_at, rowid`,
  );
  const heldForSessionStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE session_id = ? AND todo_id IS NULL AND held_for IS NOT NULL AND answered_at IS NULL AND withdrawn_at IS NULL
      ORDER BY created_at, rowid`,
  );
  const heldAsksStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE product_id = ? AND (todo_id = ? OR session_id = ? OR (todo_id IS NULL AND product_id = ? AND session_id IN (SELECT id FROM sessions WHERE altitude = 'product' AND attach_id = ? AND mode = ANY(ARRAY(SELECT json_array_elements_text(?::json))))))
        AND held_for IS NOT NULL AND answered_at IS NULL AND withdrawn_at IS NULL
      ORDER BY created_at, rowid`,
  );
  const untoldHeldForSessionStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE session_id = ? AND todo_id IS NULL AND held_for IS NOT NULL AND answered_at IS NOT NULL AND told_at IS NULL
      ORDER BY answered_at, rowid`,
  );
  const heldSettledOfSessionStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE session_id = ? AND held_for IS NOT NULL AND answered_at IS NOT NULL AND withdrawn_at IS NULL
      ORDER BY answered_at, rowid`,
  );
  const heldAskedStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE todo_id = ? AND held_for = ? AND question = ? AND withdrawn_at IS NULL
      ORDER BY created_at, rowid`,
  );
  const undeliveredStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE held_for IS NOT NULL AND delivered_to IS NULL AND answered_at IS NULL AND withdrawn_at IS NULL
      ORDER BY created_at, rowid`,
  );
  const deliveredToStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE delivered_to = ? AND answered_at IS NULL AND withdrawn_at IS NULL
      ORDER BY created_at, rowid`,
  );
  const untoldHeldStmt = db.prepare(
    `SELECT ${COLUMNS} FROM deferred_questions
      WHERE todo_id = ? AND held_for IS NOT NULL AND answered_at IS NOT NULL AND told_at IS NULL
      ORDER BY answered_at, rowid`,
  );
  const deliverStmt = db.prepare(
    `UPDATE deferred_questions SET delivered_to = ?, delivered_at = ${NOW}
      WHERE id = ? AND held_for IS NOT NULL AND delivered_to IS NULL AND answered_at IS NULL AND withdrawn_at IS NULL`,
  );
  const reholdStmt = db.prepare(
    `UPDATE deferred_questions SET delivered_to = NULL, delivered_at = NULL
      WHERE id = ? AND delivered_to = ? AND answered_at IS NULL AND withdrawn_at IS NULL`,
  );
  const dropHeldStmt = db.prepare(
    `UPDATE deferred_questions SET withdrawn_at = ${NOW}, withdrawn_reason = ?
      WHERE id = ? AND delivered_to = ? AND answered_at IS NULL AND withdrawn_at IS NULL`,
  );
  const goneHoldersStmt = db.prepare(
    `SELECT DISTINCT q.delivered_to AS id, s.status FROM deferred_questions q JOIN sessions s ON s.id = q.delivered_to
      WHERE q.delivered_to IS NOT NULL AND q.answered_at IS NULL AND q.withdrawn_at IS NULL AND s.status IN ('ended', 'error')`,
  );
  const cardHeldStmt = db.prepare(
    `UPDATE deferred_questions SET card = ?
      WHERE id = ? AND held_for IS NOT NULL AND card IS NULL AND answered_at IS NULL AND withdrawn_at IS NULL`,
  );
  const settleHeldStmt = db.prepare(
    `UPDATE deferred_questions SET labels = ?, typed = ?, forwarded_by = ?, why = ?, role_forwarded = ?, answered_at = ${NOW}
      WHERE id = ? AND held_for IS NOT NULL AND answered_at IS NULL AND withdrawn_at IS NULL`,
  );
  const settleHeldFromStmt = db.prepare(
    `UPDATE deferred_questions SET labels = ?, typed = ?, forwarded_by = ?, why = ?, role_forwarded = ?, answered_at = ${NOW}
      WHERE id = ? AND held_for IS NOT NULL AND delivered_to = ? AND answered_at IS NULL AND withdrawn_at IS NULL`,
  );

  async function getDeferredQuestion(id: string): Promise<DeferredQuestion | null> {
    const row = (await getStmt.get(id)) as QuestionRow | undefined;
    return row ? questionOf(row) : null;
  }

  /** Write one question for the sitting. */
  async function deferQuestion(args: {
    /** The product it is asked on; null for a client session's (AFK-8606), which names `clientId`. */
    productId: string | null;
    /** The client a client session asks at (AFK-8606); exactly one of the two is set. */
    clientId?: string | null;
    /** The Do's todo; null for an exploration's question (AFK-530). */
    todoId: string | null;
    sessionId: string;
    question: string;
    header?: string | null;
    multiSelect?: boolean;
    options: DeferredQuestion["options"];
    forwardedBy?: string | null;
    why?: string | null;
    /** The asker's canvas link (AFK-535). */
    canvasUrl?: string | null;
    /** The design it is about, pinned when it was asked (AFK-848). */
    design?: DesignPin | null;
    /** The asker's picture (AFK-535), already ingested and downscaled. */
    image?: { name: string; mediaType: string; bytes: Buffer } | null;
    /** The ops manager's named interruption (AFK-588): carded at once, never put on a deck. */
    interrupt?: InterruptKind | null;
    /** The act it hands the user (AFK-566): the card and the slide name its wall. */
    hand?: DeferredQuestion["hand"];
    /** The `ask_questions` batch it was stored with, and its place there from 0 (AFK-761). */
    batchId?: string | null;
    position?: number | null;
    /** A command handed over rather than a question (AFK-890): the card places it. */
    command?: StoredCommand | null;
    /** A card's proposal rather than a question (AFK-891): the card draws it, and an Accept is spent by the identical call. */
    card?: StoredProposal | null;
    /** The repo whose landing it certifies to DCO 1.1 (AFK-1042): the owner's yes is the Signed-off-by. */
    certifies?: string | null;
    /** What a staged question is about (AFK-1231): the sweep withdraws it once that moves on. */
    subject?: StagedSubject | null;
    /** The person it is for (AFK-13842), as `ask_questions`' `to` named them. */
    toPerson?: Actor | null;
  }): Promise<DeferredQuestion> {
    // Exactly one of the two (AFK-8606), held here rather than by a CHECK the release before would meet.
    if (!args.productId === !args.clientId) throw new Error("a stored question names exactly one of a product and a client");
    const id = randomUUID();
    await insertStmt.run(
      id,
      args.productId,
      args.clientId ?? null,
      args.todoId,
      args.sessionId,
      args.question,
      args.header ?? null,
      args.multiSelect ? 1 : 0,
      JSON.stringify(args.options),
      args.forwardedBy ?? null,
      args.why ?? null,
      args.canvasUrl ?? null,
      args.design?.id ?? null,
      args.design?.version ?? null,
      args.design?.board ?? null,
      args.image?.name ?? null,
      args.image?.mediaType ?? null,
      args.image?.bytes ?? null,
      args.interrupt ?? null,
      args.hand ? JSON.stringify(args.hand) : null,
      args.batchId ?? null,
      args.position ?? null,
      args.command ? JSON.stringify(args.command) : null,
      args.card ? JSON.stringify(args.card) : null,
      args.certifies ?? null,
      args.subject ? JSON.stringify(args.subject) : null,
      args.toPerson?.id ?? null,
      args.toPerson?.name ?? null,
    );
    return (await getDeferredQuestion(id))!;
  }

  /** The picture a question carries (AFK-535), for its slide's still; null where it has none. */
  async function deferredQuestionImage(id: string): Promise<{ name: string; mediaType: string; bytes: Buffer } | null> {
    const row = (await imageStmt.get(id)) as { image_name: string; image_media_type: string; image_bytes: Buffer } | undefined;
    return row ? { name: row.image_name, mediaType: row.image_media_type, bytes: row.image_bytes } : null;
  }

  /** Every question on this product still waiting for the user, oldest first. */
  async function listOpenDeferredQuestions(productId: string): Promise<DeferredQuestion[]> {
    return ((await openStmt.all(productId)) as QuestionRow[]).map(questionOf);
  }

  /** Every question a client's sessions stored that still waits for the user, oldest first (AFK-8606). */
  async function listOpenClientQuestions(clientId: string): Promise<DeferredQuestion[]> {
    return ((await clientOpenStmt.all(clientId)) as QuestionRow[]).map(questionOf);
  }

  /** Every question on every product still waiting for the user, oldest first (AFK-588: the bell's). */
  async function listAllOpenDeferredQuestions(): Promise<DeferredQuestion[]> {
    // Read for every list of sessions, through the stored-card counts their
    // live status carries, so it is remembered until the table changes
    // (AFK-653).
    return db.cached(["deferred_questions"], "deferred:open", async () =>
      ((await openEverywhereStmt.all()) as QuestionRow[]).map(questionOf),
    );
  }

  /** This todo's questions still waiting for the user, oldest first. */
  async function openDeferredQuestionsFor(todoId: string): Promise<DeferredQuestion[]> {
    return ((await openForTodoStmt.all(todoId)) as QuestionRow[]).map(questionOf);
  }

  /**
   * These todos' questions still waiting for the user, oldest first, in one
   * statement: what the milestones strip counts, read for the todos under
   * its milestones rather than the whole board (AFK-2752).
   */
  async function openDeferredQuestionsForTodos(ids: string[]): Promise<DeferredQuestion[]> {
    if (ids.length === 0) return [];
    const rows = (await db
      .prepare(
        `SELECT ${COLUMNS} FROM deferred_questions
          WHERE todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
            AND answered_at IS NULL AND withdrawn_at IS NULL AND held_for IS NULL
          ORDER BY created_at, rowid`,
      )
      .all(JSON.stringify([...new Set(ids)]))) as QuestionRow[];
    return rows.map(questionOf);
  }

  /**
   * What each of these todos still has out (AFK-1924), in one statement:
   * every question neither answered nor withdrawn, with whom it is held for
   * (null for the user's), and how many answers its Do is still to hear.
   * A todo with neither has nothing that could answer its Do's wait.
   */
  async function questionsOutFor(
    ids: string[],
  ): Promise<Map<string, { heldFor: (string | null)[]; heldOn: (string | null)[]; untold: number }>> {
    const out = new Map<string, { heldFor: (string | null)[]; heldOn: (string | null)[]; untold: number }>();
    if (ids.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT todo_id, held_for, held_on, answered_at IS NOT NULL AS answered FROM deferred_questions
          WHERE todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
            AND ((answered_at IS NULL AND withdrawn_at IS NULL) OR (answered_at IS NOT NULL AND told_at IS NULL))`,
      )
      .all(JSON.stringify([...new Set(ids)]))) as { todo_id: string; held_for: string | null; held_on: string | null; answered: boolean }[];
    for (const r of rows) {
      const one = out.get(r.todo_id) ?? { heldFor: [], heldOn: [], untold: 0 };
      if (r.answered) one.untold++;
      else {
        one.heldFor.push(r.held_for);
        one.heldOn.push(r.held_on);
      }
      out.set(r.todo_id, one);
    }
    return out;
  }

  /** This todo's answered questions its Do has not yet been handed, oldest first. */
  async function untoldDeferredAnswersFor(todoId: string): Promise<DeferredQuestion[]> {
    return ((await untoldForTodoStmt.all(todoId)) as QuestionRow[]).map(questionOf);
  }

  /**
   * This todo's answered questions told to the session `to`, oldest first
   * (AFK-15345), the user's and a role's or origin's alike (`heldFor`): one
   * of the user's with no `heardAt` is in a message that session has not
   * read yet, and a held one is as `unread-answers.ts` reads it. One settled without telling (`markDeferredSpent`), or told to
   * an earlier Do on the todo, is left out.
   */
  async function deferredAnswersToldTo(todoId: string, to: string): Promise<DeferredQuestion[]> {
    return ((await toldToStmt.all(todoId, to)) as QuestionRow[]).map(questionOf);
  }

  /** This session's questions still waiting for the user, oldest first (AFK-530). */
  async function openDeferredQuestionsOfSession(sessionId: string): Promise<DeferredQuestion[]> {
    return ((await openForSessionStmt.all(sessionId)) as QuestionRow[]).map(questionOf);
  }

  /** This session's answered questions it has not yet been handed, oldest first (AFK-530). */
  async function untoldDeferredAnswersOfSession(sessionId: string): Promise<DeferredQuestion[]> {
    return ((await untoldForSessionStmt.all(sessionId)) as QuestionRow[]).map(questionOf);
  }

  /** Record the user's pick, once. Null where it was already answered or withdrawn. */
  /** The user's answer; `person` is who the sign-in gate said gave it (AFK-651), where it said. */
  async function answerDeferredQuestion(
    id: string,
    labels: string[],
    typed: string | null,
    person: string | null = null,
    by: Actor | null = null,
    /** Where Proof session answered (AFK-9601): the ref of the session whose steps pressed. */
    pressedBy: string | null = null,
  ): Promise<DeferredQuestion | null> {
    if ((await answerStmt.run(JSON.stringify(labels), typed, person, by?.id ?? null, by?.name ?? null, pressedBy, id)).changes === 0) return null;
    return getDeferredQuestion(id);
  }

  /**
   * Claim an answer told, once (AFK-654), to the session `to` that hears it
   * (AFK-9860), in the message or call `toldIn` names (AFK-10649), in the
   * claim's own statement: heard at that session's frame for the message,
   * or its CLI's result of the call (`markTaken`); with none, once its
   * runner begins a request after it (`markHeard`). False where another
   * delivery claimed it first.
   */
  async function markDeferredTold(id: string, to: string, toldIn: string | null = null): Promise<boolean> {
    return (await toldStmt.run(to, toldIn, id)).changes > 0;
  }

  /**
   * Claim an answer settled without being told (AFK-9860), as a superseded
   * card or a draft's answer is: claimed, and heard by nobody, so neither a
   * delivery nor an untell takes it up again. False where it was claimed.
   */
  async function markDeferredSpent(id: string): Promise<boolean> {
    return (await spentStmt.run(id)).changes > 0;
  }

  /**
   * Undo `markDeferredTold`: the session it was told to never came up
   * (AFK-548), so the answer waits to be told again. Touches nothing a
   * role's hold reads — `delivered_to` is AFK-555's, and its re-hold stands.
   */
  async function markDeferredUntold(id: string): Promise<void> {
    await untoldStmt.run(id);
  }

  /**
   * Put back untold this todo's answers the Do `doId` was told and never
   * heard (AFK-9860): its runner was lost before it began a request after
   * them, so they are owed again, told at the next start or returned from
   * the call asked again. A row the release before told has no `told_to`,
   * and is put back as that release put it back, where it was told after
   * `lastTurn`, when the Do last began a turn (AFK-9958). How many went back.
   */
  async function untellUnheardTodoAnswers(todoId: string, doId: string, lastTurn: string | null): Promise<number> {
    return (await db
      .prepare(
        `UPDATE deferred_questions SET told_at = NULL, told_to = NULL, told_in = NULL
          WHERE todo_id = ? AND told_at IS NOT NULL AND heard_at IS NULL
            AND (told_to = ? OR (told_to IS NULL AND told_at > ?::timestamptz))`,
      )
      .run(todoId, doId, lastTurn ?? "infinity")).changes;
  }

  /**
   * Put back what a by-hand end of a standing role's session withdrew with
   * `why` (AFK-1018's one-off): every such question still unanswered, with no
   * todo, open again and un-handed. Its old slides stay withdrawn, as the
   * record of that deck. Returns each restored question's id and product.
   */
  async function restoreRoleWithdrawals(why: string): Promise<{ id: string; productId: string }[]> {
    return await db.transaction(async () => {
      const rows = (await roleWithdrawnStmt.all(why)) as { id: string; product_id: string }[];
      const out: { id: string; productId: string }[] = [];
      for (const r of rows) {
        if ((await unwithdrawStmt.run(r.id, why)).changes > 0) out.push({ id: r.id, productId: r.product_id });
      }
      return out;
    })();
  }

  /** Take an unanswered question off the stage: its todo closed under it, its exploration was ended by hand, or its asker took it back (AFK-743). Whether it was still open to withdraw. */
  async function withdrawDeferredQuestion(id: string, why: string, opts: { keepHeldSlides?: boolean } = {}): Promise<boolean> {
    return await db.transaction(async () => {
      if ((await withdrawStmt.run(why, id)).changes === 0) return false;
      await (opts.keepHeldSlides ? withdrawUnheldSlidesStmt : withdrawSlidesStmt).run(why, id);
      // The questions held behind it (AFK-1581) assumed its answer, and
      // would otherwise wait unseen for ever.
      for (const { id: later } of (await behindStmt.all(id)) as { id: string }[]) {
        await withdrawStmt.run(why, later);
        await (opts.keepHeldSlides ? withdrawUnheldSlidesStmt : withdrawSlidesStmt).run(why, later);
      }
      return true;
    })();
  }

  /** Put an open question in another asker's Inbox item (AFK-14540), once. Whether it moved. */
  async function joinInboxItem(id: string, key: string): Promise<boolean> {
    return (await joinItemStmt.run(key, id)).changes > 0;
  }

  /** Stamp the session told to name these subjectless staged questions' subjects (AFK-1231). */
  async function markSubjectAskedOf(ids: string[], sessionId: string): Promise<void> {
    for (const id of ids) await askedOfStmt.run(sessionId, id);
  }

  /**
   * The stored cards answered for this todo's Do or this session (AFK-891),
   * and with `role` for that role's sessions (AFK-2784), whose answer no call has spent yet, oldest answered first: what an
   * identical call after an Accept takes.
   */
  async function unspentCardsFor(by: CardsBy): Promise<DeferredQuestion[]> {
    return ((await unspentStmt.all(by.todoId, by.sessionId, ...roleArgs(by))) as QuestionRow[]).map(questionOf);
  }

  /**
   * The stored cards on this product of this todo's Do or this session, and
   * with `role` of that role's sessions (AFK-2784), that still stand (AFK-2476): unanswered, or accepted with that Accept not yet spent by a
   * call. A claimed Accept (AFK-2452) stands while its claim is held, since
   * its call is in flight. A Decline, a withdrawn card and a spent one stand for nothing.
   */
  async function standingCardsFor(by: CardsBy & { productId: string }): Promise<DeferredQuestion[]> {
    return ((await standingStmt.all(by.productId, by.todoId, by.sessionId, ...roleArgs(by))) as QuestionRow[])
      .map(questionOf)
      .filter((q) => q.answeredAt === null || (q.labels ?? []).includes(CARD_ANSWERS.accept));
  }

  /**
   * `standingCardsFor`'s cards, and beside them the questions without a card
   * the same askers stored that are still unanswered (AFK-4844): what a
   * delivery's evaluation waits on where a role put its change set to the
   * user in words of its own rather than on `deliver`'s card.
   */
  async function standingAsksFor(by: CardsBy & { productId: string }): Promise<DeferredQuestion[]> {
    return ((await standingAsksStmt.all(by.productId, by.todoId, by.sessionId, ...roleArgs(by))) as QuestionRow[])
      .map(questionOf)
      .filter((q) => q.answeredAt === null || (q.labels ?? []).includes(CARD_ANSWERS.accept));
  }

  /**
   * Every standing card on this product proposing a delivery to `target`,
   * whoever stored it (AFK-9218): what `carded` (target-holds.ts) finds an
   * evaluation's Delivery item by, where a session other than the
   * evaluation's asker stored it. Standing as `standingCardsFor` reads it.
   */
  async function standingDeliveryItems(productId: string, target: string): Promise<DeferredQuestion[]> {
    return ((await standingDeliveryItemsStmt.all(productId, target)) as QuestionRow[])
      .map(questionOf)
      .filter((q) => q.answeredAt === null || (q.labels ?? []).includes(CARD_ANSWERS.accept));
  }

  /**
   * What may have put `d` to a person while it stood (AFK-9048): every card
   * this product stored proposing a delivery to `d.target`, and every
   * question without a card whose words hold the first 8 characters of
   * `d.id`, stored between `d`'s evaluation and its end, answered, withdrawn
   * or neither. The caller matches each as `carded` does (`cardsDelivery`,
   * `namesDelivery`), which this only narrows to.
   */
  async function deliveryAsksStored(productId: string, d: { id: string; target: string; createdAt: string; finishedAt: string }): Promise<DeferredQuestion[]> {
    const named = d.id.slice(0, 8).toLowerCase();
    return ((await deliveryAsksStmt.all(productId, d.createdAt, d.finishedAt, d.target, named, named)) as QuestionRow[]).map(questionOf);
  }

  /**
   * The DCO certifications put for this todo's landings to a repo (AFK-1042),
   * newest first, open, answered and withdrawn alike: the newest answered
   * one is the owner's word.
   */
  async function certificationsFor(todoId: string, repo: string): Promise<DeferredQuestion[]> {
    return ((await certificationsStmt.all(todoId, repo)) as QuestionRow[]).map(questionOf);
  }

  /** Spend a stored card's answer, once (AFK-891): false where a call spent it first. */
  async function spendDeferredCard(id: string): Promise<boolean> {
    return (await spendStmt.run(id)).changes > 0;
  }

  /**
   * The stored cards for this todo's Do or this session, and with `role` for
   * that role's sessions (AFK-2784), whose Accept a call holds now (AFK-2452): taken, and its write not yet made.
   */
  async function claimedCardsFor(by: CardsBy): Promise<DeferredQuestion[]> {
    return ((await claimedStmt.all(by.todoId, by.sessionId, ...roleArgs(by))) as QuestionRow[]).map(questionOf);
  }

  /**
   * Take a stored card's Accept for one call (AFK-2452), held by `holder`
   * until `spendDeferredClaim` or `releaseDeferredClaim`: false where a call
   * took or spent it first. Read as spent meanwhile, so no other call takes it.
   */
  async function claimDeferredCard(id: string, holder: string): Promise<boolean> {
    return (await claimStmt.run(holder, id)).changes > 0;
  }

  /**
   * Make a held Accept spent for good, then make the write it licensed, in
   * one transaction (AFK-2452). Refused, with nothing written, where the
   * claim is no longer `holder`'s: a takeover put it back while this server
   * stalled. A write that throws rolls the spend back with it, and the claim
   * is still held, for the caller to release.
   */
  async function spendDeferredClaim<T>(id: string, holder: string, write: () => Promise<T>): Promise<T> {
    return await db.transaction(async () => {
      if ((await settleClaimStmt.run(id, holder)).changes === 0) throw new Error(CARD_CLAIM_LOST);
      return await write();
    })();
  }

  /** Put a held Accept back, unspent (AFK-2452): nothing it licensed was written. False where it was not `holder`'s to put back. */
  async function releaseDeferredClaim(id: string, holder: string): Promise<boolean> {
    return (await releaseClaimStmt.run(id, holder)).changes > 0;
  }

  /** Put back every Accept a server other than `holder` held (AFK-2452): at takeover, what a previous lifetime took and never wrote. */
  async function releaseStaleCardClaims(holder: string): Promise<number> {
    return (await releaseStaleStmt.run(holder)).changes;
  }

  /** Every question of one stored batch (AFK-761), in the order it was asked, whatever became of each. */
  async function deferredBatch(batchId: string): Promise<DeferredQuestion[]> {
    return ((await batchStmt.all(batchId)) as QuestionRow[]).map(questionOf);
  }

  async function settledDeferredQuestionsSince(since: string): Promise<DeferredQuestion[]> {
    return ((await settledSinceStmt.all(since, since)) as QuestionRow[]).map(questionOf);
  }

  /** Every question on this product that reads exactly so, newest first, whatever became of it (AFK-743). */
  async function deferredQuestionsByText(productId: string, question: string): Promise<DeferredQuestion[]> {
    return ((await byTextStmt.all(productId, question)) as QuestionRow[]).map(questionOf);
  }

  /** Every question asked at this client that reads exactly so (AFK-8606), as `deferredQuestionsByText` reads a product's. */
  async function clientQuestionsByText(clientId: string, question: string): Promise<DeferredQuestion[]> {
    return ((await clientByTextStmt.all(clientId, question)) as QuestionRow[]).map(questionOf);
  }

  /**
   * Hold one question for a role that couldn't be reached (AFK-555), or for
   * the session it already sat with past `ROUTE_PARK_MS` (AFK-589), which
   * `deliveredTo` names. Where the same asker already holds the same
   * question open for the same holder (AFK-13163), as a Do moved to another
   * pod asks it again, that row is the hold: moved to `deliveredTo` where
   * one is named, and never a second copy beside it. A copy that differs in
   * anything its holder answers from is held anew.
   */
  async function holdQuestion(args: {
    productId: string;
    /** Null for a session on no todo (AFK-7627): an exploration, a pass or a role, keyed on `sessionId` alone. */
    todoId: string | null;
    sessionId: string;
    question: string;
    header?: string | null;
    multiSelect?: boolean;
    options: DeferredQuestion["options"];
    heldFor: RoleJob | HeldForOrigin;
    /** Another product whose role it is held for (AFK-2383); absent, the role is `productId`'s. */
    heldOn?: string | null;
    /** The session it is already out with (AFK-589); absent, it waits to be delivered. */
    deliveredTo?: string | null;
    /** Held for the todo's filer, a role reached as the origin rather than by the hop (AFK-4718). */
    heldOrigin?: boolean;
    canvasUrl?: string | null;
    design?: DesignPin | null;
    image?: { name: string; mediaType: string; bytes: Buffer } | null;
    /** The act it hands the user (AFK-566), for the role's message. */
    hand?: DeferredQuestion["hand"];
    /** A drafted loose end's todo (AFK-1162): held for the origin, and carded for the user where it is not taken. */
    card?: StoredProposal | null;
    /** A command routed to the ops manager (AFK-7220): held for it, and placed for the user where it forwards. */
    command?: StoredCommand | null;
  }): Promise<DeferredQuestion> {
    return await db.transaction(async () => {
      const twin = await heldTwin(args);
      if (twin) {
        if (!args.deliveredTo || twin.deliveredTo === args.deliveredTo) return twin;
        // Settled in between, it is no hold to move: held anew below.
        if ((await moveHeldStmt.run(args.deliveredTo, twin.id)).changes > 0) return (await getDeferredQuestion(twin.id))!;
      }
      return await insertHeld(args);
    })();
  }

  /** The open row `holdQuestion` would hold `args` in already, where one is the same question. */
  async function heldTwin(args: Parameters<typeof holdQuestion>[0]): Promise<DeferredQuestion | null> {
    const rows = ((await heldTwinStmt.all(
      args.todoId,
      args.todoId,
      args.sessionId,
      args.question,
      args.heldFor,
      args.heldOn ?? null,
    )) as QuestionRow[]).map(questionOf);
    const options = JSON.stringify(args.options);
    return (
      rows.find(
        (q) =>
          (q.header ?? null) === (args.header ?? null) &&
          q.multiSelect === !!args.multiSelect &&
          JSON.stringify(q.options) === options &&
          q.heldOrigin === !!args.heldOrigin &&
          !!q.card === !!args.card &&
          !!q.command === !!args.command,
      ) ?? null
    );
  }

  async function insertHeld(args: Parameters<typeof holdQuestion>[0]): Promise<DeferredQuestion> {
    const id = randomUUID();
    await heldInsertStmt.run(
      id,
      args.productId,
      args.todoId,
      args.sessionId,
      args.question,
      args.header ?? null,
      args.multiSelect ? 1 : 0,
      JSON.stringify(args.options),
      args.canvasUrl ?? null,
      args.design?.id ?? null,
      args.design?.version ?? null,
      args.design?.board ?? null,
      args.image?.name ?? null,
      args.image?.mediaType ?? null,
      args.image?.bytes ?? null,
      args.heldFor,
      args.heldOn ?? null,
      args.heldOrigin ? 1 : null,
      args.deliveredTo ?? null,
      args.deliveredTo ?? null,
      args.hand ? JSON.stringify(args.hand) : null,
      args.card ? JSON.stringify(args.card) : null,
      args.command ? JSON.stringify(args.command) : null,
    );
    return (await getDeferredQuestion(id))!;
  }

  /** This todo's questions still held for a role, delivered or not, oldest first. */
  async function heldQuestionsFor(todoId: string): Promise<DeferredQuestion[]> {
    return ((await heldForTodoStmt.all(todoId)) as QuestionRow[]).map(questionOf);
  }

  /**
   * This session's questions still held for a role, delivered or not,
   * oldest first, where it asked on no todo (AFK-7627).
   */
  async function heldQuestionsOfSession(sessionId: string): Promise<DeferredQuestion[]> {
    return ((await heldForSessionStmt.all(sessionId)) as QuestionRow[]).map(questionOf);
  }

  /**
   * The questions on this product that this todo's Do or this session, and
   * with `role` that role's sessions, still hold for another role (AFK-7555):
   * unanswered and not withdrawn, delivered or not. `standingAsksFor` leaves
   * them out, since the gate reads that; the confirm and Promote wakes read these beside it.
   */
  async function heldAsksFor(by: CardsBy & { productId: string }): Promise<DeferredQuestion[]> {
    return ((await heldAsksStmt.all(by.productId, by.todoId, by.sessionId, ...roleArgs(by))) as QuestionRow[]).map(questionOf);
  }

  /**
   * What a holder settled of what this session, on no todo, had held for
   * it, and the session has not yet been told, oldest first (AFK-7627).
   */
  async function untoldHeldAnswersOfSession(sessionId: string): Promise<DeferredQuestion[]> {
    return ((await untoldHeldForSessionStmt.all(sessionId)) as QuestionRow[]).map(questionOf);
  }

  /**
   * What a holder settled of what this session had held for it, told or
   * not, oldest first (AFK-7558): a Do that lost its runner asks the same
   * batch again, and these are its answers.
   */
  async function heldSettledOfSession(sessionId: string): Promise<DeferredQuestion[]> {
    return ((await heldSettledOfSessionStmt.all(sessionId)) as QuestionRow[]).map(questionOf);
  }

  /**
   * The rows of one question held for `job` about this todo (AFK-7275),
   * answered or not: who asked it, and the role session it reached.
   */
  async function heldQuestionsAsked(todoId: string, job: RoleJob, question: string): Promise<DeferredQuestion[]> {
    return ((await heldAskedStmt.all(todoId, job, question)) as QuestionRow[]).map(questionOf);
  }

  /** Every held question no role session has yet been handed, oldest first. */
  async function undeliveredHeldQuestions(): Promise<DeferredQuestion[]> {
    return ((await undeliveredStmt.all()) as QuestionRow[]).map(questionOf);
  }

  /** The held questions out with this role session, unsettled, oldest first. */
  async function heldQuestionsDeliveredTo(sessionId: string): Promise<DeferredQuestion[]> {
    return ((await deliveredToStmt.all(sessionId)) as QuestionRow[]).map(questionOf);
  }

  /**
   * Which of these todos are owed answers they have not been told, a stored
   * card's or a holder's: `untoldDeferredAnswersFor` and
   * `untoldHeldAnswersFor` both asked of a whole board in one statement
   * (AFK-721).
   */
  async function todosOwedAnswers(todoIds: string[]): Promise<Set<string>> {
    if (todoIds.length === 0) return new Set();
    const rows = (await db
      .prepare(
        `SELECT DISTINCT todo_id FROM deferred_questions
          WHERE todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
            AND ${OWED_UNTOLD}`,
      )
      .all(JSON.stringify([...new Set(todoIds)]))) as { todo_id: string }[];
    return new Set(rows.map((r) => r.todo_id));
  }

  /**
   * The sessions with no todo owed an answer the user gave since `since`
   * (AFK-3613), or a holder gave to what was held for it (AFK-7627):
   * answered, settled with its batch and never told. What the origin
   * answers sweep tells again, where the telling held for a turn end died
   * with its server or a revive never came up.
   */
  async function sessionsOwedAnswers(since: string): Promise<string[]> {
    const rows = (await db
      .prepare(
        `SELECT DISTINCT session_id FROM deferred_questions
          WHERE todo_id IS NULL AND answered_at >= ? AND told_at IS NULL AND ${BATCH_SETTLED}`,
      )
      .all(since)) as { session_id: string }[];
    return rows.map((r) => r.session_id);
  }

  /**
   * The stored cards on this product asked after `since`, by any session,
   * whatever became of them, oldest first (AFK-3613): what reads an older
   * card's answer as superseded.
   */
  async function cardsStoredSince(productId: string, since: string): Promise<DeferredQuestion[]> {
    return ((await cardsSinceStmt.all(productId, since)) as QuestionRow[]).map(questionOf);
  }

  /** This todo's held questions the role has settled and its Do has not yet been told, oldest first. */
  async function untoldHeldAnswersFor(todoId: string): Promise<DeferredQuestion[]> {
    return ((await untoldHeldStmt.all(todoId)) as QuestionRow[]).map(questionOf);
  }

  /**
   * This todo's questions its origin sent on, or rested without settling,
   * while they were held for it (AFK-589): asked again, they go on past it
   * rather than back to it, as a live route's forward does. An origin that
   * is a role (AFK-4718) counts too, keyed to its job, which the role rung
   * then passes by; an origin that is no role keys to null.
   */
  async function originForwardedQuestions(todoId: string): Promise<Map<string, RoleJob | null>> {
    const rows = (await originForwardedStmt.all(todoId)) as { question: string; held_for: string }[];
    return new Map(rows.map((r) => [r.question, r.held_for === HELD_FOR_ORIGIN ? null : (r.held_for as RoleJob)]));
  }

  /**
   * Claim a held question as out with this role session, once (AFK-654):
   * false where another delivery claimed it first, or it was settled.
   */
  async function markHeldDelivered(id: string, sessionId: string): Promise<boolean> {
    return (await deliverStmt.run(sessionId, id)).changes > 0;
  }

  /**
   * Put a held question back to wait: the session it went to died before it
   * rested. Only while `holder` still holds it (AFK-12334), so a settle
   * racing another never takes a row back from the session it went to since.
   * Whether this put it back.
   */
  async function rehold(id: string, holder: string): Promise<boolean> {
    return (await reholdStmt.run(id, holder)).changes > 0;
  }

  /**
   * Withdraw a held question its asker has since had settled by a later
   * route (AFK-13024), only while `holder` still holds it, as `rehold`
   * guards, and leaving the rest of its batch as it is, unlike
   * `withdrawDeferredQuestion`. Whether this withdrew it.
   */
  async function dropHeld(id: string, holder: string, why: string): Promise<boolean> {
    return (await dropHeldStmt.run(why, id, holder)).changes > 0;
  }

  /**
   * The sessions a held question is out with, neither answered nor
   * withdrawn, whose row reads `ended` or `error` (AFK-12334): a holder
   * whose watcher died with the leader that handed the question over.
   */
  async function goneHolders(): Promise<{ id: string; status: "ended" | "error" }[]> {
    return (await goneHoldersStmt.all()) as { id: string; status: "ended" | "error" }[];
  }

  /**
   * Make a held question a drafted loose end (AFK-5298): its todo closed
   * before the role answered it, so it carries the draft a closed Do's own
   * would. False where it already carries a card or is settled.
   */
  async function cardHeldQuestion(id: string, card: StoredProposal): Promise<boolean> {
    return (await cardHeldStmt.run(JSON.stringify(card), id)).changes > 0;
  }

  /**
   * The role's settling of a held question, once: its pick, or a forward
   * with no pick. Null where it was already settled or withdrawn, or, given
   * `holder`, where that session no longer holds it (AFK-12334).
   */
  async function settleHeldQuestion(
    id: string,
    settled: { labels: string[]; typed: string | null; by: string; why: string | null; forwarded: boolean },
    holder?: string,
  ): Promise<DeferredQuestion | null> {
    const args = [JSON.stringify(settled.labels), settled.typed, settled.by, settled.why, settled.forwarded ? 1 : 0, id];
    const changes = (holder === undefined ? await settleHeldStmt.run(...args) : await settleHeldFromStmt.run(...args, holder)).changes;
    return changes === 0 ? null : getDeferredQuestion(id);
  }

  return {
    holdQuestion,
    todosOwedAnswers,
    sessionsOwedAnswers,
    cardsStoredSince,
    deliveryAsksStored,
    heldQuestionsFor,
    heldQuestionsOfSession,
    heldAsksFor,
    untoldHeldAnswersOfSession,
    heldSettledOfSession,
    heldQuestionsAsked,
    undeliveredHeldQuestions,
    heldQuestionsDeliveredTo,
    untoldHeldAnswersFor,
    originForwardedQuestions,
    markHeldDelivered,
    rehold,
    goneHolders,
    cardHeldQuestion,
    settleHeldQuestion,
    dropHeld,
    getDeferredQuestion,
    deferQuestion,
    deferredQuestionImage,
    listOpenDeferredQuestions,
    listOpenClientQuestions,
    listAllOpenDeferredQuestions,
    openDeferredQuestionsFor,
    openDeferredQuestionsForTodos,
    untoldDeferredAnswersFor,
    deferredAnswersToldTo,
    questionsOutFor,
    openDeferredQuestionsOfSession,
    untoldDeferredAnswersOfSession,
    answerDeferredQuestion,
    markDeferredTold,
    markDeferredUntold,
    markDeferredSpent,
    untellUnheardTodoAnswers,
    withdrawDeferredQuestion,
    joinInboxItem,
    markSubjectAskedOf,
    restoreRoleWithdrawals,
    deferredQuestionsByText,
    clientQuestionsByText,
    deferredBatch,
    unspentCardsFor,
    standingCardsFor,
    standingAsksFor,
    standingDeliveryItems,
    certificationsFor,
    spendDeferredCard,
    claimedCardsFor,
    claimDeferredCard,
    spendDeferredClaim,
    releaseDeferredClaim,
    releaseStaleCardClaims,
    settledDeferredQuestionsSince,
  };
}
