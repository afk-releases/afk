import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";

/**
 * A person's messages held for their session's turn end (AFK-13833). Claude
 * Code builds a message queued mid-turn from its text and image blocks alone,
 * so a message carrying any other file waits here until the turn ends, a
 * start takes it, or a revive does. Each row names the `user_input` event
 * that holds its words, person and attachments, so this table keeps no words.
 * A claim says which life it went to and in which message (`told_in`,
 * AFK-10649), and is put back where that life never heard it.
 */
export interface HeldMessage {
  id: string;
  sessionId: string;
  /** The session's `user_input` event holding the words, person and attachments. */
  eventSeq: number;
  createdAt: string;
  toldAt: string | null;
  toldTo: string | null;
  toldIn: string | null;
  heardAt: string | null;
}

interface Row {
  id: string;
  session_id: string;
  event_seq: number | string;
  created_at: string | Date;
  told_at: string | Date | null;
  told_to: string | null;
  told_in: string | null;
  heard_at: string | Date | null;
}

const iso = (v: string | Date | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString());

const heldOf = (r: Row): HeldMessage => ({
  id: r.id,
  sessionId: r.session_id,
  eventSeq: Number(r.event_seq),
  createdAt: iso(r.created_at)!,
  toldAt: iso(r.told_at),
  toldTo: r.told_to,
  toldIn: r.told_in,
  heardAt: iso(r.heard_at),
});

const COLUMNS = "id, session_id, event_seq, created_at, told_at, told_to, told_in, heard_at";

export function makeHeldMessages(db: PgDb) {
  const insertStmt = db.prepare("INSERT INTO held_messages (id, session_id, event_seq) VALUES (?, ?, ?)");
  const untoldStmt = db.prepare(
    `SELECT ${COLUMNS} FROM held_messages
      WHERE session_id = ? AND told_at IS NULL AND heard_at IS NULL AND refused_at IS NULL ORDER BY event_seq`,
  );
  // One conditional write (rule 2.6), so two lives, or a turn's end and the sweep, never both claim one.
  const claimStmt = db.prepare(
    `WITH claimed AS (
       UPDATE held_messages SET told_at = statement_timestamp(), told_to = ?, told_in = ?, carried_at = NULL
        WHERE session_id = ? AND told_at IS NULL AND heard_at IS NULL AND refused_at IS NULL
        RETURNING ${COLUMNS}
     )
     SELECT ${COLUMNS} FROM claimed ORDER BY event_seq`,
  );
  const untellStmt = db.prepare(
    "UPDATE held_messages SET told_at = NULL, told_to = NULL, told_in = NULL WHERE id = ? AND told_at = ?::timestamptz AND heard_at IS NULL",
  );
  const untellUnheardStmt = db.prepare(
    `UPDATE held_messages SET told_at = NULL, told_to = NULL, told_in = NULL
      WHERE session_id = ? AND told_at IS NOT NULL AND heard_at IS NULL AND refused_at IS NULL`,
  );
  const refuseStmt = db.prepare(
    `UPDATE held_messages SET refused_at = statement_timestamp(), refusal = ?
      WHERE session_id = ? AND heard_at IS NULL AND refused_at IS NULL RETURNING id`,
  );
  const waitingStmt = db.prepare(
    `SELECT DISTINCT session_id FROM held_messages
      WHERE heard_at IS NULL AND refused_at IS NULL AND created_at < ?::timestamptz
        AND (next_try_at IS NULL OR next_try_at <= ?::timestamptz)`,
  );
  const resetStmt = db.prepare(
    "UPDATE held_messages SET tries = 0, next_try_at = NULL WHERE session_id = ? AND heard_at IS NULL AND refused_at IS NULL AND tries > 0",
  );
  const carryStmt = db.prepare(
    `UPDATE held_messages SET carried_at = statement_timestamp()
      WHERE session_id = ? AND carried_at IS NULL AND heard_at IS NULL AND refused_at IS NULL RETURNING id`,
  );
  // The gap doubles from `first` with each counted try before this one, up to `cap`.
  const triedStmt = db.prepare(
    `UPDATE held_messages
        SET next_try_at = statement_timestamp() + make_interval(secs => least(?::float8, ?::float8 * power(2, tries)) / 1000),
            tries = tries + ?
      WHERE session_id = ? AND heard_at IS NULL AND refused_at IS NULL RETURNING tries`,
  );

  /** Hold the message `user_input` event `eventSeq` recorded on this session; its id. */
  async function holdMessage(sessionId: string, eventSeq: number): Promise<string> {
    const id = randomUUID();
    await insertStmt.run(id, sessionId, eventSeq);
    return id;
  }

  /** The session's held messages not yet told, oldest first. */
  async function untoldHeldOf(sessionId: string): Promise<HeldMessage[]> {
    return ((await untoldStmt.all(sessionId)) as Row[]).map(heldOf);
  }

  /** Claim every held message of this session not yet told, as told to `to` in the message `toldIn` names; oldest first. */
  async function claimHeld(sessionId: string, to: string, toldIn: string | null): Promise<HeldMessage[]> {
    return ((await claimStmt.all(to, toldIn, sessionId)) as Row[]).map(heldOf);
  }

  /** Undo a claim where it still reads `toldAt` and nothing heard it: the start that took it never came up. */
  async function untellHeld(id: string, toldAt: string): Promise<number> {
    return (await untellStmt.run(id, toldAt)).changes;
  }

  /** Put back untold what this session was told and never heard: a life before this start was lost first. How many went back. */
  async function untellUnheardHeld(sessionId: string): Promise<number> {
    return (await untellUnheardStmt.run(sessionId)).changes;
  }

  /** Refuse every held message of this session that can still go, with afk's reason: the ids refused. */
  async function refuseHeld(sessionId: string, refusal: string): Promise<string[]> {
    return ((await refuseStmt.all(refusal, sessionId)) as { id: string }[]).map((r) => r.id);
  }

  /** The sessions holding a message that hasn't been heard or refused, held before `before`, and due a try by `now`. */
  async function sessionsHolding(before: string, now: string = new Date().toISOString()): Promise<string[]> {
    return ((await waitingStmt.all(before, now)) as { session_id: string }[]).map((r) => r.session_id);
  }

  /** Mark this session's waiting messages carried to its next start: whether any wasn't already, so its line is written once a spell. */
  async function carryHeld(sessionId: string): Promise<boolean> {
    return ((await carryStmt.all(sessionId)) as unknown[]).length > 0;
  }

  /**
   * A revive for this session's waiting messages failed: hold the next off,
   * `first` ms after the first failure and twice as long after each counted
   * one, up to `cap`, counting this one where `counted`. The most tries any
   * of them now holds.
   */
  async function heldTryFailed(sessionId: string, gap: { first: number; cap: number }, counted: boolean): Promise<number> {
    const rows = (await triedStmt.all(gap.cap, gap.first, counted ? 1 : 0, sessionId)) as { tries: number | string }[];
    return Math.max(0, ...rows.map((r) => Number(r.tries)));
  }

  /** A start of this session came up: its waiting messages' revives count from none again. */
  async function resetHeldTries(sessionId: string): Promise<void> {
    await resetStmt.run(sessionId);
  }

  return { resetHeldTries, holdMessage, untoldHeldOf, claimHeld, untellHeld, untellUnheardHeld, refuseHeld, sessionsHolding, carryHeld, heldTryFailed };
}
