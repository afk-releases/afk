import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";

/**
 * Words saved for a parked Do until the ready sweep revives it (AFK-1649): a
 * peer's `SendMessage`, or the platform's own word (a held guardrail change
 * settling, a stale park, the Delivery lead's ask). Since AFK-1649 no such
 * wake revives a parked Do outside the cell's ceiling: the words are kept
 * here, the todo is stamped due, and the revive tells them after what the Do
 * is owed (AFK-625), oldest first, each claimed told as it is read and untold
 * again where the process never comes up (AFK-548), as answers are.
 */
export interface DoMessage {
  id: string;
  todoId: string;
  /** The peer session's name, or null for the platform's own word. */
  sender: string | null;
  /** What the Do hears, as the platform says it. */
  message: string;
  event: { type: string; payload: unknown };
  createdAt: string;
  toldAt: string | null;
}

/**
 * Words owed to a product's standing role (AFK-2070): saved before they are
 * said, claimed as told (`toldAt`) when they are, put back where they never
 * arrive, and deleted once the role is told or woken with them. One row per
 * role and `key`, so saying it again replaces the words and its version
 * (`savedAt`), and a claim on the words it replaced settles nothing.
 */
export interface RoleWords {
  id: string;
  productId: string;
  job: string;
  key: string;
  message: string;
  event: { type: string; payload: unknown };
  wakeLabel: string;
  savedAt: string;
  toldAt: string | null;
}

interface Row {
  id: string;
  todo_id: string;
  sender: string | null;
  message: string;
  event: string;
  created_at: string | Date;
  told_at: string | Date | null;
}

const iso = (v: string | Date | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : v);

export interface RoleRow {
  id: string;
  product_id: string;
  job: string;
  key: string;
  message: string;
  event: string;
  wake_label: string;
  created_at: string | Date;
  told_at: string | Date | null;
}

export const roleWordsOf = (r: RoleRow): RoleWords => ({
  id: r.id,
  productId: r.product_id,
  job: r.job,
  key: r.key,
  message: r.message,
  event: JSON.parse(r.event) as RoleWords["event"],
  wakeLabel: r.wake_label,
  savedAt: iso(r.created_at)!,
  toldAt: iso(r.told_at),
});

const messageOf = (r: Row): DoMessage => ({
  id: r.id,
  todoId: r.todo_id,
  sender: r.sender,
  message: r.message,
  event: JSON.parse(r.event) as DoMessage["event"],
  createdAt: iso(r.created_at)!,
  toldAt: iso(r.told_at),
});

export function makeDoMessages(db: PgDb) {
  const insertStmt = db.prepare(
    "INSERT INTO do_messages (id, todo_id, sender, message, event) VALUES (?, ?, ?, ?, ?)",
  );
  const untoldStmt = db.prepare(
    "SELECT * FROM do_messages WHERE todo_id = ? AND told_at IS NULL ORDER BY created_at, rowid",
  );
  const markToldStmt = db.prepare(
    "UPDATE do_messages SET told_at = statement_timestamp(), told_to = ?, told_in = ?, heard_at = NULL WHERE id = ? AND told_at IS NULL",
  );
  const markUntoldStmt = db.prepare("UPDATE do_messages SET told_at = NULL, told_to = NULL, told_in = NULL, heard_at = NULL WHERE id = ?");

  /** Save words for the Do on this todo, to be told at its next revive. */
  async function saveDoMessage(
    todoId: string,
    sender: string | null,
    message: string,
    event: { type: string; payload: unknown },
  ): Promise<DoMessage> {
    const id = randomUUID();
    await insertStmt.run(id, todoId, sender, message, JSON.stringify(event));
    return (await untoldDoMessagesFor(todoId)).find((m) => m.id === id)!;
  }

  /**
   * How many words of this event's type were told to the Do `doId` on this
   * todo and never heard (AFK-10898): its runner neither framed them nor
   * began a request after them (`markHeard`).
   */
  async function unheardDoMessagesOf(todoId: string, doId: string, type: string): Promise<number> {
    const row = (await db
      .prepare(
        `SELECT count(*)::int AS n FROM do_messages
          WHERE todo_id = ? AND told_to = ? AND told_at IS NOT NULL AND heard_at IS NULL AND event::jsonb->>'type' = ?`,
      )
      .get(todoId, doId, type)) as { n: number };
    return row.n;
  }

  /** The words saved for this todo's Do and not yet told, oldest first. */
  async function untoldDoMessagesFor(todoId: string): Promise<DoMessage[]> {
    return ((await untoldStmt.all(todoId)) as Row[]).map(messageOf);
  }

  /**
   * Claim one told, once (AFK-654), to the session `to` that hears it
   * (AFK-9860), in the message `toldIn` names (AFK-10649), as
   * `markDeferredTold` claims an answer: false where another revive claimed
   * it first.
   */
  async function markDoMessageTold(id: string, to: string, toldIn: string | null = null): Promise<boolean> {
    return (await markToldStmt.run(to, toldIn, id)).changes > 0;
  }

  /** Undo `markDoMessageTold`: the session it went to never came up (AFK-548). */
  async function markDoMessageUntold(id: string): Promise<void> {
    await markUntoldStmt.run(id);
  }

  /**
   * Put back untold the words saved for this todo's Do that the Do `doId`
   * was told and never heard (AFK-9860): its runner was lost before it began
   * a request after them, so its next start tells them again. Words the
   * release before told name no session, and go back as that release put
   * them back, where told after `lastTurn` (AFK-9958). How many went back.
   */
  async function untellUnheardDoMessages(todoId: string, doId: string, lastTurn: string | null): Promise<number> {
    return (await db
      .prepare(
        `UPDATE do_messages SET told_at = NULL, told_to = NULL, told_in = NULL
          WHERE todo_id = ? AND told_at IS NOT NULL AND heard_at IS NULL
            AND (told_to = ? OR (told_to IS NULL AND told_at > ?::timestamptz))`,
      )
      .run(todoId, doId, lastTurn ?? "infinity")).changes;
  }

  /**
   * Who wrote what each of these todos' Dos has saved and untold, in the
   * order they wrote, for the parked card's lead: a sender per message, null
   * for the platform's. One statement for a whole board (AFK-721).
   */
  async function untoldDoMessageSenders(todoIds: string[]): Promise<Map<string, (string | null)[]>> {
    const out = new Map<string, (string | null)[]>();
    if (todoIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT todo_id, sender FROM do_messages
          WHERE todo_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) AND told_at IS NULL
          ORDER BY created_at, rowid`,
      )
      .all(JSON.stringify([...new Set(todoIds)]))) as { todo_id: string; sender: string | null }[];
    for (const r of rows) out.set(r.todo_id, [...(out.get(r.todo_id) ?? []), r.sender]);
    return out;
  }

  /**
   * The open todos whose Dos hold untold words saved with this event's type: for
   * a server taking over what its last lifetime held in flight, such as the
   * edits a live Do had not yet been told (AFK-2732).
   */
  async function todosWithUntoldDoMessages(type: string): Promise<string[]> {
    const rows = (await db
      .prepare(
        `SELECT DISTINCT m.todo_id FROM do_messages m JOIN todos t ON t.id = m.todo_id AND t.state = 'open'
          WHERE m.told_at IS NULL AND m.event::json ->> 'type' = ?`,
      )
      .all(type)) as { todo_id: string }[];
    return rows.map((r) => r.todo_id);
  }

  /** Save words owed to a product's role under `key`, replacing any it still owed under it, unclaimed. */
  async function saveRoleWords(w: Pick<RoleWords, "productId" | "job" | "key" | "message" | "event" | "wakeLabel">): Promise<RoleWords> {
    const row = (await db
      .prepare(
        `INSERT INTO do_messages (id, product_id, job, key, message, event, wake_label)
         VALUES (@id, @productId, @job, @key, @message, @event, @wakeLabel)
         ON CONFLICT (product_id, job, key) WHERE product_id IS NOT NULL DO UPDATE SET
           message = EXCLUDED.message, event = EXCLUDED.event, wake_label = EXCLUDED.wake_label,
           created_at = statement_timestamp(), told_at = NULL
         RETURNING *`,
      )
      .get({ ...w, id: randomUUID(), event: JSON.stringify(w.event) })) as RoleRow;
    return roleWordsOf(row);
  }

  /**
   * Save words again whose wake never came up (AFK-2569), where nothing is
   * owed under `key` since: newer words saved there meanwhile stand. How
   * many went back, none or one (AFK-5661).
   */
  async function restoreRoleWords(w: Pick<RoleWords, "productId" | "job" | "key" | "message" | "event" | "wakeLabel">): Promise<number> {
    const { changes } = await db
      .prepare(
        `INSERT INTO do_messages (id, product_id, job, key, message, event, wake_label)
         VALUES (@id, @productId, @job, @key, @message, @event, @wakeLabel)
         ON CONFLICT (product_id, job, key) WHERE product_id IS NOT NULL DO NOTHING`,
      )
      .run({ ...w, id: randomUUID(), event: JSON.stringify(w.event) });
    return changes;
  }

  /**
   * Claim a role's words as told, once (AFK-654): the words as they stand,
   * or null where another claim holds them. A claim older than
   * `staleBefore` is one whose teller never settled it, and is taken over.
   */
  async function claimRoleWords(id: string, staleBefore: string): Promise<RoleWords | null> {
    const row = (await db
      .prepare(
        `UPDATE do_messages SET told_at = statement_timestamp()
          WHERE id = ? AND product_id IS NOT NULL AND (told_at IS NULL OR told_at < ?)
          RETURNING *`,
      )
      .get(id, staleBefore)) as RoleRow | undefined;
    return row ? roleWordsOf(row) : null;
  }

  /** Undo `claimRoleWords` for the version claimed: they never arrived. */
  async function unclaimRoleWords(id: string, savedAt: string): Promise<void> {
    await db.prepare("UPDATE do_messages SET told_at = NULL WHERE id = ? AND created_at = ?").run(id, savedAt);
  }

  /** Forget a role's words of the version claimed, once told or woken (or the role cannot be): replaced words stay. */
  async function deleteRoleWords(id: string, savedAt: string): Promise<void> {
    await db.prepare("DELETE FROM do_messages WHERE id = ? AND product_id IS NOT NULL AND created_at = ?").run(id, savedAt);
  }

  /** Words still owed to a role, saved before `savedBefore`, unclaimed or claimed before `staleBefore`: oldest first. */
  async function roleWordsDue(savedBefore: string, staleBefore: string): Promise<RoleWords[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM do_messages
          WHERE product_id IS NOT NULL AND created_at < ? AND (told_at IS NULL OR told_at < ?)
          ORDER BY created_at, rowid`,
      )
      .all(savedBefore, staleBefore)) as RoleRow[];
    return rows.map(roleWordsOf);
  }

  return {
    saveDoMessage,
    untoldDoMessagesFor,
    markDoMessageTold,
    markDoMessageUntold,
    untellUnheardDoMessages,
    unheardDoMessagesOf,
    untoldDoMessageSenders,
    todosWithUntoldDoMessages,
    saveRoleWords,
    restoreRoleWords,
    claimRoleWords,
    unclaimRoleWords,
    deleteRoleWords,
    roleWordsDue,
  };
}
